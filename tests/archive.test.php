<?php
/**
 * Archiwum turniejów. Uruchom: php tests/archive.test.php
 */
error_reporting(E_ALL);
$tmp = sys_get_temp_dir() . '/lorcana_archive_' . getmypid();
mkdir($tmp);
define('LORCANA_CACHE_ROOT', $tmp);
require_once dirname(__DIR__) . '/lib/playhub_fetch.php';
require_once dirname(__DIR__) . '/lib/archive.php';

function check($cond, $msg) {
    if (!$cond) {
        fwrite(STDERR, "FAIL: $msg\n");
        exit(1);
    }
    echo "ok - $msg\n";
}

$names = [1 => ['Ala Kowalska', '[GPL] Ala'], 2 => ['Bob', 'Bob'], 3 => ['Cel Żuk', 'Żółw'], 4 => ['Dan', 'Dan']];
$ink = [1 => ['steel', 'amber'], 2 => ['ruby', 'sapphire'], 3 => ['ruby', 'sapphire']];
$rel = function ($id) use ($names, $ink) {
    $symbols = array_map(function ($k) {
        return ['symbol_key' => $k, 'name' => ucfirst($k)];
    }, $ink[$id] ?? []);
    return ['player' => ['id' => $id, 'best_identifier' => $names[$id][0]], 'user_event_status' => ['deck_descriptor_label' => ['parts' => [['symbols' => $symbols]]]]];
};
$m = function ($table, $a, $b, $winner, $gw = 2, $gl = 0, $extra = []) use ($rel) {
    $ids = array_values(array_filter([$a, $b]));
    return array_merge(['id' => $table, 'table_number' => $table, 'status' => 'COMPLETE', 'players' => $ids, 'winning_player' => $winner,
        'games_won_by_winner' => $gw, 'games_won_by_loser' => $gl, 'player_match_relationships' => array_map($rel, $ids)], $extra);
};
$r1 = [$m(2, 3, 4, 4, 2, 1), $m(1, 1, 2, 1)];
$r2 = [$m(1, 1, 4, null, 1, 1, ['match_is_intentional_draw' => true, 'games_drawn' => 1]), $m(2, 2, 3, 3, 2, 1)];
$r3 = [$m(1, 1, 3, 3, 2, 1)];
$payload = function ($eventId, $round, $rounds, $completed = false, $date = '2026-11-13T09:00:00+00:00') use ($names) {
    $list = [];
    foreach ($rounds as $r => $matches) {
        $list[$r] = ['round_number' => $r, 'matches' => ['results' => $matches]];
    }
    $standings = [];
    foreach ($names as $id => $n) {
        $standings[] = ['rank' => $id, 'match_points' => 3, 'opponent_match_win_percentage' => 0.5, 'player' => ['id' => $id, 'best_identifier' => $n[0]], 'user_event_status' => ['best_identifier' => $n[1]]];
    }
    return lorcana_slim_event_payload(['eventId' => $eventId, 'eventName' => 'DLC Test', 'startDate' => $date, 'playerCount' => 4, 'isCompleted' => $completed,
        'standingsRound' => $round, 'activeRound' => max(array_keys($rounds)), 'totalRounds' => 2, 'swissPhases' => [2], 'topCutSize' => 2,
        'standings' => ['standings' => $standings], 'roundsMatches' => $list]);
};

// Trwa runda 2: archiwum ma wyniki rundy 2 na bieżąco, a rundy 1 jeszcze brakuje.
$unfinished = $r2;
$unfinished[1]['winning_player'] = null;
$doc = lorcana_archive_payload($payload(10, 1, [2 => $unfinished]), 'playhub', [1 => 101]);
check(array_keys($doc['rounds']) === [2] && $doc['done'] === [], 'trwająca runda zapisana, ale nie jako skończona');
check(lorcana_archive_pending($doc) === [1 => 101], 'brakująca runda czeka na dociągnięcie');
check($doc['p'][1] === ['[GPL] Ala (Ala K.)', 'amber/steel'], 'nick z imieniem i kolory talii');
check($doc['p'][3][0] === 'Żółw (Cel Ż.)', 'polskie litery w inicjale');

// Niekompletna runda nic nie psuje, a dobra trafia do archiwum.
$calls = [];
$doc = lorcana_archive_fill(10, function ($id) use (&$calls) {
    $calls[] = $id;
    return null;
});
check($calls === [101] && $doc['done'] === [], 'nieudane pobranie zostawia rundę do następnego razu');
$doc = lorcana_archive_fill(10, function () use ($r1) {
    return lorcana_slim_matches_list($r1);
});
check($doc['rounds'][1] === [1, 1, 2, 1, 2, 0, 0, 2, 3, 4, 2, 1, 2, 0], 'kolejność stołów i wynik w grach z perspektywy obu graczy');

// Koniec turnieju: poprawiony wynik rundy 2 i finał.
$doc = lorcana_archive_payload($payload(10, 3, [2 => $r2, 3 => $r3], true), 'playhub', [1 => 101, 2 => 102, 3 => 103]);
check($doc['done'] === [1, 2, 3] && $doc['completed'], 'komplet rund');
check(array_slice($doc['rounds'][2], 0, 7) === [1, 1, 4, 3, 1, 1, 1], 'remis z liczbą remisowych gier');
$copy = $doc;
check(lorcana_archive_put_round($copy, 2, [$r2[0]], true) === false, 'mniejsza runda nie nadpisuje pełnej');
$mtime = filemtime(lorcana_archive_event_file(10));
touch(lorcana_archive_event_file(10), $mtime - 100);
clearstatcache();
lorcana_archive_payload($payload(10, 3, [2 => $r2, 3 => $r3], true), 'playhub', [1 => 101, 2 => 102, 3 => 103]);
clearstatcache();
check(filemtime(lorcana_archive_event_file(10)) === $mtime - 100, 'bez zmian nie zapisuje pliku');

$json = json_decode(file_get_contents(lorcana_archive_event_file(10)), true);
if (function_exists('gzdecode')) {
    check($json == json_decode(gzdecode(file_get_contents(lorcana_archive_event_file(10) . '.gz')), true), 'skrót gzip taki sam jak plik');
}
check(isset($json['rounds']['1'], $json['p']['1']), 'numery rund i graczy zostają kluczami');
$index = lorcana_archive_read('index.json')[10];
check($index['rounds'] === 3 && $index['missing'] === 0 && $index['decks'] === 3 && $index['date'] === '2026-11-13', 'wpis na liście turniejów');

// Mecz 2-3 to ta sama talia, a mecze z graczem 4 (bez kolorów) nie wchodzą do mety.
$meta = lorcana_archive_read('meta.json')[10];
check($meta['d']['amber/steel'] === [1, 1, 1, 0, 1] && $meta['d']['ruby/sapphire'] === [2, 1, 1, 0, 1], 'bilans talii');
check($meta['m'] === ['amber/steel|ruby/sapphire' => [1, 1, 0]], 'talia na talię');

// Ten sam numer turnieju i gracza w Melee to kto inny. Starszy turniej nie podmienia nicku.
lorcana_archive_payload($payload(10, 1, [1 => $r1], true), 'melee', [1 => 201]);
$names[1][1] = 'StaryNick';
lorcana_archive_payload($payload(11, 1, [1 => $r1], true, '2026-01-01T09:00:00+00:00'), 'playhub', [1 => 301]);
check(lorcana_archive_read_event(LORCANA_MELEE_ID_BASE + 10) !== null, 'turniej z Melee pod własnym id');
$found = lorcana_archive_search_players('ala');
check(array_column($found, 'id') === ['1', 'm1'] && $found[0]['events'] === 2, 'wyszukiwarka graczy');
check($found[0]['name'] === '[GPL] Ala (Ala K.)', 'nick z najnowszego turnieju');
check(array_column(lorcana_archive_search_players('zolw'), 'id') === ['3', 'm3'], 'szukanie bez polskich znaków');
check(lorcana_archive_search_players('a') === [], 'jedna litera to za mało');

$player = lorcana_archive_player('3');
check(array_column($player['events'], 'id') === [10, 11], 'turnieje gracza od najnowszego');
$games = $player['events'][0]['games'];
check(array_column($games, 'res') === ['l', 'w', 'w'] && $games[0]['my'] === 1 && $games[0]['their'] === 2, 'wyniki z perspektywy gracza');
check($games[2]['opp'] === '1' && $games[2]['oppDeck'] === 'amber/steel' && $player['events'][0]['rank'] === 3, 'rywal, jego talia i miejsce');
check(lorcana_archive_player('999') === null, 'nieznany gracz');

check(lorcana_archive_parse_ref('https://melee.gg/Tournament/View/530829') === LORCANA_MELEE_ID_BASE + 530829, 'link z Melee');
check(lorcana_archive_parse_ref('1254364') === 1254364 && lorcana_archive_parse_ref('abc') === 0, 'numer z Play Hub');
check(lorcana_matches_incomplete(['expected' => 3, 'results' => [1, 2]]) && !lorcana_matches_incomplete(['expected' => null, 'results' => []]), 'wykrywanie brakującej strony');

lorcana_prune_old_caches(0, -1);
check(is_file(lorcana_archive_event_file(10)), 'czyszczenie cache nie rusza archiwum');
