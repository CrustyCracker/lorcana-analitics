'use strict';
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const app = require('../app.js');
const F = require('../forecast.js');
const LiveCut = require('../live-cut.js');
// Prawdziwy turniej Cyberpunk z Melee (20 graczy, 5 rund, top 8) po przejściu przez lib/melee_fetch.php, z numerami zamiast nicków.
const melee = require('./fixtures/melee-top8.json');

function open(state) {
    const els = new Map();
    global.document = {
        body: { classList: { toggle() {} } },
        getElementById(id) {
            if (!els.has(id)) els.set(id, { id, value: '', textContent: '', innerHTML: '', style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, setAttribute() {}, getAttribute: () => null, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, appendChild() {} });
            return els.get(id);
        },
        querySelector: () => null,
        querySelectorAll: () => []
    };
    global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    app.useSessionEvent(String(melee[state].eventId));
    return LiveCut.toState(melee[state]);
}

describe('turniej z Melee', () => {
    beforeEach(() => open('5-0'));

    it('link z Melee i ID z Play Hub nie mylą się ze sobą', () => {
        assert.equal(app.parseEventInput('https://melee.gg/Tournament/View/530829'), '1000530829');
        assert.equal(app.parseEventInput(' melee.gg/Tournament/View/530829?x=1 '), '1000530829');
        assert.equal(app.parseEventInput('1323660'), '1323660');
        assert.equal(app.parseEventInput('https://tcg.ravensburgerplay.com/events/1323660'), '1323660');
        assert.deepEqual(['', 'abc', 'https://example.com/12'].map(app.parseEventInput), ['', '', '']);
        assert.equal(app.getActiveTournamentSource(), 'melee');
    });

    it('cut z Melee jest twardy i ma wielkość z drabinki', () => {
        assert.deepEqual(app.autoCutFor(melee['5-0']), { cutSize: 8, cutRule: 'hard' });
        document.getElementById('cutRule').value = 'soft';
        assert.equal(app.readUiCutPrefs().cutRule, 'hard');
        for (const key of app.getTieGoalKeysForMode()) assert.equal(app.getTieGoalPreset(key).cutRule, 'hard', key);
    });

    it('po ostatniej rundzie miejsca zgadzają się z tabelą Melee, też przy równym OMW%', () => {
        const d = open('5-8');
        const f = F.forecast(d, { size: 8, soft: false });
        assert.equal(f.settled, true);
        assert.deepEqual(d.standings.slice(0, 9).map((s) => f.players[s.u].rank), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
        for (const s of d.standings) assert.ok(Math.abs(f.players[s.u].omw - s.omw) < 1e-6, s.n);
    });

    it('w ostatniej rundzie liczy próg i „czy mogę wziąć remis”', () => {
        const d = open('5-0');
        const f = F.forecast(d, { size: 8, soft: false });
        assert.equal(f.line[0].pts, 8);
        const lead = d.pairings.find((m) => !m.bye);
        const x = F.cutChances(d, lead.a.u, { cut: 8, soft: false });
        assert.equal(x.sure.draw, true, 'lider remisuje i ma top 8');
    });

    it('ćwierćfinał to top cut, a nie kolejne wyniki ostatniej rundy', () => {
        const d = open('6-0');
        assert.deepEqual([d.topCut, d.roundNo, d.swissRounds, d.pairings.length], [true, 6, 5, 4]);
        const p = app.buildTopCutPrediction(melee['6-0']);
        assert.equal(p.status, 'ready');
        assert.deepEqual(p.matches.map((m) => [m.a.seed, m.b.seed]), [[1, 8], [4, 5], [2, 7], [3, 6]]);
    });

    it('walkower to porażka bez punktów, a gracz gra dalej', () => {
        const d = { roundNo: 1, swissRounds: 3, standingsRound: 0, floor: 1 / 3, standings: [], pairings: [
            { t: '1', a: { u: 1 }, b: null, bye: true, loss: true, done: true },
            { t: '2', a: { u: 2 }, b: { u: 3 }, done: true, winner: 2 },
            { t: '3', a: { u: 4 }, b: { u: 5 }, done: true, winner: 4 }] };
        const f = F.forecast(d, { size: 2, soft: false });
        assert.equal(f.players[1].pts, 0);
        assert.ok(f.players[1].chance > 0);
    });
});
