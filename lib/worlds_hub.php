<?php
/**
 * Worlds 2026 hub: three RPH events (Core live + Infinity/Sealed deck submissions).
 * Full card decklists are often auth/visibility gated on PlayHub — we surface roster,
 * deck_id presence, and ink meta when descriptors become public.
 */

if (!defined('LORCANA_WORLDS_DEFAULT_CORE')) {
    define('LORCANA_WORLDS_DEFAULT_CORE', 1294131);
    define('LORCANA_WORLDS_DEFAULT_INFINITY', 1294133); // NOT 1298633 (unrelated event)
    define('LORCANA_WORLDS_DEFAULT_SEALED', 1298647);
}

function lorcana_worlds_structure_copy() {
    return [
        'title' => 'Worlds 2026 — Aulani (4–6 XII)',
        'days' => [
            [
                'day' => 'Piątek (Day 1)',
                'items' => [
                    '3× Swiss Bo3 Super Sealed (18 boosterów: 6× Wilds Unknown / Attack of the Vine! / Hyperia City; talia 50, ≤3 atramenty)',
                    '4× Swiss Bo3 Core Constructed (sety 9–14 / Fabled–Hyperia City, ≤2 atramenty)',
                ],
            ],
            [
                'day' => 'Sobota (Day 2)',
                'items' => [
                    '4× Swiss Bo3 Infinity Constructed (First Chapter–Hyperia City, ≤2 atramenty)',
                    'Top 8 single-elim Core (Bo5)',
                ],
            ],
            [
                'day' => 'Niedziela (finał)',
                'items' => [
                    'Bo3 meczów: Super Sealed → Core → (ew.) Infinity; każdy mecz Bo3 gier',
                ],
            ],
        ],
        'cutNote' => 'Po 11 Swiss (3 Sealed + 4 Core + 4 Infinity) hard Top 8 → drabinka Core.',
    ];
}

function lorcana_normalize_worlds_role($value) {
    $r = strtolower(trim((string)$value));
    if (in_array($r, ['core', 'infinity', 'sealed'], true)) {
        return $r;
    }
    return null;
}

function lorcana_worlds_hub_defaults() {
    return [
        'enabled' => false,
        'coreEventId' => LORCANA_WORLDS_DEFAULT_CORE,
        'infinityEventId' => LORCANA_WORLDS_DEFAULT_INFINITY,
        'sealedEventId' => LORCANA_WORLDS_DEFAULT_SEALED,
    ];
}

function lorcana_normalize_worlds_hub($raw) {
    $d = lorcana_worlds_hub_defaults();
    if (!is_array($raw)) {
        return $d;
    }
    $core = (int)preg_replace('/\D+/', '', (string)($raw['coreEventId'] ?? $d['coreEventId']));
    $inf = (int)preg_replace('/\D+/', '', (string)($raw['infinityEventId'] ?? $d['infinityEventId']));
    $sealed = (int)preg_replace('/\D+/', '', (string)($raw['sealedEventId'] ?? $d['sealedEventId']));
    return [
        'enabled' => !empty($raw['enabled']),
        'coreEventId' => $core > 0 ? $core : $d['coreEventId'],
        'infinityEventId' => $inf > 0 ? $inf : $d['infinityEventId'],
        'sealedEventId' => $sealed > 0 ? $sealed : $d['sealedEventId'],
    ];
}

/**
 * Resolve Worlds hub config from site_config (explicit hub block or WORLDS-role slots).
 */
function lorcana_resolve_worlds_hub_config(array $cfg = null) {
    if ($cfg === null && function_exists('lorcana_load_site_config')) {
        $cfg = lorcana_load_site_config();
    }
    if (!is_array($cfg)) {
        $cfg = [];
    }
    $hub = lorcana_normalize_worlds_hub($cfg['worldsHub'] ?? null);
    $fromSlots = ['core' => 0, 'infinity' => 0, 'sealed' => 0];
    foreach ($cfg['tournaments'] ?? [] as $t) {
        $role = lorcana_normalize_worlds_role($t['worldsRole'] ?? null);
        if ($role && (int)($t['eventId'] ?? 0) > 0) {
            $fromSlots[$role] = (int)$t['eventId'];
        }
    }
    if ($fromSlots['core'] > 0) {
        $hub['coreEventId'] = $fromSlots['core'];
    }
    if ($fromSlots['infinity'] > 0) {
        $hub['infinityEventId'] = $fromSlots['infinity'];
    }
    if ($fromSlots['sealed'] > 0) {
        $hub['sealedEventId'] = $fromSlots['sealed'];
    }
    // Auto-enable when any WORLDS-mode slot exists or hub flagged.
    if (!$hub['enabled']) {
        foreach ($cfg['tournaments'] ?? [] as $t) {
            $mode = function_exists('lorcana_normalize_prize_mode')
                ? lorcana_normalize_prize_mode($t['mode'] ?? '')
                : strtoupper((string)($t['mode'] ?? ''));
            if ($mode === 'WORLDS' || lorcana_normalize_worlds_role($t['worldsRole'] ?? null)) {
                $hub['enabled'] = true;
                break;
            }
        }
    }
    return $hub;
}

function lorcana_worlds_registrations_cache_file($eventId) {
    return LORCANA_CACHE_ROOT . '/cache_' . (int)$eventId . '.worlds_regs.json';
}

/**
 * @return array{ok:bool,players:list,decksKnown:int,error?:string,fetchedAt?:int}
 */
function lorcana_worlds_fetch_registrations($eventId, $token = null, $force = false) {
    $eventId = (int)$eventId;
    $file = lorcana_worlds_registrations_cache_file($eventId);
    if (!$force && is_file($file)) {
        $age = time() - (int)@filemtime($file);
        if ($age >= 0 && $age < 120) {
            $cached = json_decode((string)@file_get_contents($file), true);
            if (is_array($cached) && !empty($cached['players'])) {
                return $cached;
            }
        }
    }
    if (!function_exists('lorcana_fetch_url_with_status')) {
        return ['ok' => false, 'players' => [], 'decksKnown' => 0, 'error' => 'brak playhub_fetch'];
    }
    if ($token === null && function_exists('lorcana_load_auth_token')) {
        $token = lorcana_load_auth_token();
    }
    $players = [];
    $page = 1;
    $decksKnown = 0;
    while ($page <= 30) {
        $url = "https://api.cloudflare.ravensburgerplay.com/hydraproxy/api/v2/events/{$eventId}/registrations/?page={$page}&page_size=50";
        $res = lorcana_fetch_url_with_status($url, $token, true);
        $j = json_decode($res['body'] ?? '', true);
        if (!is_array($j) || empty($j['results']) || !is_array($j['results'])) {
            break;
        }
        foreach ($j['results'] as $row) {
            if (!is_array($row)) {
                continue;
            }
            $deckId = isset($row['deck_id']) && $row['deck_id'] !== null && $row['deck_id'] !== ''
                ? (string)$row['deck_id']
                : null;
            if ($deckId) {
                $decksKnown++;
            }
            $user = is_array($row['user'] ?? null) ? $row['user'] : [];
            $players[] = [
                'id' => (int)($user['id'] ?? $row['id'] ?? 0),
                'uesId' => (int)($row['id'] ?? 0),
                'name' => (string)($row['best_identifier'] ?? $user['best_identifier'] ?? 'Gracz'),
                'deckId' => $deckId,
                'points' => (int)($row['total_match_points'] ?? 0),
                'record' => [
                    'w' => (int)($row['matches_won'] ?? 0),
                    'l' => (int)($row['matches_lost'] ?? 0),
                    'd' => (int)($row['matches_drawn'] ?? 0),
                ],
                'place' => $row['final_place_in_standings'] ?? null,
            ];
        }
        if (empty($j['next']) && empty($j['next_page_number'])) {
            break;
        }
        $page++;
    }
    usort($players, static function ($a, $b) {
        return strcasecmp($a['name'], $b['name']);
    });
    $out = [
        'ok' => true,
        'players' => $players,
        'decksKnown' => $decksKnown,
        'fetchedAt' => time(),
    ];
    @file_put_contents($file, json_encode($out, JSON_UNESCAPED_UNICODE), LOCK_EX);
    return $out;
}

/**
 * Attempt to load a public deck payload. Returns null + reason when RPH blocks.
 *
 * @return array{ok:bool,deck?:array,error?:string,blocked?:bool}
 */
function lorcana_worlds_fetch_deck($deckId, $token = null) {
    $deckId = trim((string)$deckId);
    if ($deckId === '' || !function_exists('lorcana_fetch_url_with_status')) {
        return ['ok' => false, 'error' => 'brak deck id', 'blocked' => false];
    }
    if ($token === null && function_exists('lorcana_load_auth_token')) {
        $token = lorcana_load_auth_token();
    }
    $urls = [
        "https://api.cloudflare.ravensburgerplay.com/hydraproxy/api/v2/decks/{$deckId}/",
        "https://api.cloudflare.ravensburgerplay.com/hydraproxy/api/v2/user-decks/{$deckId}/",
    ];
    foreach ($urls as $url) {
        $res = lorcana_fetch_url_with_status($url, $token, true);
        $j = json_decode($res['body'] ?? '', true);
        if (!is_array($j)) {
            continue;
        }
        if (isset($j['error']) || isset($j['detail']) || (isset($j['status']) && !isset($j['cards']) && !isset($j['name']))) {
            continue;
        }
        // Slim card list if present
        $cards = [];
        $rawCards = $j['cards'] ?? $j['deck_cards'] ?? $j['sections'] ?? null;
        if (is_array($rawCards)) {
            foreach ($rawCards as $c) {
                if (!is_array($c)) {
                    continue;
                }
                $cards[] = [
                    'name' => (string)($c['name'] ?? $c['card_name'] ?? $c['title'] ?? '?'),
                    'qty' => (int)($c['quantity'] ?? $c['count'] ?? $c['qty'] ?? 1),
                    'set' => $c['set'] ?? $c['set_code'] ?? null,
                ];
            }
        }
        return [
            'ok' => true,
            'deck' => [
                'id' => $deckId,
                'name' => (string)($j['name'] ?? $j['title'] ?? 'Talia'),
                'format' => $j['format'] ?? $j['gameplay_format']['name'] ?? null,
                'cards' => $cards,
                'cardCount' => count($cards),
                'inks' => function_exists('lorcana_slim_deck_descriptor')
                    ? lorcana_slim_deck_descriptor($j['deck_descriptor_label'] ?? $j['descriptor'] ?? null)
                    : null,
            ],
        ];
    }
    return [
        'ok' => false,
        'blocked' => true,
        'error' => 'RPH nie udostępnia publicznych decklist (effective_show_decklists_to_opponents=false / endpoint decków zwraca błąd).',
    ];
}

function lorcana_worlds_meta_from_payload(array $payload) {
    $pairs = [];
    $singles = [];
    $known = 0;
    $stand = $payload['standings']['standings'] ?? [];
    if (!is_array($stand)) {
        $stand = [];
    }
    foreach ($stand as $row) {
        if (!is_array($row)) {
            continue;
        }
        $inks = $row['inks'] ?? null;
        if (!is_array($inks) || !$inks) {
            continue;
        }
        $known++;
        $keys = [];
        foreach ($inks as $ink) {
            if (!is_array($ink)) {
                continue;
            }
            $k = strtolower((string)($ink['key'] ?? $ink['name'] ?? ''));
            if ($k === '') {
                continue;
            }
            $keys[] = $k;
            $singles[$k] = ($singles[$k] ?? 0) + 1;
        }
        sort($keys);
        if ($keys) {
            $label = implode('/', $keys);
            $pairs[$label] = ($pairs[$label] ?? 0) + 1;
        }
    }
    $pairRows = [];
    foreach ($pairs as $label => $count) {
        $pairRows[] = [
            'label' => $label,
            'count' => $count,
            'pct' => $known ? round(100 * $count / $known, 1) : 0,
        ];
    }
    usort($pairRows, static function ($a, $b) {
        return $b['count'] <=> $a['count'];
    });
    $singleRows = [];
    foreach ($singles as $k => $count) {
        $singleRows[] = [
            'key' => $k,
            'name' => ucfirst($k),
            'count' => $count,
            'pct' => $known ? round(100 * $count / $known, 1) : 0,
        ];
    }
    usort($singleRows, static function ($a, $b) {
        return $b['count'] <=> $a['count'];
    });
    return [
        'known' => $known,
        'totalPlayers' => count($stand) ?: (int)($payload['playerCount'] ?? 0),
        'pairs' => $pairRows,
        'singles' => $singleRows,
    ];
}

function lorcana_worlds_format_summary($role, $eventId, $token = null, $forceRegs = false) {
    $eventId = (int)$eventId;
    $labels = [
        'core' => 'Core Constructed',
        'infinity' => 'Infinity Constructed',
        'sealed' => 'Super Sealed',
    ];
    $summary = [
        'role' => $role,
        'label' => $labels[$role] ?? $role,
        'eventId' => $eventId,
        'rphUrl' => 'https://tcg.ravensburgerplay.com/events/' . $eventId,
        'eventName' => null,
        'displayStatus' => null,
        'playerCount' => 0,
        'activeRound' => null,
        'totalRounds' => null,
        'standingsRound' => null,
        'hasLive' => $role === 'core',
        'registrations' => [],
        'decksKnown' => 0,
        'decklistsPublic' => false,
        'decklistsNote' => null,
        'meta' => ['known' => 0, 'totalPlayers' => 0, 'pairs' => [], 'singles' => []],
        'cacheAge' => null,
    ];
    if ($eventId <= 0) {
        $summary['decklistsNote'] = 'Brak event ID.';
        return $summary;
    }

    $cached = function_exists('lorcana_read_cache') ? lorcana_read_cache($eventId) : ['exists' => false, 'data' => null, 'age' => null];
    $payload = is_array($cached['data'] ?? null) ? $cached['data'] : null;
    if ($payload) {
        $summary['eventName'] = $payload['eventName'] ?? null;
        $summary['displayStatus'] = $payload['displayStatus'] ?? null;
        $summary['playerCount'] = (int)($payload['playerCount'] ?? 0);
        $summary['activeRound'] = $payload['activeRound'] ?? null;
        $summary['totalRounds'] = $payload['totalRounds'] ?? null;
        $summary['standingsRound'] = $payload['standingsRound'] ?? null;
        $summary['cacheAge'] = $cached['age'] ?? null;
        $summary['meta'] = lorcana_worlds_meta_from_payload($payload);
    }

    $regs = lorcana_worlds_fetch_registrations($eventId, $token, $forceRegs);
    if (!empty($regs['ok'])) {
        $summary['registrations'] = $regs['players'];
        $summary['decksKnown'] = (int)($regs['decksKnown'] ?? 0);
        if (!$summary['playerCount']) {
            $summary['playerCount'] = count($regs['players']);
        }
    }

    // Probe one deck to learn public visibility (cached lightly via note).
    $probeId = null;
    foreach ($summary['registrations'] as $p) {
        if (!empty($p['deckId'])) {
            $probeId = $p['deckId'];
            break;
        }
    }
    if ($probeId) {
        $deck = lorcana_worlds_fetch_deck($probeId, $token);
        if (!empty($deck['ok'])) {
            $summary['decklistsPublic'] = true;
            $summary['decklistsNote'] = 'Listy kart dostępne publicznie z RPH.';
        } else {
            $summary['decklistsPublic'] = false;
            $summary['decklistsNote'] = $deck['error']
                ?? 'Pełne listy kart są na razie niedostępne publicznie w API RPH (deck_id jest, treść zablokowana).';
        }
    } else {
        $summary['decklistsNote'] = 'Brak deck_id w rejestracjach — listy jeszcze nie złożone albo niedostępne.';
    }

    return $summary;
}

/**
 * Full public hub payload.
 */
function lorcana_worlds_hub_payload(array $cfg = null, $token = null, $force = false) {
    if (!function_exists('lorcana_fetch_url_with_status') && is_file(__DIR__ . '/playhub_fetch.php')) {
        require_once __DIR__ . '/playhub_fetch.php';
    }
    if (!function_exists('lorcana_read_cache') && is_file(__DIR__ . '/playhub_cache.php')) {
        require_once __DIR__ . '/playhub_cache.php';
    }
    $hub = lorcana_resolve_worlds_hub_config($cfg);
    if ($token === null && function_exists('lorcana_load_auth_token')) {
        $token = lorcana_load_auth_token();
    }
    $formats = [
        'core' => lorcana_worlds_format_summary('core', $hub['coreEventId'], $token, $force),
        'infinity' => lorcana_worlds_format_summary('infinity', $hub['infinityEventId'], $token, $force),
        'sealed' => lorcana_worlds_format_summary('sealed', $hub['sealedEventId'], $token, $force),
    ];
    return [
        'ok' => true,
        'enabled' => !empty($hub['enabled']),
        'hub' => $hub,
        'structure' => lorcana_worlds_structure_copy(),
        'formats' => $formats,
        'notes' => [
            'infinityEventCorrected' => 'Brief podawał 1298633 — to obcy event (Pink Elephant). Oficjalne Infinity Deck Submission Worlds = 1294133.',
            'decklists' => 'RPH wystawia deck_id na rejestracjach, ale GET /decks/{id} zwraca błąd póki effective_show_decklists_to_opponents=false.',
        ],
        'generatedAt' => time(),
    ];
}

/**
 * Build three tournament slots for Worlds preset.
 *
 * @return list<array>
 */
function lorcana_worlds_preset_slots(array $hub = null) {
    $hub = lorcana_normalize_worlds_hub($hub ?? lorcana_worlds_hub_defaults());
    return [
        [
            'id' => 't_worlds_core',
            'eventId' => (int)$hub['coreEventId'],
            'name' => 'Worlds · Core (live)',
            'mode' => 'WORLDS',
            'cutSize' => 8,
            'cutRule' => 'hard',
            'swissRounds' => 11,
            'source' => 'playhub',
            'meleeUrl' => null,
            'worldsRole' => 'core',
        ],
        [
            'id' => 't_worlds_infinity',
            'eventId' => (int)$hub['infinityEventId'],
            'name' => 'Worlds · Infinity (listy)',
            'mode' => 'WORLDS',
            'cutSize' => 8,
            'cutRule' => 'hard',
            'swissRounds' => 4,
            'source' => 'playhub',
            'meleeUrl' => null,
            'worldsRole' => 'infinity',
        ],
        [
            'id' => 't_worlds_sealed',
            'eventId' => (int)$hub['sealedEventId'],
            'name' => 'Worlds · Super Sealed (listy)',
            'mode' => 'WORLDS',
            'cutSize' => 8,
            'cutRule' => 'hard',
            'swissRounds' => 3,
            'source' => 'playhub',
            'meleeUrl' => null,
            'worldsRole' => 'sealed',
        ],
    ];
}
