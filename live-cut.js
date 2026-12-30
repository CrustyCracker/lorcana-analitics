'use strict';
/**
 * Ekran cutu na żywo: przewidywany próg z szansą, stoły do grania w ostatniej rundzie, Polacy vs świat,
 * „remis czy gra”, lista Polaków i meta dni. Obliczenia są w forecast.js, dane i pomocnicze funkcje w app.js.
 */
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory(require('./app.js'), require('./forecast.js'));
    else root.LiveCut = factory(root, root.LorcanaForecast);
})(typeof self !== 'undefined' ? self : this, function (app, F) {
    const esc = (v) => app.escapeHtml(v);
    const byId = (id) => (typeof document === 'undefined' ? null : document.getElementById(id));
    const plural = (n, one, few, many) => `${n} ${n === 1 ? one : n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14) ? few : many}`;
    const comma = (v, digits = 1) => v.toFixed(digits).replace('.', ',');
    // 100% i 0% piszemy tylko wtedy, gdy to pewne, a nie gdy tak wyszło w losowaniu.
    const pct = (v) => (v >= 0.995 ? '>99%' : v > 0 && v < 0.005 ? '<1%' : `${Math.round(100 * v)}%`);
    const goalVal = (goal, v, sure) => (goal === 'gpl' ? comma(v) : sure ? '100%' : pct(v));
    const source = () => (S.data && S.data.dataSource === 'melee' ? 'Melee' : 'Play Hub');
    const cutName = (size, soft) => `Top ${size}${soft ? ' + remisy' : ''}`;
    const atTables = (n) => `przy ${plural(n, 'stole', 'stołach', 'stołach')}`;

    const S = { eventId: null, d: null, cut: null, f: null, none: false, key: '', edgePick: null, goal: null, p: 0.5, tie: new Map(), stage: null, metaAll: false, combo: null, comboView: 'fight', comboAll: false, polesAll: false, open: {} };

    // ----- dane z serwera → stan turnieju dla forecast.js -----
    const isDlcEvent = (data) => {
        const mode = app.getActiveTournamentMode();
        return mode === 'MAIN1' || mode === 'MAIN2' || F.isDlc(data && data.eventName);
    };
    const idKey = (id) => (/^\d{1,15}$/.test(String(id)) ? Number(id) : null);

    function toState(data) {
        const rows = data && data.standings && data.standings.standings;
        if (!data || !Array.isArray(rows)) return null;
        const mode = app.getActiveTournamentMode();
        const roundNo = app.resolveActiveRound(data);
        const swissRounds = app.getSwissRoundsForTopCut(data) || app.getEffectiveTotalRounds(data);
        const names = new Map();
        const standings = [];
        for (const row of rows) {
            const u = idKey(row.player ? row.player.id : row.id);
            if (u == null) return null;
            const n = app.formatStandingsPlayerName(row);
            names.set(u, n);
            standings.push({ u, n, rank: row.rank, pts: Number(row.match_points) || 0, omw: Number(row.opponent_match_win_percentage) || 0, gw: Number(row.game_win_percentage) || 0, drop: Boolean(row.dropped) });
        }
        const map = app.buildStandingsMap(rows);
        const pairings = [];
        for (const m of app.getActivePairingsList(data)) {
            const side = (slot) => {
                const p = app.resolvePlayer(app.getMatchParticipant(m, slot), map);
                const u = p ? idKey(p.id) : null;
                return u == null ? null : { u, n: names.get(u) || p.name || '' };
            };
            let a = side(1);
            let b = side(2);
            if (!a) { a = b; b = null; }
            if (!a) continue;
            const { score1, score2, winnerId } = app.getMatchScores(m);
            const done = app.isMatchComplete(m);
            const draw = Boolean(m.match_is_intentional_draw || m.match_is_unintentional_draw || String(m.status || '').toUpperCase() === 'DRAW');
            const winner = winnerId != null ? idKey(winnerId) : score1 > score2 ? a.u : score2 > score1 && b ? b.u : null;
            pairings.push({ t: String(m.table_number ?? m.tableNumber ?? ''), a, b, bye: !b, loss: !b && Boolean(m.match_is_loss), done: !b || done, draw: Boolean(b && done && (draw || winner == null)), winner: b && done && !draw ? winner : null });
        }
        const phases = Array.isArray(data.swissPhases) ? data.swissPhases.map(Number).filter((x) => x > 0) : [];
        const day1Rounds = phases.length > 1 ? phases[0] : (mode === 'MAIN1' || mode === 'MAIN2' ? 8 : null);
        const past = app.buildOpponentHistory(data, roundNo - 1);
        let hist = null;
        if (past) {
            hist = {};
            for (const [id, h] of past) hist[id] = h.rounds.map((r) => (r.opponentId != null ? r.opponentId : r.outcome === 'LOSS' ? 'l' : 'b')).join(',');
        }
        const completed = Boolean(data.isCompleted || data.displayStatus === 'complete');
        // Play Hub dolicza do tabeli punkty z top cutu, a cut liczy się z samego swissa.
        if (roundNo > swissRounds) {
            const swiss = app.buildOpponentHistory(data, swissRounds);
            for (const s of swiss ? standings : []) {
                const h = swiss.get(String(s.u));
                if (h) s.pts = h.rounds.reduce((n, r) => n + (r.outcome === 'TIE' ? 1 : r.outcome === 'LOSS' ? 0 : 3), 0);
            }
        }
        return {
            floor: app.mwFloorOf(data), roundNo, swissRounds, day1Rounds, standingsRound: Number(data.standingsRound) || 0,
            cut: mode === 'MAIN1' ? 8 : mode === 'MAIN2' ? null : Number(data.topCutSize) || null,
            topCut: roundNo > swissRounds, completed, pairings, standings, hist, histRound: hist ? roundNo - 1 : null
        };
    }

    // ----- obliczenia w tle -----
    let worker = null;
    let seq = 0;
    const waiting = new Map();
    function run(fn, args) {
        const direct = () => new Promise((ok, no) => setTimeout(() => { try { ok(F[fn](...args)); } catch (e) { no(e); } }, 0));
        if (worker === false || typeof Worker === 'undefined') return direct();
        if (!worker) {
            try {
                const src = (document.querySelector('script[src*="forecast.js"]') || {}).src || 'forecast.js';
                worker = new Worker(src.replace('forecast.js', 'forecast-worker.js'));
            } catch (e) { worker = false; return direct(); }
            worker.onmessage = (ev) => {
                const w = waiting.get(ev.data.id);
                waiting.delete(ev.data.id);
                if (w) { if (ev.data.err) w.no(new Error(ev.data.err)); else w.ok(ev.data.out); }
            };
            worker.onerror = () => { worker = false; for (const w of waiting.values()) w.direct().then(w.ok, w.no); waiting.clear(); };
        }
        return new Promise((ok, no) => { const id = ++seq; waiting.set(id, { ok, no, direct }); worker.postMessage({ id, fn, args }); });
    }

    const serials = new WeakMap();
    let serial = 0;
    const serialOf = (data) => { if (!serials.has(data)) serials.set(data, ++serial); return serials.get(data); };

    // Ostatnia runda DLC z miękkim cutem: stoły, na których remis podnosi próg.
    function edgeInfo() {
        const { d, cut, data } = S;
        if (!d || !cut || !cut.soft || !isDlcEvent(data) || d.topCut || d.roundNo !== d.swissRounds) return null;
        const m = F.mustPlay(d, { size: cut.size });
        if (!m || m.none || m.roundOver || !m.open) return null;
        const on = S.edgePick && S.edgePick.score === m.score;
        return { size: cut.size, score: m.score, open: m.open, need: m.need, play: on ? Math.min(S.edgePick.play, m.open) : null };
    }

    /** Wołane po każdym odświeżeniu danych i po zmianie cutu. */
    function update(data) {
        if (!data) { Object.assign(S, { data: null, d: null, f: null, key: '', eventId: null }); renderAll(); return; }
        const eventId = String(data.eventId || '');
        const prefs = app.readUiCutPrefs();
        const cut = { size: prefs.cutSize, soft: prefs.cutRule === 'soft' };
        const sig = `${serialOf(data)}|${app.getEffectiveTotalRounds(data)}|${cut.size}${cut.soft}`;
        if (S.eventId !== eventId) Object.assign(S, { eventId, f: null, edgePick: null, goal: null, stage: null, metaAll: false, combo: null, comboView: 'fight', comboAll: false, polesAll: false, d: null, cut: null });
        if (S.sig !== sig || !S.d) {
            if (!S.cut || S.cut.size !== cut.size || S.cut.soft !== cut.soft || (S.d && S.d.roundNo !== app.resolveActiveRound(data))) S.f = null;
            Object.assign(S, { sig, data, cut, d: toState(data) });
            S.tie.clear();
        }
        refresh();
    }
    function refresh() {
        const { d, cut } = S;
        S.edge = edgeInfo();
        const mirror = S.edge && S.edge.play != null ? { score: S.edge.score, play: S.edge.play } : undefined;
        const key = `${S.sig}|${mirror ? mirror.play : ''}`;
        if (S.key !== key) {
            S.key = key;
            S.none = false;
            if (!d || d.topCut || d.completed || !d.standings.length || !d.pairings.length) { S.f = null; S.none = true; } else {
                run('forecast', [d, { size: cut.size, soft: cut.soft, dlc: isDlcEvent(S.data), mirror }])
                    .catch((e) => { console.warn('forecast', e); return null; })
                    .then((f) => {
                        if (S.key !== key) return;
                        S.f = f;
                        S.none = !f;
                        renderAll();
                        app.renderLiveStandingsTable();
                    });
            }
        }
        renderAll();
    }
    function renderAll() {
        if (typeof document === 'undefined') return;
        renderCut();
        app.syncFrontSoftEucHost();
        renderPoles();
        renderTie();
    }

    // ----- przewidywany cut -----
    const bar = (label, v, text, cls = '') => `<div class="odds ${cls}"><span>${label}</span><i class="odds__bar"><i style="width:${v > 0.0001 ? Math.max(1.5, 100 * v) : 0}%"></i></i><b>${text}</b></div>`;
    const banner = (label, big, side, sideNote) => `<div class="cut-banner"><div><small>${label}</small><b>${big}</b></div>${side ? `<div class="cut-banner__odds"><b>${side}</b><small>${sideNote}</small></div>` : ''}</div>`;

    function cutHtml() {
        const { d, cut, f } = S;
        if (!S.data) return '';
        if (!d || !d.standings.length) return `${banner('Przewidywany cut', '–')}<p class="note-line">Pojawi się po pierwszej rundzie, gdy będzie tabela.</p>`;
        const name = cutName(cut.size, cut.soft);
        if (d.standings.length <= cut.size) return `${banner('Przewidywany cut', 'Wchodzą wszyscy')}<p class="note-line">Graczy jest ${d.standings.length}, a cut to ${esc(name)}.</p>`;
        if (d.topCut || d.completed) {
            const pts = d.standings.map((s) => s.pts).sort((a, b) => b - a);
            const line = pts[cut.size - 1];
            return `${banner('Końcowy cut', `${line} pkt`)}<p class="note-line">${esc(name)} · ${plural(pts.filter((x) => x >= line).length, 'osoba', 'osoby', 'osób')} z tym wynikiem lub lepszym</p>`;
        }
        if (!f) return S.none
            ? `${banner('Przewidywany cut', '–')}<p class="note-line">${source()} oddał niepełną tabelę lub pary. Policzę po następnym odświeżeniu.</p>`
            : `${banner('Przewidywany cut', '…')}<p class="note-line">Liczę szanse wszystkich graczy.</p>`;
        const main = f.line[0];
        const rounds = f.left ? `po tej rundzie ${f.left === 1 ? 'zostaje' : 'zostają'} ${plural(f.left, 'runda', 'rundy', 'rund')}` : 'ostatnia runda';
        if (f.settled) return `${banner('Końcowy cut', `${main.pts} pkt`, '100%', 'wszystkie wyniki są znane')}<p class="note-line">${esc(name)} · ${plural(f.nowIn, 'osoba', 'osoby', 'osób')} z tym wynikiem lub lepszym</p>`;
        const rows = f.line.filter((x) => x.p >= 0.01).slice(0, 4).sort((a, b) => b.pts - a.pts);
        return `${banner('Przewidywany cut', `${main.pts} pkt`, pct(main.p), 'szans na taki próg')}
            <p class="note-line">${esc(name)} · wejdzie ${f.soft ? `około ${f.inCount} osób` : plural(f.size, 'osoba', 'osoby', 'osób')} · ${rounds}</p>
            <div class="cut-facts"><div><small>Cut w tej chwili</small><b>${f.now} pkt</b></div><div><small>Wyniki tej rundy</small><b>${f.doneTables} z ${f.doneTables + f.openTables}</b></div></div>
            ${rows.length > 1 ? `<div class="odds-list">${rows.map((x) => bar(`${x.pts} pkt`, x.p, pct(x.p), x === main ? 'is-main' : '')).join('')}</div>` : ''}
            <p class="hint">${f.soft ? `Wchodzą wszyscy, którzy mają tyle punktów co ${f.size}. miejsce.` : `Przy równych punktach decyduje OMW%${f.exact ? '' : ', tu w przybliżeniu'}.`} Liczę od nowa po każdym wyniku.</p>`;
    }
    function renderCut() {
        const host = byId('cutNow');
        if (host) host.innerHTML = cutHtml();
    }

    // ----- ostatnia runda DLC: stoły do grania i Polacy vs świat -----
    const poleSet = () => {
        const { data } = S;
        if (S.poleSerial !== serialOf(data)) {
            S.poleSerial = serialOf(data);
            S.poles = new Set((data.standings.standings || []).filter((p) => app.isPolishPlayer(p)).map((p) => idKey(p.player ? p.player.id : p.id)));
        }
        return S.poles;
    };
    const who = (n) => esc(String(n || '?'));
    const tableNo = (t) => (t && t !== '-1' ? t : '–');
    const fold = (key, title, body) => `<details class="fold" data-fold="${key}"${S.open[key] ? ' open' : ''}><summary>${title}</summary>${body}</details>`;
    const verdict = (cls, title, text) => `<div class="verdict verdict--${cls}"><b>${title}</b>${text ? `<span>${text}</span>` : ''}</div>`;
    const needText = (x) => (x.need == null ? `wszystkie ${x.open} stołów ${x.score} na ${x.score} i dopisze szczęście` : x.need === x.open ? (x.open === 1 ? `ostatni otwarty stół ${x.score} na ${x.score}` : `każdy z ${x.open} otwartych stołów ${x.score} na ${x.score}`) : `co najmniej ${x.need} z ${x.open} stołów ${x.score} na ${x.score}`);
    function edgeSelect() {
        const E = S.edge;
        if (!E) return '';
        const opts = [`<option value=""${E.play == null ? ' selected' : ''}>jak na poprzednich DLC</option>`];
        for (let k = 0; k <= E.open; k++) opts.push(`<option value="${k}"${E.play === k ? ' selected' : ''}>zagra ${k} z ${E.open}</option>`);
        return `<label class="pick-row"><span>Szanse liczę, zakładając, że ze stołów ${E.score} na ${E.score}</span><select data-live="edge">${opts.join('')}</select></label>`;
    }

    function mustPlayHtml() {
        const { d, cut, data } = S;
        const head = (body) => `<h3 class="panel-title">Ile stołów musi grać</h3>${body}`;
        if (!d || !data || d.topCut || d.completed) return '';
        if (d.roundNo !== d.swissRounds || !d.standings.length) return head(`<p class="hint">Policzę w ostatniej rundzie swiss (R${d.swissRounds}): ile stołów musi zagrać bez remisu, żeby cut nie wzrósł, i czy Polacy wystarczą sami.</p>`);
        const size = cut && cut.soft ? cut.size : 32;
        const poles = poleSet();
        const m = F.mustPlay(d, { size, isPole: (u) => poles.has(u) });
        if (!m) return '';
        const label = cutName(size, true);
        if (m.none) return head(verdict('info', 'Remisy nie podniosą cutu', 'Żadna para na granicy nie ma równych punktów.'));
        const s = m.score;
        const up = m.band;
        if (m.roundOver) return head(m.held ? verdict('ok', `Cut został na ${s} pkt lub niżej`, 'Runda skończona.') : verdict('bad', `Cut wzrósł powyżej ${s} pkt`, 'Runda skończona.'));
        const must = m.needMin == null ? ['bad', 'Za późno', `Padło już ${plural(m.drawn, 'remis', 'remisy', 'remisów')} ${s} na ${s}. Cut będzie wyższy niż ${s} pkt, nawet gdy zagrają wszystkie pozostałe stoły.`]
            : m.need === 0 ? ['ok', '0 stołów', `Nawet gdy wszyscy ${s} na ${s} zremisują, cut nie przekroczy ${s} pkt.`]
                : m.need == null ? ['warn', `${m.open} z ${m.open}`, `Muszą grać wszystkie otwarte stoły ${s} na ${s}, a i tak zależy to od graczy z dołu. Szansa na cut ${s} pkt: ${pct(m.chanceAllPlay)}.`]
                    : ['warn', `${m.need} z ${m.open}`, `Tyle stołów ${s} na ${s} musi zagrać bez remisu, żeby cut na pewno nie wzrósł do ${up} pkt.${m.likely != null && m.likely < m.need ? ` Przy ${m.likely} szansa jest już co najmniej 90%.` : ''}`];
        const w = m.poles;
        const V = {
            yes: ['ok', 'Tak, wystarczymy sami', `Polacy siedzą ${atTables(w.open)} ${s} na ${s}. Jeśli wszyscy zagrają, cut zostaje na ${s} pkt, nawet gdy reszta świata zremisuje.`],
            likely: ['ok', 'Raczej tak', `Jeśli zagrają wszystkie polskie stoły (${w.open}), a reszta świata zremisuje, cut zostanie na ${s} pkt z szansą ${pct(w.chance)}.`],
            maybe: ['warn', 'Tylko przy szczęściu', `Jeśli zagrają wszystkie polskie stoły (${w.open}), a reszta świata zremisuje, cut zostanie na ${s} pkt z szansą ${pct(w.chance)}.`],
            no: ['bad', 'Nie, sami nie wystarczymy', w.open ? `Polacy siedzą ${atTables(w.open)} ${s} na ${s}.` : `Żaden Polak nie gra teraz przy stole ${s} na ${s}.`],
            free: ['ok', 'Nie trzeba nic wymuszać', 'Remisy i tak nie podniosą cutu.'],
            lost: ['bad', 'Już się nie da', 'Za dużo remisów już padło.']
        }[w.verdict];
        const extra = !['likely', 'maybe', 'no'].includes(w.verdict) ? ''
            : w.worldNeed != null ? ` Do pewności trzeba jeszcze gry ${atTables(w.worldNeed)} bez Polaków.` : ' Pewności nie da nawet gra przy wszystkich pozostałych stołach.';
        const hope = m.needMin == null ? [] : m.hopefuls;
        const hopeHtml = m.needMin == null ? '' : `<h4 class="sub-title">Polacy, którym pomoże gra ${s} na ${s}${hope.length ? ` (${hope.length})` : ''}</h4>
            <p class="hint">${!hope.length ? `Żaden Polak nie dochodzi teraz wygraną do ${s} pkt.`
        : m.need === 0 ? `Po wygranej mają ${s} pkt i wchodzą przy każdym wyniku stołów ${s} na ${s}.`
            : `Po wygranej mają ${s} pkt. Wchodzą, jeśli ${m.need == null ? 'zagrają' : 'zagra'} ${needText(m)}, zamiast remisować.`}</p>
            ${hope.length ? `<ul class="mini-list">${hope.map((p) => `<li><i>${tableNo(p.t)}</i><span><b>${who(p.n)}</b> vs ${who(p.opp)}</span><em class="${p.won ? 'ok' : ''}">${p.won ? 'wygrana' : 'gra'}</em></li>`).join('')}</ul>` : ''}`;
        const state = { open: ['', 'gra'], draw: ['bad', 'remis'], played: ['ok', 'zagrany'] };
        const tables = m.tables.slice().sort((a, b) => (b.poleA || b.poleB) - (a.poleA || a.poleB));
        return `<h3 class="panel-title">Ile stołów musi grać <small>${label}</small></h3>
            <div class="must must--${must[0]}"><b>${must[1]}</b><span>${must[2]}</span></div>
            <p class="hint">${m.climbTables ? `Wliczam graczy z dołu: ${atTables(m.climbTables)} mogą jeszcze przeskoczyć na ${up} pkt lub wyżej, razem do ${plural(m.climbMax, 'osoby', 'osób', 'osób')}.` : `Nikt z dołu nie może już przeskoczyć na ${up} pkt.`}</p>
            <h4 class="sub-title">Polacy vs świat</h4>
            ${verdict(V[0], V[1], V[2] + extra)}
            ${hopeHtml}
            ${edgeSelect()}
            ${fold('tables', `Stoły ${s} na ${s} (${m.tables.length})${m.climbers.length ? ` i gracze z dołu (${m.climbers.length})` : ''}`,
        `<ul class="mini-list">${tables.map((t) => `<li><i>${tableNo(t.t)}</i><span>${who(t.an)} vs ${who(t.bn)}</span><em class="${state[t.state][0]}">${state[t.state][1]}</em></li>`).join('')}</ul>
                ${m.climbers.length ? `<h4 class="sub-title">Mogą przeskoczyć z dołu</h4><ul class="mini-list">${m.climbers.map((c) => `<li><i>${tableNo(c.t)}</i><span>${who(c.n)}</span><em>${c.pts} pkt</em></li>`).join('')}</ul>` : ''}`)}`;
    }

    // ----- szansa i miejsce jednego gracza (tabela na żywo, lista Polaków) -----
    function player(id) {
        const u = idKey(id);
        const x = S.f && u != null ? S.f.players[u] : null;
        if (!x) return null;
        const E = S.edge;
        // Gracz z dokładnie takim wynikiem, jaki może być cutem: o awansie decyduje, ile stołów zagra bez remisu.
        const playing = S.d.pairings.some((m) => !m.done && m.b && (m.a.u === u || m.b.u === u));
        const edge = Boolean(E && E.play == null && E.need !== 0 && !x.sure && !x.dead && x.pts + (playing ? 3 : 0) === E.score);
        return {
            ...x, edge,
            text: edge ? 'zależy' : x.sure ? '100%' : x.dead ? '0%' : pct(x.chance),
            tip: edge ? `${playing ? 'Po wygranej wejdzie' : 'Wejdzie'}, jeśli zagra ${needText(E)}` : `Szansa na ${cutName(S.f.size, S.f.soft)}`,
            cls: edge ? 'mid' : x.sure || x.chance >= 0.8 ? 'ok' : x.dead || x.chance < 0.05 ? 'bad' : 'mid',
            place: S.f.settled ? `${x.rank}.` : x.lo === x.hi ? `${x.mid}.` : `${x.lo}.–${x.hi}.`
        };
    }
    /** Ostatnie miejsce nad kreską w bieżącej tabeli. */
    const lastIn = () => (S.f ? (S.f.soft ? S.f.nowIn : S.f.size) : null);
    const line = () => (S.f ? S.f.line[0].pts : null);

    const POLES_ROWS = 15;
    function renderPoles() {
        const host = byId('polesList');
        if (!host) return;
        const { data, d } = S;
        const section = byId('polesSection');
        const live = data ? app.getCachedLiveStandings() : [];
        const poles = data && d ? poleSet() : new Set();
        const rows = live.filter((p) => poles.has(idKey(p.player ? p.player.id : p.id)));
        if (section) section.hidden = !rows.length;
        if (!rows.length) { host.innerHTML = ''; return; }
        const f = S.f;
        const sum = f ? rows.reduce((s, p) => { const x = player(p.player.id); return s + (x ? x.chance : 0); }, 0) : 0;
        const shown = S.polesAll ? rows : rows.slice(0, POLES_ROWS);
        const game = new Map();
        for (const m of (d ? d.pairings : [])) for (const [me, res] of [[m.a, 3], [m.b, 0]]) if (me) game.set(me.u, !m.done ? ['', m.t ? `gra, stół ${m.t}` : 'gra'] : m.bye ? (m.loss ? ['bad', 'walkower'] : ['ok', 'bye']) : m.draw ? ['mid', 'remis'] : m.winner === me.u ? ['ok', 'wygrana'] : ['bad', 'porażka']);
        host.innerHTML = `<p class="hint">${f ? `W ${cutName(f.size, f.soft)} powinno być około ${comma(sum)} Polaków.` : ''} Rozpoznaję ich po fladze 🇵🇱, tagu polskiej drużyny i liście nicków.</p>
            <ol class="pole-list">${shown.map((p) => {
        const id = p.player.id;
        const x = player(id);
        const g = d && !d.topCut && !d.completed ? game.get(idKey(id)) : null;
        return `<li data-player="${esc(id)}"><b class="rank">${p.liveRank}</b><div><strong>${esc(app.formatStandingsPlayerName(p))}</strong>
                <small>${p.livePoints} pkt · OMW ${comma(100 * (p.opponent_match_win_percentage || 0))}%${g ? ` · <em class="${g[0]}">${esc(g[1])}</em>` : ''}</small>
                ${x && !x.dead && !f.settled ? `<small>${x.edge ? esc(x.tip) : `Na koniec: ${x.place} miejsce, najczęściej ${x.endPts} pkt`}</small>` : ''}</div>
                ${x ? `<span class="chance chance--${x.cls}">${x.text}</span>` : ''}</li>`;
    }).join('')}</ol>
            ${rows.length > POLES_ROWS ? `<button type="button" class="btn-secondary" data-live="poles">${S.polesAll ? 'Pokaż mniej' : `Pokaż wszystkich (${rows.length})`}</button>` : ''}`;
    }

    // ----- remis czy gra -----
    const isChampEvent = () => /set\s*champ/i.test((S.data && S.data.eventName) || '') && !isDlcEvent(S.data);
    function goalsFor(c) {
        const mode = app.getActiveTournamentMode();
        const cut = c.cut ? ['cut', c.soft ? (c.cut === 32 && isDlcEvent(S.data) ? 'Zaproszenie (top 32 + remisy)' : `Top ${c.cut} + remisy`) : `Top ${c.cut}`] : null;
        if (mode === 'MAIN2') return [cut].filter(Boolean);
        if (isChampEvent()) return [['first', 'Invite do LQ i mata (1. miejsce)'], c.cut === 8 ? null : cut, ['top8', 'Promka foil (top 8)'], ['gpl', 'Punkty GPL']].filter(Boolean);
        return [cut, !c.soft && c.cut === 8 ? null : ['top8', 'Top 8'], ['top2', 'Top 2'], ['first', 'Wygrana turnieju']].filter(Boolean);
    }
    const flip = (x) => ({ win: x.loss, draw: x.draw, loss: x.win });
    function withEdge(base, u) {
        const E = S.edge;
        if (!base || base.all || !E) return base;
        const dep = F.dependsOn(S.d, u, E.size);
        const out = { ...base, dep, edge: E };
        if (E.play == null) return out;
        // Wybrana liczba grających stołów: szansę po wyniku, który daje dokładnie próg, liczymy wprost.
        const at = (x) => x.chances[Math.max(0, Math.min(x.open, E.play - (x.own ? 1 : 0)))];
        const put = (goals, by) => Object.fromEntries(Object.entries(goals).map(([k, g]) => [k, by[k] ? { ...g, cut: at(by[k]) } : g]));
        out.goals = put(base.goals, dep);
        out.oppGoals = put(base.oppGoals, flip(F.dependsOn(S.d, base.opp, E.size)));
        for (const k of Object.keys(dep)) out[k] = out.goals[k].cut;
        return out;
    }
    function edgeHtml(c) {
        const list = Object.entries(c.dep || {});
        if (!list.length) return '';
        const after = { win: 'wygranej', draw: 'remisie', loss: 'porażce' };
        const exact = (v) => (v > 1 - 1e-9 ? '100%' : v <= 0.0001 ? '0%' : pct(v));
        return list.map(([k, x]) => {
            const lo = Math.max(0, x.chances.findIndex((v) => v > 0.0001) - 1);
            const top = x.chances.findIndex((v) => v > 1 - 1e-9);
            const hi = top < 0 ? x.open : top;
            const cur = c.edge.play == null ? -1 : Math.max(0, c.edge.play - (x.own ? 1 : 0));
            const text = x.need === 0 ? 'To wystarczy przy każdym wyniku innych stołów.'
                : x.need == null ? `Nawet gdy zagrają wszystkie ${x.open} stołów ${x.score} na ${x.score}, zależy to jeszcze od graczy z dołu.`
                    : `Awans jest pewny, gdy ${x.own ? 'z pozostałych stołów ' : ''}zagra ${needText(x)}.`;
            const rows = [];
            if (x.need !== 0) for (let n = lo; n <= hi; n++) rows.push(bar(`${n === lo && lo > 0 ? '≤ ' : n === hi && hi < x.open ? '≥ ' : ''}${n} z ${x.open}`, x.chances[n], exact(x.chances[n]), n === cur ? 'is-main' : ''));
            return `${verdict('warn', `Po ${after[k]} ma ${x.score} pkt, czyli dokładnie tyle, ile cut`, text)}
                ${rows.length ? `<p class="hint">Szansa na awans, gdy zagra tyle ${x.own ? 'pozostałych ' : ''}stołów ${x.score} na ${x.score}:</p><div class="odds-list">${rows.join('')}</div>` : ''}`;
        }).join('') + edgeSelect();
    }
    function tieHtml(c, u) {
        if (c.all) return verdict('ok', 'Wchodzą wszyscy', `Graczy jest ${c.players}, a do cutu wchodzi ${c.cut}.`);
        const goals = goalsFor(c);
        const goal = (goals.find((g) => g[0] === S.goal) || goals[0])[0];
        const p = S.p;
        const depends = (k) => Boolean(c.dep && c.dep[k] && c.dep[k].need !== 0 && c.edge.play == null);
        const adv = goal === 'cut' && depends('win')
            ? { tone: 'bad', text: `Lepiej, żeby grał o wygraną. Remis nie wystarczy, a wygrana da awans, jeśli zagra ${needText(c.dep.win)}.` }
            : F.cutAdvice(c, goal, p, true);
        const names = new Map(S.d.pairings.flatMap((m) => [m.a, m.b]).filter(Boolean).map((x) => [x.u, x.n]));
        const opp = names.get(c.opp);
        const title = { ok: 'Remis', warn: 'Remis, ale rywal może odmówić', bad: 'Grać' }[adv.tone] || (/praktycznie/.test(adv.text) ? 'Poza zasięgiem' : 'Bez różnicy');
        const head = verdict(adv.tone || 'info', /praktycznie/.test(adv.text) ? 'Poza zasięgiem' : title, esc(adv.text));
        const res = (label, k, cls) => bar(label, c[k], depends(k) ? 'zależy' : goalVal('cut', c[k], c.sure[k]), cls);
        const steps = F.nextSteps(c, goal);
        const after = { win: 'Po wygranej', draw: 'Po remisie', loss: 'Po porażce' };
        const risk = !c.sure.draw && c.risk && c.risk.length
            ? `<p class="hint">Remis nie wystarczy tylko wtedy, gdy ${c.risk.map((r) => (r.res === 'draw' ? `${who(names.get(r.a))} i ${who(names.get(r.b))} zremisują` : `${who(names.get(r.res === 'a' ? r.a : r.b))} wygra`)).join(' i ')}. Potem decyduje OMW%.</p>` : '';
        return `${head}
            <h4 class="sub-title">${c.cut ? `Szansa na ${esc(cutName(c.cut, c.soft))} po tym meczu` : 'Szansa na 1. miejsce po tym meczu'}</h4>
            <div class="odds-list odds-list--big">${res('Wygrana', 'win', 'is-win')}${res('Remis', 'draw', 'is-draw')}${res('Porażka', 'loss', 'is-loss')}</div>
            ${c.sure.draw ? '<p class="hint">Remis daje to na pewno, niezależnie od innych stołów.</p>' : risk}
            ${edgeHtml(c)}
            <table class="goal-table"><thead><tr><th>${goals.length > 1 ? 'Nagroda (kliknij, pod którą gra)' : 'Nagroda'}</th><th>Remis</th><th>Gra</th></tr></thead><tbody>
            ${goals.map(([g, name]) => { const y = F.decide(c, g, p); return `<tr class="${g === goal ? 'is-on' : ''}"><td><button type="button" data-live="goal" data-goal="${g}" aria-pressed="${g === goal}">${esc(name)}</button></td>
                <td class="${y.pick === 'draw' ? 'best' : ''}">${goalVal(g, y.draw, g === 'cut' && c.sure.draw)}</td><td class="${y.pick === 'play' ? 'best' : ''}">${g === 'cut' && depends('win') ? 'zależy' : goalVal(g, y.play, g === 'cut' && c.sure.loss)}</td></tr>`; }).join('')}</tbody></table>
            <label class="pick-row"><span>Szansa na wygranie tego meczu${opp ? ` (vs ${who(opp)})` : ''}</span><select data-live="p">${[20, 30, 35, 40, 45, 50, 55, 60, 65, 70, 80].map((v) => `<option value="${v / 100}"${Math.round(p * 100) === v ? ' selected' : ''}>${v}%</option>`).join('')}</select></label>
            ${steps ? `<h4 class="sub-title">Plan na ostatnią rundę</h4><ul class="plan">${steps.map((x) => `<li><span>${after[x.after]}</span> ${x.out ? 'cel poza zasięgiem' : `${x.pick === 'draw' ? 'proponować remis' : 'grać o wygraną'} (${goalVal(goal, x.value)})`}</li>`).join('')}</ul>` : ''}
            <p class="hint">To szacunek z symulacji, nie gwarancja.${c.exact ? '' : ' OMW% jest w przybliżeniu.'}${source() === 'Melee' ? '' : ' O remis można poprosić raz w meczu i nie wolno nic za niego oferować.'}</p>`;
    }
    function renderTie(id) {
        const host = byId('tieVerdict');
        if (!host) return;
        if (id !== undefined) S.selected = id;
        const sel = S.selected;
        const { d, cut } = S;
        if (sel == null || !d) { host.innerHTML = ''; return; }
        const u = idKey(sel);
        const m = d.pairings.find((x) => x.a.u === u || (x.b && x.b.u === u));
        const fx = player(sel);
        const outlook = fx ? `Szansa na ${esc(cutName(cut.size, cut.soft))}: <b>${fx.text}</b>. Na koniec: ${fx.place} miejsce${S.f.settled ? '' : `, najczęściej ${fx.endPts} pkt`}.` : '';
        if (d.topCut || d.completed) { host.innerHTML = verdict('info', 'Swiss skończony', 'Remisy nie mają już znaczenia.'); return; }
        if (!m) { host.innerHTML = verdict('info', 'Nie gra w tej rundzie', outlook); return; }
        if (m.done) { host.innerHTML = verdict('info', m.bye ? (m.loss ? 'Walkower w tej rundzie' : 'Wolny los w tej rundzie') : 'Mecz tej rundy jest skończony', outlook); return; }
        const cached = S.tie.get(u);
        if (cached === undefined) {
            const { sig, tie } = S;
            tie.set(u, null);
            run('cutChances', [d, u, { cut: cut.size, soft: cut.soft, iters: d.standings.length > 1000 ? 300 : undefined }])
                .catch((e) => { console.warn('cutChances', e); return null; })
                .then((c) => { if (S.sig === sig) { tie.set(u, c || false); renderTie(); } });
        }
        if (cached === false) { host.innerHTML = verdict('info', 'Nie da się policzyć', source() + ' oddał niepełną tabelę. Spróbuj po odświeżeniu.'); return; }
        host.innerHTML = cached ? tieHtml(withEdge(cached, u), u) : '<p class="hint">Liczę szanse…</p>';
    }

    // ----- meta według dni -----
    function roundPlayers(data, r) {
        const entry = data.roundsMatches && data.roundsMatches[r];
        const full = entry ? app.extractPairingsList(entry.matches || entry) : [];
        const out = new Set();
        const add = (v) => { const u = idKey(v); if (u) out.add(u); };
        if (full.length) full.forEach((m) => { add(app.matchSlotPlayerId(m, 0)); add(app.matchSlotPlayerId(m, 1)); });
        else {
            const packed = data.opponentHistory && data.opponentHistory.rounds && data.opponentHistory.rounds[r];
            if (Array.isArray(packed)) for (let i = 0; i + 2 < packed.length; i += 3) { add(packed[i]); add(packed[i + 1]); }
        }
        return [...out];
    }
    function stagesOf(data) {
        const d = S.d && S.data === data ? S.d : toState(data);
        if (!d) return { stages: [], decks: new Map(), inks: '' };
        const decks = new Map();
        const inks = [];
        const known = app.loadPlayerInksCache(app.normalizeEventIdDigits(data.eventId));
        const take = (id, list) => {
            const clean = app.normalizeCompactInks(list);
            if (!clean.length || seen.has(String(id))) return;
            seen.add(String(id));
            const key = app.inkPairingSortKey(clean).replace(/[:;]/g, '/');
            if (!decks.has(key)) decks.set(key, clean);
            inks.push(`${id}:${key}`);
        };
        const seen = new Set();
        for (const p of data.standings.standings) take(p.player.id, app.getPlayerInksFromPayload(p));
        for (const [id, list] of known) take(id, list);
        const join = (r) => roundPlayers(data, r).join(',');
        const two = Boolean(d.day1Rounds && d.day1Rounds < d.swissRounds);
        const stages = F.metaStages({
            n: d.standings.length, two, inks: inks.join(';'),
            d2: two && d.roundNo > d.day1Rounds ? join(d.day1Rounds + 1) : '',
            top: d.roundNo > d.swissRounds ? join(d.swissRounds + 1) : ''
        }).filter((s) => s.known);
        return { stages, decks, inks: inks.join(';') };
    }
    const META_ROWS = 10;
    function metaHtml(data) {
        const { stages, decks } = stagesOf(data);
        if (!stages.length) return '';
        const s = stages.find((x) => x.id === S.stage) || stages[stages.length - 1];
        const max = s.rows[0].n;
        // Play Hub podaje kolory głównie graczom z późniejszych rund. Bez pełnego dnia 1 nie wiemy, ile talii odpadło.
        const first = stages[0];
        const start = first !== s && first.known >= first.n * 0.6;
        const partial = first === s && stages.length > 1 && first.known < first.n * 0.6;
        const share = (a, b) => `${comma((100 * a) / b)}%`;
        const singles = new Map();
        for (const r of s.rows) for (const ink of decks.get(r.k) || []) singles.set(ink.key, { ink, n: ((singles.get(ink.key) || {}).n || 0) + r.n });
        const row = (dots, name, n, width, style, note) => `<li><span class="meta-name">${dots}${esc(name)}</span><b>${n}</b><span class="meta-pct">${share(n, s.known)}</span><i class="odds__bar"><i style="width:${Math.max(1.5, width)}%;${style}"></i></i>${note ? `<small>${note}</small>` : ''}</li>`;
        const nameOf = (list) => list.map((i) => i.name || i.key).join(' / ');
        const rows = S.metaAll ? s.rows : s.rows.slice(0, META_ROWS);
        return `${stages.length > 1 ? `<div class="tabs" role="tablist">${stages.map((x) => `<button type="button" role="tab" data-live="stage" data-stage="${x.id}" class="${x === s ? 'active' : ''}" aria-selected="${x === s}">${x.name} (${x.n})</button>`).join('')}</div>` : ''}
            <p class="hint">Kolory znane u ${s.known} z ${s.n} graczy. Procent liczony ze znanych talii.${partial ? ' To głównie gracze z dnia 2, więc nie jest to pełna meta dnia 1.' : ''}</p>
            <div class="meta-cols"><div><h4 class="sub-title">Talie</h4><ul class="meta-list">${rows.map((r) => {
        const list = decks.get(r.k) || [];
        const c = list.map((i) => app.resolveInkHex(i));
        return row(app.renderInkBadgesHtml(list), nameOf(list), r.n, (100 * r.n) / max, `background:linear-gradient(90deg,${c[0]} 50%,${c[1] || c[0]} 50%)`, start ? `${r.n} z ${r.of} na starcie (${share(r.n, r.of)})` : '');
    }).join('')}</ul>${s.rows.length > META_ROWS ? `<button type="button" class="btn-secondary" data-live="metaAll">${S.metaAll ? 'Pokaż mniej' : `Pokaż wszystkie (${s.rows.length})`}</button>` : ''}</div>
            <div><h4 class="sub-title">Kolory</h4><ul class="meta-list">${[...singles.values()].sort((a, b) => b.n - a.n).map((x) => row(app.renderInkBadgesHtml([x.ink]), x.ink.name || x.ink.key, x.n, (100 * x.n) / s.known, `background:${app.resolveInkHex(x.ink)}`)).join('')}</ul></div></div>`;
    }

    // ----- best offy: najlepszy wynik każdej dwukolorowej talii, tylko na DLC (nie na Set Champach) -----
    function bestOffsOf(data) {
        const d = S.d && S.data === data ? S.d : toState(data);
        if (!d || data.hasInkPairings === false || !isDlcEvent(data) || /set\s*champ/i.test(data.eventName || '')) return null;
        const { inks, decks } = stagesOf(data);
        // W swissie liczą się wyniki trwającej rundy (jak w tabeli na żywo), w top cucie i po turnieju oficjalne miejsca.
        const official = d.topCut || d.completed;
        const ahead = !official && d.roundNo > (Number(data.standingsRound) || 0);
        const result = new Map();
        for (const m of ahead ? d.pairings : []) if (m.done) for (const p of [m.a, m.b]) if (p) result.set(p.u, m.bye ? (m.loss ? 'l' : 'w') : m.draw ? 'd' : m.winner === p.u ? 'w' : 'l');
        const live = result.size ? app.getCachedLiveStandings() : [];
        const rows = live.length ? live : data.standings.standings;
        const game = new Map();
        for (const m of d.completed ? [] : d.pairings) for (const [me, opp] of [[m.a, m.b], [m.b, m.a]]) if (me) game.set(me.u, { m, opp });
        // match_record jest po ostatniej skończonej rundzie, a record może już mieć wyniki trwającej.
        const players = rows.map((p) => {
            const u = idKey(p.player ? p.player.id : p.id);
            return { u, n: app.formatStandingsPlayerName(p), rank: p.liveRank || p.rank, pts: p.livePoints ?? p.match_points, rec: F.addToRecord(p.match_record || p.record, result.get(u)), omw: p.opponent_match_win_percentage, gw: p.game_win_percentage, ogw: p.opponent_game_win_percentage };
        });
        const started = Number(data.standingsRound) > 0;
        return { d, inks, players, game, live: result.size > 0, started, known: Boolean(inks), decks, rows: started ? F.bestOffs(inks, players) : [] };
    }
    // Emotki, bo lista <select> przyjmuje tylko tekst.
    const INK_EMOJI = { amber: '🟡', amethyst: '🟣', emerald: '🟢', ruby: '🔴', sapphire: '🔵', steel: '⚪' };
    const deckEmoji = (b, k) => (b.decks.get(k) || []).map((i) => INK_EMOJI[String(i.key || i.name).toLowerCase()] || '').join('');
    const deckName = (b, k) => (b.decks.get(k) || []).map((i) => i.name || i.key).join(' / ');
    const pct1 = (v) => (v == null || v === '' ? '–' : `${comma(100 * v)}%`);
    /** Co gracz robi w tej rundzie: "gra, stół 12, vs X" albo wynik. */
    function gameText(g, u) {
        if (!g) return '';
        const { m, opp } = g;
        const res = !m.done ? `gra${m.t && m.t !== '-1' ? `, stół ${m.t}` : ''}` : m.bye ? (m.loss ? 'walkower' : 'bye') : m.draw ? 'remis' : m.winner === u ? 'wygrana' : 'porażka';
        return `${res}${opp ? ` vs ${opp.n}` : ''}`;
    }
    const COMBO_ROWS = 50;
    function comboHtml(b) {
        const c = F.comboPlayers(b.inks, b.players, S.combo, b.d, { over: b.d.completed, cup: b.d.cut || 0 });
        const only = !c.settled && S.comboView !== 'all';
        const list = only ? c.list.filter((p) => c.fight.has(p.u)) : c.list;
        const shown = S.comboAll ? list : list.slice(0, COMBO_ROWS);
        const why = b.d.topCut ? 'Walczą ci, którzy jeszcze grają w top cucie.' : `Walczy każdy, kto może jeszcze dogonić punktami najlepszego${b.d.cut ? ' albo wejść do top cutu' : ''}. Przy równych punktach decyduje OMW%, potem GW%, potem OGW%.`;
        const tab = (view, text) => `<button type="button" data-live="comboView" data-view="${view}" class="${(view === 'fight') === only ? 'active' : ''}" aria-pressed="${(view === 'fight') === only}">${text}</button>`;
        return `${c.settled ? verdict('ok', `Best off: ${esc(c.best.n)}`, `${c.best.rank}. miejsce, ${esc(c.best.rec)}. ${b.d.completed ? 'Turniej skończony.' : 'Nikt z tą talią go już nie wyprzedzi.'}`)
            : verdict('info', `O best offa walczy ${plural(c.fight.size, 'osoba', 'osoby', 'osób')}`, `Najlepszy teraz: ${esc(c.best.n)}, ${c.best.rank}. miejsce. ${why}`)}
            ${c.settled ? '' : `<div class="tabs">${tab('fight', `Walczą (${c.fight.size})`)}${tab('all', `Wszyscy z tą talią (${c.list.length})`)}</div>`}
            <div class="table-responsive"><table class="mini-table combo-table">
            <thead><tr><th>Miejsce</th><th>Gracz</th><th>Bilans</th><th>Pkt</th><th>OMW%</th><th>GW%</th><th>OGW%</th></tr></thead>
            <tbody>${shown.map((p) => {
        const g = gameText(b.game.get(p.u), p.u);
        return `<tr class="${c.fight.has(p.u) ? 'fight' : 'out'}"><td><b>${p.rank}.</b></td><td class="best-who">${esc(p.n)}${g ? `<small>${esc(g)}</small>` : ''}</td><td>${esc(p.rec)}</td><td>${p.pts}</td><td>${pct1(p.omw)}</td><td>${pct1(p.gw)}</td><td>${pct1(p.ogw)}</td></tr>`;
    }).join('')}</tbody></table></div>
            ${list.length > COMBO_ROWS ? `<button type="button" class="btn-secondary" data-live="comboAll">${S.comboAll ? 'Pokaż mniej' : `Pokaż wszystkich (${list.length})`}</button>` : ''}
            ${b.live ? '<p class="hint">Punkty i OMW% są z wynikami, które już spłynęły. GW% i OGW% po ostatniej skończonej rundzie.</p>' : ''}`;
    }
    function renderBestOffs(data) {
        const section = byId('bestOffsSection');
        const host = byId('bestOffsRoot');
        if (!section || !host) return;
        const b = data && data.standings && data.standings.standings ? bestOffsOf(data) : null;
        section.hidden = !b || !b.known;
        if (section.hidden) { host.innerHTML = ''; return; }
        if (!b.rows.length) { host.innerHTML = `<p class="hint">${b.started ? 'Nikt z dwukolorową talią nie ma jeszcze miejsca.' : 'Ranking pojawi się po pierwszej rundzie.'}</p>`; return; }
        const picked = b.rows.some((r) => r.k === S.combo);
        const byCount = b.rows.slice().sort((x, y) => y.n - x.n || deckName(b, x.k).localeCompare(deckName(b, y.k)));
        host.innerHTML = `<label class="pick-row best-pick"><span>Talia</span><select data-live="combo"><option value="">Wszystkie talie: najlepszy gracz każdej</option>${byCount.map((r) => `<option value="${esc(r.k)}"${r.k === S.combo ? ' selected' : ''}>${deckEmoji(b, r.k)} ${esc(deckName(b, r.k))} (${r.n})</option>`).join('')}</select></label>
            ${picked ? comboHtml(b) : `<p class="hint">Wybierz talię, żeby zobaczyć jej graczy, ich tiebreakery i ilu jeszcze walczy o best offa. Talie jednokolorowe się nie liczą.</p>
            <div class="table-responsive"><table class="mini-table best-table">
            <thead><tr><th>#</th><th>Talia</th><th>Najlepszy gracz</th><th>Miejsce</th><th>Bilans</th><th>Pkt</th><th>Graczy</th></tr></thead>
            <tbody>${b.rows.map((r, i) => `<tr data-live="combo" data-combo="${esc(r.k)}"><td>${i + 1}</td><td><button type="button" class="meta-name" aria-label="${esc(deckName(b, r.k))}: pokaż graczy">${app.renderInkBadgesHtml(b.decks.get(r.k) || [])}<span>${esc(deckName(b, r.k))}</span></button></td><td class="best-who">${esc(r.p.n)}</td><td><b>${r.p.rank}.</b></td><td>${esc(r.p.rec)}</td><td>${r.p.pts}</td><td>${r.n}</td></tr>`).join('')}</tbody></table></div>`}`;
    }

    // ----- kliknięcia -----
    function pickCombo(k) { S.combo = k || null; S.comboView = 'fight'; S.comboAll = false; renderBestOffs(S.data); }
    if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('change', (ev) => {
            const kind = ev.target && ev.target.dataset ? ev.target.dataset.live : null;
            if (kind === 'edge') { const v = ev.target.value; S.edgePick = v === '' || !S.edge ? null : { score: S.edge.score, play: Number(v) }; refresh(); }
            if (kind === 'combo') pickCombo(ev.target.value);
            if (kind === 'p') { S.p = Number(ev.target.value); renderTie(); }
        });
        document.addEventListener('click', (ev) => {
            const el = ev.target && ev.target.closest ? ev.target.closest('[data-live],[data-player]') : null;
            if (!el) return;
            const kind = el.dataset.live;
            if (kind === 'combo') { if (el.dataset.combo) pickCombo(el.dataset.combo); } else if (kind === 'comboView') { S.comboView = el.dataset.view; S.comboAll = false; renderBestOffs(S.data); } else if (kind === 'comboAll') { S.comboAll = !S.comboAll; renderBestOffs(S.data); } else if (kind === 'goal') { S.goal = el.dataset.goal; renderTie(); } else if (kind === 'stage') { S.stage = el.dataset.stage; app.renderTournamentMetaPanel(S.data); } else if (kind === 'metaAll') { S.metaAll = !S.metaAll; app.renderTournamentMetaPanel(S.data); } else if (kind === 'poles') { S.polesAll = !S.polesAll; renderPoles(); } else if (el.dataset.player) app.selectPlayerForTie(el.dataset.player);
        });
        document.addEventListener('toggle', (ev) => { const k = ev.target && ev.target.dataset && ev.target.dataset.fold; if (k) S.open[k] = ev.target.open; }, true);
    }

    return { toState, update, player, lastIn, line, renderTie, mustPlayHtml, metaHtml, stagesOf, bestOffsOf, renderBestOffs, _state: S };
});
