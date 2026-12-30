<?php
/**
 * Melee.gg public tournament ingest → same slim payload shape as PlayHub.
 *
 * Uses the same DataTables AJAX endpoints the public tournament page hits
 * (no official Melee OAuth API key required for public standings/pairings):
 *   GET  /Tournament/View/{id}
 *   GET  /Standing/GetStandingsConfig/{id}
 *   POST /Standing/GetRoundStandings/{roundId}
 *   POST /Match/GetRoundMatches/{roundId}
 *
 * Scoring assumption (Cyberpunk / Melee Swiss, documented):
 *   Win = 3 match points, Draw = 1, Loss = 0.
 *   Tiebreakers: OMW → PGW/TMW → OGW (Melee defaults).
 *   We trust Melee's Points / MatchRecord / TB percentages; we do not recompute.
 */

require_once __DIR__ . '/playhub_slim.php';

if (!defined('LORCANA_MELEE_ID_BASE')) {
    define('LORCANA_MELEE_ID_BASE', 1000000000);
}

if (!defined('MELEE_BASE_URL')) {
    define('MELEE_BASE_URL', 'https://melee.gg');
}

/**
 * Parse tournament id from a bare id or Melee URL.
 * @return int
 */
function melee_parse_tournament_id($raw) {
    if (is_int($raw)) {
        return $raw > 0 ? $raw : 0;
    }
    $s = trim((string)$raw);
    if ($s === '') {
        return 0;
    }
    if (preg_match('/Tournament\/(?:View|Control|Edit)\/(\d+)/i', $s, $m)) {
        return (int)$m[1];
    }
    if (preg_match('/[?&]id=(\d+)/i', $s, $m)) {
        return (int)$m[1];
    }
    if (preg_match('/^\d{1,9}$/', $s)) {
        return (int)$s;
    }
    return 0;
}

function melee_raise_fetch_time_limit($seconds = null) {
    if (function_exists('lorcana_raise_fetch_time_limit')) {
        lorcana_raise_fetch_time_limit($seconds);
        return;
    }
    $sec = $seconds === null ? 120 : (int)$seconds;
    if ($sec > 0) {
        @set_time_limit($sec);
    }
}

/**
 * @return array{ok:bool,code:int,body:string,error?:string}
 */
function melee_http_request($url, array $options = []) {
    $method = strtoupper((string)($options['method'] ?? 'GET'));
    $body = $options['body'] ?? null;
    $timeout = (int)($options['timeout'] ?? 45);
    $referer = (string)($options['referer'] ?? (MELEE_BASE_URL . '/'));

    $asAjax = !empty($options['ajax']);
    $headers = [
        'Accept-Language: en-US,en;q=0.9',
        'Referer: ' . $referer,
        'Origin: ' . MELEE_BASE_URL,
    ];
    if ($asAjax) {
        $headers[] = 'Accept: application/json, text/javascript, */*; q=0.01';
        $headers[] = 'X-Requested-With: XMLHttpRequest';
    } else {
        $headers[] = 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
    }
    if ($method === 'POST') {
        $headers[] = 'Content-Type: application/x-www-form-urlencoded; charset=UTF-8';
    }

    $ch = curl_init($url);
    if ($ch === false) {
        return ['ok' => false, 'code' => 0, 'body' => '', 'error' => 'curl_init failed'];
    }
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_MAXREDIRS => 3,
        CURLOPT_TIMEOUT => $timeout,
        CURLOPT_CONNECTTIMEOUT => 15,
        CURLOPT_USERAGENT => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        CURLOPT_HTTPHEADER => $headers,
        CURLOPT_ENCODING => '',
    ]);
    if ($method === 'POST') {
        curl_setopt($ch, CURLOPT_POST, true);
        curl_setopt($ch, CURLOPT_POSTFIELDS, is_string($body) ? $body : http_build_query($body ?: []));
    }
    $resp = curl_exec($ch);
    $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
    $err = curl_error($ch);
    curl_close($ch);

    if ($resp === false) {
        return ['ok' => false, 'code' => $code, 'body' => '', 'error' => $err ?: 'request failed'];
    }
    return ['ok' => $code >= 200 && $code < 300, 'code' => $code, 'body' => (string)$resp, 'error' => $err ?: null];
}

/**
 * DataTables POST body with named columns (required by GetRoundStandings).
 */
function melee_datatables_body(array $columns, $roundId = null, $start = 0, $length = 500) {
    $query = [
        'draw' => 1,
        'start' => (int)$start,
        'length' => (int)$length,
        'search' => ['value' => '', 'regex' => 'false'],
        'order' => [['column' => 0, 'dir' => 'asc']],
    ];
    if ($roundId !== null) {
        $query['roundId'] = (int)$roundId;
    }
    foreach (array_values($columns) as $i => $name) {
        $query['columns'][$i] = [
            'data' => $name,
            'name' => $name,
            'searchable' => 'true',
            'orderable' => 'true',
            'search' => ['value' => '', 'regex' => 'false'],
        ];
    }
    return http_build_query($query);
}

/**
 * Inner HTML of a Melee round-selector container (depth-aware — nested btn-group safe).
 */
function melee_extract_container_inner($html, $containerId) {
    if (!is_string($html) || $html === '' || $containerId === '') {
        return '';
    }
    $needle = 'id="' . $containerId . '"';
    $pos = stripos($html, $needle);
    if ($pos === false) {
        $needle = "id='" . $containerId . "'";
        $pos = stripos($html, $needle);
    }
    if ($pos === false) {
        return '';
    }
    // Walk back to the opening '<' of this tag so depth counting starts correctly.
    $tagStart = strrpos(substr($html, 0, $pos + 1), '<');
    if ($tagStart === false) {
        $tagStart = $pos;
    }
    $gt = strpos($html, '>', $pos);
    if ($gt === false) {
        return '';
    }
    $i = $gt + 1;
    $depth = 1;
    $len = strlen($html);
    while ($i < $len && $depth > 0) {
        $nextOpen = stripos($html, '<div', $i);
        $nextClose = stripos($html, '</div>', $i);
        if ($nextClose === false) {
            break;
        }
        if ($nextOpen !== false && $nextOpen < $nextClose) {
            $depth++;
            $i = $nextOpen + 4;
            continue;
        }
        $depth--;
        if ($depth === 0) {
            return substr($html, $gt + 1, $nextClose - ($gt + 1));
        }
        $i = $nextClose + 6;
    }
    // Fallback: bounded window (still better than empty).
    return substr($html, $gt + 1, 4000);
}

/**
 * @return list<array{id:int,number:int,name:string,started:bool,completed:bool,current:bool}>
 */
function melee_parse_round_buttons($html, $containerId) {
    $rounds = [];
    $slice = melee_extract_container_inner($html, $containerId);
    if ($slice === '') {
        return $rounds;
    }
    if (!preg_match_all(
        '/<button[^>]*class="[^"]*round-selector[^"]*"[^>]*>/i',
        $slice,
        $btns
    )) {
        return $rounds;
    }
    $byId = [];
    foreach ($btns[0] as $tag) {
        $id = 0;
        $name = '';
        $started = false;
        $completed = false;
        if (preg_match('/data-id="(\d+)"/i', $tag, $m)) {
            $id = (int)$m[1];
        }
        if (preg_match('/data-name="([^"]*)"/i', $tag, $m)) {
            $name = html_entity_decode($m[1], ENT_QUOTES | ENT_HTML5, 'UTF-8');
        }
        if (preg_match('/data-is-started="([^"]*)"/i', $tag, $m)) {
            $started = strcasecmp($m[1], 'True') === 0
                || $m[1] === '1'
                || strcasecmp($m[1], 'yes') === 0;
        }
        if (preg_match('/data-is-completed="([^"]*)"/i', $tag, $m)) {
            $completed = strcasecmp($m[1], 'True') === 0
                || $m[1] === '1'
                || strcasecmp($m[1], 'yes') === 0;
        }
        $current = (bool)preg_match('/\b(active|btn-primary|btn-success|selected)\b/i', $tag);
        if ($id <= 0) {
            continue;
        }
        $swiss = melee_round_name_is_swiss($name);
        $number = 0;
        if (preg_match('/Round\s+(\d+)/i', $name, $m)) {
            $number = (int)$m[1];
        }
        // Playoff buttons (QF/SF/F) keep number 0 here; assigned after Swiss sort.
        if (isset($byId[$id])) {
            $byId[$id]['started'] = $byId[$id]['started'] || $started || $completed || $current;
            $byId[$id]['completed'] = $byId[$id]['completed'] || $completed;
            $byId[$id]['current'] = $byId[$id]['current'] || $current;
            $byId[$id]['swiss'] = $byId[$id]['swiss'] || $swiss;
            continue;
        }
        $byId[$id] = [
            'id' => $id,
            'number' => $number,
            'name' => $name !== '' ? $name : ('Round ' . max(1, $number)),
            'started' => $started || $completed || $current,
            'completed' => $completed,
            'current' => $current,
            'swiss' => $swiss,
        ];
    }
    $rounds = array_values($byId);
    $swissRounds = [];
    $playoffRounds = [];
    foreach ($rounds as $r) {
        if (!empty($r['swiss']) && (int)$r['number'] > 0) {
            $swissRounds[] = $r;
        } else {
            $playoffRounds[] = $r;
        }
    }
    usort($swissRounds, static function ($a, $b) {
        return $a['number'] <=> $b['number'];
    });
    // Stable playoff order as on the page; numbers continue after last Swiss (display/fetch only).
    $nextPlayoffNum = 0;
    foreach ($swissRounds as $r) {
        $nextPlayoffNum = max($nextPlayoffNum, (int)$r['number']);
    }
    foreach ($playoffRounds as &$pr) {
        $nextPlayoffNum++;
        $pr['number'] = $nextPlayoffNum;
        $pr['swiss'] = false;
    }
    unset($pr);
    return array_merge($swissRounds, $playoffRounds);
}

/**
 * Swiss pairings/standings use "Round N". Top-cut brackets are Quarter/Semi/Finals etc.
 */
function melee_round_name_is_swiss($name) {
    $name = trim((string)$name);
    if ($name === '') {
        return true;
    }
    if (preg_match('/^Round\s+\d+\b/i', $name)) {
        return true;
    }
    if (preg_match('/^(Quarter|Semi|Final|Top\s*\d+|Playoff|Bracket)/i', $name)) {
        return false;
    }
    // Unknown label: treat as non-Swiss so Cap/playoffs cannot inflate Swiss length.
    return false;
}

function melee_round_row_is_swiss(array $r) {
    if (array_key_exists('swiss', $r)) {
        return !empty($r['swiss']);
    }
    return melee_round_name_is_swiss($r['name'] ?? '');
}

function melee_parse_event_name($html) {
    if (preg_match('/<meta\s+property="og:title"\s+content="([^"]+)"/i', $html, $m)) {
        $t = html_entity_decode($m[1], ENT_QUOTES | ENT_HTML5, 'UTF-8');
        $t = preg_replace('/\s*\|\s*Melee\s*$/i', '', $t);
        return trim($t);
    }
    if (preg_match('/<title>\s*([^<]+?)\s*<\/title>/i', $html, $m)) {
        $t = html_entity_decode($m[1], ENT_QUOTES | ENT_HTML5, 'UTF-8');
        $t = preg_replace('/\s*\|\s*Melee\s*$/i', '', $t);
        return trim($t);
    }
    if (preg_match('/id="tournament-headline-name"[^>]*>\s*([^<]+)/i', $html, $m)) {
        return trim(html_entity_decode($m[1], ENT_QUOTES | ENT_HTML5, 'UTF-8'));
    }
    if (preg_match('/<h[12][^>]*>\s*([^<]+?)\s*<\/h[12]>/i', $html, $m)) {
        return trim(html_entity_decode($m[1], ENT_QUOTES | ENT_HTML5, 'UTF-8'));
    }
    return 'Melee Tournament';
}

function melee_parse_display_status($html) {
    if (!is_string($html) || $html === '') {
        return 'unknown';
    }
    // Prefer the tournament status chip next to fa-info-circle ("In Progress |" / "Ended |").
    // Do NOT scan bare "ended" — prize copy often says "after the tournament has ended",
    // which previously forced isCompleted + 600s TTL and blocked live round advances.
    if (preg_match('/fa-info-circle[^>]*>(?:\s*<\/i>)?\s*([^|<]{0,40})\s*\|/i', $html, $m)) {
        $chip = strtolower(trim(html_entity_decode(strip_tags($m[1]), ENT_QUOTES | ENT_HTML5, 'UTF-8')));
        if ($chip !== '') {
            if (strpos($chip, 'progress') !== false) {
                return 'in_progress';
            }
            if (strpos($chip, 'ended') !== false || strpos($chip, 'complete') !== false || strpos($chip, 'finished') !== false) {
                return 'completed';
            }
            if (strpos($chip, 'registration') !== false || strpos($chip, 'upcoming') !== false) {
                return 'registration';
            }
        }
    }
    // Explicit chip-ish "Ended |" before prose; In Progress wins over stray "ended".
    if (preg_match('/\bIn\s*Progress\b/i', $html)) {
        return 'in_progress';
    }
    if (preg_match('/\bEnded\s*\|/i', $html) || preg_match('/fa[^>]*>\s*Ended\b/i', $html)) {
        return 'completed';
    }
    if (preg_match('/\bRegistration\b/i', $html)) {
        return 'registration';
    }
    return 'unknown';
}

function melee_parse_game_label($html) {
    if (preg_match('/Game:\s*([^<\n]+)/i', $html, $m)) {
        return trim(html_entity_decode(strip_tags($m[1]), ENT_QUOTES | ENT_HTML5, 'UTF-8'));
    }
    return null;
}

/**
 * First player on a Melee Team object.
 * @return array{id:int,name:string}|null
 */
function melee_team_primary_player($team) {
    if (!is_array($team)) {
        return null;
    }
    $players = $team['Players'] ?? $team['players'] ?? null;
    if (!is_array($players) || !$players) {
        return null;
    }
    $p = $players[0];
    if (!is_array($p)) {
        return null;
    }
    $id = $p['ID'] ?? $p['Id'] ?? $p['id'] ?? null;
    if ($id === null) {
        return null;
    }
    $name = $p['Username'] ?? $p['DisplayName'] ?? $p['ScreenName'] ?? ('Player ' . $id);
    return ['id' => (int)$id, 'name' => (string)$name];
}

/**
 * Map one Melee standings row → PlayHub-slim standing.
 */
function melee_normalize_standing_row(array $row) {
    $player = melee_team_primary_player($row['Team'] ?? null);
    $pid = $player['id'] ?? (int)($row['TeamId'] ?? 0);
    $pname = $player['name'] ?? ('Player ' . $pid);

    $wins = (int)($row['MatchWins'] ?? 0);
    $losses = (int)($row['MatchLosses'] ?? 0);
    $draws = (int)($row['MatchDraws'] ?? 0);
    $points = (int)($row['Points'] ?? (($wins * 3) + $draws));
    $record = (string)($row['MatchRecord'] ?? ($wins . '-' . $losses . '-' . $draws));

    $playerRef = [
        'id' => $pid,
        'best_identifier' => $pname,
    ];

    return [
        'id' => $row['ID'] ?? $pid,
        'rank' => isset($row['Rank']) ? (int)$row['Rank'] : null,
        'record' => $record,
        'match_record' => $record,
        'match_points' => $points,
        'opponent_match_win_percentage' => isset($row['OpponentMatchWinPercentage'])
            ? (float)$row['OpponentMatchWinPercentage'] : null,
        'game_win_percentage' => isset($row['TeamGameWinPercentage'])
            ? (float)$row['TeamGameWinPercentage'] : null,
        'opponent_game_win_percentage' => isset($row['OpponentGameWinPercentage'])
            ? (float)$row['OpponentGameWinPercentage'] : null,
        'player' => $playerRef,
        'user_event_status' => [
            'id' => $row['TeamId'] ?? $pid,
            'best_identifier' => $pname,
            'matches_won' => $wins,
            'matches_lost' => $losses,
            'matches_drawn' => $draws,
            'total_match_points' => $points,
            'user' => [
                'id' => $pid,
                'best_identifier' => $pname,
                'username' => $pname,
            ],
        ],
        'round_number' => isset($row['RoundNumber']) ? (int)$row['RoundNumber'] : null,
        // Kto zrezygnował, zostaje w tabeli, ale nie wejdzie do top cutu.
        'dropped' => stripos((string)($row['Team']['StatusDescription'] ?? ''), 'drop') === 0,
    ];
}

/**
 * Parse Melee ResultString → winner name + game scores.
 * Examples: "Zabson won 2-1-0", "0-0-3 draw", "Draw 1-1-1"
 *
 * @return array{winnerName:?string,gw: ?int,gl: ?int,gd: ?int,isDraw:bool}
 */
function melee_parse_result_string($resultString) {
    $s = trim((string)$resultString);
    $out = ['winnerName' => null, 'gw' => null, 'gl' => null, 'gd' => null, 'isDraw' => false];
    if ($s === '') {
        return $out;
    }
    if (preg_match('/^(.+?)\s+won\s+(\d+)\s*-\s*(\d+)\s*-\s*(\d+)\s*$/i', $s, $m)) {
        $out['winnerName'] = trim($m[1]);
        $out['gw'] = (int)$m[2];
        $out['gl'] = (int)$m[3];
        $out['gd'] = (int)$m[4];
        return $out;
    }
    if (preg_match('/(\d+)\s*-\s*(\d+)\s*-\s*(\d+).*draw/i', $s, $m)
        || preg_match('/draw.*?(\d+)\s*-\s*(\d+)\s*-\s*(\d+)/i', $s, $m)) {
        $out['isDraw'] = true;
        $out['gw'] = (int)$m[1];
        $out['gl'] = (int)$m[2];
        $out['gd'] = (int)$m[3];
        return $out;
    }
    if (stripos($s, 'draw') !== false) {
        $out['isDraw'] = true;
    }
    return $out;
}

/**
 * Map one Melee match row → PlayHub-slim match.
 */
function melee_normalize_match_row(array $row) {
    $competitors = is_array($row['Competitors'] ?? null) ? $row['Competitors'] : [];
    $playerIds = [];
    $rels = [];
    $nameToId = [];
    $slotGameWins = [];

    foreach ($competitors as $comp) {
        if (!is_array($comp)) {
            continue;
        }
        $p = melee_team_primary_player($comp['Team'] ?? null);
        if (!$p) {
            continue;
        }
        $ref = ['id' => $p['id'], 'best_identifier' => $p['name']];
        // PlayHub-slim shape: players[] are bare ids; names live on relationships.
        $playerIds[] = $p['id'];
        $rels[] = ['player' => $ref];
        $nameToId[strtolower($p['name'])] = $p['id'];
        $slotGameWins[] = array_key_exists('GameWins', $comp) && $comp['GameWins'] !== null
            ? (int)$comp['GameWins']
            : null;
    }

    $resultString = trim((string)($row['ResultString'] ?? ''));
    // Melee uses ByeReason=0 for assigned byes (!empty(0) is false in PHP).
    $byeReason = array_key_exists('ByeReason', $row) ? $row['ByeReason'] : null;
    // Spóźnienie albo walkower: jeden gracz przy stole i LossReason. To porażka, a nie bye.
    $lossReason = $row['LossReason'] ?? null;
    $isForfeit = ($lossReason !== null && $lossReason !== '')
        || preg_match('/\bforfeit(ed)?\b/i', $resultString) === 1;
    $isLoss = $isForfeit && count($playerIds) === 1;
    $isBye = !$isLoss && (($byeReason !== null && $byeReason !== '')
        || !empty($row['ByeReasonDescription'])
        || preg_match('/\bassigned a bye\b/i', $resultString) === 1
        || count($playerIds) < 2);
    $parsed = melee_parse_result_string($resultString);
    $hasResult = !empty($row['HasResult']) || ($parsed['winnerName'] !== null) || $parsed['isDraw'] || $isBye || $isLoss;

    $winningPlayer = null;
    // „X forfeited the match” przy dwóch graczach: wygrywa ten drugi.
    if (count($playerIds) === 2 && preg_match('/^(.+?)\s+forfeited\b/i', $resultString, $fm)) {
        $loserId = $nameToId[strtolower(trim($fm[1]))] ?? null;
        if ($loserId !== null) {
            $winningPlayer = $loserId === $playerIds[0] ? $playerIds[1] : $playerIds[0];
        }
    }
    if ($parsed['winnerName'] !== null) {
        $key = strtolower($parsed['winnerName']);
        if (isset($nameToId[$key])) {
            $winningPlayer = $nameToId[$key];
        } else {
            // Fuzzy: result may use DisplayName while we keyed Username
            foreach ($competitors as $comp) {
                $plist = $comp['Team']['Players'] ?? [];
                if (!is_array($plist) || !$plist) {
                    continue;
                }
                $pp = $plist[0];
                $candidates = [
                    $pp['Username'] ?? null,
                    $pp['DisplayName'] ?? null,
                    $pp['DisplayNameLastFirst'] ?? null,
                ];
                foreach ($candidates as $cand) {
                    if ($cand !== null && strcasecmp((string)$cand, $parsed['winnerName']) === 0) {
                        $winningPlayer = (int)($pp['ID'] ?? 0) ?: null;
                        break 2;
                    }
                }
            }
        }
    }

    // Prefer explicit IsWinner flags when ResultString name did not resolve.
    if ($winningPlayer === null && $hasResult && !$parsed['isDraw'] && !$isBye) {
        foreach ($competitors as $comp) {
            if (!empty($comp['IsWinner'])) {
                $p = melee_team_primary_player($comp['Team'] ?? null);
                if ($p) {
                    $winningPlayer = $p['id'];
                    break;
                }
            }
        }
    }

    // Infer winner from GameWins when ResultString is missing but HasResult.
    if ($winningPlayer === null && $hasResult && !$parsed['isDraw'] && !$isBye && count($competitors) >= 2) {
        $g0 = array_key_exists('GameWins', $competitors[0]) && $competitors[0]['GameWins'] !== null
            ? (int)$competitors[0]['GameWins'] : -1;
        $g1 = array_key_exists('GameWins', $competitors[1]) && $competitors[1]['GameWins'] !== null
            ? (int)$competitors[1]['GameWins'] : -1;
        if ($g0 > $g1 && $g0 >= 0) {
            $p = melee_team_primary_player($competitors[0]['Team'] ?? null);
            $winningPlayer = $p['id'] ?? null;
            if ($parsed['gw'] === null) {
                $parsed['gw'] = $g0;
                $parsed['gl'] = max(0, $g1);
            }
        } elseif ($g1 > $g0 && $g1 >= 0) {
            $p = melee_team_primary_player($competitors[1]['Team'] ?? null);
            $winningPlayer = $p['id'] ?? null;
            if ($parsed['gw'] === null) {
                $parsed['gw'] = $g1;
                $parsed['gl'] = max(0, $g0);
            }
        } elseif ($g0 === $g1 && $g0 >= 0) {
            $parsed['isDraw'] = true;
        }
    }

    // Fill missing game scores from competitor GameWins once winner is known.
    if ($parsed['gw'] === null && $winningPlayer !== null && count($slotGameWins) >= 2
        && $slotGameWins[0] !== null && $slotGameWins[1] !== null) {
        if ((int)$playerIds[0] === (int)$winningPlayer) {
            $parsed['gw'] = $slotGameWins[0];
            $parsed['gl'] = $slotGameWins[1];
        } elseif ((int)$playerIds[1] === (int)$winningPlayer) {
            $parsed['gw'] = $slotGameWins[1];
            $parsed['gl'] = $slotGameWins[0];
        }
    }

    $status = $hasResult ? 'COMPLETE' : 'IN_PROGRESS';
    if ($isBye && $hasResult && $winningPlayer === null && count($playerIds) === 1) {
        $winningPlayer = $playerIds[0];
    }
    if ($isBye && $parsed['gw'] === null) {
        $parsed['gw'] = 2;
        $parsed['gl'] = 0;
    }

    $out = [
        'id' => $row['Guid'] ?? $row['ID'] ?? null,
        'table_number' => isset($row['TableNumber']) ? (int)$row['TableNumber'] : null,
        'status' => $status,
        'match_is_intentional_draw' => $parsed['isDraw'],
        'match_is_unintentional_draw' => false,
        'match_is_bye' => $isBye,
        'games_won_by_winner' => $parsed['gw'],
        'games_won_by_loser' => $parsed['gl'],
        'games_drawn' => $parsed['gd'],
        'winning_player' => $winningPlayer,
        'players' => $playerIds,
        'player_match_relationships' => $rels,
    ];
    if (count($slotGameWins) >= 1 && $slotGameWins[0] !== null) {
        $out['team_1_game_wins'] = $slotGameWins[0];
        $out['player_1_game_wins'] = $slotGameWins[0];
    }
    if (count($slotGameWins) >= 2 && $slotGameWins[1] !== null) {
        $out['team_2_game_wins'] = $slotGameWins[1];
        $out['player_2_game_wins'] = $slotGameWins[1];
    }
    if ($isLoss) {
        $out['match_is_loss'] = true;
        $out['winning_player'] = null;
    }
    if ($isBye) {
        $out['is_bye'] = true;
        $out['round_type'] = 'BYE';
    }
    return $out;
}

/**
 * @return array{ok:bool,data?:list,error?:string,httpCode?:int}
 */
function melee_fetch_all_rows($url, array $columns, $roundId, $referer, $label) {
    $rows = [];
    for ($page = 0; $page < 12; $page++) {
        $res = melee_http_request($url, [
            'method' => 'POST',
            'body' => melee_datatables_body($columns, $roundId, count($rows)),
            'referer' => $referer,
            'ajax' => true,
        ]);
        if (!$res['ok']) {
            return ['ok' => false, 'error' => $label . ' HTTP ' . $res['code'], 'httpCode' => $res['code']];
        }
        $json = json_decode($res['body'], true);
        if (!is_array($json) || !isset($json['data']) || !is_array($json['data'])) {
            return ['ok' => false, 'error' => $label . ' JSON invalid', 'httpCode' => $res['code']];
        }
        $rows = array_merge($rows, $json['data']);
        if (!$json['data'] || count($rows) >= (int)($json['recordsFiltered'] ?? $json['recordsTotal'] ?? 0)) {
            break;
        }
    }
    return ['ok' => true, 'data' => $rows];
}

/**
 * @return array{ok:bool,data?:list,error?:string,httpCode?:int}
 */
function melee_fetch_round_standings($roundId, $referer) {
    $roundId = (int)$roundId;
    $cols = [
        'Rank', 'Player', 'Decklists', 'MatchRecord', 'GameRecord', 'Points',
        'OpponentMatchWinPercentage', 'TeamGameWinPercentage', 'OpponentGameWinPercentage', 'OpponentCount',
    ];
    return melee_fetch_all_rows(MELEE_BASE_URL . '/Standing/GetRoundStandings/' . $roundId, $cols, $roundId, $referer, 'Standings');
}

/**
 * @return array{ok:bool,data?:list,error?:string,httpCode?:int}
 */
function melee_fetch_round_matches($roundId, $referer) {
    $roundId = (int)$roundId;
    $cols = ['TableNumber', 'PodNumber', 'Teams', 'Decklists', 'ResultString'];
    return melee_fetch_all_rows(MELEE_BASE_URL . '/Match/GetRoundMatches/' . $roundId, $cols, null, $referer, 'Matches');
}

/** Mecze rundy w kształcie z Play Hub albo null, gdy Melee nie odpowiedziało. */
function melee_fetch_slim_matches($roundId, $referer) {
    $res = melee_fetch_round_matches($roundId, $referer);
    return empty($res['ok']) ? null : array_map('melee_normalize_match_row', array_values(array_filter($res['data'], 'is_array')));
}

/** Wielkość top cutu z nazw rund pucharowych: „Quarterfinals” to 8, „Top 16” i „Round of 16” to 16. */
function melee_top_cut_size(array $rounds) {
    $size = 0;
    foreach ($rounds as $r) {
        $name = (string)($r['name'] ?? '');
        if (melee_round_row_is_swiss($r)) {
            continue;
        }
        if (preg_match('/^(?:Top|Round\s+of)\s*(\d+)/i', $name, $m)) {
            $size = max($size, (int)$m[1]);
        } elseif (preg_match('/^Quarter/i', $name)) {
            $size = max($size, 8);
        } elseif (preg_match('/^Semi/i', $name)) {
            $size = max($size, 4);
        } elseif (preg_match('/^Final/i', $name)) {
            $size = max($size, 2);
        }
    }
    return $size >= 2 && $size <= 256 ? $size : null;
}

/** Przed pierwszą tabelą: wszyscy z par rundy 1 z zerem punktów. */
function melee_zero_standings(array $matches) {
    $rows = [];
    foreach ($matches as $m) {
        foreach ($m['player_match_relationships'] ?? [] as $rel) {
            $p = $rel['player'];
            $rows[$p['id']] = melee_normalize_standing_row([
                'Team' => ['Players' => [['ID' => $p['id'], 'Username' => $p['best_identifier']]]],
                'TeamId' => $p['id'], 'Rank' => count($rows) + 1, 'Points' => 0, 'MatchRecord' => '0-0-0',
                'OpponentMatchWinPercentage' => 0, 'TeamGameWinPercentage' => 0, 'OpponentGameWinPercentage' => 0,
            ]);
        }
    }
    return array_values($rows);
}

/**
 * Pick standingsRound / activeRound from Melee round-selector buttons.
 * Melee pre-creates Round 1..Cap and often appends Quarter/Semi/Finals under the same Cap.
 * Can I Tie / bubble math must use Swiss-only length — never playoff buttons.
 *
 * @param list<array{id:int,number:int,started:bool,completed:bool,current?:bool,swiss?:bool,name?:string}> $pairRounds
 * @param list<array{id:int,number:int,started:bool,completed:bool,current?:bool,swiss?:bool,name?:string}> $standRounds
 * @return array{standingsRound:int,standingsRoundId:?int,activeRound:int,pairingsRoundId:?int,totalRounds:int,phase:string,swissRounds:int}
 */
function melee_resolve_round_pointers(array $pairRounds, array $standRounds, $roundsCap = 0) {
    $swissPair = [];
    $swissStand = [];
    $playoffStarted = false;
    foreach ($pairRounds as $r) {
        if (melee_round_row_is_swiss($r)) {
            $swissPair[] = $r;
        } elseif (!empty($r['started']) || !empty($r['completed']) || !empty($r['current'])) {
            $playoffStarted = true;
        }
    }
    foreach ($standRounds as $r) {
        if (melee_round_row_is_swiss($r)) {
            $swissStand[] = $r;
        } elseif (!empty($r['completed']) || !empty($r['started']) || !empty($r['current'])) {
            $playoffStarted = true;
        }
    }
    // Fallback: legacy callers without swiss flags → treat all as Swiss.
    if (!$swissPair && $pairRounds) {
        $swissPair = $pairRounds;
    }
    if (!$swissStand && $standRounds) {
        $swissStand = $standRounds;
    }

    $standingsRoundNumber = 0;
    $standingsRoundId = null;
    foreach ($swissStand as $r) {
        if (!empty($r['completed']) && (int)$r['number'] >= $standingsRoundNumber) {
            $standingsRoundNumber = (int)$r['number'];
            $standingsRoundId = (int)$r['id'];
        }
    }

    $activeRoundNumber = 0;
    $swissPairingsRoundId = null;
    foreach ($swissPair as $r) {
        if (!empty($r['current'])) {
            $activeRoundNumber = (int)$r['number'];
            $swissPairingsRoundId = (int)$r['id'];
        }
    }
    if ($swissPairingsRoundId === null) {
        foreach ($swissPair as $r) {
            if (!empty($r['started']) && (int)$r['number'] >= $activeRoundNumber) {
                $activeRoundNumber = (int)$r['number'];
                $swissPairingsRoundId = (int)$r['id'];
            }
        }
    }
    // Lag: standings completed N, next Swiss pairings button exists but started flag lags —
    // advance at most one past last completed standings (never to Cap / playoffs).
    if ($standingsRoundNumber > 0) {
        $nextNum = $standingsRoundNumber + 1;
        $next = null;
        foreach ($swissPair as $r) {
            if ((int)$r['number'] === $nextNum) {
                $next = $r;
                break;
            }
        }
        if ($next && $activeRoundNumber < $nextNum) {
            $activeRoundNumber = $nextNum;
            $swissPairingsRoundId = (int)$next['id'];
        }
    }
    if ($swissPairingsRoundId === null && $swissPair) {
        $first = $swissPair[0];
        $swissPairingsRoundId = (int)$first['id'];
        $activeRoundNumber = (int)$first['number'];
    }
    if ($standingsRoundId === null && $standingsRoundNumber <= 0 && $swissPairingsRoundId) {
        $standingsRoundNumber = max(0, $activeRoundNumber - 1);
        if ($standingsRoundNumber <= 0) {
            $standingsRoundNumber = $activeRoundNumber;
            $standingsRoundId = (int)$swissPairingsRoundId;
        } else {
            foreach ($swissStand as $r) {
                if ((int)$r['number'] === $standingsRoundNumber) {
                    $standingsRoundId = (int)$r['id'];
                    break;
                }
            }
            if ($standingsRoundId === null) {
                $standingsRoundId = (int)$swissPairingsRoundId;
            }
        }
    }

    $swissCount = max(count($swissPair), count($swissStand));
    $maxSwissNum = 0;
    foreach (array_merge($swissPair, $swissStand) as $r) {
        $maxSwissNum = max($maxSwissNum, (int)$r['number']);
    }
    $swissCount = max($swissCount, $maxSwissNum);
    // Cap is Swiss-only when there are no playoff buttons; with QF/SF/F Cap often includes them.
    $hasPlayoffButtons = false;
    foreach (array_merge($pairRounds, $standRounds) as $r) {
        if (!melee_round_row_is_swiss($r)) {
            $hasPlayoffButtons = true;
            break;
        }
    }
    if ((int)$roundsCap > 0 && !$hasPlayoffButtons) {
        $swissCount = max($swissCount, (int)$roundsCap);
    }
    $totalRounds = max(1, $swissCount);

    // Live pairings may be a playoff round; Swiss activeRound stays clamped for Can I Tie.
    $pairingsRoundId = $swissPairingsRoundId;
    $playoffPairingsId = null;
    $playoffPairingsNum = 0;
    foreach ($pairRounds as $r) {
        if (melee_round_row_is_swiss($r)) {
            continue;
        }
        if (!empty($r['current']) || !empty($r['started'])) {
            if ((int)$r['number'] >= $playoffPairingsNum) {
                $playoffPairingsNum = (int)$r['number'];
                $playoffPairingsId = (int)$r['id'];
            }
        }
    }
    if ($playoffPairingsId) {
        $pairingsRoundId = $playoffPairingsId;
        $playoffStarted = true;
    }

    $phase = $playoffStarted ? 'topcut' : 'swiss';
    if ($phase === 'topcut') {
        // Swiss complete for cut math — do not report QF as activeRound 7/9.
        $activeRoundNumber = $totalRounds;
        if ($standingsRoundNumber < $totalRounds) {
            // Keep last completed Swiss standings for Top Cut line when Melee still exposes them.
            foreach ($swissStand as $r) {
                if (!empty($r['completed']) && (int)$r['number'] >= $standingsRoundNumber) {
                    $standingsRoundNumber = (int)$r['number'];
                    $standingsRoundId = (int)$r['id'];
                }
            }
            if ($standingsRoundNumber < $totalRounds) {
                $standingsRoundNumber = $totalRounds;
                // Prefer last Swiss standings id if present.
                foreach ($swissStand as $r) {
                    if ((int)$r['number'] === $totalRounds) {
                        $standingsRoundId = (int)$r['id'];
                    }
                }
            }
        }
    }

    return [
        'standingsRound' => $standingsRoundNumber,
        'standingsRoundId' => $standingsRoundId,
        'activeRound' => $activeRoundNumber,
        'pairingsRoundId' => $pairingsRoundId,
        'totalRounds' => $totalRounds,
        'phase' => $phase,
        'swissRounds' => $totalRounds,
        'playoffRound' => $playoffPairingsNum,
    ];
}

/**
 * Build aggregated event payload from Melee public endpoints.
 *
 * @return array{ok:bool,payload?:array,error?:string,httpCode?:int}
 */
function melee_build_event_payload($tournamentId, $options = []) {
    // Turniej otwarty z linku ma u nas id przesunięte o LORCANA_MELEE_ID_BASE, żeby nie trafić na turniej z Play Hub.
    $eventKey = melee_parse_tournament_id($tournamentId);
    $tournamentId = $eventKey >= LORCANA_MELEE_ID_BASE ? $eventKey - LORCANA_MELEE_ID_BASE : $eventKey;
    if ($tournamentId <= 0) {
        return ['ok' => false, 'error' => 'Nieprawidłowy Melee tournament id.', 'httpCode' => 400];
    }

    melee_raise_fetch_time_limit();
    $referer = MELEE_BASE_URL . '/Tournament/View/' . $tournamentId;
    $page = melee_http_request($referer, ['referer' => MELEE_BASE_URL . '/', 'timeout' => 60]);
    if (!$page['ok'] || $page['body'] === '') {
        return [
            'ok' => false,
            'error' => 'Nie udało się pobrać strony Melee (HTTP ' . $page['code'] . ').',
            'httpCode' => (int)$page['code'],
        ];
    }
    $html = $page['body'];

    $pairRounds = melee_parse_round_buttons($html, 'pairings-round-selector-container');
    $standRounds = melee_parse_round_buttons($html, 'standings-round-selector-container');
    if (!$pairRounds && $standRounds) {
        $pairRounds = $standRounds;
    }
    if (!$standRounds && $pairRounds) {
        $standRounds = $pairRounds;
    }

    $eventName = melee_parse_event_name($html);
    $displayStatus = melee_parse_display_status($html);
    $gameLabel = melee_parse_game_label($html);
    $isCompleted = in_array($displayStatus, ['complete', 'completed', 'finished'], true);

    $roundsCap = 0;
    if (preg_match('/Rounds?\s+Cap:\s*(\d+)/i', $html, $m)) {
        $roundsCap = (int)$m[1];
    }
    $pointers = melee_resolve_round_pointers($pairRounds, $standRounds, $roundsCap);
    $standingsRoundNumber = (int)$pointers['standingsRound'];
    $standingsRoundId = $pointers['standingsRoundId'];
    $activeRoundNumber = (int)$pointers['activeRound'];
    $pairingsRoundId = $pointers['pairingsRoundId'];
    $totalRounds = (int)$pointers['totalRounds'];
    $phase = (string)($pointers['phase'] ?? 'swiss');
    if ($phase === 'topcut' && (int)$pointers['playoffRound'] > $totalRounds) {
        // Jak w Play Hub: runda pucharowa ma numer po swissie, więc jej wyniki nie mieszają się z ostatnią rundą swissa.
        $activeRoundNumber = (int)$pointers['playoffRound'];
    }
    $hasTable = (bool)array_filter($standRounds, static function ($r) {
        return melee_round_row_is_swiss($r) && !empty($r['completed']);
    });
    if (!$hasTable) {
        $standingsRoundNumber = 0; // trwa pierwsza runda
    }

    $roundsModeOpt = $options['roundsMode'] ?? null;
    if ($roundsModeOpt !== 'critical' && $roundsModeOpt !== 'all') {
        $roundsModeOpt = null;
    }
    $roundsMode = $roundsModeOpt ?? (count($pairRounds) > 3 ? 'critical' : 'all');

    $toFetch = [];
    foreach ($pairRounds as $r) {
        $rNum = (int)$r['number'];
        // Include activeRound even when Melee has not flipped data-is-started yet.
        if (!empty($r['started']) || !empty($r['completed']) || !empty($r['current'])
            || ($activeRoundNumber > 0 && $rNum === $activeRoundNumber)
            || ($pairingsRoundId && (int)$r['id'] === (int)$pairingsRoundId)) {
            $toFetch[$rNum] = $r['id'];
        }
    }
    if ($pairingsRoundId && $activeRoundNumber > 0 && !isset($toFetch[$activeRoundNumber])) {
        // Map live pairings id under its own round number (may be playoff > swiss total).
        $pairNum = $activeRoundNumber;
        foreach ($pairRounds as $r) {
            if ((int)$r['id'] === (int)$pairingsRoundId) {
                $pairNum = (int)$r['number'];
                break;
            }
        }
        $toFetch[$pairNum] = $pairingsRoundId;
    }
    if ($roundsMode === 'critical' && $toFetch) {
        $crit = [];
        // Always keep the live pairings round (Swiss or bracket).
        if ($pairingsRoundId) {
            foreach ($toFetch as $rNum => $rId) {
                if ((int)$rId === (int)$pairingsRoundId) {
                    $crit[(int)$rNum] = $rId;
                    break;
                }
            }
        }
        if (!$crit && $activeRoundNumber > 0 && isset($toFetch[$activeRoundNumber])) {
            $crit[$activeRoundNumber] = $toFetch[$activeRoundNumber];
        }
        if ($standingsRoundNumber > 0 && isset($toFetch[$standingsRoundNumber])) {
            $crit[$standingsRoundNumber] = $toFetch[$standingsRoundNumber];
        }
        foreach ($toFetch as $rNum => $rId) {
            if ($rNum > $totalRounds) {
                $crit[$rNum] = $rId; // cała drabinka
            }
        }
        if ($crit) {
            $toFetch = $crit;
        }
    }

    $roundsMatches = [];
    $pairingsData = null;
    foreach ($toFetch as $rNum => $rId) {
        $slim = melee_fetch_slim_matches($rId, $referer);
        if ($slim === null && (int)$rId === (int)$pairingsRoundId) {
            return ['ok' => false, 'error' => 'Melee nie oddało par bieżącej rundy.', 'httpCode' => 0];
        }
        if (!$slim) {
            continue;
        }
        $matchesList = ['results' => $slim, 'count' => count($slim)];
        $status = 'COMPLETE';
        foreach ($pairRounds as $pr) {
            if ((int)$pr['id'] === (int)$rId) {
                $status = !empty($pr['completed']) ? 'COMPLETE' : (!empty($pr['started']) ? 'IN_PROGRESS' : 'UNKNOWN');
                break;
            }
        }
        $roundsMatches[$rNum] = [
            'round_number' => (int)$rNum,
            'round_id' => (int)$rId,
            'status' => $status,
            'matches' => $matchesList,
        ];
        if ($pairingsRoundId && (int)$rId === (int)$pairingsRoundId) {
            $pairingsData = [
                'sourceRound' => (int)$rNum,
                'count' => count($slim),
                'results' => [],
            ];
        }
    }

    // Tabela rundy N jest, a par N+1 jeszcze nie ma: zostajemy na skończonej rundzie.
    if (!$pairingsData && isset($roundsMatches[$standingsRoundNumber]) && $activeRoundNumber === $standingsRoundNumber + 1) {
        $activeRoundNumber = $standingsRoundNumber;
        $pairingsData = [
            'sourceRound' => $standingsRoundNumber,
            'count' => $roundsMatches[$standingsRoundNumber]['matches']['count'],
            'results' => [],
        ];
    }

    $standingsRows = [];
    if (!$hasTable) {
        $standingsRows = melee_zero_standings($roundsMatches[$activeRoundNumber]['matches']['results'] ?? []);
    } elseif ($standingsRoundId) {
        $sRes = melee_fetch_round_standings($standingsRoundId, $referer);
        if (!empty($sRes['ok'])) {
            foreach ($sRes['data'] as $row) {
                if (is_array($row)) {
                    $standingsRows[] = melee_normalize_standing_row($row);
                }
            }
        } elseif (!$roundsMatches) {
            return [
                'ok' => false,
                'error' => $sRes['error'] ?? 'Brak standings z Melee.',
                'httpCode' => $sRes['httpCode'] ?? 0,
            ];
        }
    }

    usort($standingsRows, static function ($a, $b) {
        $ra = (int)($a['rank'] ?? 0);
        $rb = (int)($b['rank'] ?? 0);
        if ($ra && $rb && $ra !== $rb) {
            return $ra <=> $rb;
        }
        return ((int)($b['match_points'] ?? 0)) <=> ((int)($a['match_points'] ?? 0));
    });

    $playerCount = count($standingsRows);
    if ($playerCount === 0 && preg_match('/(\d+)\s+of\s+\d+\s+Enrolled/i', $html, $m)) {
        $playerCount = (int)$m[1];
    }

    $standingsData = ['standings' => $standingsRows];

    $payload = [
        'eventId' => $eventKey,
        'lastEventId' => $eventKey,
        'meleeUrl' => $referer,
        'eventName' => $eventName,
        'playerCount' => $playerCount,
        'displayStatus' => $displayStatus,
        'isCompleted' => $isCompleted,
        'standingsRound' => $standingsRoundNumber,
        'activeRound' => $activeRoundNumber,
        'totalRounds' => $totalRounds,
        'swissRounds' => (int)($pointers['swissRounds'] ?? $totalRounds),
        'phase' => $phase,
        'topCutSize' => melee_top_cut_size(array_merge($pairRounds, $standRounds)),
        'roundsFetchMode' => $roundsMode,
        'roundsFetched' => array_map('intval', array_keys($roundsMatches)),
        'hasTokenConfigured' => false,
        'dataSource' => 'melee',
        'gameLabel' => $gameLabel,
        'scoringAssumptions' => [
            'winPoints' => 3,
            'drawPoints' => 1,
            'lossPoints' => 0,
            'tiebreakers' => ['OMW', 'PGW', 'OGW'],
            'notes' => 'Melee Swiss defaults; Points taken from Melee standings (not recomputed).',
        ],
        'standings' => $standingsData,
        'pairings' => $pairingsData,
        'roundsMatches' => $roundsMatches,
    ];

    // Rywale ze wszystkich rund do dokładnego OMW%. To dodatek: błąd tutaj nie może zatrzymać odświeżania.
    if ($standingsRoundNumber > 0) {
        try {
            require_once __DIR__ . '/opponent_history.php';
            $eligible = [];
            foreach ($pairRounds as $r) {
                if (melee_round_row_is_swiss($r)) {
                    $eligible[(int)$r['number']] = ['id' => $r['id']];
                }
            }
            // Jedno wywołanie dociąga najwyżej 3 rundy, a turniej otwarty w połowie ma mieć od razu wszystkie.
            for ($try = 0, $history = []; $try < 3 && count($history) < $standingsRoundNumber; $try++) {
                $history = lorcana_update_opponent_history($eventKey, $eligible, $standingsRoundNumber, $roundsMatches, static function ($roundId) use ($referer) {
                    return melee_fetch_slim_matches($roundId, $referer);
                });
            }
            if ($history) {
                $payload['opponentHistory'] = ['rounds' => $history];
            }
        } catch (\Throwable $e) {
            error_log('lorcana opponent history: ' . $e->getMessage());
        }
    }

    $payload = lorcana_slim_event_payload($payload);
    $finishedRounds = [];
    foreach ($pairRounds as $r) {
        if (!empty($r['completed'])) {
            $finishedRounds[(int)$r['number']] = (int)$r['id'];
        }
    }
    return ['ok' => true, 'payload' => $payload, 'finishedRounds' => $finishedRounds];
}
