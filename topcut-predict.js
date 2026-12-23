/**
 * Przewidywany wynik Top Cutu po zakończeniu Swissa.
 *
 * Szansa na wygranie meczu zależy tylko od rozstawienia (seed po Swissie):
 *   P(a wygrywa z b) = seedB^K / (seedA^K + seedB^K)
 * K dobrane na 1008 meczach pucharowych ze 156 turniejów Play Hub (grudzień 2026), głównie lokalnych.
 * Wyższy seed wygrał tam 61% meczów, więc przewaga faworyta jest niewielka.
 * Szanse na kolejne etapy są liczone dokładnie (bez losowania).
 */
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = factory();
    } else {
        root.LorcanaTopCutPredict = factory();
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const SEED_EXPONENT = 0.394;
    const isPowerOfTwo = (n) => Number.isInteger(n) && n >= 2 && (n & (n - 1)) === 0;
    const same = (a, b) => a != null && b != null && String(a) === String(b);
    const isDone = (m) => ['COMPLETE', 'COMPLETED', 'FINISHED'].includes(String(m?.status || '').toUpperCase());

    function winProbability(seedA, seedB) {
        const a = Math.pow(Math.max(1, Number(seedA) || 1), SEED_EXPONENT);
        const b = Math.pow(Math.max(1, Number(seedB) || 1), SEED_EXPONENT);
        return b / (a + b);
    }

    /** Kolejność w drabince: [1, 8, 4, 5, 2, 7, 3, 6] dla 8. */
    function bracketOrder(size) {
        let order = [1];
        while (order.length < size) {
            const sum = order.length * 2 + 1;
            order = order.flatMap((s) => [s, sum - s]);
        }
        return order;
    }

    /**
     * matches: pary bieżącej rundy w kolejności drabinki, [{ a: {id, seed}, b: {id, seed}, winnerId }].
     * Zwraca graczy z polem reach: { 4: szansa na Top 4, 2: finał, 1: wygrana }.
     */
    function predictBracket(matches) {
        const size = matches.length * 2;
        const players = matches.flatMap((m) => [m.a, m.b]);
        const reach = players.map(() => ({}));
        let alive = players.map(() => 1);

        for (let block = 1; block < size; block *= 2) {
            const next = players.map((p, i) => {
                const start = Math.floor(i / block) * block;
                const rival = start % (block * 2) === 0 ? start + block : start - block;
                if (block === 1) {
                    const w = matches[Math.floor(i / 2)].winnerId;
                    if (w != null) return same(w, p.id) ? 1 : 0;
                }
                let sum = 0;
                for (let j = rival; j < rival + block; j++) {
                    sum += alive[j] * winProbability(p.seed, players[j].seed);
                }
                return alive[i] * sum;
            });
            alive = next;
            next.forEach((v, i) => { reach[i][size / (block * 2)] = v; });
        }

        return players.map((p, i) => Object.assign({}, p, { reach: reach[i], win: reach[i][1] }))
            .sort((x, y) => y.win - x.win || x.seed - y.seed);
    }

    function rankedRows(standings) {
        return (standings || [])
            .filter((s) => (s?.player?.id ?? s?.id) != null)
            .map((s, i) => ({
                id: s.player?.id ?? s.id,
                rank: Number(s.rank) || i + 1,
                points: Number(s.match_points) || 0,
                omw: Number(s.opponent_match_win_percentage) || 0
            }))
            .sort((a, b) => a.rank - b.rank);
    }

    const byTable = (list) => [...list].sort((a, b) => (Number(a.table_number) || 0) - (Number(b.table_number) || 0));
    const idsOf = (m) => (m?.players || []).map((p) => (p && typeof p === 'object' ? p.id : p));

    /**
     * rounds: { numerRundy: [mecze] }. Play Hub numeruje rundy pucharowe dalej po Swissie
     * i dolicza punkty za wygrane w Top Cucie do tabeli, dlatego seedy bierzemy z rundy Swiss
     * albo z par pierwszej rundy pucharowej, a nie z aktualnej kolejności.
     *
     * status: 'none' (bez Top Cutu) | 'waiting' (Swiss trwa) | 'unavailable' | 'ready' | 'finished'
     */
    function resolveTopCutState(input) {
        const { standings, rounds = {}, isCompleted, hasTopCut = true } = input || {};
        const swissRounds = Number(input?.swissRounds) || 0;
        const activeRound = Number(input?.activeRound) || 0;
        const standingsRound = Number(input?.standingsRound) || 0;
        const cutSize = Number(input?.cutSize) || 0;

        if (!hasTopCut || !swissRounds) return { status: 'none' };
        const rows = rankedRows(standings);
        if (activeRound <= swissRounds) {
            if (isCompleted) return { status: 'none' };
            if (activeRound < swissRounds || standingsRound < swissRounds) return { status: 'waiting' };
            if (!isPowerOfTwo(cutSize) || rows.length < cutSize) return { status: 'unavailable' };
            const seeds = rows.slice(0, cutSize).map((r, i) => ({ id: r.id, seed: i + 1 }));
            const order = bracketOrder(cutSize);
            const matches = [];
            for (let i = 0; i < cutSize; i += 2) {
                matches.push({ a: seeds[order[i] - 1], b: seeds[order[i + 1] - 1], winnerId: null });
            }
            return { status: 'ready', size: cutSize, paired: false, approxSeeds: false, matches };
        }

        const current = byTable(rounds[activeRound] || []);
        const count = current.length;
        if (!count || !(count === 1 || isPowerOfTwo(count)) || current.some((m) => idsOf(m).length !== 2)) {
            return { status: 'unavailable' };
        }
        const { seeds, approx } = resolveSeeds({ rows, rounds, swissRounds, activeRound, standingsRound, current });
        if (!seeds) return { status: 'unavailable' };

        // Stół i gra w następnej rundzie ze zwycięzcą stołu (liczba stołów + 1 - i).
        const order = count === 1 ? [1] : bracketOrder(count);
        const matches = order.map((n) => {
            const m = current[n - 1];
            const [x, y] = idsOf(m).map((id) => ({ id, seed: seeds.get(String(id)) }));
            const [a, b] = x.seed <= y.seed ? [x, y] : [y, x];
            return { a, b, winnerId: isDone(m) ? (m.winning_player ?? null) : null };
        });
        const finished = count === 1 && matches[0].winnerId != null;
        return { status: finished ? 'finished' : 'ready', size: count * 2, paired: true, approxSeeds: approx, matches };
    }

    function resolveSeeds({ rows, rounds, swissRounds, activeRound, standingsRound, current }) {
        const seeds = new Map();
        const first = byTable(rounds[swissRounds + 1] || []);
        const wanted = current.flatMap(idsOf).map(String);
        const complete = () => wanted.every((id) => seeds.has(id));

        if (standingsRound === swissRounds && activeRound === swissRounds + 1) {
            // Kolejność wśród grających: ktoś z Top 8 mógł zrezygnować i wpuścić następnego.
            rows.filter((r) => wanted.includes(String(r.id))).forEach((r, i) => seeds.set(String(r.id), i + 1));
            if (complete()) return { seeds, approx: false };
        }
        seeds.clear();
        if (first.length && first.every((m) => idsOf(m).length === 2)) {
            first.forEach((m, i) => {
                const [high, low] = idsOf(m);
                seeds.set(String(high), i + 1);
                seeds.set(String(low), first.length * 2 - i);
            });
            if (complete()) return { seeds, approx: false };
        }

        // Brak pierwszej rundy pucharowej w danych: odejmij punkty zdobyte w Top Cucie i ustaw tabelę od nowa.
        seeds.clear();
        const cutWins = new Map();
        for (let r = swissRounds + 1; r <= activeRound; r++) {
            (rounds[r] || []).forEach((m) => {
                idsOf(m).forEach((id) => {
                    const won = r <= standingsRound && isDone(m) && same(id, m.winning_player);
                    cutWins.set(String(id), r - swissRounds - 1 + (won ? 1 : 0));
                });
            });
        }
        rows.map((r) => ({ id: String(r.id), omw: r.omw, points: r.points - 3 * (cutWins.get(String(r.id)) || 0) }))
            .sort((a, b) => b.points - a.points || b.omw - a.omw)
            .forEach((r, i) => seeds.set(r.id, i + 1));
        return complete() ? { seeds, approx: true } : { seeds: null, approx: true };
    }

    return { SEED_EXPONENT, winProbability, bracketOrder, predictBracket, resolveTopCutState };
});
