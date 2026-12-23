'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const api = require('../topcut-predict.js');
const london = require('./fixtures/london-topcut.json');

const table = (r) => london.standings[r].map(([id, rank, points, omw]) => ({
    player: { id }, rank, match_points: points, opponent_match_win_percentage: omw
}));
const swissSeed = new Map(london.standings[15].map(([id, rank]) => [String(id), rank]));
const open = (list) => list.map((m) => ({ ...m, status: 'IN_PROGRESS', winning_player: null }));
const state = (over) => api.resolveTopCutState({
    swissRounds: 15, activeRound: 15, standingsRound: 15, cutSize: 8, standings: table(15), rounds: {}, ...over
});
const seedPairs = (s) => s.matches.map((m) => `${m.a.seed}-${m.b.seed}`);
const sum = (list, f) => list.reduce((acc, x) => acc + f(x), 0);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

describe('model Top Cutu', () => {
    it('równe seedy to 50/50, wyższy seed jest lekkim faworytem', () => {
        near(api.winProbability(3, 3), 0.5);
        near(api.winProbability(1, 8) + api.winProbability(8, 1), 1);
        assert.ok(api.winProbability(1, 8) > 0.6 && api.winProbability(1, 8) < 0.75);
        assert.ok(api.winProbability(4, 5) < 0.55);
    });

    it('szanse sumują się do liczby miejsc na każdym etapie', () => {
        const players = api.predictBracket(state().matches);
        near(sum(players, (p) => p.reach[4]), 4);
        near(sum(players, (p) => p.reach[2]), 2);
        near(sum(players, (p) => p.win), 1);
        assert.equal(players[0].seed, 1);
    });

    it('Top 4 zgadza się z ręcznym rachunkiem', () => {
        const p = api.winProbability;
        const m = [[1, 4], [2, 3]].map(([a, b]) => ({ a: { id: a, seed: a }, b: { id: b, seed: b }, winnerId: null }));
        const one = api.predictBracket(m).find((x) => x.seed === 1);
        near(one.win, p(1, 4) * (p(2, 3) * p(1, 2) + p(3, 2) * p(1, 3)));
    });
});

describe('stan Top Cutu na prawdziwych danych DLC London', () => {
    it('trwający Swiss, brak pucharu i turniej bez Top Cutu niczego nie przewidują', () => {
        assert.equal(state({ activeRound: 14, standingsRound: 13 }).status, 'waiting');
        assert.equal(state({ standingsRound: 14 }).status, 'waiting');
        assert.equal(state({ hasTopCut: false }).status, 'none');
        assert.equal(state({ isCompleted: true }).status, 'none');
    });

    it('po Swissie układa pary 1-8, 4-5, 2-7, 3-6 z oficjalnej tabeli', () => {
        const s = state();
        assert.equal(s.status, 'ready');
        assert.deepEqual(seedPairs(s), ['1-8', '4-5', '2-7', '3-6']);
        s.matches.forEach((m) => assert.equal(swissSeed.get(String(m.a.id)), m.a.seed));
    });

    it('ćwierćfinały: numery stołów 334-337 i skończony mecz', () => {
        const rounds = { 16: open(london.rounds[16]) };
        rounds[16][0] = london.rounds[16][0];
        const s = state({ activeRound: 16, rounds });
        assert.equal(s.paired, true);
        assert.deepEqual(seedPairs(s), ['1-8', '4-5', '2-7', '3-6']);
        const players = api.predictBracket(s.matches);
        assert.equal(players.find((p) => p.seed === 1).win, 0);
        assert.equal(players.find((p) => p.seed === 8).reach[4], 1);
        near(sum(players, (p) => p.win), 1);
    });

    it('półfinały: seedy ze Swissa mimo punktów doliczonych za Top Cut', () => {
        const s = state({
            activeRound: 17, standingsRound: 16, standings: table(16),
            rounds: { 16: london.rounds[16], 17: open(london.rounds[17]) }
        });
        assert.equal(s.approxSeeds, false);
        assert.deepEqual(seedPairs(s), ['5-8', '2-6']);
        s.matches.flatMap((m) => [m.a, m.b]).forEach((p) => assert.equal(swissSeed.get(String(p.id)), p.seed));
    });

    it('finał bez danych ćwierćfinałów: seedy przybliżone i oznaczone', () => {
        const s = state({
            activeRound: 18, standingsRound: 17, standings: table(17),
            rounds: { 17: london.rounds[17], 18: open(london.rounds[18]) }
        });
        assert.equal(s.approxSeeds, true);
        assert.equal(s.matches.length, 1);
        const { a, b } = s.matches[0];
        assert.equal(swissSeed.get(String(a.id)), 2);
        assert.equal(swissSeed.get(String(b.id)), 5);
        assert.ok(a.seed <= 3 && b.seed >= 4 && b.seed <= 9);
    });

    it('po finale podaje zwycięzcę', () => {
        const s = state({ activeRound: 18, standingsRound: 18, standings: table(18), isCompleted: true, rounds: { 18: london.rounds[18] } });
        assert.equal(s.status, 'finished');
        assert.equal(swissSeed.get(String(api.predictBracket(s.matches)[0].id)), 5);
    });
});

describe('kolejność stołów inna niż drabinka', () => {
    it('DLC z grudnia 2026: 4-5 na stole 3, a 3-6 na stole 4, mimo to 1-8 trafia na 4-5', () => {
        const rows = [39, 38, 38, 37, 37, 37, 37, 37].map((points, i) => ({
            player: { id: i + 1 }, rank: i + 1, match_points: points, opponent_match_win_percentage: 0.7 - i / 100
        }));
        const pair = (t, a, b) => ({ table_number: t, status: 'IN_PROGRESS', players: [a, b], winning_player: null });
        const s = state({ activeRound: 16, standings: rows, rounds: { 16: [pair(1, 1, 8), pair(2, 2, 7), pair(3, 4, 5), pair(4, 3, 6)] } });
        assert.deepEqual(seedPairs(s), ['1-8', '4-5', '2-7', '3-6']);
    });
});
