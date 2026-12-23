'use strict';

/** Odtworzenie końcówki DLC London: OMW% na żywo, masowe ID w R15 i drabinka po starcie Top Cutu. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../app.js');
const london = require('./fixtures/london-history.json');

const table = (r) => london.standings[r].map(([id, rank, points, omw, gw, ogw]) => ({
    rank,
    match_points: points,
    opponent_match_win_percentage: omw,
    game_win_percentage: gw,
    opponent_game_win_percentage: ogw,
    player: { id, best_identifier: `P${id}` }
}));
const matches = (r, done = true) => {
    const out = [];
    const packed = london.rounds[r];
    for (let i = 0; i < packed.length; i += 3) {
        const [a, b, code] = packed.slice(i, i + 3);
        const finished = done || !b;
        out.push({
            table_number: i / 3 + 1,
            status: finished ? 'COMPLETE' : 'IN_PROGRESS',
            match_is_intentional_draw: finished && code === 3,
            winning_player: finished && code !== 3 ? (code === 1 ? a : b || null) : null,
            players: b ? [a, b] : [a]
        });
    }
    return out;
};
const historyTo = (last) => ({
    rounds: Object.fromEntries(Object.entries(london.rounds).filter(([r]) => Number(r) <= last))
});
const official = new Map(london.standings[15].map((s) => [s[0], { rank: s[1], omw: s[3] }]));
let seq = 0;
const payload = (standingsRound, activeRound, standings, active, withHistory = true) => ({
    eventId: 900000 + (++seq),
    totalRounds: 15,
    standingsRound,
    activeRound,
    standings: { standings },
    roundsMatches: { [activeRound]: { matches: active } },
    ...(withHistory ? { opponentHistory: historyTo(standingsRound) } : {})
});

before(() => {
    global.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] };
    app.applyPublicSiteConfigPayload({
        tournaments: [{ id: 'm1', eventId: 1254364, name: 'London', mode: 'MAIN1', cutSize: 8, cutRule: 'hard' }],
        activeTournamentId: 'm1'
    });
    app.applyTournamentSelection(app.findTournamentById('m1'), { track: false });
});
after(() => app.setLatestDataForTest(null));

describe('OMW% na żywo', () => {
    it('z historią rywali zgadza się z oficjalną tabelą po R15 co do gracza', () => {
        const st = table(14);
        const done = matches(15);
        const live = app.computeLiveStandingsList(st, done, { isLiveRoundInProgress: true, data: payload(14, 15, st, done) });
        for (const p of live) {
            const o = official.get(p.player.id);
            assert.ok(Math.abs(p.opponent_match_win_percentage - o.omw) < 1e-6, `gracz ${p.player.id}`);
        }
        live.slice(0, 64).forEach((p) => assert.equal(p.liveRank, official.get(p.player.id).rank));
    });

    it('niepełna historia nie jest używana', () => {
        const st = table(14);
        const data = payload(14, 15, st, matches(15));
        delete data.opponentHistory.rounds[7];
        assert.equal(app.buildOpponentHistory(data, 14), null);
    });
});

describe('masowe ID w ostatniej rundzie', () => {
    const setup = () => {
        const st = table(14);
        const open = matches(15, false);
        const data = payload(14, 15, st, open);
        app.setLatestDataForTest(data);
        return { st, open, map: app.buildStandingsMap(st), pts: new Map(st.map((p) => [p.player.id, p.match_points])) };
    };
    const chance = ({ st, open, map }, pts, cut, rule) => {
        const p = st.find((x) => x.match_points === pts && open.some((m) => m.players.length === 2 && m.players.includes(x.player.id)
            && m.players.every((id) => st.find((y) => y.player.id === id).match_points === pts)));
        const m = open.find((x) => x.players.includes(p.player.id));
        const opp = map.get(String(m.players.find((id) => id !== p.player.id)));
        return app.runLiveTieSimulation(p, opp, st, open, map, cut, rule, 15, 15, 33, true, 150);
    };

    it('wszystkie stoły 33 na 33 mają szansę na ID, a 30 na 30 nie', () => {
        const x = setup();
        const p = x.st[0];
        const ctx = app.prepareTieSimulationContext(p, null, x.st, x.open, x.map, 32, 'soft', 15, 15, 33, true, 20);
        const tables = (v) => ctx.liveUnfinishedMatches.filter((m) => m.id2 != null && x.pts.get(m.id1) === v && x.pts.get(m.id2) === v);
        assert.equal(tables(33).length, 11);
        assert.ok(tables(33).every((m) => m.idProb > 0.5));
        assert.ok(tables(30).length > 10 && tables(30).every((m) => m.idProb === 0));
    });

    it('miękkie Top 32: 33 pkt i remis wchodzi, 30 pkt i wygrana już nie (tak było w Londynie)', () => {
        const x = setup();
        assert.ok(chance(x, 33, 32, 'soft').chanceTie >= 90);
        assert.ok(chance(x, 30, 32, 'soft').chanceWin <= 10);
    });
});

describe('po starcie Top Cutu', () => {
    const tree = (standingsRound, activeRound) => {
        const st = table(standingsRound);
        const data = payload(standingsRound, activeRound, st, matches(activeRound));
        data.opponentHistory = historyTo(activeRound - 1);
        app.setLatestDataForTest(data);
        assert.equal(app.getEffectiveTotalRounds(data), 15);
        return app.buildFullTopCutBracketTree(st, 8, data.roundsMatches, app.buildStandingsMap(st));
    };
    const rank = (p) => official.get(p.id).rank;

    it('w finale drabinka ma prawdziwe seedy, wyniki i zwycięzcę', () => {
        const t = tree(18, 18);
        assert.equal(t.isTopCutActive, true);
        const pairs = t.rounds.map((r) => r.matches.map((m) => `${rank(m.slotA)}-${rank(m.slotB)}`));
        assert.deepEqual(pairs, [['1-8', '4-5', '2-7', '3-6'], ['8-5', '2-6'], ['5-2']]);
        assert.equal(rank(t.champion), 5);
    });

    it('dopóki trwa Swiss, drabinka nie udaje pucharu', () => {
        const st = table(15);
        const data = payload(15, 15, st, matches(15));
        app.setLatestDataForTest(data);
        assert.equal(app.detectActualTopCutInfo(data.roundsMatches, st, null, data).isTopCutActive, false);
    });
});
