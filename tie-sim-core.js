/**
 * Tie / cut simulation (Monte Carlo + exact last-round enumeration).
 * Input must be a plain serializable context from prepareTieSimulationContext().
 */
(function (root) {
    'use strict';

    /** Max unfinished field matches (excl. target table) for exact / hybrid. */
    var EXACT_MAX_MATCHES_HYBRID = 10;
    var EXACT_MAX_MATCHES_STRICT = 12;

    /** Zwykły remis z czasu; reszta dzieli się po równo między graczy. */
    var P_DRAW = 0.08;
    /**
     * Umówiony remis (ID) w ostatniej rundzie, gdy obu graczom się opłaca.
     * R15 dwóch DLC (Londyn i grudzień 2026): remisem skończyło się 25 z 30 takich stołów, a z pozostałych stołów czołówki żaden.
     */
    var P_ID = 0.82;
    /** Zapas, przy którym gracze uznają cel za pewny (oczekiwana liczba osób przed nimi × 1,3 < miejsca). */
    var SURE_MARGIN = 1.3;
    /** Play Hub liczy MW% z podłogą 0,33 (nie 1/3): zgodne z 1633/1633 wierszami każdej rundy DLC London. */
    var MW_FLOOR = 0.33;

    /** Melee ma podłogę dokładnie 1/3. */
    function setMwFloor(value) {
        MW_FLOOR = Number(value) || 0.33;
    }

    function matchOutcomes(idProb) {
        const draw = P_DRAW + (Number(idProb) || 0) * (1 - P_DRAW);
        return [
            { key: 'draw', p1: 1, p2: 1, ghostPts: 1, weight: draw },
            { key: 'p1', p1: 3, p2: 0, ghostPts: 3, weight: (1 - draw) / 2 },
            { key: 'p2', p1: 0, p2: 3, ghostPts: 0, weight: (1 - draw) / 2 }
        ];
    }

    function matchWinPct(points, played) {
        return Math.max(MW_FLOOR, played > 0 ? points / (3 * played) : 0);
    }

    /** Ilu graczy ma >= x punktów (sortedDesc malejąco). */
    function countAtLeast(sortedDesc, x) {
        let lo = 0;
        let hi = sortedDesc.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (sortedDesc[mid] >= x) lo = mid + 1; else hi = mid;
        }
        return lo;
    }

    /** Oczekiwana liczba rywali przed graczem kończącym Swiss z x pkt, gdy pozostali grają o W/L. */
    function expectedAhead(sortedDesc, x, rule, ownPts, drew, aheadOffset) {
        const ge = (v) => countAtLeast(sortedDesc, v);
        const share = (p) => {
            let v = p > x ? 1 : (p > x - 3 ? 0.5 : 0);
            if (rule === 'hard') v += (p === x ? 0.25 : 0) + (p === x - 3 ? 0.25 : 0);
            return v;
        };
        let n = ge(x + 1) + 0.5 * (ge(x - 2) - ge(x + 1));
        if (rule === 'hard') n += 0.25 * (ge(x) - ge(x + 1)) + 0.25 * (ge(x - 3) - ge(x - 2));
        // Sam gracz nie jest swoim rywalem; po ID para też kończy z x pkt, a nie z wygraną.
        n -= share(ownPts) * (drew ? 2 : 1);
        if (drew && rule === 'hard') n += 0.5;
        return n + (aheadOffset || 0);
    }

    /** Czy graczowi z pts opłaca się ID w ostatniej rundzie przy którymś z celów [{ size, rule }]. */
    function wantsDraw(sortedDesc, pts, goals, aheadOffset) {
        let settled = false;
        let chasing = false;
        for (let i = 0; i < goals.length; i++) {
            const g = goals[i];
            const after = (gain) => expectedAhead(sortedDesc, pts + gain, g.rule, pts, gain === 1, aheadOffset);
            const lossSafe = after(0) * SURE_MARGIN < g.size;
            if (lossSafe) { settled = true; continue; }
            if (after(1) < g.size) return true;
            if (after(3) * SURE_MARGIN < g.size) chasing = true;
        }
        return settled && !chasing;
    }

    function idProbability(sortedDesc, ptsA, ptsB, goals, aheadOffset) {
        if (!goals || !goals.length) return 0;
        return wantsDraw(sortedDesc, ptsA, goals, aheadOffset)
            && (ptsA === ptsB || wantsDraw(sortedDesc, ptsB, goals, aheadOffset)) ? P_ID : 0;
    }

    function getAdaptiveSimCount(playerCount) {
        const n = Number(playerCount) || 0;
        if (n > 800) return 100;
        if (n > 200) return 200;
        return 600;
    }

    function normalizeAlgorithm(algo) {
        const a = String(algo || 'hybrid').toLowerCase();
        if (a === 'montecarlo' || a === 'exact' || a === 'hybrid') return a;
        return 'hybrid';
    }

    /**
     * Exact enumeration only when last round (matchesLeft===1) and unfinished
     * field space is small enough. Multi-round Swiss stays Monte Carlo.
     */
    function canUseExactEnumeration(ctx) {
        const algo = normalizeAlgorithm(ctx && ctx.algorithm);
        if (algo === 'montecarlo') return false;
        if (!ctx || Number(ctx.matchesLeft) !== 1) return false;
        // Future Swiss rounds require pairing model → MC only.
        if (Number(ctx.currentRound) < Number(ctx.totalRounds)) return false;
        const n = Array.isArray(ctx.liveUnfinishedMatches) ? ctx.liveUnfinishedMatches.length : 0;
        const max = algo === 'exact' ? EXACT_MAX_MATCHES_STRICT : EXACT_MAX_MATCHES_HYBRID;
        return n <= max;
    }

    function emptyScenarioCounters() {
        return {
            tieSuccesses: 0,
            oppTieSuccesses: 0,
            winSuccesses: 0,
            lossSuccesses: 0,
            doubleTieSuccesses: 0,
            oppDoubleTieSuccesses: 0,
            winTieSuccesses: 0,
            winLossSuccesses: 0,
            tieLossSuccesses: 0,
            doubleWinSuccesses: 0,
            tripleTieSuccesses: 0,
            oppTripleTieSuccesses: 0,
            winDoubleTieSuccesses: 0,
            oppWinDoubleTieSuccesses: 0,
            winTieLossSuccesses: 0,
            twoWinLossSuccesses: 0,
            twoWinTieSuccesses: 0,
            tripleWinSuccesses: 0,
            simBubbleSum: 0,
            weightSum: 0
        };
    }

    function buildResultPayload(ctx, counters, denom, method, extra) {
        const matchesLeft = ctx.matchesLeft;
        const isCurrentMatchFinished = Boolean(ctx.isCurrentMatchFinished);
        const basePtsForCalc = ctx.targetBasePts;
        const basePlayers = ctx.basePlayers || [];
        const projectedFinalBubble = ctx.projectedFinalBubble;
        const simProjectedBubble = counters.simBubbleSum > 0 && denom > 0
            ? Math.round(counters.simBubbleSum / denom)
            : projectedFinalBubble;
        const pct = (n) => denom > 0 ? Math.round((n / denom) * 100) : 0;

        return Object.assign({
            matchesLeft,
            isCurrentMatchFinished,
            chanceTie: pct(counters.tieSuccesses),
            oppChanceTie: pct(counters.oppTieSuccesses),
            chanceWin: pct(counters.winSuccesses),
            chanceLoss: pct(counters.lossSuccesses),
            chanceDoubleTie: pct(counters.doubleTieSuccesses),
            oppChanceDoubleTie: pct(counters.oppDoubleTieSuccesses),
            chanceWinTie: pct(counters.winTieSuccesses),
            chanceWinLoss: pct(counters.winLossSuccesses),
            chanceTieLoss: pct(counters.tieLossSuccesses),
            chanceDoubleWin: pct(counters.doubleWinSuccesses),
            chanceTripleTie: pct(counters.tripleTieSuccesses),
            oppChanceTripleTie: pct(counters.oppTripleTieSuccesses),
            chanceWinDoubleTie: pct(counters.winDoubleTieSuccesses),
            oppChanceWinDoubleTie: pct(counters.oppWinDoubleTieSuccesses),
            chanceWinTieLoss: pct(counters.winTieLossSuccesses),
            chanceTwoWinLoss: pct(counters.twoWinLossSuccesses),
            chanceTwoWinTie: pct(counters.twoWinTieSuccesses),
            chanceTripleWin: pct(counters.tripleWinSuccesses),
            ptsDoubleTie: basePtsForCalc + 2,
            ptsWinTie: basePtsForCalc + 4,
            ptsWinLoss: basePtsForCalc + 3,
            ptsTieLoss: basePtsForCalc + 1,
            ptsDoubleWin: basePtsForCalc + 6,
            ptsTripleTie: basePtsForCalc + matchesLeft, // all remaining IDs
            ptsWinDoubleTie: basePtsForCalc + 5,
            ptsWinTieLoss: basePtsForCalc + 4,
            ptsTwoWinLoss: basePtsForCalc + 6,
            ptsTwoWinTie: basePtsForCalc + 7,
            ptsTripleWin: basePtsForCalc + (matchesLeft >= 3 ? matchesLeft * 3 : 9),
            projectedBubble: simProjectedBubble,
            scoped: Boolean(ctx.scoped),
            scopedPlayerCount: ctx.scopedPlayerCount || basePlayers.length,
            fullPlayerCount: ctx.fullPlayerCount || basePlayers.length,
            method: method,
            algorithm: normalizeAlgorithm(ctx.algorithm)
        }, extra || {});
    }

    /** Stan tabeli po znanych już wynikach bieżącej rundy. */
    function createBoard(ctx) {
        const deltas = new Map(ctx.fixedMatchDeltas || []);
        const currentOpp = new Map(ctx.completedRoundOpponents || []);
        const baseRounds = Math.max(1, ctx.baseRounds != null ? ctx.baseRounds : ctx.totalRounds - ctx.matchesLeft);
        const simBoard = (ctx.basePlayers || []).map(p => {
            const opp = currentOpp.get(p.id);
            const opponents = p.opponents ? p.opponents.slice() : [];
            if (opp) opponents.push(opp);
            return {
                id: p.id,
                name: p.name,
                points: p.points + (deltas.get(p.id) || 0),
                played: p.played != null ? p.played : baseRounds,
                active: p.active !== false,
                gwp: p.gwp,
                ogwp: p.ogwp,
                // Rywale spoza symulowanego zakresu albo (bez historii) całe dotychczasowe OMW%.
                extSum: p.extSum != null ? p.extSum : p.baseOmwp * baseRounds,
                extN: p.extN != null ? p.extN : baseRounds,
                opponents: opponents,
                omw: null
            };
        });
        const boardMap = new Map();
        for (let i = 0; i < simBoard.length; i++) boardMap.set(simBoard[i].id, simBoard[i]);
        return { simBoard, boardMap };
    }

    /**
     * Sprawdza miejsce targetu ('t') albo jego rywala ('o') przy zadanych punktach obu.
     * OMW% liczone jest z końcowych punktów rywali, więc zależy też od wyniku tego meczu.
     */
    function makeCheckPlayerCut(ctx, simBoard, boardMap) {
        const targetP = boardMap.get(ctx.targetId);
        const oppP = ctx.opponentId ? boardMap.get(ctx.opponentId) : null;
        const fixedAheadCount = Number(ctx.fixedAheadCount) || 0;
        const cutSize = ctx.cutSize;
        const soft = (ctx.cutRule || 'hard') !== 'hard';

        function omwOf(p, tPts, oPts) {
            if (!p.omw) {
                const c = { sum: p.extSum, n: p.extN + p.opponents.length, t: 0, o: 0 };
                for (let i = 0; i < p.opponents.length; i++) {
                    const q = boardMap.get(p.opponents[i]);
                    if (!q) c.sum += MW_FLOOR;
                    else if (q === targetP) c.t++;
                    else if (q === oppP) c.o++;
                    else c.sum += matchWinPct(q.points, q.played);
                }
                p.omw = c;
            }
            const c = p.omw;
            let sum = c.sum;
            if (c.t) sum += c.t * matchWinPct(tPts, targetP.played);
            if (c.o) sum += c.o * matchWinPct(oPts, oppP.played);
            return c.n > 0 ? sum / c.n : 0;
        }

        return function checkPlayerCut(who, targetPts, oppPts) {
            const me = who === 'o' ? oppP : targetP;
            if (!me) return false;
            const tPts = targetPts != null ? targetPts : targetP.points;
            const oPts = oppPts != null ? oppPts : (oppP ? oppP.points : 0);
            const myPts = who === 'o' ? oPts : tPts;
            let myOmw = null;
            let ahead = fixedAheadCount;
            for (let i = 0; i < simBoard.length; i++) {
                const p = simBoard[i];
                if (p === me) continue;
                const pts = p === targetP ? tPts : (p === oppP ? oPts : p.points);
                if (pts > myPts) { ahead++; continue; }
                if (soft || pts < myPts) continue;
                if (myOmw === null) myOmw = omwOf(me, tPts, oPts);
                const diff = omwOf(p, tPts, oPts) - myOmw;
                if (diff > 1e-9) { ahead++; continue; }
                if (diff < -1e-9) continue;
                const gw = (p.gwp || 0) - (me.gwp || 0);
                if (gw > 0 || (gw === 0 && (p.ogwp || 0) > (me.ogwp || 0))) ahead++;
            }
            return ahead < cutSize;
        };
    }

    function addBubble(ctx, simBoard, counters, weight) {
        const pts = simBoard.map(p => p.points).sort((a, b) => b - a);
        const idx = Math.min(Math.max(0, ctx.cutSize - 1 - (Number(ctx.fixedAheadCount) || 0)), pts.length - 1);
        counters.simBubbleSum += (pts[idx] || 0) * weight;
    }

    function scoreLastRoundScenarios(ctx, simBoard, boardMap, counters, weight) {
        const check = makeCheckPlayerCut(ctx, simBoard, boardMap);
        const t = ctx.targetBasePts;
        const o = ctx.oppBasePts || 0;
        // Wynik rywala jest odwrotnością naszego tylko wtedy, gdy ten mecz jeszcze trwa.
        const opp = (pts) => (!ctx.isCurrentMatchFinished && ctx.opponentId ? pts : null);
        addBubble(ctx, simBoard, counters, weight);
        counters.weightSum += weight;
        if (check('t', t + 1, opp(o + 1))) counters.tieSuccesses += weight;
        if (check('o', t + 1, o + 1)) counters.oppTieSuccesses += weight;
        if (check('t', t + 3, opp(o))) counters.winSuccesses += weight;
        if (check('t', t, opp(o + 3))) counters.lossSuccesses += weight;
    }

    function applyMatchOutcome(boardMap, m, outcome) {
        const p1 = boardMap.get(m.id1);
        if (!p1) return;
        if (m.ghost || m.id2 == null) {
            p1.points += outcome.ghostPts;
            return;
        }
        const p2 = boardMap.get(m.id2);
        if (!p2) return;
        p1.points += outcome.p1;
        p2.points += outcome.p2;
        p1.opponents.push(p2.id);
        p2.opponents.push(p1.id);
    }

    function matchOutcomesFor(m) {
        // Forced outcomes collapse to a single weight-1 branch.
        if (m.ghost || m.id2 == null) {
            if (typeof m.forcedPts === 'number') {
                return [{ key: 'forced', p1: 0, p2: 0, ghostPts: m.forcedPts, weight: 1 }];
            }
        } else if (typeof m.forcedPts1 === 'number' || typeof m.forcedPts2 === 'number') {
            return [{
                key: 'forced',
                p1: Number(m.forcedPts1) || 0,
                p2: Number(m.forcedPts2) || 0,
                ghostPts: 0,
                weight: 1
            }];
        }
        return matchOutcomes(m.idProb);
    }

    function rollOutcome(outcomes) {
        let roll = Math.random();
        for (let i = 0; i < outcomes.length - 1; i++) {
            roll -= outcomes[i].weight;
            if (roll < 0) return outcomes[i];
        }
        return outcomes[outcomes.length - 1];
    }

    /**
     * Exhaustive weighted enumeration of unfinished last-round matches.
     */
    function executeExactTieSimulation(ctx) {
        const liveUnfinishedMatches = ctx.liveUnfinishedMatches || [];
        const counters = emptyScenarioCounters();

        const choices = new Array(liveUnfinishedMatches.length);
        let exactCombinations = 0;
        const dfsCounted = function (matchIdx, weight) {
            if (weight === 0) return;
            if (matchIdx >= liveUnfinishedMatches.length) {
                exactCombinations++;
                const built = createBoard(ctx);
                for (let i = 0; i < choices.length; i++) {
                    applyMatchOutcome(built.boardMap, liveUnfinishedMatches[i], choices[i]);
                }
                scoreLastRoundScenarios(ctx, built.simBoard, built.boardMap, counters, weight);
                return;
            }
            const m = liveUnfinishedMatches[matchIdx];
            const outs = matchOutcomesFor(m);
            for (let oi = 0; oi < outs.length; oi++) {
                choices[matchIdx] = outs[oi];
                dfsCounted(matchIdx + 1, weight * outs[oi].weight);
            }
        };

        if (liveUnfinishedMatches.length === 0) {
            const { simBoard, boardMap } = createBoard(ctx);
            scoreLastRoundScenarios(ctx, simBoard, boardMap, counters, 1);
            exactCombinations = 1;
        } else {
            dfsCounted(0, 1);
        }

        const denom = counters.weightSum > 0 ? counters.weightSum : 1;
        return buildResultPayload(ctx, counters, denom, 'exact', {
            simCountUsed: 0,
            exactCombinations: exactCombinations,
            exactUnfinishedMatches: liveUnfinishedMatches.length
        });
    }

    /**
     * @param {object} ctx serializable simulation context
     * @returns {object} chance* / pts* result payload
     */
    function executeMonteCarloTieSimulation(ctx) {
        const SIM_COUNT = Math.max(20, Number(ctx.simCount) || 100);
        const { cutSize, currentRound, totalRounds, matchesLeft } = ctx;
        const t = ctx.targetBasePts;
        const o = ctx.oppBasePts || 0;
        const openPair = !ctx.isCurrentMatchFinished && ctx.opponentId;
        const fixedAheadCount = Number(ctx.fixedAheadCount) || 0;
        const idGoals = ctx.idGoals || [{ size: cutSize, rule: ctx.cutRule || 'hard' }];
        const unfinished = (ctx.liveUnfinishedMatches || []).map(m => ({ m, outcomes: matchOutcomesFor(m) }));
        const plain = matchOutcomes(0);
        const agreed = matchOutcomes(P_ID);
        const counters = emptyScenarioCounters();
        const rollPts = () => rollOutcome(plain).ghostPts;

        for (let simIdx = 0; simIdx < SIM_COUNT; simIdx++) {
            const { simBoard, boardMap } = createBoard(ctx);
            for (let i = 0; i < unfinished.length; i++) {
                applyMatchOutcome(boardMap, unfinished[i].m, rollOutcome(unfinished[i].outcomes));
            }

            // Kto zrezygnował, nie gra dalej, ale zostaje w tabeli.
            const field = currentRound < totalRounds ? simBoard.filter(p => p.active) : [];
            for (let r = currentRound + 1; r <= totalRounds; r++) {
                field.sort((a, b) => (b.points !== a.points ? b.points - a.points : Math.random() - 0.5));
                const sortedPts = r === totalRounds ? field.map(p => p.points) : null;
                for (let pi = 0; pi < field.length; pi += 2) {
                    const p1 = field[pi];
                    const p2 = field[pi + 1];
                    p1.played++;
                    if (!p2) {
                        p1.points += 3;
                        continue;
                    }
                    p2.played++;
                    p1.opponents.push(p2.id);
                    p2.opponents.push(p1.id);
                    const id = sortedPts && idProbability(sortedPts, p1.points, p2.points, idGoals, fixedAheadCount) > 0;
                    const res = rollOutcome(id ? agreed : plain);
                    p1.points += res.p1;
                    p2.points += res.p2;
                }
            }

            // Mecze gracza i rywala po tych, które ustala scenariusz.
            const tAuto = [0, 0, 0, 0];
            const oAuto = [0, 0, 0, 0];
            for (let mIdx = 1; mIdx < matchesLeft; mIdx++) {
                const tRoll = rollPts();
                const oRoll = rollPts();
                for (let k = 1; k <= Math.min(3, mIdx); k++) {
                    tAuto[k] += tRoll;
                    oAuto[k] += oRoll;
                }
            }

            addBubble(ctx, simBoard, counters, 1);
            const check = makeCheckPlayerCut(ctx, simBoard, boardMap);
            const opp = (pts) => (openPair ? pts : null);
            const hit = (key, ok) => { if (ok) counters[key]++; };

            hit('tieSuccesses', check('t', t + 1 + tAuto[1], opp(o + 1 + oAuto[1])));
            hit('oppTieSuccesses', check('o', opp(t + 1 + tAuto[1]), o + 1 + oAuto[1]));
            hit('winSuccesses', check('t', t + 3 + tAuto[1], opp(o + oAuto[1])));
            hit('lossSuccesses', check('t', t + tAuto[1], opp(o + 3 + oAuto[1])));

            hit('doubleTieSuccesses', check('t', t + 2 + tAuto[2], opp(o + 2 + oAuto[2])));
            hit('oppDoubleTieSuccesses', check('o', opp(t + 2 + tAuto[2]), o + 2 + oAuto[2]));
            hit('winTieSuccesses', check('t', t + 4 + tAuto[2]));
            hit('winLossSuccesses', check('t', t + 3 + tAuto[2]));
            hit('tieLossSuccesses', check('t', t + 1 + tAuto[2]));
            hit('doubleWinSuccesses', check('t', t + 6 + tAuto[2]));

            // All remaining matches as ID (+1 each). Formerly hardcoded +3, which
            // falsely looked "safe" when matchesLeft was 4+ (e.g. Worlds R8/11).
            hit('tripleTieSuccesses', check('t', t + matchesLeft, opp(o + matchesLeft)));
            hit('oppTripleTieSuccesses', check('o', opp(t + matchesLeft), o + matchesLeft));

            // 3-match plan paths only make sense when exactly 3 matches remain.
            // With 4+ left, keep win-out as +3*matchesLeft; other hybrids stay 3-match shaped
            // but UI must not treat them as finishing the Swiss.
            if (matchesLeft === 3) {
                hit('winDoubleTieSuccesses', check('t', t + 5));
                hit('oppWinDoubleTieSuccesses', check('o', null, o + 5));
                hit('winTieLossSuccesses', check('t', t + 4));
                hit('twoWinLossSuccesses', check('t', t + 6));
                hit('twoWinTieSuccesses', check('t', t + 7));
                hit('tripleWinSuccesses', check('t', t + 9));
            } else if (matchesLeft > 3) {
                hit('tripleWinSuccesses', check('t', t + matchesLeft * 3));
            }
        }

        return buildResultPayload(ctx, counters, SIM_COUNT, 'montecarlo', {
            simCountUsed: SIM_COUNT
        });
    }

    function executePreparedTieSimulation(ctx) {
        const input = ctx || {};
        setMwFloor(input.mwFloor);
        if (canUseExactEnumeration(input)) {
            return executeExactTieSimulation(input);
        }
        const result = executeMonteCarloTieSimulation(input);
        const algo = normalizeAlgorithm(input.algorithm);
        if (algo === 'exact' && Number(input.matchesLeft) === 1) {
            result.method = 'montecarlo_fallback';
            result.exactFallbackReason = 'too_many_unfinished_or_not_last_round';
        }
        return result;
    }

    const api = {
        getAdaptiveSimCount,
        canUseExactEnumeration,
        normalizeAlgorithm,
        EXACT_MAX_MATCHES_HYBRID,
        EXACT_MAX_MATCHES_STRICT,
        executePreparedTieSimulation,
        executeMonteCarloTieSimulation,
        executeExactTieSimulation,
        get MW_FLOOR() { return MW_FLOOR; },
        setMwFloor,
        matchWinPct,
        idProbability
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    root.LorcanaTieSim = api;
})(typeof self !== 'undefined' ? self : globalThis);
