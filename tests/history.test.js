'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const H = require('../history.js');

// 4 graczy, 2 rundy swissa i finał. Siódemki: stół, gracz1, gracz2, wynik, gry1, gry2, gryRemis.
const doc = {
    id: 1, source: 'playhub', swiss: 2, phases: [2], cut: 2, completed: true, finRound: 3, done: [1, 2, 3], rid: {},
    p: { 1: ['Ala', 'amber/steel'], 2: ['Bob', 'ruby/sapphire'], 3: ['Cel', 'amber/steel'], 4: ['Dan', ''], 5: ['Ewa', 'ruby/sapphire'] },
    rounds: {
        1: [1, 1, 2, 1, 2, 1, 0, 2, 3, 4, 3, 1, 1, 1, 0, 5, 0, 1, 2, 0, 0],
        2: [1, 5, 1, 2, 0, 2, 0, 2, 2, 3, 1, 2, 0, 0, 0, 4, 0, 2, 0, 0, 0],
        3: [1, 2, 1, 1, 2, 0, 0]
    },
    fin: [2, 1, 6, 5000, 6000, 5500, 1, 2, 6, 5000, 6000, 5500]
};

describe('historia: tabela po rundzie', () => {
    const after = (r) => Object.fromEntries(H.standingsAfter(doc, r).map((x) => [x.id, x]));

    it('liczy punkty, bilans, bye i walkower', () => {
        const t = after(2);
        assert.deepEqual([1, 2, 3, 4, 5].map((id) => t[id].pts), [6, 3, 1, 1, 3]);
        assert.deepEqual([t[4].w, t[4].l, t[4].t], [0, 1, 1]);
    });

    it('liczy OMW%, GW% i OGW% bez bye wśród rywali', () => {
        const t = after(2);
        assert.equal(t[1].omw, 0.5, 'rywale 2 i 5: po 3 pkt z 6');
        assert.ok(Math.abs(t[2].omw - (1 + 0.33) / 2) < 1e-9, 'rywal z 1 pkt liczy się jako 33%');
        assert.ok(Math.abs(t[3].gw - (3 + 1) / 15) < 1e-9 || t[3].gw === 0.33);
        assert.equal(after(1)[5].omw, 0.33, 'sam bye to 33%');
    });

    it('gracz bez dnia 2 zostaje za graczami z dnia 2', () => {
        const two = { ...doc, swiss: 3, phases: [1, 2], rounds: { 1: doc.rounds[1], 2: [1, 2, 4, 1, 2, 0, 0], 3: [1, 4, 2, 3, 1, 1, 1] } };
        const order = H.standingsAfter(two, 3).map((x) => x.id);
        assert.deepEqual(order.slice(0, 2).sort(), [2, 4]);
        assert.deepEqual(order.slice(2), H.standingsAfter(two, 1).map((x) => x.id).filter((id) => id !== 2 && id !== 4));
    });

    it('po ostatniej rundzie bierze oficjalne miejsca, a w top cucie tabelę swissa', () => {
        const last = H.tableFor(doc, 3);
        assert.equal(last.official, true);
        assert.deepEqual(last.rows.map((r) => r.id), [2, 1]);
        assert.equal(last.rows[0].omw, 0.5);
        assert.equal(H.tableFor({ ...doc, finRound: 4 }, 3).round, 2);
    });
});

describe('historia: meta z wyników', () => {
    const meta = H.metaOf(doc);

    it('liczy graczy, bilans i top cut talii, bez nieznanych kolorów', () => {
        // graczy, wygrane, przegrane, remisy, w top cucie
        assert.deepEqual(meta.d['amber/steel'], [2, 2, 2, 0, 1]);
        assert.deepEqual(meta.d['ruby/sapphire'], [2, 2, 2, 0, 1]);
    });

    it('pokazuje mecz talii z obu stron', () => {
        const a = H.matchup(meta, 'amber/steel', 'ruby/sapphire');
        const b = H.matchup(meta, 'ruby/sapphire', 'amber/steel');
        assert.deepEqual([a.w, a.l, a.n], [2, 2, 4]);
        assert.deepEqual([b.w, b.l], [a.l, a.w]);
        assert.equal(H.matchup(meta, 'steel', 'ruby'), null);
    });

    it('liczy sam wybrany zakres rund i sumuje turnieje', () => {
        assert.deepEqual(H.metaOf(doc, 1, 1).d['amber/steel'], [2, 1, 0, 0, 0]);
        assert.deepEqual(H.sumMeta([meta, meta]).d['amber/steel'], [4, 4, 4, 0, 2]);
        const { known, rows } = H.deckRows(meta);
        assert.equal(known, 4);
        assert.equal(rows[0].share, 0.5);
    });
});

it('historia gracza: bilans razem, własne talie i talie rywali; bye bez talii', () => {
    const sum = H.playerTotals([{ deck: 'amber/steel', games: [
        { res: 'w', opp: '2', oppDeck: 'ruby/sapphire' }, { res: 'l', opp: '3', oppDeck: '' }, { res: 'w', opp: null, oppDeck: '' }, { res: '', opp: '4', oppDeck: 'ruby' }
    ] }]);
    assert.deepEqual([sum.w, sum.l, sum.t], [2, 1, 0]);
    assert.deepEqual(sum.own['amber/steel'], { k: 'amber/steel', w: 1, l: 1, t: 0 });
    assert.deepEqual(Object.keys(sum.vs), ['ruby/sapphire']);
});
