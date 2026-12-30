'use strict';
/**
 * Historia: minione turnieje runda po rundzie, meta z wyników i wszystkie mecze gracza.
 * Dane z archiwum (lib/archive.php), adres po # mówi, co jest otwarte.
 */
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) module.exports = factory();
    else root.LorcanaHistory = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    const STRIDE = 7; // [stół, gracz1, gracz2, wynik, gry1, gry2, gryRemis], patrz lib/archive.php
    const MELEE_ID_BASE = 1000000000;
    const PAGE = 50;
    const TOP_DECKS = 10;
    const FEW_MATCHES = 20;
    const INKS = {
        amber: ['Amber', '#FFA500'], amethyst: ['Amethyst', '#9966CC'], emerald: ['Emerald', '#50C878'],
        ruby: ['Ruby', '#E0115F'], sapphire: ['Sapphire', '#0F52BA'], steel: ['Steel', '#71797E']
    };

    // ----- obliczenia -----
    function eachMatch(packed, fn) {
        for (let i = 0; packed && i + STRIDE <= packed.length; i += STRIDE) {
            const [t, a, b, res, ga, gb, gd] = packed.slice(i, i + STRIDE);
            fn({ t, a, b, res, ga, gb, gd });
        }
    }
    const roundsOf = (doc) => Object.keys(doc.rounds).map(Number).sort((x, y) => x - y);
    const deckOf = (doc, id) => (doc.p[id] ? doc.p[id][1] : '');
    const nameOf = (doc, id) => (doc.p[id] && doc.p[id][0]) || `Gracz ${id}`;

    /** Tabela po rundzie: punkty, OMW%, GW%, OGW% liczone tak jak w Play Hub i Melee. */
    function standingsAfter(doc, round) {
        const floor = doc.source === 'melee' ? 1 / 3 : 0.33;
        const rows = new Map();
        const get = (id) => {
            if (!rows.has(id)) rows.set(id, { id, w: 0, l: 0, t: 0, gp: 0, gn: 0, opps: [] });
            return rows.get(id);
        };
        const add = (id, opp, res, won, lost, drawn) => {
            const r = get(id);
            r[res]++;
            r.gp += 3 * won + drawn;
            r.gn += won + lost + drawn;
            if (opp) r.opps.push(opp);
        };
        for (const n of roundsOf(doc).filter((x) => x <= round)) {
            eachMatch(doc.rounds[n], (m) => {
                if (!m.b) add(m.a, 0, m.res === 2 ? 'l' : 'w', m.res === 2 ? 0 : 2, m.res === 2 ? 2 : 0, 0);
                else if (m.res) {
                    add(m.a, m.b, m.res === 3 ? 't' : m.res === 1 ? 'w' : 'l', m.ga, m.gb, m.gd);
                    add(m.b, m.a, m.res === 3 ? 't' : m.res === 2 ? 'w' : 'l', m.gb, m.ga, m.gd);
                } else { get(m.a); get(m.b); }
            });
        }
        for (const r of rows.values()) {
            r.pts = 3 * r.w + r.t;
            r.mw = Math.max(floor, r.pts / (3 * Math.max(1, r.w + r.l + r.t)));
            r.gwRaw = r.gn ? r.gp / (3 * r.gn) : 0;
        }
        const avg = (r, f) => (r.opps.length ? r.opps.reduce((s, o) => s + f(rows.get(o)), 0) / r.opps.length : floor);
        for (const r of rows.values()) {
            r.omw = avg(r, (o) => o.mw);
            r.gw = Math.max(floor, r.gwRaw);
            r.ogw = avg(r, (o) => Math.max(floor, o.gwRaw));
        }
        const list = [...rows.values()].sort((x, y) => y.pts - x.pts || y.omw - x.omw || y.gw - x.gw || y.ogw - x.ogw);
        // Kto nie wszedł do dnia 2, zostaje na miejscu z końca dnia 1, za wszystkimi z dnia 2.
        const day1 = (doc.phases || []).length > 1 ? doc.phases[0] : 0;
        if (day1 && round > day1) {
            const day2 = new Set();
            for (const n of roundsOf(doc).filter((x) => x > day1 && x <= round)) eachMatch(doc.rounds[n], (m) => { day2.add(m.a); day2.add(m.b); });
            const before = new Map(standingsAfter(doc, day1).map((r) => [r.id, r.rank]));
            list.sort((x, y) => day2.has(y.id) - day2.has(x.id) || (day2.has(x.id) ? 0 : before.get(x.id) - before.get(y.id)));
        }
        list.forEach((r, i) => { r.rank = i + 1; });
        return list;
    }

    /** Po ostatniej rundzie bierzemy oficjalne miejsca, wcześniej liczymy sami. W top cucie zostaje tabela po swissie. */
    function tableFor(doc, round) {
        if (round !== doc.finRound || !doc.fin.length) {
            const upTo = Math.min(round, doc.swiss || round);
            return { round: upTo, official: false, rows: standingsAfter(doc, upTo) };
        }
        const mine = new Map(standingsAfter(doc, round).map((r) => [r.id, r]));
        const rows = [];
        for (let i = 0; i + 6 <= doc.fin.length; i += 6) {
            const [id, rank, pts, omw, gw, ogw] = doc.fin.slice(i, i + 6);
            const { w = 0, l = 0, t = 0 } = mine.get(id) || {};
            rows.push({ id, rank, pts, w, l, t, omw: omw / 10000, gw: gw / 10000, ogw: ogw / 10000 });
        }
        return { round, official: true, rows: rows.sort((a, b) => a.rank - b.rank) };
    }

    /** Wyniki talii w rundach od–do, w tym samym kształcie co archive_meta z serwera. */
    function metaOf(doc, from = 1, to = Infinity) {
        const d = {};
        const m = {};
        const seen = new Set();
        for (const n of roundsOf(doc).filter((x) => x >= from && x <= to)) {
            eachMatch(doc.rounds[n], (x) => {
                for (const id of [x.a, x.b]) {
                    const k = id && deckOf(doc, id);
                    if (!k) continue;
                    d[k] = d[k] || [0, 0, 0, 0, 0];
                    if (!seen.has(id)) { seen.add(id); d[k][0]++; }
                    if (n === doc.swiss + 1) d[k][4]++;
                }
                const a = deckOf(doc, x.a);
                const b = x.b ? deckOf(doc, x.b) : '';
                if (!x.res || !a || !b || a === b) return;
                d[a][x.res]++;
                d[b][x.res === 3 ? 3 : 3 - x.res]++;
                const swap = a > b;
                const key = swap ? `${b}|${a}` : `${a}|${b}`;
                m[key] = m[key] || [0, 0, 0];
                m[key][x.res === 3 ? 2 : swap ? 2 - x.res : x.res - 1]++;
            });
        }
        return { d, m };
    }

    function sumMeta(list) {
        const out = { d: {}, m: {} };
        for (const meta of list) {
            for (const part of ['d', 'm']) {
                for (const [k, v] of Object.entries(meta[part] || {})) {
                    out[part][k] = out[part][k] ? out[part][k].map((x, i) => x + v[i]) : v.slice();
                }
            }
        }
        return out;
    }

    const winRate = (w, l) => (w + l ? w / (w + l) : null);
    /** Mecze talii a przeciw b z perspektywy a. */
    function matchup(meta, a, b) {
        const v = meta.m[a < b ? `${a}|${b}` : `${b}|${a}`];
        if (!v) return null;
        const [w, l] = a < b ? v : [v[1], v[0]];
        return { w, l, t: v[2], n: w + l + v[2], rate: winRate(w, l) };
    }
    function deckRows(meta) {
        const rows = Object.entries(meta.d).map(([k, [n, w, l, t, top]]) => ({ k, n, w, l, t, top, rate: winRate(w, l) }));
        const known = rows.reduce((s, r) => s + r.n, 0);
        rows.forEach((r) => { r.share = known ? r.n / known : 0; });
        return { known, rows: rows.sort((a, b) => b.n - a.n || (a.k < b.k ? -1 : 1)) };
    }

    function playerTotals(events) {
        const sum = { w: 0, l: 0, t: 0, own: {}, vs: {} };
        for (const e of events) {
            for (const g of e.games) {
                if (!g.res) continue;
                sum[g.res]++;
                for (const [part, k] of [['own', e.deck], ['vs', g.oppDeck]]) {
                    if (!k || !g.opp) continue;
                    sum[part][k] = sum[part][k] || { k, w: 0, l: 0, t: 0 };
                    sum[part][k][g.res]++;
                }
            }
        }
        return sum;
    }

    const api = { standingsAfter, tableFor, metaOf, sumMeta, matchup, deckRows, playerTotals, eachMatch, roundsOf };
    if (typeof document === 'undefined') return api;

    // ----- strona -----
    const byId = (id) => document.getElementById(id);
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const pct = (v, digits = 1) => (v == null ? '–' : `${(100 * v).toFixed(digits).replace('.', ',')}%`);
    const plural = (n, one, few, many) => `${n} ${n === 1 ? one : n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14) ? few : many}`;
    const day = (iso) => (iso ? iso.split('-').reverse().join('.') : '–');
    const deckInks = (k) => (k ? k.split('/').map((x) => INKS[x] || [x, '#888888']) : []);
    const deckName = (k) => deckInks(k).map((x) => x[0]).join(' / ');
    const dots = (k) => (k ? `<span class="ink-pair" title="${esc(deckName(k))}">${deckInks(k).map((x) => `<span class="ink-dot" style="background:${x[1]}"></span>`).join('')}</span>` : '');
    const deckLabel = (k) => `<span class="meta-name">${dots(k)}${esc(deckName(k))}</span>`;
    const fold = (s) => String(s).toLowerCase().replace(/ł/g, 'l').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const record = (r) => `${r.w}-${r.l}-${r.t}`;
    const playerKey = (doc, id) => (doc.source === 'melee' ? `m${id}` : String(id));
    const playerLink = (doc, id) => `<a class="h-player" href="#gracz/${playerKey(doc, id)}">${dots(deckOf(doc, id))}<span>${esc(nameOf(doc, id))}</span></a>`;

    const S = { events: null, meta: null, docs: new Map(), route: [], query: '', page: 1, from: 1, to: 0, off: new Set(), player: null };
    let seq = 0;

    async function get(action, params = '') {
        const res = await fetch(`api.php?action=${action}${params}`, { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || data.error) throw new Error((data && data.error) || 'Serwer nie odpowiedział. Odśwież stronę.');
        return data;
    }
    const loadEvents = async () => { S.events = S.events || (await get('archive_events')).events; return S.events; };
    async function loadDoc(id) {
        if (!S.docs.has(id)) S.docs.set(id, await get('archive_event', `&eventId=${encodeURIComponent(id)}`));
        return S.docs.get(id);
    }

    const setTitle = (title, pills = []) => {
        byId('historyTitle').textContent = title;
        byId('historyPills').innerHTML = pills.filter(Boolean).map((p) => `<li>${p}</li>`).join('');
        document.title = `${title} · Analityka karciana`;
    };
    const panel = (title, body, extra = '') => `<section class="panel"><h2 class="panel-title">${title}${extra}</h2>${body}</section>`;
    const table = (head, rows, cls = '') => `<div class="table-responsive"><table class="mini-table h-table ${cls}"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
    const searchBox = (placeholder) => `<div class="toolbar"><input type="search" data-h="query" value="${esc(S.query)}" placeholder="${placeholder}" aria-label="${placeholder}" autocomplete="off"></div>`;

    function paged(list, render) {
        const pages = Math.max(1, Math.ceil(list.length / PAGE));
        S.page = Math.min(Math.max(1, S.page), pages);
        const body = render(list.slice((S.page - 1) * PAGE, S.page * PAGE));
        return pages === 1 ? body : `${body}<div class="pagination-bar"><button type="button" class="pagination-btn" data-h="page" data-v="${S.page - 1}" ${S.page === 1 ? 'disabled' : ''}>Wstecz</button><span>${S.page} z ${pages}</span><button type="button" class="pagination-btn" data-h="page" data-v="${S.page + 1}" ${S.page === pages ? 'disabled' : ''}>Dalej</button></div>`;
    }

    // ----- meta -----
    function matrixHtml(meta, rows) {
        const top = rows.slice(0, TOP_DECKS);
        if (top.length < 2 || !Object.keys(meta.m).length) return '';
        const cell = (a, b) => {
            if (a === b) return '<td class="h-mirror">–</td>';
            const x = matchup(meta, a, b);
            if (!x || x.rate == null) return '<td></td>';
            const tint = x.w + x.l < 5 ? 0 : Math.min(0.55, Math.abs(x.rate - 0.5) * 2);
            return `<td style="background:rgba(${x.rate >= 0.5 ? '42,137,51' : '176,42,72'},${tint.toFixed(2)})" title="${esc(deckName(a))} przeciw ${esc(deckName(b))}: ${record(x)}">${pct(x.rate, 0)}<small>${plural(x.n, 'mecz', 'mecze', 'meczów')}</small></td>`;
        };
        return `<h3 class="sub-title">Talia na talię</h3><p class="hint">Ile meczów wygrywa talia z wiersza przeciw talii z kolumny. Tło pojawia się od 5 rozstrzygniętych meczów.</p>
            ${table(['', ...top.map((r) => dots(r.k))], top.map((r) => `<tr><td>${deckLabel(r.k)}</td>${top.map((c) => cell(r.k, c.k)).join('')}</tr>`), 'h-matrix')}`;
    }
    /** Udział talii w kolejnych kolumnach (rundy albo turnieje). */
    function trendHtml(title, hint, columns, rows) {
        if (columns.length < 2) return '';
        const cols = columns.map((c) => ({ ...c, share: new Map(deckRows(c.meta).rows.map((r) => [r.k, r.share])) }));
        const body = rows.slice(0, TOP_DECKS).map((r) => {
            const max = Math.max(...cols.map((c) => c.share.get(r.k) || 0));
            return `<tr><td>${deckLabel(r.k)}</td>${cols.map((c) => { const v = c.share.get(r.k) || 0; return `<td class="${v && v === max ? 'h-max' : ''}">${v ? pct(v, 0) : '–'}</td>`; }).join('')}</tr>`;
        });
        return `<h3 class="sub-title">${title}</h3><p class="hint">${hint}</p>${table(['', ...cols.map((c) => c.label)], body, 'h-matrix')}`;
    }
    function decksHtml(meta, withTop) {
        const { known, rows } = deckRows(meta);
        const body = rows.map((r) => `<tr class="${r.w + r.l + r.t < FEW_MATCHES ? 'dead' : ''}"><td>${deckLabel(r.k)}</td><td>${r.n}</td><td>${pct(r.share)}</td><td>${record(r)}</td><td><b>${pct(r.rate)}</b></td>${withTop ? `<td>${r.top || '–'}</td>` : ''}</tr>`);
        return { known, rows, html: table(['Talia', 'Graczy', 'Udział', 'W-P-R', 'Wygrane', ...(withTop ? ['Top cut'] : [])], body) };
    }
    const RATE_NOTE = `Procent wygranych bez remisów i bez meczów dwóch takich samych talii. Wyszarzone talie mają mniej niż ${FEW_MATCHES} meczów.`;

    // ----- widoki -----
    async function viewEvents() {
        const events = await loadEvents();
        return () => {
            setTitle('Historia turniejów', [events.length ? plural(events.length, 'turniej', 'turnieje', 'turniejów') : '']);
            if (!events.length) return panel('Turnieje', '<p>Archiwum jest jeszcze puste. Każdy turniej otwarty na stronie głównej zapisuje się tu sam, a starsze można dograć w <a href="admin.php">panelu admina</a>.</p>');
            const q = fold(S.query);
            const list = events.filter((e) => fold(`${e.name} ${e.game} ${day(e.date)}`).includes(q));
            return panel('Turnieje', searchBox('Szukaj turnieju') + paged(list, (rows) => table(['Data', 'Turniej', 'Graczy', 'Rundy', 'Talie'], rows.map((e) => `<tr><td>${day(e.date)}</td><td><a href="#turniej/${e.id}">${esc(e.name)}</a>${e.completed ? '' : ' <span class="tag">trwa</span>'}${e.source === 'melee' ? ' <span class="tag">Melee</span>' : ''}</td><td>${e.players}</td><td>${e.rounds}${e.missing ? ` z ${e.rounds + e.missing}` : ''}</td><td>${e.decks ? 'znane' : '–'}</td></tr>`))));
        };
    }

    const roundName = (doc, n) => {
        if (!doc.swiss || n <= doc.swiss) return `R${n}`;
        const tables = doc.rounds[n].length / STRIDE;
        return tables === 1 ? 'Finał' : `Top ${tables * 2}`;
    };
    async function viewEvent([, id, view = 'wyniki', roundArg]) {
        const doc = await loadDoc(id);
        const rounds = roundsOf(doc);
        const last = rounds[rounds.length - 1];
        const round = rounds.includes(Number(roundArg)) ? Number(roundArg) : view === 'tabela' ? last : rounds[0];
        const hasDecks = Object.values(doc.p).some((p) => p[1]);
        if (!S.to || !rounds.includes(S.to)) { S.from = rounds[0]; S.to = last; }
        const missing = Object.keys(doc.rid).filter((r) => !doc.done.includes(Number(r)));
        return () => {
            setTitle(doc.name, [day(doc.date), `Graczy <b>${doc.players}</b>`, `Rund swiss <b>${doc.swiss}</b>`, doc.cut ? `Top cut <b>${doc.cut}</b>` : '', doc.completed ? '' : 'Trwa']);
            const tab = (v, text) => `<a class="${v === view ? 'active' : ''}" href="#turniej/${doc.id}/${v}${v === 'meta' ? '' : `/${round}`}">${text}</a>`;
            let html = `<nav class="tabs h-tabs" aria-label="Widok">${tab('wyniki', 'Wyniki rund')}${tab('tabela', 'Tabela po rundzie')}${hasDecks ? tab('meta', 'Meta') : ''}</nav>`;
            if (missing.length) html += `<p class="hint">Brakuje jeszcze ${missing.length === 1 ? 'rundy' : 'rund'} ${missing.join(', ')}. Punkty i meta są bez ${missing.length === 1 ? 'niej' : 'nich'}.</p>`;
            if (view === 'meta' && hasDecks) return html + eventMeta(doc, rounds);
            html += `<nav class="tabs h-tabs" aria-label="Runda">${rounds.map((n) => `<a class="${n === round ? 'active' : ''}" href="#turniej/${doc.id}/${view}/${n}">${roundName(doc, n)}</a>`).join('')}</nav>`;
            const q = fold(S.query);
            const hit = (...ids) => !q || ids.some((x) => x && (fold(nameOf(doc, x)).includes(q) || fold(deckName(deckOf(doc, x))).includes(q)));
            if (view === 'tabela') {
                const t = tableFor(doc, round);
                const title = t.official && doc.completed ? 'Klasyfikacja końcowa' : `Tabela po rundzie ${t.round}`;
                return html + panel(title, `${t.round < round ? '<p class="hint">Top cut nie zmienia tabeli swissa.</p>' : ''}${searchBox('Szukaj gracza albo talii')}` + paged(t.rows.filter((r) => hit(r.id)), (rows) => table(['Msc', 'Gracz', 'Pkt', 'W-P-R', 'OMW%', 'GW%', 'OGW%'], rows.map((r) => `<tr><td><b>${r.rank}.</b></td><td>${playerLink(doc, r.id)}</td><td><b>${r.pts}</b></td><td>${record(r)}</td><td>${pct(r.omw, 2)}</td><td>${pct(r.gw, 2)}</td><td>${pct(r.ogw, 2)}</td></tr>`))));
            }
            const list = [];
            eachMatch(doc.rounds[round], (m) => { if (hit(m.a, m.b) || (q && String(m.t) === q)) list.push(m); });
            const score = (m) => (!m.b ? (m.res === 2 ? 'walkower' : 'bye') : m.res ? `${m.ga}-${m.gb}${m.gd ? `-${m.gd}` : ''}` : 'brak');
            const side = (m, who) => { const pid = who === 1 ? m.a : m.b; return `<td class="${!m.res || !pid ? '' : m.res === 3 ? 'drew' : m.res === who ? 'won' : 'lost'}">${pid ? playerLink(doc, pid) : '–'}</td>`; };
            return html + panel(`Wyniki, ${round <= doc.swiss || !doc.swiss ? `runda ${round}` : roundName(doc, round)}`, searchBox('Szukaj gracza, talii albo stołu') + paged(list, (rows) => `<table class="pairings-table"><tbody>${rows.map((m) => `<tr><td class="table-tile"><small>Stół</small><strong>${m.t || '–'}</strong></td>${side(m, 1)}<td class="score-box">${score(m)}</td>${side(m, 2)}</tr>`).join('')}</tbody></table>`));
        };
    }
    function eventMeta(doc, rounds) {
        const pick = (name, value) => `<select data-h="${name}" aria-label="${name === 'from' ? 'Od rundy' : 'Do rundy'}">${rounds.map((n) => `<option value="${n}" ${n === value ? 'selected' : ''}>${roundName(doc, n)}</option>`).join('')}</select>`;
        const used = rounds.filter((n) => n >= S.from && n <= S.to);
        const meta = metaOf(doc, S.from, S.to);
        const hasCut = used.includes(doc.swiss + 1);
        const decks = decksHtml(meta, hasCut);
        const played = new Set();
        used.forEach((n) => eachMatch(doc.rounds[n], (m) => { played.add(m.a); if (m.b) played.add(m.b); }));
        return panel('Meta z wyników rund', `<div class="pick-row h-range"><span>Rundy od</span>${pick('from', S.from)}<span>do</span>${pick('to', S.to)}</div>
            <p class="hint">Talie znane u ${decks.known} z ${played.size} graczy, którzy grali w tych rundach. ${RATE_NOTE}</p>${decks.html}
            ${matrixHtml(meta, decks.rows)}
            ${trendHtml('Udział talii w kolejnych rundach', 'Kto jeszcze gra. Pogrubiona jest runda z największym udziałem.', used.map((n) => ({ label: roundName(doc, n), meta: metaOf(doc, n, n) })), decks.rows)}`);
    }

    async function viewMeta() {
        const [events, meta] = await Promise.all([loadEvents(), S.meta || get('archive_meta').then((r) => r.meta)]);
        S.meta = meta;
        const all = events.filter((e) => meta[e.id]);
        return () => {
            const on = all.filter((e) => !S.off.has(e.id));
            setTitle('Meta z minionych turniejów', [all.length ? `${on.length} z ${plural(all.length, 'turnieju', 'turniejów', 'turniejów')}` : '']);
            if (!all.length) return panel('Meta', '<p>Nie ma jeszcze turnieju ze znanymi taliami. Play Hub podaje kolory talii dopiero od listopada 2026.</p>');
            const picks = `<details class="fold" ${all.length > 1 ? 'open' : ''}><summary>Turnieje w zestawieniu</summary><div class="h-checks">${all.map((e) => `<label><input type="checkbox" data-h="event" value="${e.id}" ${S.off.has(e.id) ? '' : 'checked'}><span>${esc(e.name)} <small>${day(e.date)}, ${plural(e.players, 'gracz', 'graczy', 'graczy')}</small></span></label>`).join('')}</div></details>`;
            if (!on.length) return panel('Meta', `${picks}<p>Zaznacz przynajmniej jeden turniej.</p>`);
            const sum = sumMeta(on.map((e) => meta[e.id]));
            const decks = decksHtml(sum, Object.values(sum.d).some((v) => v[4]));
            return panel('Talie', `${picks}<p class="hint">${plural(decks.known, 'talia', 'talie', 'talii')}, po jednej na gracza w turnieju. ${RATE_NOTE}</p>${decks.html}${matrixHtml(sum, decks.rows)}
                ${trendHtml('Udział talii w kolejnych turniejach', 'Od najstarszego. Pogrubiony jest turniej z największym udziałem.', on.slice().reverse().map((e) => ({ label: `<a href="#turniej/${e.id}/meta">${esc(e.name)}</a><small>${day(e.date)}</small>`, meta: meta[e.id] })), decks.rows)}`);
        };
    }

    const RES = { w: ['ok', 'wygrana'], l: ['bad', 'porażka'], t: ['', 'remis'] };
    async function viewPlayer([, key]) {
        const p = key ? await get('archive_player', `&id=${encodeURIComponent(key)}`) : null;
        return () => {
            const search = panel('Szukaj gracza', `<input type="search" id="historyPlayerSearch" placeholder="Nick gracza" aria-label="Nick gracza" autocomplete="off"><ul class="mini-list" id="historyPlayerResults" aria-live="polite"></ul>`);
            if (!p) { setTitle('Historia gracza'); return search; }
            const sum = playerTotals(p.events);
            const best = p.events.filter((e) => e.rank && e.completed).sort((a, b) => a.rank - b.rank)[0];
            setTitle(p.name, [plural(p.events.length, 'turniej', 'turnieje', 'turniejów')]);
            const decks = (part) => Object.values(sum[part]).sort((a, b) => b.w + b.l + b.t - (a.w + a.l + a.t));
            const deckTable = (title, rows) => (rows.length ? `<div><h3 class="sub-title">${title}</h3>${table(['Talia', 'W-P-R', 'Wygrane'], rows.map((r) => `<tr><td>${deckLabel(r.k)}</td><td>${record(r)}</td><td><b>${pct(winRate(r.w, r.l), 0)}</b></td></tr>`))}</div>` : '');
            const facts = `<div class="cut-facts cut-facts--5"><div><small>Mecze W-P-R</small><b>${record(sum)}</b></div><div><small>Wygrane bez remisów</small><b>${pct(winRate(sum.w, sum.l))}</b></div><div><small>Najlepsze miejsce</small><b>${best ? `${best.rank}. z ${best.players}` : '–'}</b></div></div>`;
            const event = (e, i) => {
                const r = playerTotals([e]);
                return `<details class="panel" ${i === 0 ? 'open' : ''}><summary class="panel-title">${dots(e.deck)}<span>${esc(e.name)}</span><small>${day(e.date)}${e.rank ? `, ${e.rank}. miejsce z ${e.players}` : ''}, ${record(r)}</small></summary>
                    ${e.rank ? `<p class="hint">${e.points} pkt, OMW% ${pct(e.omw / 10000, 2)}, GW% ${pct(e.gw / 10000, 2)}, OGW% ${pct(e.ogw / 10000, 2)}. <a href="#turniej/${e.id}">Cały turniej</a></p>` : `<p class="hint"><a href="#turniej/${e.id}">Cały turniej</a></p>`}
                    ${e.missing ? `<p class="hint">Brakuje jeszcze ${plural(e.missing, 'rundy', 'rund', 'rund')} tego turnieju.</p>` : ''}
                    ${table(['Runda', 'Stół', 'Rywal', 'Wynik'], e.games.map((g) => `<tr><td><a href="#turniej/${e.id}/wyniki/${g.round}">${e.swiss && g.round > e.swiss ? 'Top cut' : `R${g.round}`}</a></td><td>${g.table || '–'}</td><td>${g.opp ? `<a class="h-player" href="#gracz/${g.opp}">${dots(g.oppDeck)}<span>${esc(g.oppName)}</span></a>` : g.res === 'l' ? 'walkower' : 'bye'}</td><td>${g.res ? `<b class="${RES[g.res][0]}">${RES[g.res][1]}</b>${g.opp ? ` ${g.my}-${g.their}` : ''}` : 'brak wyniku'}</td></tr>`))}</details>`;
            };
            return search + panel('Razem', `${facts}<div class="meta-cols h-half">${deckTable('Czym grał', decks('own'))}${deckTable('Przeciw czemu', decks('vs'))}</div>`) + p.events.map(event).join('');
        };
    }

    let searchTimer = null;
    let searchSeq = 0;
    function searchPlayers(q) {
        clearTimeout(searchTimer);
        const mine = ++searchSeq;
        const host = byId('historyPlayerResults');
        if (q.trim().length < 2) { host.innerHTML = ''; return; }
        searchTimer = setTimeout(async () => {
            let html;
            try {
                const { players } = await get('archive_players', `&q=${encodeURIComponent(q.trim())}`);
                html = players.length ? players.map((p) => `<li><i>${p.events}×</i><span><a href="#gracz/${esc(p.id)}">${esc(p.name)}</a></span><em>${p.id.startsWith('m') ? 'Melee, ' : ''}ostatnio ${day(p.last)}</em></li>`).join('') : '<li><span>Nikogo takiego nie ma w archiwum.</span></li>';
            } catch (e) { html = `<li><span>${esc(e.message)}</span></li>`; }
            if (mine === searchSeq && byId('historyPlayerResults')) byId('historyPlayerResults').innerHTML = html;
        }, 250);
    }

    let render = null;
    const VIEWS = { turnieje: viewEvents, turniej: viewEvent, meta: viewMeta, gracz: viewPlayer };
    function paint() { byId('historyRoot').innerHTML = render(); }
    async function route() {
        const next = decodeURIComponent(window.location.hash.slice(1)).split('/').filter(Boolean);
        const view = VIEWS[next[0]] ? next : ['turnieje'];
        const mine = ++seq;
        // Szukany gracz zostaje przy zmianie rundy, a znika przy przejściu gdzie indziej.
        const same = view[0] === S.route[0] && view[1] === S.route[1];
        if (!same) { S.query = ''; S.to = 0; }
        S.page = 1;
        S.route = view;
        const main = { turniej: 'turnieje' }[view[0]] || view[0];
        document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === main));
        if (!same) byId('historyRoot').innerHTML = '<p class="hint">Wczytuję…</p>';
        try {
            const r = await VIEWS[view[0]](view);
            if (mine !== seq) return;
            render = r;
            paint();
            if (!same) window.scrollTo({ top: 0, behavior: 'instant' });
        } catch (e) {
            if (mine !== seq) return;
            setTitle('Historia');
            byId('historyRoot').innerHTML = panel('Nie udało się', `<p>${esc(e.message)}</p>`);
        }
    }

    document.addEventListener('input', (ev) => {
        if (ev.target.id === 'historyPlayerSearch') { searchPlayers(ev.target.value); return; }
        if (ev.target.dataset.h !== 'query') return;
        S.query = ev.target.value;
        S.page = 1;
        const at = ev.target.selectionStart;
        paint();
        const box = document.querySelector('[data-h="query"]');
        box.focus();
        box.setSelectionRange(at, at);
    });
    document.addEventListener('change', (ev) => {
        const kind = ev.target.dataset.h;
        const v = Number(ev.target.value);
        if (kind === 'from') { S.from = v; S.to = Math.max(S.to, v); } else if (kind === 'to') { S.to = v; S.from = Math.min(S.from, v); } else if (kind === 'event') { if (ev.target.checked) S.off.delete(v); else S.off.add(v); } else return;
        paint();
    });
    document.addEventListener('click', (ev) => {
        const el = ev.target.closest('[data-h="page"]');
        if (!el) return;
        S.page = Number(el.dataset.v);
        paint();
        byId('historyRoot').scrollIntoView();
    });
    window.addEventListener('hashchange', route);
    route();
    return api;
});
