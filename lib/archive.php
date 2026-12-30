<?php
/**
 * Archiwum turniejów: wszystkie rundy, wyniki i kolory talii na stałe.
 *
 * Pliki cache_* są czyszczone po godzinie, a archiwum nie. Zapis robi się sam przy każdym odświeżeniu turnieju,
 * a starsze turnieje dogrywa się w /admin.
 *
 *   archive/event_{id}.json(.gz)  cały turniej
 *   archive/index.json            lista turniejów
 *   archive/meta.json             wyniki talii w każdym turnieju
 *   archive/players.json          kto grał w którym turnieju
 *
 * Runda to płaska lista siódemek [stół, gracz1, gracz2, wynik, gry1, gry2, gryRemis, ...].
 * gracz2 = 0 to bye. Wynik: 1/2 = wygrał gracz 1/2, 3 = remis, 0 = brak wyniku (bye przegrany to 2).
 */

require_once __DIR__ . '/playhub_cache.php';
require_once __DIR__ . '/playhub_slim.php';
require_once __DIR__ . '/opponent_history.php';
require_once __DIR__ . '/melee_fetch.php';

if (!defined('LORCANA_ARCHIVE_STRIDE')) {
    define('LORCANA_ARCHIVE_STRIDE', 7);
}

function lorcana_archive_path($name) {
    return LORCANA_CACHE_ROOT . '/archive/' . $name;
}

function lorcana_archive_event_file($archiveId) {
    return lorcana_archive_path('event_' . (int)$archiveId . '.json');
}

/** Numery z Play Hub i Melee się powtarzają, więc turniej z Melee ma w archiwum id przesunięte o miliard. */
function lorcana_archive_id($eventId, $source) {
    $id = (int)$eventId;
    return $source === 'melee' && $id < LORCANA_MELEE_ID_BASE ? $id + LORCANA_MELEE_ID_BASE : $id;
}

/** Gracze z Play Hub i Melee też mają osobną numerację. */
function lorcana_archive_player_key($playerId, $source) {
    return ($source === 'melee' ? 'm' : '') . (int)$playerId;
}

function lorcana_archive_read($name) {
    $path = lorcana_archive_path($name);
    $data = is_file($path) ? json_decode((string)@file_get_contents($path), true) : null;
    return is_array($data) ? $data : [];
}

function lorcana_archive_read_event($archiveId) {
    $doc = lorcana_archive_read('event_' . (int)$archiveId . '.json');
    return isset($doc['id'], $doc['rounds'], $doc['p']) ? $doc : null;
}

/** @return array<int,int> płaska lista siódemek w kolejności stołów */
function lorcana_archive_pack_round($matches) {
    $out = [];
    foreach (lorcana_sorted_matches($matches) as $m) {
        $r = lorcana_match_result($m);
        if ($r === null) {
            continue;
        }
        list($a, $b, $code) = $r;
        $won = (int)($m['games_won_by_winner'] ?? 0);
        $lost = (int)($m['games_won_by_loser'] ?? 0);
        $second = $code === 2 && $b > 0;
        array_push($out, max(0, (int)($m['table_number'] ?? 0)), $a, $b, $code, $second ? $lost : $won, $second ? $won : $lost, (int)($m['games_drawn'] ?? 0));
    }
    return $out;
}

function lorcana_archive_round_players(array $packed) {
    $ids = [];
    for ($i = 0; $i + LORCANA_ARCHIVE_STRIDE <= count($packed); $i += LORCANA_ARCHIVE_STRIDE) {
        $ids[$packed[$i + 1]] = true;
        if ($packed[$i + 2] > 0) {
            $ids[$packed[$i + 2]] = true;
        }
    }
    return $ids;
}

/** Kolory talii jako „amber/steel”; zawsze w tej samej kolejności. */
function lorcana_archive_deck_key($inks) {
    $keys = array_column(lorcana_normalize_compact_inks($inks), 'key');
    sort($keys, SORT_STRING);
    return implode('/', $keys);
}

/** Nick, a za nim imię, tak jak w tabeli na żywo: „Crusty (Mateusz K.)”. */
function lorcana_archive_player_name(array $row) {
    $raw = trim((string)($row['player']['best_identifier'] ?? ''));
    $nick = trim((string)($row['user_event_status']['best_identifier'] ?? ''));
    if ($nick === '' || $nick === $raw) {
        return $raw;
    }
    $parts = preg_split('/\s+/u', $raw) ?: [];
    for ($i = count($parts) - 1; $i > 0; $i--) {
        if (preg_match('/^\p{L}/u', $parts[$i], $m)) {
            return $nick . ' (' . $parts[0] . ' ' . $m[0] . '.)';
        }
    }
    return $nick;
}

/** Dopisuje rundę do dokumentu. Zakończonej nie zastępuje niczym mniejszym ani niedokończonym. */
function lorcana_archive_put_round(array &$doc, $round, $matches, $final) {
    $round = (int)$round;
    $packed = lorcana_archive_pack_round($matches);
    $done = in_array($round, $doc['done'], true);
    if ($round < 1 || !$packed) {
        return false;
    }
    if ($done && (!$final || count(lorcana_archive_round_players($packed)) < count(lorcana_archive_round_players($doc['rounds'][$round] ?? [])))) {
        return false;
    }
    $doc['rounds'][$round] = $packed;
    ksort($doc['rounds'], SORT_NUMERIC);
    if ($final && !$done) {
        $doc['done'][] = $round;
        sort($doc['done']);
    }
    foreach (lorcana_sorted_matches($matches) as $m) {
        foreach ($m['player_match_relationships'] ?? [] as $rel) {
            $pid = (int)($rel['player']['id'] ?? 0);
            if ($pid > 0 && !isset($doc['p'][$pid])) {
                $doc['p'][$pid] = [(string)($rel['player']['best_identifier'] ?? ''), ''];
            }
        }
    }
    foreach (lorcana_collect_player_inks([['matches' => $matches]]) as $pid => $inks) {
        if (isset($doc['p'][$pid]) && $doc['p'][$pid][1] === '') {
            $doc['p'][$pid][1] = lorcana_archive_deck_key($inks);
        }
    }
    return true;
}

/** Zakończone rundy, których jeszcze nie ma w archiwum: numer => id rundy. */
function lorcana_archive_pending(array $doc) {
    return array_diff_key($doc['rid'] ?? [], array_flip($doc['done'] ?? []));
}

/**
 * Wyniki talii w turnieju. Mecze tych samych talii nie liczą się do procentu wygranych.
 *
 * @return array{d:array<string,array<int,int>>,m:array<string,array<int,int>>}
 *         d: talia => [graczy, wygrane, przegrane, remisy, w top cucie]; m: "a|b" => [wygrane a, wygrane b, remisy]
 */
function lorcana_archive_meta(array $doc) {
    $decks = [];
    $pairs = [];
    $seen = [];
    $swiss = (int)$doc['swiss'];
    foreach ($doc['rounds'] as $round => $packed) {
        foreach (array_keys(lorcana_archive_round_players($packed)) as $pid) {
            $k = $doc['p'][$pid][1] ?? '';
            if ($k === '') {
                continue;
            }
            $decks[$k] = $decks[$k] ?? [0, 0, 0, 0, 0];
            if (!isset($seen[$pid])) {
                $seen[$pid] = true;
                $decks[$k][0]++;
            }
            if ((int)$round === $swiss + 1) {
                $decks[$k][4]++;
            }
        }
        for ($i = 0; $i + LORCANA_ARCHIVE_STRIDE <= count($packed); $i += LORCANA_ARCHIVE_STRIDE) {
            $code = $packed[$i + 3];
            $a = $doc['p'][$packed[$i + 1]][1] ?? '';
            $b = $doc['p'][$packed[$i + 2]][1] ?? '';
            if ($packed[$i + 2] <= 0 || $code === 0 || $a === '' || $b === '' || $a === $b) {
                continue;
            }
            $decks[$a][$code === 3 ? 3 : $code]++;
            $decks[$b][$code === 3 ? 3 : 3 - $code]++;
            $swap = strcmp($a, $b) > 0;
            $key = $swap ? $b . '|' . $a : $a . '|' . $b;
            $pairs[$key] = $pairs[$key] ?? [0, 0, 0];
            $pairs[$key][$code === 3 ? 2 : ($swap ? 2 - $code : $code - 1)]++;
        }
    }
    return ['d' => $decks, 'm' => $pairs];
}

/** Zapisuje turniej razem z listami. Wołać pod blokadą z lorcana_archive_change(). */
function lorcana_archive_write(array $doc) {
    $id = (int)$doc['id'];
    $out = $doc;
    foreach (['p', 'rounds', 'rid'] as $k) {
        $out[$k] = (object)$doc[$k]; // {} zamiast [] i numery rund jako klucze
    }
    $json = json_encode($out, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    if ($json === false || !lorcana_atomic_write_json(lorcana_archive_event_file($id), $json)) {
        error_log('lorcana archive: nie zapisano turnieju ' . $id);
        return false;
    }
    $gz = function_exists('gzencode') ? gzencode($json, 6) : false;
    if ($gz === false || !lorcana_atomic_write_json(lorcana_archive_event_file($id) . '.gz', $gz)) {
        @unlink(lorcana_archive_event_file($id) . '.gz'); // lepiej bez skrótu niż ze starym
    }

    $index = lorcana_archive_read('index.json');
    $index[$id] = [
        'id' => $id,
        'name' => $doc['name'],
        'source' => $doc['source'],
        'game' => $doc['game'],
        'date' => $doc['date'],
        'players' => $doc['players'],
        'swiss' => $doc['swiss'],
        'cut' => $doc['cut'],
        'rounds' => count($doc['done']),
        'missing' => count(lorcana_archive_pending($doc)),
        'completed' => $doc['completed'],
        'decks' => count(array_filter($doc['p'], static function ($p) {
            return $p[1] !== '';
        })),
    ];
    lorcana_atomic_write_json(lorcana_archive_path('index.json'), $index);

    $meta = lorcana_archive_read('meta.json');
    $agg = lorcana_archive_meta($doc);
    if ($agg['d']) {
        $meta[$id] = $agg;
        lorcana_atomic_write_json(lorcana_archive_path('meta.json'), $meta);
    }

    $players = lorcana_archive_read('players.json');
    $changed = false;
    foreach ($doc['p'] as $pid => $p) {
        $key = lorcana_archive_player_key($pid, $doc['source']);
        $row = $players[$key] ?? ['', [], ''];
        $before = $row;
        if (!in_array($id, $row[1], true)) {
            $row[1][] = $id;
        }
        if ($p[0] !== '' && strcmp((string)$doc['date'], (string)$row[2]) >= 0) {
            $row[0] = $p[0]; // nick z najnowszego turnieju
            $row[2] = (string)$doc['date'];
        }
        if ($row !== $before) {
            $players[$key] = $row;
            $changed = true;
        }
    }
    if ($changed) {
        lorcana_atomic_write_json(lorcana_archive_path('players.json'), $players);
    }
    return true;
}

/**
 * Czyta turniej, zmienia go i zapisuje, a w tym czasie nikt inny nie rusza archiwum.
 *
 * @param callable $change function (?array $doc): ?array
 */
function lorcana_archive_change($archiveId, $change) {
    if (!is_dir(lorcana_archive_path(''))) {
        @mkdir(lorcana_archive_path(''), 0755, true);
    }
    $lock = lorcana_acquire_lock(lorcana_archive_path('archive.lock'), true);
    if (!$lock) {
        error_log('lorcana archive: brak dostępu do katalogu archive/');
        return null;
    }
    try {
        $before = lorcana_archive_read_event($archiveId);
        $doc = $change($before);
        if ($doc !== null && $doc != $before) {
            lorcana_archive_write($doc);
        }
        return $doc;
    } finally {
        lorcana_release_lock($lock);
    }
}

/**
 * Dopisuje do archiwum to, co właśnie pobraliśmy.
 *
 * @param array $payload dane turnieju po lorcana_slim_event_payload()
 * @param array<int,int> $finished zakończone rundy: numer => id rundy
 * @param int[] $partial rundy pobrane niekompletnie
 */
function lorcana_archive_payload(array $payload, $source, array $finished, array $partial = []) {
    if (!array_filter($payload['roundsMatches'] ?? [])) {
        return null; // turniej jeszcze nie ruszył
    }
    $id = lorcana_archive_id($payload['eventId'], $source);
    return lorcana_archive_change($id, function ($doc) use ($payload, $source, $finished, $partial, $id) {
        $doc = $doc ?? ['v' => 1, 'id' => $id, 'date' => '', 'cut' => null, 'done' => [], 'rid' => [], 'p' => [], 'rounds' => [], 'fin' => [], 'finRound' => 0];
        $doc['source'] = $source;
        $doc['name'] = (string)($payload['eventName'] ?? '');
        $doc['game'] = $source === 'melee' ? (string)($payload['gameLabel'] ?? '') : 'Lorcana';
        $doc['date'] = substr((string)($payload['startDate'] ?? ''), 0, 10) ?: ($doc['date'] ?: gmdate('Y-m-d'));
        $doc['players'] = (int)($payload['playerCount'] ?? 0);
        $doc['swiss'] = (int)($payload['totalRounds'] ?? 0);
        $doc['phases'] = array_map('intval', $payload['swissPhases'] ?? []);
        $doc['cut'] = $payload['topCutSize'] ?? $doc['cut'];
        $doc['completed'] = !empty($payload['isCompleted']);
        $doc['rid'] = $finished + $doc['rid'];
        ksort($doc['rid'], SORT_NUMERIC);

        $rows = $payload['standings']['standings'] ?? [];
        foreach ($rows as $row) {
            $pid = (int)($row['player']['id'] ?? 0);
            if ($pid <= 0) {
                continue;
            }
            $name = lorcana_archive_player_name($row);
            $deck = lorcana_archive_deck_key($row['inks'] ?? null);
            $old = $doc['p'][$pid] ?? ['', ''];
            $doc['p'][$pid] = [$name !== '' ? $name : $old[0], $deck !== '' ? $deck : $old[1]];
        }
        foreach ($payload['roundsMatches'] as $r => $entry) {
            if (!in_array((int)$r, $partial, true)) {
                lorcana_archive_put_round($doc, $r, $entry['matches'] ?? null, isset($finished[$r]));
            }
        }
        $finRound = (int)($payload['standingsRound'] ?? 0);
        if ($rows && $finRound > 0 && $finRound >= $doc['finRound']) {
            $rate = static function ($v) {
                return (int)round(10000 * (float)$v);
            };
            $doc['fin'] = [];
            foreach ($rows as $row) {
                array_push(
                    $doc['fin'],
                    (int)($row['player']['id'] ?? 0),
                    (int)($row['rank'] ?? 0),
                    (int)($row['match_points'] ?? 0),
                    $rate($row['opponent_match_win_percentage'] ?? 0),
                    $rate($row['game_win_percentage'] ?? 0),
                    $rate($row['opponent_game_win_percentage'] ?? 0)
                );
            }
            $doc['finRound'] = $finRound;
        }
        return $doc;
    });
}

/**
 * Dociąga brakujące zakończone rundy, po kolei, aż skończy się czas.
 *
 * @param callable $fetchRound function (int $roundId): lista odchudzonych meczów albo null, gdy runda jest niekompletna
 */
function lorcana_archive_fill($archiveId, $fetchRound, $maxRounds = LORCANA_HISTORY_ROUNDS_PER_REFRESH, $budget = LORCANA_HISTORY_TIME_BUDGET) {
    $doc = lorcana_archive_read_event($archiveId);
    $started = microtime(true);
    $n = 0;
    foreach ($doc ? lorcana_archive_pending($doc) : [] as $round => $roundId) {
        if ($n++ >= $maxRounds || microtime(true) - $started > $budget) {
            break;
        }
        $matches = $fetchRound((int)$roundId);
        if (!$matches) {
            continue;
        }
        $doc = lorcana_archive_change($archiveId, function ($doc) use ($round, $matches) {
            if ($doc) {
                lorcana_archive_put_round($doc, $round, $matches, true);
            }
            return $doc;
        }) ?? $doc;
    }
    return $doc;
}

/** Pobieranie jednej rundy do archiwum. Niekompletna runda to null, żeby spróbować jeszcze raz przy następnej okazji. */
function lorcana_archive_round_fetcher($archiveId, $authToken = null, $allowLocalSslFallback = false) {
    if ($archiveId >= LORCANA_MELEE_ID_BASE) {
        $referer = MELEE_BASE_URL . '/Tournament/View/' . ($archiveId - LORCANA_MELEE_ID_BASE);
        return static function ($roundId) use ($referer) {
            return melee_fetch_slim_matches($roundId, $referer);
        };
    }
    return static function ($roundId) use ($authToken, $allowLocalSslFallback) {
        $data = lorcana_fetch_all_paginated_matches((int)$roundId, $authToken, $allowLocalSslFallback);
        return $data && !lorcana_matches_incomplete($data) ? lorcana_slim_matches_list($data['results'] ?? $data) : null;
    };
}

/** Link albo numer turnieju → id w archiwum (0, gdy to nie turniej). */
function lorcana_archive_parse_ref($raw) {
    $s = trim((string)$raw);
    if (preg_match('/melee\.gg\/Tournament\/\w+\/(\d{1,9})/i', $s, $m) || preg_match('/^melee[\s:#]*(\d{1,9})$/i', $s, $m)) {
        return LORCANA_MELEE_ID_BASE + (int)$m[1];
    }
    if (preg_match('/ravensburgerplay\.com\/events\/(\d{1,9})/i', $s, $m) || preg_match('/^#?(\d{1,9})$/', $s, $m)) {
        return (int)$m[1];
    }
    return 0;
}

/**
 * Jeden krok dogrywania starego turnieju z /admin: tyle rund, ile zmieści się w czasie. Wołać aż do done = true.
 *
 * @return array{ok:bool,done?:bool,name?:string,rounds?:int,missing?:int,error?:string}
 */
function lorcana_archive_import_step($archiveId, $authToken = null, $allowLocalSslFallback = false, $budget = 20) {
    $archiveId = (int)$archiveId;
    $started = microtime(true);
    lorcana_raise_fetch_time_limit();
    $doc = lorcana_archive_read_event($archiveId);
    if (!$doc || !$doc['completed']) {
        $melee = $archiveId >= LORCANA_MELEE_ID_BASE;
        $built = $melee
            ? melee_build_event_payload($archiveId, ['roundsMode' => 'critical'])
            : lorcana_build_event_payload($archiveId, $authToken, $allowLocalSslFallback, ['roundsMode' => 'critical']);
        if (empty($built['ok'])) {
            return ['ok' => false, 'error' => $built['error'] ?? 'Nie udało się pobrać turnieju.'];
        }
        $doc = lorcana_archive_payload($built['payload'], $melee ? 'melee' : 'playhub', $built['finishedRounds'] ?? [], $built['partialRounds'] ?? []);
        if (!is_file(lorcana_cache_file($archiveId))) {
            @unlink(lorcana_history_cache_file($archiveId));
            @unlink(lorcana_inks_cache_file($archiveId));
        }
        if (!$doc) {
            return ['ok' => false, 'error' => 'Turniej nie ma jeszcze żadnej rundy albo serwer nie może pisać do katalogu archive/.'];
        }
    }
    $before = count(lorcana_archive_pending($doc));
    $left = $budget - (microtime(true) - $started);
    if ($before && $left > 0) {
        $doc = lorcana_archive_fill($archiveId, lorcana_archive_round_fetcher($archiveId, $authToken, $allowLocalSslFallback), 20, $left);
    }
    $missing = count(lorcana_archive_pending($doc));
    return ['ok' => true, 'done' => $missing === 0, 'name' => $doc['name'], 'rounds' => count($doc['done']), 'missing' => $missing, 'stuck' => $left > 0 && $missing > 0 && $missing === $before];
}

/** Małe litery i bez polskich ogonków, żeby „żółw” znalazł się po „zolw”. */
function lorcana_archive_fold($text) {
    $s = strtr((string)$text, ['Ą' => 'a', 'Ć' => 'c', 'Ę' => 'e', 'Ł' => 'l', 'Ń' => 'n', 'Ó' => 'o', 'Ś' => 's', 'Ź' => 'z', 'Ż' => 'z', 'ą' => 'a', 'ć' => 'c', 'ę' => 'e', 'ł' => 'l', 'ń' => 'n', 'ó' => 'o', 'ś' => 's', 'ź' => 'z', 'ż' => 'z']);
    return function_exists('mb_strtolower') ? mb_strtolower($s, 'UTF-8') : strtolower($s);
}

/** @return list<array{id:string,name:string,events:int,last:string}> */
function lorcana_archive_search_players($query, $limit = 30) {
    $q = trim(lorcana_archive_fold($query));
    if (strlen($q) < 2) {
        return [];
    }
    $out = [];
    foreach (lorcana_archive_read('players.json') as $id => $row) {
        $pos = strpos(lorcana_archive_fold($row[0]), $q);
        if ($pos !== false) {
            $out[] = ['id' => (string)$id, 'name' => $row[0], 'events' => count($row[1]), 'last' => $row[2], 'pos' => $pos];
        }
    }
    usort($out, static function ($a, $b) {
        return [$b['events'], $a['pos'], $a['name']] <=> [$a['events'], $b['pos'], $b['name']];
    });
    return array_map(static function ($r) {
        unset($r['pos']);
        return $r;
    }, array_slice($out, 0, $limit));
}

/**
 * Wszystkie turnieje i mecze gracza, od najnowszego.
 *
 * @return array{id:string,name:string,events:list<array>}|null
 */
function lorcana_archive_player($key) {
    $row = lorcana_archive_read('players.json')[$key] ?? null;
    if (!$row) {
        return null;
    }
    $pid = (int)ltrim($key, 'm');
    $events = [];
    foreach ($row[1] as $eventId) {
        $doc = lorcana_archive_read_event($eventId);
        if (!$doc) {
            continue;
        }
        $e = ['deck' => $doc['p'][$pid][1] ?? '', 'rank' => null, 'games' => []];
        foreach (['id', 'name', 'source', 'date', 'players', 'swiss', 'cut', 'completed'] as $k) {
            $e[$k] = $doc[$k];
        }
        $e['missing'] = count(lorcana_archive_pending($doc));
        for ($i = 0; $i + 6 <= count($doc['fin']); $i += 6) {
            if ($doc['fin'][$i] === $pid) {
                list(, $e['rank'], $e['points'], $e['omw'], $e['gw'], $e['ogw']) = array_slice($doc['fin'], $i, 6);
                break;
            }
        }
        foreach ($doc['rounds'] as $round => $packed) {
            for ($i = 0; $i + LORCANA_ARCHIVE_STRIDE <= count($packed); $i += LORCANA_ARCHIVE_STRIDE) {
                list($table, $a, $b, $code, $ga, $gb) = array_slice($packed, $i, 6);
                if ($a !== $pid && $b !== $pid) {
                    continue;
                }
                $first = $a === $pid;
                $opp = $first ? $b : $a;
                $e['games'][] = [
                    'round' => (int)$round,
                    'table' => $table,
                    'res' => $code === 0 ? '' : ($code === 3 ? 't' : (($code === 1) === $first ? 'w' : 'l')),
                    'my' => $first ? $ga : $gb,
                    'their' => $first ? $gb : $ga,
                    'opp' => $opp > 0 ? lorcana_archive_player_key($opp, $doc['source']) : null,
                    'oppName' => $opp > 0 ? ($doc['p'][$opp][0] ?? '') : '',
                    'oppDeck' => $opp > 0 ? ($doc['p'][$opp][1] ?? '') : '',
                ];
                break;
            }
        }
        $events[] = $e;
    }
    usort($events, static function ($a, $b) {
        return [$b['date'], $b['id']] <=> [$a['date'], $a['id']];
    });
    return ['id' => (string)$key, 'name' => $row[0], 'events' => $events];
}

/** Duże DLC z Play Hub, żeby w /admin nie szukać numerów ręcznie. Kolory talii Play Hub podaje od listopada 2026. */
function lorcana_archive_find_dlc($allowLocalSslFallback = false) {
    $urls = [];
    foreach (['Lorcana Challenge', 'TCG Challenge', 'DLC'] as $name) {
        foreach ([1, 2, 3, 4, 5] as $page) {
            $urls[$name . $page] = 'https://api.cloudflare.ravensburgerplay.com/hydraproxy/api/v2/events/?'
                . http_build_query(['name' => $name, 'page_size' => 100, 'page' => $page]);
        }
    }
    $found = [];
    foreach (array_chunk($urls, 5, true) as $chunk) {
        foreach (lorcana_fetch_urls_parallel($chunk, null, $allowLocalSslFallback) as $data) {
            foreach ($data['results'] ?? [] as $e) {
                $name = (string)($e['name'] ?? '');
                $players = (int)($e['starting_player_count'] ?? 0);
                $rounds = array_sum(array_map(static function ($p) {
                    return count($p['rounds'] ?? []);
                }, $e['tournament_phases'] ?? []));
                if (($e['game_type'] ?? '') === 'LORCANA' && $players >= 300 && $rounds >= 8
                    && ($e['display_status'] ?? '') === 'complete' && preg_match('/\bDLC\b|Lorcana (TCG )?Challenge/i', $name)) {
                    $found[(int)$e['id']] = ['id' => (int)$e['id'], 'name' => $name, 'date' => substr((string)($e['start_datetime'] ?? ''), 0, 10), 'players' => $players];
                }
            }
        }
    }
    usort($found, static function ($a, $b) {
        return strcmp($b['date'], $a['date']);
    });
    return $found;
}
