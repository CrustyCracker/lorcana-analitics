/**
 * Can I Tie must not report ~100% WIN/TIE/LOSS when only a win keeps Top Cut.
 * Slim sit payloads omit pairings.results and keep matches in roundsMatches.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = require('../app.js');
const { executePreparedTieSimulation } = require('../tie-sim-core.js');

function makeDomStub() {
    global.document = {
        getElementById() { return null; },
        querySelector() { return null; },
        querySelectorAll() { return []; }
    };
}

function buildWinOnlyField() {
    const spec = [
        [1, 18], [2, 18], [3, 18], [4, 18], [5, 18],
        [6, 12], [7, 12], [8, 12],
        [9, 11], [10, 11], [11, 11], [12, 11], [13, 11], [14, 11],
        [15, 3], [16, 3], [17, 3], [18, 3]
    ];
    const standings = spec.map(([id, pts], i) => ({
        rank: i + 1,
        match_points: pts,
        opponent_match_win_percentage: 0.62 - i * 0.01,
        game_win_percentage: 0.55,
        opponent_game_win_percentage: 0.5,
        player: { id, best_identifier: `P${id}` }
    }));
    const matches = [
        { table_number: 1, status: 'IN_PROGRESS', players: [1, 2] },
        { table_number: 2, status: 'IN_PROGRESS', players: [3, 4] },
        { table_number: 3, status: 'IN_PROGRESS', players: [5, 15] },
        { table_number: 4, status: 'IN_PROGRESS', players: [6, 16] },
        { table_number: 5, status: 'IN_PROGRESS', players: [7, 17] },
        { table_number: 6, status: 'IN_PROGRESS', players: [8, 18] },
        { table_number: 7, status: 'IN_PROGRESS', players: [9, 10] },
        { table_number: 8, status: 'IN_PROGRESS', players: [11, 12] },
        { table_number: 9, status: 'IN_PROGRESS', players: [13, 14] }
    ];
    const slim = {
        activeRound: 6,
        standingsRound: 5,
        totalRounds: 6,
        isCompleted: false,
        pairings: { sourceRound: 6, count: matches.length, results: [] },
        roundsMatches: { 6: { round_number: 6, status: 'IN_PROGRESS', matches } },
        standings: { standings }
    };
    return { standings, matches, slim };
}

describe('Can I Tie — cutline only WIN (real slim standings shape)', () => {
    it('slim pairings.results=[] still feeds TIE via roundsMatches', () => {
        const { slim, matches } = buildWinOnlyField();
        assert.equal(app.extractPairingsList(slim.pairings).length, 0);
        const live = app.getActivePairingsList(slim);
        assert.equal(live.length, matches.length);
    });

    it('empty pairings freeze the field and falsely mark W/T/L ~100%', () => {
        const { standings, slim } = buildWinOnlyField();
        const map = app.buildStandingsMap(standings);
        const target = standings[5];
        const empty = app.extractPairingsList(slim.pairings);
        const broken = app.runLiveTieSimulation(
            target,
            { id: 16, name: 'P16' },
            standings,
            empty,
            map,
            8,
            'hard',
            6,
            6,
            12,
            true,
            200
        );
        assert.equal(broken.chanceWin, 100);
        assert.equal(broken.chanceTie, 100);
        assert.equal(broken.chanceLoss, 100);
    });

    it('with live pairings, only WIN keeps the bubble player in Top 8', () => {
        const { standings, slim } = buildWinOnlyField();
        const map = app.buildStandingsMap(standings);
        const target = standings[5];
        const live = app.getActivePairingsList(slim);
        const sim = app.runLiveTieSimulation(
            target,
            { id: 16, name: 'P16' },
            standings,
            live,
            map,
            8,
            'hard',
            6,
            6,
            12,
            true,
            400
        );
        assert.equal(sim.matchesLeft, 1);
        assert.ok(sim.chanceWin >= 90, `WIN should keep cut, got ${sim.chanceWin}%`);
        assert.ok(sim.chanceTie < 25, `TIE must not look safe, got ${sim.chanceTie}%`);
        assert.ok(sim.chanceLoss < 15, `LOSS must not look safe, got ${sim.chanceLoss}%`);
        assert.ok(
            !(sim.chanceWin >= 95 && sim.chanceTie >= 95 && sim.chanceLoss >= 95),
            'W/T/L must not all sit near 100% on a win-only cutline'
        );
        const strat = app.derivePlayerStrategy(sim, true);
        assert.equal(strat.ptsNeededText, 'WIN (3 pkt)');
        assert.match(strat.strategyText, /Wymaga 1x W/);
    });

    it('forced climber wins: TIE and LOSS miss, WIN still makes Top 8', () => {
        const { standings, slim } = buildWinOnlyField();
        const map = app.buildStandingsMap(standings);
        const live = app.getActivePairingsList(slim);
        const ctx = app.prepareTieSimulationContext(
            standings[5],
            { id: 16, name: 'P16' },
            standings,
            live,
            map,
            8,
            'hard',
            6,
            6,
            12,
            true,
            80
        );
        const forced = {
            ...ctx,
            algorithm: 'exact',
            liveUnfinishedMatches: ctx.liveUnfinishedMatches.map((m) => ({
                ...m,
                forcedPts1: 3,
                forcedPts2: 0
            }))
        };
        const sim = executePreparedTieSimulation(forced);
        assert.equal(sim.chanceWin, 100);
        assert.equal(sim.chanceTie, 0);
        assert.equal(sim.chanceLoss, 0);
    });
});

describe('Can I Tie — 2-game horizon + end-of-Swiss bubble', () => {
    it('projectEndOfSwissCutBubble uses completed rounds, not in-progress activeRound', () => {
        const projected = app.projectEndOfSwissCutBubble({
            liveBubble: 12,
            activeRound: 6,
            totalRounds: 11,
            standingsRound: 5,
            liveInProgress: true,
            liveMatchesTotal: 9,
            liveMatchesComplete: 0
        });
        assert.equal(projected, Math.ceil((12 / 5) * 11));
        assert.notEqual(projected, 12, 'Próg Koniec must not collapse to the current bubble mid-Swiss');
    });

    it('last completed Swiss round keeps Próg Koniec equal to current bubble', () => {
        const projected = app.projectEndOfSwissCutBubble({
            liveBubble: 18,
            activeRound: 11,
            totalRounds: 11,
            standingsRound: 11,
            liveInProgress: false,
            liveMatchesTotal: 8,
            liveMatchesComplete: 8
        });
        assert.equal(projected, 18);
    });

    it('strategy text is a 2-game plan even when 3+ Swiss matches remain', () => {
        const sim = {
            matchesLeft: 4,
            chanceDoubleTie: 20,
            chanceWinTie: 55,
            chanceWinLoss: 40,
            chanceDoubleWin: 70,
            chanceTripleTie: 5,
            chanceWinDoubleTie: 10,
            chanceTripleWin: 80
        };
        const strat = app.derivePlayerStrategy(sim, false);
        assert.equal(strat.ptsNeededText, '2x WIN (+6)');
        assert.match(strat.strategyText, /2x/);
        assert.doesNotMatch(strat.strategyText, /3x ID|3x/);
        assert.doesNotMatch(strat.ptsNeededText, /3x/);
    });

    it('Worlds Swiss length stays 11', () => {
        const { getFormatSwissRounds } = require('../prize-ladders.js');
        assert.equal(getFormatSwissRounds('WORLDS'), 11);
        makeDomStub();
        app.applyPublicSiteConfigPayload({
            defaultSwissRounds: null,
            tournaments: [{
                id: 't_worlds_core',
                eventId: 1294131,
                name: 'Worlds Core',
                mode: 'WORLDS',
                cutSize: 8,
                cutRule: 'hard',
                swissRounds: 11
            }],
            activeTournamentId: 't_worlds_core'
        });
        app.applyTournamentSelection(app.findTournamentById('t_worlds_core'), { track: false });
        const data = { eventId: 1294131, activeRound: 8, totalRounds: 4, playerCount: 38 };
        assert.equal(app.getEffectiveTotalRounds(data), 11);
    });
});

describe('Worlds hub visibility', () => {
    it('shows only when the selected slot mode is WORLDS', () => {
        makeDomStub();
        app.applyPublicSiteConfigPayload({
            worldsHub: { enabled: true, coreEventId: 1294131, infinityEventId: 1294133, sealedEventId: 1298647 },
            tournaments: [
                { id: 'main1', eventId: 1, name: 'MAIN1', mode: 'MAIN1', cutSize: 32, cutRule: 'soft' },
                { id: 'custom', eventId: 1228367, name: 'KOSTKA', mode: 'custom', cutSize: 8, cutRule: 'hard', worldsRole: 'sealed' },
                { id: 'melee', eventId: 2, name: 'Melee', mode: 'custom', source: 'melee', cutSize: 8, cutRule: 'hard' },
                { id: 'worlds', eventId: 1294131, name: 'Worlds Core', mode: 'WORLDS', cutSize: 8, cutRule: 'hard', worldsRole: 'core' }
            ],
            activeTournamentId: 'custom'
        });
        app.applyTournamentSelection(app.findTournamentById('custom'), { track: false });
        assert.equal(app.shouldShowWorldsHub(), false);

        app.applyTournamentSelection(app.findTournamentById('main1'), { track: false });
        assert.equal(app.shouldShowWorldsHub(), false);

        app.applyTournamentSelection(app.findTournamentById('melee'), { track: false });
        assert.equal(app.shouldShowWorldsHub(), false);

        app.applyTournamentSelection(app.findTournamentById('worlds'), { track: false });
        assert.equal(app.shouldShowWorldsHub(), true);
    });
});

describe('cache-bust', () => {
    it('index and /tests load the new app.js token', () => {
        const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
        const testsHtml = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
        assert.match(indexHtml, /app\.js\?v=20261230historia/);
        assert.match(testsHtml, /app\.js\?v=20261230historia/);
    });
});
