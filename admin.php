<?php
/**
 * Panel admina — hasło sesyjne, multi-turniej (DLC MAIN1/MAIN2/CCQ), algorytm predykcji.
 * Hasło weryfikowane przez bcrypt (env / admin_pw.hash); nie ma plaintextu w JS.
 */
declare(strict_types=1);

require_once __DIR__ . '/lib/playhub_cache.php';
require_once __DIR__ . '/lib/site_config.php';
require_once __DIR__ . '/lib/worlds_hub.php';

$adminHttps = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
    || ((int)($_SERVER['SERVER_PORT'] ?? 0) === 443)
    || (isset($_SERVER['HTTP_X_FORWARDED_PROTO']) && strtolower((string)$_SERVER['HTTP_X_FORWARDED_PROTO']) === 'https');

session_set_cookie_params([
    'lifetime' => 0,
    'path' => '/',
    'secure' => $adminHttps,
    'httponly' => true,
    'samesite' => 'Lax',
]);
session_start();

header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: SAMEORIGIN');
header('Cache-Control: no-store');

function admin_is_logged_in(): bool {
    return !empty($_SESSION['lorcana_admin_ok']) && $_SESSION['lorcana_admin_ok'] === true;
}

function admin_csrf_token(): string {
    if (empty($_SESSION['csrf']) || !is_string($_SESSION['csrf'])) {
        $_SESSION['csrf'] = bin2hex(random_bytes(32));
    }
    return $_SESSION['csrf'];
}

function admin_require_csrf(): void {
    $token = (string)($_POST['csrf'] ?? '');
    $session = (string)($_SESSION['csrf'] ?? '');
    if ($token === '' || $session === '' || !hash_equals($session, $token)) {
        http_response_code(403);
        exit('CSRF validation failed');
    }
}

function admin_require_post(): void {
    if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'POST') {
        http_response_code(405);
        exit('Method Not Allowed');
    }
}

/**
 * Parse tournaments[] from POST (parallel arrays).
 * @return list<array>
 */
function admin_parse_tournaments_from_post(): array {
    $ids = $_POST['t_id'] ?? [];
    $eventIds = $_POST['t_eventId'] ?? [];
    $names = $_POST['t_name'] ?? [];
    $modes = $_POST['t_mode'] ?? [];
    $cutSizes = $_POST['t_cutSize'] ?? [];
    $cutRules = $_POST['t_cutRule'] ?? [];
    $swissList = $_POST['t_swissRounds'] ?? [];
    $sources = $_POST['t_source'] ?? [];
    $meleeUrls = $_POST['t_meleeUrl'] ?? [];
    $worldsRoles = $_POST['t_worldsRole'] ?? [];

    if (!is_array($ids)) {
        $ids = [];
    }
    $n = count($ids);
    $out = [];
    for ($i = 0; $i < $n; $i++) {
        $source = lorcana_normalize_data_source($sources[$i] ?? 'playhub');
        $meleeUrl = trim((string)($meleeUrls[$i] ?? ''));
        $eidRaw = trim((string)($eventIds[$i] ?? ''));
        $eid = (int)preg_replace('/\D+/', '', $eidRaw);
        if ($source === 'melee') {
            $fromUrl = lorcana_parse_melee_tournament_id($meleeUrl !== '' ? $meleeUrl : $eidRaw);
            if ($fromUrl > 0) {
                $eid = $fromUrl;
            }
            if ($meleeUrl === '' && $eid > 0) {
                $meleeUrl = 'https://melee.gg/Tournament/View/' . $eid;
            }
        }
        if ($eid <= 0) {
            continue;
        }
        $swissRaw = trim((string)($swissList[$i] ?? ''));
        $mode = (string)($modes[$i] ?? 'custom');
        $cutRule = (string)($cutRules[$i] ?? 'hard');
        // Melee Cyberpunk: Soft EUC / DLC MAIN1 chips stay Lorcana-only.
        if ($source === 'melee') {
            if (lorcana_normalize_prize_mode($mode) === 'MAIN1') {
                $mode = 'custom';
            }
            if ($cutRule === 'soft') {
                $cutRule = 'hard';
            }
        }
        require_once __DIR__ . '/lib/worlds_hub.php';
        $worldsRole = lorcana_normalize_worlds_role($worldsRoles[$i] ?? null);
        $out[] = [
            'id' => (string)($ids[$i] ?? ''),
            'eventId' => $eid,
            'name' => trim((string)($names[$i] ?? '')),
            'mode' => $mode,
            'cutSize' => $cutSizes[$i] ?? 8,
            'cutRule' => $cutRule,
            'swissRounds' => $swissRaw === '' ? null : $swissRaw,
            'source' => $source,
            'meleeUrl' => $meleeUrl !== '' ? $meleeUrl : null,
            'worldsRole' => $worldsRole,
        ];
    }
    return $out;
}

$flash = null;
$error = null;

if (isset($_GET['logout'])) {
    $_SESSION = [];
    if (ini_get('session.use_cookies')) {
        $p = session_get_cookie_params();
        setcookie(session_name(), '', time() - 42000, $p['path'], $p['domain'], $p['secure'], $p['httponly']);
    }
    session_destroy();
    header('Location: admin.php');
    exit;
}

if (isset($_POST['login'])) {
    admin_require_post();
    admin_require_csrf();
    $pw = (string)($_POST['password'] ?? '');
    $hash = lorcana_admin_password_hash();
    if ($hash === '') {
        $error = 'Hasło admina nie jest skonfigurowane (LORCANA_ADMIN_PASSWORD_HASH / admin_pw.hash).';
    } elseif ($pw !== '' && password_verify($pw, $hash)) {
        session_regenerate_id(true);
        $_SESSION['lorcana_admin_ok'] = true;
        $_SESSION['lorcana_admin_at'] = time();
        // Rotate CSRF after privilege change.
        $_SESSION['csrf'] = bin2hex(random_bytes(32));
        header('Location: admin.php');
        exit;
    } else {
        $error = 'Nieprawidłowe hasło.';
    }
}

if (admin_is_logged_in() && isset($_POST['save_config'])) {
    admin_require_post();
    admin_require_csrf();
    $algo = strtolower(trim((string)($_POST['predictionAlgorithm'] ?? 'hybrid')));
    $tournaments = admin_parse_tournaments_from_post();
    $activeTid = trim((string)($_POST['activeTournamentId'] ?? ''));
    $applyModeDefaults = !empty($_POST['applyModeDefaults']);

    if (!in_array($algo, ['montecarlo', 'hybrid', 'exact'], true)) {
        $error = 'Nieznany algorytm.';
    } elseif (count($tournaments) === 0) {
        $error = 'Dodaj przynajmniej jeden turniej (event ID).';
    } else {
        foreach ($tournaments as $t) {
            $swissRaw = $t['swissRounds'];
            if ($swissRaw !== null && $swissRaw !== '' && lorcana_normalize_swiss_rounds($swissRaw) === null) {
                $error = 'Liczba rund Swiss musi być pusta (PlayHub) albo 1–20 (slot: ' . ($t['name'] ?: $t['eventId']) . ').';
                break;
            }
        }
    }

    if ($error === null) {
        if ($applyModeDefaults) {
            foreach ($tournaments as &$t) {
                $defs = lorcana_prize_mode_defaults($t['mode']);
                $t['cutSize'] = $defs['cutSize'];
                $t['cutRule'] = $defs['cutRule'];
            }
            unset($t);
        }
        if ($activeTid === '' || !in_array($activeTid, array_column($tournaments, 'id'), true)) {
            $activeTid = (string)$tournaments[0]['id'];
        }
        // Worlds hub IDs są ustawiane wyłącznie one-click presetem — tu nie kasujemy.
        $existingHub = lorcana_normalize_worlds_hub(
            (lorcana_load_site_config()['worldsHub'] ?? null)
        );
        $saved = lorcana_save_site_config([
            'tournaments' => $tournaments,
            'activeTournamentId' => $activeTid,
            'predictionAlgorithm' => $algo,
            'worldsHub' => $existingHub,
            'updatedBy' => 'admin',
        ]);
        $names = array_map(static function ($t) {
            return ($t['name'] ?: ('#' . $t['eventId'])) . ' [' . $t['mode'] . ']';
        }, $saved['tournaments']);
        $flash = 'Zapisano ' . count($saved['tournaments']) . ' turniej(e). Domyślny: '
            . (string)$saved['activeTournamentId']
            . ' · #' . (int)$saved['activeEventId']
            . ' · algo=' . $algo
            . '. Lista: ' . implode('; ', $names);
    }
}

if (admin_is_logged_in() && isset($_POST['apply_worlds_preset'])) {
    admin_require_post();
    admin_require_csrf();
    // One-click: zawsze oficjalne ID Worlds 2026 — zero ręcznego wpisywania.
    $hub = lorcana_normalize_worlds_hub([
        'enabled' => true,
        'coreEventId' => LORCANA_WORLDS_DEFAULT_CORE,
        'infinityEventId' => LORCANA_WORLDS_DEFAULT_INFINITY,
        'sealedEventId' => LORCANA_WORLDS_DEFAULT_SEALED,
    ]);
    $slots = lorcana_worlds_preset_slots($hub);
    $saved = lorcana_save_site_config([
        'tournaments' => $slots,
        'activeTournamentId' => 't_worlds_core',
        'worldsHub' => $hub,
        'predictionAlgorithm' => 'exact',
        'updatedBy' => 'admin-worlds-preset',
    ]);
    $flash = 'WORLDS 2026 włączony jednym kliknięciem: Core #' . (int)$hub['coreEventId']
        . ' · Infinity #' . (int)$hub['infinityEventId']
        . ' · Sealed #' . (int)$hub['sealedEventId']
        . ' · hub publiczny ON · Can I Tie: exact.';
}

if (admin_is_logged_in() && isset($_POST['force_refresh'])) {
    admin_require_post();
    admin_require_csrf();
    $cfg = lorcana_load_site_config();
    $refreshId = (int)preg_replace('/\D+/', '', (string)($_POST['refreshEventId'] ?? ''));
    if ($refreshId <= 0) {
        $refreshId = (int)$cfg['activeEventId'];
    }
    require_once __DIR__ . '/lib/playhub_fetch.php';
    $authToken = lorcana_load_auth_token();
    lorcana_allow_forced_refresh($refreshId, true);
    lorcana_raise_fetch_time_limit();
    $refreshed = lorcana_refresh_event_cache($refreshId, [
        'force' => true,
        'blocking' => true,
        'allowLocalSslFallback' => true,
        'authToken' => $authToken,
    ]);
    if (!empty($refreshed['ok'])) {
        $flash = 'Wymuszono odświeżenie cache dla #' . $refreshId . '.';
    } else {
        $error = 'Odświeżenie nieudane: ' . (string)($refreshed['error'] ?? 'nieznany błąd');
    }
}

// Archiwum: krok dogrywania starego turnieju albo lista dużych DLC. Woła to skrypt z karty „Archiwum turniejów”.
if (admin_is_logged_in() && isset($_POST['archive_action'])) {
    admin_require_post();
    admin_require_csrf();
    session_write_close(); // pobieranie trwa, a sesja blokowałaby inne karty panelu
    header('Content-Type: application/json; charset=utf-8');
    require_once __DIR__ . '/lib/playhub_fetch.php';
    require_once __DIR__ . '/lib/archive.php';
    $local = lorcana_is_loopback_request();
    if ($_POST['archive_action'] === 'find') {
        lorcana_raise_fetch_time_limit();
        echo json_encode(['ok' => true, 'events' => lorcana_archive_find_dlc($local)], JSON_UNESCAPED_UNICODE);
        exit;
    }
    $archiveId = lorcana_archive_parse_ref($_POST['ref'] ?? '');
    echo json_encode($archiveId > 0
        ? lorcana_archive_import_step($archiveId, lorcana_load_auth_token(), $local)
        : ['ok' => false, 'error' => 'To nie jest numer ani link turnieju.'], JSON_UNESCAPED_UNICODE);
    exit;
}

$cfg = lorcana_load_site_config();
$wh = lorcana_normalize_worlds_hub($cfg['worldsHub'] ?? null);
$cacheStatuses = [];
if (admin_is_logged_in()) {
    foreach ($cfg['tournaments'] as $t) {
        $eid = (int)$t['eventId'];
        $cached = lorcana_read_cache($eid);
        $ttl = is_array($cached['data']) ? lorcana_cache_ttl_seconds($cached['data']) : null;
        $cacheStatuses[$eid] = [
            'exists' => $cached['exists'],
            'ageSeconds' => $cached['age'],
            'ttlSeconds' => $ttl,
            'fresh' => $cached['exists'] && $ttl !== null && $cached['age'] !== null && $cached['age'] < $ttl,
            'playerCount' => is_array($cached['data']) ? ($cached['data']['playerCount'] ?? null) : null,
            'displayStatus' => is_array($cached['data']) ? ($cached['data']['displayStatus'] ?? null) : null,
            'activeRound' => is_array($cached['data']) ? ($cached['data']['activeRound'] ?? null) : null,
            'totalRounds' => is_array($cached['data']) ? ($cached['data']['totalRounds'] ?? null) : null,
        ];
    }
}

?><!DOCTYPE html>
<html lang="pl">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Admin — Analityka karciana by Crusty</title>
    <style>
        :root {
            --bg: #0b1220;
            --panel: #121a2b;
            --line: #243049;
            --text: #e8eef8;
            --mute: #94a3b8;
            --gold: #e8c547;
            --ok: #34d399;
            --bad: #f87171;
        }
        * { box-sizing: border-box; }
        body {
            margin: 0;
            font-family: "Segoe UI", Tahoma, sans-serif;
            background: radial-gradient(1200px 600px at 20% -10%, #1a2744, var(--bg));
            color: var(--text);
            min-height: 100vh;
            padding: 24px 16px 48px;
        }
        .wrap { max-width: 920px; margin: 0 auto; }
        h1 { font-size: 1.45rem; margin: 0 0 6px; }
        h2 { font-size: 1.05rem; margin: 0 0 10px; }
        .sub { color: var(--mute); margin: 0 0 22px; font-size: 0.95rem; }
        .card {
            background: var(--panel);
            border: 1px solid var(--line);
            border-radius: 12px;
            padding: 20px;
            margin-bottom: 16px;
        }
        label { display: block; font-size: 0.85rem; color: var(--mute); margin-bottom: 6px; }
        input[type="password"], input[type="number"], input[type="text"], select {
            width: 100%;
            padding: 10px 12px;
            border-radius: 8px;
            border: 1px solid var(--line);
            background: #0b1220;
            color: var(--text);
            font-size: 1rem;
            margin-bottom: 14px;
        }
        button, .btn {
            display: inline-block;
            border: 0;
            border-radius: 8px;
            padding: 10px 16px;
            background: var(--gold);
            color: #111;
            font-weight: 700;
            cursor: pointer;
            text-decoration: none;
            font-size: 0.95rem;
        }
        button.secondary { background: #243049; color: var(--text); margin-left: 8px; }
        button.danger { background: #7f1d1d; color: #fecaca; }
        .flash { background: rgba(52,211,153,.12); border: 1px solid rgba(52,211,153,.35); color: var(--ok); padding: 10px 12px; border-radius: 8px; margin-bottom: 14px; }
        .err { background: rgba(248,113,113,.12); border: 1px solid rgba(248,113,113,.35); color: var(--bad); padding: 10px 12px; border-radius: 8px; margin-bottom: 14px; }
        .meta { font-size: 0.85rem; color: var(--mute); line-height: 1.5; }
        .meta strong { color: var(--text); }
        .topnav { display: flex; justify-content: space-between; align-items: center; margin-bottom: 18px; gap: 12px; flex-wrap: wrap; }
        .topnav a { color: var(--gold); }
        code { background: #0b1220; padding: 2px 6px; border-radius: 4px; }
        .slot {
            border: 1px solid var(--line);
            border-radius: 10px;
            padding: 14px;
            margin-bottom: 12px;
            background: #0e1626;
        }
        .slot-head {
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 10px;
            margin-bottom: 10px;
            flex-wrap: wrap;
        }
        .slot-grid {
            display: grid;
            grid-template-columns: 1fr;
            gap: 0 12px;
        }
        @media (min-width: 720px) {
            .slot-grid { grid-template-columns: 1fr 1fr; }
        }
        .slot-grid .full { grid-column: 1 / -1; }
        .check-row {
            display: flex;
            align-items: center;
            gap: 8px;
            margin-bottom: 10px;
            color: var(--text);
            font-size: 0.95rem;
        }
        .check-row input { width: auto; margin: 0; }
        .slot-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
        .pill {
            display: inline-block;
            padding: 2px 8px;
            border-radius: 999px;
            font-size: 12px;
            background: #243049;
            color: var(--gold);
        }
    </style>
</head>
<body>
<div class="wrap">
    <div class="topnav">
        <div>
            <h1>Panel admina</h1>
            <p class="sub">Analityka karciana by Crusty — multi-turniej (DLC MAIN1 / MAIN2 / CCQ / Melee)</p>
        </div>
        <div>
            <a href="index.html">← Strona publiczna</a>
            <?php if (admin_is_logged_in()): ?>
                · <a href="admin.php?logout=1">Wyloguj</a>
            <?php endif; ?>
        </div>
    </div>

    <?php if ($flash): ?><div class="flash"><?= htmlspecialchars($flash, ENT_QUOTES, 'UTF-8') ?></div><?php endif; ?>
    <?php if ($error): ?><div class="err"><?= htmlspecialchars($error, ENT_QUOTES, 'UTF-8') ?></div><?php endif; ?>

    <?php if (!admin_is_logged_in()): ?>
        <div class="card">
            <form method="post" autocomplete="current-password">
                <input type="hidden" name="csrf" value="<?= htmlspecialchars(admin_csrf_token(), ENT_QUOTES, 'UTF-8') ?>">
                <label for="password">Hasło</label>
                <input type="password" id="password" name="password" required autofocus>
                <button type="submit" name="login" value="1">Zaloguj</button>
            </form>
            <p class="meta" style="margin-top:14px;">Sesja PHP — hasło nie trafia do publicznego JS.</p>
        </div>
    <?php else: ?>
        <?php
        $worldsDefaults = lorcana_worlds_hub_defaults();
        $worldsLive = !empty($wh['enabled'])
            && (int)$wh['coreEventId'] === (int)LORCANA_WORLDS_DEFAULT_CORE
            && (int)$wh['infinityEventId'] === (int)LORCANA_WORLDS_DEFAULT_INFINITY
            && (int)$wh['sealedEventId'] === (int)LORCANA_WORLDS_DEFAULT_SEALED;
        ?>
        <form method="post" class="card" style="border:1px solid rgba(212,160,23,.35);background:linear-gradient(135deg,rgba(212,160,23,.12),rgba(0,0,0,.22));" onsubmit="return confirm('Włączyć Worlds 2026 jednym kliknięciem?\n\nZastąpi listę turniejów 3 slotami (Core / Infinity / Sealed), włączy publiczny hub i Can I Tie (exact).\nID są wbudowane — nic nie wpisujesz.');">
            <input type="hidden" name="csrf" value="<?= htmlspecialchars(admin_csrf_token(), ENT_QUOTES, 'UTF-8') ?>">
            <h2 style="margin-top:0;">Worlds 2026 — jeden klik</h2>
            <p class="meta" style="margin-top:0;">
                Ustawia tryb <strong>WORLDS</strong>, publiczny hub i 3 eventy RPH bez wpisywania ID:
                Core <code>#<?= (int)$worldsDefaults['coreEventId'] ?></code>,
                Infinity <code>#<?= (int)$worldsDefaults['infinityEventId'] ?></code>,
                Sealed <code>#<?= (int)$worldsDefaults['sealedEventId'] ?></code>.
            </p>
            <?php if ($worldsLive): ?>
                <p class="flash" style="margin:10px 0;">Hub Worlds jest już aktywny na tych ID.</p>
            <?php elseif (!empty($wh['enabled'])): ?>
                <p class="meta">Hub włączony, ale ID różnią się od oficjalnych — klik nadpisze domyślnymi Worlds 2026.</p>
            <?php endif; ?>
            <button type="submit" name="apply_worlds_preset" value="1" style="font-size:16px;padding:12px 18px;">
                <?= $worldsLive ? 'Odśwież preset WORLDS (1 klik)' : 'Włącz Worlds 2026 (1 klik)' ?>
            </button>
            <p class="meta" style="margin-bottom:0;">Zastępuje listę slotów poniżej. Potem odśwież cache trzech eventów w sekcji Cache.</p>
        </form>

        <form method="post" id="adminConfigForm">
            <input type="hidden" name="csrf" value="<?= htmlspecialchars(admin_csrf_token(), ENT_QUOTES, 'UTF-8') ?>">
            <div class="card">
                <h2>Turnieje weekendu</h2>
                <p class="meta" style="margin-top:0;">
                    Dodaj kilka eventów naraz (np. <strong>DLC MAIN1</strong>, <strong>DLC MAIN2</strong>, <strong>CCQ Infinity</strong>, albo <strong>Melee Cyberpunk</strong>).
                    Publiczna strona przełącza je zakładkami — każdy event ma własny cache (<code>cache_{id}.json</code>).
                    <strong>Źródło danych</strong>: PlayHub (Lorcana) albo Melee.gg (Cyberpunk / inne). Przy Melee podaj ID turnieju lub URL
                    (<code>https://melee.gg/Tournament/View/496782</code>). Soft EUC / chipy DLC MAIN1 zostają tylko dla Lorcany MAIN1 —
                    Melee wymusza hard cut (jak „inne” turnieje).
                </p>

                <div id="tournamentSlots">
                    <?php foreach ($cfg['tournaments'] as $idx => $t): ?>
                        <div class="slot" data-slot>
                            <div class="slot-head">
                                <label class="check-row" style="margin:0;">
                                    <input type="radio" name="activeTournamentId" value="<?= htmlspecialchars((string)$t['id'], ENT_QUOTES, 'UTF-8') ?>"
                                        <?= $cfg['activeTournamentId'] === $t['id'] ? 'checked' : '' ?>>
                                    Domyślny na wejściu
                                </label>
                                <div class="slot-actions">
                                    <span class="pill"><?= htmlspecialchars((string)$t['mode'], ENT_QUOTES, 'UTF-8') ?></span>
                                    <button type="button" class="secondary danger" data-remove-slot>Usuń</button>
                                </div>
                            </div>
                            <input type="hidden" name="t_id[]" value="<?= htmlspecialchars((string)$t['id'], ENT_QUOTES, 'UTF-8') ?>">
                            <?php $slotSource = lorcana_normalize_data_source($t['source'] ?? 'playhub'); ?>
                            <div class="slot-grid">
                                <div>
                                    <label>Nazwa (publiczna)</label>
                                    <input type="text" name="t_name[]" maxlength="80"
                                           value="<?= htmlspecialchars((string)$t['name'], ENT_QUOTES, 'UTF-8') ?>"
                                           placeholder="np. DLC London MAIN1">
                                </div>
                                <div>
                                    <label>Źródło danych</label>
                                    <select name="t_source[]" data-source-select>
                                        <option value="playhub" <?= $slotSource === 'playhub' ? 'selected' : '' ?>>PlayHub (Lorcana)</option>
                                        <option value="melee" <?= $slotSource === 'melee' ? 'selected' : '' ?>>Melee.gg (Cyberpunk…)</option>
                                    </select>
                                </div>
                                <div>
                                    <label data-event-id-label><?= $slotSource === 'melee' ? 'Melee tournament ID' : 'PlayHub event ID' ?></label>
                                    <input type="number" name="t_eventId[]" min="1" max="999999999" required inputmode="numeric"
                                           value="<?= (int)$t['eventId'] ?>" data-event-id>
                                </div>
                                <div data-melee-url-wrap style="<?= $slotSource === 'melee' ? '' : 'display:none' ?>">
                                    <label>Melee URL (opcjonalnie)</label>
                                    <input type="url" name="t_meleeUrl[]" maxlength="240"
                                           value="<?= htmlspecialchars((string)($t['meleeUrl'] ?? ''), ENT_QUOTES, 'UTF-8') ?>"
                                           placeholder="https://melee.gg/Tournament/View/496782" data-melee-url>
                                </div>
                                <div>
                                    <label>Tryb nagród / cut</label>
                                    <select name="t_mode[]" data-mode-select>
                                        <?php
                                        $modes = [
                                            'MAIN1' => 'DLC MAIN1 (soft EUC Top32+ties)',
                                            'MAIN2' => 'DLC MAIN2 (hard Top8 invite)',
                                            'CCQ' => 'CCQ / Infinity',
                                            'WORLDS' => 'WORLDS 2026 (hard Top8 · 11 Swiss)',
                                            'custom' => 'Własny (ręczny cut)',
                                        ];
                                        foreach ($modes as $val => $label):
                                        ?>
                                            <option value="<?= $val ?>" <?= $t['mode'] === $val ? 'selected' : '' ?>><?= $label ?></option>
                                        <?php endforeach; ?>
                                    </select>
                                </div>
                                <div>
                                    <label>Rola Worlds</label>
                                    <?php $wr = (string)($t['worldsRole'] ?? ''); ?>
                                    <select name="t_worldsRole[]" data-worlds-role>
                                        <option value="" <?= $wr === '' ? 'selected' : '' ?>>—</option>
                                        <option value="core" <?= $wr === 'core' ? 'selected' : '' ?>>Core (live)</option>
                                        <option value="infinity" <?= $wr === 'infinity' ? 'selected' : '' ?>>Infinity (listy)</option>
                                        <option value="sealed" <?= $wr === 'sealed' ? 'selected' : '' ?>>Sealed (listy)</option>
                                    </select>
                                </div>
                                <div>
                                    <label>Top Cut — miejsce</label>
                                    <input type="number" name="t_cutSize[]" min="2" max="256" required inputmode="numeric"
                                           value="<?= (int)$t['cutSize'] ?>" data-cut-size>
                                </div>
                                <div>
                                    <label>Typ Top Cut</label>
                                    <select name="t_cutRule[]" data-cut-rule>
                                        <option value="soft" <?= $t['cutRule'] === 'soft' ? 'selected' : '' ?>>Miękki (Top X + remisy pkt)</option>
                                        <option value="hard" <?= $t['cutRule'] === 'hard' ? 'selected' : '' ?>>Twardy (ścisłe Top X / TB)</option>
                                    </select>
                                </div>
                                <div>
                                    <label>Rundy Swiss (puste = auto)</label>
                                    <input type="number" name="t_swissRounds[]" min="1" max="20" inputmode="numeric"
                                           value="<?= $t['swissRounds'] === null ? '' : (int)$t['swissRounds'] ?>"
                                           placeholder="Auto">
                                </div>
                            </div>
                        </div>
                    <?php endforeach; ?>
                </div>

                <?php if (!empty($wh['enabled'])): ?>
                    <p class="meta" style="margin:12px 0;padding:10px 12px;border-radius:10px;background:rgba(212,160,23,.08);border:1px solid rgba(212,160,23,.2);">
                        Hub Worlds ON · Core #<?= (int)$wh['coreEventId'] ?>
                        · Infinity #<?= (int)$wh['infinityEventId'] ?>
                        · Sealed #<?= (int)$wh['sealedEventId'] ?>
                        · zmiana tylko przez przycisk <strong>jeden klik</strong> powyżej (bez ręcznych ID).
                    </p>
                <?php endif; ?>

                <div class="slot-actions" style="margin-bottom:14px;">
                    <button type="button" class="secondary" id="addTournamentSlot">+ Dodaj turniej</button>
                    <label class="check-row" style="margin:0;">
                        <input type="checkbox" name="applyModeDefaults" value="1">
                        Przy zapisie nadpisz cut wartościami trybu (MAIN1→32 soft, MAIN2→8 hard, WORLDS→8 hard…)
                    </label>
                </div>

                <label for="predictionAlgorithm">Algorytm Can I Tie / strategii</label>
                <select id="predictionAlgorithm" name="predictionAlgorithm">
                    <option value="hybrid" <?= $cfg['predictionAlgorithm'] === 'hybrid' ? 'selected' : '' ?>>hybrid (domyślny) — exact na ostatniej rundzie, MC inaczej</option>
                    <option value="montecarlo" <?= $cfg['predictionAlgorithm'] === 'montecarlo' ? 'selected' : '' ?>>montecarlo — zawsze Monte Carlo</option>
                    <option value="exact" <?= $cfg['predictionAlgorithm'] === 'exact' ? 'selected' : '' ?>>exact — enumeracja gdy mała przestrzeń, inaczej MC</option>
                </select>

                <button type="submit" name="save_config" value="1">Zapisz konfigurację</button>
                <?php if (!empty($cfg['updatedAt'])): ?>
                    <p class="meta" style="margin-top:12px;">Ostatnia zmiana: <strong><?= htmlspecialchars((string)$cfg['updatedAt'], ENT_QUOTES, 'UTF-8') ?></strong></p>
                <?php endif; ?>
            </div>
        </form>

        <div class="card">
            <h2>Cache / poller (per event)</h2>
            <?php foreach ($cfg['tournaments'] as $t):
                $st = $cacheStatuses[(int)$t['eventId']] ?? null;
                ?>
                <p class="meta">
                    <strong><?= htmlspecialchars((string)$t['name'], ENT_QUOTES, 'UTF-8') ?></strong>
                    · #<?= (int)$t['eventId'] ?>
                    · <?= htmlspecialchars(lorcana_normalize_data_source($t['source'] ?? 'playhub'), ENT_QUOTES, 'UTF-8') ?>
                    · <?= htmlspecialchars((string)$t['mode'], ENT_QUOTES, 'UTF-8') ?>
                    <?php if ($st): ?>
                        · Cache: <strong><?= $st['exists'] ? ($st['fresh'] ? 'HIT' : 'STALE') : 'BRAK' ?></strong>
                        <?php if ($st['ageSeconds'] !== null): ?>
                            (<?= (int)$st['ageSeconds'] ?>s<?php if ($st['ttlSeconds']): ?> / TTL <?= (int)$st['ttlSeconds'] ?>s<?php endif; ?>)
                        <?php endif; ?>
                        <?php if ($st['playerCount'] !== null): ?>
                            · graczy <?= (int)$st['playerCount'] ?>
                            · runda <?= htmlspecialchars((string)($st['activeRound'] ?? '?'), ENT_QUOTES, 'UTF-8') ?>
                            / <?= htmlspecialchars((string)($st['totalRounds'] ?? '?'), ENT_QUOTES, 'UTF-8') ?>
                        <?php endif; ?>
                    <?php endif; ?>
                </p>
                <form method="post" style="margin:0 0 14px;">
                    <input type="hidden" name="csrf" value="<?= htmlspecialchars(admin_csrf_token(), ENT_QUOTES, 'UTF-8') ?>">
                    <input type="hidden" name="refreshEventId" value="<?= (int)$t['eventId'] ?>">
                    <button type="submit" name="force_refresh" value="1" class="secondary">Odśwież cache #<?= (int)$t['eventId'] ?></button>
                </form>
            <?php endforeach; ?>
            <p class="meta">
                Poller: <code>refresh_cache.php</code> śledzi wszystkie eventy z listy.
                Publiczne <code>?refresh=1</code> limitowane ~8&nbsp;s / event — przełączanie zakładek NIE wali w PlayHub, bierze osobny cache.
            </p>
        </div>

        <div class="card" id="archiveCard" data-csrf="<?= htmlspecialchars(admin_csrf_token(), ENT_QUOTES, 'UTF-8') ?>">
            <h2>Archiwum turniejów</h2>
            <p class="meta" style="margin-top:0;">
                Turnieje z listy powyżej zapisują się w <a href="history.html" style="color:var(--gold)">historii</a> same. Tu dograsz starsze.
                Kolory talii Play Hub podaje od listopada 2026, więc wcześniejsze turnieje mają wyniki bez mety.
            </p>
            <label for="archiveRefs">Numery albo linki, po jednym w linii</label>
            <textarea id="archiveRefs" rows="6" style="width:100%;padding:10px 12px;border-radius:8px;border:1px solid var(--line);background:#0b1220;color:var(--text);font:inherit;margin-bottom:14px;" placeholder="1254364&#10;https://melee.gg/Tournament/View/530829"></textarea>
            <div class="slot-actions">
                <button type="button" id="archiveStart">Dograj do archiwum</button>
                <button type="button" class="secondary" id="archiveFind">Wpisz duże DLC z Play Hub</button>
            </div>
            <p class="meta">Duże DLC to kilka minut. Nie zamykaj karty, a przerwane dogrywanie ruszy dalej od miejsca, w którym stanęło.</p>
            <div id="archiveLog" class="meta" aria-live="polite"></div>
        </div>
        <script>
        (function () {
            const card = document.getElementById('archiveCard');
            const refs = document.getElementById('archiveRefs');
            const log = document.getElementById('archiveLog');
            const start = document.getElementById('archiveStart');
            const find = document.getElementById('archiveFind');
            const line = () => log.appendChild(document.createElement('p'));
            const busy = (on) => { start.disabled = find.disabled = on; };
            async function post(fields) {
                const body = new FormData();
                body.set('csrf', card.dataset.csrf);
                for (const [k, v] of Object.entries(fields)) body.set(k, v);
                const res = await fetch('admin.php', { method: 'POST', body });
                try { return await res.json(); } catch (e) { return { ok: false, retry: true, error: 'Serwer przerwał pracę (HTTP ' + res.status + ').' }; }
            }
            find.addEventListener('click', async () => {
                busy(true);
                const p = line();
                p.textContent = 'Szukam w Play Hub…';
                const r = await post({ archive_action: 'find' }).catch((e) => ({ error: e.message }));
                const events = r.events || [];
                refs.value = events.map((e) => e.id + '  ' + e.date + ' ' + e.name + ' (' + e.players + ')').join('\n');
                p.textContent = events.length ? 'Znalezione: ' + events.length + '. Usuń linie, których nie chcesz.' : 'Nic nie znalazłem. ' + (r.error || '');
                busy(false);
            });
            start.addEventListener('click', async () => {
                busy(true);
                for (const row of refs.value.split('\n').map((s) => s.trim()).filter(Boolean)) {
                    const ref = row.split(/\s+/)[0];
                    const p = line();
                    p.textContent = ref + ': pobieram…';
                    for (let fails = 0; ;) {
                        const r = await post({ archive_action: 'import', ref }).catch((e) => ({ ok: false, retry: true, error: e.message }));
                        if (r.ok) p.textContent = r.name + ': ' + r.rounds + ' z ' + (r.rounds + r.missing) + ' rund' + (r.done ? ', gotowe' : '…');
                        if (r.ok && r.done) break;
                        if (r.ok && !r.stuck) { fails = 0; continue; }
                        if (++fails >= 3 || (!r.ok && !r.retry)) { p.textContent += ' ' + (r.error || 'Play Hub nie oddaje reszty rund. Spróbuj później.'); break; }
                    }
                }
                busy(false);
            });
        })();
        </script>

        <template id="tournamentSlotTemplate">
            <div class="slot" data-slot>
                <div class="slot-head">
                    <label class="check-row" style="margin:0;">
                        <input type="radio" name="activeTournamentId" value="">
                        Domyślny na wejściu
                    </label>
                    <div class="slot-actions">
                        <span class="pill">nowy</span>
                        <button type="button" class="secondary danger" data-remove-slot>Usuń</button>
                    </div>
                </div>
                <input type="hidden" name="t_id[]" value="">
                <div class="slot-grid">
                    <div>
                        <label>Nazwa (publiczna)</label>
                        <input type="text" name="t_name[]" maxlength="80" placeholder="np. DLC MAIN2" value="">
                    </div>
                    <div>
                        <label>Źródło danych</label>
                        <select name="t_source[]" data-source-select>
                            <option value="playhub" selected>PlayHub (Lorcana)</option>
                            <option value="melee">Melee.gg (Cyberpunk…)</option>
                        </select>
                    </div>
                    <div>
                        <label data-event-id-label>PlayHub event ID</label>
                        <input type="number" name="t_eventId[]" min="1" max="999999999" required inputmode="numeric" value="" data-event-id>
                    </div>
                    <div data-melee-url-wrap style="display:none">
                        <label>Melee URL (opcjonalnie)</label>
                        <input type="url" name="t_meleeUrl[]" maxlength="240" value=""
                               placeholder="https://melee.gg/Tournament/View/496782" data-melee-url>
                    </div>
                    <div>
                        <label>Tryb nagród / cut</label>
                        <select name="t_mode[]" data-mode-select>
                            <option value="MAIN1">DLC MAIN1 (soft EUC Top32+ties)</option>
                            <option value="MAIN2" selected>DLC MAIN2 (hard Top8 invite)</option>
                            <option value="CCQ">CCQ / Infinity</option>
                            <option value="WORLDS">WORLDS 2026 (hard Top8 · 11 Swiss)</option>
                            <option value="custom">Własny (ręczny cut)</option>
                        </select>
                    </div>
                    <div>
                        <label>Rola Worlds</label>
                        <select name="t_worldsRole[]" data-worlds-role>
                            <option value="" selected>—</option>
                            <option value="core">Core (live)</option>
                            <option value="infinity">Infinity (listy)</option>
                            <option value="sealed">Sealed (listy)</option>
                        </select>
                    </div>
                    <div>
                        <label>Top Cut — miejsce</label>
                        <input type="number" name="t_cutSize[]" min="2" max="256" required inputmode="numeric" value="8" data-cut-size>
                    </div>
                    <div>
                        <label>Typ Top Cut</label>
                        <select name="t_cutRule[]" data-cut-rule>
                            <option value="soft">Miękki (Top X + remisy pkt)</option>
                            <option value="hard" selected>Twardy (ścisłe Top X / TB)</option>
                        </select>
                    </div>
                    <div>
                        <label>Rundy Swiss (puste = auto)</label>
                        <input type="number" name="t_swissRounds[]" min="1" max="20" inputmode="numeric" value="" placeholder="Auto">
                    </div>
                </div>
            </div>
        </template>

        <script>
        (function () {
            const MODE_DEFAULTS = {
                // Swiss: MAIN1 8+7=15 then hard T8; MAIN2 8+3=11 no playoffs; Day2 ≥18 after Day1
                // WORLDS: 3 Sealed + 4 Core + 4 Infinity = 11 → hard Top 8
                MAIN1: { cutSize: 32, cutRule: 'soft', swissRounds: 15 },
                MAIN2: { cutSize: 8, cutRule: 'hard', swissRounds: 11 },
                CCQ: { cutSize: 8, cutRule: 'hard', swissRounds: null },
                WORLDS: { cutSize: 8, cutRule: 'hard', swissRounds: 11 },
                custom: { cutSize: 8, cutRule: 'hard', swissRounds: null }
            };
            const host = document.getElementById('tournamentSlots');
            const tpl = document.getElementById('tournamentSlotTemplate');
            const addBtn = document.getElementById('addTournamentSlot');

            function newId() {
                if (window.crypto && crypto.getRandomValues) {
                    const a = new Uint8Array(4);
                    crypto.getRandomValues(a);
                    return 't_' + Array.from(a).map(b => b.toString(16).padStart(2, '0')).join('');
                }
                return 't_' + Math.random().toString(16).slice(2, 10);
            }

            function syncSourceUi(slot) {
                const src = slot.querySelector('[data-source-select]');
                const wrap = slot.querySelector('[data-melee-url-wrap]');
                const label = slot.querySelector('[data-event-id-label]');
                const modeSel = slot.querySelector('[data-mode-select]');
                const cutRule = slot.querySelector('[data-cut-rule]');
                const isMelee = src && src.value === 'melee';
                if (wrap) wrap.style.display = isMelee ? '' : 'none';
                if (label) label.textContent = isMelee ? 'Melee tournament ID' : 'PlayHub event ID';
                if (isMelee) {
                    if (modeSel && modeSel.value === 'MAIN1') modeSel.value = 'custom';
                    if (cutRule) cutRule.value = 'hard';
                }
            }

            function bindSlot(slot) {
                const modeSel = slot.querySelector('[data-mode-select]');
                const cutSize = slot.querySelector('[data-cut-size]');
                const cutRule = slot.querySelector('[data-cut-rule]');
                const sourceSel = slot.querySelector('[data-source-select]');
                const removeBtn = slot.querySelector('[data-remove-slot]');
                if (modeSel) {
                    modeSel.addEventListener('change', () => {
                        const src = sourceSel?.value || 'playhub';
                        if (src === 'melee' && modeSel.value === 'MAIN1') {
                            modeSel.value = 'custom';
                        }
                        const d = MODE_DEFAULTS[modeSel.value] || MODE_DEFAULTS.custom;
                        if (cutSize) cutSize.value = String(d.cutSize);
                        if (cutRule) cutRule.value = src === 'melee' ? 'hard' : d.cutRule;
                        const swiss = slot.querySelector('[name="t_swissRounds[]"]');
                        if (swiss) swiss.value = d.swissRounds == null ? '' : String(d.swissRounds);
                    });
                }
                if (sourceSel) {
                    sourceSel.addEventListener('change', () => syncSourceUi(slot));
                    syncSourceUi(slot);
                }
                if (removeBtn) {
                    removeBtn.addEventListener('click', () => {
                        const slots = host.querySelectorAll('[data-slot]');
                        if (slots.length <= 1) {
                            alert('Zostaw przynajmniej jeden turniej.');
                            return;
                        }
                        const wasChecked = slot.querySelector('input[type=radio]')?.checked;
                        slot.remove();
                        if (wasChecked) {
                            const first = host.querySelector('input[type=radio]');
                            if (first) first.checked = true;
                        }
                    });
                }
            }

            host.querySelectorAll('[data-slot]').forEach(bindSlot);

            addBtn?.addEventListener('click', () => {
                const node = tpl.content.firstElementChild.cloneNode(true);
                const id = newId();
                node.querySelector('input[name="t_id[]"]').value = id;
                const radio = node.querySelector('input[type=radio]');
                radio.value = id;
                host.appendChild(node);
                bindSlot(node);
                node.querySelector('input[name="t_eventId[]"]')?.focus();
            });
        })();
        </script>
    <?php endif; ?>
</div>
</body>
</html>
