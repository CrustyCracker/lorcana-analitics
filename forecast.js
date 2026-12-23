'use strict';
/**
 * Przewidywany cut na żywo: jaki będzie próg i z jaką szansą, szanse i miejsce każdego gracza,
 * ile stołów musi grać w ostatniej rundzie, „remis czy gra?”, etapy mety i drabinka.
 * Same obliczenia, bez ekranu. W przeglądarce: LorcanaForecast, w workerze i testach: to samo API.
 *
 * d = { roundNo, swissRounds, day1Rounds, standingsRound, cut, topCut,
 *       pairings: [{ t, a: { u, n }, b, bye, done, draw, winner }],
 *       standings: [{ u, n, rank, pts, omw, gw, drop }],
 *       hist: { u: "id,id,b" }, histRound }  (b = bye, l = przegrana bez rywala)
 */
(function (root, factory) {
    const api = factory();
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.LorcanaForecast = api;
})(typeof self !== 'undefined' ? self : this, function () {

const Cut = (() => {
    // „Remis czy gra?” – symulacja Monte Carlo reszty swissa i porównanie nagród.
    //
    // Kolejność w tabeli Play Hub: punkty → OMW% → GW% → OGW%. Wzory sprawdzone na prawdziwych tabelach 22 Set Champów
    // (2234 wiersze, zgodność co do zaokrągleń):
    //   MW% gracza = max(0,33; punkty / (3 × rozegrane rundy)), bye liczy się jako wygrana,
    //   OMW% = średnia MW% wszystkich dotychczasowych rywali, runda z bye nie dodaje rywala.
    // OMW% zmienia się więc także przez to, jak grają dalej Twoi dawni rywale.

    const P_DRAW = 0.06;  // zwykły mecz: remis z czasu
    const P_ID = 0.7;     // ostatnia runda: jak często dochodzi do remisu, gdy wystarcza obu graczom
    const P_OK = 0.5;     // następny rywal zgodzi się na remis, o który poprosisz (założenie)
    const FLOOR = 0.33;   // Play Hub używa 0,33, nie 1/3; Melee ma dokładnie 1/3 i podaje to w d.floor
    const KEYS = ["win", "draw", "loss"], PTS = { win: 3, draw: 1, loss: 0 };

    /** Punkty GPL: 1. → 5, 2. → 4, top 4 → 3, top 8 → 2, top 16 → 1. Ponad 24 graczy: +1 dla całego top 16. */
    const POINTS_BIG = 24;
    function points(place, players) {
      if (!place || !players || place > 16) return 0;
      const base = place === 1 ? 5 : place === 2 ? 4 : place <= 4 ? 3 : place <= 8 ? 2 : 1;
      return base + (players > POINTS_BIG ? 1 : 0);
    }
    /** Oficjalny top cut wg liczby graczy (Tournament Rules 3.2): 8 – brak, 9–16 – top 4, od 17 – top 8. 0 = bez cutu. */
    const officialCut = n => n <= 8 ? 0 : n <= 16 ? 4 : 8;

    // Co daje dane miejsce po swissie. W top cucie każdy mecz to 50/50, więc finał osiąga 2 z cut graczy itd.
    // top8: promka, top2: finał, first: invite do LQ i mata, gpl: punkty w rankingu drużyny.
    const GOALS = ["cut", "top8", "top2", "first", "gpl"];
    function rewards(rank, cut, n) {
      if (!cut) return { cut: 0, top8: +(rank <= 8), top2: +(rank <= 2), first: +(rank === 1), gpl: points(rank, n) };
      if (rank > cut) return { cut: 0, top8: +(rank <= 8), top2: 0, first: 0, gpl: points(rank, n) };
      let gpl = points(1, n) / cut;
      for (let lo = 1; lo < cut; lo *= 2) gpl += lo * points(2 * lo, n) / cut;
      return { cut: 1, top8: Math.min(1, 8 / cut), top2: Math.min(1, 2 / cut), first: 1 / cut, gpl };
    }

    // Deterministyczny generator, żeby wynik nie skakał przy każdym odświeżeniu ekranu.
    function rng(seed) {
      let a = seed >>> 0;
      return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    }

    // ----- umówione remisy (ID) w ostatniej rundzie -----
    // Stawki z ostatniej rundy dwóch DLC (Londyn i grudzień 2026): remisem skończyło się 25 z 30 stołów, na których
    // opłacał się obu graczom, a z pozostałych stołów czołówki żaden.
    const P_ID_DLC = 0.82, P_DRAW_DLC = 0.08;
    const SURE = 1.3; // zapas, przy którym gracz uznaje cel za pewny
    // Ilu graczy ma co najmniej x punktów (tablica malejąco).
    function atLeast(desc, x) { let lo = 0, hi = desc.length; while (lo < hi) { const m = (lo + hi) >> 1; if (desc[m] >= x) lo = m + 1; else hi = m; } return lo; }
    // Oczekiwana liczba osób przed graczem, który skończy z x pkt, gdy reszta gra o wygraną.
    function aheadOf(desc, x, soft, own, drew) {
      const ge = v => atLeast(desc, v);
      let n = ge(x + 1) + 0.5 * (ge(x - 2) - ge(x + 1)), self = own > x ? 1 : own > x - 3 ? 0.5 : 0;
      if (!soft) { n += 0.25 * (ge(x) - ge(x + 1)) + 0.25 * (ge(x - 3) - ge(x - 2)); self += (own === x ? 0.25 : 0) + (own === x - 3 ? 0.25 : 0); }
      return n - self * (drew ? 2 : 1) + (drew && !soft ? 0.5 : 0);
    }
    function wantsDraw(desc, pts, goals) {
      let settled = false, chasing = false;
      for (const g of goals) {
        const after = gain => aheadOf(desc, pts + gain, g.soft, pts, gain === 1);
        if (after(0) * SURE < g.size) { settled = true; continue; }
        if (after(1) < g.size) return true;
        if (after(3) * SURE < g.size) chasing = true;
      }
      return settled && !chasing;
    }
    /** Czy obu graczom opłaca się remis przy którymś z celów [{ size, soft }]. desc: punkty wszystkich przed ostatnią rundą, malejąco. */
    const bothWantDraw = (desc, a, b, goals) => wantsDraw(desc, a, goals) && (a === b || wantsDraw(desc, b, goals));

    /**
     * d: stan turnieju ({ pairings, standings, roundNo, standingsRound, swissRounds, cut, topCut, hist? })
     *    hist: { idGracza: "id,id,b" } – dotychczasowi rywale (b = bye, l = przegrana bez rywala). Bez tego OMW% jest przybliżone.
     * u: id gracza w Play Hub. opts.cut nadpisuje wielkość cutu (0 = bez cutu), opts.iters liczbę symulacji.
     * opts.soft: miękki cut – wchodzą wszyscy z tyloma punktami, co gracz na ostatnim miejscu (zaproszenia na DLC).
     * Zwraca null, gdy nie da się policzyć (top cut, bye, mecz zakończony…).
     * win/draw/loss: szansa na top cut (bez cutu: na 1. miejsce). goals/oppGoals: nagrody po każdym wyniku TWOJEGO meczu.
     * plan: gdy została jeszcze jedna runda – nagrody po każdej parze wyników [teraz][potem].
     */
    function cutChances(d, u, opts = {}) {
      if (!d || d.topCut || !d.roundNo || !d.swissRounds || d.roundNo > d.swissRounds) return null;
      const mine = d.pairings.find(m => m.a?.u === u || m.b?.u === u);
      if (!mine || mine.bye || !mine.b || mine.done) return null;
      const oppU = mine.a.u === u ? mine.b.u : mine.a.u;

      // Stan po ostatniej rundzie z tabelą.
      const before = !!d.standingsRound && d.standingsRound < d.roundNo;
      const baseRounds = before ? d.standingsRound : d.roundNo - 1;
      const hist = d.hist && d.histRound === d.roundNo - 1 && baseRounds === d.roundNo - 1 ? d.hist : null;
      const st = new Map((before ? d.standings : []).map(s => [s.u, s]));
      // Play Hub czasem oddaje niepełną tabelę – bez punktów obu graczy wynik byłby zmyślony.
      if (d.roundNo > 1 && (!st.has(u) || !st.has(oppU))) return null;
      const ids = new Map(), P = [];
      const add = (x, active, out = false) => {
        if (x == null) return;
        if (ids.has(x)) { if (active) { P[ids.get(x)].active = true; P[ids.get(x)].out = false; } return; }
        const s = st.get(x);
        ids.set(x, P.length);
        P.push({ pts: s?.pts ?? 0, omw: s?.omw ?? 0.5, gw: s?.gw ?? 0.5, active, out, opps: [], played: baseRounds });
      };
      for (const m of d.pairings) { add(m.a?.u, true); add(m.b?.u, true); }
      // Kto zrezygnował, nie zajmuje miejsca w cucie, ale jego wynik nadal liczy się do OMW% rywali.
      for (const s of d.standings || []) add(s.u, false, !!s.drop);
      if (hist) for (const [x, i] of [...ids]) {
        const l = String(hist[x] || "").split(",").filter(Boolean);
        P[i].played = l.length;
        P[i].opps = l.filter(o => o !== "b" && o !== "l").map(o => ids.get(Number(o))).filter(o => o != null);
      }
      const soft = !!opts.soft;
      const N = P.length, n = P.filter(p => !p.out).length;
      const cut = opts.cut ?? d.cut ?? officialCut(n);
      if (cut && n <= cut) return { cut, soft, players: n, all: true };

      const me = ids.get(u), opp = ids.get(oppU);
      const table = d.pairings.filter(m => m.a?.u != null).map(m => ({ a: ids.get(m.a.u), b: m.b?.u != null ? ids.get(m.b.u) : null, bye: m.bye || m.b?.u == null, free: m.loss ? 0 : 3, done: m.done, w: m.winner == null ? null : ids.get(m.winner), draw: m.draw }));
      const left = d.swissRounds - d.roundNo; // rundy po bieżącej
      const iters = opts.iters || (n > 1000 ? 120 : n > 120 ? 500 : 1500);
      const pts = new Float64Array(N), played = new Float64Array(N);
      const order = P.map((_, i) => i).filter(i => P[i].active);
      const idLine = cut || 1;
      let fresh, lastBefore, res; // nowi rywale i wyniki stołów w tej symulacji; punkty przed ostatnią rundą

      const mw = i => Math.max(d.floor || FLOOR, played[i] ? pts[i] / (3 * played[i]) : 0);
      function omw(i) {
        let s = 0, c = 0;
        if (hist) for (const o of P[i].opps) { s += mw(o); c++; }
        else { s = P[i].omw * baseRounds; c = baseRounds; }
        for (const o of fresh[i]) { s += mw(o); c++; }
        return c ? s / c : 0;
      }
      function rankOf(i, tie) {
        const mineOmw = omw(i);
        let ahead = 0;
        for (let j = 0; j < N; j++) {
          if (j === i || P[j].out || pts[j] < pts[i]) continue;
          if (pts[j] > pts[i]) { ahead++; continue; }
          const x = omw(j) - mineOmw || 0, y = P[j].gw - P[i].gw;
          if (x > 1e-6 || (x >= -1e-6 && (y > 1e-6 || (y >= -1e-6 && tie < 0.5)))) ahead++;
        }
        return ahead + 1;
      }
      const play = rand => { const x = rand(); return x < P_DRAW ? 1 : x < (1 + P_DRAW) / 2 ? 3 : 0; };
      const goals = [{ size: idLine, soft }];
      const descPts = () => order.map(i => pts[i]).sort((x, y) => y - x);
      const safe = (a, b, line) => soft ? bothWantDraw(line, pts[a], pts[b], goals) : pts[a] >= line + 1 && pts[b] >= line + 1;
      const lineOf = () => { const s = descPts(); if (soft) return s; return s.length > idLine ? s[idLine] : -1; };
      const meet = (a, b, ra) => { pts[a] += ra; pts[b] += ra === 1 ? 1 : 3 - ra; played[a]++; played[b]++; fresh[a].push(b); fresh[b].push(a); };

      // Bieżąca runda + pozostałe. Zwraca pary ostatniej rundy: [gracz] = rywal (-1 = bye).
      function simulate(rand, myRes) {
        fresh = Array.from({ length: N }, () => []);
        for (let i = 0; i < N; i++) { pts[i] = P[i].pts; played[i] = P[i].played; }
        const line = left ? 0 : lineOf();
        res = table.map(t => {
          const id = rand(), r = play(rand); // zawsze tyle samo losowań – te same stoły w każdym wariancie
          if (t.bye) return t.free;
          if (t.done) return t.draw || t.w == null ? 1 : t.w === t.a ? 3 : 0;
          if (t.a === me) return myRes;
          if (t.b === me) return myRes === 1 ? 1 : 3 - myRes;
          return !left && safe(t.a, t.b, line) && id < P_ID ? 1 : r;
        });
        table.forEach((t, k) => { if (t.bye) { pts[t.a] += t.free; played[t.a]++; } else meet(t.a, t.b, res[k]); });
        let last = null;
        for (let r = 1; r <= left; r++) {
          last = r === left ? new Map() : null;
          if (last) lastBefore = pts.slice();
          const key = new Map(order.map(i => [i, rand()]));
          const ord = order.slice().sort((x, y) => pts[y] - pts[x] || key.get(x) - key.get(y));
          const ln = last ? lineOf() : 0, used = new Set();
          const pairs = [];
          for (let i = 0; i < ord.length; i++) {
            const a = ord[i]; if (used.has(a)) continue; used.add(a);
            // Najbliższy w tabeli, z którym jeszcze nie grał (gdy nie ma – po prostu najbliższy).
            let b = -1, first = -1;
            for (let j = i + 1; j < ord.length && j < i + 40; j++) {
              const q = ord[j]; if (used.has(q)) continue;
              if (first < 0) first = q;
              if (!P[a].opps.includes(q) && !fresh[a].includes(q)) { b = q; break; }
            }
            if (b < 0) b = first;
            if (b >= 0) used.add(b);
            pairs.push([a, b]);
          }
          const rs = pairs.map(([a, b]) => { const id = rand(), x = play(rand); return b >= 0 && last && safe(a, b, ln) && id < P_ID ? 1 : x; });
          pairs.forEach(([a, b], k) => {
            if (b < 0) { pts[a] += 3; played[a]++; } else meet(a, b, rs[k]);
            if (last) { last.set(a, b); if (b >= 0) last.set(b, a); }
          });
        }
        return last;
      }

      const zero = () => Object.fromEntries(GOALS.map(g => [g, 0]));
      const acc = (o, i, tie) => {
        const rank = rankOf(i, tie);
        if (soft) {
          let more = 0; for (let j = 0; j < N; j++) if (j !== i && !P[j].out && pts[j] > pts[i]) more++;
          const r = { ...rewards(rank, 0, n), cut: +(more < cut) };
          for (const g of GOALS) o[g] += r[g];
          return r.cut ? 1 : Infinity;
        }
        const r = rewards(rank, cut, n); for (const g of GOALS) o[g] += r[g]; return rank; };
      const line = cut || 1, miss = { n: 0, by: table.map(() => [0, 0, 0]) }; // kiedy remis nie wystarcza
      const run = {};
      for (const key of KEYS) {
        const rand = rng(1234567); // to samo ziarno: warianty różnią się tylko Twoim wynikiem
        const o = run[key] = left === 1 ? { me: KEYS.map(zero), opp: KEYS.map(zero) } : { me: zero(), opp: zero() };
        for (let k = 0; k < iters; k++) {
          const last = simulate(rand, PTS[key]), tie = rand();
          for (const [who, i] of [["me", me], ["opp", opp]]) {
            if (left !== 1) {
              const rank = acc(o[who], i, tie);
              if (!left && i === me && key === "draw" && rank > line) { miss.n++; res.forEach((r, t) => { miss.by[t][r === 3 ? 0 : r === 1 ? 1 : 2]++; }); }
              continue;
            }
            // Następna runda jest ostatnia: sprawdź każdy jej wynik osobno.
            const q = last.get(i), pi = pts[i], pq = q >= 0 ? pts[q] : 0;
            const was = pi - lastBefore[i];
            KEYS.forEach((k2, z) => {
              if (q >= 0) { const r = PTS[k2]; pts[i] = pi - was + r; pts[q] = pq - (was === 1 ? 1 : 3 - was) + (r === 1 ? 1 : 3 - r); }
              acc(o[who][z], i, tie);
            });
            pts[i] = pi; if (q >= 0) pts[q] = pq;
          }
        }
        for (const x of [o.me, o.opp].flat()) for (const g of GOALS) x[g] /= iters;
      }

      // Pewność to dowód, nie 100% trafień w losowaniu: nawet gdy wszystko pójdzie źle i przegrasz każdy tiebreak,
      // za mało graczy może Cię dogonić. Liczone tylko w ostatniej rundzie.
      function sure(myRes) {
        if (left) return false;
        const mineP = P[me].pts + myRes, reach = (i, r) => i != null && i !== me && (soft ? P[i].pts + r > mineP : P[i].pts + r >= mineP) ? 1 : 0;
        let ahead = 0;
        for (const t of table) {
          const rs = t.a === me ? [myRes] : t.b === me ? [myRes === 1 ? 1 : 3 - myRes] : t.bye ? [t.free] : t.done ? [t.draw || t.w == null ? 1 : t.w === t.a ? 3 : 0] : [3, 1, 0];
          ahead += Math.max(...rs.map(r => reach(t.a, r) + reach(t.b, r === 1 ? 1 : 3 - r)));
        }
        P.forEach((p, i) => { if (!p.active && !p.out) ahead += reach(i, 0); });
        return ahead < line;
      }

      const out = { cut, soft, players: n, left, opp: oppU, exact: !!hist, goals: {}, oppGoals: {}, sure: Object.fromEntries(KEYS.map(k => [k, sure(PTS[k])])) };
      // Wyniki innych stołów, bez których nie da się wypaść po remisie (powtarzają się w ≥ 97% złych scenariuszy).
      if (miss.n >= 5) out.risk = table.flatMap((t, k) => {
        if (t.done || t.bye || t.a === me || t.b === me) return [];
        const r = miss.by[k].findIndex(x => x >= 0.97 * miss.n);
        const u1 = i => [...ids].find(([, v]) => v === i)[0];
        return r < 0 ? [] : [{ a: u1(t.a), b: u1(t.b), res: ["a", "draw", "b"][r] }];
      });
      for (const key of KEYS) {
        out.goals[key] = left === 1 ? best(run[key].me) : run[key].me;
        out.oppGoals[key] = left === 1 ? best(run[key].opp) : run[key].opp;
        const g = cut ? "cut" : "first";
        out[key] = out.goals[key][g];
        out["opp" + key[0].toUpperCase() + key.slice(1)] = out.oppGoals[key][g];
      }
      if (left === 1) out.plan = Object.fromEntries(KEYS.map(k => [k, Object.fromEntries(KEYS.map((k2, z) => [k2, run[k].me[z]]))]));
      return out;
    }

    // Najwięcej, ile dana nagroda może być warta przed top cutem (np. top 2 z cutu 8 to najwyżej 25%).
    const topOf = (c, goal) => goal === "gpl" ? 3 : c.cut && !c.soft ? Math.min(1, { cut: 1, top8: 8 / c.cut, top2: 2 / c.cut, first: 1 / c.cut }[goal]) : 1;
    const lost = (c, goal, v) => v < 0.02 * topOf(c, goal);

    // Wartość gry: wygrywasz z szansą p, a mały ułamek meczów i tak kończy się remisem z czasu.
    const playValue = (w, dr, l, p) => (1 - P_DRAW) * (p * w + (1 - p) * l) + P_DRAW * dr;
    // Nagrody po tej rundzie, gdy w następnej (ostatniej) gracz wybierze to, co dla niego lepsze.
    function best([w, dr, l]) {
      return Object.fromEntries(GOALS.map(g => {
        const play = playValue(w[g], dr[g], l[g], 0.5);
        return [g, dr[g] > play ? P_OK * dr[g] + (1 - P_OK) * play : play];
      }));
    }

    /**
     * Remis czy gra? Dla nagrody goal i szansy p na wygranie tego meczu.
     * Remis opłaca się, gdy D > p·W + (1−p)·L, czyli gdy p < (D−L)/(W−L) = need (próg opłacalności gry).
     * opp: czy rywalowi też opłaca się remis (bo musi się zgodzić).
     */
    function decide(c, goal, p = 0.5) {
      const one = (W, D, L, q) => {
        const play = playValue(W, D, L, q), gap = D - play, tol = 0.015 * topOf(c, goal);
        return { play, draw: D, pick: Math.abs(gap) <= tol ? "any" : gap > 0 ? "draw" : "play", need: W - L > 1e-6 ? Math.min(1, Math.max(0, (D - L) / (W - L))) : null };
      };
      const g = c.goals, o = c.oppGoals;
      return { ...one(g.win[goal], g.draw[goal], g.loss[goal], p), opp: one(o.loss[goal], o.draw[goal], o.win[goal], 1 - p) };
    }

    /** Co zrobić w ostatniej rundzie po każdym wyniku tej (tylko gdy została jeszcze jedna runda). */
    function nextSteps(c, goal) {
      if (!c?.plan) return null;
      return KEYS.map(k => {
        const { win, draw, loss } = c.plan[k], play = playValue(win[goal], draw[goal], loss[goal], 0.5);
        return { after: k, pick: draw[goal] >= play - 0.01 * topOf(c, goal) ? "draw" : "play", value: Math.max(draw[goal], play), out: lost(c, goal, win[goal]) };
      });
    }

    // Rada słowami. other = sprawdzamy kogoś innego (3. osoba).
    function cutAdvice(c, goal = c?.cut ? "cut" : "first", p = 0.5, other = false) {
      if (!c || c.all) return null;
      const x = decide(c, goal, p), W = c.goals.win[goal], pct = v => Math.round(100 * v);
      const need = x.need == null ? "" : ` Gra opłaca się dopiero przy ponad ${pct(x.need)}% szans na wygraną.`;
      if (lost(c, goal, W)) return { tone: "bad", pick: "play", text: "Ta nagroda jest już praktycznie poza zasięgiem. Wybierz inny cel." };
      if (x.pick === "any") return { tone: goal !== "gpl" && x.draw >= 0.95 * topOf(c, goal) ? "ok" : "", pick: "any", text: goal !== "gpl" && x.draw >= 0.95 * topOf(c, goal) ? "Remis wystarczy, ale gra też niczym nie grozi." : "Remis i gra dają prawie to samo." };
      if (x.pick === "play") return { tone: "bad", pick: "play", text: `${other ? "Lepiej, żeby grał" : "Graj"} o wygraną.${x.need ? ` Remis opłaca się dopiero, gdy szansa na wygraną jest poniżej ${pct(x.need)}%.` : " Remis nic tu nie daje."}` };
      if (x.opp.pick === "play") return { tone: "warn", pick: "draw", text: `Remis jest lepszy, ale rywalowi bardziej opłaca się grać, więc pewnie odmówi.${need}` };
      return { tone: "ok", pick: "draw", text: `${other ? "Lepiej, żeby wziął remis" : "Weź remis"}${x.opp.pick === "draw" ? " – rywalowi też się opłaca" : ""}.${x.need >= 0.995 ? " Wygrana nie daje nic więcej." : need}` };
    }

    return { points, officialCut, GOALS, rng, FLOOR, P_ID_DLC, P_DRAW_DLC, bothWantDraw, cutChances, decide, nextSteps, cutAdvice };
})();

const Live = (() => {
    const { FLOOR, rng, officialCut, bothWantDraw, P_ID_DLC, P_DRAW_DLC } = Cut;
    // Top cut na żywo: tabela z wynikami bieżącej rundy, przewidywany próg, szanse każdego gracza
    // i liczba stołów, które muszą grać w ostatniej rundzie. d: stan turnieju (opis na górze pliku).

    const DAY2_MIN = 18; // DLC: tyle punktów po pierwszym dniu daje grę w drugim
    const P_DRAW = P_DRAW_DLC, P_ID = P_ID_DLC;

    const isDlc = name => /disney\s+lorcana\s+challenge\b|^\s*DLC\b/i.test(name || "") && !/qualifier|\bCCQ\b|celebration|league/i.test(name || "");
    /**
     * Domyślny próg. DLC z cutem do top 8 (15 rund): zaproszenie dostaje top 32 i wszyscy z tą samą liczbą punktów.
     * DLC bez pucharu (Main Event 2): równe top 8.
     * Set Champ: zawsze oficjalna tabela wg liczby graczy na starcie (9–16: top 4, od 17: top 8, mniej: bez cutu).
     * Inne turnieje: cut ustawiony w Play Hub, a gdy go nie ma, ta sama tabela.
     */
    const isChamp = e => !isDlc(e.name) && !/qualifier|\bCCQ\b/i.test(e.name || "") && (!e.manual || /set\s*champ/i.test(e.name || ""));
    function defaultCut(d, dlc, players = 0, champ = false) {
      if (champ && !dlc) return { size: officialCut(players), soft: false };
      if (dlc && d.cut === 8) return { size: 32, soft: true };
      if (dlc && !d.cut) return { size: 8, soft: false };
      return { size: d.cut || officialCut(players) || 8, soft: false };
    }
    // Cele, dla których gracze umawiają remisy: na DLC liczy się i top 8, i zaproszenie.
    const idGoals = (d, dlc, cut) => dlc && d.cut === 8 ? [{ size: 8, soft: false }, { size: 32, soft: true }] : [cut];

    // Stan turnieju: punkty z tabeli, stoły bieżącej rundy, rywale.
    let floor = FLOOR; // ustawia load() dla turnieju, który właśnie liczymy
    function load(d) {
      floor = d?.floor || FLOOR;
      if (!d || d.topCut || !d.roundNo || !d.swissRounds || d.roundNo > d.swissRounds || !d.pairings?.length) return null;
      const base = d.standingsRound || 0, closed = base === d.roundNo; // closed: tabela obejmuje już tę rundę
      if (!closed && base !== d.roundNo - 1) return null;
      const st = new Map((d.standings || []).map(s => [s.u, s])), idx = new Map(), P = [];
      const add = (u, n, active) => {
        if (u == null) return;
        if (idx.has(u)) { if (active) { const p = P[idx.get(u)]; p.active = true; p.out = false; } return; }
        const s = st.get(u);
        idx.set(u, P.length);
        P.push({ u, n: s?.n || n || "", pts: s?.pts ?? 0, omw: s?.omw ?? 0, gw: s?.gw ?? 0.5, active, out: !active && !!s?.drop, opps: [], played: base });
      };
      for (const m of d.pairings) for (const p of [m.a, m.b]) {
        if (base && p?.u != null && !st.has(p.u)) return null; // niepełna tabela z Play Hub
        add(p?.u, p?.n, true);
      }
      for (const s of d.standings || []) add(s.u, s.n, false);
      const exact = d.roundNo === 1 || !!(d.hist && d.histRound === d.roundNo - 1);
      if (exact && d.hist) for (const p of P) {
        const l = String(d.hist[p.u] || "").split(",").filter(Boolean);
        p.played = l.length;
        p.opps = l.filter(o => o !== "b" && o !== "l").map(o => idx.get(Number(o))).filter(o => o != null);
      }
      const tables = d.pairings.filter(m => m.a?.u != null).map(m => {
        const a = idx.get(m.a.u), b = m.b?.u != null ? idx.get(m.b.u) : -1, bye = m.bye || b < 0;
        return { t: m.t, a, b, bye, done: bye || !!m.done, res: bye ? (m.loss ? 0 : 3) : !m.done ? null : m.draw || m.winner == null ? 1 : m.winner === m.a.u ? 3 : 0 };
      });
      if (closed && exact) for (const t of tables) { P[t.a].played++; if (t.b >= 0) { P[t.b].played++; P[t.a].opps.push(t.b); P[t.b].opps.push(t.a); } }
      return { P, idx, tables: closed ? [] : tables, base, closed, exact, left: d.swissRounds - d.roundNo };
    }
    const mwp = (pts, played) => Math.max(floor, played ? pts / (3 * played) : 0);

    // Tabela na tę chwilę: punkty, OMW% i miejsca z wynikami, które już spłynęły.
    function liveRows(S) {
      const { P, tables, exact, base } = S;
      const pts = P.map(p => p.pts), played = P.map(p => p.played), now = P.map(() => -1);
      for (const t of tables) if (t.done) {
        pts[t.a] += t.res; played[t.a]++;
        if (t.b >= 0) { pts[t.b] += t.res === 1 ? 1 : 3 - t.res; played[t.b]++; now[t.a] = t.b; now[t.b] = t.a; }
      }
      const rows = P.map((p, i) => {
        let s = exact ? 0 : p.omw * base, c = exact ? 0 : base;
        if (exact) for (const o of p.opps) { s += mwp(pts[o], played[o]); c++; }
        if (now[i] >= 0) { s += mwp(pts[now[i]], played[now[i]]); c++; }
        return { i, u: p.u, n: p.n, pts: pts[i], omw: c ? s / c : 0, gw: p.gw, out: p.out, active: p.active };
      });
      rows.sort((x, y) => x.out - y.out || y.pts - x.pts || (Math.abs(x.omw - y.omw) > 1e-6 ? y.omw - x.omw : y.gw - x.gw));
      rows.forEach((r, k) => { r.rank = k + 1; });
      return rows;
    }
    const quant = (hist, n, q) => { let s = 0; for (let k = 0; k < hist.length; k++) { s += hist[k]; if (s >= q * n) return k; } return hist.length - 1; };

    /**
     * Symulacja reszty swissa dla wszystkich naraz.
     * opts: { size, soft, dlc, iters, mirror }. mirror: { score, play } = w ostatniej rundzie dokładnie tyle otwartych stołów „score na score” gra, a reszta remisuje.
     * Bez mirror liczymy tak, jak gracze umawiali się na dotychczasowych DLC (P_ID). Zwraca { players, line: [{ pts, p }], now, inCount, exact, left, openTables } albo null.
     * players: { [u]: { rank, pts, omw, chance, lo, mid, hi, endPts, sure, dead } } – miejsce teraz i miejsce na koniec (10., 50. i 90. percentyl).
     */
    function forecast(d, opts = {}) {
      const S = load(d);
      if (!S) return null;
      const { P, tables, base, exact, left } = S, N = P.length;
      const live = liveRows(S), nIn = live.filter(r => !r.out).length;
      const def = defaultCut(d, opts.dlc, nIn), size = opts.size ?? def.size, soft = opts.soft ?? def.soft, cut = { size, soft };
      if (!size || nIn <= size) return null;
      const goals = idGoals(d, opts.dlc, cut);
      const order = P.map((_, i) => i).filter(i => P[i].active);
      const minActive = Math.min(...order.map(i => P[i].pts));
      // Kto już nie gra, liczy się w tabeli tylko, gdy ma co najmniej tyle punktów, co ostatni z grających.
      const field = P.map((_, i) => i).filter(i => !P[i].out && (P[i].active || P[i].pts >= minActive));
      const work = order.length * (left + 1) + N;
      const open = tables.filter(t => !t.done).length, settled = !left && !open;
      const iters = settled ? 1 : opts.iters || Math.round(Math.min(2000, Math.max(120, 1.2e6 / work)));

      const pts = new Float64Array(N), played = new Float64Array(N), mw = new Float64Array(N), omw = new Float64Array(N);
      const hit = new Float64Array(N), ranks = P.map(() => null), ends = P.map(() => ({}));
      for (const i of field) ranks[i] = new Uint32Array(field.length + 1);
      const lines = {}; let inSum = 0;
      const rand = rng(20261223), pick = rng(33);
      const mirror = opts.mirror && !left ? tables.filter(t => !t.done && t.b >= 0 && P[t.a].pts === opts.mirror.score && P[t.b].pts === opts.mirror.score) : [];
      const day1 = d.day1Rounds && d.roundNo <= d.day1Rounds && d.day1Rounds < d.swissRounds ? d.day1Rounds : 0;
      const lineDesc = who => who.map(i => pts[i]).sort((x, y) => y - x);
      const playRes = (id, r) => id || r < P_DRAW ? 1 : r < (1 + P_DRAW) / 2 ? 3 : 0;

      for (let k = 0; k < iters; k++) {
        const fresh = P.map(() => []);
        for (let i = 0; i < N; i++) { pts[i] = P[i].pts; played[i] = P[i].played; }
        const meet = (a, b, ra) => { pts[a] += ra; played[a]++; if (b >= 0) { pts[b] += ra === 1 ? 1 : 3 - ra; played[b]++; fresh[a].push(b); fresh[b].push(a); } };
        const desc0 = left ? null : lineDesc(field);
        // Które ze stołów na progu grają: losowe, ale zawsze tyle, ile wybrano.
        const keys = new Map(mirror.map(t => [t, pick()])), plays = new Set(mirror.slice().sort((x, y) => keys.get(x) - keys.get(y)).slice(0, opts.mirror?.play ?? 0));
        const res = tables.map(t => {
          const x = rand(), y = rand(); // zawsze tyle samo losowań, żeby wynik nie skakał między odświeżeniami
          if (t.done) return t.res;
          if (keys.has(t)) return !plays.has(t) ? 1 : y < 0.5 ? 3 : 0;
          return playRes(!left && x < P_ID && bothWantDraw(desc0, pts[t.a], pts[t.b], goals), y);
        });
        tables.forEach((t, j) => meet(t.a, t.b, res[j]));
        let act = order;
        for (let r = 1; r <= left; r++) {
          const last = r === left;
          if (day1 && d.roundNo + r === day1 + 1) act = act.filter(i => pts[i] >= DAY2_MIN);
          const key = new Map(act.map(i => [i, rand()]));
          const ord = act.slice().sort((x, y) => pts[y] - pts[x] || key.get(x) - key.get(y));
          const desc = last ? ord.map(i => pts[i]) : null, used = new Uint8Array(N), pairs = [];
          for (let i = 0; i < ord.length; i++) {
            const a = ord[i]; if (used[a]) continue; used[a] = 1;
            let b = -1, first = -1;
            for (let j = i + 1, seen = 0; j < ord.length && seen < 25; j++) {
              const q = ord[j]; if (used[q]) continue;
              seen++;
              if (first < 0) first = q;
              if (!P[a].opps.includes(q) && !fresh[a].includes(q)) { b = q; break; }
            }
            if (b < 0) b = first;
            if (b >= 0) used[b] = 1;
            pairs.push([a, b, b < 0 ? 3 : playRes(last && rand() < P_ID && bothWantDraw(desc, pts[a], pts[b], goals), rand())]);
          }
          for (const [a, b, x] of pairs) meet(a, b, x);
        }
        for (let i = 0; i < N; i++) mw[i] = mwp(pts[i], played[i]);
        for (const i of field) {
          let s = 0, c = 0;
          if (exact) for (const o of P[i].opps) { s += mw[o]; c++; } else { s = P[i].omw * base; c = base; }
          for (const o of fresh[i]) { s += mw[o]; c++; }
          omw[i] = c ? s / c : 0;
        }
        const tie = settled ? null : new Map(field.map(i => [i, rand()]));
        const table = field.slice().sort((x, y) => pts[y] - pts[x] || (Math.abs(omw[x] - omw[y]) > 1e-6 ? omw[y] - omw[x] : P[y].gw - P[x].gw || (tie ? tie.get(x) - tie.get(y) : 0)));
        const line = pts[table[size - 1]];
        lines[line] = (lines[line] || 0) + 1;
        table.forEach((i, r) => {
          if (soft ? pts[i] >= line : r < size) { hit[i]++; inSum++; }
          ranks[i][r + 1]++;
          ends[i][pts[i]] = (ends[i][pts[i]] || 0) + 1;
        });
      }

      // 100% i 0% piszemy tylko, gdy to pewne: liczymy, ilu graczy w ogóle może skończyć wyżej albo niżej.
      const pend = new Map(tables.filter(t => !t.done).flatMap(t => [[t.a, 3], [t.b, 3]]));
      const cur = new Map(live.map(r => [r.i, r.pts]));
      const lo = i => cur.get(i), hi = i => cur.get(i) + (pend.get(i) || 0) + (P[i].active ? 3 * left : 0);
      const his = field.map(hi).sort((x, y) => y - x), los = field.map(lo).sort((x, y) => y - x);
      const count = (desc, x) => { let n = 0; while (n < desc.length && desc[n] >= x) n++; return n; };
      const players = {};
      for (const r of live) {
        const i = r.i, o = { rank: r.rank, pts: r.pts, omw: r.omw };
        if (ranks[i]) {
          const e = Object.entries(ends[i]).sort((x, y) => y[1] - x[1])[0];
          const above = count(his, lo(i) + (soft ? 1 : 0)) - (hi(i) >= lo(i) + (soft ? 1 : 0) ? 1 : 0);
          Object.assign(o, { chance: hit[i] / iters, lo: quant(ranks[i], iters, 0.1), mid: quant(ranks[i], iters, 0.5), hi: quant(ranks[i], iters, 0.9), endPts: Number(e[0]),
            sure: settled ? !!hit[i] : above < size, dead: settled ? !hit[i] : count(los, hi(i) + 1) >= size });
        } else Object.assign(o, { chance: 0, lo: r.rank, mid: r.rank, hi: r.rank, endPts: r.pts, sure: false, dead: true });
        players[r.u] = o;
      }
      const inRows = live.filter(r => !r.out);
      return {
        size, soft, players, exact, left, settled, iters, openTables: open, doneTables: tables.length - open, count: nIn,
        line: Object.entries(lines).map(([p, n]) => ({ pts: Number(p), p: n / iters })).sort((x, y) => y.p - x.p || x.pts - y.pts),
        now: inRows[size - 1].pts, nowIn: inRows.filter(r => r.pts >= inRows[size - 1].pts).length, inCount: Math.round(inSum / iters),
      };
    }

    /**
     * Ostatnia runda: ile stołów „S na S” musi grać, żeby umówione remisy nie podniosły progu z S na S+1.
     * Remis na takim stole daje dwie osoby na S+1, gra tylko jedną. Próg zostaje, gdy na S+1 i wyżej skończy mniej niż `size` osób.
     * Pozostałe otwarte stoły (gracze z dołu, którzy mogą przeskoczyć próg) liczymy w najgorszym wariancie (need)
     * i jako prawdopodobieństwo (holdChance).
     * isPole(u) → czy gracz jest Polakiem. Polak może sam odmówić remisu, więc każdy taki stół z Polakiem możemy zmusić do gry.
     */
    function mustPlay(d, { size = 32, isPole = () => false } = {}) {
      const S = load(d);
      if (!S || S.left || S.closed) return null;
      const { P, tables } = S;
      const inField = i => i >= 0 && !P[i].out;
      const pre = P.filter(p => !p.out).map(p => p.pts).sort((x, y) => y - x);
      if (pre.length <= size) return null;
      const start = pre[size - 1], goals = idGoals(d, true, { size, soft: true });
      const mirror = t => t.b >= 0 && P[t.a].pts === P[t.b].pts;
      const at = (t, res, band) => (P[t.a].pts + res >= band) + (P[t.b].pts + (res === 1 ? 1 : 3 - res) >= band);
      const scores = [...new Set(tables.filter(t => mirror(t) && P[t.a].pts >= start && (!t.done || t.res === 1)).map(t => P[t.a].pts))].sort((x, y) => x - y);
      if (!scores.length) return { none: true, start };

      const analyse = score => {
        const band = score + 1, mine = tables.filter(t => mirror(t) && P[t.a].pts === score);
        const open = mine.filter(t => !t.done), others = tables.filter(t => !t.done && !open.includes(t));
        const moving = new Set([...open, ...others].flatMap(t => [t.a, t.b]));
        const gain = new Map(tables.filter(t => t.done).flatMap(t => [[t.a, t.res], [t.b, t.res === 1 ? 1 : 3 - t.res]]));
        let fixed = 0;
        P.forEach((p, i) => { if (inField(i) && !moving.has(i) && p.pts + (gain.get(i) || 0) >= band) fixed++; });
        const range = others.map(t => { const c = [3, 0, 1].map(r => at(t, r, band)); return { t, c, min: Math.min(...c), max: Math.max(...c) }; });
        const sum = k => range.reduce((s, r) => s + r[k], 0);
        const need = climbers => { const k = Math.max(0, fixed + 2 * open.length + climbers - (size - 1)); return k <= open.length ? k : null; };
        // Rozkład liczby osób na S+1 i wyżej z pozostałych stołów: mecz 50/50, remis z czasu 8%,
        // a gdy remis opłaca się obu (np. 32 na 32 przy progu 33), umawiają się tak często, jak w symulacji.
        let dist = [1];
        for (const r of range) {
          const id = r.t.b >= 0 && bothWantDraw(pre, P[r.t.a].pts, P[r.t.b].pts, goals) ? P_ID : 0, dr = id + (1 - id) * P_DRAW;
          const next = new Array(dist.length + 2).fill(0), w = [(1 - dr) / 2, (1 - dr) / 2, dr];
          dist.forEach((p, n) => r.c.forEach((c, j) => { next[n + c] += p * w[j]; }));
          dist = next;
        }
        const hold = (k, back = 0) => { const room = size - 1 - fixed - 2 * open.length + k + back; return dist.reduce((s, p, n) => s + (n <= room ? p : 0), 0); };
        const drawn = mine.length - open.length - mine.filter(t => t.done && t.res !== 1).length;
        // reach: czy ten próg był w ogóle do utrzymania, gdyby zagrały wszystkie stoły S na S (także te, które już zremisowały).
        return { score, band, mine, open, range, fixed, hold, reach: hold(open.length, drawn) >= 0.01, need: need(sum("max")), needMin: need(sum("min")) };
      };
      const all = scores.map(analyse), over = tables.every(t => t.done);
      // Najniższy próg, o który jest jeszcze gra; gdy o żaden, pierwszy, który był w zasięgu. W dużym turnieju tabela przed rundą
      // bywa 2–3 pkt poniżej końcowego progu, więc niższe poziomy, których i tak nic nie utrzyma, pomijamy.
      const x = (!over && all.find(a => a.needMin != null && a.need !== 0 && a.hold(a.open.length) >= 0.01)) || all.find(a => a.reach);
      if (!x) return { none: true, start };
      const holdChance = x.hold;
      let likely = null;
      for (let k = 0; k <= x.open.length; k++) if (holdChance(k) >= 0.9) { likely = k; break; }

      const card = t => ({ t: t.t, a: P[t.a].u, b: P[t.b].u, an: P[t.a].n, bn: P[t.b].n, poleA: !!isPole(P[t.a].u), poleB: !!isPole(P[t.b].u), res: t.res,
        state: !t.done ? "open" : t.res === 1 ? "draw" : "played" });
      const cards = x.mine.map(card), poles = cards.filter(c => c.state === "open" && (c.poleA || c.poleB)).length;
      // Gracze z dołu: są poniżej S+1 i mogą go przeskoczyć na otwartym stole innym niż „S na S”.
      const climbers = x.range.flatMap(({ t }) => [t.a, t.b].filter(i => P[i].pts < x.band && P[i].pts + 3 >= x.band)
        .map(i => ({ u: P[i].u, n: P[i].n, pts: P[i].pts, t: t.t, pole: !!isPole(P[i].u) })));
      // Polacy, których wygrana daje dokładnie S: wejdą, jeśli stoły „S na S” zagrają, a nie zremisują. Kto już przegrał albo zremisował, odpada.
      const hopefuls = tables.filter(t => t.b >= 0).flatMap(t => [[t.a, t.b, 3], [t.b, t.a, 0]]
        .filter(([i, , win]) => P[i].pts + 3 === x.score && isPole(P[i].u) && !P[i].out && (!t.done || t.res === win))
        .map(([i, o]) => ({ u: P[i].u, n: P[i].n, pts: P[i].pts, t: t.t, opp: P[o].n, oppPole: !!isPole(P[o].u), won: t.done })));
      const low = x.range.filter(r => [r.t.a, r.t.b].some(i => P[i].pts < x.band && P[i].pts + 3 >= x.band));
      const worldNeed = x.need == null ? null : Math.max(0, x.need - poles);
      return {
        size, score: x.score, band: x.band, start, tables: cards, open: x.open.length,
        drawn: cards.filter(c => c.state === "draw").length, played: cards.filter(c => c.state === "played").length,
        need: x.need, needMin: x.needMin, likely, roundOver: over, held: over ? x.fixed < size : null,
        hopefuls, climbTables: low.length, climbers, climbMax: low.reduce((s, r) => s + r.max - [r.t.a, r.t.b].filter(i => P[i].pts >= x.band).length, 0),
        chances: Array.from({ length: x.open.length + 1 }, (_, k) => holdChance(k)), // [k] = szansa, że próg zostanie, gdy zagra k stołów
        chanceAllDraw: holdChance(0), chanceAllPlay: holdChance(x.open.length),
        poles: {
          open: poles, world: x.open.length - poles, worldNeed, chance: holdChance(poles),
          verdict: over ? "over" : x.needMin == null ? "lost" : x.need === 0 ? "free" : x.need != null && poles >= x.need ? "yes" : poles && holdChance(poles) >= 0.9 ? "likely" : poles && holdChance(poles) > holdChance(0) + 0.005 ? "maybe" : "no",
        },
      };
    }

    /**
     * Ostatnia runda, miękki próg: po których wynikach meczu gracz u kończy dokładnie na progu, czyli jego awans zależy od cudzych stołów „S na S”.
     * Zwraca { win?, draw?, loss? }, a w każdym { score, open, need, own, chances }:
     * open = pozostałe otwarte stoły S na S, chances[k] = szansa na awans, gdy k z nich zagra, own = czy jego własny stół też jest S na S i gra.
     */
    function dependsOn(d, u, size = 32) {
      const i = (d?.pairings || []).findIndex(m => m.a?.u === u || m.b?.u === u), m = d?.pairings?.[i], out = {};
      if (!m || !m.b || m.bye || m.done) return out;
      const pts = new Map((d.standings || []).map(s => [s.u, s.pts])), opp = m.a.u === u ? m.b.u : m.a.u;
      for (const [key, gain] of [["win", 3], ["draw", 1], ["loss", 0]]) {
        const pairings = d.pairings.slice();
        pairings[i] = { ...m, done: true, draw: gain === 1, winner: gain === 3 ? u : gain === 0 ? opp : null };
        const x = mustPlay({ ...d, pairings }, { size });
        if (!x || x.none || x.roundOver || !x.open || pts.get(u) + gain !== x.score) continue;
        out[key] = { score: x.score, open: x.open, need: x.need, own: gain !== 1 && pts.get(u) === x.score && pts.get(opp) === x.score, chances: x.chances };
      }
      return out;
    }

    return { isDlc, isChamp, defaultCut, forecast, mustPlay, dependsOn };
})();

const Meta = (() => {
    // Meta z kolorów podanych przez Play Hub i drabinka top cutu – same obliczenia, bez ekranu.

    const readInks = str => new Map(String(str || "").split(";").filter(Boolean).map(x => { const [u, k] = x.split(":"); return [u, k]; }));
    const ids = str => String(str || "").split(",").filter(Boolean);

    /**
     * Etapy turnieju: [{ id, name, n, known, rows: [{ k, n, of }] }], od największej liczby talii.
     * n = gracze na etapie, known = ilu ma znane kolory, of = ilu graczy z tą talią było na starcie.
     * keyOf ustala stałą kolejność kolorów w parze, żeby "steel/amber" i "amber/steel" były jedną talią.
     */
    function metaStages(meta, keyOf = k => k) {
      if (!meta?.inks) return [];
      const inks = readInks(meta.inks), start = {};
      const stage = (id, name, n, keys) => {
        const c = {};
        for (const k of keys) { const x = keyOf(k); c[x] = (c[x] || 0) + 1; }
        if (id === "d1") Object.assign(start, c);
        return { id, name, n, known: keys.length, rows: Object.entries(c).map(([k, n]) => ({ k, n, of: start[k] || n })).sort((a, b) => b.n - a.n || a.k.localeCompare(b.k)) };
      };
      const part = (id, name, list) => stage(id, name, list.length, list.map(u => inks.get(u)).filter(Boolean));
      const d2 = ids(meta.d2), top = ids(meta.top);
      const out = [stage("d1", meta.two ? "Dzień 1" : "Cały turniej", Math.max(meta.n || 0, inks.size), [...inks.values()])];
      if (d2.length) out.push(part("d2", "Dzień 2", d2));
      if (top.length) out.push(part("top", `Top ${top.length}`, top));
      return out;
    }

    /**
     * Best offy: najlepszy gracz każdej dwukolorowej talii, od najwyższego miejsca. Talie jednokolorowe się nie liczą.
     * players: [{ u, rank, … }]. Wynik: [{ k, n, p }], n = ilu graczy z tabeli gra tą talią, p = najlepszy z nich.
     */
    function bestOffs(inks, players, keyOf = k => k) {
      const known = readInks(inks), best = new Map();
      for (const p of players || []) {
        const [a, b] = (known.get(String(p.u)) || "").split("/");
        if (!a || !b || a === b || !p.rank) continue;
        const k = keyOf(`${a}/${b}`), x = best.get(k);
        if (!x) best.set(k, { k, n: 1, p });
        else { x.n++; if (p.rank < x.p.rank) x.p = p; }
      }
      return [...best.values()].sort((x, y) => x.p.rank - y.p.rank);
    }
    /**
     * Gracze jednej talii i to, kto jeszcze walczy o jej best offa. d = stan rundy (pairings, roundNo, swissRounds, topCut),
     * cup = wielkość top cutu (0 = bez pucharu), over = turniej skończony.
     * W swissie walczy każdy, kto wygrywając resztę meczów dogoni punktami najlepszego albo wejdzie do top cutu;
     * w top cucie ci, którzy jeszcze grają. fight = zbiór id, best = najlepszy teraz, settled = już wiadomo, kto wygrał.
     */
    function comboPlayers(inks, players, combo, d, { over = false, cup = 0, keyOf = k => k } = {}) {
      const known = readInks(inks), ranked = (players || []).filter(p => p.rank);
      const list = ranked.filter(p => { const [a, b] = (known.get(String(p.u)) || "").split("/"); return a && b && a !== b && keyOf(`${a}/${b}`) === combo; }).sort((x, y) => x.rank - y.rank);
      if (!list.length) return { list, fight: new Set(), best: null, settled: true };
      const game = new Map(), tables = d.pairings || [];
      for (const m of tables) for (const p of [m.a, m.b]) if (p) game.set(p.u, m);
      let fight = [];
      if (over) fight = [];
      else if (d.topCut) fight = list.filter(p => { const m = game.get(p.u); return m && (!m.done || m.bye || m.winner === p.u); });
      else if (d.roundNo >= d.swissRounds && tables.every(m => m.done)) fight = list.filter(p => p.rank <= cup);
      else {
        const after = Math.max(0, d.swissRounds - d.roundNo), edge = cup ? ranked.map(p => p.pts).sort((x, y) => y - x)[cup - 1] : null;
        const need = Math.min(list[0].pts, edge ?? Infinity);
        fight = list.filter(p => { const m = game.get(p.u); return p.pts + (m ? 3 * (after + (m.done ? 0 : 1)) : 0) >= need; });
      }
      const best = fight.length === 1 ? fight[0] : list[0];
      return { list, fight: new Set(fight.length ? fight.map(p => p.u) : [best.u]), best, settled: fight.length < 2 };
    }
    /** Bilans "9-2-1" po dołożeniu skończonego meczu trwającej rundy: "w", "l", "d" albo null (jeszcze gra). */
    function addToRecord(rec, res) {
      const x = String(rec || "0-0-0").split("-").map(Number), i = { w: 0, l: 1, d: 2 }[res];
      if (i != null) x[i] = (x[i] || 0) + 1;
      return [x[0] || 0, x[1] || 0, x[2] || 0].join("-");
    }

    // Kolejność rozstawienia w drabince: [1, 8, 4, 5, 2, 7, 3, 6] dla 8 graczy.
    function seedOrder(size) {
      let o = [1];
      while (o.length < size) { const sum = o.length * 2 + 1; o = o.flatMap(s => [s, sum - s]); }
      return o;
    }
    const isPow2 = n => Number.isInteger(n) && n >= 2 && (n & (n - 1)) === 0;
    const same = (a, b) => a != null && b != null && a === b;

    /**
     * Drabinka gotowa do narysowania: kolumny rund, a w nich mecze ułożone tak, że mecze 2i oraz 2i+1 prowadzą do meczu i.
     * Kolejność wynika z tego, kto faktycznie z kim zagrał; dla rund, których jeszcze nie ma – z rozstawienia.
     */
    function bracketColumns(b) {
      const first = b?.rounds?.[0]?.m;
      if (!first?.length || !isPow2(first.length * 2)) return null;
      const size = first.length * 2, order = seedOrder(size);
      const slot = (m, r) => Math.min(...[m.a, m.b].map(p => { const i = p?.s ? order.indexOf(p.s) : -1; return i < 0 ? size : i >> (r + 1); }));
      const has = (m, u) => same(m.a?.u, u) || same(m.b?.u, u);
      const cols = [];
      let last = 0;
      // Rundy pucharu po kolei; mecz o 3. miejsce odpada, bo grają w nim przegrani.
      for (let r = 0, n = size / 2; n >= 1; r++, n /= 2) {
        let list = b.rounds[r]?.m || [];
        if (r && list.length > n) { const won = new Set(b.rounds[r - 1].m.map(m => m.w)); list = list.filter(m => won.has(m.a?.u) && won.has(m.b?.u)); }
        if (list.length === n) last = r;
        cols.push(list.length === n ? list.slice() : null);
      }
      cols[last].sort((x, y) => slot(x, last) - slot(y, last));
      for (let r = last - 1; r >= 0; r--) {
        if (!cols[r]) return null;
        const rest = new Set(cols[r]), next = [];
        for (const m of cols[r + 1]) for (const p of [m.a, m.b]) { const f = p && [...rest].find(x => has(x, p.u)); if (f) { rest.delete(f); next.push(f); } else next.push(null); }
        const left = [...rest];
        cols[r] = next.map(m => m || left.shift());
      }
      // Dalsze rundy: zwycięzcy poprzednich meczów, a gdzie wyniku brak – puste miejsce.
      for (let r = last + 1; r < cols.length; r++) {
        const winner = m => !m?.done || m.w == null ? null : same(m.a?.u, m.w) ? m.a : m.b;
        cols[r] = Array.from({ length: cols[r - 1].length / 2 }, (_, i) => ({ t: "", a: winner(cols[r - 1][2 * i]), b: winner(cols[r - 1][2 * i + 1]), w: null, g: "", done: false }));
      }
      return cols;
    }
    const roundName = matches => matches === 1 ? "Finał" : matches === 2 ? "Półfinały" : matches === 4 ? "Ćwierćfinały" : `Top ${matches * 2}`;

    // Drabinka z bieżącej tabeli: tak zagrałby puchar, gdyby zaczął się teraz.
    function projectedBracket(standings, size) {
      if (!isPow2(size)) return null;
      const top = (standings || []).filter(x => x.rank && !x.drop).sort((a, b) => a.rank - b.rank).slice(0, size);
      if (top.length < size) return null;
      const p = top.map((x, i) => ({ u: x.u, n: x.n, s: i + 1 }));
      return { size, rounds: [{ m: Array.from({ length: size / 2 }, (_, i) => ({ t: "", a: p[i], b: p[size - 1 - i], w: null, g: "", done: false })) }] };
    }

    return { metaStages, bestOffs, comboPlayers, addToRecord, seedOrder, bracketColumns, roundName, projectedBracket };
})();

return { ...Cut, ...Live, ...Meta };
});
