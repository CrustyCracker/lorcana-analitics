<?php
/**
 * Historia rywali do dokładnego OMW%. Uruchom: php tests/opponent-history.test.php
 */
error_reporting(E_ALL);
$tmp = sys_get_temp_dir() . '/lorcana_history_' . getmypid();
mkdir($tmp);
define('LORCANA_CACHE_ROOT', $tmp);
require_once dirname(__DIR__) . '/lib/playhub_fetch.php';
require_once dirname(__DIR__) . '/lib/opponent_history.php';

function check($cond, $msg) {
    if (!$cond) {
        fwrite(STDERR, "FAIL: $msg\n");
        exit(1);
    }
    echo "ok - $msg\n";
}

$match = function ($table, $players, $winner, $extra = []) {
    return lorcana_slim_match(array_merge([
        'table_number' => $table, 'status' => 'COMPLETE', 'players' => $players, 'winning_player' => $winner,
    ], $extra));
};
$round = [
    $match(2, [3, 4], 4),
    $match(1, [1, 2], 1),
    $match(3, [5, 6], null, ['match_is_intentional_draw' => true]),
    $match(4, [7], 7, ['match_is_bye' => true]),
    $match(5, [8], null, ['match_is_loss' => true]),
];
$packed = lorcana_pack_round_matches(['results' => $round]);
check($packed === [1, 2, 1, 3, 4, 2, 5, 6, 3, 7, 0, 1, 8, 0, 2], 'kolejność stołów, wyniki, bye i walkower');
check(lorcana_packed_player_count($packed) === 8, 'liczba graczy');

$eligible = [];
for ($r = 1; $r <= 7; $r++) {
    $eligible[$r] = ['id' => 100 + $r];
}
$calls = [];
$fetch = function ($id) use (&$calls, $round) {
    $calls[] = $id;
    return $id === 102 && count($calls) < 4 ? array_slice($round, 0, 1) : $round;
};
$now = [6 => ['matches' => ['results' => $round]], 7 => ['matches' => ['results' => $round]]];

$first = lorcana_update_opponent_history(55, $eligible, 6, $now, $fetch);
check($calls === [101, 102, 103], 'najwyżej 3 rundy na odświeżenie');
check(array_keys($first) === [1, 3, 6], 'niepełna runda odrzucona, trwająca pominięta');
$second = lorcana_update_opponent_history(55, $eligible, 6, $now, $fetch);
check(array_keys($second) === [1, 2, 3, 4, 5, 6], 'kolejne odświeżenie uzupełnia braki');
$count = count($calls);
lorcana_update_opponent_history(55, $eligible, 6, $now, $fetch);
check(count($calls) === $count, 'komplet rund nie jest pobierany ponownie');

$json = json_decode(json_encode(['rounds' => $second]), true);
check($json['rounds']['1'] === $packed, 'zapis JSON zachowuje numery rund');
check(is_file(lorcana_history_cache_file(55)), 'plik historii zapisany');

// Kolory talii z wcześniejszych rund: meta dnia 1 obejmuje też graczy, którzy odpadli.
$ink = function ($id, $key) {
    return ['player' => ['id' => $id, 'best_identifier' => 'Gracz'], 'user_event_status' => ['deck_descriptor_label' => ['parts' => [['symbols' => [['symbol_key' => $key, 'name' => ucfirst($key)]]]]]]];
};
$inkRound = lorcana_slim_matches_list([['id' => 1, 'table_number' => 1, 'status' => 'COMPLETE', 'winning_player' => 1, 'players' => [1, 2], 'player_match_relationships' => [$ink(1, 'amber'), $ink(2, 'ruby')]]]);
lorcana_merge_player_inks_cache(56, ['1' => [['key' => 'steel', 'name' => 'Steel']]]);
lorcana_atomic_write_json(lorcana_history_cache_file(56), ['rounds' => (object)[1 => [1, 2, 1], 2 => [1, 2, 1]]]);
$inkCalls = 0;
$fetchInk = function () use (&$inkCalls, $inkRound) {
    $inkCalls++;
    return $inkRound;
};
lorcana_update_opponent_history(56, $eligible, 2, [], $fetchInk);
$known = lorcana_read_player_inks_cache(56);
check(($known['2'][0]['key'] ?? null) === 'ruby', 'kolory ze starszej rundy zapisane, także z pliku starszej wersji');
check(($known['1'][0]['key'] ?? null) === 'steel', 'nowszych kolorów nie nadpisujemy');
lorcana_update_opponent_history(56, $eligible, 2, [], $fetchInk);
check($inkCalls === 1, 'runda z zebranymi kolorami nie jest pobierana ponownie');

array_map('unlink', glob($tmp . '/*'));
rmdir($tmp);
echo "opponent-history OK\n";
