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

/** Mecze rundy w kolejności stołów. */
function lorcana_sorted_matches($matches) {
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

    return $matches;
}

/** Mecz po lorcana_slim_match() → [gracz1, gracz2, wynik] albo null, gdy nie ma graczy. */
function lorcana_match_result(array $m) {
    $players = array_values($m['players'] ?? []);
    $a = (int)($players[0] ?? 0);
    $b = (int)($players[1] ?? 0);
    if ($a <= 0) {
        return null;
    }
    $winner = (int)($m['winning_player'] ?? 0);
    if ($b <= 0) {
        return [$a, 0, !empty($m['match_is_loss']) ? 2 : 1];
    }
    if (!empty($m['match_is_intentional_draw']) || !empty($m['match_is_unintentional_draw'])) {
        return [$a, $b, 3];
    }
    return [$a, $b, $winner === $a ? 1 : ($winner === $b ? 2 : 0)];
}

/** @return array<int,int> płaska lista trójek */
function lorcana_pack_round_matches($matches) {
    $out = [];
    foreach (lorcana_sorted_matches($matches) as $m) {
        $r = lorcana_match_result($m);
        if ($r !== null) {
            array_push($out, $r[0], $r[1], $r[2]);
        }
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

/** Rundy, z których zebraliśmy już kolory talii. @return array<int,int> */
function lorcana_read_history_ink_rounds($eventId) {
    $path = lorcana_history_cache_file($eventId);
    $data = is_file($path) ? json_decode((string)@file_get_contents($path), true) : null;
    return array_map('intval', is_array($data) && is_array($data['inkRounds'] ?? null) ? array_values($data['inkRounds']) : []);
}

/** Dopisuje kolory talii z tej rundy; już znanych nie zmienia, bo pochodzą z nowszych rund. */
function lorcana_harvest_round_inks($eventId, $matches) {
    $found = array_diff_key(
        lorcana_collect_player_inks([['matches' => $matches]]),
        lorcana_read_player_inks_cache($eventId)
    );
    if ($found) {
        lorcana_merge_player_inks_cache($eventId, $found);
    }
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
    // Rundy zapisane przez starszą wersję nie mają zebranych kolorów, więc pobieramy je jeszcze raz.
    $inkRounds = lorcana_read_history_ink_rounds($eventId);
    $inkBefore = $inkRounds;
    $throughRound = (int)$throughRound;

    // Świeżo pobrane rundy nadpisują zapis: sędzia mógł poprawić wynik.
    foreach ($roundsMatches as $r => $entry) {
        if ((int)$r < 1 || (int)$r > $throughRound) {
            continue;
        }
        $packed = lorcana_pack_round_matches($entry['matches'] ?? null);
        if ($packed) {
            $rounds[(int)$r] = $packed;
            lorcana_harvest_round_inks($eventId, $entry['matches']);
            $inkRounds[] = (int)$r;
        }
    }

    // Graczy tylko ubywa, więc wcześniejsza runda z mniejszą liczbą osób jest pobrana niekompletnie.
    $minPlayers = isset($rounds[$throughRound]) ? lorcana_packed_player_count($rounds[$throughRound]) : 0;
    $started = microtime(true);
    $fetched = 0;
    for ($r = 1; $r < $throughRound && $fetchRound !== null; $r++) {
        if ((isset($rounds[$r]) && in_array($r, $inkRounds, true)) || empty($eligibleRounds[$r]['id'])) {
            continue;
        }
        if ($fetched >= LORCANA_HISTORY_ROUNDS_PER_REFRESH || microtime(true) - $started > LORCANA_HISTORY_TIME_BUDGET) {
            break;
        }
        $fetched++;
        $matches = $fetchRound($eligibleRounds[$r]['id']);
        $packed = lorcana_pack_round_matches($matches);
        if ($packed && lorcana_packed_player_count($packed) >= $minPlayers) {
            $rounds[$r] = $packed;
            lorcana_harvest_round_inks($eventId, $matches);
            $inkRounds[] = $r;
        }
    }

    $inkRounds = array_values(array_unique($inkRounds));
    sort($inkRounds);
    ksort($rounds, SORT_NUMERIC);
    if ($rounds && ($rounds !== $before || $inkRounds !== $inkBefore)) {
        lorcana_atomic_write_json(lorcana_history_cache_file($eventId), ['rounds' => (object)$rounds, 'inkRounds' => $inkRounds]);
    }
    return $rounds;
}
