const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const app = require('../app.js');
const F = require('../forecast.js');
const LiveCut = require('../live-cut.js');
const r15 = require('./fixtures/r15-london-pre-tie.json');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const event = (extra) => app.applyTournamentSelection({ id: 't', eventId: 1254364, name: 'DLC London', mode: 'MAIN1', cutSize: 8, cutRule: 'hard', ...extra }, { track: false, clearLocalCut: true });

function dom() {
    const els = new Map();
    const store = new Map();
    global.document = {
        getElementById(id) {
            if (!els.has(id)) els.set(id, { id, value: '', textContent: '', innerHTML: '', style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, setAttribute() {}, getAttribute: () => null, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, appendChild() {} });
            return els.get(id);
        },
        querySelector: () => null,
        querySelectorAll: () => []
    };
    global.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
    return { els, store };
}

describe('cut na żywo', () => {
    beforeEach(() => { dom(); event(); });

    it('wszystkie funkcje, z których korzysta ekran cutu, są w app.js', () => {
        const used = new Set([...read('live-cut.js').matchAll(/\bapp\.(\w+)\(/g)].map((m) => m[1]));
        assert.deepEqual([...used].filter((f) => typeof app[f] !== 'function'), []);
    });

    it('dane z serwera dają te same liczby co silnik: 7 z 11 stołów 33 na 33', () => {
        const d = LiveCut.toState(r15);
        assert.deepEqual([d.roundNo, d.swissRounds, d.day1Rounds, d.topCut], [15, 15, 8, false]);
        const m = F.mustPlay(d, { size: 32 });
        assert.deepEqual([m.score, m.open, m.need], [33, 11, 7]);
    });

    it('mecz 0:0 w toku nie jest zakończony', () => {
        const running = { status: 'IN_PROGRESS', games_won_by_winner: 0, games_won_by_loser: 0, winning_player: null, players: [1, 2] };
        assert.equal(app.isMatchComplete(running), false);
        assert.equal(app.isMatchComplete({ ...running, status: 'COMPLETE' }), true);
    });
});

describe('Polacy', () => {
    it('flaga musi być polska, a nie holenderska, portugalska czy litewska', () => {
        for (const n of ['Ktoś 🇵🇱', '[OSA] Ktoś', '🐀Ktoś🐀', 'Ktoś 🏔️']) assert.ok(app.checkTextForPolishIndicators(n), n);
        for (const n of ['Jan 🇳🇱', 'Rui 🇵🇹', 'Asia 🇱🇹', 'Marco 🇮🇹🏔️', 'Example']) assert.ok(!app.checkTextForPolishIndicators(n), n);
    });
});

describe('domyślny cut', () => {
    const data = (eventId, eventName, n, topCutSize = null) => ({ eventId, eventName, topCutSize, standings: { standings: Array.from({ length: n }, (_, i) => ({ rank: i + 1, match_points: 0, player: { id: i + 1 } })) } });

    it('DLC: top 32 z remisami, a bez pucharu top 8', () => {
        dom();
        event();
        assert.deepEqual(app.autoCutFor(null), { cutSize: 32, cutRule: 'soft' });
        event({ mode: 'MAIN2' });
        assert.deepEqual(app.autoCutFor(null), { cutSize: 8, cutRule: 'hard' });
    });

    it('Set Champ: top 4 do 16 graczy, top 8 od 17', () => {
        dom();
        event({ eventId: 77, name: 'Set Championship', mode: 'custom' });
        const size = (n) => app.autoCutFor(data(77, 'Set Championship', n)).cutSize;
        assert.deepEqual([9, 16, 17, 60].map(size), [4, 4, 8, 8]);
    });

    it('ręczny wybór dotyczy tylko jednego turnieju', () => {
        const { els, store } = dom();
        event({ eventId: 77, name: 'A', mode: 'custom' });
        els.get('cutSize').value = '16';
        els.get('cutRule').value = 'hard';
        app.saveCutPrefsFromUi();
        assert.equal(store.get('lorcana_cut_event_77'), '16h');
        app.applyTournamentSelection({ id: 'x', eventId: 78, name: 'B', mode: 'custom', cutSize: 8, cutRule: 'hard' }, { track: false, clearLocalCut: false });
        assert.equal(els.get('cutSize').value, '8');
        app.applyTournamentSelection({ id: 't', eventId: 77, name: 'A', mode: 'custom', cutSize: 8, cutRule: 'hard' }, { track: false, clearLocalCut: false });
        assert.equal(els.get('cutSize').value, '16');
    });

    it('tymczasowe ID nie bierze rund i trybu z innego turnieju', () => {
        dom();
        event();
        app.useSessionEvent('999');
        assert.equal(app.getActiveTournamentMode(), 'custom');
        app.syncSessionTournament(data(999, 'DLC Example: Main Event 1', 40, 8));
        assert.equal(app.getActiveTournamentMode(), 'MAIN1');
        app.useSessionEvent('998');
        app.syncSessionTournament(data(998, 'Local cup', 40, 8));
        assert.deepEqual(app.autoCutFor(data(998, 'Local cup', 40, 8)), { cutSize: 8, cutRule: 'hard' });
    });
});

describe('best offy', () => {
    it('lista talii ma emotki kolorów', () => {
        const { els } = dom();
        event({ name: 'DLC London: Main Event 1', mode: 'MAIN1' });
        const pairs = [['amber', 'amethyst'], ['emerald', 'ruby'], ['sapphire', 'steel']];
        const standings = r15.standings.standings.map((x, i) => ({ ...x, inks: pairs[i % 3].map((key) => ({ key, name: key[0].toUpperCase() + key.slice(1) })) }));
        LiveCut.renderBestOffs({ ...r15, eventName: 'DLC London: Main Event 1', standings: { standings } });
        const html = els.get('bestOffsRoot').innerHTML;
        for (const text of ['🟡🟣 Amber / Amethyst (', '🟢🔴 Emerald / Ruby (', '🔵⚪ Sapphire / Steel (']) assert.ok(html.includes(`>${text}`), text);
    });

    it('lista talii idzie od najpopularniejszej, a na górze są wszystkie talie', () => {
        const { els } = dom();
        event({ name: 'DLC London: Main Event 1', mode: 'MAIN1' });
        const pair = (i) => (i % 6 < 1 ? ['amber', 'amethyst'] : i % 6 < 3 ? ['emerald', 'ruby'] : ['sapphire', 'steel']);
        const standings = r15.standings.standings.map((x, i) => ({ ...x, inks: pair(i).map((key) => ({ key, name: key })) }));
        LiveCut.renderBestOffs({ ...r15, eventName: 'DLC London: Main Event 1', standings: { standings } });
        const options = [...els.get('bestOffsRoot').innerHTML.matchAll(/<option[^>]*>([^<]*)</g)].map((m) => m[1]);
        assert.match(options[0], /^Wszystkie talie/);
        assert.deepEqual(options.slice(1).map((t) => t.replace(/^\S+ | \(.*/g, '')), ['sapphire / steel', 'emerald / ruby', 'amber / amethyst']);
    });

    it('tylko na DLC, na Set Champie tabelki nie ma, nawet gdy są kolory', () => {
        const inks = [{ key: 'amber', name: 'Amber' }, { key: 'steel', name: 'Steel' }];
        const shown = (eventName, mode) => {
            const { els } = dom();
            event({ name: eventName, mode });
            const standings = r15.standings.standings.map((x) => ({ ...x, inks }));
            LiveCut.renderBestOffs({ ...r15, eventName, standings: { standings } });
            return !els.get('bestOffsSection').hidden && /best-table/.test(els.get('bestOffsRoot').innerHTML);
        };
        assert.deepEqual([shown('DLC London: Main Event 1', 'MAIN1'), shown('Disney Lorcana Challenge - Friday Main Event 1', 'custom')], [true, true]);
        assert.deepEqual([shown('Hyperia City Set Championship', 'custom'), shown('Set Championship', 'MAIN1'), shown('Local cup', 'custom')], [false, false, false]);
    });
});

describe('strony', () => {
    it('strona główna i /tests mają te same skrypty i panele', () => {
        for (const html of [read('index.html'), read('tests/index.html')]) {
            for (const id of ['frontSoftEucHost', 'cutNow', 'tieVerdict', 'polesList', 'tournamentSwitcher', 'prizeGoalsPanel', 'bestOffsRoot']) assert.match(html, new RegExp(`id="${id}"`));
            for (const f of ['forecast.js', 'app.js', 'live-cut.js', 'styles.css']) assert.ok(html.includes(`${f}?v=20261230c`), f);
        }
        assert.match(read('tests/index.html'), /id="testsControlsStrip"/);
        assert.match(read('tests/index.html'), /loadR15LondonPreTie\(/);
    });
});
