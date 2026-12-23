<?php
/**
 * Shared site settings: multi-tournament slots, prediction algorithm, cut/rounds defaults.
 * Persisted as site_config.json (gitignored runtime file).
 */

if (!defined('LORCANA_CACHE_ROOT')) {
    define('LORCANA_CACHE_ROOT', dirname(__DIR__));
}

/**
 * Admin bcrypt hash — never commit plaintext passwords.
 * Load order: env LORCANA_ADMIN_PASSWORD_HASH → gitignored admin_pw.hash.
 */
function lorcana_admin_password_hash_file() {
    return LORCANA_CACHE_ROOT . '/admin_pw.hash';
}

function lorcana_admin_password_hash() {
    static $cached = null;
    if ($cached !== null) {
        return $cached;
    }
    $env = getenv('LORCANA_ADMIN_PASSWORD_HASH');
    if (is_string($env)) {
        $env = trim($env);
        if ($env !== '' && preg_match('/^\$2[ayb]\$/', $env)) {
            $cached = $env;
            return $cached;
        }
    }
    $path = lorcana_admin_password_hash_file();
    if (is_file($path)) {
        $fromFile = trim((string)@file_get_contents($path));
        if ($fromFile !== '' && preg_match('/^\$2[ayb]\$/', $fromFile)) {
            $cached = $fromFile;
            return $cached;
        }
    }
    $cached = '';
    return $cached;
}

if (!defined('LORCANA_ADMIN_PASSWORD_HASH')) {
    define('LORCANA_ADMIN_PASSWORD_HASH', lorcana_admin_password_hash());
}

/** True only for loopback (127.0.0.1 / ::1) — never RFC1918 / link-local. */
function lorcana_is_loopback_request() {
    $remoteIp = $_SERVER['REMOTE_ADDR'] ?? '';
    return in_array($remoteIp, ['127.0.0.1', '::1'], true);
}

/**
 * Privileged HTTP: loopback OR non-empty LORCANA_ADMIN_KEY match.
 */
function lorcana_is_privileged_http() {
    if (lorcana_is_loopback_request()) {
        return true;
    }
    $expected = getenv('LORCANA_ADMIN_KEY');
    if (!is_string($expected) || $expected === '') {
        return false;
    }
    $provided = $_POST['admin_key'] ?? ($_GET['admin_key'] ?? ($_SERVER['HTTP_X_ADMIN_KEY'] ?? ''));
    return hash_equals($expected, (string)$provided);
}

/**
 * Event IDs configured in admin tournament slots (public allowlist).
 *
 * @return array<int, true>
 */
function lorcana_configured_event_ids() {
    static $map = null;
    if ($map !== null) {
        return $map;
    }
    $map = [];
    $cfg = lorcana_load_site_config();
    foreach ($cfg['tournaments'] ?? [] as $t) {
        $eid = (int)($t['eventId'] ?? 0);
        if ($eid > 0) {
            $map[$eid] = true;
        }
    }
    $active = (int)($cfg['activeEventId'] ?? 0);
    if ($active > 0) {
        $map[$active] = true;
    }
    return $map;
}

function lorcana_is_configured_event_id($eventId) {
    $eventId = (int)$eventId;
    if ($eventId <= 0) {
        return false;
    }
    return isset(lorcana_configured_event_ids()[$eventId]);
}

function lorcana_merge_inks_min_interval_seconds() {
    return 10;
}

function lorcana_merge_inks_rate_file($eventId) {
    return LORCANA_CACHE_ROOT . '/cache_' . (int)$eventId . '.merge_at';
}

/**
 * Per-event file throttle for merge_player_inks (anti-poison / write churn).
 */
function lorcana_allow_merge_inks($eventId, $bypass = false) {
    $eventId = (int)$eventId;
    if ($eventId <= 0) {
        return false;
    }
    if ($bypass) {
        @file_put_contents(lorcana_merge_inks_rate_file($eventId), (string)time(), LOCK_EX);
        return true;
    }
    $path = lorcana_merge_inks_rate_file($eventId);
    $last = is_file($path) ? (int)trim((string)@file_get_contents($path)) : 0;
    $min = lorcana_merge_inks_min_interval_seconds();
    if ($last > 0 && (time() - $last) < $min) {
        return false;
    }
    @file_put_contents($path, (string)time(), LOCK_EX);
    return true;
}

/**
 * OVH deploy webhook URL — env LORCANA_OVH_DEPLOY_URL or gitignored ovh_deploy_url.txt.
 */
function lorcana_ovh_deploy_url() {
    $env = getenv('LORCANA_OVH_DEPLOY_URL');
    if (is_string($env)) {
        $env = trim($env);
        if ($env !== '' && preg_match('#^https://#i', $env)) {
            return $env;
        }
    }
    $path = LORCANA_CACHE_ROOT . '/ovh_deploy_url.txt';
    if (is_file($path)) {
        $fromFile = trim((string)@file_get_contents($path));
        if ($fromFile !== '' && preg_match('#^https://#i', $fromFile)) {
            return $fromFile;
        }
    }
    return '';
}

function lorcana_site_config_file() {
    return LORCANA_CACHE_ROOT . '/site_config.json';
}

/** Known DLC / CCQ / Worlds modes → cut defaults. */
function lorcana_prize_mode_defaults($mode) {
    $m = lorcana_normalize_prize_mode($mode);
    if ($m === 'MAIN1') {
        return ['cutSize' => 32, 'cutRule' => 'soft', 'label' => 'DLC MAIN1'];
    }
    if ($m === 'MAIN2') {
        return ['cutSize' => 8, 'cutRule' => 'hard', 'label' => 'DLC MAIN2'];
    }
    if ($m === 'CCQ') {
        return ['cutSize' => 8, 'cutRule' => 'hard', 'label' => 'CCQ / Infinity'];
    }
    if ($m === 'WORLDS') {
        // 11 Swiss (3 Sealed + 4 Core + 4 Infinity) → hard Top 8 Core bracket.
        return ['cutSize' => 8, 'cutRule' => 'hard', 'label' => 'Worlds 2026'];
    }
    return ['cutSize' => 8, 'cutRule' => 'hard', 'label' => 'Własny'];
}

function lorcana_normalize_prize_mode($value) {
    $m = strtoupper(trim((string)$value));
    if (in_array($m, ['MAIN1', 'DLC_MAIN1', 'ME1'], true)) {
        return 'MAIN1';
    }
    if (in_array($m, ['MAIN2', 'DLC_MAIN2', 'ME2'], true)) {
        return 'MAIN2';
    }
    if (in_array($m, ['CCQ', 'INFINITY', 'CCQ_INFINITY'], true)) {
        return 'CCQ';
    }
    if (in_array($m, ['WORLDS', 'WORLD', 'WC', 'WORLD_CHAMPIONSHIP'], true)) {
        return 'WORLDS';
    }
    return 'custom';
}

function lorcana_new_tournament_slot_id() {
    try {
        return 't_' . bin2hex(random_bytes(4));
    } catch (Throwable $e) {
        return 't_' . substr(sha1(uniqid('', true)), 0, 8);
    }
}

/**
 * Data source for a tournament slot: PlayHub (Lorcana) or Melee.gg (e.g. Cyberpunk).
 */
function lorcana_normalize_data_source($value) {
    $s = strtolower(trim((string)$value));
    if (in_array($s, ['melee', 'melee.gg', 'cyberpunk', 'melee_gg'], true)) {
        return 'melee';
    }
    return 'playhub';
}

/**
 * Extract Melee tournament id from URL or bare number; 0 if not parseable.
 */
function lorcana_parse_melee_tournament_id($raw) {
    if (function_exists('melee_parse_tournament_id')) {
        return melee_parse_tournament_id($raw);
    }
    $s = trim((string)$raw);
    if ($s === '') {
        return 0;
    }
    if (preg_match('/Tournament\/(?:View|Control|Edit)\/(\d+)/i', $s, $m)) {
        return (int)$m[1];
    }
    if (preg_match('/^\d{1,9}$/', $s)) {
        return (int)$s;
    }
    return 0;
}

/**
 * @return array{id:string,eventId:int,name:string,mode:string,cutSize:int,cutRule:string,swissRounds:?int,source:string,meleeUrl:?string,worldsRole:?string}
 */
function lorcana_normalize_tournament_slot($raw, $fallbackEventId = 1007231) {
    $source = 'playhub';
    if (is_array($raw) && isset($raw['source'])) {
        $source = lorcana_normalize_data_source($raw['source']);
    }

    $defaultsMode = 'custom';
    if (is_array($raw) && isset($raw['mode'])) {
        $defaultsMode = lorcana_normalize_prize_mode($raw['mode']);
    }
    // Melee / Cyberpunk: Soft EUC + DLC prize ladders stay Lorcana MAIN1-only.
    if ($source === 'melee' && $defaultsMode === 'MAIN1') {
        $defaultsMode = 'custom';
    }
    $modeDefs = lorcana_prize_mode_defaults($defaultsMode);

    $meleeUrl = null;
    if (is_array($raw)) {
        $urlRaw = trim((string)($raw['meleeUrl'] ?? $raw['url'] ?? ''));
        if ($urlRaw !== '') {
            $meleeUrl = function_exists('mb_substr') ? mb_substr($urlRaw, 0, 240) : substr($urlRaw, 0, 240);
        }
    }

    $eventId = is_array($raw) ? (int)($raw['eventId'] ?? $fallbackEventId) : (int)$fallbackEventId;
    if ($source === 'melee') {
        // Prefer id embedded in Melee URL when present.
        $fromUrl = $meleeUrl ? lorcana_parse_melee_tournament_id($meleeUrl) : 0;
        if ($fromUrl > 0) {
            $eventId = $fromUrl;
        } elseif ($eventId <= 0) {
            $eventId = lorcana_parse_melee_tournament_id(is_array($raw) ? ($raw['eventId'] ?? '') : '');
        }
        if ($meleeUrl === null && $eventId > 0) {
            $meleeUrl = 'https://melee.gg/Tournament/View/' . $eventId;
        }
    }
    if ($eventId <= 0 || $eventId > 999999999) {
        $eventId = (int)$fallbackEventId;
    }

    $id = is_array($raw) ? trim((string)($raw['id'] ?? '')) : '';
    if ($id === '' || !preg_match('/^[a-zA-Z0-9_-]{1,40}$/', $id)) {
        $id = lorcana_new_tournament_slot_id();
    }

    $name = is_array($raw) ? trim((string)($raw['name'] ?? '')) : '';
    if ($name === '') {
        $prefix = $source === 'melee' ? 'Melee' : (string)$modeDefs['label'];
        $name = $prefix . ' #' . $eventId;
    }
    if (function_exists('mb_substr')) {
        $name = mb_substr($name, 0, 80);
    } else {
        $name = substr($name, 0, 80);
    }

    $cutSize = lorcana_normalize_cut_size(
        is_array($raw) ? ($raw['cutSize'] ?? $modeDefs['cutSize']) : $modeDefs['cutSize'],
        $modeDefs['cutSize']
    );
    $cutRule = lorcana_normalize_cut_rule(
        is_array($raw) ? ($raw['cutRule'] ?? ($source === 'melee' ? 'hard' : $modeDefs['cutRule'])) : $modeDefs['cutRule'],
        $source === 'melee' ? 'hard' : $modeDefs['cutRule']
    );
    // Melee defaults to hard cut unless Melee exposes a clear soft cut (it does not publicly).
    if ($source === 'melee' && $cutRule === 'soft' && $defaultsMode === 'custom') {
        $cutRule = 'hard';
    }
    $swiss = null;
    if (is_array($raw) && array_key_exists('swissRounds', $raw)) {
        $swiss = lorcana_normalize_swiss_rounds($raw['swissRounds']);
    }
    if ($defaultsMode === 'WORLDS' && $swiss === null) {
        $swiss = 11;
    }

    $worldsRole = null;
    if (is_array($raw) && isset($raw['worldsRole'])) {
        require_once __DIR__ . '/worlds_hub.php';
        $worldsRole = lorcana_normalize_worlds_role($raw['worldsRole']);
    }

    return [
        'id' => $id,
        'eventId' => $eventId,
        'name' => $name,
        'mode' => $defaultsMode,
        'cutSize' => $cutSize,
        'cutRule' => $cutRule,
        'swissRounds' => $swiss,
        'source' => $source,
        'meleeUrl' => $meleeUrl,
        'worldsRole' => $worldsRole,
    ];
}

/**
 * Resolve fetch source for an event id from site config (default playhub).
 */
function lorcana_source_for_event_id($eventId) {
    $eventId = (int)$eventId;
    if ($eventId <= 0) {
        return 'playhub';
    }
    if ($eventId >= 1000000000) {
        return 'melee'; // otwarty z linku, patrz LORCANA_MELEE_ID_BASE w melee_fetch.php
    }
    $cfg = lorcana_load_site_config();
    foreach ($cfg['tournaments'] ?? [] as $t) {
        if ((int)($t['eventId'] ?? 0) === $eventId) {
            return lorcana_normalize_data_source($t['source'] ?? 'playhub');
        }
    }
    return 'playhub';
}

/**
 * Apply mode defaults onto a slot (cut size/rule) when mode changes or applyDefaults=true.
 */
function lorcana_apply_mode_defaults_to_slot(array $slot, $force = false) {
    $defs = lorcana_prize_mode_defaults($slot['mode'] ?? 'custom');
    if ($force || empty($slot['cutSize'])) {
        $slot['cutSize'] = (int)$defs['cutSize'];
    }
    if ($force || empty($slot['cutRule'])) {
        $slot['cutRule'] = (string)$defs['cutRule'];
    }
    if ($force) {
        $slot['cutSize'] = (int)$defs['cutSize'];
        $slot['cutRule'] = (string)$defs['cutRule'];
        $mode = lorcana_normalize_prize_mode($slot['mode'] ?? 'custom');
        if ($mode === 'WORLDS' && ($slot['swissRounds'] ?? null) === null) {
            $slot['swissRounds'] = 11;
        }
    }
    return $slot;
}

function lorcana_site_config_defaults() {
    $fallbackEvent = 1007231;
    if (function_exists('lorcana_last_event_file')) {
        $path = lorcana_last_event_file();
        if (is_file($path)) {
            $n = (int)trim((string)@file_get_contents($path));
            if ($n > 0) {
                $fallbackEvent = $n;
            }
        }
    }
    $slot = lorcana_normalize_tournament_slot([
        'id' => 't_default',
        'eventId' => $fallbackEvent,
        'name' => 'Aktywny turniej',
        'mode' => 'MAIN1',
        'cutSize' => 32,
        'cutRule' => 'soft',
        'swissRounds' => null,
        'source' => 'playhub',
    ], $fallbackEvent);

    return [
        'activeEventId' => $fallbackEvent,
        'activeTournamentId' => $slot['id'],
        'tournaments' => [$slot],
        'predictionAlgorithm' => 'hybrid',
        'defaultCutSize' => (int)$slot['cutSize'],
        'defaultCutRule' => (string)$slot['cutRule'],
        /** null = goście biorą liczbę rund z PlayHub (gdy brak lokalnego override). */
        'defaultSwissRounds' => null,
        'worldsHub' => function_exists('lorcana_worlds_hub_defaults')
            ? lorcana_worlds_hub_defaults()
            : [
                'enabled' => false,
                'coreEventId' => 1294131,
                'infinityEventId' => 1294133,
                'sealedEventId' => 1298647,
            ],
        'updatedAt' => null,
        'updatedBy' => null,
    ];
}

function lorcana_normalize_cut_size($value, $fallback = 4) {
    $n = (int)$value;
    if ($n < 2 || $n > 256) {
        return (int)$fallback;
    }
    return $n;
}

function lorcana_normalize_cut_rule($value, $fallback = 'hard') {
    $rule = strtolower(trim((string)$value));
    if ($rule === 'hard' || $rule === 'soft') {
        return $rule;
    }
    $fb = strtolower(trim((string)$fallback));
    return ($fb === 'soft') ? 'soft' : 'hard';
}

/**
 * @return int|null null = PlayHub auto
 */
function lorcana_normalize_swiss_rounds($value) {
    if ($value === null || $value === '' || $value === false) {
        return null;
    }
    if (is_string($value) && strtolower(trim($value)) === 'auto') {
        return null;
    }
    $n = (int)$value;
    if ($n < 1 || $n > 20) {
        return null;
    }
    return $n;
}

/**
 * Ensure tournaments[] exists; migrate legacy single-event configs.
 *
 * @param array $data
 * @param array $defaults
 * @return array
 */
function lorcana_hydrate_tournaments(array $data, array $defaults) {
    $fallbackEvent = (int)($data['activeEventId'] ?? $defaults['activeEventId']);
    if ($fallbackEvent <= 0) {
        $fallbackEvent = (int)$defaults['activeEventId'];
    }

    $rawList = $data['tournaments'] ?? null;
    $tournaments = [];
    if (is_array($rawList) && count($rawList) > 0) {
        foreach ($rawList as $raw) {
            if (!is_array($raw)) {
                continue;
            }
            $tournaments[] = lorcana_normalize_tournament_slot($raw, $fallbackEvent);
        }
    }

    if (count($tournaments) === 0) {
        $tournaments[] = lorcana_normalize_tournament_slot([
            'id' => 't_default',
            'eventId' => $fallbackEvent,
            'name' => 'Aktywny turniej',
            'mode' => ($data['defaultCutRule'] ?? '') === 'soft' ? 'MAIN1' : 'custom',
            'cutSize' => $data['defaultCutSize'] ?? $defaults['defaultCutSize'],
            'cutRule' => $data['defaultCutRule'] ?? $defaults['defaultCutRule'],
            'swissRounds' => array_key_exists('defaultSwissRounds', $data)
                ? $data['defaultSwissRounds']
                : $defaults['defaultSwissRounds'],
        ], $fallbackEvent);
    }

    // Dedupe ids
    $seen = [];
    foreach ($tournaments as &$t) {
        if (isset($seen[$t['id']])) {
            $t['id'] = lorcana_new_tournament_slot_id();
        }
        $seen[$t['id']] = true;
    }
    unset($t);

    $activeTid = isset($data['activeTournamentId']) ? trim((string)$data['activeTournamentId']) : '';
    $active = null;
    foreach ($tournaments as $t) {
        if ($t['id'] === $activeTid) {
            $active = $t;
            break;
        }
    }
    if ($active === null) {
        // Prefer slot matching activeEventId
        foreach ($tournaments as $t) {
            if ((int)$t['eventId'] === $fallbackEvent) {
                $active = $t;
                break;
            }
        }
    }
    if ($active === null) {
        $active = $tournaments[0];
    }

    return [
        'tournaments' => $tournaments,
        'activeTournamentId' => $active['id'],
        'activeEventId' => (int)$active['eventId'],
        'defaultCutSize' => (int)$active['cutSize'],
        'defaultCutRule' => (string)$active['cutRule'],
        'defaultSwissRounds' => array_key_exists('swissRounds', $active)
            ? $active['swissRounds']
            : (array_key_exists('defaultSwissRounds', $data) ? lorcana_normalize_swiss_rounds($data['defaultSwissRounds']) : null),
        'active' => $active,
    ];
}

/**
 * @return array{
 *   activeEventId:int,
 *   activeTournamentId:string,
 *   tournaments:list,
 *   predictionAlgorithm:string,
 *   defaultCutSize:int,
 *   defaultCutRule:string,
 *   defaultSwissRounds:?int,
 *   updatedAt:?string,
 *   updatedBy:?string
 * }
 */
function lorcana_load_site_config() {
    require_once __DIR__ . '/worlds_hub.php';
    $defaults = lorcana_site_config_defaults();
    $path = lorcana_site_config_file();
    if (!is_file($path)) {
        return $defaults;
    }
    $raw = (string)@file_get_contents($path);
    $data = json_decode($raw, true);
    if (!is_array($data)) {
        return $defaults;
    }
    $algo = strtolower(trim((string)($data['predictionAlgorithm'] ?? 'hybrid')));
    if (!in_array($algo, ['montecarlo', 'hybrid', 'exact'], true)) {
        $algo = 'hybrid';
    }

    $hydrated = lorcana_hydrate_tournaments($data, $defaults);

    return [
        'activeEventId' => (int)$hydrated['activeEventId'],
        'activeTournamentId' => (string)$hydrated['activeTournamentId'],
        'tournaments' => $hydrated['tournaments'],
        'predictionAlgorithm' => $algo,
        'defaultCutSize' => (int)$hydrated['defaultCutSize'],
        'defaultCutRule' => (string)$hydrated['defaultCutRule'],
        'defaultSwissRounds' => $hydrated['defaultSwissRounds'] === null ? null : (int)$hydrated['defaultSwissRounds'],
        'worldsHub' => lorcana_normalize_worlds_hub($data['worldsHub'] ?? $defaults['worldsHub'] ?? null),
        'updatedAt' => isset($data['updatedAt']) ? (string)$data['updatedAt'] : null,
        'updatedBy' => isset($data['updatedBy']) ? (string)$data['updatedBy'] : null,
    ];
}

/**
 * Find tournament slot by id.
 */
function lorcana_find_tournament(array $cfg, $tournamentId) {
    $tid = trim((string)$tournamentId);
    foreach ($cfg['tournaments'] ?? [] as $t) {
        if (($t['id'] ?? '') === $tid) {
            return $t;
        }
    }
    return null;
}

/**
 * @param array $patch
 * @return array updated config
 */
function lorcana_save_site_config(array $patch) {
    require_once __DIR__ . '/worlds_hub.php';
    $current = lorcana_load_site_config();

    if (isset($patch['predictionAlgorithm'])) {
        $algo = strtolower(trim((string)$patch['predictionAlgorithm']));
        if (in_array($algo, ['montecarlo', 'hybrid', 'exact'], true)) {
            $current['predictionAlgorithm'] = $algo;
        }
    }

    if (isset($patch['worldsHub']) && is_array($patch['worldsHub'])) {
        $current['worldsHub'] = lorcana_normalize_worlds_hub(array_merge(
            is_array($current['worldsHub'] ?? null) ? $current['worldsHub'] : lorcana_worlds_hub_defaults(),
            $patch['worldsHub']
        ));
    }

    // Full tournaments replace (from admin form).
    if (isset($patch['tournaments']) && is_array($patch['tournaments'])) {
        $list = [];
        foreach ($patch['tournaments'] as $raw) {
            if (!is_array($raw)) {
                continue;
            }
            $slot = lorcana_normalize_tournament_slot($raw, $current['activeEventId']);
            if (!empty($patch['applyModeDefaults'])) {
                $slot = lorcana_apply_mode_defaults_to_slot($slot, true);
            }
            $list[] = $slot;
        }
        if (count($list) === 0) {
            $list = $current['tournaments'];
        }
        // Cap slots to keep admin UI sane
        if (count($list) > 12) {
            $list = array_slice($list, 0, 12);
        }
        $current['tournaments'] = $list;
    }

    if (isset($patch['activeTournamentId'])) {
        $found = lorcana_find_tournament($current, $patch['activeTournamentId']);
        if ($found) {
            $current['activeTournamentId'] = $found['id'];
            $current['activeEventId'] = (int)$found['eventId'];
            $current['defaultCutSize'] = (int)$found['cutSize'];
            $current['defaultCutRule'] = (string)$found['cutRule'];
            $current['defaultSwissRounds'] = $found['swissRounds'];
        }
    } elseif (isset($patch['activeEventId'])) {
        // Legacy: set active by event id — match slot or update first / create.
        $id = (int)$patch['activeEventId'];
        if ($id > 0 && $id <= 999999999) {
            $matched = null;
            foreach ($current['tournaments'] as $t) {
                if ((int)$t['eventId'] === $id) {
                    $matched = $t;
                    break;
                }
            }
            if ($matched) {
                $current['activeTournamentId'] = $matched['id'];
                $current['activeEventId'] = $id;
                $current['defaultCutSize'] = (int)$matched['cutSize'];
                $current['defaultCutRule'] = (string)$matched['cutRule'];
                $current['defaultSwissRounds'] = $matched['swissRounds'];
            } else {
                // Update the active slot's eventId
                foreach ($current['tournaments'] as &$t) {
                    if ($t['id'] === $current['activeTournamentId']) {
                        $t['eventId'] = $id;
                        $current['activeEventId'] = $id;
                        break;
                    }
                }
                unset($t);
                $current['activeEventId'] = $id;
            }
        }
    }

    // Legacy single-field cut/rounds patches apply to the active slot.
    $touchActive = false;
    if (array_key_exists('defaultCutSize', $patch)) {
        $current['defaultCutSize'] = lorcana_normalize_cut_size(
            $patch['defaultCutSize'],
            $current['defaultCutSize']
        );
        $touchActive = true;
    }
    if (array_key_exists('defaultCutRule', $patch)) {
        $current['defaultCutRule'] = lorcana_normalize_cut_rule(
            $patch['defaultCutRule'],
            $current['defaultCutRule']
        );
        $touchActive = true;
    }
    if (array_key_exists('defaultSwissRounds', $patch)) {
        $current['defaultSwissRounds'] = lorcana_normalize_swiss_rounds($patch['defaultSwissRounds']);
        $touchActive = true;
    }
    if ($touchActive) {
        foreach ($current['tournaments'] as &$t) {
            if ($t['id'] === $current['activeTournamentId']) {
                $t['cutSize'] = (int)$current['defaultCutSize'];
                $t['cutRule'] = (string)$current['defaultCutRule'];
                $t['swissRounds'] = $current['defaultSwissRounds'];
                $t['eventId'] = (int)$current['activeEventId'];
                break;
            }
        }
        unset($t);
    }

    // Re-sync active fields from chosen slot (source of truth).
    $active = lorcana_find_tournament($current, $current['activeTournamentId']);
    if (!$active && count($current['tournaments']) > 0) {
        $active = $current['tournaments'][0];
        $current['activeTournamentId'] = $active['id'];
    }
    if ($active) {
        $current['activeEventId'] = (int)$active['eventId'];
        $current['defaultCutSize'] = (int)$active['cutSize'];
        $current['defaultCutRule'] = (string)$active['cutRule'];
        $current['defaultSwissRounds'] = $active['swissRounds'];
    }

    $current['updatedAt'] = gmdate('c');
    if (isset($patch['updatedBy'])) {
        $current['updatedBy'] = (string)$patch['updatedBy'];
    }

    $toWrite = [
        'activeEventId' => (int)$current['activeEventId'],
        'activeTournamentId' => (string)$current['activeTournamentId'],
        'tournaments' => $current['tournaments'],
        'predictionAlgorithm' => (string)$current['predictionAlgorithm'],
        'defaultCutSize' => (int)$current['defaultCutSize'],
        'defaultCutRule' => (string)$current['defaultCutRule'],
        'defaultSwissRounds' => $current['defaultSwissRounds'],
        'worldsHub' => lorcana_normalize_worlds_hub($current['worldsHub'] ?? null),
        'updatedAt' => $current['updatedAt'],
        'updatedBy' => $current['updatedBy'],
    ];

    if (function_exists('lorcana_atomic_write_json')) {
        lorcana_atomic_write_json(lorcana_site_config_file(), $toWrite);
    } else {
        @file_put_contents(
            lorcana_site_config_file(),
            json_encode($toWrite, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT),
            LOCK_EX
        );
    }

    // Keep last_event.txt in sync for poller / legacy readers.
    if (function_exists('lorcana_set_last_event_id')) {
        lorcana_set_last_event_id($current['activeEventId']);
    } else {
        @file_put_contents(
            LORCANA_CACHE_ROOT . '/last_event.txt',
            (string)$current['activeEventId'],
            LOCK_EX
        );
    }

    // Track all configured event ids for the poller.
    if (function_exists('lorcana_load_tracked_events') && function_exists('lorcana_save_tracked_events')) {
        $map = lorcana_load_tracked_events();
        foreach ($current['tournaments'] as $t) {
            $eid = (int)$t['eventId'];
            if ($eid <= 0) {
                continue;
            }
            $key = (string)$eid;
            $map[$key] = [
                'eventId' => $eid,
                'lastRequestAt' => time(),
                'lastRefreshAt' => $map[$key]['lastRefreshAt'] ?? null,
            ];
        }
        lorcana_save_tracked_events($map);
    }

    return $current;
}

function lorcana_public_site_config() {
    require_once __DIR__ . '/worlds_hub.php';
    $cfg = lorcana_load_site_config();
    $publicTournaments = [];
    foreach ($cfg['tournaments'] as $t) {
        $publicTournaments[] = [
            'id' => (string)$t['id'],
            'eventId' => (int)$t['eventId'],
            'name' => (string)$t['name'],
            'mode' => (string)$t['mode'],
            'cutSize' => (int)$t['cutSize'],
            'cutRule' => (string)$t['cutRule'],
            'swissRounds' => $t['swissRounds'] === null ? null : (int)$t['swissRounds'],
            'source' => lorcana_normalize_data_source($t['source'] ?? 'playhub'),
            'meleeUrl' => isset($t['meleeUrl']) && $t['meleeUrl'] !== null && $t['meleeUrl'] !== ''
                ? (string)$t['meleeUrl']
                : null,
            'worldsRole' => lorcana_normalize_worlds_role($t['worldsRole'] ?? null),
        ];
    }
    $hub = lorcana_resolve_worlds_hub_config($cfg);
    return [
        'activeEventId' => (int)$cfg['activeEventId'],
        'activeTournamentId' => (string)$cfg['activeTournamentId'],
        'tournaments' => $publicTournaments,
        'predictionAlgorithm' => (string)$cfg['predictionAlgorithm'],
        'defaultCutSize' => (int)$cfg['defaultCutSize'],
        'defaultCutRule' => (string)$cfg['defaultCutRule'],
        'defaultSwissRounds' => $cfg['defaultSwissRounds'] === null ? null : (int)$cfg['defaultSwissRounds'],
        'worldsHub' => $hub,
        'updatedAt' => $cfg['updatedAt'],
    ];
}

/** Min seconds between public ?refresh=1 hits per event (anti-stampede). */
function lorcana_refresh_min_interval_seconds() {
    return 8;
}

function lorcana_refresh_rate_file($eventId) {
    return LORCANA_CACHE_ROOT . '/cache_' . (int)$eventId . '.refresh_at';
}

/**
 * Returns true if a forced refresh is allowed now; records the attempt when allowed.
 */
function lorcana_allow_forced_refresh($eventId, $bypass = false) {
    $eventId = (int)$eventId;
    if ($eventId <= 0) {
        return false;
    }
    if ($bypass) {
        @file_put_contents(lorcana_refresh_rate_file($eventId), (string)time(), LOCK_EX);
        return true;
    }
    $path = lorcana_refresh_rate_file($eventId);
    $last = is_file($path) ? (int)trim((string)@file_get_contents($path)) : 0;
    $min = lorcana_refresh_min_interval_seconds();
    if ($last > 0 && (time() - $last) < $min) {
        return false;
    }
    @file_put_contents($path, (string)time(), LOCK_EX);
    return true;
}
