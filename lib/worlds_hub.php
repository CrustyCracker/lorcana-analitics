<?php
/**
 * Worlds 2026 hub: three RPH events (Core live + Infinity/Sealed deck submissions).
 * Public lists live at hydraproxy `/api/v2/deckbuilder/decks/{id}/` (NOT `/api/v2/decks/{id}/`
 * which 404s). The SPA also SSR-renders https://tcg.ravensburgerplay.com/decks/{id}.
 */

if (!defined('LORCANA_WORLDS_DEFAULT_CORE')) {
    define('LORCANA_WORLDS_DEFAULT_CORE', 1294131);
    define('LORCANA_WORLDS_DEFAULT_INFINITY', 1294133); // NOT 1298633 (unrelated event)
    define('LORCANA_WORLDS_DEFAULT_SEALED', 1298647);
}

if (!defined('LORCANA_WORLDS_DECK_CACHE_TTL')) {
    define('LORCANA_WORLDS_DECK_CACHE_TTL', 1800); // 30 min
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

function lorcana_worlds_deck_cache_file($deckId) {
    $safe = preg_replace('/[^a-zA-Z0-9_-]/', '', (string)$deckId);
    // v2: includes card image URLs from attribute_values["Card Image"]
    return LORCANA_CACHE_ROOT . '/cache_worlds_deck_v2_' . $safe . '.json';
}

/**
 * Compact ink list for Worlds (Sealed allows ≤3). Prefer descriptor.values.
 *
 * @return list<array{key:string,name:string,hex:?string}>
 */
function lorcana_worlds_inks_from_deck_json(array $j) {
    $out = [];
    $seen = [];
    $push = static function ($key, $name = null, $hex = null) use (&$out, &$seen) {
        $key = strtolower(trim((string)$key));
        if ($key === '' || isset($seen[$key])) {
            return;
        }
        $seen[$key] = true;
        $display = trim((string)($name ?? ''));
        if ($display === '') {
            $display = ucfirst($key);
        }
        $hexOut = null;
        if (is_string($hex) && preg_match('/^#?[0-9A-Fa-f]{6}$/', $hex)) {
            $hexOut = str_starts_with($hex, '#') ? $hex : ('#' . $hex);
        }
        $out[] = ['key' => $key, 'name' => $display, 'hex' => $hexOut];
    };

    $values = $j['descriptor']['values'] ?? null;
    if (is_array($values)) {
        foreach ($values as $v) {
            if (is_string($v) || is_numeric($v)) {
                $push($v);
            }
        }
    }

    $ddl = $j['descriptor_label'] ?? $j['deck_descriptor_label'] ?? null;
    if (!$out && is_array($ddl) && function_exists('lorcana_slim_deck_descriptor')) {
        // slim caps at 2 — read parts/symbols ourselves for 3-ink Sealed.
        $parts = $ddl['parts'] ?? null;
        if (is_array($parts)) {
            foreach ($parts as $part) {
                if (!is_array($part)) {
                    continue;
                }
                $symbols = $part['symbols'] ?? null;
                if (is_array($symbols)) {
                    foreach ($symbols as $sym) {
                        if (!is_array($sym)) {
                            continue;
                        }
                        $push($sym['symbol_key'] ?? $sym['name'] ?? '', $sym['name'] ?? null, $sym['hex_code'] ?? $sym['hex'] ?? null);
                    }
                }
            }
        }
        if (!$out) {
            $slim = lorcana_slim_deck_descriptor($ddl);
            if (is_array($slim)) {
                foreach ($slim as $ink) {
                    if (is_array($ink)) {
                        $push($ink['key'] ?? '', $ink['name'] ?? null, $ink['hex'] ?? null);
                    }
                }
            }
        }
    }

    return array_slice($out, 0, 3);
}

/**
 * Safe public card art URL from deckbuilder card payload.
 */
function lorcana_worlds_card_image_url(array $card) {
    $attrs = is_array($card['attribute_values'] ?? null) ? $card['attribute_values'] : [];
    $candidates = [
        $attrs['Card Image'] ?? null,
        $card['image_url'] ?? null,
        $card['image'] ?? null,
    ];
    foreach ($candidates as $url) {
        if (!is_string($url)) {
            continue;
        }
        $url = trim($url);
        if ($url === '') {
            continue;
        }
        if (preg_match('#^https://storage\.googleapis\.com/spicerack_media/#i', $url)) {
            return $url;
        }
    }
    return null;
}

/**
 * Normalize deckbuilder JSON into hub deck shape.
 *
 * @return array{ok:bool,deck?:array,error?:string,blocked?:bool}
 */
function lorcana_worlds_normalize_deckbuilder_json(array $j, $deckId) {
    if (isset($j['error']) || isset($j['detail'])) {
        return [
            'ok' => false,
            'blocked' => true,
            'error' => (string)($j['error'] ?? $j['detail'] ?? 'deck API error'),
        ];
    }
    if (!isset($j['id']) && !isset($j['sections']) && !isset($j['name'])) {
        return ['ok' => false, 'blocked' => true, 'error' => 'Nieznany payload deckbuildera.'];
    }

    $cards = [];
    $sections = is_array($j['sections'] ?? null) ? $j['sections'] : [];
    foreach ($sections as $sec) {
        if (!is_array($sec)) {
            continue;
        }
        $secName = (string)($sec['name'] ?? $sec['section_type'] ?? '');
        $rawCards = is_array($sec['cards'] ?? null) ? $sec['cards'] : [];
        foreach ($rawCards as $c) {
            if (!is_array($c)) {
                continue;
            }
            $card = is_array($c['card'] ?? null) ? $c['card'] : [];
            $attrs = is_array($card['attribute_values'] ?? null) ? $card['attribute_values'] : [];
            $name = (string)($card['display_name'] ?? $card['name'] ?? $c['name'] ?? $c['card_name'] ?? '?');
            $cost = $attrs['Ink Cost'] ?? $card['mana_cost'] ?? $card['cmc'] ?? null;
            if (is_array($cost)) {
                $cost = null;
            }
            $type = (string)($card['type'] ?? $attrs['Type'] ?? '');
            $cards[] = [
                'name' => html_entity_decode($name, ENT_QUOTES | ENT_HTML5, 'UTF-8'),
                'qty' => (int)($c['quantity'] ?? $c['count'] ?? $c['qty'] ?? 1),
                'set' => $card['set_code'] ?? $card['set_name'] ?? null,
                'section' => $secName !== '' ? $secName : null,
                'image' => lorcana_worlds_card_image_url($card),
                'cost' => is_numeric($cost) ? (int)$cost : null,
                'type' => $type !== '' ? $type : null,
            ];
        }
    }

    $inks = lorcana_worlds_inks_from_deck_json($j);
    $format = $j['format'] ?? null;
    if (is_array($format)) {
        $format = $format['name'] ?? $format['slug'] ?? null;
    }

    return [
        'ok' => true,
        'deck' => [
            'id' => (string)($j['id'] ?? $deckId),
            'name' => (string)($j['name'] ?? 'Talia'),
            'format' => $format,
            'cards' => $cards,
            'cardCount' => (int)($j['card_count'] ?? count($cards)),
            'inks' => $inks ?: null,
            'rphUrl' => 'https://tcg.ravensburgerplay.com/decks/' . rawurlencode((string)$deckId),
            'source' => 'deckbuilder',
        ],
    ];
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
 * Load a public deck via deckbuilder API (correct path). Cached on disk.
 *
 * @return array{ok:bool,deck?:array,error?:string,blocked?:bool}
 */
function lorcana_worlds_fetch_deck($deckId, $token = null, $force = false) {
    $deckId = trim((string)$deckId);
    if ($deckId === '' || !preg_match('/^[a-zA-Z0-9_-]{8,80}$/', $deckId)) {
        return ['ok' => false, 'error' => 'brak deck id', 'blocked' => false];
    }
    if (!function_exists('lorcana_fetch_url_with_status')) {
        return ['ok' => false, 'error' => 'brak playhub_fetch', 'blocked' => false];
    }

    $cacheFile = lorcana_worlds_deck_cache_file($deckId);
    if (!$force && is_file($cacheFile)) {
        $age = time() - (int)@filemtime($cacheFile);
        if ($age >= 0 && $age < LORCANA_WORLDS_DECK_CACHE_TTL) {
            $cached = json_decode((string)@file_get_contents($cacheFile), true);
            if (is_array($cached) && !empty($cached['ok']) && is_array($cached['deck'] ?? null)) {
                return $cached;
            }
        }
    }

    // Public deckbuilder detail — works without auth. Legacy /api/v2/decks/{id}/ 404s.
    $url = "https://api.cloudflare.ravensburgerplay.com/hydraproxy/api/v2/deckbuilder/decks/{$deckId}/";
    $res = lorcana_fetch_url_with_status($url, null, true);
    $j = json_decode($res['body'] ?? '', true);
    if (!is_array($j)) {
        return [
            'ok' => false,
            'blocked' => true,
            'error' => 'Deckbuilder nie zwrócił JSON (HTTP ' . (int)($res['code'] ?? 0) . ').',
        ];
    }
    $normalized = lorcana_worlds_normalize_deckbuilder_json($j, $deckId);
    if (!empty($normalized['ok'])) {
        @file_put_contents($cacheFile, json_encode($normalized, JSON_UNESCAPED_UNICODE), LOCK_EX);
    }
    return $normalized;
}

/**
 * Parallel fetch many decks (uses cache per id).
 *
 * @param list<string> $deckIds
 * @return array<string, array>
 */
function lorcana_worlds_fetch_decks_many(array $deckIds, $token = null, $force = false) {
    $out = [];
    $needUrls = [];
    foreach ($deckIds as $id) {
        $id = trim((string)$id);
        if ($id === '' || !preg_match('/^[a-zA-Z0-9_-]{8,80}$/', $id)) {
            continue;
        }
        if (!$force) {
            $cacheFile = lorcana_worlds_deck_cache_file($id);
            if (is_file($cacheFile)) {
                $age = time() - (int)@filemtime($cacheFile);
                if ($age >= 0 && $age < LORCANA_WORLDS_DECK_CACHE_TTL) {
                    $cached = json_decode((string)@file_get_contents($cacheFile), true);
                    if (is_array($cached) && !empty($cached['ok'])) {
                        $out[$id] = $cached;
                        continue;
                    }
                }
            }
        }
        $needUrls[$id] = "https://api.cloudflare.ravensburgerplay.com/hydraproxy/api/v2/deckbuilder/decks/{$id}/";
    }

    if ($needUrls) {
        if (function_exists('lorcana_fetch_urls_parallel')) {
            $rawMap = lorcana_fetch_urls_parallel($needUrls, null, true);
            foreach ($needUrls as $id => $_url) {
                $j = $rawMap[$id] ?? null;
                if (!is_array($j)) {
                    $out[$id] = ['ok' => false, 'blocked' => true, 'error' => 'Brak odpowiedzi deckbuildera.'];
                    continue;
                }
                $normalized = lorcana_worlds_normalize_deckbuilder_json($j, $id);
                if (!empty($normalized['ok'])) {
                    @file_put_contents(
                        lorcana_worlds_deck_cache_file($id),
                        json_encode($normalized, JSON_UNESCAPED_UNICODE),
                        LOCK_EX
                    );
                }
                $out[$id] = $normalized;
            }
        } else {
            foreach (array_keys($needUrls) as $id) {
                $out[$id] = lorcana_worlds_fetch_deck($id, $token, true);
            }
        }
    }
    return $out;
}

/**
 * Build meta breakdown from a list of ink arrays (one per player).
 *
 * @param list<list<array>|null> $inksList
 */
function lorcana_worlds_meta_from_inks_list(array $inksList, $totalPlayers = 0) {
    $pairs = [];
    $singles = [];
    $known = 0;
    foreach ($inksList as $inks) {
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
        'totalPlayers' => $totalPlayers > 0 ? $totalPlayers : $known,
        'pairs' => $pairRows,
        'singles' => $singleRows,
    ];
}

function lorcana_worlds_meta_from_payload(array $payload) {
    $stand = $payload['standings']['standings'] ?? [];
    if (!is_array($stand)) {
        $stand = [];
    }
    $inksList = [];
    foreach ($stand as $row) {
        if (!is_array($row)) {
            continue;
        }
        $inks = $row['inks'] ?? null;
        $inksList[] = is_array($inks) && $inks ? $inks : null;
    }
    return lorcana_worlds_meta_from_inks_list(
        $inksList,
        count($stand) ?: (int)($payload['playerCount'] ?? 0)
    );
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

    $deckIds = [];
    foreach ($summary['registrations'] as $p) {
        if (!empty($p['deckId'])) {
            $deckIds[] = (string)$p['deckId'];
        }
    }
    $deckIds = array_values(array_unique($deckIds));

    if ($deckIds) {
        $deckMap = lorcana_worlds_fetch_decks_many($deckIds, $token, $forceRegs);
        $okCount = 0;
        $inksList = [];
        foreach ($summary['registrations'] as &$p) {
            $did = $p['deckId'] ?? null;
            if (!$did || empty($deckMap[$did]['ok'])) {
                $inksList[] = null;
                continue;
            }
            $okCount++;
            $deck = $deckMap[$did]['deck'];
            $inks = is_array($deck['inks'] ?? null) ? $deck['inks'] : null;
            $p['inks'] = $inks;
            $p['deckName'] = $deck['name'] ?? null;
            $p['deckCardCount'] = $deck['cardCount'] ?? null;
            $p['deckFormat'] = $deck['format'] ?? null;
            $inksList[] = $inks;
        }
        unset($p);

        $summary['decklistsPublic'] = $okCount > 0;
        $summary['decksLoaded'] = $okCount;
        $summary['decklistsNote'] = $okCount > 0
            ? ("Listy z RPH deckbuilder: {$okCount}/" . count($deckIds) . ' dostępnych.')
            : 'Nie udało się pobrać list z /api/v2/deckbuilder/decks/{id}/.';

        $metaFromDecks = lorcana_worlds_meta_from_inks_list(
            $inksList,
            max($summary['playerCount'], count($summary['registrations']))
        );
        // Prefer deck-derived meta when richer than standings cache.
        if (($metaFromDecks['known'] ?? 0) >= ($summary['meta']['known'] ?? 0)) {
            $summary['meta'] = $metaFromDecks;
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
            'decklists' => 'Publiczne listy: GET hydraproxy /api/v2/deckbuilder/decks/{id}/ (stary /api/v2/decks/{id}/ zwraca 404). effective_show_decklists_to_opponents nie jest hard-stopem.',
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
