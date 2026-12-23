<?php
/**
 * Skrót historii rund: kto z kim grał i jak się skończyło.
 *
 * Tryb "critical" pobiera tylko bieżącą i ostatnią rundę, a dokładne OMW% wymaga wszystkich rywali.
 * Zakończona runda już się nie zmienia, więc pobieramy ją raz i trzymamy w cache_{id}.history.json.
 *
 * Format rundy: płaska lista trójek [gracz1, gracz2, wynik, ...] w kolejności stołów.
 * gracz2 = 0 to bye. Wynik: 1/2 = wygrał gracz 1/2, 3 = remis, 0 = brak wyniku.
 */

if (!defined('LORCANA_HISTORY_ROUNDS_PER_REFRESH')) {
    define('LORCANA_HISTORY_ROUNDS_PER_REFRESH', 3);
}
if (!defined('LORCANA_HISTORY_TIME_BUDGET')) {
    define('LORCANA_HISTORY_TIME_BUDGET', 15); // sekundy; po tym czasie nie zaczynamy kolejnej rundy
}

function lorcana_history_cache_file($eventId) {
    return LORCANA_CACHE_ROOT . '/cache_' . (int)$eventId . '.history.json';
}

/** @return array<int,int> płaska lista trójek; mecze muszą być po lorcana_slim_match() */
function lorcana_pack_round_matches($matches) {
    if (is_array($matches) && isset($matches['results']) && is_array($matches['results'])) {
        $matches = $matches['results'];
    }
    if (!is_array($matches)) {
        return [];
    }
    $matches = array_values(array_filter($matches, 'is_array'));
    usort($matches, function ($a, $b) {
        return (int)($a['table_number'] ?? PHP_INT_MAX) <=> (int)($b['table_number'] ?? PHP_INT_MAX);
    });

    $out = [];
    foreach ($matches as $m) {
        $players = array_values($m['players'] ?? []);
        $a = (int)($players[0] ?? 0);
        $b = (int)($players[1] ?? 0);
        if ($a <= 0) {
            continue;
        }
        $winner = (int)($m['winning_player'] ?? 0);
        if ($b <= 0) {
            $b = 0;
            $code = !empty($m['match_is_loss']) ? 2 : 1;
        } elseif (!empty($m['match_is_intentional_draw']) || !empty($m['match_is_unintentional_draw'])) {
            $code = 3;
        } elseif ($winner === $a) {
            $code = 1;
        } elseif ($winner === $b) {
            $code = 2;
        } else {
            $code = 0;
        }
        array_push($out, $a, $b, $code);
    }
    return $out;
}

function lorcana_packed_player_count(array $packed) {
    $n = 0;
    for ($i = 0; $i + 2 < count($packed); $i += 3) {
        $n += $packed[$i + 1] > 0 ? 2 : 1;
    }
    return $n;
}

/** @return array<int, array<int,int>> */
function lorcana_read_opponent_history($eventId) {
    $path = lorcana_history_cache_file($eventId);
    $data = is_file($path) ? json_decode((string)@file_get_contents($path), true) : null;
    $rounds = [];
    foreach ((is_array($data) && is_array($data['rounds'] ?? null)) ? $data['rounds'] : [] as $r => $packed) {
        if ((int)$r > 0 && is_array($packed) && count($packed) >= 3) {
            $rounds[(int)$r] = $packed;
        }
    }
    return $rounds;
}

/**
 * Uzupełnia brakujące zakończone rundy (kilka na jedno odświeżenie) i zwraca wszystko, co już mamy.
 *
 * @param array<int, array{id:mixed}> $eligibleRounds rundy z Play Hub, klucz = numer
 * @param int $throughRound ostatnia runda z gotową tabelą
 * @param array $roundsMatches rundy pobrane już w tym odświeżeniu
 * @param callable|null $fetchRound function ($roundId): lista odchudzonych meczów albo null
 * @return array<int, array<int,int>>
 */
function lorcana_update_opponent_history($eventId, array $eligibleRounds, $throughRound, array $roundsMatches, $fetchRound = null) {
    $rounds = lorcana_read_opponent_history($eventId);
    $before = $rounds;
    $throughRound = (int)$throughRound;

    // Świeżo pobrane rundy nadpisują zapis: sędzia mógł poprawić wynik.
    foreach ($roundsMatches as $r => $entry) {
        if ((int)$r < 1 || (int)$r > $throughRound) {
            continue;
        }
        $packed = lorcana_pack_round_matches($entry['matches'] ?? null);
        if ($packed) {
            $rounds[(int)$r] = $packed;
        }
    }

    // Graczy tylko ubywa, więc wcześniejsza runda z mniejszą liczbą osób jest pobrana niekompletnie.
    $minPlayers = isset($rounds[$throughRound]) ? lorcana_packed_player_count($rounds[$throughRound]) : 0;
    $started = microtime(true);
    $fetched = 0;
    for ($r = 1; $r < $throughRound && $fetchRound !== null; $r++) {
        if (isset($rounds[$r]) || empty($eligibleRounds[$r]['id'])) {
            continue;
        }
        if ($fetched >= LORCANA_HISTORY_ROUNDS_PER_REFRESH || microtime(true) - $started > LORCANA_HISTORY_TIME_BUDGET) {
            break;
        }
        $fetched++;
        $packed = lorcana_pack_round_matches($fetchRound($eligibleRounds[$r]['id']));
        if ($packed && lorcana_packed_player_count($packed) >= $minPlayers) {
            $rounds[$r] = $packed;
        }
    }

    ksort($rounds, SORT_NUMERIC);
    if ($rounds && $rounds !== $before) {
        lorcana_atomic_write_json(lorcana_history_cache_file($eventId), ['rounds' => (object)$rounds]);
    }
    return $rounds;
}
