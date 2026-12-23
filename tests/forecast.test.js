// Cut na żywo (forecast.js) na danych z DLC London Main Event 1: 1633 graczy, 15 rund swiss. Dane bez nazwisk.
const test = require("node:test"), assert = require("node:assert");
const london = require("./fixtures/london-history.json");
const F = require("../forecast.js");

function round15(done = () => false) {
  const hist = {}, push = (u, x) => (hist[u] ||= []).push(x), triples = r => { const a = london.rounds[r], out = []; for (let i = 0; i < a.length; i += 3) out.push(a.slice(i, i + 3)); return out; };
  for (let r = 1; r <= 14; r++) for (const [a, b, c] of triples(r)) { if (b) { push(a, b); push(b, a); } else push(a, c === 1 ? "b" : "l"); }
  const pairings = triples(15).map(([a, b, c], i) => { const f = !b || done(i, c); return { t: String(i + 1), a: { u: a }, b: b ? { u: b } : null, bye: !b, done: f, draw: f && !!b && c === 3, winner: f && c !== 3 ? (c === 1 ? a : b) : null }; });
  return { roundNo: 15, swissRounds: 15, day1Rounds: 8, standingsRound: 14, cut: 8, topCut: false, pairings, histRound: 14,
    hist: Object.fromEntries(Object.entries(hist).map(([u, l]) => [u, l.join(",")])),
    standings: london.standings[14].map(([u, rank, pts, omw, gw]) => ({ u, rank, pts, omw, gw })) };
}
const final = new Map(london.standings[15].map(([u, rank, pts, omw]) => [u, { rank, pts, omw }]));

test("po wszystkich wynikach punkty, OMW% i miejsca są takie jak w Play Hub", () => {
  const { forecast } = F;
  const f = forecast(round15(() => true), { dlc: true });
  assert.ok(f.settled && f.now === 34 && f.line[0].pts === 34 && f.nowIn === 38);
  for (const [u, x] of final) {
    assert.ok(Math.abs(f.players[u].omw - x.omw) < 1e-6 && f.players[u].pts === x.pts, `gracz ${u}`);
    if (x.rank <= 64) assert.equal(f.players[u].rank, x.rank);
  }
});
test("przed rundą i w jej połowie: próg 34 pkt, a pewne i prawie pewne szanse się sprawdzają", () => {
  const { forecast } = F;
  for (const done of [() => false, i => i % 2 === 0]) {
    const f = forecast(round15(done), { dlc: true });
    assert.deepEqual([f.size, f.soft, f.line[0].pts], [32, true, 34]);
    for (const [u, x] of final) {
      const p = f.players[u], inCut = x.pts >= 34;
      if (p.chance >= 0.9 || p.sure) assert.ok(inCut, `gracz ${u}`);
      if (p.chance <= 0.1 || p.dead) assert.ok(!inCut, `gracz ${u}`);
    }
  }
});
test("spływające wyniki zmieniają szanse, OMW% i miejsce", () => {
  const { forecast } = F;
  const a = forecast(round15(), { dlc: true }), b = forecast(round15(i => i % 2 === 0), { dlc: true });
  const diff = k => Object.keys(a.players).filter(u => a.players[u][k] !== b.players[u][k]).length;
  assert.ok(diff("omw") > 20 && diff("rank") > 20 && diff("chance") > 5);
});
test("Londyn: musi grać 7 z 11 stołów 33 na 33, z graczami z dołu", () => {
  const { mustPlay } = F;
  const m = mustPlay(round15(), { size: 32 });
  assert.deepEqual([m.score, m.open, m.need], [33, 11, 7]);
  assert.ok(m.climbTables > 0 && m.need > m.needMin);
  assert.ok(m.climbers.every(c => c.pts < 34 && c.pts + 3 >= 34));
});
test("Polacy vs świat: 7 polskich stołów wystarczy na pewno, 1 nie", () => {
  const { mustPlay } = F;
  const d = round15(), tables = mustPlay(d, { size: 32 }).tables;
  const vs = n => { const set = new Set(tables.slice(0, n).map(t => t.a)); return mustPlay(d, { size: 32, isPole: u => set.has(u) }).poles; };
  assert.deepEqual([vs(7).verdict, vs(7).worldNeed], ["yes", 0]);
  assert.deepEqual([vs(1).verdict, vs(1).worldNeed], ["no", 6]);
  assert.equal(vs(0).open, 0);
});
test("gdy remisy już padły, nie obiecujemy progu", () => {
  const { mustPlay } = F;
  const m = mustPlay(round15((i, c) => c === 3), { size: 32 });
  assert.equal(m.needMin, null); assert.equal(m.poles.verdict, "lost");
  const end = mustPlay(round15(() => true), { size: 32 });
  assert.deepEqual([end.score, end.roundOver, end.held], [33, true, false]);
});
test("kalkulator remisu: miękkie top 32 – 33 pkt i remis wchodzi, 30 pkt i wygrana nie", () => {
  const { cutChances } = F;
  const d = round15(), pts = new Map(d.standings.map(s => [s.u, s.pts]));
  const at = p => d.pairings.find(m => m.b && pts.get(m.a.u) === p && pts.get(m.b.u) === p).a.u;
  const c = (p, soft) => cutChances(d, at(p), { cut: 32, soft });
  assert.ok(c(33, true).draw >= 0.9); assert.ok(c(30, true).win <= 0.1);
});
test("próg domyślny na DLC zależy od tego, czy jest top cut", () => {
  const { defaultCut, isDlc } = F;
  assert.ok(isDlc("DLC London: Main Event 1") && isDlc("Disney Lorcana Challenge - Friday Main Event 1") && !isDlc("Disney Lorcana Challenge Championship Qualifier (CCQ)"));
  assert.deepEqual(defaultCut({ cut: 8 }, true), { size: 32, soft: true });
  assert.deepEqual(defaultCut({ cut: null }, true), { size: 8, soft: false });
  assert.deepEqual(defaultCut({ cut: 32 }, true), { size: 32, soft: false });
});
test("30 pkt i wygrana: awans zależy od liczby grających stołów 33 na 33", () => {
  const { dependsOn, forecast } = F;
  const d = round15(), pts = new Map(d.standings.map(s => [s.u, s.pts])), at = p => d.pairings.find(m => m.b && pts.get(m.a.u) === p && pts.get(m.b.u) === p).a.u;
  const u = at(30), x = dependsOn(d, u, 32);
  assert.deepEqual(Object.keys(x), ["win"]);
  assert.deepEqual([x.win.score, x.win.open, x.win.need, x.win.own], [33, 11, 7, false]);
  assert.ok(x.win.chances[0] < 0.001 && x.win.chances[7] > 0.9999 && x.win.chances.every((v, k, a) => !k || v >= a[k - 1]));
  // Ta sama liczba grających stołów w symulacji całej tabeli: z 7 stołami próg zawsze 33, bez gry zawsze 34.
  const f = play => forecast(d, { dlc: true, mirror: { score: 33, play } });
  assert.deepEqual([f(7).line, f(0).line].map(l => [l[0].pts, l[0].p]), [[33, 1], [34, 1]]);
  assert.equal(f(0).players[u].chance, 0);
  assert.ok(Math.abs(f(7).players[u].chance - 0.46) < 0.06, String(f(7).players[u].chance)); // tyle, co szansa na wygranie meczu
  // Pośrednio obie metody muszą się zgadzać.
  const k = x.win.chances.findIndex(v => v > 0.2 && v < 0.95); if (k > 0) assert.ok(Math.abs((f(k).line.find(l => l.pts === 33)?.p || 0) - x.win.chances[k]) < 0.06, String([k, x.win.chances[k]]));
});
test("33 pkt i porażka też zależy od reszty stołów; zagrany mecz już nie", () => {
  const { dependsOn } = F;
  const d = round15(), pts = new Map(d.standings.map(s => [s.u, s.pts])), t = d.pairings.find(m => m.b && pts.get(m.a.u) === 33 && pts.get(m.b.u) === 33);
  const x = dependsOn(d, t.a.u, 32);
  assert.deepEqual([Object.keys(x), x.loss.open, x.loss.need, x.loss.own], [["loss"], 10, 6, true]);
  assert.deepEqual(dependsOn(round15(() => true), t.a.u, 32), {});
});
test("próg domyślny: Set Champ wg liczby graczy, inne z Play Hub, miękki tylko na DLC", () => {
  const { defaultCut, isChamp } = F;
  const champ = (n, cut = null) => defaultCut({ cut }, false, n, true);
  assert.deepEqual([8, 9, 16, 17, 60].map(n => champ(n).size), [0, 4, 4, 8, 8]);
  assert.deepEqual([champ(12, 8).size, champ(20, 4).size, champ(20).soft], [4, 8, false]);
  assert.deepEqual(defaultCut({ cut: 16 }, false, 60), { size: 16, soft: false });
  assert.ok(isChamp({ name: "Hyperia City Set Championship" }) && isChamp({ name: "Turniej z listy" }) && isChamp({ name: "Berlin Set Championship", manual: true }));
  for (const e of [{ name: "DLC London: Main Event 1" }, { name: "DLC London: Challenge Championship Qualifier" }, { name: "Enchanted turnaj", manual: true }]) assert.ok(!isChamp(e), e.name);
});
test("lista Polaków, którzy wejdą po wygranej, jeśli stoły 33 na 33 zagrają", () => {
  const { mustPlay, forecast } = F;
  const d = round15(), pts = new Map(d.standings.map(s => [s.u, s.pts])), pairs = d.pairings.filter(m => m.b && pts.get(m.a.u) === 30 && pts.get(m.b.u) === 30);
  const set = new Set([pairs[0].a.u, pairs[0].b.u, pairs[1].b.u, d.pairings.find(m => m.b && pts.get(m.a.u) === 33).a.u, d.pairings.find(m => m.b && pts.get(m.a.u) === 27).a.u]);
  const ids = x => x.hopefuls.map(p => p.u).sort((a, b) => a - b), isPole = u => set.has(u);
  assert.deepEqual(ids(mustPlay(d, { size: 32, isPole })), [pairs[0].a.u, pairs[0].b.u, pairs[1].b.u].sort((a, b) => a - b));
  assert.deepEqual(mustPlay(d, { size: 32 }).hopefuls, []);
  // Skończone mecze: zostaje tylko zwycięzca.
  const e = { ...d, pairings: d.pairings.map(m => m === pairs[0] ? { ...m, done: true, winner: m.b.u } : m === pairs[1] ? { ...m, done: true, draw: true } : m) };
  const x = mustPlay(e, { size: 32, isPole });
  assert.deepEqual([ids(x), x.hopefuls[0].won], [[pairs[0].b.u], true]);
  // Zwycięzca z listy wchodzi na pewno, gdy zagra tyle stołów, ile trzeba, i na pewno nie, gdy wszystkie zremisują.
  const at = play => forecast(e, { dlc: true, mirror: { score: 33, play } }).players[pairs[0].b.u].chance;
  assert.deepEqual([at(x.need), at(0)], [1, 0]);
});
// Zmyślony DLC: n graczy, r rund, po 8 rundach grają dalej ci z 18 pkt. Zwraca stan przed ostatnią rundą.
function madeUp(n, r, seed) {
  let a = seed;
  const rnd = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const P = Array.from({ length: n }, (_, i) => ({ u: i + 1, pts: 0, on: true }));
  const pair = () => { const o = P.filter(p => p.on).map(p => [p, rnd()]).sort((x, y) => y[0].pts - x[0].pts || x[1] - y[1]).map(x => x[0]), out = []; for (let i = 0; i < o.length; i += 2) out.push([o[i], o[i + 1]]); return out; };
  for (let k = 1; k < r; k++) {
    for (const [x, y] of pair()) { const z = rnd(); if (!y) x.pts += 3; else if (z < 0.08) { x.pts++; y.pts++; } else (z < 0.54 ? x : y).pts += 3; }
    if (k === 8) P.forEach(p => { p.on = p.pts >= 18; });
  }
  const pairings = pair().map(([x, y]) => ({ a: { u: x.u }, b: y ? { u: y.u } : null, bye: !y, done: false }));
  return { roundNo: r, swissRounds: r, standingsRound: r - 1, cut: 8, pairings, standings: P.sort((x, y) => y.pts - x.pts).map((p, i) => ({ u: p.u, pts: p.pts, rank: i + 1, omw: 0.5 + rnd() * 0.2, gw: 0.5 })) };
}
test("inna liczba graczy i inne punkty: liczymy na poziomie, o który naprawdę jest gra", () => {
  const { mustPlay, forecast } = F;
  for (const [n, r, seed, score] of [[1200, 15, 1, 31], [2000, 15, 1, 33], [3000, 16, 5, 36]]) {
    const d = madeUp(n, r, seed), m = mustPlay(d, { size: 32 });
    assert.equal(m.score, score, `${n} graczy`);
    assert.ok(m.start < score && m.need > 0 && m.need <= m.open);
    const over = play => forecast(d, { dlc: true, iters: 200, mirror: { score, play } }).line.filter(l => l.pts > score).reduce((s, l) => s + l.p, 0);
    assert.equal(over(m.need), 0); // tyle stołów wystarcza zawsze
    assert.ok(m.chances[m.need] > 1 - 1e-9 && m.chances[m.need - 1] < 1 - 1e-9); // o jeden mniej to już nie pewność
    for (let k = 0; k < m.need; k++) assert.ok(Math.abs(over(k) - (1 - m.chances[k])) < 0.12, `${n} graczy, ${k} stołów: ${over(k)} i ${1 - m.chances[k]}`); // tabelka i symulacja mówią to samo
  }
});
test("drabinka: 1. gra z 8., a najwyższe miejsca spotykają się dopiero na końcu", () => {
  assert.deepEqual(F.seedOrder(8), [1, 8, 4, 5, 2, 7, 3, 6]);
});
test("meta: dzień 1, dzień 2 i top cut liczone z tych samych talii", () => {
  const s = F.metaStages({ n: 5, two: true, inks: "1:amber/steel;2:amber/steel;3:ruby/sapphire", d2: "1,3", top: "3" });
  assert.deepEqual(s.map(x => [x.id, x.known, x.n]), [["d1", 3, 5], ["d2", 2, 2], ["top", 1, 1]]);
});

test("best offy: najlepszy gracz każdej pary kolorów, bez jednokolorowych i nieznanych", () => {
  const { bestOffs, addToRecord } = F;
  const p = [[1, 9], [2, 3], [3, 1], [4, 2], [5, 5], [6, null]].map(([u, rank]) => ({ u, rank }));
  const rows = bestOffs("1:amber/steel;2:steel/amber;3:ruby;5:ruby/sapphire;6:amber/ruby", p, k => k.split("/").sort().join("/"));
  assert.deepEqual(rows.map(r => [r.k, r.n, r.p.u]), [["amber/steel", 2, 2], ["ruby/sapphire", 1, 5]]);
  assert.deepEqual(bestOffs("", p), []);
  assert.deepEqual([addToRecord("9-2-1", "d"), addToRecord("9-2-1", null), addToRecord("", "w")], ["9-2-2", "9-2-1", "1-0-0"]);
});

test("walka o best offa: punkty do odrobienia, top cut i koniec turnieju", () => {
  const { comboPlayers } = F;
  const inks = "1:amber/steel;2:amber/steel;3:amber/steel;4:amber/steel;5:amber;6:ruby/steel;7:amber/steel";
  const P = [[1, 1, 30], [6, 2, 28], [2, 3, 27], [5, 4, 27], [3, 5, 24], [4, 6, 24], [7, 7, 21]].map(([u, rank, pts]) => ({ u, rank, pts }));
  const m = (a, b, winner, draw) => ({ a: { u: a }, b: { u: b }, done: winner != null || !!draw, draw: !!draw, winner: winner ?? null });
  const go = (d, o) => { const c = comboPlayers(inks, P, "amber/steel", d, o); return [c.list.length, [...c.fight].sort().join(), c.settled, c.best.u]; };
  // Ostatnia runda: 27 + 3 dogania 30, a 24 + 3 już nie. Gracz 7 nie gra.
  assert.deepEqual(go({ roundNo: 9, swissRounds: 9, pairings: [m(1, 6), m(2, 5), m(3, 4)] }), [5, "1,2", false, 1]);
  // Dwie rundy do końca: dogonić może też 24.
  assert.deepEqual(go({ roundNo: 8, swissRounds: 9, pairings: [m(1, 6), m(2, 5), m(3, 4)] }), [5, "1,2,3,4", false, 1]);
  // Przegrany mecz tej rundy zabiera szansę.
  assert.deepEqual(go({ roundNo: 9, swissRounds: 9, pairings: [m(1, 6), m(2, 5, 5), m(3, 4)] }), [5, "1", true, 1]);
  // Top cut 4: walczy każdy, kto może do niego wejść.
  assert.deepEqual(go({ roundNo: 9, swissRounds: 9, pairings: [m(1, 6), m(2, 5, 5), m(3, 4)] }, { cup: 4 }), [5, "1,2,3,4", false, 1]);
  assert.deepEqual(go({ roundNo: 9, swissRounds: 9, pairings: [m(1, 6, 1)] }, { cup: 4 }), [5, "1,2", false, 1]);
  assert.deepEqual(go({ roundNo: 10, swissRounds: 9, topCut: true, pairings: [m(1, 5, 5), m(6, 2)] }, { cup: 4 }), [5, "2", true, 2]);
  assert.deepEqual(go({ roundNo: 9, swissRounds: 9, pairings: [m(1, 6)] }, { over: true }), [5, "1", true, 1]);
});
