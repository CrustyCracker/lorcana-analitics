let trackingInterval = null;
let latestData = null;
let currentSelectedPlayerId = null;
let simulatedResultsCache = new Map();
let lastTieSimMs = null;

/** Batch „optymalna strategia”: 1 klik = paczka 32; kolejny klik = następne 32 (#33–64…). */
const STRATEGY_BATCH_SIZE = 32;
let strategyBatchState = {
    windowIndex: 0,
    eventKey: null,
    standingsKey: null,
    lastGoalKey: null,
    lastPlayerId: null,
    lastNick: null,
    lastWindowStart: 0,
    lastWindowEnd: 0,
    busy: false,
    runId: 0
};

const PAGE_SIZE = 32;
/** Powyżej tego N wyłączamy ciężkie panele UI (bracket); rada TIE działa zawsze. */
const LARGE_EVENT_PLAYER_THRESHOLD = 400;
/** Virtual window LIVE: stała wysokość wiersza + overscan — max DOM rows ≪ N. */
const LIVE_ROW_HEIGHT = 56;
const LIVE_VIEWPORT_ROWS = 16;
const LIVE_OVERSCAN = 6;
const LIVE_MAX_DOM_ROWS = LIVE_VIEWPORT_ROWS + LIVE_OVERSCAN * 2;
let lastProcessFingerprint = null;
let currentPages = {
    pairings: 1,
    official: 1,
    live: 1
};
let cachedPairings = [];
/** Prior pairings result signatures — used to soft-flash newly posted scores. */
let previousPairingsResultSig = new Map();
let freshPairingsKeys = new Set();
let cachedOfficialStandings = [];
let cachedLiveStandings = [];
let cachedFilteredLiveList = [];
let liveVirtScrollTop = 0;
let liveVirtRaf = null;
let liveVirtLastWindowKey = '';
let cachedStandingsMap = new Map();
let cachedCutContext = { cutSize: 4, cutRule: 'hard', activeRound: 1, totalRounds: 1 };
/** Lazy index: playerId → [{round, match}] for OMWP inspector (avoids O(rounds×matches) per open). */
let cachedPlayerMatchIndex = null;
let cachedPlayerMatchIndexEventKey = null;
/** Public page: Top Cut bracket is drawn only after user clicks „Narysuj drabinkę”. */
let bracketDrawnOnDemand = false;

function getTieSimCore() {
    if (typeof LorcanaTieSim !== 'undefined' && LorcanaTieSim) return LorcanaTieSim;
    if (typeof require !== 'undefined') {
        return require('./tie-sim-core.js');
    }
    throw new Error('tie-sim-core.js niedostepny');
}

function getAdaptiveSimCount(playerCount) {
    try {
        return getTieSimCore().getAdaptiveSimCount(playerCount);
    } catch (e) {
        const n = Number(playerCount) || 0;
        if (n > 800) return 100;
        if (n > 200) return 200;
        return 600;
    }
}

/** Web Worker do MC — jedna instancja na sesje */
let tieSimWorker = null;
let tieSimWorkerFailed = false;
let tieSimRequestSeq = 0;
let tieSimActiveRequestId = 0;

/** Shared site config from admin (multi-tournament + algorithm). */
let siteConfig = {
    activeEventId: null,
    activeTournamentId: null,
    tournaments: [],
    predictionAlgorithm: 'hybrid',
    defaultCutSize: 4,
    defaultCutRule: 'hard',
    defaultSwissRounds: null,
    worldsHub: {
        enabled: false,
        coreEventId: 1294131,
        infinityEventId: 1294133,
        sealedEventId: 1298647
    },
    updatedAt: null
};
/** Currently selected public tournament slot (from admin list). */
let activeTournament = null;
const SELECTED_TOURNAMENT_STORAGE_KEY = 'lorcana_selected_tournament_id';

function getPrizeLaddersApi() {
    if (typeof LorcanaPrizeLadders !== 'undefined' && LorcanaPrizeLadders) return LorcanaPrizeLadders;
    if (typeof require !== 'undefined') {
        try { return require('./prize-ladders.js'); } catch (e) { return null; }
    }
    return null;
}
/** In-memory TIE result cache: fingerprint → { result, at } (per browser tab). */
const tieSimResultCache = new Map();
const TIE_SIM_CACHE_MAX = 24;
const TIE_SIM_CACHE_TTL_MS = 45000;
let tieRecalcTimer = null;
/** Staggered poll cadence (~30s + jitter) so ~100 clients don't align. */
const POLL_BASE_MS = 30000;
const POLL_JITTER_MS = 4000;

function getTieSimWorker() {
    if (tieSimWorkerFailed || typeof Worker === 'undefined') return null;
    if (tieSimWorker) return tieSimWorker;
    try {
        tieSimWorker = new Worker('tie-sim-worker.js?v=20261224fixes');
        return tieSimWorker;
    } catch (e) {
        console.warn('Nie udalo sie uruchomic Web Workera TIE — fallback sync.', e);
        tieSimWorkerFailed = true;
        return null;
    }
}

function fingerprintTieContext(ctx) {
    try {
        return JSON.stringify({
            a: ctx.algorithm || 'hybrid',
            t: ctx.targetId,
            o: ctx.opponentId,
            c: ctx.cutSize,
            r: ctx.cutRule,
            cr: ctx.currentRound,
            tr: ctx.totalRounds,
            ml: ctx.matchesLeft,
            tb: ctx.targetBasePts,
            ob: ctx.oppBasePts,
            fa: ctx.fixedAheadCount,
            fin: ctx.isCurrentMatchFinished,
            fd: ctx.fixedMatchDeltas,
            co: ctx.completedRoundOpponents,
            um: ctx.liveUnfinishedMatches,
            sc: ctx.simCount,
            g: ctx.idGoals,
            bp: (ctx.basePlayers || []).map(p => [p.id, p.points, p.baseOmwp, p.gwp, p.ogwp, p.played, p.extN, p.opponents?.length])
        });
    } catch (e) {
        return null;
    }
}

function getCachedTieSimResult(fp) {
    if (!fp) return null;
    const hit = tieSimResultCache.get(fp);
    if (!hit) return null;
    if ((Date.now() - hit.at) > TIE_SIM_CACHE_TTL_MS) {
        tieSimResultCache.delete(fp);
        return null;
    }
    return hit.result;
}

function putCachedTieSimResult(fp, result) {
    if (!fp || !result) return;
    tieSimResultCache.set(fp, { result, at: Date.now() });
    while (tieSimResultCache.size > TIE_SIM_CACHE_MAX) {
        const oldest = tieSimResultCache.keys().next().value;
        tieSimResultCache.delete(oldest);
    }
}

function runTieSimulationAsync(input) {
    return new Promise((resolve, reject) => {
        const fp = fingerprintTieContext(input);
        const cached = getCachedTieSimResult(fp);
        if (cached) {
            const requestId = ++tieSimRequestSeq;
            tieSimActiveRequestId = requestId;
            resolve(Object.assign({}, cached, { fromCache: true }));
            return;
        }
        const requestId = ++tieSimRequestSeq;
        tieSimActiveRequestId = requestId;
        const worker = getTieSimWorker();
        if (!worker) {
            try {
                const result = getTieSimCore().executePreparedTieSimulation(input);
                putCachedTieSimResult(fp, result);
                resolve(result);
            } catch (err) {
                reject(err);
            }
            return;
        }
        const onMsg = (event) => {
            const msg = event.data || {};
            if (msg.requestId !== requestId) return;
            worker.removeEventListener('message', onMsg);
            worker.removeEventListener('error', onErr);
            if (msg.error) reject(new Error(msg.error));
            else {
                putCachedTieSimResult(fp, msg.result);
                resolve(msg.result);
            }
        };
        const onErr = () => {
            worker.removeEventListener('message', onMsg);
            worker.removeEventListener('error', onErr);
            tieSimWorkerFailed = true;
            try { worker.terminate(); } catch (e) {}
            tieSimWorker = null;
            try {
                const result = getTieSimCore().executePreparedTieSimulation(input);
                putCachedTieSimResult(fp, result);
                resolve(result);
            } catch (fallbackErr) {
                reject(fallbackErr);
            }
        };
        worker.addEventListener('message', onMsg);
        worker.addEventListener('error', onErr);
        worker.postMessage({ requestId, input });
    });
}

function updateActiveEventDisplay(eventId, algo) {
    if (typeof document === 'undefined') return;
    const el = document.getElementById('activeEventDisplay');
    if (!el) return;
    const id = String(eventId || '').replace(/\D/g, '') || '—';
    const algorithm = algo || siteConfig.predictionAlgorithm || 'hybrid';
    const t = activeTournament || findTournamentByEventId(id);
    const name = t?.name ? String(t.name) : null;
    const mode = t?.mode ? String(t.mode) : null;
    const bits = [];
    if (name) bits.push(name);
    bits.push(`#${id}`);
    if (mode) bits.push(mode);
    bits.push(`algo: ${algorithm}`);
    el.textContent = bits.join(' · ');
}

function findTournamentById(tid) {
    const id = String(tid || '');
    return (siteConfig.tournaments || []).find((t) => String(t.id) === id) || null;
}

function findTournamentByEventId(eventId) {
    const id = String(eventId || '').replace(/\D/g, '');
    if (!id) return null;
    return (siteConfig.tournaments || []).find((t) => String(t.eventId) === id) || null;
}

function getActiveTournamentMode() {
    // Melee slots never use Lorcana DLC MAIN1 soft-EUC / prize ladders.
    if (String(activeTournament?.source || '').toLowerCase() === 'melee') {
        const api = getPrizeLaddersApi();
        const mode = activeTournament?.mode || 'custom';
        const normalized = api ? api.normalizeMode(mode) : String(mode || 'custom').toUpperCase();
        return normalized === 'MAIN1' ? 'custom' : normalized;
    }
    const api = getPrizeLaddersApi();
    const mode = activeTournament?.mode || 'custom';
    return api ? api.normalizeMode(mode) : String(mode || 'custom').toUpperCase();
}

function persistSelectedTournamentId(tid) {
    try {
        if (tid) localStorage.setItem(SELECTED_TOURNAMENT_STORAGE_KEY, String(tid));
    } catch (e) {}
}

function readStoredTournamentId() {
    try { return localStorage.getItem(SELECTED_TOURNAMENT_STORAGE_KEY); } catch (e) { return null; }
}

/**
 * Apply a tournament slot: event id + cut defaults (unless local cut override).
 */
function applyTournamentSelection(tournament, { track = true, clearLocalCut = false } = {}) {
    if (!tournament || !tournament.eventId) return;
    activeTournament = tournament;
    siteConfig.activeTournamentId = tournament.id;
    siteConfig.activeEventId = Number(tournament.eventId);
    siteConfig.defaultCutSize = Number(tournament.cutSize) || siteConfig.defaultCutSize;
    siteConfig.defaultCutRule = tournament.cutRule === 'soft' ? 'soft' : 'hard';
    if (Object.prototype.hasOwnProperty.call(tournament, 'swissRounds')) {
        siteConfig.defaultSwissRounds = tournament.swissRounds == null ? null : Number(tournament.swissRounds);
    }
    persistSelectedTournamentId(tournament.id);

    const eventInput = document.getElementById('eventId');
    if (eventInput) eventInput.value = String(tournament.eventId);
    updateActiveEventDisplay(tournament.eventId, siteConfig.predictionAlgorithm);
    renderTournamentSwitcher();

    if (clearLocalCut || (!hasLocalCutSizeOverride() && !hasLocalCutRuleOverride())) {
        if (clearLocalCut) {
            try {
                localStorage.removeItem(CUT_SIZE_STORAGE_KEY);
                localStorage.removeItem(CUT_RULE_STORAGE_KEY);
            } catch (e) {}
        }
        applyAdminCutDefaultsToUi();
        updateCutPrefsHint();
    }
    // Soft EUC visibility + goal buttons depend on MAIN1 / MAIN2 / other.
    refreshModeDependentTieUi({ applyDefaultGoal: 'always', triggerRecalc: false });
    syncRoundsOverrideUi(latestData);
    // New tournament → reset on-demand bracket and sync MAIN1/T8 (etc.) default.
    bracketDrawnOnDemand = false;
    hideTopCutBracketTree();
    syncBracketDrawSizeDefault({ force: true });

    if (track) startTracking();
    renderPrizeGoalsPanel();
    syncPrizeChipsLegends();
    scheduleWorldsHubRefresh();
}

function renderTournamentSwitcher() {
    if (typeof document === 'undefined') return;
    const host = document.getElementById('tournamentSwitcher');
    if (!host) return;
    const list = Array.isArray(siteConfig.tournaments) ? siteConfig.tournaments : [];
    if (list.length === 0) {
        host.innerHTML = '<span class="field-hint">Brak turniejów w /admin — ustaw przynajmniej jeden.</span>';
        return;
    }
    const activeId = String(activeTournament?.id || siteConfig.activeTournamentId || '');
    host.innerHTML = list.map((t) => {
        const isActive = String(t.id) === activeId || (!activeId && String(t.eventId) === String(siteConfig.activeEventId));
        return `<button type="button" class="tournament-tab${isActive ? ' active' : ''}" role="tab" aria-selected="${isActive ? 'true' : 'false'}" data-tournament-id="${escapeHtml(String(t.id))}">
            ${escapeHtml(String(t.name || ('#' + t.eventId)))}
            <span class="tab-mode">${escapeHtml(String(t.mode || 'custom'))} · #${escapeHtml(String(t.eventId))}</span>
        </button>`;
    }).join('');
    host.querySelectorAll('[data-tournament-id]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const tid = btn.getAttribute('data-tournament-id');
            const t = findTournamentById(tid);
            if (!t) return;
            if (activeTournament && String(activeTournament.id) === String(t.id)
                && String(lastTrackedEventId) === String(t.eventId)) {
                return;
            }
            applyTournamentSelection(t, { track: true, clearLocalCut: false });
        });
    });
}

function renderPrizeItemHtml(item, api) {
    const cat = api ? api.categoryLabelPl(item.category) : (item.category || '');
    return `<div class="prize-item">
        <div class="prize-item__title">${escapeHtml(item.short || '')}<span class="prize-item__cat">${escapeHtml(cat)}</span></div>
        <div class="prize-item__note">${escapeHtml(item.detail || '')}${item.note ? ' — ' + escapeHtml(item.note) : ''}</div>
    </div>`;
}

/** MAIN1: drabinka hard Top 8. MAIN2: brak playoffów (0). */
function resolveTopCutBracketSize(configuredCutSize) {
    const api = getPrizeLaddersApi();
    const mode = getActiveTournamentMode();
    if (api && typeof api.getTopCutBracketSize === 'function') {
        return api.getTopCutBracketSize(mode, configuredCutSize);
    }
    if (mode === 'MAIN1') return 8;
    if (mode === 'MAIN2') return 0;
    const n = Number(configuredCutSize);
    return Number.isFinite(n) && n >= 2 ? n : 8;
}

/** Power-of-two bracket size (2..128) for SE trees. */
function normalizeBracketDrawSize(rawSize) {
    const n = Number(rawSize);
    const target = Number.isFinite(n) && n >= 2 ? n : 8;
    let p = 2;
    while (p < target && p < 128) p *= 2;
    return p;
}

function getConfiguredCutSizeFromUi() {
    const fromInput = parseInt(document.getElementById('cutSize')?.value || '', 10);
    if (Number.isFinite(fromInput) && fromInput >= 2 && fromInput <= 256) return fromInput;
    const fromCfg = Number(siteConfig?.defaultCutSize);
    if (Number.isFinite(fromCfg) && fromCfg >= 2) return fromCfg;
    return 8;
}

/**
 * Default for „Narysuj drabinkę”:
 * MAIN1 → hard Top 8 (nie soft Top32 EUC),
 * MAIN2 → 0 z profilu → fallback do cutu z UI/admin,
 * inne → cut z UI/admin.
 */
function getDefaultBracketDrawSize() {
    const configured = getConfiguredCutSizeFromUi();
    const resolved = resolveTopCutBracketSize(configured);
    if (resolved && resolved >= 2) return normalizeBracketDrawSize(resolved);
    return normalizeBracketDrawSize(configured);
}

function updateBracketDrawHint() {
    const hint = document.getElementById('bracketDrawHint');
    if (!hint) return;
    const mode = getActiveTournamentMode();
    const def = getDefaultBracketDrawSize();
    const selected = normalizeBracketDrawSize(
        document.getElementById('bracketDrawSize')?.value || def
    );
    if (mode === 'MAIN1') {
        hint.innerHTML = `Tryb <strong>MAIN1</strong>: domyślna drabinka = hard <strong>Top 8</strong> (soft Top32 to tylko EUC). Aktualny wybór: Top ${selected}.`;
        return;
    }
    if (mode === 'MAIN2') {
        hint.innerHTML = `Tryb <strong>MAIN2</strong>: brak oficjalnych playoffów — drabinka jest tylko projekcją z tabeli. Domyślnie Top ${def}; wybór: Top ${selected}.`;
        return;
    }
    hint.innerHTML = `Domyślnie z cutu / admina: <strong>Top ${def}</strong>. Aktualny wybór: Top ${selected}.`;
}

/** Sync size selector to mode/cut defaults (keeps user choice after a successful draw). */
function syncBracketDrawSizeDefault({ force = false } = {}) {
    const el = document.getElementById('bracketDrawSize');
    if (!el) return getDefaultBracketDrawSize();
    const def = getDefaultBracketDrawSize();
    if (force || !bracketDrawnOnDemand) {
        el.value = String(def);
    }
    updateBracketDrawHint();
    return def;
}

function getSelectedBracketDrawSize() {
    const raw = document.getElementById('bracketDrawSize')?.value;
    if (raw != null && String(raw).trim() !== '') {
        return normalizeBracketDrawSize(raw);
    }
    return getDefaultBracketDrawSize();
}

function hideTopCutBracketTree() {
    const panel = document.getElementById('topCutBracketPanel');
    const gridEl = document.getElementById('topCutBracketGrid');
    const selectedBannerEl = document.getElementById('bracketSelectedPlayerBanner');
    if (panel) {
        panel.hidden = true;
        panel.style.display = 'none';
    }
    if (gridEl) gridEl.innerHTML = '';
    if (selectedBannerEl) {
        selectedBannerEl.style.display = 'none';
        selectedBannerEl.innerHTML = '';
    }
}

function clearTopCutBracketOnDemand() {
    bracketDrawnOnDemand = false;
    hideTopCutBracketTree();
    syncBracketDrawSizeDefault({ force: true });
}

function drawTopCutBracketOnDemand() {
    const size = getSelectedBracketDrawSize();
    const sizeEl = document.getElementById('bracketDrawSize');
    if (sizeEl) sizeEl.value = String(size);
    updateBracketDrawHint();
    bracketDrawnOnDemand = true;
    const standings = (cachedLiveStandings && cachedLiveStandings.length)
        ? cachedLiveStandings
        : (latestData?.standings?.standings || []);
    renderTopCutBracketPanel(standings, size, { onDemand: true, requestedSize: size });
    const section = document.getElementById('topCutBracketSection')
        || document.getElementById('topCutBracketPanel');
    if (section && typeof section.scrollIntoView === 'function') {
        section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

/** Refresh tree only if user already drew it (poll / TIE / cut change). */
function maybeRefreshDrawnBracket(liveStandings, cutSize) {
    if (!bracketDrawnOnDemand) {
        hideTopCutBracketTree();
        return;
    }
    const size = getSelectedBracketDrawSize() || normalizeBracketDrawSize(cutSize);
    renderTopCutBracketPanel(liveStandings, size, { onDemand: true, requestedSize: size });
}

/** Fixed Swiss length from DLC format profile (MAIN1=15, MAIN2=11). */
function getFormatSwissRoundsForActiveMode() {
    const api = getPrizeLaddersApi();
    const mode = getActiveTournamentMode();
    if (api && typeof api.getFormatSwissRounds === 'function') {
        const n = api.getFormatSwissRounds(mode);
        if (n != null && Number.isFinite(n) && n >= 1) return n;
    }
    return null;
}

function detectTopCutActiveFlag(data = latestData) {
    if (!data) return false;
    try {
        const info = detectActualTopCutInfo(data.roundsMatches, data.standings?.standings || [], null, data);
        return Boolean(info && info.isTopCutActive);
    } catch (e) {
        return false;
    }
}

/** Shared opts for prize chips / „O co jeszcze gramy” (phase-aware). */
function buildPrizeEvalOpts(data = latestData) {
    const cutSize = parseInt(document.getElementById('cutSize')?.value || String(siteConfig.defaultCutSize || 8), 10);
    const cutRule = document.getElementById('cutRule')?.value || siteConfig.defaultCutRule || 'hard';
    const activeRound = cachedCutContext.activeRound ?? resolveActiveRound(data || {});
    const totalRounds = cachedCutContext.totalRounds || getEffectiveTotalRounds(data || {});
    const formatSwiss = getFormatSwissRoundsForActiveMode();
    return {
        cutSize,
        cutRule,
        activeRound,
        totalRounds,
        totalSwissRounds: formatSwiss != null ? formatSwiss : totalRounds,
        isCompleted: Boolean(data?.isCompleted) || String(data?.displayStatus || '').toLowerCase() === 'complete',
        topCutActive: detectTopCutActiveFlag(data)
    };
}

function getPrizeChipEvalContext() {
    const standings = (cachedLiveStandings && cachedLiveStandings.length)
        ? cachedLiveStandings
        : (latestData?.standings?.standings || []);
    // Melee/Cyberpunk: no DLC MAIN1 Soft EUC / prize ladder chips.
    const mode = getActiveTournamentSource() === 'melee' ? 'custom' : getActiveTournamentMode();
    return {
        mode,
        standings,
        opts: buildPrizeEvalOpts(latestData)
    };
}

function renderPrizeStatusChipsHtml(playerId, evalCtx = null) {
    const api = getPrizeLaddersApi();
    if (!api || typeof api.evaluatePlayerTableChips !== 'function') {
        return '<span class="prize-chips prize-chips--empty" title="Brak prize-ladders.js (odśwież cache)">?</span>';
    }
    const ctx = evalCtx || getPrizeChipEvalContext();
    const mode = ctx.mode || getActiveTournamentMode();
    const pack = api.evaluatePlayerTableChips(mode, ctx.standings, playerId, ctx.opts);
    if (!pack.chips || pack.chips.length === 0) {
        return '<span class="prize-chips prize-chips--empty" title="' + escapeHtml(pack.emptyReason || ('Brak chipów dla ' + mode)) + '">—</span>';
    }
    const bits = pack.chips.map((c) => {
        const tip = escapeHtml(`${c.title}: ${api.statusLabelPl(c.status)}${c.note ? ' — ' + c.note : ''}`);
        return `<span class="prize-chip ${c.className}" title="${tip}">${escapeHtml(c.chip)}</span>`;
    });
    return `<div class="prize-chips" data-prize-mode="${escapeHtml(mode)}" aria-label="Status nagród">${bits.join('')}</div>`;
}

function renderPrizeChipsLegendHtml(mode) {
    const api = getPrizeLaddersApi();
    if (!api) return '';
    const chips = typeof api.getTableChipRungs === 'function' ? api.getTableChipRungs(mode) : [];
    const keys = chips.map((c) => `<span class="prize-chip prize-chip--neutral" title="${escapeHtml(c.chipTitle || c.short || '')}">${escapeHtml(c.chip)}</span>`).join('');
    return `<div class="prize-chips-legend">
        <span class="prize-chips-legend__swatch"><span class="prize-chip prize-chip--locked">●</span> masz</span>
        <span class="prize-chips-legend__swatch"><span class="prize-chip prize-chip--play">●</span> walczysz</span>
        <span class="prize-chips-legend__swatch"><span class="prize-chip prize-chip--missed">●</span> poza</span>
        <span class="prize-chips-legend__keys">${keys}</span>
    </div>`;
}

function syncPrizeChipsLegends() {
    if (typeof document === 'undefined') return;
    const mode = getActiveTournamentMode();
    const html = renderPrizeChipsLegendHtml(mode);
    for (const id of ['livePrizeChipsLegend', 'officialPrizeChipsLegend']) {
        const el = document.getElementById(id);
        if (el) el.innerHTML = html;
    }
}

function fillPrizeGroup(listId, emptyId, items, api) {
    const listEl = document.getElementById(listId);
    const emptyEl = document.getElementById(emptyId);
    if (!listEl) return;
    if (!items || items.length === 0) {
        listEl.innerHTML = '';
        if (emptyEl) {
            emptyEl.style.display = 'block';
            emptyEl.textContent = 'Nic tu.';
        }
        return;
    }
    if (emptyEl) emptyEl.style.display = 'none';
    listEl.innerHTML = items.map((it) => renderPrizeItemHtml(it, api)).join('');
}

function renderPrizeGoalsPanel(playerId = currentSelectedPlayerId) {
    if (typeof document === 'undefined') return;
    const api = getPrizeLaddersApi();
    const blurbEl = document.getElementById('prizePanelBlurb');
    const metaEl = document.getElementById('prizePlayerMeta');
    if (!api) {
        if (blurbEl) blurbEl.textContent = 'Brak modułu nagród (prize-ladders.js).';
        return;
    }
    const mode = getActiveTournamentMode();
    const ladder = api.getLadder(mode);
    if (blurbEl) blurbEl.textContent = ladder.blurb || '';

    const standings = (cachedLiveStandings && cachedLiveStandings.length)
        ? cachedLiveStandings
        : (latestData?.standings?.standings || []);
    const ev = api.evaluatePlayerPrizes(mode, standings, playerId, buildPrizeEvalOpts(latestData));

    if (ev.emptyReason) {
        if (metaEl) metaEl.textContent = ev.emptyReason;
        fillPrizeGroup('prizeInPlayList', 'prizeInPlayEmpty', [], api);
        fillPrizeGroup('prizeLockedList', 'prizeLockedEmpty', [], api);
        fillPrizeGroup('prizeMissedList', 'prizeMissedEmpty', [], api);
        return;
    }

    if (metaEl) {
        const softBit = ev.softThresh != null ? ` · soft próg EUC: ${ev.softThresh} pkt` : '';
        const phaseBit = ev.phase ? ` · faza: ${ev.phase}` : '';
        const swissBit = ev.totalSwissRounds ? ` · Swiss ${ev.totalSwissRounds}` : '';
        metaEl.textContent = `${ev.playerName} · #${ev.rank} · ${ev.points} pkt · ${ev.wins}W · rundy Swiss do końca: ${ev.roundsLeft}${swissBit}${phaseBit}${softBit}`;
    }
    fillPrizeGroup('prizeInPlayList', 'prizeInPlayEmpty', ev.groups.in_play, api);
    fillPrizeGroup('prizeLockedList', 'prizeLockedEmpty', ev.groups.locked, api);
    fillPrizeGroup('prizeMissedList', 'prizeMissedEmpty', ev.groups.missed, api);
}

/** Soft EUC continentals panel — only MAIN1 Lorcana/PlayHub (never MAIN2/CCQ/custom/Melee). */
function shouldShowSoftEucPanel(mode = getActiveTournamentMode()) {
    const source = String(activeTournament?.source || 'playhub').toLowerCase();
    if (source === 'melee') return false;
    const api = getPrizeLaddersApi();
    const normalized = api ? api.normalizeMode(mode) : String(mode || 'custom').toUpperCase();
    return normalized === 'MAIN1';
}

function getActiveTournamentSource() {
    return String(activeTournament?.source || 'playhub').toLowerCase() === 'melee' ? 'melee' : 'playhub';
}

/** Mirror soft-EUC hint into the front-and-center host (MAIN1 only). */
function syncFrontSoftEucHost() {
    if (typeof document === 'undefined') return;
    const front = document.getElementById('frontSoftEucHost');
    const src = document.getElementById('softEucPlayHint');
    const show = shouldShowSoftEucPanel();

    // /tests used to omit #frontSoftEucHost — fall back to making the source hint visible.
    const paint = (el, html) => {
        if (!el) return;
        el.innerHTML = html;
        if (el.style) el.style.display = 'block';
        if (typeof el.removeAttribute === 'function') el.removeAttribute('hidden');
        else if ('hidden' in el) el.hidden = false;
    };
    const hide = (el) => {
        if (!el) return;
        if (el.style) el.style.display = 'none';
        el.innerHTML = '';
        if (typeof el.setAttribute === 'function') el.setAttribute('hidden', '');
        else if ('hidden' in el) el.hidden = true;
    };

    const hideSrcMirror = (el) => {
        if (!el) return;
        if (el.style) el.style.display = 'none';
        if (typeof el.setAttribute === 'function') el.setAttribute('hidden', '');
        else if ('hidden' in el) el.hidden = true;
    };

    if (!show) {
        hide(front);
        // Keep source hint hidden when Soft EUC is off (MAIN2/CCQ/custom).
        hideSrcMirror(src);
        return;
    }

    let html = src ? src.innerHTML : '';
    if (!html) {
        if (typeof formatSoftCutIdInflationHtml === 'function') {
            html = formatSoftCutIdInflationHtml(null, { alwaysShow: true });
        } else {
            html = '<div class="soft-euc-play-hint soft-euc-play-hint--idle"><div class="soft-euc-play-hint__title">Soft EUC — czekam na dane LIVE</div></div>';
        }
    }

    if (front) {
        paint(front, html);
        // Source stays a hidden mirror when the front host exists.
        hideSrcMirror(src);
        return;
    }
    // No front host (legacy /tests markup): show the source hint inline.
    paint(src, html);
}

function scheduleTrackingPoll(eventId) {
    if (trackingInterval) clearInterval(trackingInterval);
    const jitter = Math.floor(Math.random() * POLL_JITTER_MS);
    const delay = POLL_BASE_MS + jitter;
    trackingInterval = setInterval(() => fetchData(eventId), delay);
}

function applySessionEventOverride() {
    const overrideEl = document.getElementById('eventIdOverride');
    const eventInput = document.getElementById('eventId');
    const raw = String(overrideEl?.value || '').replace(/\D/g, '');
    if (!raw) {
        setStatusLoadIdle('Podaj tymczasowe ID turnieju.');
        return;
    }
    if (eventInput) eventInput.value = raw;
    updateActiveEventDisplay(raw, siteConfig.predictionAlgorithm);
    startTracking();
}

function applyPublicSiteConfigPayload(data) {
    if (!data || typeof data !== 'object') return siteConfig;
    if (data.activeEventId || data.lastEventId) {
        siteConfig.activeEventId = Number(data.activeEventId || data.lastEventId);
    }
    if (data.activeTournamentId) {
        siteConfig.activeTournamentId = String(data.activeTournamentId);
    }
    if (Array.isArray(data.tournaments)) {
        siteConfig.tournaments = data.tournaments.map((t) => ({
            id: String(t.id || ''),
            eventId: Number(t.eventId),
            name: String(t.name || ('#' + t.eventId)),
            mode: String(t.mode || 'custom'),
            cutSize: Number(t.cutSize) || 8,
            cutRule: t.cutRule === 'soft' ? 'soft' : 'hard',
            swissRounds: t.swissRounds == null || t.swissRounds === '' ? null : Number(t.swissRounds),
            source: String(t.source || 'playhub').toLowerCase() === 'melee' ? 'melee' : 'playhub',
            meleeUrl: t.meleeUrl ? String(t.meleeUrl) : null,
            worldsRole: ['core', 'infinity', 'sealed'].includes(String(t.worldsRole || ''))
                ? String(t.worldsRole)
                : null
        })).filter((t) => t.id && t.eventId > 0);
    }
    if (data.worldsHub && typeof data.worldsHub === 'object') {
        siteConfig.worldsHub = {
            enabled: Boolean(data.worldsHub.enabled),
            coreEventId: Number(data.worldsHub.coreEventId) || 1294131,
            infinityEventId: Number(data.worldsHub.infinityEventId) || 1294133,
            sealedEventId: Number(data.worldsHub.sealedEventId) || 1298647
        };
    }
    if (data.predictionAlgorithm) {
        siteConfig.predictionAlgorithm = data.predictionAlgorithm;
    }
    if (data.defaultCutSize != null) {
        const n = parseInt(data.defaultCutSize, 10);
        if (Number.isFinite(n) && n >= 2 && n <= 256) siteConfig.defaultCutSize = n;
    }
    if (data.defaultCutRule === 'hard' || data.defaultCutRule === 'soft') {
        siteConfig.defaultCutRule = data.defaultCutRule;
    }
    if (Object.prototype.hasOwnProperty.call(data, 'defaultSwissRounds')) {
        if (data.defaultSwissRounds == null || data.defaultSwissRounds === '') {
            siteConfig.defaultSwissRounds = null;
        } else {
            const n = parseInt(data.defaultSwissRounds, 10);
            siteConfig.defaultSwissRounds = (Number.isFinite(n) && n >= 1 && n <= 20) ? n : null;
        }
    }
    if (data.updatedAt != null) siteConfig.updatedAt = data.updatedAt;

    // Resolve active tournament slot for public UI.
    let chosen = findTournamentById(siteConfig.activeTournamentId)
        || findTournamentByEventId(siteConfig.activeEventId)
        || (siteConfig.tournaments[0] || null);
    const storedTid = readStoredTournamentId();
    const stored = storedTid ? findTournamentById(storedTid) : null;
    if (stored) chosen = stored;
    if (chosen) {
        activeTournament = chosen;
        siteConfig.activeTournamentId = chosen.id;
        siteConfig.activeEventId = Number(chosen.eventId);
        siteConfig.defaultCutSize = Number(chosen.cutSize) || siteConfig.defaultCutSize;
        siteConfig.defaultCutRule = chosen.cutRule === 'soft' ? 'soft' : 'hard';
        if (Object.prototype.hasOwnProperty.call(chosen, 'swissRounds')) {
            siteConfig.defaultSwissRounds = chosen.swissRounds == null ? null : Number(chosen.swissRounds);
        }
    }
    renderTournamentSwitcher();
    scheduleWorldsHubRefresh();
    return siteConfig;
}

async function fetchSiteConfig() {
    const apiBase = (typeof window !== 'undefined' && window.LORCANA_API_BASE) ? String(window.LORCANA_API_BASE) : '';
    try {
        const res = await fetch(`${apiBase}api.php?action=get_config`, { cache: 'no-cache' });
        if (!res.ok) throw new Error('config http ' + res.status);
        applyPublicSiteConfigPayload(await res.json());
    } catch (e) {
        try {
            const res = await fetch(`${apiBase}api.php?action=get_last_event`, { cache: 'no-cache' });
            applyPublicSiteConfigPayload(await res.json());
        } catch (e2) { /* ignore */ }
    }
    return siteConfig;
}

function getAdminSwissRoundsDefault() {
    const n = Number(siteConfig?.defaultSwissRounds);
    return (Number.isFinite(n) && n >= 1 && n <= 20) ? n : null;
}

function hasLocalCutSizeOverride() {
    try { return localStorage.getItem(CUT_SIZE_STORAGE_KEY) != null; } catch (e) { return false; }
}

function hasLocalCutRuleOverride() {
    try { return localStorage.getItem(CUT_RULE_STORAGE_KEY) != null; } catch (e) { return false; }
}

function applyAdminCutDefaultsToUi() {
    const cutSizeEl = document.getElementById('cutSize');
    const cutRuleEl = document.getElementById('cutRule');
    const size = Number(siteConfig.defaultCutSize);
    const rule = siteConfig.defaultCutRule === 'soft' ? 'soft' : 'hard';
    if (cutSizeEl && Number.isFinite(size) && size >= 2 && size <= 256) {
        cutSizeEl.value = String(size);
    }
    if (cutRuleEl) cutRuleEl.value = rule;
}

function updateCutPrefsHint() {
    const hint = document.getElementById('cutPrefsHint');
    if (!hint) return;
    const localSize = hasLocalCutSizeOverride();
    const localRule = hasLocalCutRuleOverride();
    if (localSize || localRule) {
        hint.textContent = 'Lokalny override (ta przeglądarka) — nie zmienia ustawień admina ani innych gości. „Domyślne admina” czyści lokalny zapis.';
        hint.style.color = '#f39c12';
    } else {
        hint.textContent = `Domyślne z /admin: Top ${siteConfig.defaultCutSize || 4} · ${siteConfig.defaultCutRule === 'soft' ? 'miękki' : 'twardy'}. Zmiana tutaj zapisuje się tylko lokalnie.`;
        hint.style.color = '#64748b';
    }
}

const CUT_SIZE_STORAGE_KEY = 'lorcana_cut_size';
const CUT_RULE_STORAGE_KEY = 'lorcana_cut_rule';
const ROUNDS_OVERRIDE_KEY_PREFIX = 'lorcana_rounds_override_';

/** Soft EUC Continentals cut size (MAIN1 invite) — independent of Can I Tie goal. */
const SOFT_EUC_CONTINENTALS_CUT = 32;

/** Presety celu Can I Tie → cutSize + cutRule (soft = równe punkty przy progu). */
const TIE_GOAL_PRESETS = Object.freeze({
    top2: Object.freeze({
        key: 'top2', cutSize: 2, cutRule: 'hard', label: 'Top 2',
        sub: 'twardy cut', hint: 'Twardy cut: awans tylko przy miejscu ≤ 2.'
    }),
    top4: Object.freeze({
        key: 'top4', cutSize: 4, cutRule: 'hard', label: 'Top 4',
        sub: 'twardy cut', hint: 'Twardy cut: awans tylko przy miejscu ≤ 4.'
    }),
    top8: Object.freeze({
        key: 'top8', cutSize: 8, cutRule: 'hard', label: 'Top 8',
        sub: 'twardy cut', hint: 'Twardy cut: awans tylko przy miejscu ≤ 8.'
    }),
    top16: Object.freeze({
        key: 'top16', cutSize: 16, cutRule: 'hard', label: 'Top 16',
        sub: 'twardy cut', hint: 'Twardy cut: awans tylko przy miejscu ≤ 16.'
    }),
    top32: Object.freeze({
        key: 'top32', cutSize: 32, cutRule: 'hard', label: 'Top 32',
        sub: 'twardy cut', hint: 'Twardy cut: awans tylko przy miejscu ≤ 32.'
    }),
    continentals: Object.freeze({
        key: 'continentals', cutSize: 32, cutRule: 'soft',
        label: 'Continentals',
        sub: 'soft Top 32 + remisy',
        hint: 'Miękki cut: awans przy punktach ≥ progu gracza #32 (równe punkty też przechodzą).'
    }),
    gaston: Object.freeze({
        key: 'gaston', cutSize: 64, cutRule: 'soft',
        label: 'Gaston',
        sub: 'soft Top 64 + remisy',
        hint: 'Miękki cut: awans przy punktach ≥ progu gracza #64 (równe punkty też przechodzą).'
    })
});

/** Mode → ordered goal keys for „Czy mogę remis?”. */
const TIE_GOAL_KEYS_BY_MODE = Object.freeze({
    MAIN1: Object.freeze(['top8', 'top16', 'continentals', 'gaston']),
    MAIN2: Object.freeze(['top8', 'top32']),
    WORLDS: Object.freeze(['top8', 'top2']),
    OTHER: Object.freeze(['top2', 'top4', 'top8', 'top16', 'top32'])
});

function normalizeTieGoalMode(mode) {
    const api = getPrizeLaddersApi();
    return api ? api.normalizeMode(mode) : String(mode || 'custom').toUpperCase();
}

function getTieGoalKeysForMode(mode = getActiveTournamentMode()) {
    const m = normalizeTieGoalMode(mode);
    if (m === 'MAIN1') return TIE_GOAL_KEYS_BY_MODE.MAIN1.slice();
    if (m === 'MAIN2') return TIE_GOAL_KEYS_BY_MODE.MAIN2.slice();
    if (m === 'WORLDS') return TIE_GOAL_KEYS_BY_MODE.WORLDS.slice();
    return TIE_GOAL_KEYS_BY_MODE.OTHER.slice();
}

/** Presentation overrides (label/sub/hint) per mode — cutSize/cutRule stay in TIE_GOAL_PRESETS. */
function getTieGoalCatalogForMode(mode = getActiveTournamentMode()) {
    const m = normalizeTieGoalMode(mode);
    return getTieGoalKeysForMode(m).map((key) => {
        const base = TIE_GOAL_PRESETS[key];
        if (!base) return null;
        if (m === 'MAIN1') {
            if (key === 'top8') {
                return Object.assign({}, base, { label: 'Top 8', sub: 'twardy cut', hint: 'Hard Top 8 — drabinka / numerowana Hades.' });
            }
            if (key === 'top16') {
                return Object.assign({}, base, {
                    label: 'Top 16 (mata)',
                    sub: 'twardy cut',
                    hint: 'Hard Top 16 — mata Madam Mim (po TB).'
                });
            }
            if (key === 'continentals') {
                return Object.assign({}, base, {
                    label: 'Continentals',
                    sub: 'soft Top 32 + remisy',
                    hint: 'Soft Top 32+ties — zaproszenie EUC/NAC (równe punkty też wchodzą).'
                });
            }
            if (key === 'gaston') {
                return Object.assign({}, base, {
                    label: 'Gaston',
                    sub: 'soft Top 64 + remisy',
                    hint: 'Soft Top 64+ties — próg Gaston (równe punkty też wchodzą).'
                });
            }
        }
        if (m === 'MAIN2') {
            if (key === 'top8') {
                return Object.assign({}, base, {
                    label: 'Top 8',
                    sub: 'twardy · EUC invite',
                    hint: 'Hard Top 8 po TB — zaproszenie EUC (bez soft Top32 na ME2).'
                });
            }
            if (key === 'top32') {
                return Object.assign({}, base, {
                    label: 'Top 32',
                    sub: 'twardy · Madam Mim',
                    hint: 'Hard Top 32 — promo Madam Mim (bez soft EUC).'
                });
            }
        }
        if (m === 'WORLDS') {
            if (key === 'top8') {
                return Object.assign({}, base, {
                    label: 'Top 8 Worlds',
                    sub: 'twardy · po 11 Swiss',
                    hint: 'Hard Top 8 po 3 Sealed + 4 Core + 4 Infinity → drabinka Core Bo5.'
                });
            }
            if (key === 'top2') {
                return Object.assign({}, base, {
                    label: 'Finał',
                    sub: 'twardy Top 2',
                    hint: 'Niedzielny finał: Sealed / Core / (ew.) Infinity.'
                });
            }
        }
        return Object.assign({}, base);
    }).filter(Boolean);
}

function getDefaultTieGoalKeyForMode(mode = getActiveTournamentMode()) {
    const keys = getTieGoalKeysForMode(mode);
    // Prefer Top 8 when present (MAIN1/MAIN2/CCQ); else first catalog entry.
    if (keys.includes('top8')) return 'top8';
    return keys[0] || 'top8';
}

function getTieGoalPreset(key) {
    return TIE_GOAL_PRESETS[key] || null;
}

function resolveTieGoalKey(cutSize, cutRule, mode = null) {
    const size = Number(cutSize);
    const rule = cutRule === 'soft' ? 'soft' : 'hard';
    const keys = mode != null ? getTieGoalKeysForMode(mode) : Object.keys(TIE_GOAL_PRESETS);
    for (const key of keys) {
        const p = TIE_GOAL_PRESETS[key];
        if (p && p.cutSize === size && p.cutRule === rule) return key;
    }
    // Fallback global match when mode catalog is narrower (e.g. advanced cut).
    if (mode != null) {
        for (const key of Object.keys(TIE_GOAL_PRESETS)) {
            const p = TIE_GOAL_PRESETS[key];
            if (p && p.cutSize === size && p.cutRule === rule) return key;
        }
    }
    return null;
}

function readUiCutPrefs() {
    const size = parseInt(document.getElementById('cutSize')?.value || String(siteConfig.defaultCutSize || 8), 10);
    const rule = document.getElementById('cutRule')?.value || siteConfig.defaultCutRule || 'hard';
    return {
        cutSize: Number.isFinite(size) ? size : 8,
        cutRule: rule === 'soft' ? 'soft' : 'hard'
    };
}

function rebuildTieGoalPicker(mode = getActiveTournamentMode()) {
    if (typeof document === 'undefined') return;
    const picker = document.getElementById('tieGoalPicker')
        || document.querySelector('.tie-goal-picker');
    if (!picker) return;
    const catalog = getTieGoalCatalogForMode(mode);
    picker.innerHTML = catalog.map((g) => (
        `<button type="button" class="tie-goal-btn" id="tieGoalBtn_${g.key}" role="radio" aria-checked="false" data-tie-goal="${g.key}" onclick="onTieGoalSelected('${g.key}')">`
        + `${escapeHtml(g.label)}`
        + `<span class="goal-sub">${escapeHtml(g.sub || '')}</span>`
        + `</button>`
    )).join('');
}

/**
 * Rebuild Soft EUC visibility + goal buttons for active mode.
 * applyDefaultGoal:
 *   - true → default only when current cut not in mode catalog
 *   - 'always' (tournament tab switch):
 *       MAIN1/MAIN2 → force Top 8
 *       other → keep tournament cut when it maps to a catalog goal, else Top 8
 */
function refreshModeDependentTieUi({ applyDefaultGoal = true, triggerRecalc = false } = {}) {
    const mode = getActiveTournamentMode();
    const normalized = normalizeTieGoalMode(mode);
    rebuildTieGoalPicker(mode);
    syncFrontSoftEucHost();
    const prefs = readUiCutPrefs();
    const modeKeys = getTieGoalKeysForMode(mode);
    const activeKey = resolveTieGoalKey(prefs.cutSize, prefs.cutRule, mode);
    const inCatalog = activeKey && modeKeys.includes(activeKey);

    let needDefault = false;
    if (applyDefaultGoal === 'always') {
        if (normalized === 'MAIN1' || normalized === 'MAIN2') {
            needDefault = activeKey !== 'top8';
        } else {
            needDefault = !inCatalog;
        }
    } else if (applyDefaultGoal) {
        needDefault = !inCatalog;
    }

    if (needDefault) {
        const def = getDefaultTieGoalKeyForMode(mode);
        applyTieGoalToCutUi(def, { triggerRecalc });
        return;
    }
    syncTieGoalPickerUi(prefs.cutSize, prefs.cutRule);
}

function syncTieGoalPickerUi(cutSize, cutRule) {
    const prefs = (cutSize != null && cutRule != null)
        ? { cutSize: Number(cutSize), cutRule: cutRule === 'soft' ? 'soft' : 'hard' }
        : readUiCutPrefs();
    const mode = getActiveTournamentMode();
    const modeKeys = getTieGoalKeysForMode(mode);
    let activeKey = resolveTieGoalKey(prefs.cutSize, prefs.cutRule, mode);
    if (activeKey && !modeKeys.includes(activeKey)) activeKey = null;
    const buttons = (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function')
        ? document.querySelectorAll('.tie-goal-btn[data-tie-goal]')
        : [];
    if (buttons && typeof buttons.forEach === 'function') {
        buttons.forEach((btn) => {
            const key = btn.getAttribute('data-tie-goal');
            const on = key === activeKey;
            if (btn.classList && typeof btn.classList.toggle === 'function') {
                btn.classList.toggle('active', on);
            }
            if (typeof btn.setAttribute === 'function') {
                btn.setAttribute('aria-checked', on ? 'true' : 'false');
            }
        });
    }
    const hint = typeof document !== 'undefined' && typeof document.getElementById === 'function'
        ? document.getElementById('tieGoalHint')
        : null;
    if (hint) {
        const catalog = getTieGoalCatalogForMode(mode);
        const active = catalog.find((g) => g.key === activeKey);
        if (active) {
            hint.textContent = active.hint;
        } else {
            const labels = catalog.map((g) => g.label).join(' / ');
            hint.textContent = `Własny cut z zaawansowanych: Top ${prefs.cutSize} · ${prefs.cutRule === 'soft' ? 'miękki (równe punkty)' : 'twardy'}. Presety (${normalizeTieGoalMode(mode)}): ${labels}.`;
        }
    }
}

function applyTieGoalToCutUi(goalKey, { triggerRecalc = true } = {}) {
    const preset = getTieGoalPreset(goalKey);
    if (!preset) return false;
    const cutSizeEl = document.getElementById('cutSize');
    const cutRuleEl = document.getElementById('cutRule');
    if (cutSizeEl) cutSizeEl.value = String(preset.cutSize);
    if (cutRuleEl) cutRuleEl.value = preset.cutRule;
    syncTieGoalPickerUi(preset.cutSize, preset.cutRule);
    if (triggerRecalc) onCutPrefsChanged();
    else {
        saveCutPrefsFromUi();
        syncBracketDrawSizeDefault({ force: !bracketDrawnOnDemand });
    }
    return true;
}

function onTieGoalSelected(goalKey) {
    applyTieGoalToCutUi(goalKey, { triggerRecalc: true });
}

/** MAIN1 prize-rung id → Can I Tie goal key (multi-tier). */
const MAIN1_RUNG_TO_TIE_GOAL = Object.freeze({
    t8: 'top8',
    t16: 'top16',
    inv: 'continentals',
    t64: 'gaston'
});

/** Ambition order: hardest prize first when several rungs are still in play. */
const MAIN1_TIE_GOAL_AMBITION = Object.freeze(['top8', 'top16', 'continentals', 'gaston']);

function resetStrategyBatchState() {
    strategyBatchState.runId = (strategyBatchState.runId || 0) + 1;
    strategyBatchState = {
        windowIndex: 0,
        eventKey: null,
        standingsKey: null,
        lastGoalKey: null,
        lastPlayerId: null,
        lastNick: null,
        lastWindowStart: 0,
        lastWindowEnd: 0,
        busy: false,
        runId: strategyBatchState.runId
    };
    updateStrategyBatchUi();
}

function getStrategyBatchEventKey() {
    const id = normalizeEventIdDigits(
        (latestData && latestData.eventId != null) ? latestData.eventId : lastTrackedEventId
    );
    const mode = normalizeTieGoalMode(getActiveTournamentMode());
    return `${id || 'none'}|${mode}`;
}

/** Full standings order for batch windows (LIVE when available; not poles/search filtered). */
function getStrategyBatchSource() {
    const source = (cachedLiveStandings && cachedLiveStandings.length)
        ? cachedLiveStandings
        : (latestData?.standings?.standings || []);
    return Array.isArray(source) ? source : [];
}

function strategyBatchStandingsKey(source) {
    return (source || []).map((p) => String(p?.player?.id ?? p?.id ?? '')).join(',');
}

/**
 * Window of up to `limit` players starting at windowIndex * limit.
 * windowIndex 0 → #1–32, 1 → #33–64, …
 */
function getStrategyBatchWindow(windowIndex = 0, limit = STRATEGY_BATCH_SIZE) {
    const n = Math.max(1, Number(limit) || STRATEGY_BATCH_SIZE);
    const source = getStrategyBatchSource();
    if (!source.length) return { players: [], start: 0, end: 0, total: 0, windowIndex: 0 };
    const maxWindow = Math.max(0, Math.ceil(source.length / n) - 1);
    const w = Math.min(Math.max(0, Number(windowIndex) || 0), maxWindow);
    const start = w * n;
    const players = source.slice(start, start + n);
    return {
        players,
        start,
        end: start + players.length,
        total: source.length,
        windowIndex: w,
        maxWindow
    };
}

/** @deprecated use getStrategyBatchWindow — kept for tests / callers expecting first 32. */
function getStrategyBatchCohort(limit = STRATEGY_BATCH_SIZE) {
    return getStrategyBatchWindow(0, limit).players;
}

function strategyBatchCohortKey(cohort) {
    return (cohort || []).map((p) => String(p?.player?.id ?? p?.id ?? '')).join(',');
}

function yieldStrategyBatchUi() {
    return new Promise((resolve) => {
        const viaTimeout = () => setTimeout(resolve, 0);
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(viaTimeout);
        } else {
            viaTimeout();
        }
    });
}

function resolveCurrentTieGoalKeyForMode(mode = getActiveTournamentMode()) {
    const prefs = readUiCutPrefs();
    const key = resolveTieGoalKey(prefs.cutSize, prefs.cutRule, mode);
    const modeKeys = getTieGoalKeysForMode(mode);
    if (key && modeKeys.includes(key)) return key;
    return getDefaultTieGoalKeyForMode(mode);
}

/**
 * Rank fallback when prize eval is unavailable: #1–8 Top8, #9–16 Top16,
 * #17–32 Continentals soft, else Gaston soft64.
 */
function pickMain1TieGoalByRank(rank) {
    const r = Number(rank) || 999;
    if (r <= 8) return 'top8';
    if (r <= 16) return 'top16';
    if (r <= 32) return 'continentals';
    return 'gaston';
}

/**
 * MAIN1: pick Can I Tie goal from prize ladder rungs the player still fights for.
 * Prefers hardest still in_play (T8 → T16 → EUC soft32 → Gaston soft64).
 * Falls back to rank heuristic, then current goal picker.
 */
function pickMain1BatchTieGoalForPlayer(player, playerId) {
    const modeKeys = getTieGoalKeysForMode('MAIN1');
    const rank = player?.liveRank ?? player?.rank ?? player?.standing ?? null;
    const api = getPrizeLaddersApi();
    if (api && typeof api.evaluatePlayerPrizes === 'function') {
        const standings = (cachedLiveStandings && cachedLiveStandings.length)
            ? cachedLiveStandings
            : (latestData?.standings?.standings || []);
        const ev = api.evaluatePlayerPrizes('MAIN1', standings, playerId, buildPrizeEvalOpts(latestData));
        const inPlay = (ev?.groups?.in_play || []).map((r) => r.id);
        const mapped = new Set();
        for (const rid of inPlay) {
            const gk = MAIN1_RUNG_TO_TIE_GOAL[rid];
            if (gk && modeKeys.includes(gk)) mapped.add(gk);
        }
        for (const ambition of MAIN1_TIE_GOAL_AMBITION) {
            if (mapped.has(ambition)) return ambition;
        }
        // Locked higher rungs, still climbing a softer one? Use first locked-mapped as already secured context —
        // if nothing in_play, fall through to rank.
    }
    if (rank != null) {
        const byRank = pickMain1TieGoalByRank(rank);
        if (modeKeys.includes(byRank)) return byRank;
    }
    return resolveCurrentTieGoalKeyForMode('MAIN1');
}

/**
 * Batch goal: MAIN1 = multi-tier prize awareness; MAIN2/other = current goal picker.
 * @returns {{ goalKey: string, source: 'prize'|'rank'|'picker' }}
 */
function resolveBatchTieGoalForPlayer(player, mode = getActiveTournamentMode()) {
    const normalized = normalizeTieGoalMode(mode);
    if (normalized === 'MAIN1') {
        const playerId = player?.player?.id ?? player?.id;
        const before = resolveCurrentTieGoalKeyForMode('MAIN1');
        const goalKey = pickMain1BatchTieGoalForPlayer(player, playerId);
        const source = goalKey === before ? 'picker' : 'prize';
        // Distinguish rank vs prize only loosely for UI; tests assert the key.
        return { goalKey, source };
    }
    return { goalKey: resolveCurrentTieGoalKeyForMode(normalized), source: 'picker' };
}

function formatStrategyBatchRange(start, end) {
    if (!end || end <= start) return '';
    return `#${start + 1}–${end}`;
}

function updateStrategyBatchUi(opts = {}) {
    if (typeof document === 'undefined') return;
    const progressEl = document.getElementById('strategyBatchProgress');
    const btn = document.getElementById('strategyBatchBtn');
    const goalEl = document.getElementById('strategyBatchGoalHint');
    const batchTotal = opts.batchTotal != null ? opts.batchTotal : STRATEGY_BATCH_SIZE;
    const idx = opts.index != null ? opts.index : null;
    const nick = opts.nick != null ? opts.nick : strategyBatchState.lastNick;
    const goalKey = opts.goalKey != null ? opts.goalKey : strategyBatchState.lastGoalKey;
    const busy = opts.busy != null ? opts.busy : strategyBatchState.busy;
    const rangeStart = opts.rangeStart != null ? opts.rangeStart : strategyBatchState.lastWindowStart;
    const rangeEnd = opts.rangeEnd != null ? opts.rangeEnd : strategyBatchState.lastWindowEnd;
    const rangeLabel = formatStrategyBatchRange(rangeStart, rangeEnd);
    const done = Boolean(opts.done);
    const hasRun = strategyBatchState.lastWindowEnd > 0;

    if (btn) {
        btn.disabled = Boolean(busy);
        btn.setAttribute('aria-busy', busy ? 'true' : 'false');
        const label = btn.querySelector('.strategy-batch-btn-label');
        if (label) {
            if (!hasRun && !busy) label.textContent = 'Strategia ×32';
            else if (busy) label.textContent = 'Liczenie ×32…';
            else label.textContent = 'Następne 32';
        }
    }
    if (progressEl) {
        if (!hasRun && !busy) {
            progressEl.textContent = 'kolejne z Top 32 · paczka 32';
        } else if (busy && idx != null && nick) {
            progressEl.textContent = `Liczenie ${idx}/${batchTotal} — ${nick}`
                + (rangeLabel ? ` · ${rangeLabel}` : '');
        } else if (done || hasRun) {
            progressEl.textContent = rangeLabel
                ? `Gotowe ${rangeLabel}`
                : 'Gotowe';
        } else {
            progressEl.textContent = 'kolejne z Top 32 · paczka 32';
        }
    }
    if (goalEl) {
        const preset = goalKey ? getTieGoalPreset(goalKey) : null;
        const catalog = getTieGoalCatalogForMode(getActiveTournamentMode());
        const entry = catalog.find((g) => g.key === goalKey);
        if (busy && entry) goalEl.textContent = `cel: ${entry.label}`;
        else if (busy && preset) goalEl.textContent = `cel: ${preset.label}`;
        else if (done && rangeLabel) goalEl.textContent = `okno ${rangeLabel}`;
        else goalEl.textContent = entry
            ? `cel: ${entry.label}`
            : (preset ? `cel: ${preset.label}` : '');
    }
}

/**
 * Run hybrid/MC/exact for one player into simulatedResultsCache (no heavy TIE panel paint).
 * MAIN1: applies multi-tier prize goal to cut UI first.
 */
async function computeStrategyForPlayerAsync(player, mode = getActiveTournamentMode()) {
    if (!latestData || !latestData.standings?.standings || !player) return null;
    const playerId = player?.player?.id ?? player?.id;
    if (playerId == null) return null;

    const { goalKey } = resolveBatchTieGoalForPlayer(player, mode);
    if (normalizeTieGoalMode(mode) === 'MAIN1') {
        applyTieGoalToCutUi(goalKey, { triggerRecalc: false });
    }

    const rawStandings = latestData.standings.standings;
    const activeRound = resolveActiveRound(latestData);
    const totalRounds = getEffectiveTotalRounds(latestData);
    const cutSize = parseInt(document.getElementById('cutSize')?.value || '4', 10);
    const cutRule = document.getElementById('cutRule')?.value || 'hard';
    const isCompleted = Boolean(latestData.isCompleted || latestData.displayStatus === 'complete');
    const isLiveRoundInProgress = Boolean(activeRound > (latestData.standingsRound || 0) && activeRound <= totalRounds && !isCompleted);

    const pairingsList = getActivePairingsList(latestData);
    const standingsMap = buildStandingsMap(rawStandings);
    const targetPlayer = rawStandings.find((p) => String(p.player?.id || p.id) === String(playerId))
        || player;
    const oppLookup = buildOpponentLookup(pairingsList, standingsMap);
    let myOpponent = oppLookup.get(String(playerId)) || null;
    for (const m of pairingsList) {
        const p1 = resolvePlayer(getMatchParticipant(m, 1), standingsMap);
        const p2 = resolvePlayer(getMatchParticipant(m, 2), standingsMap);
        if (p1 && String(p1.id) === String(playerId)) { myOpponent = p2; break; }
        if (p2 && String(p2.id) === String(playerId)) { myOpponent = p1; break; }
    }

    let bubbleScore = rawStandings[Math.min(cutSize - 1, rawStandings.length - 1)]?.match_points || 0;
    if (cachedLiveStandings && cachedLiveStandings.length > 0) {
        const liveBubbleIdx = Math.min(cutSize - 1, cachedLiveStandings.length - 1);
        bubbleScore = cachedLiveStandings[liveBubbleIdx]?.livePoints ?? bubbleScore;
    }
    const projectedFinalBubble = projectEndOfSwissCutBubble({
        liveBubble: bubbleScore,
        activeRound,
        totalRounds,
        standingsRound: latestData.standingsRound || 0,
        liveInProgress: isLiveRoundInProgress,
        liveMatchesTotal: pairingsList.length,
        liveMatchesComplete: countCompletedPairings(pairingsList)
    });

    const ctx = prepareTieSimulationContext(
        targetPlayer, myOpponent, rawStandings, pairingsList, standingsMap,
        cutSize, cutRule, activeRound, totalRounds, projectedFinalBubble,
        isLiveRoundInProgress
    );
    const simResults = await runTieSimulationAsync(ctx);
    simulatedResultsCache.set(String(playerId), { sim: simResults, opp: myOpponent, goalKey });
    return { playerId, goalKey, nick: formatStandingsPlayerName(targetPlayer), sim: simResults };
}

/**
 * One click → compute optimal strategy for all players in the current 32-window.
 * Next click → next window (#33–64, #65–96, …; wraps to #1–32).
 * Resets when tournament / standings identity changes. MAIN1 multi-tier per player.
 */
async function runNextTop32Strategy() {
    if (strategyBatchState.busy) return;

    const source = getStrategyBatchSource();
    if (!source.length) {
        updateStrategyBatchUi({ nick: null, busy: false });
        const progressEl = typeof document !== 'undefined'
            ? document.getElementById('strategyBatchProgress')
            : null;
        if (progressEl) progressEl.textContent = 'Brak tabeli — wczytaj turniej';
        return;
    }

    const eventKey = getStrategyBatchEventKey();
    const standingsKey = strategyBatchStandingsKey(source);
    if (strategyBatchState.eventKey !== eventKey || strategyBatchState.standingsKey !== standingsKey) {
        strategyBatchState.windowIndex = 0;
        strategyBatchState.eventKey = eventKey;
        strategyBatchState.standingsKey = standingsKey;
        strategyBatchState.lastWindowStart = 0;
        strategyBatchState.lastWindowEnd = 0;
    }

    const win = getStrategyBatchWindow(strategyBatchState.windowIndex, STRATEGY_BATCH_SIZE);
    if (!win.players.length) return;

    const runId = ++strategyBatchState.runId;
    strategyBatchState.busy = true;
    strategyBatchState.lastWindowStart = win.start;
    strategyBatchState.lastWindowEnd = win.end;
    strategyBatchState.windowIndex = win.windowIndex;

    const mode = getActiveTournamentMode();
    const batchTotal = win.players.length;
    let lastResult = null;

    try {
        for (let i = 0; i < win.players.length; i++) {
            if (strategyBatchState.runId !== runId) return;
            const player = win.players[i];
            const nick = formatStandingsPlayerName(player);
            const previewGoal = resolveBatchTieGoalForPlayer(player, mode).goalKey;
            strategyBatchState.lastNick = nick;
            strategyBatchState.lastGoalKey = previewGoal;
            updateStrategyBatchUi({
                index: i + 1,
                batchTotal,
                nick,
                goalKey: previewGoal,
                busy: true,
                rangeStart: win.start,
                rangeEnd: win.end
            });
            await yieldStrategyBatchUi();
            if (strategyBatchState.runId !== runId) return;

            lastResult = await computeStrategyForPlayerAsync(player, mode);
            if (lastResult) {
                strategyBatchState.lastPlayerId = String(lastResult.playerId);
                strategyBatchState.lastGoalKey = lastResult.goalKey;
                strategyBatchState.lastNick = lastResult.nick;
            }
            // Refresh strategy column without freezing on full TIE panel paints.
            if (i === 0 || i === win.players.length - 1 || (i + 1) % 4 === 0) {
                try { renderLiveStandingsTable(); } catch (e) {}
                await yieldStrategyBatchUi();
            }
        }

        if (strategyBatchState.runId !== runId) return;

        try { renderLiveStandingsTable(); } catch (e) {}

        // Mark last player selected for highlight / prize chips — do NOT jump to Can I Tie.
        if (lastResult?.playerId != null) {
            currentSelectedPlayerId = lastResult.playerId;
            if (normalizeTieGoalMode(mode) === 'MAIN1' && lastResult.goalKey) {
                applyTieGoalToCutUi(lastResult.goalKey, { triggerRecalc: false });
            }
            try { renderPrizeGoalsPanel(lastResult.playerId); } catch (e) {}
            try { renderLiveStandingsTable(); } catch (e) {}
        }

        // Advance window for the next click (wrap).
        const nextWindow = win.windowIndex >= win.maxWindow ? 0 : win.windowIndex + 1;
        strategyBatchState.windowIndex = nextWindow;
    } catch (err) {
        console.error('Błąd batch strategii Top 32:', err);
        const progressEl = typeof document !== 'undefined'
            ? document.getElementById('strategyBatchProgress')
            : null;
        if (progressEl) progressEl.textContent = 'Błąd batch — spróbuj ponownie';
    } finally {
        if (strategyBatchState.runId === runId) {
            strategyBatchState.busy = false;
            updateStrategyBatchUi({
                busy: false,
                done: true,
                rangeStart: win.start,
                rangeEnd: win.end,
                nick: strategyBatchState.lastNick,
                goalKey: strategyBatchState.lastGoalKey
            });
        }
    }
}

function roundsOverrideStorageKey(eventId) {
    const id = String(eventId || '').replace(/\D/g, '');
    return id ? `${ROUNDS_OVERRIDE_KEY_PREFIX}${id}` : null;
}

/** Preserve activeRound=0 (upcoming / not started); only coerce non-numeric to 0. */
function resolveActiveRound(data) {
    const n = Number(data?.activeRound);
    return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

/**
 * Field size for display / heavy-UI gating.
 * Meta playerCount can be registered_user_count=1 on finished events — never let a
 * truthy 1 mask a real standings length (avoid `playerCount || rows.length`).
 */
function resolvePlayerCount(data, standingsLength = 0) {
    const meta = Number(data?.playerCount) || 0;
    const rows = Number(standingsLength) || 0;
    return Math.max(meta, rows);
}

function getApiTotalRounds(data) {
    const activeRound = resolveActiveRound(data);
    // Serwer sumuje tylko rundy Swiss, więc aktywna runda ponad tę liczbę to już Top Cut.
    const swissFromApi = Number(data?.totalRounds) || 0;
    if (swissFromApi > 0) return swissFromApi;
    return Math.max(getDefaultTotalRounds(resolvePlayerCount(data)) || 1, activeRound);
}

function getStoredRoundsOverride(eventId) {
    const key = roundsOverrideStorageKey(eventId);
    if (!key) return null;
    try {
        const raw = localStorage.getItem(key);
        if (raw && /^\d+$/.test(raw)) {
            const n = parseInt(raw, 10);
            if (n >= 1 && n <= 20) return n;
        }
    } catch (e) {}
    return null;
}

function setStoredRoundsOverride(eventId, rounds) {
    const key = roundsOverrideStorageKey(eventId);
    if (!key) return;
    try {
        if (rounds == null) localStorage.removeItem(key);
        else localStorage.setItem(key, String(rounds));
    } catch (e) {}
}

/** Efektywna liczba rund Swiss: lokalny override → admin → format DLC (15/11) → PlayHub/API. */
function getEffectiveTotalRounds(data) {
    const activeRound = resolveActiveRound(data);
    const apiRounds = getApiTotalRounds(data);
    const override = getStoredRoundsOverride(data?.eventId);
    const isMelee = (data?.dataSource === 'melee') || (data?.phase === 'topcut') || (data?.phase === 'swiss');
    // Melee Cap often includes QF/SF/F; never let playoff activeRound inflate Swiss length.
    const clampMeleeSwiss = (swissLen) => {
        const n = Number(swissLen);
        if (!Number.isFinite(n) || n < 1) return apiRounds;
        if (isMelee) return n;
        const swissFromApi = Number(data?.totalRounds) || 0;
        return Math.max(n, swissFromApi > 0 ? Math.min(activeRound, swissFromApi) : activeRound);
    };
    if (override != null) return clampMeleeSwiss(override);
    const adminRounds = getAdminSwissRoundsDefault();
    if (adminRounds != null) return clampMeleeSwiss(adminRounds);
    const formatRounds = getFormatSwissRoundsForActiveMode();
    if (formatRounds != null) return clampMeleeSwiss(formatRounds);
    if (isMelee && data?.swissRounds != null) {
        const sr = Number(data.swissRounds);
        if (Number.isFinite(sr) && sr >= 1) return sr;
    }
    return apiRounds;
}

function countCompletedPairings(pairingsList) {
    if (!Array.isArray(pairingsList) || pairingsList.length === 0) return 0;
    let n = 0;
    for (const m of pairingsList) {
        const status = String(m?.status || m?.state || '').toUpperCase();
        const done = status === 'COMPLETE' || status === 'FINISHED' || status === 'COMPLETED'
            || m?.winning_player != null
            || m?.match_is_intentional_draw
            || m?.match_is_unintentional_draw;
        if (done) n++;
    }
    return n;
}

/**
 * Próg Koniec = projected cut line when Swiss ends, not the current-round bubble.
 * In-progress rounds must not use activeRound as the completed-round divisor
 * (that collapses projected == current while the live bubble has not moved yet).
 */
function projectEndOfSwissCutBubble(opts = {}) {
    const liveBubble = Math.max(0, Number(opts.liveBubble) || 0);
    const totalRounds = Math.max(1, Number(opts.totalRounds) || 1);
    const activeRound = Math.max(0, Number(opts.activeRound) || 0);
    const standingsRound = Math.max(0, Number(opts.standingsRound) || 0);
    const liveInProgress = Boolean(opts.liveInProgress);
    const liveTotal = Math.max(0, Number(opts.liveMatchesTotal) || 0);
    const liveDone = Math.max(0, Number(opts.liveMatchesComplete) || 0);

    let completed = liveInProgress ? standingsRound : Math.min(activeRound, totalRounds);
    if (liveInProgress && liveTotal > 0) {
        completed = standingsRound + Math.min(1, liveDone / liveTotal);
    }
    if (completed <= 0) return liveBubble;
    if (totalRounds <= completed) return liveBubble;
    return Math.ceil((liveBubble / completed) * totalRounds);
}

function syncRoundsOverrideUi(data) {
    const input = document.getElementById('totalRoundsOverride');
    const hint = document.getElementById('roundsOverrideHint');
    if (!data) return;
    const apiRounds = getApiTotalRounds(data);
    const override = getStoredRoundsOverride(data.eventId);
    const adminRounds = getAdminSwissRoundsDefault();
    const effective = getEffectiveTotalRounds(data);
    if (input) {
        input.dataset.apiRounds = String(apiRounds);
        input.dataset.eventId = String(data.eventId || '');
        // Puste pole = brak lokalnego override (admin albo PlayHub); wypełnione = lokalny
        input.value = override != null ? String(override) : '';
        if (adminRounds != null) {
            input.placeholder = `Admin: ${adminRounds} (PlayHub: ${apiRounds})`;
        } else {
            input.placeholder = `Auto: ${apiRounds}`;
        }
    }
    if (hint) {
        if (override != null) {
            hint.textContent = `Lokalnie: ${effective} rund (PlayHub: ${apiRounds}` +
                (adminRounds != null ? `, admin: ${adminRounds}` : '') +
                '). „Wyczyść lokalne” wraca do admina/PlayHub — nie zmienia serwera.';
            hint.style.color = '#f39c12';
        } else if (adminRounds != null) {
            hint.textContent = `Domyślne z /admin: ${effective} rund (PlayHub podaje ${apiRounds}). Wpisz liczbę = tylko lokalny override.`;
            hint.style.color = '#64748b';
        } else {
            hint.textContent = `Auto z PlayHub: ${apiRounds} rund. Wpisz inną liczbę = lokalny override (nie wpływa na innych).`;
            hint.style.color = '#64748b';
        }
    }
}

function onRoundsOverrideChanged() {
    const input = document.getElementById('totalRoundsOverride');
    if (!input || !latestData) return;
    const eventId = latestData.eventId || input.dataset.eventId;
    const apiRounds = getApiTotalRounds(latestData);
    const raw = String(input.value || '').trim();
    if (!raw) {
        setStoredRoundsOverride(eventId, null);
    } else if (/^\d+$/.test(raw)) {
        const n = parseInt(raw, 10);
        if (n >= 1 && n <= 20) {
            // Zapisuj override nawet gdy równy API — użytkownik świadomie ustawił wartość
            setStoredRoundsOverride(eventId, n);
        }
    }
    syncRoundsOverrideUi(latestData);
    lastProcessFingerprint = null;
    processStandings(latestData);
    if (currentSelectedPlayerId) recalculateTieForSelectedPlayer();
}

function clearRoundsOverride() {
    const eventId = latestData?.eventId
        || document.getElementById('totalRoundsOverride')?.dataset?.eventId
        || document.getElementById('eventId')?.value;
    setStoredRoundsOverride(eventId, null);
    if (latestData) {
        syncRoundsOverrideUi(latestData);
        lastProcessFingerprint = null;
        processStandings(latestData);
        if (currentSelectedPlayerId) recalculateTieForSelectedPlayer();
    } else {
        const input = document.getElementById('totalRoundsOverride');
        if (input) input.value = '';
        const adminRounds = getAdminSwissRoundsDefault();
        const hint = document.getElementById('roundsOverrideHint');
        if (hint) {
            hint.textContent = adminRounds != null
                ? `Domyślne z /admin: ${adminRounds} rund (bez lokalnego override).`
                : 'Domyślnie: wartość z PlayHub / admina. Możesz nadpisać lokalnie.';
            hint.style.color = '#64748b';
        }
    }
}

function loadCutPrefsIntoUi() {
    const cutSizeEl = document.getElementById('cutSize');
    const cutRuleEl = document.getElementById('cutRule');
    if (!cutSizeEl && !cutRuleEl) return;
    // Baseline = admin defaults; localStorage overlays only when user previously changed.
    applyAdminCutDefaultsToUi();
    try {
        const savedSize = localStorage.getItem(CUT_SIZE_STORAGE_KEY);
        const savedRule = localStorage.getItem(CUT_RULE_STORAGE_KEY);
        if (cutSizeEl && savedSize && /^\d+$/.test(savedSize)) {
            const n = parseInt(savedSize, 10);
            if (n >= 2 && n <= 256) cutSizeEl.value = String(n);
        }
        if (cutRuleEl && (savedRule === 'hard' || savedRule === 'soft')) {
            cutRuleEl.value = savedRule;
        }
    } catch (e) {}
    updateCutPrefsHint();
    refreshModeDependentTieUi({ applyDefaultGoal: false, triggerRecalc: false });
    syncBracketDrawSizeDefault({ force: !bracketDrawnOnDemand });
}

function saveCutPrefsFromUi() {
    const cutSizeEl = document.getElementById('cutSize');
    const cutRuleEl = document.getElementById('cutRule');
    try {
        if (cutSizeEl) {
            const n = parseInt(cutSizeEl.value || '4', 10);
            if (Number.isFinite(n) && n >= 2 && n <= 256) {
                localStorage.setItem(CUT_SIZE_STORAGE_KEY, String(n));
            }
        }
        if (cutRuleEl && (cutRuleEl.value === 'hard' || cutRuleEl.value === 'soft')) {
            localStorage.setItem(CUT_RULE_STORAGE_KEY, cutRuleEl.value);
        }
    } catch (e) {}
    updateCutPrefsHint();
}

function resetCutPrefsToAdminDefaults() {
    try {
        localStorage.removeItem(CUT_SIZE_STORAGE_KEY);
        localStorage.removeItem(CUT_RULE_STORAGE_KEY);
    } catch (e) {}
    applyAdminCutDefaultsToUi();
    updateCutPrefsHint();
    refreshModeDependentTieUi({ applyDefaultGoal: true, triggerRecalc: false });
    syncBracketDrawSizeDefault({ force: true });
    lastProcessFingerprint = null;
    if (!latestData) return;
    const tracked = normalizeEventIdDigits(lastTrackedEventId);
    const have = normalizeEventIdDigits(latestData.eventId);
    if (tracked && have && tracked !== have) return;
    processStandings(latestData);
    if (currentSelectedPlayerId) recalculateTieForSelectedPlayer();
}

function onCutPrefsChanged() {
    saveCutPrefsFromUi();
    syncTieGoalPickerUi();
    syncBracketDrawSizeDefault({ force: !bracketDrawnOnDemand });
    lastProcessFingerprint = null;
    if (!latestData) return;
    // Only mutate the visible cut for the event currently being tracked.
    const tracked = normalizeEventIdDigits(lastTrackedEventId);
    const have = normalizeEventIdDigits(latestData.eventId);
    if (tracked && have && tracked !== have) return;
    processStandings(latestData);
    if (currentSelectedPlayerId) recalculateTieForSelectedPlayer();
}

function shouldGateHeavyUi(playerCount) {
    return (Number(playerCount) || 0) >= LARGE_EVENT_PLAYER_THRESHOLD;
}

function buildDataFingerprint(data, cutSize, cutRule) {
    const standings = data?.standings?.standings || [];
    const pairings = getActivePairingsList(data);
    let completedSig = 0;
    let unfinished = 0;
    for (let i = 0; i < pairings.length; i++) {
        const m = pairings[i];
        const { score1, score2, hasScore, winnerId } = getMatchScores(m);
        const status = String(m.status || m.state || '').toUpperCase();
        const isDraw = m.match_is_intentional_draw || m.match_is_unintentional_draw || status === 'DRAW';
        const isComplete = isMatchComplete(m);
        if (isComplete) {
            completedSig = (completedSig * 33 + (Number(winnerId) || 0) + (score1 || 0) * 7 + (score2 || 0) * 11 + (isDraw ? 99 : 0) + i) | 0;
        } else {
            unfinished++;
        }
    }
    const effectiveRounds = getEffectiveTotalRounds(data);
    return [
        data?.eventId || '',
        data?.activeRound || 0,
        data?.standingsRound || 0,
        data?.playerCount || 0,
        standings.length,
        pairings.length,
        completedSig,
        unfinished,
        cutSize,
        cutRule,
        effectiveRounds,
        data?._slimVersion || 0,
        Object.keys(data?.opponentHistory?.rounds || {}).length
    ].join('::');
}

function buildOpponentLookup(pairingsList, standingsMap) {
    const map = new Map();
    for (const m of pairingsList) {
        const p1 = resolvePlayer(getMatchParticipant(m, 1), standingsMap);
        const p2 = resolvePlayer(getMatchParticipant(m, 2), standingsMap);
        if (p1?.id) map.set(String(p1.id), p2 || null);
        if (p2?.id) map.set(String(p2.id), p1 || null);
    }
    return map;
}

// -------------------------------------------------------------
// FILTR: POLSCY GRACZE (FLAGA PL, GÓRY, SZCZUR, DRUŻYNY)
// -------------------------------------------------------------
const POLISH_TEAM_TAGS = ['GPL', 'M7', 'OSA', 'LV', 'Q2W', 'L4', 'EX', 'IDK'];
const POLISH_RAT_CREW_LABEL = 'rat crew';
const POLISH_FLAG_REGEX = /[\u{1F1F5}\u{1F1F1}]|🇵🇱/u;
const POLISH_MOUNTAIN_REGEX = /[\u{1F3D4}\u{26F0}\u{1F5FB}]|[🏔⛰🗻]/u;
const POLISH_RAT_REGEX = /[\u{1F400}\u{1F401}]|[🐀🐁]/u;

/** Ręczna lista nicków PL (dokładne display + znormalizowane / core nick). Nie usuwać istniejących. */
const POLISH_KNOWN_NICKS = [
    "[M7] damaneks 🇵🇱 🏔️",
    "[M7] Emanuel 🇵🇱 🗻",
    "[M7] Leviniuch",
    "[M7] stankol 🇵🇱⛰️",
    "[M7] Czaro",
    "[M7] Gr4b4rz",
    "[M7] Greyvall",
    "Gamus",
    "Koster",
    "Farfocja",
    "wojtekkow",
    "[GPL] Crusty 🇵🇱 🏔️",
    "[OSA] Zavada 🇵🇱 🐝",
    "[OSA] Erlod  🇵🇱 🏔️",
    "[OSA] Voj4k",
    "[OSA] helisa",
    "Kunikosia",
    "Vanos",
    "[GPL] EvilBunny 🇵🇱🏔️",
    "[EX] Wodnik",
    "[EX] Figure",
    "MaksG",
    "Lisu192 🇵🇱",
    "AgaAlis",
    "[IDK] Yao",
    "Luq1989",
    "🐀Bayo jayo",
    "🐀IamDearDeer🦌🐀",
    "[IDK] timhalf",
    "[LV] Mayxs",
    "[LV] Olawa",
    "🐀Sheitene🐀",
    "NightRaven 🇵🇱🏔️",
    "🐀Zergulek🐀",
    "[GPL] J4kubb 🇵🇱 🏔️",
    "[IDK] simograj  🇵🇱 🏔️",
    "[IDK] Hitorit 🇵🇱🏔",
    "🐀ZZZ_Karation☕🐀",
    "[LV] Chrapek",
    "[LV] Artemizu",
    "daavcio",
    "exeq",
    "Asia",
    "🐀Terry 🥖🐀",
    "Rogal",
    "Ingvar-ᛁᚾᚷᚡᚨᚱ",
    "Szumek",
    "🐀Slonce 🌚🐀",
    "🐀 Aliar 🐀",
    "[LV] Yoza",
    "cziter",
    "[OSA] Moluk🇵🇱🏔️",
    "[OSA] Staś🇵🇱🐝",
    "[LV] Esus 😜",
    "Bags",
    "[OSA] Rico 🇵🇱 🏔️",
    "Rybisznurek",
    "karzel6",
    "🐀Liryq🐀🇵🇱🏔️",
    "🐀Bart_April🐀",
    "🐀Ada_April🐀",
    "Nati",
    "Granit",
    "Nimble_hamster_8174",
    "MichalTrz",
    "Northern",
    "MacMagica",
    "Drago",
    "Gaby"
];

function normalizePolishNickKey(text) {
    return String(text || '')
        .normalize('NFKC')
        .replace(/\uFE0F/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function extractPolishNickCore(text) {
    let s = String(text || '').normalize('NFKC');
    s = s.replace(/^\s*\[[^\]]+\]\s*/u, '');
    s = s.replace(/[\u{1F1E0}-\u{1F1FF}\u{1F300}-\u{1F5FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{1F900}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu, '');
    s = s.replace(/\uFE0F/g, '');
    return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

const POLISH_KNOWN_NICK_KEYS = new Set(POLISH_KNOWN_NICKS.map(normalizePolishNickKey).filter(Boolean));
const POLISH_KNOWN_NICK_CORES = new Set(POLISH_KNOWN_NICKS.map(extractPolishNickCore).filter((c) => c && c.length >= 2));

function extractBracketTeamTagsFromText(text) {
    const tags = [];
    const s = String(text || '');
    const re = /\[([^\]]+)\]/gu;
    let m;
    while ((m = re.exec(s)) !== null) {
        const tag = String(m[1] || '').trim().toUpperCase();
        if (tag) tags.push(tag);
    }
    return tags;
}

/** Katalog tagów drużyn PL: stała lista + tagi wyciągnięte z POLISH_KNOWN_NICKS. */
function buildPolishTeamTagCatalog() {
    const set = new Set(POLISH_TEAM_TAGS.map((t) => String(t).toUpperCase()));
    for (const nick of POLISH_KNOWN_NICKS) {
        for (const tag of extractBracketTeamTagsFromText(nick)) {
            set.add(tag);
        }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
}

const POLISH_TEAM_TAG_CATALOG = buildPolishTeamTagCatalog();

function textMatchesPolishTeamTag(text, tag) {
    if (!text || !tag) return false;
    const escaped = String(tag).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp('(?:^|[\\s_\\|\\-\\[\\(\\{/])' + escaped + '(?=[\\s_\\|\\-\\]\\)\\}:/]|$|\\b)', 'i');
    return regex.test(text);
}

function getPlayerIdentityTexts(playerOrName) {
    if (!playerOrName) return [];
    if (typeof playerOrName === 'string') return [playerOrName].filter(Boolean);

    const standingObj = playerOrName.raw || playerOrName;
    return [
        playerOrName.name,
        standingObj?.user_event_status?.best_identifier,
        standingObj?.player?.best_identifier,
        standingObj?.user_event_status?.user?.username,
        standingObj?.name
    ].filter(Boolean);
}

function getStandingMatchPoints(player) {
    if (!player) return 0;
    const pts = player.livePoints ?? player.match_points ?? 0;
    return Number.isFinite(pts) ? pts : 0;
}

function getPolishStatsPlayerLabel(player) {
    if (!player) return '—';
    if (typeof player === 'string') return player || '—';
    const standingObj = player.raw || player;
    return (
        standingObj?.user_event_status?.best_identifier ||
        standingObj?.player?.best_identifier ||
        player.name ||
        standingObj?.name ||
        '—'
    );
}

function getStandingRankHint(player) {
    if (!player) return Number.POSITIVE_INFINITY;
    const rank = player.liveRank ?? player.rank ?? player.standing ?? null;
    return Number.isFinite(rank) ? rank : Number.POSITIVE_INFINITY;
}

function averagePoints(values) {
    if (!values || values.length === 0) return null;
    const sum = values.reduce((acc, v) => acc + v, 0);
    return sum / values.length;
}

/** Top scorer (star) in a group: max points, then best rank, then name. */
function pickStarPlayer(members) {
    if (!members || members.length === 0) return null;
    let best = members[0];
    for (let i = 1; i < members.length; i++) {
        const cand = members[i];
        if (cand.points !== best.points) {
            if (cand.points > best.points) best = cand;
            continue;
        }
        const rankA = getStandingRankHint(cand.player);
        const rankB = getStandingRankHint(best.player);
        if (rankA !== rankB) {
            if (rankA < rankB) best = cand;
            continue;
        }
        if (String(cand.name).localeCompare(String(best.name)) < 0) best = cand;
    }
    return {
        name: best.name,
        points: best.points,
        id: best.player?.player?.id ?? best.player?.id ?? null
    };
}

/** Day 2 point floor from active prize ladder (MAIN1/MAIN2 → 18; CCQ/custom → null). */
function resolvePolishAvgDay2MinPoints() {
    try {
        const api = getPrizeLaddersApi();
        if (!api || typeof api.getLadder !== 'function') return null;
        const ladder = api.getLadder(getActiveTournamentMode());
        const min = ladder && ladder.day2MinPoints;
        if (min == null) return null;
        const n = Number(min);
        return Number.isFinite(n) ? n : null;
    } catch (e) {
        return null;
    }
}

function summarizePolishGroup(members, day2MinPoints = null) {
    const points = members.map((m) => m.points);
    let day2Count = null;
    if (day2MinPoints != null && Number.isFinite(day2MinPoints)) {
        day2Count = members.filter((m) => Number(m.points) >= day2MinPoints).length;
    }
    return {
        count: members.length,
        avgPoints: averagePoints(points),
        star: pickStarPlayer(members),
        day2Count
    };
}

/**
 * Statystyki średnich punktów: Polacy z/bez flagi PL oraz per tag drużyny PL
 * (katalog z POLISH_TEAM_TAGS / POLISH_KNOWN_NICKS + osobny skład „Szczury Wrocławskie” z 🐀).
 * „Bez flagi” = matched via nick list / heuristics (góry, szczur, team tag), bez 🇵🇱 w nicku.
 * @param {object[]} standings
 * @param {{ day2MinPoints?: number|null }} [options]
 */
function computePolishAvgPointsStats(standings, options = {}) {
    const list = Array.isArray(standings) ? standings : [];
    const day2MinPoints = Object.prototype.hasOwnProperty.call(options || {}, 'day2MinPoints')
        ? options.day2MinPoints
        : resolvePolishAvgDay2MinPoints();
    const flagMembers = [];
    const noFlagMembers = [];
    const teamMembers = new Map();
    for (const tag of POLISH_TEAM_TAG_CATALOG) {
        teamMembers.set(tag, []);
    }
    teamMembers.set(POLISH_RAT_CREW_LABEL, []);

    for (const player of list) {
        const texts = getPlayerIdentityTexts(player);
        if (texts.length === 0) continue;
        const pts = getStandingMatchPoints(player);
        const member = {
            player,
            points: pts,
            name: getPolishStatsPlayerLabel(player)
        };

        const hasFlag = texts.some((t) => POLISH_FLAG_REGEX.test(t));
        const isPolish = texts.some((t) => checkTextForPolishIndicators(t));

        if (hasFlag) {
            flagMembers.push(member);
        } else if (isPolish) {
            // Polak bez 🇵🇱 — whitelist nicków / góry / szczur / tag teamu
            noFlagMembers.push(member);
        }

        // 🐀 = osobny skład (nie mylić z tagami [GPL]/[M7] itd.)
        if (texts.some((t) => POLISH_RAT_REGEX.test(t))) {
            teamMembers.get(POLISH_RAT_CREW_LABEL).push(member);
        }
        for (const tag of POLISH_TEAM_TAG_CATALOG) {
            if (texts.some((t) => textMatchesPolishTeamTag(t, tag))) {
                teamMembers.get(tag).push(member);
            }
        }
    }

    const teams = [];
    for (const [tag, members] of teamMembers.entries()) {
        if (members.length === 0) continue;
        teams.push({
            tag,
            ...summarizePolishGroup(members, day2MinPoints)
        });
    }
    teams.sort((a, b) => {
        const avgDiff = (b.avgPoints ?? 0) - (a.avgPoints ?? 0);
        if (avgDiff !== 0) return avgDiff;
        return String(a.tag).localeCompare(String(b.tag));
    });

    return {
        flag: summarizePolishGroup(flagMembers, day2MinPoints),
        noFlag: summarizePolishGroup(noFlagMembers, day2MinPoints),
        teams,
        day2MinPoints: day2MinPoints == null ? null : day2MinPoints
    };
}

function formatAvgPointsDisplay(avg) {
    if (avg == null || !Number.isFinite(avg)) return '—';
    return (Math.round(avg * 10) / 10).toFixed(1);
}

function formatStarPlayerDisplay(star) {
    if (!star || !star.name) return '—';
    const pts = Number.isFinite(star.points) ? `${star.points} pkt` : '';
    return pts ? `⭐ ${star.name} (${pts})` : `⭐ ${star.name}`;
}

function polishTeamGroupLabel(tag) {
    if (tag === POLISH_RAT_CREW_LABEL) return '🐀 Szczury Wrocławskie';
    return `[${tag}]`;
}

function formatDay2CountDisplay(day2Count) {
    if (day2Count == null || !Number.isFinite(day2Count)) return '—';
    return String(day2Count);
}

function renderPolishAvgPointsTable(standings) {
    const wrap = document.getElementById('polishAvgPointsWrap');
    const body = document.getElementById('polishAvgPointsBody');
    if (!wrap || !body) return;

    const stats = computePolishAvgPointsStats(standings);
    const rows = [];

    // Comparison: Poles WITH 🇵🇱 vs Poles WITHOUT flag (still matched via nick/heuristics)
    if (stats.flag.count > 0) {
        rows.push({
            label: '🇵🇱 Polacy z flagą',
            count: stats.flag.count,
            avgPoints: stats.flag.avgPoints,
            day2Count: stats.flag.day2Count,
            star: stats.flag.star
        });
    }
    if (stats.noFlag.count > 0) {
        rows.push({
            label: 'Polacy bez flagi',
            count: stats.noFlag.count,
            avgPoints: stats.noFlag.avgPoints,
            day2Count: stats.noFlag.day2Count,
            star: stats.noFlag.star
        });
    }
    for (const team of stats.teams) {
        rows.push({
            label: polishTeamGroupLabel(team.tag),
            count: team.count,
            avgPoints: team.avgPoints,
            day2Count: team.day2Count,
            star: team.star
        });
    }

    const hasAny = rows.length > 0;
    wrap.style.display = hasAny ? 'block' : 'none';
    if (!hasAny) {
        body.innerHTML = '';
        return;
    }

    body.innerHTML = rows.map((r) => (
        `<tr>` +
        `<td>${escapeHtml(r.label)}</td>` +
        `<td>${r.count}</td>` +
        `<td><strong>${formatAvgPointsDisplay(r.avgPoints)}</strong></td>` +
        `<td>${formatDay2CountDisplay(r.day2Count)}</td>` +
        `<td class="polish-avg-star">${escapeHtml(formatStarPlayerDisplay(r.star))}</td>` +
        `</tr>`
    )).join('');
}

let filterOnlyPoles = false;
let currentLiveStatusFilter = 'all';
let currentPredictorScenario = 'WIN';
let lastTrackedEventId = null;
let pairingsSearchQuery = '';
let liveTableSearchQuery = '';
let isOfficialTableCollapsed = false;

function onPairingsSearchInput() {
    const input = document.getElementById('pairingsSearchInput');
    const clearBtn = document.getElementById('pairingsSearchClearBtn');
    pairingsSearchQuery = (input?.value || '').trim().toLowerCase();
    if (clearBtn) {
        clearBtn.style.display = pairingsSearchQuery.length > 0 ? 'inline-block' : 'none';
    }
    currentPages.pairings = 1;
    renderPairingsTable();
}

function clearPairingsSearch() {
    const input = document.getElementById('pairingsSearchInput');
    const clearBtn = document.getElementById('pairingsSearchClearBtn');
    if (input) input.value = '';
    if (clearBtn) clearBtn.style.display = 'none';
    pairingsSearchQuery = '';
    currentPages.pairings = 1;
    renderPairingsTable();
}

function onLiveTableSearchInput() {
    const input = document.getElementById('liveTableSearchInput');
    const clearBtn = document.getElementById('liveTableSearchClearBtn');
    liveTableSearchQuery = (input?.value || '').trim().toLowerCase();
    if (clearBtn) {
        clearBtn.style.display = liveTableSearchQuery.length > 0 ? 'inline-block' : 'none';
    }
    currentPages.live = 1;
    renderLiveStandingsTable();
}

function clearLiveTableSearch() {
    const input = document.getElementById('liveTableSearchInput');
    const clearBtn = document.getElementById('liveTableSearchClearBtn');
    if (input) input.value = '';
    if (clearBtn) clearBtn.style.display = 'none';
    liveTableSearchQuery = '';
    currentPages.live = 1;
    renderLiveStandingsTable();
}

function toggleOfficialTableSection(forceCollapse = null) {
    const wrapper = document.getElementById('officialStandingsWrapper');
    const btn = document.getElementById('toggleOfficialTableBtn');
    if (!wrapper) return;
    isOfficialTableCollapsed = forceCollapse !== null ? forceCollapse : !isOfficialTableCollapsed;
    wrapper.style.display = isOfficialTableCollapsed ? 'none' : 'block';
    if (btn) {
        btn.innerText = isOfficialTableCollapsed ? 'Pokaż ▼' : 'Ukryj ▲';
    }
}

function scrollToMobileSection(sectionId, btnEl) {
    const el = document.getElementById(sectionId);
    if (!el) return;
    if (el.style.display === 'none') {
        el.style.display = 'block';
    }
    if (typeof el.open === 'boolean') {
        el.open = true;
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (btnEl && typeof document !== 'undefined') {
        document.querySelectorAll('.mobile-nav-btn').forEach(b => b.classList.remove('active'));
        btnEl.classList.add('active');
    }
}

/** —— Worlds 2026 hub —— */
let worldsHubData = null;
let worldsHubActiveRole = 'core';
let worldsHubFetchGen = 0;

function worldsHubEnabled() {
    if (siteConfig?.worldsHub?.enabled) return true;
    return (siteConfig?.tournaments || []).some((t) =>
        String(t.mode || '').toUpperCase() === 'WORLDS' || t.worldsRole
    );
}

/** Public hub is only for the currently selected WORLDS slot — not MAIN1 / custom / Melee. */
function shouldShowWorldsHub() {
    if (!worldsHubEnabled()) return false;
    return getActiveTournamentMode() === 'WORLDS';
}

function scheduleWorldsHubRefresh() {
    if (typeof document === 'undefined') return;
    const host = document.getElementById('worldsHub');
    if (!host) return;
    if (!shouldShowWorldsHub()) {
        host.hidden = true;
        return;
    }
    host.hidden = false;
    refreshWorldsHub(false);
}

async function refreshWorldsHub(force = false) {
    const host = document.getElementById('worldsHub');
    if (!host || !shouldShowWorldsHub()) {
        if (host) host.hidden = true;
        return;
    }
    host.hidden = false;
    const gen = ++worldsHubFetchGen;
    const apiBase = (typeof window !== 'undefined' && window.LORCANA_API_BASE) ? String(window.LORCANA_API_BASE) : '';
    const url = `${apiBase}api.php?action=worlds_hub${force ? '&refresh=1' : ''}`;
    try {
        const res = await fetch(url, { cache: 'no-cache' });
        const data = await res.json();
        if (gen !== worldsHubFetchGen) return;
        worldsHubData = data;
        renderWorldsHub(data);
    } catch (e) {
        const body = document.getElementById('worldsHubBody');
        if (body) body.innerHTML = `<p class="worlds-format-meta">Nie udało się pobrać huba Worlds.</p>`;
    }
}

function renderWorldsHub(data) {
    if (!data || !data.formats) return;
    const lede = document.getElementById('worldsHubLede');
    if (lede && data.structure?.title) {
        lede.textContent = `${data.structure.title}. Switcher poniżej łączy Core (live) z listami Infinity i Super Sealed.`;
    }
    const schedule = document.getElementById('worldsHubSchedule');
    if (schedule && Array.isArray(data.structure?.days)) {
        schedule.innerHTML = data.structure.days.map((d) => `
            <div class="worlds-day">
                <h4>${escapeHtml(d.day)}</h4>
                <ul>${(d.items || []).map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>
            </div>
        `).join('');
    }
    const tabs = document.getElementById('worldsHubTabs');
    const roles = [
        { role: 'core', label: 'Core', sub: 'live pairings / standings' },
        { role: 'infinity', label: 'Infinity', sub: 'deck submission' },
        { role: 'sealed', label: 'Super Sealed', sub: 'deck submission' }
    ];
    if (tabs) {
        tabs.innerHTML = roles.map((r) => {
            const f = data.formats[r.role] || {};
            const n = f.playerCount || (f.registrations || []).length || 0;
            return `<button type="button" class="worlds-hub__tab${worldsHubActiveRole === r.role ? ' active' : ''}" role="tab" aria-selected="${worldsHubActiveRole === r.role}" data-worlds-role="${r.role}" onclick="selectWorldsHubRole('${r.role}')">
                ${escapeHtml(r.label)}
                <span class="tab-sub">${escapeHtml(r.sub)} · ${n} graczy</span>
            </button>`;
        }).join('');
    }
    renderWorldsHubFormat(worldsHubActiveRole, data);
    renderWorldsHubMetaStrip(data);
}

function selectWorldsHubRole(role) {
    worldsHubActiveRole = role;
    if (worldsHubData) renderWorldsHub(worldsHubData);
    if (role === 'core') {
        const tid = (siteConfig.tournaments || []).find((t) => t.worldsRole === 'core');
        if (tid) applyTournamentSelection(tid, { track: true });
        else if (siteConfig?.worldsHub?.coreEventId) {
            const eventInput = document.getElementById('eventId');
            if (eventInput) eventInput.value = String(siteConfig.worldsHub.coreEventId);
            startTracking();
        }
    }
}

function renderWorldsHubFormat(role, data) {
    const body = document.getElementById('worldsHubBody');
    if (!body) return;
    const f = data.formats?.[role];
    if (!f) {
        body.innerHTML = '<p class="worlds-format-meta">Brak danych formatu.</p>';
        return;
    }
    const status = f.displayStatus || '—';
    const rounds = (f.activeRound != null && f.totalRounds != null)
        ? `${f.activeRound}/${f.totalRounds}`
        : '—';
    const note = f.decklistsNote
        ? `<p class="worlds-format-meta">${escapeHtml(f.decklistsNote)}</p>`
        : '';
    const regs = Array.isArray(f.registrations) ? f.registrations : [];
    const roster = regs.length
        ? `<div class="worlds-roster">${regs.map((p) => {
            const inkLabel = Array.isArray(p.inks) && p.inks.length
                ? p.inks.map((i) => i.name || i.key).filter(Boolean).join(' / ')
                : '';
            let sub = 'brak listy';
            if (p.deckId) {
                sub = inkLabel || p.deckName || 'lista złożona';
            }
            return `<button type="button" class="${p.deckId ? 'has-deck' : ''}" ${p.deckId ? `onclick="openWorldsDeck('${escapeHtml(p.deckId)}','${escapeHtml(p.name)}')"` : 'disabled'} title="${p.deckId ? 'Pokaż listę' : 'Brak deck_id'}">
                <strong>${escapeHtml(p.name)}</strong><br>
                <span style="color:var(--text-mute)">${escapeHtml(sub)}</span>
            </button>`;
        }).join('')}</div>`
        : '<p class="worlds-format-meta">Brak listy rejestracji.</p>';

    const liveHint = role === 'core'
        ? `<p class="worlds-format-meta">Live standings/pairings: przełącz slot <strong>Worlds · Core</strong> powyżej albo kliknij zakładkę Core (ładuje event #${f.eventId}).</p>`
        : '';

    body.innerHTML = `
        <div class="worlds-format-card">
            <h3>${escapeHtml(f.label || role)} <span style="color:var(--text-mute);font-weight:600;font-size:13px">#${f.eventId}</span></h3>
            <div class="worlds-format-meta">
                ${escapeHtml(f.eventName || '—')} · status <strong>${escapeHtml(String(status))}</strong>
                · runda <strong>${escapeHtml(String(rounds))}</strong>
                · graczy <strong>${f.playerCount || regs.length}</strong>
                · deck_id <strong>${f.decksKnown || 0}</strong>
                · <a href="${escapeHtml(f.rphUrl || '#')}" target="_blank" rel="noopener">RPH</a>
            </div>
            ${liveHint}
            ${note}
            <h4 style="margin:12px 0 6px;color:#fff;font-size:14px;">Roster / listy</h4>
            ${roster}
            <div id="worldsDeckPanel" class="worlds-deck-panel" hidden></div>
        </div>
    `;
}

function renderWorldsHubMetaStrip(data) {
    const host = document.getElementById('worldsHubMeta');
    if (!host) return;
    const roles = ['core', 'infinity', 'sealed'];
    host.innerHTML = roles.map((role) => {
        const f = data.formats?.[role] || {};
        const meta = f.meta || {};
        const pairs = Array.isArray(meta.pairs) ? meta.pairs.slice(0, 6) : [];
        const body = meta.known > 0
            ? pairs.map((p) => `<div class="pair-row"><span>${escapeHtml(p.label)}</span><span>${p.count} · ${p.pct}%</span></div>`).join('')
            : `<div class="meta-empty">Brak atramentów w listach (jeszcze).</div>`;
        return `<div class="worlds-meta-card"><h4>Meta · ${escapeHtml(f.label || role)}</h4>
            <div class="meta-empty" style="margin-bottom:6px">znane: ${meta.known || 0} / ${meta.totalPlayers || f.playerCount || 0}</div>
            ${body}</div>`;
    }).join('');
}

async function openWorldsDeck(deckId, playerName) {
    const panel = document.getElementById('worldsDeckPanel');
    if (!panel) return;
    panel.hidden = false;
    panel.innerHTML = `<h4>${escapeHtml(playerName || 'Talia')}</h4><p>Ładowanie listy…</p>`;
    const apiBase = (typeof window !== 'undefined' && window.LORCANA_API_BASE) ? String(window.LORCANA_API_BASE) : '';
    try {
        const res = await fetch(`${apiBase}api.php?action=worlds_deck&deckId=${encodeURIComponent(deckId)}`, { cache: 'no-cache' });
        const data = await res.json();
        if (!data?.ok || !data.deck) {
            panel.innerHTML = `<h4>${escapeHtml(playerName || 'Talia')}</h4>
                <p>${escapeHtml(data?.error || 'Lista niedostępna.')}</p>
                <p style="font-size:12px;color:var(--text-mute)">deck_id: <code>${escapeHtml(deckId)}</code>
                · <a href="https://tcg.ravensburgerplay.com/decks/${encodeURIComponent(deckId)}" target="_blank" rel="noopener">RPH</a></p>`;
            return;
        }
        const cards = Array.isArray(data.deck.cards) ? data.deck.cards : [];
        const inks = Array.isArray(data.deck.inks) ? data.deck.inks : [];
        const inkLine = inks.length
            ? `<p class="worlds-format-meta">${inks.map((i) => escapeHtml(i.name || i.key)).join(' · ')}${data.deck.format ? ' · ' + escapeHtml(String(data.deck.format)) : ''} · ${data.deck.cardCount || cards.length} kart</p>`
            : `<p class="worlds-format-meta">${data.deck.format ? escapeHtml(String(data.deck.format)) + ' · ' : ''}${data.deck.cardCount || cards.length} kart</p>`;
        const withArt = cards.filter((c) => c && c.image).length;
        let list = '<p>Brak kart w payloadzie.</p>';
        if (cards.length && withArt > 0) {
            list = `<div class="worlds-deck-grid">${cards.map((c) => {
                const name = escapeHtml(c.name || '?');
                const qty = c.qty || 1;
                const img = c.image ? escapeHtml(String(c.image)) : '';
                const href = img || '#';
                const art = img
                    ? `<img src="${img}" alt="${name}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`
                    : `<span class="worlds-deck-tile__ph">${escapeHtml((c.name || '?').trim().charAt(0).toUpperCase() || '?')}</span>`;
                const tag = img ? 'a' : 'div';
                const linkAttrs = img ? ` href="${href}" target="_blank" rel="noopener noreferrer"` : '';
                return `<${tag} class="worlds-deck-tile"${linkAttrs} title="${qty}× ${name}">
                    <span class="worlds-deck-tile__qty">${qty}×</span>
                    <div class="worlds-deck-tile__art">${art}</div>
                    <p class="worlds-deck-tile__name">${name}</p>
                </${tag}>`;
            }).join('')}</div>`;
        } else if (cards.length) {
            list = `<ul class="worlds-deck-cards-fallback">${cards.map((c) => `<li>${c.qty || 1}× ${escapeHtml(c.name || '?')}</li>`).join('')}</ul>`;
        }
        const rph = data.deck.rphUrl || `https://tcg.ravensburgerplay.com/decks/${encodeURIComponent(deckId)}`;
        panel.innerHTML = `<h4>${escapeHtml(data.deck.name || playerName || 'Talia')}</h4>${inkLine}${list}
            <p style="font-size:12px;color:var(--text-mute);margin-top:8px"><a href="${escapeHtml(rph)}" target="_blank" rel="noopener">Otwórz na RPH</a></p>`;
    } catch (e) {
        panel.innerHTML = `<h4>${escapeHtml(playerName || 'Talia')}</h4><p>Błąd pobierania listy.</p>`;
    }
}

if (typeof window !== 'undefined') {
    window.refreshWorldsHub = refreshWorldsHub;
    window.selectWorldsHubRole = selectWorldsHubRole;
    window.openWorldsDeck = openWorldsDeck;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const onReady = () => {
        if (window.innerWidth < 768) {
            toggleOfficialTableSection(true);
        }
        initDefaultEventAndAutoTrack();
        scheduleWorldsHubRefresh();
    };
    if (document.readyState === 'loading') {
        window.addEventListener('DOMContentLoaded', onReady);
    } else {
        onReady();
    }
}

function checkTextForPolishIndicators(text) {
    if (!text || typeof text !== 'string') return false;
    if (POLISH_FLAG_REGEX.test(text)) return true;
    if (POLISH_MOUNTAIN_REGEX.test(text)) return true;
    if (POLISH_RAT_REGEX.test(text)) return true;

    const nickKey = normalizePolishNickKey(text);
    if (nickKey && POLISH_KNOWN_NICK_KEYS.has(nickKey)) return true;
    const nickCore = extractPolishNickCore(text);
    if (nickCore && POLISH_KNOWN_NICK_CORES.has(nickCore)) return true;

    for (const tag of POLISH_TEAM_TAG_CATALOG) {
        if (textMatchesPolishTeamTag(text, tag)) return true;
    }
    return false;
}

function isPolishPlayer(playerOrName, standingsMap = null) {
    if (!playerOrName) return false;
    if (typeof playerOrName === 'string') return checkTextForPolishIndicators(playerOrName);

    let standingObj = playerOrName.raw || playerOrName;
    if (standingsMap && playerOrName.id) {
        const found = standingsMap.get(String(playerOrName.id));
        if (found && found.raw) standingObj = found.raw;
    }

    const texts = [
        playerOrName.name,
        standingObj?.user_event_status?.best_identifier,
        standingObj?.player?.best_identifier,
        standingObj?.user_event_status?.user?.username,
        standingObj?.name
    ].filter(Boolean);

    for (const text of texts) {
        if (checkTextForPolishIndicators(text)) return true;
    }
    return false;
}

function toggleOnlyPoles() {
    filterOnlyPoles = !filterOnlyPoles;
    currentPages.pairings = 1;
    currentPages.official = 1;
    currentPages.live = 1;
    updatePolesFilterUI();
    renderPairingsTable();
    renderLiveStandingsTable();
    renderOfficialStandingsTable();
    maybeRefreshDrawnBracket(cachedLiveStandings, cachedCutContext.cutSize);
}

function updatePolesFilterUI() {
    const btn = document.getElementById('polesFilterToggleBtn');
    const text = document.getElementById('polesFilterBtnText');
    const badge = document.getElementById('polesCountBadge');
    
    const pairingsNotice = document.getElementById('pairingsPolesNotice');
    const officialNotice = document.getElementById('officialPolesNotice');
    const liveNotice = document.getElementById('livePolesNotice');

    let polishCount = 0;
    if (cachedLiveStandings && cachedLiveStandings.length > 0) {
        polishCount = cachedLiveStandings.filter(p => isPolishPlayer(p, cachedStandingsMap)).length;
    } else if (cachedOfficialStandings && cachedOfficialStandings.length > 0) {
        polishCount = cachedOfficialStandings.filter(p => isPolishPlayer(p, cachedStandingsMap)).length;
    }

    if (badge) {
        if (polishCount > 0) {
            badge.style.display = 'inline-block';
            badge.innerText = `${polishCount} PL`;
        } else {
            badge.style.display = 'none';
        }
    }

    if (btn) {
        if (filterOnlyPoles) {
            btn.classList.add('active');
            if (text) text.innerText = 'Tylko Polacy (Aktywny)';
        } else {
            btn.classList.remove('active');
            if (text) text.innerText = 'Śledź tylko Polaków';
        }
    }

    const displayNotice = filterOnlyPoles ? 'inline-block' : 'none';
    if (pairingsNotice) pairingsNotice.style.display = displayNotice;
    if (officialNotice) officialNotice.style.display = displayNotice;
    if (liveNotice) liveNotice.style.display = displayNotice;
}

function renderPagination(containerId, totalItems, currentPage, onPageChangeName) {
    const el = document.getElementById(containerId);
    if (!el) return;

    if (totalItems <= PAGE_SIZE) {
        el.style.display = 'none';
        el.innerHTML = '';
        return;
    }

    const totalPages = Math.ceil(totalItems / PAGE_SIZE);
    const safePage = Math.max(1, Math.min(currentPage, totalPages));

    let pagesHtml = '';
    for (let p = 1; p <= totalPages; p++) {
        if (totalPages <= 7 || p === 1 || p === totalPages || (p >= safePage - 1 && p <= safePage + 1)) {
            const isActive = (p === safePage);
            pagesHtml += `<button class="pagination-btn ${isActive ? 'active' : ''}" style="${isActive ? 'background:#3498db; border-color:#3498db; font-weight:bold; color:#fff;' : ''}" onclick="${onPageChangeName}(${p})">${p}</button>`;
        } else if (p === safePage - 2 || p === safePage + 2) {
            pagesHtml += `<span style="padding: 0 4px; color: #666; font-size: 13px;">...</span>`;
        }
    }

    el.style.display = 'flex';
    el.innerHTML = `
        <button class="pagination-btn" onclick="${onPageChangeName}(${safePage - 1})" ${safePage <= 1 ? 'disabled' : ''}>« Poprzednia</button>
        ${pagesHtml}
        <button class="pagination-btn" onclick="${onPageChangeName}(${safePage + 1})" ${safePage >= totalPages ? 'disabled' : ''}>Następna »</button>
        <span class="pagination-info" style="margin-left: 8px;">(${totalItems} pozycji)</span>
    `;
}

function changePairingsPage(newPage) {
    let list = cachedPairings;
    if (filterOnlyPoles) {
        list = list.filter(m => {
            const p1 = resolvePlayer(getMatchParticipant(m, 1), cachedStandingsMap);
            const p2 = resolvePlayer(getMatchParticipant(m, 2), cachedStandingsMap);
            return isPolishPlayer(p1, cachedStandingsMap) || (p2 && isPolishPlayer(p2, cachedStandingsMap));
        });
    }
    const totalPages = Math.ceil((list.length || 0) / PAGE_SIZE);
    currentPages.pairings = Math.max(1, Math.min(newPage, totalPages || 1));
    renderPairingsTable();
}

function changeLivePage(newPage) {
    const list = cachedFilteredLiveList.length
        ? cachedFilteredLiveList
        : filterLiveStandingsList(cachedLiveStandings, {
            filterOnlyPoles,
            statusFilter: currentLiveStatusFilter,
            searchQuery: liveTableSearchQuery,
            standingsMap: cachedStandingsMap,
            cutSize: cachedCutContext.cutSize,
            simCache: simulatedResultsCache
        });
    const totalPages = Math.ceil((list.length || 0) / PAGE_SIZE);
    currentPages.live = Math.max(1, Math.min(newPage, totalPages || 1));
    const targetTop = (currentPages.live - 1) * PAGE_SIZE * LIVE_ROW_HEIGHT;
    liveVirtScrollTop = targetTop;
    const viewport = typeof document !== 'undefined' ? document.getElementById('liveStandingsViewport') : null;
    if (viewport) {
        viewport.scrollTop = targetTop;
    }
    // Invalidate window key so page jumps always re-paint (not only on scroll).
    liveVirtLastWindowKey = '';
    renderLiveStandingsTable();
    // After virtual spacers exist, re-apply scroll (browser may have clamped earlier).
    if (viewport) {
        viewport.scrollTop = liveVirtScrollTop;
    }
}

function onLiveStandingsScroll(ev) {
    const el = ev?.target || (typeof document !== 'undefined' ? document.getElementById('liveStandingsViewport') : null);
    if (!el) return;
    liveVirtScrollTop = el.scrollTop || 0;
    if (liveVirtRaf) return;
    liveVirtRaf = (typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame : (fn) => setTimeout(fn, 16))(() => {
        liveVirtRaf = null;
        renderLiveStandingsTable({ fromScroll: true });
    });
}

/**
 * Filtr listy LIVE (PL / status cut / wyszukiwarka) — czysta funkcja pod UI i stress.
 */
function filterLiveStandingsList(liveStandings, opts = {}) {
    const {
        filterOnlyPoles: onlyPl = false,
        statusFilter = 'all',
        searchQuery = '',
        standingsMap = null,
        cutSize = 4,
        simCache = null
    } = opts;

    let list = Array.isArray(liveStandings) ? liveStandings : [];
    if (onlyPl) {
        list = list.filter(p => isPolishPlayer(p, standingsMap));
    }
    if (statusFilter && statusFilter !== 'all') {
        list = list.filter(p => {
            const cached = simCache?.get?.(String(p.player.id));
            const sim = cached?.sim;
            const category = getCutStatusCategory(p, sim, cutSize);
            if (statusFilter === 'cut') return category === 'cut' || category === 'bubble';
            if (statusFilter === 'bubble') return category === 'bubble';
            return true;
        });
    }
    const q = String(searchQuery || '').trim().toLowerCase();
    if (q) {
        list = list.filter(p => formatStandingsPlayerName(p).toLowerCase().includes(q));
    }
    return list;
}

/**
 * Okno wirtualne: które indeksy renderować + paddings (px) dla scrolla.
 * Gwarantuje domRows ≤ LIVE_MAX_DOM_ROWS (przy sensownym viewportHeight).
 */
function getLiveVirtualWindow(totalItems, scrollTop, viewportHeight, rowHeight = LIVE_ROW_HEIGHT, overscan = LIVE_OVERSCAN) {
    const total = Math.max(0, totalItems | 0);
    const rowH = Math.max(1, rowHeight | 0);
    const vh = Math.max(rowH, viewportHeight || LIVE_VIEWPORT_ROWS * rowH);
    if (total === 0) {
        return { start: 0, end: 0, topPad: 0, bottomPad: 0, domRows: 0 };
    }
    const start = Math.max(0, Math.floor((scrollTop || 0) / rowH) - overscan);
    const capacity = Math.min(LIVE_MAX_DOM_ROWS, Math.ceil(vh / rowH) + overscan * 2);
    const end = Math.min(total, start + capacity);
    return {
        start,
        end,
        topPad: start * rowH,
        bottomPad: Math.max(0, (total - end) * rowH),
        domRows: Math.max(0, end - start)
    };
}

/**
 * Numer strony LIVE z pozycji scrolla (bez overscanu okna wirtualnego).
 * win.start jest cofnięty o LIVE_OVERSCAN — nie wolno z niego liczyć active page,
 * bo „Następna” z 1→2 wracało do 1 i wyglądało jak martwy klik.
 */
function getLivePageFromScroll(scrollTop, totalItems, pageSize = PAGE_SIZE, rowHeight = LIVE_ROW_HEIGHT) {
    const total = Math.max(0, totalItems | 0);
    if (total === 0) return 1;
    const size = Math.max(1, pageSize | 0);
    const rowH = Math.max(1, rowHeight | 0);
    const totalPages = Math.max(1, Math.ceil(total / size));
    const firstIndex = Math.max(0, Math.floor((Number(scrollTop) || 0) / rowH));
    return Math.max(1, Math.min(totalPages, Math.floor(firstIndex / size) + 1));
}

const matchOfRound = (data, r) => {
    const entry = data?.roundsMatches?.[r];
    return entry ? extractPairingsList(entry.matches || entry) : [];
};

/**
 * Rywale każdego gracza w rundach 1..throughRound (tabela standings jest po tej rundzie).
 * Źródło: pełne mecze rundy albo skrót z serwera: opponentHistory.rounds[r] = [id1, id2, wynik, ...],
 * gdzie id2 = 0 to bye, a wynik: 1/2 = wygrał pierwszy/drugi, 3 = remis, 0 = bez wyniku.
 * Zwraca null, gdy brakuje choć jednej rundy: niepełna historia dawałaby fałszywe OMW%.
 */
let cachedOpponentHistory = { key: null, rounds: null, value: null };
function buildOpponentHistory(data, throughRound) {
    const last = Number(throughRound) || 0;
    if (!data || last < 1) return null;
    const c = cachedOpponentHistory;
    const key = `${data.eventId || ''}:${last}`;
    if (c.key === key && c.rounds === data.roundsMatches) return c.value;

    const byPlayer = new Map();
    const get = (id) => {
        const k = String(id);
        if (!byPlayer.has(k)) byPlayer.set(k, { opponents: [], played: 0, rounds: [] });
        return byPlayer.get(k);
    };
    const add = (round, a, b, code) => {
        const pa = get(a);
        pa.played++;
        if (!b) {
            pa.rounds.push({ round, opponentId: null, outcome: code === 2 ? 'LOSS' : 'BYE' });
            return;
        }
        const pb = get(b);
        pb.played++;
        pa.opponents.push(String(b));
        pb.opponents.push(String(a));
        const names = { 1: ['WIN', 'LOSS'], 2: ['LOSS', 'WIN'], 3: ['TIE', 'TIE'] }[code] || ['?', '?'];
        pa.rounds.push({ round, opponentId: String(b), outcome: names[0] });
        pb.rounds.push({ round, opponentId: String(a), outcome: names[1] });
    };

    let value = byPlayer;
    for (let r = 1; r <= last; r++) {
        const full = matchOfRound(data, r);
        const packed = data.opponentHistory?.rounds?.[r];
        if (full.length) {
            for (const m of full) {
                const a = matchSlotPlayerId(m, 0);
                const b = matchSlotPlayerId(m, 1);
                const only = a ?? b;
                if (only == null) continue;
                const { winnerId } = getMatchScores(m);
                if (a == null || b == null) { add(r, only, null, m.match_is_loss ? 2 : 1); continue; }
                const draw = m.match_is_intentional_draw || m.match_is_unintentional_draw;
                add(r, a, b, draw ? 3 : (winnerId == null ? 0 : (String(winnerId) === String(a) ? 1 : 2)));
            }
        } else if (Array.isArray(packed) && packed.length >= 3) {
            for (let i = 0; i + 2 < packed.length; i += 3) add(r, packed[i], packed[i + 1], packed[i + 2]);
        } else {
            value = null;
            break;
        }
    }
    cachedOpponentHistory = { key, rounds: data.roundsMatches, value };
    return value;
}

/** Rozegrane rundy z bilansu „W-L-D” (Play Hub wlicza w niego bye), gdy nie mamy historii. */
function roundsPlayedFromRecord(p, fallback) {
    const u = p?.user_event_status;
    if (u && (u.matches_won != null || u.matches_lost != null)) {
        const n = (u.matches_won || 0) + (u.matches_lost || 0) + (u.matches_drawn || 0);
        if (n > 0) return n;
    }
    const parts = String(p?.record || p?.match_record || '').split('-').map(Number);
    if (parts.length >= 2 && parts.every(Number.isFinite)) {
        const n = parts.reduce((a, b) => a + b, 0);
        if (n > 0) return n;
    }
    return Math.max(0, fallback || 0);
}

/**
 * OMW% na żywo: oficjalna tabela + skończone mecze bieżącej rundy.
 * Z historią rywali wynik jest dokładny, bez niej dokładamy tylko rywala z bieżącej rundy.
 */
function applyLiveOmw(liveStandings, finishedPairs, data, standingsRound) {
    const core = getTieSimCore();
    const baseRound = Number(standingsRound) || 0;
    const hist = buildOpponentHistory(data, baseRound);
    const rows = new Map();
    for (const p of liveStandings) {
        const id = String(p.player?.id ?? p.id);
        rows.set(id, { p, played: hist?.get(id)?.played ?? roundsPlayedFromRecord(p, baseRound), now: null });
    }
    for (const [a, b] of finishedPairs) {
        const ra = rows.get(String(a));
        const rb = b != null ? rows.get(String(b)) : null;
        if (ra) { ra.played++; ra.now = rb ? String(b) : null; }
        if (rb) { rb.played++; rb.now = ra ? String(a) : null; }
    }
    const mw = (id) => {
        const r = rows.get(id);
        return r ? core.matchWinPct(r.p.livePoints, r.played) : core.MW_FLOOR;
    };
    for (const [id, r] of rows) {
        const past = hist?.get(id)?.opponents;
        let sum;
        let n;
        if (past) {
            sum = past.reduce((acc, o) => acc + mw(o), 0);
            n = past.length;
        } else {
            n = baseRound;
            sum = (Number(r.p.opponent_match_win_percentage) || 0) * n;
        }
        if (r.now) { sum += mw(r.now); n++; }
        r.p.official_omw = r.p.opponent_match_win_percentage;
        if (n > 0) r.p.opponent_match_win_percentage = sum / n;
    }
}

/**
 * Czysta ścieżka process→LIVE ranking (bez DOM) — do stress / testów.
 */
function computeLiveStandingsList(rawStandings, pairingsList, options = {}) {
    const standingsMap = options.standingsMap || buildStandingsMap(rawStandings || []);
    const isLiveRoundInProgress = Boolean(options.isLiveRoundInProgress);
    const liveScoreDeltas = new Map();
    const finishedPairs = [];
    if (isLiveRoundInProgress && Array.isArray(pairingsList)) {
        for (const m of pairingsList) {
            const p1 = resolvePlayer(getMatchParticipant(m, 1), standingsMap);
            const p2 = resolvePlayer(getMatchParticipant(m, 2), standingsMap);
            const id1 = p1?.id;
            const id2 = p2?.id;
            const { score1, score2, hasScore, winnerId } = getMatchScores(m);
            const status = (m.status || m.state || "").toUpperCase();
            const isComplete = isMatchComplete(m);
            const isDraw = m.match_is_intentional_draw || m.match_is_unintentional_draw || status === "DRAW";
            if (!isComplete) continue;
            if (id1 || id2) finishedPairs.push(id1 ? [id1, id2] : [id2, null]);
            if (isDraw) {
                if (id1) liveScoreDeltas.set(String(id1), 1);
                if (id2) liveScoreDeltas.set(String(id2), 1);
            } else if (score1 > score2 || (winnerId && id1 && String(id1) === String(winnerId))) {
                if (id1) liveScoreDeltas.set(String(id1), 3);
                if (id2) liveScoreDeltas.set(String(id2), 0);
            } else if (score2 > score1 || (winnerId && id2 && String(id2) === String(winnerId))) {
                if (id1) liveScoreDeltas.set(String(id1), 0);
                if (id2) liveScoreDeltas.set(String(id2), 3);
            }
        }
    }

    const src = rawStandings || [];
    const liveStandings = new Array(src.length);
    for (let i = 0; i < src.length; i++) {
        const p = src[i];
        const delta = liveScoreDeltas.get(String(p.player.id)) || 0;
        liveStandings[i] = {
            id: p.id,
            player: p.player,
            user_event_status: p.user_event_status,
            match_points: p.match_points,
            record: p.record,
            match_record: p.match_record,
            rank: p.rank,
            opponent_match_win_percentage: p.opponent_match_win_percentage,
            game_win_percentage: p.game_win_percentage,
            opponent_game_win_percentage: p.opponent_game_win_percentage,
            livePoints: (p.match_points || 0) + delta,
            delta
        };
    }

    if (finishedPairs.length && options.data) {
        applyLiveOmw(liveStandings, finishedPairs, options.data, options.data.standingsRound);
    }

    liveStandings.sort((a, b) => {
        if (b.livePoints !== a.livePoints) return b.livePoints - a.livePoints;
        if ((b.opponent_match_win_percentage || 0) !== (a.opponent_match_win_percentage || 0)) {
            return (b.opponent_match_win_percentage || 0) - (a.opponent_match_win_percentage || 0);
        }
        if ((b.game_win_percentage || 0) !== (a.game_win_percentage || 0)) {
            return (b.game_win_percentage || 0) - (a.game_win_percentage || 0);
        }
        return (b.opponent_game_win_percentage || 0) - (a.opponent_game_win_percentage || 0);
    });

    liveStandings.forEach((p, idx) => {
        p.liveRank = idx + 1;
    });
    return liveStandings;
}

function changeOfficialPage(newPage) {
    let list = cachedOfficialStandings;
    if (filterOnlyPoles) {
        list = list.filter(p => isPolishPlayer(p, cachedStandingsMap));
    }
    const totalPages = Math.ceil((list.length || 0) / PAGE_SIZE);
    currentPages.official = Math.max(1, Math.min(newPage, totalPages || 1));
    renderOfficialStandingsTable();
}

function escapeHtml(val) {
    if (val === null || val === undefined) return '';
    return String(val)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeJsAttr(val) {
    if (val === null || val === undefined) return '';
    return escapeHtml(String(val).replace(/\\/g, '\\\\').replace(/'/g, "\\'"));
}

function setElText(id, text) {
    const el = document.getElementById(id);
    if (el) el.innerText = text;
}

function setElHtml(id, html) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
}

function nowPerfMs() {
    return (typeof performance !== 'undefined' ? performance.now() : Date.now());
}

/** Readable load duration: ms under 1s, otherwise seconds. */
function formatLoadDuration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1000) return `${Math.round(n)} ms`;
    const s = n / 1000;
    return `${s < 10 ? s.toFixed(2) : s.toFixed(1)} s`;
}

let dataLoadSeq = 0;
/** Last ETag per eventId — enables HTTP 304 (skip transfer+JSON parse). */
let lastFetchEtags = new Map();
/** In-flight api.php abort — cancelled when eventId changes / a newer fetch starts. */
let activeFetchController = null;
/** Bumped on event-id switch / new apply — late rAF/idle work from a previous event must no-op. */
let uiApplyGeneration = 0;

/**
 * HTTP 304 / fingerprint "Bez zmian" is only safe when the UI already holds
 * that event's snapshot. After switching tournament IDs, a cached ETag for the
 * *new* id must not keep painting the *previous* tournament.
 */
function canReuseCachedEventSnapshot(requestedEventId, currentData) {
    const want = String(requestedEventId || '').replace(/\D/g, '');
    if (!want) return false;
    const have = currentData && currentData.eventId != null
        ? String(currentData.eventId).replace(/\D/g, '')
        : '';
    return Boolean(have && have === want);
}

function normalizeEventIdDigits(eventId) {
    return String(eventId || '').replace(/\D/g, '');
}

function bumpUiApplyGeneration() {
    uiApplyGeneration += 1;
    return uiApplyGeneration;
}

function getUiApplyGeneration() {
    return uiApplyGeneration;
}

function stampStandingsEventMarker(eventId) {
    if (typeof document === 'undefined') return;
    const marker = normalizeEventIdDigits(eventId);
    for (const id of ['liveStandingsBody', 'officialStandingsBody', 'pairingsBody']) {
        const el = document.getElementById(id);
        if (el) el.dataset.eventId = marker;
    }
    const liveSection = document.getElementById('liveStandingsViewport')
        || document.getElementById('liveStandingsSection');
    if (liveSection) liveSection.dataset.eventId = marker;
}

/**
 * Drop cached standings/pairings so a late deferred render cannot resurrect the
 * previous tournament, and paint an immediate empty/loading standings shell.
 */
function clearStandingsCachesAndDom(nextEventId, opts = {}) {
    const loading = opts.loading !== false;
    cachedPairings = [];
    cachedOfficialStandings = [];
    cachedLiveStandings = [];
    cachedFilteredLiveList = [];
    cachedStandingsMap = new Map();
    cachedPlayerMatchIndex = null;
    cachedPlayerMatchIndexEventKey = null;
    liveVirtScrollTop = 0;
    liveVirtLastWindowKey = '';
    if (liveVirtRaf != null) {
        if (typeof cancelAnimationFrame === 'function') {
            try { cancelAnimationFrame(liveVirtRaf); } catch (e) {}
        }
        liveVirtRaf = null;
    }
    currentPages = { pairings: 1, official: 1, live: 1 };
    simulatedResultsCache = new Map();
    tieSimResultCache.clear();
    currentSelectedPlayerId = null;
    resetStrategyBatchState();

    if (typeof document === 'undefined') {
        stampStandingsEventMarker(nextEventId);
        return;
    }

    const msg = loading
        ? 'Ładowanie tabeli dla nowego turnieju…'
        : 'Brak tabeli dla tego turnieju.';
    const liveBody = document.getElementById('liveStandingsBody');
    if (liveBody) {
        liveBody.innerHTML = `<tr><td colspan="7" style="color: #888; padding: 20px;">${msg}</td></tr>`;
    }
    const officialBody = document.getElementById('officialStandingsBody');
    if (officialBody) {
        officialBody.innerHTML = `<tr><td colspan="6" style="color: #666; padding: 20px;">${msg}</td></tr>`;
    }
    const pairingsBody = document.getElementById('pairingsBody');
    if (pairingsBody) {
        pairingsBody.innerHTML = `<tr><td colspan="5" style="color: #888; padding: 20px;">${msg}</td></tr>`;
    }
    bracketDrawnOnDemand = false;
    hideTopCutBracketTree();
    syncBracketDrawSizeDefault({ force: true });
    // Polish avg + cut-breakdown used to keep the previous event's stats visible.
    renderPolishAvgPointsTable([]);
    renderCutLineBreakdownPanel([], 0, 'hard', 0, 0);
    renderTopCutPredictionPanel(null);
    stampStandingsEventMarker(nextEventId);
}

/**
 * On tournament ID change: invalidate in-flight apply/deferred paint, abort the
 * previous fetch, and clear standings UI immediately so old rows cannot linger.
 */
function resetTournamentViewForEventSwitch(nextEventId) {
    bumpUiApplyGeneration();
    latestData = null;
    lastProcessFingerprint = null;
    lastAutoCutSyncedEventId = null;
    previousPairingsResultSig = new Map();
    freshPairingsKeys = new Set();
    clearStandingsCachesAndDom(nextEventId, { loading: true });
    return uiApplyGeneration;
}

function setLoadButtonBusy(busy) {
    const btn = document.querySelector('button.btn-load');
    if (!btn) return;
    btn.disabled = Boolean(busy);
    btn.setAttribute('aria-busy', busy ? 'true' : 'false');
}

function setStatusLoadBusy(message, phaseTiming = null) {
    const el = document.getElementById('status');
    if (!el) return;
    el.classList.add('is-loading');
    el.classList.remove('is-error');
    el.setAttribute('aria-busy', 'true');
    const phasePill = phaseTiming
        ? `<span class="load-timing-pill" title="Trwa ładowanie — podział czasu na bieżąco">${escapeHtml(phaseTiming)}</span>`
        : '';
    el.innerHTML = `<span class="load-spinner" aria-hidden="true"></span><span class="load-status-text">${escapeHtml(message || 'Ładowanie…')}</span>${phasePill}`;
    setLoadButtonBusy(true);
}

function formatSplitTimingPills(parts) {
    if (!parts || typeof parts !== 'object') return '';
    const pills = [];
    const order = [
        ['api', 'API'],
        ['parse', 'parse'],
        ['render', 'UI'],
        ['server', 'PHP']
    ];
    for (const [key, label] of order) {
        const ms = parts[key];
        if (ms == null || !Number.isFinite(Number(ms))) continue;
        pills.push(`<span class="load-timing-pill load-timing-${escapeHtml(key)}" title="${escapeHtml(label)}">${escapeHtml(label)} ${escapeHtml(formatLoadDuration(ms))}</span>`);
    }
    return pills.join('');
}

function parseServerTimingHeader(value) {
    if (!value) return null;
    const totalMatch = String(value).match(/(?:^|,\s*)total;dur=([0-9.]+)/i);
    if (!totalMatch) return null;
    const n = Number(totalMatch[1]);
    return Number.isFinite(n) ? n : null;
}

function cacheMetaFromHeaders(response, fallback = null) {
    if (!response || !response.headers) return fallback;
    const status = response.headers.get('X-Lorcana-Cache');
    const ageHdr = response.headers.get('X-Lorcana-Cache-Age');
    const ttlHdr = response.headers.get('X-Lorcana-Cache-TTL');
    if (!status && ageHdr == null && ttlHdr == null) return fallback;
    return {
        status: status || (fallback && fallback.status) || null,
        ageSeconds: ageHdr != null ? Number(ageHdr) : (fallback && fallback.ageSeconds),
        ttlSeconds: ttlHdr != null ? Number(ttlHdr) : (fallback && fallback.ttlSeconds),
        fastHit: response.headers.get('X-Lorcana-Fast-Hit') || null,
        serverTimingMs: parseServerTimingHeader(
            response.headers.get('X-Lorcana-Server-Timing') || response.headers.get('Server-Timing')
        )
    };
}

function scheduleAfterFirstPaint(fn, opts = {}) {
    const gen = opts.uiGeneration != null ? opts.uiGeneration : uiApplyGeneration;
    const loadSeq = opts.loadSeq;
    const run = () => {
        if (gen !== uiApplyGeneration) return;
        if (loadSeq != null && loadSeq !== dataLoadSeq) return;
        try { fn(); } catch (e) { console.error(e); }
    };
    if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
            if (gen !== uiApplyGeneration) return;
            if (loadSeq != null && loadSeq !== dataLoadSeq) return;
            if (typeof requestIdleCallback === 'function') {
                requestIdleCallback(run, { timeout: 200 });
            } else {
                setTimeout(run, 0);
            }
        });
        return;
    }
    setTimeout(run, 0);
}

function formatCacheAgeLabel(cacheMeta) {
    if (!cacheMeta || typeof cacheMeta !== 'object') return '';
    const age = Number(cacheMeta.ageSeconds);
    const status = String(cacheMeta.status || '').toUpperCase();
    if (!Number.isFinite(age) || age < 0) {
        return status ? `cache ${status}` : '';
    }
    let ageTxt;
    if (age < 60) ageTxt = `${Math.round(age)}s`;
    else if (age < 3600) ageTxt = `${Math.round(age / 60)}m`;
    else ageTxt = `${(age / 3600).toFixed(1)}h`;
    const tag = status === 'HIT' || status === 'STALE' || status === 'MISS' ? status : 'CACHE';
    return `${tag} · ${ageTxt}`;
}

function setStatusLoadIdle(message, elapsedMs, opts = {}) {
    const el = document.getElementById('status');
    if (!el) return;
    el.classList.remove('is-loading');
    el.classList.toggle('is-error', Boolean(opts.error));
    el.setAttribute('aria-busy', 'false');
    const hasTiming = elapsedMs != null && Number.isFinite(Number(elapsedMs));
    const split = formatSplitTimingPills(opts.timingParts);
    const timing = split || (hasTiming
        ? `<span class="load-timing-pill" title="Pełny cykl klienta: API + parse JSON + UI">⏱ cykl ${escapeHtml(formatLoadDuration(elapsedMs))}</span>`
        : '');
    const totalPill = split && hasTiming
        ? `<span class="load-timing-pill" title="Suma API + parse + UI">cykl ${escapeHtml(formatLoadDuration(elapsedMs))}</span>`
        : '';
    const cacheLabel = formatCacheAgeLabel(opts.cacheMeta);
    const fast = opts.cacheMeta && opts.cacheMeta.fastHit
        ? ` · ${opts.cacheMeta.fastHit}`
        : '';
    const cachePill = cacheLabel
        ? `<span class="load-cache-pill" title="Wiek snapshotu cache na serwerze">${escapeHtml(cacheLabel)}${escapeHtml(fast)}</span>`
        : '';
    el.innerHTML = `<span class="load-status-text">${escapeHtml(message || '')}</span>${timing}${totalPill}${cachePill}`;
    setLoadButtonBusy(false);
}

function resolveLoadElapsedMs(opts = {}) {
    if (opts.loadStartedAt != null && Number.isFinite(Number(opts.loadStartedAt))) {
        return nowPerfMs() - Number(opts.loadStartedAt);
    }
    if (opts.loadMs != null && Number.isFinite(Number(opts.loadMs))) {
        return Number(opts.loadMs);
    }
    return null;
}

function startTracking(ev) {
    const rawEventId = document.getElementById('eventId')?.value
        || siteConfig.activeEventId
        || '';
    const eventId = String(rawEventId || '').replace(/\D/g, '');
    if (!eventId) {
        setStatusLoadIdle('Brak aktywnego turnieju — ustaw ID w /admin.');
        return;
    }
    const eventInput = document.getElementById('eventId');
    if (eventInput) eventInput.value = eventId;
    updateActiveEventDisplay(eventId, siteConfig.predictionAlgorithm);

    if (lastTrackedEventId !== null && String(lastTrackedEventId) !== String(eventId)) {
        // Event changed — cut prefs stay (user choice); clear standings shell + invalidate deferred paint.
        dataLoadSeq++; // invalidate in-flight apply/status from the previous id
        resetTournamentViewForEventSwitch(eventId);
        tieSimResultCache.clear();
        if (activeFetchController) {
            try { activeFetchController.abort(); } catch (e) {}
            activeFetchController = null;
        }
    }
    lastTrackedEventId = eventId;
    try {
        localStorage.setItem('lorcana_last_event_id', eventId);
    } catch (e) {}

    // Explicit user click / Shift → force live source refresh (server-throttled ~8s).
    // Auto-poll and programmatic startTracking() stay on SWR so Melee HTML is re-probed
    // on Aktualizuj (new round buttons / activeRound) without waiting for STALE TTL.
    const userClick = Boolean(ev && (ev.type === 'click' || ev.type === 'pointerup' || ev.type === 'pointerdown'));
    const forceRefresh = Boolean(ev && (ev.shiftKey || userClick));
    fetchData(eventId, { forceRefresh });
    scheduleTrackingPoll(eventId);
}

function isTestsPage() {
    if (typeof document !== 'undefined' && document.body?.dataset?.page === 'tests') return true;
    if (typeof location === 'undefined') return false;
    const path = String(location.pathname || '').replace(/\\/g, '/').toLowerCase();
    return /\/tests(?:\.html|\/|$)/.test(path) || path.endsWith('/tests');
}

/**
 * Lokalne demo ~2000 graczy / Swiss 12 (aktywna runda 12) — bez PlayHub.
 * Tylko strona /tests — nie eksponować na głównej.
 */
function loadDemo2k12() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (!isTestsPage()) {
        console.warn('[demo] loadDemo2k12 dostępne tylko na /tests');
        setStatusLoadIdle('Demo dostępne tylko na stronie /tests', null, { error: true });
        return;
    }

    const factory = (typeof LorcanaDemoFixture !== 'undefined' && LorcanaDemoFixture.createDemo2kRound12)
        ? LorcanaDemoFixture.createDemo2kRound12
        : null;
    if (!factory) {
        setStatusLoadIdle('Brak generatora demo (scripts/stress-fixture.js).', null, { error: true });
        return;
    }

    if (trackingInterval) {
        clearInterval(trackingInterval);
        trackingInterval = null;
    }

    const loadSeq = ++dataLoadSeq;
    const tGen0 = nowPerfMs();
    setStatusLoadBusy('Generowanie demo 2k / 12 rund…');

    // Odłóż ciężką generację, żeby UI zdążył pokazać spinner
    const run = () => {
        if (loadSeq !== dataLoadSeq) return;
        const data = factory();
        const genMs = Math.round(nowPerfMs() - tGen0);

        const cutEl = document.getElementById('cutSize');
        if (cutEl) {
            cutEl.value = String(data.cutSize || 64);
            try { saveCutPrefsFromUi(); } catch (e) {}
        }
        const eventInput = document.getElementById('eventId');
        if (eventInput) eventInput.value = String(data.eventId || 920012);

        // Demo niesie totalRounds=12 — wyczyść lokalny override bez reprocess starego eventu
        try {
            const overrideInput = document.getElementById('totalRoundsOverride');
            if (overrideInput) overrideInput.value = '';
            setStoredRoundsOverride(data.eventId, null);
        } catch (e) {}

        lastTrackedEventId = String(data.eventId);
        lastProcessFingerprint = null;
        lastAutoCutSyncedEventId = null;
        currentSelectedPlayerId = null;
        simulatedResultsCache = new Map();
        tieSimResultCache.clear();

        const liveN = data.demoMeta?.liveMatchCount ?? getActivePairingsList(data).length;
        const liveOpen = data.demoMeta?.liveInProgressCount ?? liveN;
        const uiHint = data.demoMeta?.uiHint || 'Po R11, R12 właśnie wystartowała';
        applyLoadedTournamentData(data, {
            statusPrefix: `Demo 2k: ${uiHint} · mecze R${data.activeRound}: ${liveOpen}/${liveN} IN_PROGRESS (gen ${genMs} ms)`,
            autoSelectBubble: true,
            loadStartedAt: tGen0,
            loadSeq
        });
    };

    if (typeof requestAnimationFrame !== 'undefined') {
        requestAnimationFrame(() => setTimeout(run, 0));
    } else {
        setTimeout(run, 0);
    }
}

/**
 * /tests scenario: DLC London MAIN1 R15 pre-tie (pairings out, no IDs yet).
 * Fixture: tests/fixtures/r15-london-pre-tie.json
 */
async function loadR15LondonPreTie() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (!isTestsPage()) {
        console.warn('[scenario] loadR15LondonPreTie dostępne tylko na /tests');
        setStatusLoadIdle('Scenariusz dostępny tylko na stronie /tests', null, { error: true });
        return;
    }

    if (trackingInterval) {
        clearInterval(trackingInterval);
        trackingInterval = null;
    }

    const loadSeq = ++dataLoadSeq;
    const tGen0 = nowPerfMs();
    setStatusLoadBusy('Ładowanie DLC London R15 bez tajów…');

    try {
        const url = new URL('fixtures/r15-london-pre-tie.json', window.location.href);
        url.searchParams.set('v', '20261117tierorder1');
        const res = await fetch(url.toString(), { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (loadSeq !== dataLoadSeq) return;

        const genMs = Math.round(nowPerfMs() - tGen0);

        // Soft EUC panel is MAIN1-only — pin MAIN1 even if site_config is empty on /tests.
        const main1 = (siteConfig.tournaments || []).find((t) => {
            const mode = String(t.mode || '').toUpperCase();
            return mode === 'MAIN1' && String(t.eventId) === String(data.eventId || 1254364);
        }) || (siteConfig.tournaments || []).find((t) => String(t.mode || '').toUpperCase() === 'MAIN1')
            || {
                id: 't_main1_r15_scenario',
                eventId: data.eventId || 1254364,
                name: 'DLC MAIN1 R15 scenario',
                mode: 'MAIN1',
                cutSize: 8,
                cutRule: 'hard',
                swissRounds: 15
            };
        // Always stamp activeTournament so shouldShowSoftEucPanel() is true even if
        // applyTournamentSelection bails on missing DOM (no tournamentSwitcher on /tests).
        activeTournament = {
            ...main1,
            eventId: data.eventId || main1.eventId || 1254364,
            mode: 'MAIN1'
        };
        siteConfig.activeTournamentId = activeTournament.id;
        siteConfig.activeEventId = Number(activeTournament.eventId);
        try {
            applyTournamentSelection(activeTournament, { track: false, clearLocalCut: true });
        } catch (e) {
            activeTournament = { ...activeTournament, mode: 'MAIN1' };
        }
        // Re-assert MAIN1 after applyTournamentSelection / goal rebuild side-effects.
        if (activeTournament) activeTournament.mode = 'MAIN1';

        const cutEl = document.getElementById('cutSize');
        if (cutEl) {
            cutEl.value = String(data.cutSize || 32);
            try { saveCutPrefsFromUi(); } catch (e) {}
        }
        const cutRuleEl = document.getElementById('cutRule');
        if (cutRuleEl) {
            cutRuleEl.value = 'soft';
            try { saveCutPrefsFromUi(); } catch (e) {}
        }
        const eventInput = document.getElementById('eventId');
        if (eventInput) eventInput.value = String(data.eventId || 1254364);

        try {
            const overrideInput = document.getElementById('totalRoundsOverride');
            if (overrideInput) overrideInput.value = String(data.totalRounds || 15);
            setStoredRoundsOverride(data.eventId, data.totalRounds || 15);
        } catch (e) {}

        lastTrackedEventId = String(data.eventId);
        lastProcessFingerprint = null;
        lastAutoCutSyncedEventId = null;
        currentSelectedPlayerId = null;
        simulatedResultsCache = new Map();
        tieSimResultCache.clear();

        const liveN = data.demoMeta?.liveMatchCount ?? getActivePairingsList(data).length;
        const liveOpen = data.demoMeta?.liveInProgressCount ?? liveN;
        const uiHint = data.demoMeta?.uiHint || data.scenarioMeta?.labelPl || 'R15 pre-tie';
        applyLoadedTournamentData(data, {
            statusPrefix: `Scenariusz R15 bez tajów: ${uiHint} · mecze R${data.activeRound}: ${liveOpen}/${liveN} IN_PROGRESS (load ${genMs} ms)`,
            autoSelectBubble: true,
            loadStartedAt: tGen0,
            loadSeq
        });
        // Ensure Soft EUC host paints even if deferred cut panel raced; MAIN1 must stay on.
        try {
            if (activeTournament) activeTournament.mode = 'MAIN1';
            syncFrontSoftEucHost();
        } catch (e) {}
    } catch (err) {
        if (loadSeq !== dataLoadSeq) return;
        console.error('[scenario] R15 pre-tie load failed', err);
        setStatusLoadIdle('Nie udało się załadować fixtures/r15-london-pre-tie.json: ' + (err?.message || err), null, { error: true });
    }
}

/**
 * Wspólna ścieżka po fetch API / demo: process + opcjonalny auto-wybór bubble.
 * First paint: LIVE standings ASAP; pairings / Polish / bracket / TIE after paint.
 */
function applyLoadedTournamentData(data, opts = {}) {
    const loadMs = resolveLoadElapsedMs(opts);
    if (opts.loadSeq != null && opts.loadSeq !== dataLoadSeq) return;

    if (!data || data.error) {
        setStatusLoadIdle('BŁĄD: ' + (data?.error || 'brak danych'), loadMs, {
            error: true,
            timingParts: opts.timingParts || null,
            cacheMeta: opts.cacheMeta || null
        });
        return;
    }

    const tRender0 = nowPerfMs();
    const uiGeneration = bumpUiApplyGeneration();
    latestData = data;
    const statsPanel = document.getElementById('statsPanel');
    if (statsPanel) statsPanel.style.display = 'block';

    syncRoundsOverrideUi(data);

    const cutSize = parseInt(document.getElementById('cutSize')?.value || String(data.cutSize || 4), 10);
    const cutRule = document.getElementById('cutRule')?.value || 'hard';
    const fingerprint = buildDataFingerprint(data, cutSize, cutRule);
    lastProcessFingerprint = fingerprint;

    // Harvest ink pairings into localStorage before standings paint so dots
    // survive after the active round rolls forward (critical roundsMode).
    // Merge-only: never drop known inks when this payload omits them.
    const inkHarvest = harvestPlayerInksFromData(data);
    if (inkHarvest.harvested > 0 || inkHarvest.updated > 0) {
        scheduleSyncPlayerInksToServer(data.eventId);
    }

    // Core first paint: rebuild maps + LIVE table; pairings/secondary DOM deferred.
    processPairings(data, { deferRender: true });
    processStandings(data, {
        deferSecondary: true,
        uiGeneration,
        loadSeq: opts.loadSeq
    });
    stampStandingsEventMarker(data.eventId);

    const renderCoreMs = nowPerfMs() - tRender0;
    const timingParts = Object.assign({}, opts.timingParts || {}, { render: renderCoreMs });
    if (opts.cacheMeta && opts.cacheMeta.serverTimingMs != null) {
        timingParts.server = opts.cacheMeta.serverTimingMs;
    }

    let bubbleId = null;
    const runTieWork = () => {
        if (uiGeneration !== uiApplyGeneration) return;
        if (opts.loadSeq != null && opts.loadSeq !== dataLoadSeq) return;
        if (opts.autoSelectBubble) {
            const list = (cachedLiveStandings && cachedLiveStandings.length)
                ? cachedLiveStandings
                : (data.standings?.standings || []);
            const idx = Math.min(Math.max(0, cutSize - 1), list.length - 1);
            const bubble = list[idx];
            bubbleId = bubble?.player?.id || bubble?.id || null;
            if (bubbleId != null) {
                selectPlayerForTie(bubbleId);
            }
        } else if (currentSelectedPlayerId) {
            recalculateTieForSelectedPlayer();
        }
    };

    // Secondary panels + pairings after first paint (keeps spinner→LIVE snappy).
    scheduleAfterFirstPaint(() => {
        if (uiGeneration !== uiApplyGeneration) return;
        if (opts.loadSeq != null && opts.loadSeq !== dataLoadSeq) return;
        // Refuse to paint secondary panels from a previous event's cached rows.
        const appliedId = normalizeEventIdDigits(data.eventId);
        const trackedId = normalizeEventIdDigits(lastTrackedEventId || latestData?.eventId);
        if (appliedId && trackedId && appliedId !== trackedId) return;
        if (normalizeEventIdDigits(latestData?.eventId) && appliedId
            && normalizeEventIdDigits(latestData.eventId) !== appliedId) {
            return;
        }
        renderPairingsTable();
        if (cachedLiveStandings && cachedLiveStandings.length) {
            renderPolishAvgPointsTable(cachedLiveStandings);
            renderCutLineBreakdownPanel(
                cachedLiveStandings,
                cachedCutContext.cutSize,
                cachedCutContext.cutRule,
                cachedCutContext.activeRound,
                cachedCutContext.totalRounds
            );
            renderOfficialStandingsTable(data.standings?.standings || [], cutSize, cutRule);
            maybeRefreshDrawnBracket(cachedLiveStandings, cutSize);
            renderTournamentMetaPanel(data, cachedLiveStandings);
            stampStandingsEventMarker(data.eventId);
        } else {
            // Empty/upcoming: clear secondary panels the same way LIVE already clears.
            renderPolishAvgPointsTable([]);
            renderCutLineBreakdownPanel(
                [],
                cutSize,
                cutRule,
                cachedCutContext.activeRound || 0,
                cachedCutContext.totalRounds || 0
            );
            renderOfficialStandingsTable(data.standings?.standings || [], cutSize, cutRule);
            renderTournamentMetaPanel(data, data.standings?.standings || []);
            stampStandingsEventMarker(data.eventId);
        }
        renderTopCutPredictionPanel(data);
        runTieWork();
    }, { uiGeneration, loadSeq: opts.loadSeq });

    if (opts.loadSeq != null && opts.loadSeq !== dataLoadSeq) return;
    if (uiGeneration !== uiApplyGeneration) return;

    const prefix = opts.statusPrefix || 'Zaktualizowano';
    const bubbleNote = opts.autoSelectBubble ? ` | bubble #${cutSize}` : '';
    const finalMs = resolveLoadElapsedMs(opts);
    setStatusLoadIdle(`${prefix}${bubbleNote} · ${new Date().toLocaleTimeString()}`, finalMs, {
        cacheMeta: opts.cacheMeta || data?._cache || null,
        timingParts
    });
}

let lastAutoCutSyncedEventId = null;

async function initDefaultEventAndAutoTrack() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const eventInput = document.getElementById('eventId');
    if (!eventInput) return;

    loadCutPrefsIntoUi();

    const overrideInput = document.getElementById('eventIdOverride');
    if (overrideInput) {
        overrideInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                applySessionEventOverride();
            }
        });
    }

    const urlParams = new URLSearchParams(window.location.search);

    // Demo fixtures tylko na /tests (nie na głównej). Bez ?demo=… /tests startuje jak homepage
    // (switcher + LIVE), żeby shell był ten sam — różnią się tylko przyciski scenariuszy.
    if (isTestsPage()) {
        const demoParam = (urlParams.get('demo') || '').toLowerCase();
        if (demoParam === '2k' || demoParam === '2k12' || demoParam === '2000') {
            // Switcher/admin defaults still useful after fixture load (MAIN1 Soft EUC etc.).
            fetchSiteConfig().then(() => {
                loadCutPrefsIntoUi();
                renderTournamentSwitcher();
            }).catch(() => {});
            loadDemo2k12();
            return;
        }
        if (
            demoParam === 'r15' || demoParam === 'r15-pre-tie' || demoParam === 'r15-london-pre-tie'
            || demoParam === 'london-r15' || demoParam === 'bez-tajow'
        ) {
            fetchSiteConfig().then(() => {
                loadCutPrefsIntoUi();
                renderTournamentSwitcher();
            }).catch(() => {});
            loadR15LondonPreTie();
            return;
        }
    }

    // 1. URL override (?eventId= / ?event=) — tylko sesja, nie zmienia admin config.
    const urlEventId = urlParams.get('eventId') || urlParams.get('event');
    if (urlEventId && /^\d+$/.test(urlEventId.trim())) {
        const cleanId = urlEventId.trim();
        eventInput.value = cleanId;
        updateActiveEventDisplay(cleanId, siteConfig.predictionAlgorithm);
        try { localStorage.setItem('lorcana_last_event_id', cleanId); } catch (e) {}
        // Load admin defaults (algo/cut/rounds) without blocking first track.
        fetchSiteConfig().then((cfg) => {
            updateActiveEventDisplay(cleanId, cfg.predictionAlgorithm);
            loadCutPrefsIntoUi();
            if (latestData) syncRoundsOverrideUi(latestData);
        }).catch(() => {});
        startTracking();
        return;
    }

    // 2. Admin-owned tournaments (multi-event) — source of truth for public visitors.
    await fetchSiteConfig();
    loadCutPrefsIntoUi();
    renderTournamentSwitcher();
    if (activeTournament && activeTournament.eventId) {
        applyTournamentSelection(activeTournament, { track: true, clearLocalCut: false });
        return;
    }
    if (siteConfig.activeEventId) {
        const id = String(siteConfig.activeEventId);
        eventInput.value = id;
        updateActiveEventDisplay(id, siteConfig.predictionAlgorithm);
        try { localStorage.setItem('lorcana_last_event_id', id); } catch (e) {}
        startTracking();
        renderPrizeGoalsPanel();
        return;
    }

    // 3. Fallback: localStorage last id (legacy).
    let localEventId = null;
    try {
        localEventId = localStorage.getItem('lorcana_last_event_id');
    } catch (e) {}
    if (localEventId && /^\d+$/.test(localEventId.trim())) {
        eventInput.value = localEventId.trim();
        updateActiveEventDisplay(localEventId.trim(), siteConfig.predictionAlgorithm);
        startTracking();
    }
}

/** Client abort budget for api.php (cold PlayHub @~3k can exceed old ~10s PHP curl caps). SWR hits stay fast. */
const LORCANA_FETCH_ABORT_MS = 180000;

async function fetchData(eventId, opts = {}) {
    const loadSeq = ++dataLoadSeq;
    const t0 = nowPerfMs();
    const forceRefresh = Boolean(opts.forceRefresh);
    const allowNotModifiedRetry = opts.allowNotModifiedRetry !== false;
    const sourceLabel = getActiveTournamentSource() === 'melee' ? 'Melee' : 'PlayHub';
    setStatusLoadBusy(
        forceRefresh ? `Odświeżanie z ${sourceLabel}…` : 'Pobieranie (API)…'
    );

    if (activeFetchController) {
        try { activeFetchController.abort(); } catch (e) {}
        activeFetchController = null;
    }
    const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    activeFetchController = controller;
    let abortTimer = null;
    if (controller) {
        abortTimer = setTimeout(() => {
            try { controller.abort(); } catch (e) {}
        }, LORCANA_FETCH_ABORT_MS);
    }
    try {
        const rawEventId = String(eventId).replace(/\D/g, '');
        const safeEventId = encodeURIComponent(rawEventId);
        const apiBase = (typeof window !== 'undefined' && window.LORCANA_API_BASE) ? String(window.LORCANA_API_BASE) : '';
        // Default: server disk cache (SWR). Optional force → ?refresh=1 (slow live PlayHub).
        // No cache-busting `t=` — ETag / Cache-Control handle freshness (keeps 304 + short HIT max-age useful).
        const refreshQ = forceRefresh ? '&refresh=1' : '';
        const headers = { Accept: 'application/json' };
        // Only send If-None-Match when UI already shows this event — otherwise a 304 would
        // keep the previous tournament painted (classic switch-race after round-2 ETag work).
        const haveSnapshot = canReuseCachedEventSnapshot(rawEventId, latestData);
        const prevEtag = (!forceRefresh && haveSnapshot) ? lastFetchEtags.get(rawEventId) : null;
        if (prevEtag) headers['If-None-Match'] = prevEtag;
        const fetchOpts = {
            headers,
            cache: haveSnapshot ? 'default' : 'no-cache',
            ...(controller ? { signal: controller.signal } : {})
        };
        const tApi0 = nowPerfMs();
        const response = await fetch(`${apiBase}api.php?eventId=${safeEventId}${refreshQ}`, fetchOpts);
        const apiMs = nowPerfMs() - tApi0;
        const newEtag = response.headers.get('ETag');
        if (newEtag) lastFetchEtags.set(rawEventId, newEtag);
        const headerCacheMeta = cacheMetaFromHeaders(response);

        // 304: snapshot unchanged — skip JSON download/parse and UI recompute.
        if (response.status === 304) {
            if (loadSeq !== dataLoadSeq) return;
            if (!canReuseCachedEventSnapshot(rawEventId, latestData)) {
                // Browser/CDN conditional without matching UI — drop ETag and force a body once.
                lastFetchEtags.delete(rawEventId);
                if (allowNotModifiedRetry && loadSeq === dataLoadSeq) {
                    return fetchData(rawEventId, {
                        forceRefresh: false,
                        allowNotModifiedRetry: false
                    });
                }
                setStatusLoadIdle('Brak snapshotu dla nowego ID — odśwież ponownie.', nowPerfMs() - t0, {
                    error: true,
                    cacheMeta: headerCacheMeta
                });
                return;
            }
            setStatusLoadIdle('Bez zmian · ' + new Date().toLocaleTimeString(), nowPerfMs() - t0, {
                cacheMeta: headerCacheMeta || {
                    status: response.headers.get('X-Lorcana-Cache') || 'HIT',
                    ageSeconds: null,
                    ttlSeconds: null
                },
                timingParts: { api: apiMs, parse: 0, render: 0, server: headerCacheMeta?.serverTimingMs }
            });
            return;
        }

        setStatusLoadBusy('Parsowanie JSON…', `API ${formatLoadDuration(apiMs)}`);
        const tParse0 = nowPerfMs();
        const data = await response.json();
        const parseMs = nowPerfMs() - tParse0;

        if (loadSeq !== dataLoadSeq) return;

        const cacheMeta = cacheMetaFromHeaders(response, data._cache || null) || data._cache || null;

        if (data.error) {
            setStatusLoadIdle('BŁĄD: ' + data.error, nowPerfMs() - t0, {
                error: true,
                cacheMeta,
                timingParts: { api: apiMs, parse: parseMs, server: cacheMeta?.serverTimingMs }
            });
            return;
        }

        // Prefer the requested id — never let a stale/global lastEventId clobber the user's choice.
        try {
            localStorage.setItem('lorcana_last_event_id', rawEventId);
        } catch (e) {}

        // Guard: body must match the id we asked for (wrong CDN/cache body would look like "stuck").
        if (data.eventId != null && String(data.eventId).replace(/\D/g, '') !== rawEventId) {
            setStatusLoadIdle(
                `BŁĄD: API zwróciło event ${data.eventId} zamiast ${rawEventId}.`,
                nowPerfMs() - t0,
                { error: true, cacheMeta }
            );
            return;
        }

        if (lastAutoCutSyncedEventId !== String(safeEventId) && data.roundsMatches) {
            const tcInfo = detectActualTopCutInfo(data.roundsMatches, data.standings?.standings || [], null, data);
            if (tcInfo.isTopCutActive && tcInfo.actualBracketSize) {
                const cutSelect = document.getElementById('cutSize');
                if (cutSelect && Array.from(cutSelect.options || []).some(o => Number(o.value) === tcInfo.actualBracketSize)) {
                    cutSelect.value = String(tcInfo.actualBracketSize);
                }
            }
            lastAutoCutSyncedEventId = String(safeEventId);
        }

        const cutSize = parseInt(document.getElementById('cutSize')?.value || '4');
        const cutRule = document.getElementById('cutRule')?.value || 'hard';
        const fingerprint = buildDataFingerprint(data, cutSize, cutRule);
        if (fingerprint === lastProcessFingerprint && canReuseCachedEventSnapshot(rawEventId, latestData)) {
            if (loadSeq !== dataLoadSeq) return;
            setStatusLoadIdle('Bez zmian · ' + new Date().toLocaleTimeString(), nowPerfMs() - t0, {
                cacheMeta,
                timingParts: { api: apiMs, parse: parseMs, render: 0, server: cacheMeta?.serverTimingMs }
            });
            return;
        }

        setStatusLoadBusy('Render LIVE…', `API ${formatLoadDuration(apiMs)} · parse ${formatLoadDuration(parseMs)}`);
        applyLoadedTournamentData(data, {
            statusPrefix: 'Zaktualizowano',
            loadStartedAt: t0,
            loadSeq,
            cacheMeta,
            timingParts: { api: apiMs, parse: parseMs, server: cacheMeta?.serverTimingMs }
        });
    } catch (error) {
        if (loadSeq !== dataLoadSeq) return;
        const aborted = error && (error.name === 'AbortError' || error.code === 20);
        // Newer fetch / event-switch aborted us — stay quiet (that load owns the status line).
        if (aborted && activeFetchController !== controller) return;
        console.error("Błąd pobierania danych:", error);
        setStatusLoadIdle(
            aborted ? 'Timeout pobierania (zimny PlayHub >3 min). Spróbuj ponownie.' : 'Błąd komunikacji z serwerem.',
            nowPerfMs() - t0,
            { error: true }
        );
    } finally {
        if (abortTimer) clearTimeout(abortTimer);
        if (activeFetchController === controller) activeFetchController = null;
    }
}

// -------------------------------------------------------------
// PANCERNY EKSTRAKTOR WYNIKU GIER (Z OBSŁUGĄ GAMES_WON_BY_WINNER)
// -------------------------------------------------------------

/** Resolve a players[] / relationship slot to a bare player id (Melee used to ship objects). */
function matchSlotPlayerId(match, slotIndex) {
    const idx = Number(slotIndex) || 0;
    const raw = match?.players?.[idx];
    if (raw != null && typeof raw === 'object') {
        const oid = raw.id ?? raw.player_id ?? raw.player?.id;
        if (oid != null && oid !== '') return oid;
    } else if (raw != null && raw !== '') {
        return raw;
    }
    const rel = match?.player_match_relationships?.[idx]?.player;
    if (rel != null && typeof rel === 'object') {
        if (rel.id != null && rel.id !== '') return rel.id;
    } else if (rel != null && rel !== '') {
        return rel;
    }
    if (idx === 0) {
        return match?.player_1?.id ?? match?.team_1_id ?? null;
    }
    return match?.player_2?.id ?? match?.team_2_id ?? null;
}

function getMatchScores(match) {
    const winnerId = match.winning_player ?? match.winner_id ?? match.winner?.id ?? null;
    const wonWinner = match.games_won_by_winner;
    const wonLoser = match.games_won_by_loser;
    const isDraw = !!(match.match_is_intentional_draw || match.match_is_unintentional_draw);

    if (wonWinner !== null && wonWinner !== undefined) {
        const p1Id = matchSlotPlayerId(match, 0);
        const p2Id = matchSlotPlayerId(match, 1);

        if (winnerId !== null && p1Id != null && String(p1Id) === String(winnerId)) {
            return { score1: Number(wonWinner), score2: Number(wonLoser ?? 0), hasScore: true, winnerId };
        }
        if (winnerId !== null && p2Id != null && String(p2Id) === String(winnerId)) {
            return { score1: Number(wonLoser ?? 0), score2: Number(wonWinner), hasScore: true, winnerId };
        }
        // Draw / bye / unresolved winner side — still surface the posted game counts.
        // Play Hub zwraca też 0:0 dla meczów, które dopiero trwają: to nie jest wynik.
        if (isDraw || winnerId == null) {
            const score1 = Number(wonWinner) || 0;
            const score2 = Number(wonLoser) || 0;
            return { score1, score2, hasScore: isDraw || score1 > 0 || score2 > 0, winnerId };
        }
    }

    const s1 = match.team_1_game_wins ?? match.player_1_game_wins ?? match.team_1_score ?? match.score_1 ?? 0;
    const s2 = match.team_2_game_wins ?? match.player_2_game_wins ?? match.team_2_score ?? match.score_2 ?? 0;
    const hasScore = (Number(s1) > 0 || Number(s2) > 0);

    return { score1: Number(s1), score2: Number(s2), hasScore, winnerId };
}

/** Czy mecz ma ostateczny wynik (częściowy wynik LIVE, np. 1:0 w trakcie, jeszcze nim nie jest). */
function isMatchComplete(match) {
    if (!match) return false;
    const status = String(match.status || match.state || '').toUpperCase();
    if (['COMPLETE', 'COMPLETED', 'FINISHED', 'DRAW'].includes(status)) return true;
    if (match.match_is_intentional_draw || match.match_is_unintentional_draw) return true;
    const { score1, score2, hasScore, winnerId } = getMatchScores(match);
    if (winnerId != null) return true;
    if (!hasScore) return false;
    const running = ['IN_PROGRESS', 'STARTED', 'PENDING', 'UPCOMING', 'NOT_STARTED'].includes(status);
    return !running || Math.max(score1, score2) >= 2;
}

function pairingsMatchKey(match, idx = 0) {
    if (!match) return `idx:${idx}`;
    if (match.id != null && match.id !== '') return `id:${match.id}`;
    if (match.Guid != null && match.Guid !== '') return `guid:${match.Guid}`;
    const table = match.table_number ?? match.tableNumber;
    if (table != null && table !== '') return `t:${table}`;
    return `idx:${idx}`;
}

function pairingsResultSignature(match) {
    const { score1, score2, hasScore, winnerId } = getMatchScores(match || {});
    const status = String(match?.status || match?.state || '').toUpperCase();
    const draw = match?.match_is_intentional_draw || match?.match_is_unintentional_draw ? 1 : 0;
    return `${status}|${winnerId ?? ''}|${score1}|${score2}|${hasScore ? 1 : 0}|${draw}`;
}

// -------------------------------------------------------------
// SŁOWNIK I MAPOWANIE GRACZY ZE STANDINGS NA MECZE LIVE
// -------------------------------------------------------------

function buildStandingsMap(standingsList) {
    const map = new Map();
    if (!standingsList || !Array.isArray(standingsList)) return map;
    
    standingsList.forEach(p => {
        const displayName = p.user_event_status?.best_identifier || 
                            p.player?.best_identifier || 
                            p.user_event_status?.user?.username || 
                            p.name || 
                            "Nieznany";
                            
        const playerObj = {
            id: p.player?.id || p.id,
            user_event_status_id: p.user_event_status?.id,
            name: displayName,
            raw: p
        };
        
        if (p.id) map.set(String(p.id), playerObj);
        if (p.player?.id) map.set(String(p.player.id), playerObj);
        if (p.user_event_status?.id) map.set(String(p.user_event_status.id), playerObj);
        if (p.user_event_status?.user?.id) map.set(String(p.user_event_status.user.id), playerObj);
    });
    
    return map;
}

function getMatchParticipant(match, slotIndex) {
    if (slotIndex === 1) {
        return match.players?.[0] ?? match.player_match_relationships?.[0]?.player ?? 
               match.player_1 ?? match.player1 ?? match.team_1 ?? match.team1 ?? null;
    } else {
        return match.players?.[1] ?? match.player_match_relationships?.[1]?.player ?? 
               match.player_2 ?? match.player2 ?? match.team_2 ?? match.team2 ?? null;
    }
}

function resolvePlayer(rawParticipant, standingsMap) {
    if (rawParticipant === null || rawParticipant === undefined) return null;
    
    if (typeof rawParticipant === 'number' || (typeof rawParticipant === 'string' && /^\d+$/.test(rawParticipant))) {
        const found = standingsMap.get(String(rawParticipant));
        if (found) return found;
        return { id: Number(rawParticipant), name: `Gracz #${rawParticipant}` };
    }
    
    if (typeof rawParticipant === 'object') {
        const possibleIds = [
            rawParticipant.id,
            rawParticipant.player_id,
            rawParticipant.user_id,
            rawParticipant.player?.id,
            rawParticipant.user_event_status?.id
        ].filter(Boolean);
        
        for (const id of possibleIds) {
            const found = standingsMap.get(String(id));
            if (found) return found;
        }
        
        const directName = rawParticipant.best_identifier ||
                           rawParticipant.player?.best_identifier ||
                           rawParticipant.user_event_status?.best_identifier ||
                           rawParticipant.name;
                           
        if (directName) {
            return {
                id: rawParticipant.id || rawParticipant.player?.id || null,
                name: directName
            };
        }
    }
    
    if (typeof rawParticipant === 'string') {
        return { id: null, name: rawParticipant };
    }
    
    return { id: null, name: "Nieznany" };
}

function formatStandingsPlayerName(player) {
    let rawName = player.player?.best_identifier || "Nieznany";
    let nickname = player.user_event_status?.best_identifier || rawName;
    
    let displayName = nickname;
    let parts = rawName.trim().split(/\s+/);
    if (parts.length > 1) {
        let firstName = parts[0];
        let lastInitial = parts[parts.length - 1].charAt(0).toUpperCase();
        displayName = `${nickname} (${firstName} ${lastInitial}.)`;
    }

    if (isPolishPlayer(player, cachedStandingsMap) && !POLISH_FLAG_REGEX.test(displayName)) {
        displayName += ' 🇵🇱';
    }
    return displayName;
}

/** Fallback hex when PlayHub omits hex_code on slimmed ink symbols. */
const INK_HEX_FALLBACKS = {
    amber: '#FFBF00',
    amethyst: '#9966CC',
    emerald: '#50C878',
    ruby: '#E0115F',
    sapphire: '#0F52BA',
    steel: '#71797E'
};

/** localStorage: one JSON map per event — keys are playerId, values are compact inks[]. */
const PLAYER_INKS_STORAGE_PREFIX = 'lorcana_player_inks_v1_';
/** In-memory mirror: eventIdDigits → Map(playerId → compact inks). */
const playerInksMemoryByEvent = new Map();

function playerInksStorageKey(eventId) {
    const id = normalizeEventIdDigits(eventId);
    if (!id) return null;
    return PLAYER_INKS_STORAGE_PREFIX + id;
}

function normalizeCompactInks(inks) {
    if (!Array.isArray(inks)) return [];
    const out = [];
    for (let i = 0; i < inks.length && out.length < 2; i++) {
        const ink = inks[i];
        if (!ink || typeof ink !== 'object') continue;
        const key = String(ink.key || ink.name || '').trim().toLowerCase();
        const name = String(ink.name || ink.key || '').trim();
        if (!key && !name) continue;
        out.push({
            key: key || name.toLowerCase(),
            name: name || key,
            hex: resolveInkHex(ink)
        });
    }
    return out;
}

function extractPlayerIdForInks(obj) {
    if (obj == null) return null;
    if (typeof obj === 'number' || (typeof obj === 'string' && /^\d+$/.test(obj))) {
        return String(obj);
    }
    if (typeof obj !== 'object') return null;
    const id = obj.player?.id ?? obj.id ?? obj.player_id ?? obj.user_id ?? null;
    return id != null && id !== '' ? String(id) : null;
}

function loadPlayerInksCache(eventId) {
    const eid = normalizeEventIdDigits(eventId);
    if (!eid) return new Map();
    if (playerInksMemoryByEvent.has(eid)) {
        return playerInksMemoryByEvent.get(eid);
    }
    const map = new Map();
    const key = playerInksStorageKey(eid);
    try {
        if (key && typeof localStorage !== 'undefined') {
            const raw = localStorage.getItem(key);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    for (const [pid, inks] of Object.entries(parsed)) {
                        const n = normalizeCompactInks(inks);
                        if (n.length) map.set(String(pid), n);
                    }
                }
            }
        }
    } catch (e) { /* ignore corrupt / private mode */ }
    playerInksMemoryByEvent.set(eid, map);
    return map;
}

function persistPlayerInksCache(eventId, map) {
    const eid = normalizeEventIdDigits(eventId);
    const key = playerInksStorageKey(eid);
    if (!eid || !key || !map) return;
    playerInksMemoryByEvent.set(eid, map);
    const obj = {};
    for (const [pid, inks] of map.entries()) {
        const n = normalizeCompactInks(inks);
        if (n.length) obj[String(pid)] = n;
    }
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem(key, JSON.stringify(obj));
        }
    } catch (e) { /* quota / private mode */ }
}

function rememberPlayerInks(eventId, playerId, inks) {
    const n = normalizeCompactInks(inks);
    const pid = playerId != null ? String(playerId) : null;
    const eid = normalizeEventIdDigits(eventId);
    if (!n.length || !pid || !eid) return false;
    const map = loadPlayerInksCache(eid);
    map.set(pid, n);
    persistPlayerInksCache(eid, map);
    return true;
}

function lookupCachedPlayerInks(eventId, playerId) {
    const pid = playerId != null ? String(playerId) : null;
    const eid = normalizeEventIdDigits(eventId);
    if (!pid || !eid) return [];
    return loadPlayerInksCache(eid).get(pid) || [];
}

/**
 * Compact ink pairings from slim payload only (no localStorage fallback).
 * @returns {Array<{key:string,name:string,hex?:string|null}>}
 */
function getPlayerInksFromPayload(playerOrStanding) {
    if (!playerOrStanding || typeof playerOrStanding !== 'object') return [];
    const candidates = [
        playerOrStanding.inks,
        playerOrStanding.user_event_status?.inks,
        playerOrStanding.player?.inks
    ];
    for (let i = 0; i < candidates.length; i++) {
        const list = candidates[i];
        if (Array.isArray(list) && list.length > 0) {
            return normalizeCompactInks(list);
        }
    }
    return [];
}

/**
 * Compact ink pairings: live payload first, then localStorage cache (eventId+playerId).
 * @returns {Array<{key:string,name:string,hex?:string|null}>}
 */
function getPlayerInks(playerOrStanding, opts = {}) {
    const live = getPlayerInksFromPayload(playerOrStanding);
    if (live.length) return live;
    const eventId = opts.eventId ?? latestData?.eventId;
    const pid = opts.playerId ?? extractPlayerIdForInks(playerOrStanding);
    if (eventId && pid != null) {
        return lookupCachedPlayerInks(eventId, pid);
    }
    return [];
}

/**
 * Scan standings / pairings / roundsMatches / server playerInks for ink pairings
 * and merge into localStorage keyed by eventId → { playerId: inks[] }.
 * Never drops previously known player inks when a later payload omits them.
 */
function harvestPlayerInksFromData(data) {
    if (!data) return { harvested: 0, totalCached: 0, updated: 0 };
    const eventId = data.eventId;
    const eid = normalizeEventIdDigits(eventId);
    if (!eid) return { harvested: 0, totalCached: 0, updated: 0 };

    const map = loadPlayerInksCache(eid);
    let harvested = 0;
    let updated = 0;

    const ingest = (obj, explicitId) => {
        if (!obj && explicitId == null) return;
        const pid = explicitId != null ? String(explicitId) : extractPlayerIdForInks(obj);
        const inks = getPlayerInksFromPayload(obj || {});
        if (!pid || !inks.length) return;
        const prev = map.get(pid);
        if (!prev) harvested += 1;
        else if (inkPairingSortKey(prev) !== inkPairingSortKey(inks)) updated += 1;
        map.set(pid, inks);
    };

    const ingestMatch = (match) => {
        if (!match || typeof match !== 'object') return;
        ingest(getMatchParticipant(match, 1));
        ingest(getMatchParticipant(match, 2));
        const players = match.players;
        if (Array.isArray(players)) {
            for (let i = 0; i < players.length; i++) ingest(players[i]);
        }
        const rels = match.player_match_relationships;
        if (Array.isArray(rels)) {
            for (let i = 0; i < rels.length; i++) {
                const rel = rels[i];
                if (!rel || typeof rel !== 'object') continue;
                const pid = extractPlayerIdForInks(rel.player) || extractPlayerIdForInks(rel);
                ingest({
                    player: rel.player,
                    user_event_status: rel.user_event_status,
                    inks: rel.player?.inks || rel.user_event_status?.inks || rel.inks
                }, pid);
            }
        }
    };

    // Server durable map (when present) seeds localStorage for shared-hosting browsers.
    const serverMap = data.playerInks || data.player_inks;
    if (serverMap && typeof serverMap === 'object' && !Array.isArray(serverMap)) {
        for (const [pid, inks] of Object.entries(serverMap)) {
            ingest({ inks }, pid);
        }
    }

    const standings = data.standings?.standings || [];
    for (let i = 0; i < standings.length; i++) ingest(standings[i]);

    const pairings = getActivePairingsList(data);
    for (let i = 0; i < pairings.length; i++) ingestMatch(pairings[i]);

    if (data.roundsMatches && typeof data.roundsMatches === 'object') {
        const rounds = Object.values(data.roundsMatches);
        for (let r = 0; r < rounds.length; r++) {
            const rData = rounds[r];
            const matches = extractPairingsList(rData?.matches ?? rData);
            for (let m = 0; m < matches.length; m++) ingestMatch(matches[m]);
        }
    }

    persistPlayerInksCache(eid, map);
    return { harvested, updated, totalCached: map.size };
}

/** Debounced POST of local ink cache → host durable sidecar (survives browser clears). */
let syncPlayerInksTimer = null;
let syncPlayerInksLastSig = '';

function playerInksCacheToObject(eventId) {
    const map = loadPlayerInksCache(eventId);
    const obj = {};
    for (const [pid, inks] of map.entries()) {
        const n = normalizeCompactInks(inks);
        if (n.length) obj[String(pid)] = n;
    }
    return obj;
}

function scheduleSyncPlayerInksToServer(eventId, { force = false } = {}) {
    const eid = normalizeEventIdDigits(eventId);
    if (!eid || typeof fetch !== 'function') return;
    if (syncPlayerInksTimer) clearTimeout(syncPlayerInksTimer);
    syncPlayerInksTimer = setTimeout(() => {
        syncPlayerInksTimer = null;
        syncPlayerInksToServer(eid, { force }).catch(() => {});
    }, force ? 0 : 1200);
}

async function syncPlayerInksToServer(eventId, { force = false } = {}) {
    const eid = normalizeEventIdDigits(eventId);
    if (!eid || typeof fetch !== 'function') return null;
    const inks = playerInksCacheToObject(eid);
    const keys = Object.keys(inks);
    if (!keys.length) return null;
    const sig = eid + ':' + keys.length + ':' + keys.slice(0, 8).join(',');
    if (!force && sig === syncPlayerInksLastSig) return null;
    syncPlayerInksLastSig = sig;
    const apiBase = '';
    try {
        const res = await fetch(`${apiBase}api.php?action=merge_player_inks&eventId=${encodeURIComponent(eid)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ inks }),
            cache: 'no-store',
            keepalive: true
        });
        if (!res.ok) return null;
        return await res.json();
    } catch (e) {
        return null;
    }
}

function inkPairingSortKey(inks) {
    const list = normalizeCompactInks(inks);
    if (!list.length) return '';
    return list.map(i => i.key).slice().sort().join('/');
}

/**
 * Field meta: unique players with known ink pairings (standings ∪ cache).
 */
function computeTournamentInkMeta(eventId, standingsList) {
    const rows = Array.isArray(standingsList) ? standingsList : [];
    const eid = normalizeEventIdDigits(eventId);
    const cache = eid ? loadPlayerInksCache(eid) : new Map();
    const pairCounts = new Map();
    const inkCounts = new Map();
    let known = 0;
    const seen = new Set();

    const bumpPair = (inks) => {
        const list = normalizeCompactInks(inks);
        if (!list.length) return false;
        known += 1;
        const key = inkPairingSortKey(list);
        const label = list.map(i => i.name || i.key).join(' / ');
        const prev = pairCounts.get(key) || { key, label, inks: list, count: 0 };
        prev.count += 1;
        pairCounts.set(key, prev);
        for (let i = 0; i < list.length; i++) {
            const ink = list[i];
            const ik = ink.key;
            const ip = inkCounts.get(ik) || { key: ik, name: ink.name || ik, hex: ink.hex, count: 0 };
            ip.count += 1;
            inkCounts.set(ik, ip);
        }
        return true;
    };

    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const pid = extractPlayerIdForInks(row);
        if (pid) seen.add(pid);
        const live = getPlayerInksFromPayload(row);
        if (live.length) bumpPair(live);
        else if (pid && cache.has(pid)) bumpPair(cache.get(pid));
    }

    // Cached players not (yet) in standings still count toward field meta.
    for (const [pid, inks] of cache.entries()) {
        if (seen.has(pid)) continue;
        bumpPair(inks);
    }

    const totalPlayers = Math.max(rows.length, known);
    const pairs = Array.from(pairCounts.values())
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
        .map(p => ({
            ...p,
            pct: known > 0 ? Math.round((p.count / known) * 1000) / 10 : 0
        }));
    const singles = Array.from(inkCounts.values())
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        .map(s => ({
            ...s,
            pct: known > 0 ? Math.round((s.count / known) * 1000) / 10 : 0
        }));

    return {
        eventId: eid,
        totalPlayers,
        known,
        unknown: Math.max(0, rows.length - known),
        pairs,
        singles
    };
}

function renderTournamentMetaPanel(data, standingsList) {
    if (typeof document === 'undefined') return;
    const section = document.getElementById('tournamentMetaSection');
    const root = document.getElementById('tournamentMetaRoot');
    if (!root) return;

    // Old tournaments / explicit no ink support — hide Meta entirely (no "coming soon" copy).
    if (data && data.hasInkPairings === false) {
        if (section) section.hidden = true;
        root.hidden = true;
        root.innerHTML = '';
        return;
    }

    if (section) section.hidden = false;

    const eventId = data?.eventId;
    const list = Array.isArray(standingsList)
        ? standingsList
        : (data?.standings?.standings || []);
    const meta = computeTournamentInkMeta(eventId, list);

    if (!meta.known) {
        // Unknown/legacy payload (no flag) or ink event still gathering colors.
        root.innerHTML = `
            <div class="tournament-meta-empty">
                Brak jeszcze rozpoznanych atramentów w tym evencie.
                Pojawią się, gdy PlayHub poda ink pairings (albo gdy wrócisz do wcześniej widzianej rundy — cache lokalny).
            </div>`;
        root.hidden = false;
        return;
    }

    const maxPair = meta.pairs.reduce((m, p) => Math.max(m, p.count), 0) || 1;
    const pairsHtml = meta.pairs.map(p => {
        const width = Math.max(4, Math.round((p.count / maxPair) * 100));
        const dots = renderInkBadgesHtml(p.inks);
        return `<div class="meta-bar-row" title="${escapeHtml(p.label)}: ${p.count} (${p.pct}%)">
            <div class="meta-bar-label">${dots}<span class="meta-bar-name">${escapeHtml(p.label)}</span></div>
            <div class="meta-bar-track"><div class="meta-bar-fill" style="width:${width}%"></div></div>
            <div class="meta-bar-stat"><strong>${p.count}</strong><span>${p.pct}%</span></div>
        </div>`;
    }).join('');

    const maxInk = meta.singles.reduce((m, s) => Math.max(m, s.count), 0) || 1;
    const singlesHtml = meta.singles.map(s => {
        const width = Math.max(4, Math.round((s.count / maxInk) * 100));
        const hex = escapeHtml(resolveInkHex(s));
        return `<div class="meta-bar-row meta-bar-row--ink" title="${escapeHtml(s.name)}: ${s.count}">
            <div class="meta-bar-label">
                <span class="ink-dot" style="background:${hex}" title="${escapeHtml(s.name)}"></span>
                <span class="meta-bar-name">${escapeHtml(s.name)}</span>
            </div>
            <div class="meta-bar-track"><div class="meta-bar-fill" style="width:${width}%;background:${hex}"></div></div>
            <div class="meta-bar-stat"><strong>${s.count}</strong><span>${s.pct}%</span></div>
        </div>`;
    }).join('');

    root.innerHTML = `
        <div class="tournament-meta-summary">
            Znamy atramenty dla <strong>${meta.known}</strong>
            z <strong>${meta.totalPlayers}</strong> graczy
            ${meta.unknown > 0 ? `(brak danych: ${meta.unknown})` : ''}.
            Procenty liczone względem graczy z znanym deckiem.
        </div>
        <div class="tournament-meta-grid">
            <div class="tournament-meta-col">
                <h4 class="tournament-meta-col-title">Pary atramentów</h4>
                <div class="meta-bar-list">${pairsHtml}</div>
            </div>
            <div class="tournament-meta-col">
                <h4 class="tournament-meta-col-title">Udział kolorów</h4>
                <div class="meta-bar-list">${singlesHtml}</div>
            </div>
        </div>`;
    root.hidden = false;
}

function resolveInkHex(ink) {
    if (!ink || typeof ink !== 'object') return '#888888';
    const raw = ink.hex || ink.hex_code || '';
    if (typeof raw === 'string' && /^#?[0-9A-Fa-f]{6}$/.test(raw)) {
        return raw.startsWith('#') ? raw : `#${raw}`;
    }
    const key = String(ink.key || ink.name || '').toLowerCase();
    return INK_HEX_FALLBACKS[key] || '#888888';
}

/** Small Lorcana ink dots for standings / LIVE rows (no remote images). */
function renderInkBadgesHtml(inks) {
    const list = Array.isArray(inks) ? inks.slice(0, 2) : [];
    if (!list.length) return '';
    const title = escapeHtml(list.map(i => i.name || i.key || '').filter(Boolean).join(' / '));
    const dots = list.map(ink => {
        const hex = escapeHtml(resolveInkHex(ink));
        const name = escapeHtml(ink.name || ink.key || '');
        return `<span class="ink-dot" style="background:${hex}" title="${name}"></span>`;
    }).join('');
    return `<span class="ink-pair" title="${title}">${dots}</span>`;
}

function formatPlayerCellHtml(player, formattedName, { strong = false, eventId = null, playerId = null } = {}) {
    const safeName = escapeHtml(formattedName || '');
    const nameHtml = strong ? `<strong class="player-name-text">${safeName}</strong>` : `<span class="player-name-text">${safeName}</span>`;
    const eid = eventId || latestData?.eventId;
    const inkHtml = renderInkBadgesHtml(getPlayerInks(player, {
        eventId: eid,
        playerId: playerId ?? extractPlayerIdForInks(player)
    }));
    if (!inkHtml) return nameHtml;
    return `<span class="player-cell-with-inks">${inkHtml}${nameHtml}</span>`;
}

function extractPairingsList(raw) {
    if (!raw) return [];
    if (Array.isArray(raw)) return raw;
    if (raw.results && Array.isArray(raw.results)) return raw.results;
    if (raw.matches && Array.isArray(raw.matches)) return raw.matches;
    if (raw.data && Array.isArray(raw.data)) return raw.data;
    if (raw.pairings) {
        if (Array.isArray(raw.pairings)) return raw.pairings;
        if (raw.pairings.results && Array.isArray(raw.pairings.results)) return raw.pairings.results;
    }
    return [];
}

/**
 * Active-round pairings. Slim API payloads omit duplicated pairings.results and
 * point at roundsMatches[activeRound] via sourceRound — keep TIE/LIVE deltas correct.
 */
function getActivePairingsList(data) {
    if (!data) return [];
    const direct = extractPairingsList(data.pairings);
    if (direct.length > 0) return direct;

    const sourceRound = Number(
        data.pairings?.sourceRound ?? data.activeRound ?? 0
    );
    if (sourceRound > 0 && data.roundsMatches && typeof data.roundsMatches === 'object') {
        const rData = data.roundsMatches[sourceRound] || data.roundsMatches[String(sourceRound)];
        const fromRound = extractPairingsList(rData?.matches);
        if (fromRound.length > 0) return fromRound;
    }
    return [];
}

// -------------------------------------------------------------
// TABELA MECZÓW LIVE
// -------------------------------------------------------------

function processPairings(data, opts = {}) {
    setElText('pairingsRoundNum', data.activeRound || "-");
    const pairingsList = getActivePairingsList(data);
    const standingsList = data.standings?.standings || [];
    const standingsMap = buildStandingsMap(standingsList);

    // Harvest whenever PlayHub shows inks on active pairings / matches.
    if (data?.eventId) {
        const res = harvestPlayerInksFromData({
            eventId: data.eventId,
            pairings: data.pairings,
            roundsMatches: data.roundsMatches,
            standings: data.standings
        });
        if (res.harvested > 0 || res.updated > 0) {
            scheduleSyncPlayerInksToServer(data.eventId);
        }
    }

    // Soft-diff vs previous pairings so newly posted scores can flash in-place.
    const nextSig = new Map();
    const nextFresh = new Set();
    for (let i = 0; i < pairingsList.length; i++) {
        const match = pairingsList[i];
        const key = pairingsMatchKey(match, i);
        const sig = pairingsResultSignature(match);
        nextSig.set(key, sig);
        const prevSig = previousPairingsResultSig.get(key);
        if (prevSig != null && prevSig !== sig) {
            const { hasScore, winnerId } = getMatchScores(match);
            const statusRaw = String(match.status || match.state || '').toUpperCase();
            const becameComplete = statusRaw === 'COMPLETE' || statusRaw === 'FINISHED'
                || statusRaw === 'COMPLETED' || winnerId != null || hasScore
                || match.match_is_intentional_draw || match.match_is_unintentional_draw;
            if (becameComplete || hasScore) nextFresh.add(key);
        }
    }
    // Only keep flash memory when we already had a snapshot (avoid flashing whole table on first load).
    freshPairingsKeys = previousPairingsResultSig.size > 0 ? nextFresh : new Set();
    previousPairingsResultSig = nextSig;

    cachedPairings = pairingsList;
    cachedStandingsMap = standingsMap;
    // Invalidate OMWP history index — rebuilt lazily on inspector open.
    cachedPlayerMatchIndex = null;
    cachedPlayerMatchIndexEventKey = null;

    let completedCount = 0;
    const n = pairingsList.length;
    for (let i = 0; i < n; i++) {
        const match = pairingsList[i];
        const raw2 = getMatchParticipant(match, 2);
        const isBye = match.is_bye || match.bye || match.match_is_bye || !raw2 || match.round_type === 'BYE';
        const { hasScore, winnerId } = getMatchScores(match);
        const statusRaw = (match.status || match.state || "").toUpperCase();
        const isComplete = isMatchComplete(match);
        if (isBye || isComplete) completedCount++;
    }

    if (n === 0) {
        setElText('matchesProgress', "0 zakończonych");
    } else {
        setElText('matchesProgress', `${completedCount}/${n} wpisane`);
    }

    if (!opts.deferRender) {
        renderPairingsTable();
    }
}

function renderPairingsTable() {
    const tbody = document.getElementById('pairingsBody');
    if (!tbody) return;

    const scrollHost = tbody.closest('.table-responsive') || tbody.parentElement;
    const preservedScrollTop = scrollHost ? scrollHost.scrollTop : 0;

    let list = (cachedPairings || []).map((match, origIdx) => ({ match, origIdx }));
    if (filterOnlyPoles) {
        list = list.filter(({ match }) => {
            const raw1 = getMatchParticipant(match, 1);
            const raw2 = getMatchParticipant(match, 2);
            const p1 = resolvePlayer(raw1, cachedStandingsMap);
            const p2 = resolvePlayer(raw2, cachedStandingsMap);
            return isPolishPlayer(p1, cachedStandingsMap) || (p2 && isPolishPlayer(p2, cachedStandingsMap));
        });
    }

    if (pairingsSearchQuery) {
        const q = pairingsSearchQuery.replace(/^#/, '');
        list = list.filter(({ match, origIdx }) => {
            const tableNum = String(match.table_number || match.tableNumber || (origIdx + 1)).toLowerCase();
            if (tableNum === q || `#${tableNum}`.includes(pairingsSearchQuery)) return true;
            const p1 = resolvePlayer(getMatchParticipant(match, 1), cachedStandingsMap);
            const raw2 = getMatchParticipant(match, 2);
            const p2 = raw2 ? resolvePlayer(raw2, cachedStandingsMap) : null;
            const n1 = (p1?.name || '').toLowerCase();
            const n2 = (p2?.name || '').toLowerCase();
            return n1.includes(pairingsSearchQuery) || n2.includes(pairingsSearchQuery);
        });
    }

    if (!list || list.length === 0) {
        let emptyMsg = "Oczekiwanie na wygenerowanie parowań dla tej rundy...";
        if (pairingsSearchQuery) emptyMsg = "Brak stołów lub graczy pasujących do wyszukiwania.";
        else if (filterOnlyPoles) emptyMsg = "Brak meczów z udziałem polskich graczy w tej rundzie.";
        tbody.innerHTML = `<tr><td colspan="5" style="color: #888; padding: 20px;">${emptyMsg}</td></tr>`;
        renderPagination('pairingsPagination', 0, 1, 'changePairingsPage');
        return;
    }

    const totalItems = list.length;
    const totalPages = Math.ceil(totalItems / PAGE_SIZE);
    currentPages.pairings = Math.max(1, Math.min(currentPages.pairings, totalPages));

    const start = (currentPages.pairings - 1) * PAGE_SIZE;
    const pageItems = list.slice(start, start + PAGE_SIZE);

    const frag = document.createDocumentFragment();

    pageItems.forEach(({ match, origIdx }) => {
        const globalIdx = origIdx;
        const tr = document.createElement('tr');
        const matchKey = pairingsMatchKey(match, globalIdx);
        if (freshPairingsKeys.has(matchKey)) {
            tr.classList.add('pairings-row-fresh');
        }
        const tableNum = match.table_number || match.tableNumber || (globalIdx + 1);
        
        const raw1 = getMatchParticipant(match, 1);
        const raw2 = getMatchParticipant(match, 2);
        
        const p1 = resolvePlayer(raw1, cachedStandingsMap);
        const isBye = match.is_bye || match.bye || !raw2 || match.round_type === 'BYE';
        const p2 = isBye ? { id: null, name: "BYE (Wolny los)" } : resolvePlayer(raw2, cachedStandingsMap);
        
        let name1 = p1 ? p1.name : "Nieznany";
        if (isPolishPlayer(p1, cachedStandingsMap) && !POLISH_FLAG_REGEX.test(name1)) {
            name1 += ' 🇵🇱';
        }

        let name2 = isBye ? "BYE" : (p2 ? p2.name : "Nieznany");
        if (!isBye && isPolishPlayer(p2, cachedStandingsMap) && !POLISH_FLAG_REGEX.test(name2)) {
            name2 += ' 🇵🇱';
        }
        
        const { score1, score2, hasScore, winnerId } = getMatchScores(match);
        const statusRaw = (match.status || match.state || "").toUpperCase();
        const isComplete = isMatchComplete(match);
        const isDraw = match.match_is_intentional_draw || match.match_is_unintentional_draw || statusRaw === "DRAW";

        let statusBadge = "";
        let displayScore = `${score1} : ${score2}`;

        if (isBye) {
            statusBadge = `<span class="badge badge-bye">BYE</span>`;
            displayScore = `2 : 0`;
        } else if (isComplete) {
            statusBadge = `<span class="badge badge-complete">Koniec</span>`;
            
            if (isDraw) {
                displayScore = `<span style="color:#f1c40f;">REMIS</span>`;
            } else {
                displayScore = `${score1} : ${score2}`;
            }
        } else {
            statusBadge = `<span class="badge badge-live">Live</span>`;
        }

        const p1Won = isComplete && !isDraw && (score1 > score2 || (winnerId && p1 && String(p1.id) === String(winnerId)));
        const p2Won = isComplete && !isDraw && (score2 > score1 || (winnerId && p2 && String(p2.id) === String(winnerId)));
        
        const p1Style = p1Won ? 'color: #2ecc71; font-weight: bold;' : '';
        const p2Style = p2Won ? 'color: #2ecc71; font-weight: bold;' : '';

        const safeName1 = escapeHtml(name1);
        const safeName2 = escapeHtml(name2);
        const safeTableNum = escapeHtml(tableNum);
        const inkSrc1 = p1?.raw || raw1 || p1;
        const inkSrc2 = isBye ? null : (p2?.raw || raw2 || p2);
        const cell1 = formatPlayerCellHtml(inkSrc1, name1, {
            eventId: latestData?.eventId,
            playerId: p1?.id ?? extractPlayerIdForInks(inkSrc1)
        });
        const cell2 = isBye
            ? `<span class="player-name-text">${safeName2}</span>`
            : formatPlayerCellHtml(inkSrc2, name2, {
                eventId: latestData?.eventId,
                playerId: p2?.id ?? extractPlayerIdForInks(inkSrc2)
            });

        tr.innerHTML = `
            <td><strong>#${safeTableNum}</strong></td>
            <td class="player-cell-truncate" style="${p1Style}" title="${safeName1}">${cell1}</td>
            <td class="score-box">${displayScore}</td>
            <td class="player-cell-truncate" style="${p2Style}" title="${safeName2}">${cell2}</td>
            <td>${statusBadge}</td>
        `;
        frag.appendChild(tr);
    });

    // In-place patch: swap rows without blanking the table first (avoids empty flicker).
    tbody.replaceChildren(frag);
    if (scrollHost) {
        scrollHost.scrollTop = preservedScrollTop;
    }

    renderPagination('pairingsPagination', totalItems, currentPages.pairings, 'changePairingsPage');
}

// -------------------------------------------------------------
// GŁÓWNA OBSŁUGA STANDINGS (ROZDZIELENIE NA LIVE I OFICJALNĄ)
// -------------------------------------------------------------

function getDefaultTotalRounds(playerCount) {
    if (!playerCount || playerCount <= 8) return 3;
    if (playerCount <= 16) return 4;
    if (playerCount <= 32) return 5;
    if (playerCount <= 64) return 6;
    if (playerCount <= 128) return 7;
    if (playerCount <= 226) return 8;
    if (playerCount <= 409) return 9;
    return 10;
}

function calculateTournamentDrawStats(data, pairingsList) {
    const standings = data.standings?.standings || [];
    let playerWins = 0, playerLosses = 0, playerDraws = 0;

    standings.forEach(p => {
        const u = p.user_event_status;
        if (u) {
            playerWins += (u.matches_won || 0);
            playerLosses += (u.matches_lost || 0);
            playerDraws += (u.matches_drawn || 0);
        } else if (p.match_record) {
            const parts = p.match_record.split('-').map(Number);
            playerWins += parts[0] || 0;
            playerLosses += parts[1] || 0;
            playerDraws += parts[2] || 0;
        }
    });

    let totalMatches = Math.round((playerWins + playerLosses + playerDraws) / 2);
    let drawMatches = Math.round(playerDraws / 2);

    // Jeśli w bieżącej rundzie na żywo są mecze, które nie zostały jeszcze uwzględnione w oficjalnej tabeli:
    if (data.activeRound > (data.standingsRound || 0) && pairingsList && pairingsList.length > 0) {
        pairingsList.forEach(m => {
            const status = (m.status || m.state || '').toUpperCase();
            const { score1, score2, hasScore, winnerId } = getMatchScores(m);
            const isComplete = isMatchComplete(m);
            const isDraw = m.match_is_intentional_draw || m.match_is_unintentional_draw || status === 'DRAW';
            if (isComplete) {
                totalMatches++;
                if (isDraw) drawMatches++;
            }
        });
    }

    const pct = totalMatches > 0 ? ((drawMatches / totalMatches) * 100).toFixed(1) : '0.0';
    return { drawMatches, totalMatches, pct };
}

function processStandings(data, opts = {}) {
    const cutSize = parseInt(document.getElementById('cutSize')?.value || '4');
    const cutRule = document.getElementById('cutRule')?.value || 'hard';
    const rawStandings = data.standings?.standings || [];
    const deferSecondary = Boolean(opts.deferSecondary);
    const uiGeneration = opts.uiGeneration != null ? opts.uiGeneration : uiApplyGeneration;
    const loadSeq = opts.loadSeq;
    
    const activeRound = resolveActiveRound(data);
    const totalRounds = getEffectiveTotalRounds(data);
    const standingsRound = data.standingsRound || 0;
    const isCompleted = Boolean(data.isCompleted || data.displayStatus === 'complete');

    // Sprawdzamy, czy w bieżącej rundzie mecze jeszcze trwają i nie są ujęte w oficjalnej tabeli standings.
    // W turniejach historycznych lub gdy standings zostały już wygenerowane dla bieżącej rundy (standingsRound >= activeRound),
    // oficjalne punkty w tabeli zawierają już komplet wyników – doliczanie delty zdublowałoby punkty z ostatniej rundy!
    // Mecze Top Cutu nie zmieniają tabeli Swissa.
    const isTopCutPhase = activeRound > totalRounds && !isCompleted;
    const isLiveRoundInProgress = Boolean(activeRound > standingsRound && !isTopCutPhase && !isCompleted);

    setElText('eventNameDisplay', data.eventName || 'Turniej');
    setElText('totalPlayersDisplay', resolvePlayerCount(data, rawStandings.length));
    setElText('activeRoundInfo', isTopCutPhase ? 'Top Cut' : `${activeRound}/${totalRounds}`);
    
    const roundsLeftCount = Math.max(0, totalRounds - activeRound);
    let roundsLeftLabel = "";
    if (activeRound <= 0 && !isCompleted) {
        roundsLeftLabel = "Nie rozpoczęty";
    } else if (isTopCutPhase) {
        roundsLeftLabel = "Swiss skończony";
    } else if (isCompleted) {
        roundsLeftLabel = "Turniej zakończony";
    } else if (!isLiveRoundInProgress && roundsLeftCount === 0) {
        roundsLeftLabel = "Swiss skończony";
    } else if (roundsLeftCount === 0) {
        roundsLeftLabel = "Ostatnia runda!";
    } else if (roundsLeftCount === 1) {
        roundsLeftLabel = "2 z tą";
    } else {
        roundsLeftLabel = `${roundsLeftCount + 1} z tą`;
    }
    setElText('roundsLeftInfo', roundsLeftLabel);
    setElText('officialRoundNum', data.standingsRound || "-");
    
    if (!rawStandings || rawStandings.length === 0) {
        // Must clear previous tournament rows — early return used to leave old LIVE DOM mounted.
        // Keep pairings caches from processPairings; only standings tables go empty.
        cachedOfficialStandings = [];
        cachedLiveStandings = [];
        cachedFilteredLiveList = [];
        liveVirtLastWindowKey = '';
        cachedCutContext.cutSize = cutSize;
        cachedCutContext.cutRule = cutRule;
        cachedCutContext.activeRound = activeRound;
        cachedCutContext.totalRounds = totalRounds;
        setElText('bubbleScore', '—');
        setElText('projectedBubbleScore', '—');
        setElText('playersInCut', '0');
        setElText('tournamentDrawsInfo', '0 (0%)');
        if (typeof document !== 'undefined') {
            const liveBody = document.getElementById('liveStandingsBody');
            if (liveBody) {
                liveBody.innerHTML = '<tr><td colspan="7" style="color: #888; padding: 20px;">Brak tabeli dla tego turnieju.</td></tr>';
            }
            const officialBody = document.getElementById('officialStandingsBody');
            if (officialBody) {
                officialBody.innerHTML = '<tr><td colspan="6" style="color: #666; padding: 20px;">Brak oficjalnej tabeli.</td></tr>';
            }
        }
        // Same clear path as LIVE: do not leave prior event Polish/cut stats mounted.
        renderPolishAvgPointsTable([]);
        renderCutLineBreakdownPanel([], cutSize, cutRule, activeRound, totalRounds);
        stampStandingsEventMarker(data.eventId);
        return;
    }

    const pairingsList = getActivePairingsList(data);
    // Reuse map from processPairings when it was just built for the same payload.
    const standingsMap = (cachedStandingsMap && cachedStandingsMap.size > 0)
        ? cachedStandingsMap
        : buildStandingsMap(rawStandings);
    cachedStandingsMap = standingsMap;
    const standings = rawStandings;

    // 1. Zbieramy delty punktowe z zakończonych meczów w bieżącej rundzie (tylko gdy runda na żywo jest w toku)
    const liveScoreDeltas = new Map();
    const finishedPairs = [];
    if (isLiveRoundInProgress) {
        for (let i = 0; i < pairingsList.length; i++) {
            const m = pairingsList[i];
            const p1 = resolvePlayer(getMatchParticipant(m, 1), standingsMap);
            const p2 = resolvePlayer(getMatchParticipant(m, 2), standingsMap);
            const id1 = p1?.id;
            const id2 = p2?.id;

            const { score1, score2, hasScore, winnerId } = getMatchScores(m);
            const status = (m.status || m.state || "").toUpperCase();
            const isComplete = isMatchComplete(m);
            const isDraw = m.match_is_intentional_draw || m.match_is_unintentional_draw || status === "DRAW";

            if (!isComplete) continue;
            if (id1 || id2) finishedPairs.push(id1 ? [id1, id2] : [id2, null]);
            if (isDraw) {
                if (id1) liveScoreDeltas.set(String(id1), 1);
                if (id2) liveScoreDeltas.set(String(id2), 1);
            } else if (score1 > score2 || (winnerId && id1 && String(id1) === String(winnerId))) {
                if (id1) liveScoreDeltas.set(String(id1), 3);
                if (id2) liveScoreDeltas.set(String(id2), 0);
            } else if (score2 > score1 || (winnerId && id2 && String(id2) === String(winnerId))) {
                if (id1) liveScoreDeltas.set(String(id1), 0);
                if (id2) liveScoreDeltas.set(String(id2), 3);
            }
        }
    }

    // 2. LIVE STANDINGS — shallow row (no object spread of full standing)
    const eventIdForInks = data.eventId;
    const liveStandings = new Array(standings.length);
    for (let i = 0; i < standings.length; i++) {
        const p = standings[i];
        const playerId = p.player?.id ?? p.id;
        const delta = liveScoreDeltas.get(String(playerId)) || 0;
        // Merge payload inks with localStorage cache so dots survive round rolls.
        const inks = getPlayerInks(p, { eventId: eventIdForInks, playerId });
        liveStandings[i] = {
            id: p.id,
            player: p.player,
            user_event_status: p.user_event_status,
            inks: inks.length ? inks : undefined,
            match_points: p.match_points,
            record: p.record,
            match_record: p.match_record,
            rank: p.rank,
            opponent_match_win_percentage: p.opponent_match_win_percentage,
            game_win_percentage: p.game_win_percentage,
            opponent_game_win_percentage: p.opponent_game_win_percentage,
            livePoints: (p.match_points || 0) + delta,
            delta
        };
    }

    if (finishedPairs.length) applyLiveOmw(liveStandings, finishedPairs, data, standingsRound);

    // Sortujemy tabelę LIVE według zasad tiebreakerów Lorcany (Match Points -> OMW% -> GW% -> OGW%)
    liveStandings.sort((a, b) => {
        if (b.livePoints !== a.livePoints) return b.livePoints - a.livePoints;
        if ((b.opponent_match_win_percentage || 0) !== (a.opponent_match_win_percentage || 0)) {
            return (b.opponent_match_win_percentage || 0) - (a.opponent_match_win_percentage || 0);
        }
        if ((b.game_win_percentage || 0) !== (a.game_win_percentage || 0)) {
            return (b.game_win_percentage || 0) - (a.game_win_percentage || 0);
        }
        return (b.opponent_game_win_percentage || 0) - (a.opponent_game_win_percentage || 0);
    });

    liveStandings.forEach((p, idx) => {
        p.liveRank = idx + 1;
    });

    // 3. Obliczenia progu Cut
    let bubbleIndex = Math.min(cutSize - 1, liveStandings.length - 1);
    let currentBubbleScore = liveStandings[bubbleIndex].livePoints;
    let playersInCut = cutRule === 'soft' 
        ? liveStandings.filter(p => p.livePoints >= currentBubbleScore).length 
        : cutSize;

    const projectedFinalBubble = projectEndOfSwissCutBubble({
        liveBubble: currentBubbleScore,
        activeRound,
        totalRounds,
        standingsRound,
        liveInProgress: isLiveRoundInProgress,
        liveMatchesTotal: pairingsList.length,
        liveMatchesComplete: countCompletedPairings(pairingsList)
    });

    setElText('bubbleScore', currentBubbleScore);
    setElText('projectedBubbleScore', projectedFinalBubble);
    setElText('playersInCut', playersInCut);

    const drawStats = calculateTournamentDrawStats(data, pairingsList);
    setElText('tournamentDrawsInfo', `${drawStats.drawMatches} (${drawStats.pct}%)`);
    const drawCardEl = document.getElementById('tournamentDrawsInfo');
    if (drawCardEl) {
        drawCardEl.title = `${drawStats.drawMatches} z ${drawStats.totalMatches} meczów zakończyło się remisem`;
    }

    // 4. Bez MC dla całej sali — wcześniej N×600 sims na main thread padało przy ~700.
    // Symulacja TIE liczy się wyłącznie w recalculateTieForSelectedPlayer (wybrany gracz).
    simulatedResultsCache.clear();
    tieSimResultCache.clear();

    // 5. LIVE first (virtualized). Secondary panels: caller may defer after first paint.
    renderLiveStandingsTable(liveStandings, cutSize, cutRule, activeRound, totalRounds);
    stampStandingsEventMarker(data.eventId);
    updatePolesFilterUI();

    if (deferSecondary) {
        return;
    }

    const deferFn = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (fn) => setTimeout(fn, 0);

    deferFn(() => {
        if (uiGeneration !== uiApplyGeneration) return;
        if (loadSeq != null && loadSeq !== dataLoadSeq) return;
        const appliedId = normalizeEventIdDigits(data.eventId);
        const haveId = normalizeEventIdDigits(latestData?.eventId);
        if (appliedId && haveId && appliedId !== haveId) return;
        renderPolishAvgPointsTable(liveStandings);
        renderCutLineBreakdownPanel(liveStandings, cutSize, cutRule, activeRound, totalRounds);
        renderOfficialStandingsTable(rawStandings, cutSize, cutRule);
        maybeRefreshDrawnBracket(liveStandings, cutSize);
        renderTopCutPredictionPanel(data);
        stampStandingsEventMarker(data.eventId);
    });
}

// -------------------------------------------------------------
// TABELA 1: LIVE STANDINGS & STRATEGIA
// -------------------------------------------------------------

function renderLiveStandingsTable(liveStandings, cutSize, cutRule, activeRound, totalRounds) {
    const fromScroll = !!(liveStandings && typeof liveStandings === 'object' && !Array.isArray(liveStandings) && liveStandings.fromScroll);
    if (!fromScroll) {
        if (liveStandings) cachedLiveStandings = liveStandings;
        if (cutSize !== undefined) cachedCutContext.cutSize = cutSize;
        if (cutRule !== undefined) cachedCutContext.cutRule = cutRule;
        if (activeRound !== undefined) cachedCutContext.activeRound = activeRound;
        if (totalRounds !== undefined) cachedCutContext.totalRounds = totalRounds;
    }

    const ctx = cachedCutContext;
    const tbody = document.getElementById('liveStandingsBody');
    if (!tbody) return;
    const markerEventId = normalizeEventIdDigits(
        (latestData && latestData.eventId != null) ? latestData.eventId : lastTrackedEventId
    );
    if (markerEventId) tbody.dataset.eventId = markerEventId;

    const list = filterLiveStandingsList(cachedLiveStandings, {
        filterOnlyPoles,
        statusFilter: currentLiveStatusFilter,
        searchQuery: liveTableSearchQuery,
        standingsMap: cachedStandingsMap,
        cutSize: ctx.cutSize,
        simCache: simulatedResultsCache
    });
    cachedFilteredLiveList = list;

    const infoEl = document.getElementById('liveWindowInfo');
    const viewport = document.getElementById('liveStandingsViewport');

    syncPrizeChipsLegends();

    if (!list || list.length === 0) {
        let emptyMsg = "Trwa symulacja wyników live...";
        if (liveTableSearchQuery) emptyMsg = "Brak graczy pasujących do wyszukiwanej frazy.";
        else if (filterOnlyPoles) emptyMsg = "Brak graczy z Polski w tabeli LIVE.";
        else if (currentLiveStatusFilter !== 'all') emptyMsg = "Brak graczy pasujących do wybranego filtra statusu.";

        tbody.innerHTML = '<tr><td colspan="8" style="color: #888; padding: 20px;">' + emptyMsg + '</td></tr>';
        if (infoEl) infoEl.style.display = 'none';
        renderPagination('livePagination', 0, 1, 'changeLivePage');
        liveVirtLastWindowKey = '';
        return;
    }

    const totalItems = list.length;
    const viewportHeight = viewport
        ? (viewport.clientHeight || LIVE_VIEWPORT_ROWS * LIVE_ROW_HEIGHT)
        : LIVE_VIEWPORT_ROWS * LIVE_ROW_HEIGHT;
    if (viewport && !fromScroll) {
        liveVirtScrollTop = viewport.scrollTop || liveVirtScrollTop;
    }

    const win = getLiveVirtualWindow(totalItems, liveVirtScrollTop, viewportHeight, LIVE_ROW_HEIGHT, LIVE_OVERSCAN);
    const pageFromScroll = getLivePageFromScroll(liveVirtScrollTop, totalItems);
    const windowKey = totalItems + ':' + win.start + ':' + win.end + ':' + ctx.cutSize + ':' + (currentSelectedPlayerId || '') + ':p' + pageFromScroll;
    if (fromScroll && windowKey === liveVirtLastWindowKey) {
        return;
    }
    liveVirtLastWindowKey = windowKey;

    // Page from scroll index — never from win.start (overscan would pin page 1).
    currentPages.live = pageFromScroll;

    const prizeCtx = getPrizeChipEvalContext();
    const frag = document.createDocumentFragment();
    if (win.topPad > 0) {
        const topSpacer = document.createElement('tr');
        topSpacer.className = 'live-virt-spacer';
        topSpacer.innerHTML = '<td colspan="8" style="height:' + win.topPad + 'px;"></td>';
        frag.appendChild(topSpacer);
    }

    for (let i = win.start; i < win.end; i++) {
        const player = list[i];
        const displayRank = player.liveRank || (i + 1);
        const playerId = player.player?.id ?? player.id;
        const tr = document.createElement('tr');
        tr.className = "clickable-row";
        tr.style.height = LIVE_ROW_HEIGHT + 'px';
        tr.title = "Kliknij = nagrody („O co jeszcze gramy”) + Can I take a TIE";
        tr.onclick = () => selectPlayerForTie(playerId);

        const formattedName = formatStandingsPlayerName(player);
        const omwp = ((player.opponent_match_win_percentage || 0) * 100).toFixed(1) + "%";
        const gwp = ((player.game_win_percentage || 0) * 100).toFixed(1) + "%";
        const ogwp = ((player.opponent_game_win_percentage || 0) * 100).toFixed(1) + "%";

        const cached = simulatedResultsCache.get(String(playerId));
        const sim = cached?.sim;

        const inCut = (displayRank <= ctx.cutSize);
        const { ptsNeededText, strategyText, rowClass } = derivePlayerStrategy(sim, inCut);
        const cutBadgeHtml = getCutStatusBadge(player, sim, inCut, ctx.cutSize, sim?.matchesLeft);
        const prizeChipsHtml = renderPrizeStatusChipsHtml(playerId, prizeCtx);

        let pointsDisplay = '<strong>' + player.livePoints + '</strong>';
        if (player.delta > 0) {
            pointsDisplay += ' <span style="font-size: 11px; color: #2ecc71;">(+' + player.delta + ')</span>';
        }

        tr.className += " " + rowClass;
        if (currentSelectedPlayerId && String(playerId) === String(currentSelectedPlayerId)) {
            tr.style.outline = "2px solid #3498db";
            tr.style.backgroundColor = "rgba(52, 152, 219, 0.2)";
        }

        const safeName = escapeHtml(formattedName);
        const safePlayerId = escapeJsAttr(playerId);
        const nameCellHtml = formatPlayerCellHtml(player, formattedName, {
            strong: true,
            eventId: latestData?.eventId,
            playerId
        });

        tr.innerHTML =
            '<td><strong>' + displayRank + '</strong></td>' +
            '<td class="player-cell-truncate" style="text-align: left;" title="' + safeName + '">' + nameCellHtml + '</td>' +
            '<td>' + pointsDisplay + '</td>' +
            '<td class="prize-chips-cell">' + prizeChipsHtml + '</td>' +
            '<td class="tiebreaker omwp-clickable" title="Kliknij, aby otworzyć Inspektora Tiebreakerów (OMW% / GW% / OGW%)" onclick="event.stopPropagation(); openOmwpInspector(\'' + safePlayerId + '\')">' + omwp + ' / ' + gwp + ' / ' + ogwp + ' \uD83D\uDD0D</td>' +
            '<td><strong>' + ptsNeededText + '</strong></td>' +
            '<td class="strategy">' + strategyText + '</td>' +
            '<td>' + cutBadgeHtml + '</td>';
        frag.appendChild(tr);
    }

    if (win.bottomPad > 0) {
        const bottomSpacer = document.createElement('tr');
        bottomSpacer.className = 'live-virt-spacer';
        bottomSpacer.innerHTML = '<td colspan="8" style="height:' + win.bottomPad + 'px;"></td>';
        frag.appendChild(bottomSpacer);
    }

    tbody.innerHTML = '';
    tbody.appendChild(frag);

    if (infoEl) {
        infoEl.style.display = 'block';
        infoEl.textContent = 'Widok wirtualny: wiersze ' + (win.start + 1) + '-' + win.end + ' z ' + totalItems + ' (w DOM <= ' + LIVE_MAX_DOM_ROWS + ')';
    }

    renderPagination('livePagination', totalItems, currentPages.live, 'changeLivePage');
}

// -------------------------------------------------------------
// TABELA 2: OFICJALNA TABELA RAVENSBURGERA (CZYSTE DANE API)
// -------------------------------------------------------------

function renderOfficialStandingsTable(standings, cutSize, cutRule) {
    if (standings) cachedOfficialStandings = standings;
    if (cutSize !== undefined) cachedCutContext.cutSize = cutSize;
    if (cutRule !== undefined) cachedCutContext.cutRule = cutRule;

    const ctx = cachedCutContext;
    const tbody = document.getElementById('officialStandingsBody');
    if (!tbody) return;

    syncPrizeChipsLegends();

    if (!cachedOfficialStandings || cachedOfficialStandings.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" style="color: #666; padding: 20px;">Brak oficjalnej tabeli.</td></tr>`;
        renderPagination('officialPagination', 0, 1, 'changeOfficialPage');
        return;
    }

    // Kopia posortowana według oficjalnej kolejności API
    let officialList = [...cachedOfficialStandings].sort((a, b) => (a.rank || 0) - (b.rank || 0));
    if (filterOnlyPoles) {
        officialList = officialList.filter(p => isPolishPlayer(p, cachedStandingsMap));
    }

    if (officialList.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" style="color: #888; padding: 20px;">Brak graczy z Polski w oficjalnej tabeli.</td></tr>`;
        renderPagination('officialPagination', 0, 1, 'changeOfficialPage');
        return;
    }

    let bubbleIndex = Math.min(ctx.cutSize - 1, cachedOfficialStandings.length - 1);
    let bubbleScore = cachedOfficialStandings[bubbleIndex]?.match_points ?? 0;

    const totalItems = officialList.length;
    const totalPages = Math.ceil(totalItems / PAGE_SIZE);
    currentPages.official = Math.max(1, Math.min(currentPages.official, totalPages));

    const start = (currentPages.official - 1) * PAGE_SIZE;
    const pageItems = officialList.slice(start, start + PAGE_SIZE);
    const prizeCtx = getPrizeChipEvalContext();
    // Oficjalna tabela: oceń chipy względem oficjalnych standings (nie LIVE).
    prizeCtx.standings = cachedOfficialStandings;

    tbody.innerHTML = "";

    pageItems.forEach((player, pageIdx) => {
        const displayRank = player.rank || (start + pageIdx + 1);
        const playerId = player.player?.id ?? player.id;
        const tr = document.createElement('tr');
        tr.className = 'clickable-row';
        tr.title = 'Kliknij = „O co jeszcze gramy”';
        tr.onclick = () => selectPlayerForTie(playerId);
        const formattedName = formatStandingsPlayerName(player);
        const safeName = escapeHtml(formattedName);
        const safePlayerId = escapeJsAttr(playerId);
        const safeRecord = escapeHtml(player.record || player.match_record || "-");
        const omwp = ((player.opponent_match_win_percentage || 0) * 100).toFixed(1) + "%";
        const gwp = ((player.game_win_percentage || 0) * 100).toFixed(1) + "%";
        const ogwp = ((player.opponent_game_win_percentage || 0) * 100).toFixed(1) + "%";
        const nameCellHtml = formatPlayerCellHtml(player, formattedName, {
            eventId: latestData?.eventId,
            playerId
        });
        const prizeChipsHtml = renderPrizeStatusChipsHtml(playerId, prizeCtx);
        
        const inCut = ctx.cutRule === 'soft' 
            ? player.match_points >= bubbleScore 
            : (displayRank <= ctx.cutSize);

        tr.className += inCut ? " safe" : (player.match_points >= bubbleScore ? " bubble" : " dead");
        tr.innerHTML = `
            <td>${displayRank}</td>
            <td class="player-cell-truncate" style="text-align: left;" title="${safeName}">${nameCellHtml}</td>
            <td><strong>${player.match_points}</strong></td>
            <td class="prize-chips-cell">${prizeChipsHtml}</td>
            <td>${safeRecord}</td>
            <td class="tiebreaker omwp-clickable" title="Kliknij, aby otworzyć Inspektora Tiebreakerów (OMW% / GW% / OGW%)" onclick="event.stopPropagation(); openOmwpInspector('${safePlayerId}')">${omwp} / ${gwp} / ${ogwp} 🔍</td>
            <td>${inCut ? 'W Cut' : 'Poza Cut'}</td>
        `;
        tbody.appendChild(tr);
    });

    renderPagination('officialPagination', totalItems, currentPages.official, 'changeOfficialPage');
}

// -------------------------------------------------------------
// MODUŁ: CAN I TAKE A TIE? (MUTUAL SIMULATOR ENGINE)
// -------------------------------------------------------------

function onPlayerSearchInput() {
    const query = document.getElementById('playerSearchInput')?.value.toLowerCase().trim() || '';
    const dropdown = document.getElementById('playerSuggestions');
    if (!dropdown) return;
    
    if (!latestData || !latestData.standings?.standings || query.length < 1) {
        dropdown.style.display = 'none';
        return;
    }

    const standings = latestData.standings.standings;
    const matches = standings.filter(p => {
        let name = (p.player?.best_identifier || "").toLowerCase();
        let nick = (p.user_event_status?.best_identifier || "").toLowerCase();
        return name.includes(query) || nick.includes(query);
    });

    if (matches.length === 0) {
        dropdown.style.display = 'none';
        return;
    }

    dropdown.innerHTML = "";
    matches.slice(0, 8).forEach(p => {
        const item = document.createElement('div');
        item.className = "suggestion-item";
        item.innerText = `${formatStandingsPlayerName(p)} — ${p.match_points} pkt`;
        item.onclick = () => {
            selectPlayerForTie(p.player.id);
            dropdown.style.display = 'none';
            const input = document.getElementById('playerSearchInput');
            if (input) input.value = formatStandingsPlayerName(p);
        };
        dropdown.appendChild(item);
    });
    dropdown.style.display = 'block';
}

/**
 * @param {string|number} playerId
 * @param {{ scrollToTie?: boolean, scrollLiveRow?: boolean }} [opts]
 *   scrollToTie (default true) — page scroll to Can I Tie; batch finish passes false.
 *   scrollLiveRow (default true) — jump virtual LIVE viewport to the row.
 */
function selectPlayerForTie(playerId, opts = {}) {
    const scrollToTie = opts.scrollToTie !== false;
    const scrollLiveRow = opts.scrollLiveRow !== false;
    currentSelectedPlayerId = playerId;

    // Przewiń wirtualne okno LIVE do wybranego gracza
    const list = cachedFilteredLiveList.length
        ? cachedFilteredLiveList
        : filterLiveStandingsList(cachedLiveStandings, {
            filterOnlyPoles,
            statusFilter: currentLiveStatusFilter,
            searchQuery: liveTableSearchQuery,
            standingsMap: cachedStandingsMap,
            cutSize: cachedCutContext.cutSize,
            simCache: simulatedResultsCache
        });

    if (scrollLiveRow && list && list.length > 0) {
        const pIdx = list.findIndex(p => String(p.player?.id || p.id) === String(playerId));
        if (pIdx !== -1) {
            const viewport = document.getElementById('liveStandingsViewport');
            const targetTop = Math.max(0, pIdx * LIVE_ROW_HEIGHT - LIVE_ROW_HEIGHT * 2);
            if (viewport) {
                viewport.scrollTop = targetTop;
            }
            liveVirtScrollTop = targetTop;
            currentPages.live = Math.floor(pIdx / PAGE_SIZE) + 1;
        }
    }
    renderLiveStandingsTable();
    renderPrizeGoalsPanel(playerId);
    renderTopCutPredictionPanel();

    const resultArea = document.getElementById('tieResultArea');
    if (resultArea) resultArea.style.display = 'block';
    
    recalculateTieForSelectedPlayer();

    // Manual pick: keep TIE in view. Batch finish must not yank the page upward.
    if (scrollToTie) {
        const tiePanel = document.getElementById('tieModule');
        if (tiePanel) tiePanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
}

function showTieSimLoadingBanner() {
    const banner = document.getElementById('tieRecommendationBanner');
    if (!banner) return;
    banner.className = 'recommendation-box rec-risk';
    const algo = siteConfig.predictionAlgorithm || 'hybrid';
    const label = algo === 'exact'
        ? 'enumeracja exact / Monte Carlo'
        : (algo === 'hybrid' ? 'tryb hybrid (exact lub MC)' : 'Monte Carlo');
    banner.innerHTML = `⏳ <strong>Liczenie strategii TIE…</strong> ${label} w tle (UI pozostaje responsywne).`;
}

function applyTieSimulationResults(simResults, targetPlayer, myOpponent, myMatch, activeRound, totalRounds, cutSize, timingMs = null) {
    if (!simResults || !targetPlayer) return;
    if (String(currentSelectedPlayerId) !== String(targetPlayer.player?.id || targetPlayer.id)) return;

    simulatedResultsCache.set(String(currentSelectedPlayerId), { sim: simResults, opp: myOpponent });
    if (timingMs != null && Number.isFinite(timingMs)) {
        lastTieSimMs = timingMs;
        try { console.log(`[Can I Tie] symulacja: ${timingMs} ms`); } catch (e) {}
        const timingEl = document.getElementById('tieSimTimingDisplay');
        if (timingEl) {
            timingEl.style.display = 'inline';
            timingEl.textContent = `Can I Tie: ${timingMs} ms`;
        }
    }

    const formattedName = formatStandingsPlayerName(targetPlayer);
    setElText('selectedPlayerName', formattedName);
    setElText('selectedPlayerTable', myMatch ? `(Stół #${myMatch.table_number || myMatch.tableNumber || '?'} vs ${myOpponent?.name || 'BYE'})` : "");
    const baseOmw = ((targetPlayer.opponent_match_win_percentage || 0) * 100).toFixed(1);
    const baseGw = ((targetPlayer.game_win_percentage || 0) * 100).toFixed(1);
    const baseOgw = ((targetPlayer.opponent_game_win_percentage || 0) * 100).toFixed(1);
    let scopeNote = '';
    if (simResults.scoped) {
        scopeNote = ` | scope ${simResults.scopedPlayerCount}/${simResults.fullPlayerCount}`;
    }
    let methodNote = '';
    if (simResults.method === 'exact') {
        methodNote = ' | exact';
    } else if (simResults.method === 'montecarlo_fallback') {
        methodNote = ' | MC (fallback)';
    } else if (simResults.method === 'montecarlo') {
        methodNote = ` | MC×${simResults.simCountUsed || '?'}`;
    }
    if (simResults.fromCache) methodNote += ' · cache';
    setElText('selectedPlayerBaseStats', `Stan bazowy: ${targetPlayer.match_points} pkt | OMW: ${baseOmw}% | GW: ${baseGw}% | OGW: ${baseOgw}%${scopeNote}${methodNote}`);

    const tieRoundContextEl = document.getElementById('tieRoundContext');
    if (tieRoundContextEl) {
        if (simResults.matchesLeft === 0) {
            tieRoundContextEl.innerHTML = `
                <span class="round-pill">🎯 Wszystkie rundy rozegrane (${totalRounds}/${totalRounds})</span>
                <span class="round-pill" style="background: rgba(46, 204, 113, 0.2); color: #2ecc71; border-color: #2ecc71;">🏆 Turniej / Faza Swiss zakończona</span>
            `;
        } else {
            let matchStatePill = "";
            if (simResults.isCurrentMatchFinished) {
                matchStatePill = `<span style="color: #2ecc71;">✅ Twój mecz w R${activeRound} jest zakończony.</span>`;
            } else if (myMatch) {
                const safeTbl = escapeHtml(myMatch.table_number || myMatch.tableNumber || '?');
                const safeOpp = escapeHtml(myOpponent?.name || 'BYE');
                matchStatePill = `<span>⚔️ Stół #${safeTbl} vs <strong>${safeOpp}</strong></span>`;
            }

            let roundWord = simResults.matchesLeft === 1 ? 'mecz' : (simResults.matchesLeft >= 2 && simResults.matchesLeft <= 4 ? 'mecze' : 'meczów');
            tieRoundContextEl.innerHTML = `
                <span class="round-pill">🎯 Runda ${activeRound} z ${totalRounds}</span>
                <span class="round-pill">⏳ Pozostało do rozegrania: ${simResults.matchesLeft} ${roundWord}</span>
                ${matchStatePill}
            `;
        }
    }

    const currentMatchScenariosWrapper = document.getElementById('currentMatchScenariosWrapper');
    if (currentMatchScenariosWrapper) {
        currentMatchScenariosWrapper.style.display = simResults.matchesLeft === 0 ? 'none' : 'block';
    }

    renderDoubleTiePrompt(simResults, targetPlayer, myOpponent, totalRounds);
    renderMultiRoundScenarios(simResults);

    const currentMatchBasePts = targetPlayer.match_points;
    setElText('tieCurrentRoundNum', activeRound);
    setElText('chanceTieDisplay', simResults.chanceTie + "%");
    setElText('ptsTieDisplay', `Pkt po TIE: ${currentMatchBasePts + 1}`);
    setElText('oppTieChanceDisplay', myOpponent ? `Rywal po TIE: ${simResults.oppChanceTie}%` : `Brak rywala`);

    setElText('chanceWinDisplay', simResults.chanceWin + "%");
    setElText('ptsWinDisplay', `Pkt po WIN: ${currentMatchBasePts + 3}`);

    setElText('chanceLossDisplay', simResults.chanceLoss + "%");
    setElText('ptsLossDisplay', `Pkt po LOSS: ${currentMatchBasePts}`);

    updateRecommendationBanner(simResults, myMatch, targetPlayer, myOpponent, activeRound, totalRounds);
    if (timingMs != null && Number.isFinite(timingMs)) {
        const banner = document.getElementById('tieRecommendationBanner');
        if (banner && banner.innerHTML) {
            banner.innerHTML += ` <span class="tie-timing-pill" title="Czas Monte Carlo Can I Tie">⏱ ${timingMs} ms</span>`;
        }
    }
    renderPlayDrawSeedingPanel(targetPlayer, myOpponent, simResults.isCurrentMatchFinished, cachedLiveStandings, cutSize);
    maybeRefreshDrawnBracket(cachedLiveStandings, cutSize);
    recalculateNextRoundPairingsPredictor(simResults, targetPlayer, activeRound, totalRounds);
    renderLiveStandingsTable();
}

function recalculateTieForSelectedPlayer() {
    // Debounce rapid re-entry (poll + click + cut change) — one sim at a time per tab.
    if (tieRecalcTimer) {
        clearTimeout(tieRecalcTimer);
        tieRecalcTimer = null;
    }
    tieRecalcTimer = setTimeout(() => {
        tieRecalcTimer = null;
        recalculateTieForSelectedPlayerNow();
    }, 80);
}

function recalculateTieForSelectedPlayerNow() {
    if (!latestData || !latestData.standings?.standings || !currentSelectedPlayerId) return;

    const rawStandings = latestData.standings.standings;
    const activeRound = resolveActiveRound(latestData);
    const totalRounds = getEffectiveTotalRounds(latestData);

    const cutSize = parseInt(document.getElementById('cutSize')?.value || '4');
    const cutRule = document.getElementById('cutRule')?.value || 'hard';

    const isCompleted = Boolean(latestData.isCompleted || latestData.displayStatus === 'complete');
    const isLiveRoundInProgress = Boolean(activeRound > (latestData.standingsRound || 0) && activeRound <= totalRounds && !isCompleted);

    const pairingsList = getActivePairingsList(latestData);
    const standingsMap = buildStandingsMap(rawStandings);
    const standings = rawStandings;

    const targetPlayer = standings.find(p => String(p.player?.id || p.id) === String(currentSelectedPlayerId));
    if (!targetPlayer) return;

    let myMatch = null;
    let myOpponent = null;
    const oppLookup = buildOpponentLookup(pairingsList, standingsMap);
    myOpponent = oppLookup.get(String(currentSelectedPlayerId)) || null;

    for (const m of pairingsList) {
        const p1 = resolvePlayer(getMatchParticipant(m, 1), standingsMap);
        const p2 = resolvePlayer(getMatchParticipant(m, 2), standingsMap);
        if (p1 && String(p1.id) === String(currentSelectedPlayerId)) {
            myMatch = m;
            myOpponent = p2;
            break;
        } else if (p2 && String(p2.id) === String(currentSelectedPlayerId)) {
            myMatch = m;
            myOpponent = p1;
            break;
        }
    }

    let bubbleScore = standings[Math.min(cutSize - 1, standings.length - 1)]?.match_points || 0;
    if (cachedLiveStandings && cachedLiveStandings.length > 0) {
        const liveBubbleIdx = Math.min(cutSize - 1, cachedLiveStandings.length - 1);
        bubbleScore = cachedLiveStandings[liveBubbleIdx]?.livePoints ?? bubbleScore;
    }
    const projectedFinalBubble = projectEndOfSwissCutBubble({
        liveBubble: bubbleScore,
        activeRound,
        totalRounds,
        standingsRound: latestData.standingsRound || 0,
        liveInProgress: isLiveRoundInProgress,
        liveMatchesTotal: pairingsList.length,
        liveMatchesComplete: countCompletedPairings(pairingsList)
    });

    const selectedIdAtStart = String(currentSelectedPlayerId);
    showTieSimLoadingBanner();

    const ctx = prepareTieSimulationContext(
        targetPlayer, myOpponent, standings, pairingsList, standingsMap,
        cutSize, cutRule, activeRound, totalRounds, projectedFinalBubble,
        isLiveRoundInProgress
    );

    const requestToken = tieSimRequestSeq + 1;
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());

    runTieSimulationAsync(ctx).then((simResults) => {
        const elapsed = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0));
        if (tieSimActiveRequestId !== requestToken) return;
        if (String(currentSelectedPlayerId) !== selectedIdAtStart) return;
        applyTieSimulationResults(simResults, targetPlayer, myOpponent, myMatch, activeRound, totalRounds, cutSize, elapsed);
        const statusEl = document.getElementById('status');
        if (statusEl && latestData?.demoMeta) {
            const textEl = statusEl.querySelector('.load-status-text');
            if (textEl) {
                const cleaned = (textEl.textContent || '').replace(/\s*·\s*TIE\s+\d+\s*ms/i, '');
                textEl.textContent = `${cleaned} · TIE ${elapsed} ms`;
            } else {
                const prev = statusEl.textContent || '';
                const cleaned = prev.replace(/\s*·\s*TIE\s+\d+\s*ms/i, '');
                setElText('status', `${cleaned} · TIE ${elapsed} ms`);
            }
        }
    }).catch((err) => {
        console.error('Błąd symulacji TIE:', err);
        if (String(currentSelectedPlayerId) !== selectedIdAtStart) return;
        const banner = document.getElementById('tieRecommendationBanner');
        if (banner) {
            banner.className = 'recommendation-box rec-danger';
            banner.innerHTML = '🛑 <strong>Błąd symulacji TIE.</strong> Spróbuj ponownie wybrać gracza.';
        }
    });
}
function renderDoubleTiePrompt(sim, targetPlayer, myOpponent, totalRounds) {
    const panel = document.getElementById('doubleTiePromptPanel');
    const titleEl = document.getElementById('doubleTiePromptTitle');
    const badgeEl = document.getElementById('doubleTieVerdictBadge');
    const descEl = document.getElementById('doubleTiePromptDesc');
    const oppNoteEl = document.getElementById('doubleTieOpponentNote');
    if (!panel || !badgeEl || !descEl) return;

    if (!sim || sim.matchesLeft === 0) {
        panel.style.display = 'none';
        return;
    }

    panel.style.display = 'block';
    const oppName = escapeHtml(myOpponent?.name || "Twój rywal");

    if (sim.matchesLeft >= 2) {
        const rest = sim.matchesLeft - 2;
        if (titleEl) {
            titleEl.innerText = rest > 0
                ? `🤝 Plan na następne 2 gry (zostało ${sim.matchesLeft} meczów Swiss)`
                : "🤝 Czy 2 remisy z rzędu (2x ID) dają mi Top Cut?";
        }
        
        if (sim.chanceDoubleTie >= 90) {
            badgeEl.className = 'verdict-badge verdict-yes';
            badgeEl.innerText = `TAK (${sim.chanceDoubleTie}%)`;
            descEl.innerHTML = `🎉 <strong>PEWNY AWANS:</strong> 2 remisy z rzędu (ID teraz oraz w kolejnej rundzie) dadzą Ci łącznie <strong>${sim.ptsDoubleTie} pkt</strong>. Szacowany próg Top Cut to ok. <strong>${sim.projectedBubble} pkt</strong>. Matematyka daje Ci aż <strong>${sim.chanceDoubleTie}%</strong> szans na wejście do fazy pucharowej! Możesz bezpiecznie brać Intentional Draw.`;
        } else if (sim.chanceDoubleTie >= 75) {
            badgeEl.className = 'verdict-badge verdict-maybe';
            badgeEl.innerText = `BARDZO PRAWDOPODOBNE (${sim.chanceDoubleTie}%)`;
            descEl.innerHTML = `🟡 <strong>WYSOKA SZANSA, ALE PILNUJ TIEBREAKERÓW:</strong> Po 2 remisach kończysz z <strong>${sim.ptsDoubleTie} pkt</strong> (${sim.chanceDoubleTie}% szans na Cut). Jesteś blisko progu – o awansie mogą zadecydować tiebreakery OMWP. Jeśli Twój rywal ma gorsze OMWP, może woleć grać o zwycięstwo.`;
        } else if (sim.chanceDoubleTie >= 45) {
            badgeEl.className = 'verdict-badge verdict-bubble';
            badgeEl.innerText = `RYZYKOWNE / BUBBLE (${sim.chanceDoubleTie}%)`;
            descEl.innerHTML = `⚠️ <strong>STREFA BUBBLE:</strong> 2 remisy to za duże ryzyko (tylko <strong>${sim.chanceDoubleTie}%</strong> szans). Prawdopodobnie wyprzedzą Cię gracze z niższych stołów, którzy wygrają swoje mecze. <strong>Lepsza strategia:</strong> powalcz o przynajmniej 1 zwycięstwo – scenariusz 1x WIN + 1x TIE podnosi Twoje szanse aż do <strong>${sim.chanceWinTie}%</strong>!`;
        } else {
            badgeEl.className = 'verdict-badge verdict-no';
            badgeEl.innerText = `NIE (${sim.chanceDoubleTie}%)`;
            descEl.innerHTML = `🛑 <strong>2 REMISY TO ZA MAŁO:</strong> Dwa remisy z rzędu dają tylko <strong>${sim.chanceDoubleTie}%</strong> szans. Kończysz z ${sim.ptsDoubleTie} pkt, podczas gdy próg odcięcia wyniesie ok. ${sim.projectedBubble} pkt. <strong>Musisz wygrać co najmniej jeden mecz</strong> (1x WIN + 1x TIE daje Ci <strong>${sim.chanceWinTie}%</strong> szans).`;
        }
        if (rest > 0 && descEl) {
            descEl.innerHTML += ` Horyzont strategii to <strong>następne 2 gry</strong>; pozostałe ${rest} ${rest === 1 ? 'mecz' : 'mecze'} Swiss dolicza Monte Carlo do progu końca Swiss (~${sim.projectedBubble} pkt).`;
        }

        if (myOpponent && oppNoteEl) {
            if (sim.oppChanceDoubleTie >= 85) {
                oppNoteEl.innerHTML = `🤝 <strong>Wspólny interes:</strong> ${oppName} przy 2 remisach z rzędu również wchodzi do Cutu na <strong>${sim.oppChanceDoubleTie}%</strong>. Oboje macie idealną sytuację na obopólny ID!`;
            } else if (sim.oppChanceDoubleTie < 50) {
                oppNoteEl.innerHTML = `⚠️ <strong>Uwaga na rywala:</strong> ${oppName} przy 2 remisach ma tylko <strong>${sim.oppChanceDoubleTie}%</strong> szans. Może odrzucić propozycję remisu, bo desperacko potrzebuje 3 punktów (WIN)!`;
            } else {
                oppNoteEl.innerHTML = `ℹ️ Szansa rywala (${oppName}) przy podwójnym remisie wynosi ok. <strong>${sim.oppChanceDoubleTie}%</strong>.`;
            }
        } else if (oppNoteEl) {
            oppNoteEl.innerHTML = '';
        }
    } else {
        // matchesLeft === 1
        if (titleEl) titleEl.innerText = "🏁 Ostatnia runda: Czy remis (ID) daje mi Top Cut?";
        
        if (sim.chanceTie >= 90) {
            badgeEl.className = 'verdict-badge verdict-yes';
            badgeEl.innerText = `TAK (${sim.chanceTie}%)`;
            const methodLabel = sim.method === 'exact'
                ? 'enumeracja exact'
                : 'szacunek Monte Carlo';
            descEl.innerHTML = `🎉 <strong>BARDZO WYSOKA SZANSA:</strong> To ostatnia runda! Remis daje Ci łącznie <strong>${(targetPlayer.livePoints || targetPlayer.match_points) + 1} pkt</strong> i ${methodLabel} <strong>${sim.chanceTie}%</strong> na Top Cut` +
                (sim.method === 'exact' ? '.' : ' — to nie jest matematyczna pewność.');
        } else if (sim.chanceTie >= 75) {
            badgeEl.className = 'verdict-badge verdict-maybe';
            badgeEl.innerText = `PRAWDOPODOBNE (${sim.chanceTie}%)`;
            descEl.innerHTML = `🟡 <strong>DOBRA SZANSA:</strong> Remis daje Ci <strong>${sim.chanceTie}%</strong> szans na Top Cut. O ewentualnym wypadnięciu zadecydują ułamki procenta OMWP.`;
        } else if (sim.chanceTie >= 45) {
            badgeEl.className = 'verdict-badge verdict-bubble';
            badgeEl.innerText = `RYZYKOWNE (${sim.chanceTie}%)`;
            descEl.innerHTML = `⚠️ <strong>STREFA BUBBLE:</strong> Remis daje Ci tylko <strong>${sim.chanceTie}%</strong> szans. Przy remisie ryzykujesz wypadnięciem z Top Cutu! Wygrana daje <strong>${sim.chanceWin}%</strong>.`;
        } else {
            badgeEl.className = 'verdict-badge verdict-no';
            badgeEl.innerText = `NIE (${sim.chanceTie}%)`;
            descEl.innerHTML = `🛑 <strong>REMIS NIE DAJE AWANSU:</strong> Remis to zaledwie <strong>${sim.chanceTie}%</strong> szans. Twoja jedyna droga do Top Cutu to wygrana (WIN daje <strong>${sim.chanceWin}%</strong> szans).`;
        }

        if (myOpponent && oppNoteEl) {
            if (sim.oppChanceTie >= 85) {
                oppNoteEl.innerHTML = `🤝 <strong>Rywal:</strong> ${oppName} przy remisie również awansuje (${sim.oppChanceTie}%). Zgoda na ID jest bardzo prawdopodobna!`;
            } else if (sim.oppChanceTie < 50) {
                oppNoteEl.innerHTML = `⚠️ <strong>Rywal:</strong> ${oppName} przy remisie ma tylko ${sim.oppChanceTie}% szans i prawdopodobnie odrzuci ID.`;
            } else {
                oppNoteEl.innerHTML = `ℹ️ Szansa rywala (${oppName}) po remisie: ${sim.oppChanceTie}%.`;
            }
        } else if (oppNoteEl) {
            oppNoteEl.innerHTML = '';
        }
    }
}

function renderMultiRoundScenarios(sim) {
    const wrapper = document.getElementById('multiRoundScenariosWrapper');
    const grid = document.getElementById('multiRoundScenarioGrid');
    if (!wrapper || !grid) return;

    if (sim.matchesLeft < 2) {
        wrapper.style.display = 'none';
        return;
    }

    wrapper.style.display = 'block';

    const getCardColor = (c) => c >= 80 ? '#2ecc71' : (c >= 50 ? '#f1c40f' : '#e74c3c');
    const getTag = (c) => c >= 85 ? 'Bezpieczny' : (c >= 50 ? 'Bubble' : 'Za mało');

    const cards = [
        {
            title: '2x TIE (Remisy z rzędu)',
            chance: sim.chanceDoubleTie,
            pts: sim.ptsDoubleTie,
            color: getCardColor(sim.chanceDoubleTie),
            tag: getTag(sim.chanceDoubleTie)
        },
        {
            title: '1x WIN + 1x TIE',
            chance: sim.chanceWinTie,
            pts: sim.ptsWinTie,
            color: getCardColor(sim.chanceWinTie),
            tag: getTag(sim.chanceWinTie)
        },
        {
            title: '1x WIN + 1x LOSS',
            chance: sim.chanceWinLoss,
            pts: sim.ptsWinLoss,
            color: getCardColor(sim.chanceWinLoss),
            tag: getTag(sim.chanceWinLoss)
        },
        {
            title: '1x TIE + 1x LOSS',
            chance: sim.chanceTieLoss,
            pts: sim.ptsTieLoss,
            color: getCardColor(sim.chanceTieLoss),
            tag: getTag(sim.chanceTieLoss)
        },
        {
            title: '2x WIN (Komplet)',
            chance: sim.chanceDoubleWin,
            pts: sim.ptsDoubleWin,
            color: getCardColor(sim.chanceDoubleWin),
            tag: getTag(sim.chanceDoubleWin)
        }
    ];

    grid.innerHTML = cards.map(c => `
        <div class="scenario-card">
            <div class="scenario-title">${c.title}</div>
            <div class="scenario-chance" style="color: ${c.color};">${c.chance}%</div>
            <div class="scenario-pts">Punkty: <strong>${c.pts}</strong></div>
            <div class="scenario-tag" style="background: rgba(${c.chance >= 80 ? '46,204,113' : (c.chance >= 50 ? '241,196,15' : '231,76,60')}, 0.2); color: ${c.color};">
                ${c.tag}
            </div>
        </div>
    `).join('');
}

function prepareTieSimulationContext(targetPlayer, myOpponent, standings, pairingsList, standingsMap, cutSize, cutRule, currentRound, totalRounds, projectedFinalBubble, isLiveRoundInProgress = true, simCountOverride = null) {
    const fullPlayerCount = Array.isArray(standings) ? standings.length : 0;
    const targetId = targetPlayer.player.id;
    const opponentId = myOpponent?.id || null;

    let isCurrentMatchFinished = !isLiveRoundInProgress;
    let targetFixedRoundDelta = 0;
    let opponentFixedRoundDelta = 0;
    const fixedMatchDeltas = new Map();
    const liveUnfinishedMatches = [];
    const completedRoundOpponents = new Map();

    if (isLiveRoundInProgress) {
        for (const m of pairingsList) {
            const p1 = resolvePlayer(getMatchParticipant(m, 1), standingsMap);
            const p2 = resolvePlayer(getMatchParticipant(m, 2), standingsMap);
            if ((p1 && String(p1.id) === String(targetId)) || (p2 && String(p2.id) === String(targetId))) {
                const { score1, score2, hasScore, winnerId } = getMatchScores(m);
                const status = (m.status || m.state || "").toUpperCase();
                const isComplete = isMatchComplete(m);
                const isDraw = m.match_is_intentional_draw || m.match_is_unintentional_draw || status === "DRAW";

                if (isComplete) {
                    isCurrentMatchFinished = true;
                    const isP1 = (p1 && String(p1.id) === String(targetId));
                    if (isDraw) {
                        targetFixedRoundDelta = 1;
                        opponentFixedRoundDelta = 1;
                    } else if (score1 > score2 || (winnerId && p1 && String(p1.id) === String(winnerId))) {
                        targetFixedRoundDelta = isP1 ? 3 : 0;
                        opponentFixedRoundDelta = isP1 ? 0 : 3;
                    } else if (score2 > score1 || (winnerId && p2 && String(p2.id) === String(winnerId))) {
                        targetFixedRoundDelta = isP1 ? 0 : 3;
                        opponentFixedRoundDelta = isP1 ? 3 : 0;
                    }
                }
                break;
            }
        }
    }

    const futureRoundsCount = Math.max(0, totalRounds - currentRound);
    const matchesLeft = isCurrentMatchFinished ? futureRoundsCount : (1 + futureRoundsCount);

    const roundPairingPairs = new Map();
    pairingsList.forEach(m => {
        const p1 = resolvePlayer(getMatchParticipant(m, 1), standingsMap);
        const p2 = resolvePlayer(getMatchParticipant(m, 2), standingsMap);
        if (p1?.id && p2?.id) {
            roundPairingPairs.set(p1.id, p2.id);
            roundPairingPairs.set(p2.id, p1.id);
        }
    });

    if (isLiveRoundInProgress) {
        pairingsList.forEach(m => {
            const p1 = resolvePlayer(getMatchParticipant(m, 1), standingsMap);
            const p2 = resolvePlayer(getMatchParticipant(m, 2), standingsMap);
            const id1 = p1?.id;
            const id2 = p2?.id;

            const { score1, score2, hasScore, winnerId } = getMatchScores(m);
            const status = (m.status || m.state || "").toUpperCase();
            const isComplete = isMatchComplete(m);
            const isDraw = m.match_is_intentional_draw || m.match_is_unintentional_draw || status === "DRAW";

            if (isComplete) {
                if (id1 && id2) {
                    completedRoundOpponents.set(id1, id2);
                    completedRoundOpponents.set(id2, id1);
                }
                if (isDraw) {
                    if (id1) fixedMatchDeltas.set(id1, 1);
                    if (id2) fixedMatchDeltas.set(id2, 1);
                } else if (score1 > score2 || (winnerId && id1 && String(id1) === String(winnerId))) {
                    if (id1) fixedMatchDeltas.set(id1, 3);
                    if (id2) fixedMatchDeltas.set(id2, 0);
                } else if (score2 > score1 || (winnerId && id2 && String(id2) === String(winnerId))) {
                    if (id1) fixedMatchDeltas.set(id1, 0);
                    if (id2) fixedMatchDeltas.set(id2, 3);
                }
            } else if (id1 && id2) {
                liveUnfinishedMatches.push({ id1, id2 });
            }
        });
    }

    const targetBasePts = targetPlayer.match_points + (isCurrentMatchFinished ? targetFixedRoundDelta : 0);
    const maxGain = matchesLeft * 3;
    // Max reachable points: base (incl. finished live delta) + every still-open match * 3.
    // matchesLeft already counts an unfinished current match, so do NOT subtract 1 here —
    // understating targetCap mis-labels catchable players as fixedAhead and warps scope.
    const targetCap = targetBasePts + matchesLeft * 3;

    const SCOPE_FULL_FIELD_LIMIT = 250;
    let scopedStandings = standings;
    let fixedAheadCount = 0;
    let scoped = false;

    if (fullPlayerCount > SCOPE_FULL_FIELD_LIMIT) {
        const low = Math.max(0, Math.min(targetBasePts, projectedFinalBubble) - maxGain - 3);
        const high = Math.max(targetCap, projectedFinalBubble) + 3;
        const kept = [];
        for (const p of standings) {
            const pts = p.match_points || 0;
            const pid = p.player?.id;
            const isTarget = String(pid) === String(targetId);
            const isOpp = opponentId && String(pid) === String(opponentId);
            if (isTarget || isOpp || (pts >= low && pts <= high)) {
                kept.push(p);
            } else if (pts > targetCap) {
                fixedAheadCount++;
            }
        }
        const minKeep = Math.min(fullPlayerCount, Math.max(cutSize * 5, 120));
        if (kept.length >= Math.min(minKeep, Math.floor(fullPlayerCount * 0.15)) || kept.length >= 80) {
            scopedStandings = kept;
            scoped = true;
        } else {
            fixedAheadCount = 0;
            scopedStandings = standings;
            scoped = false;
        }
    }

    const scopedIds = new Set(scopedStandings.map(p => p.player.id));
    // Historia rywali dotyczy tylko turnieju z ekranu; testy i „co jeśli” mogą podać inną tabelę.
    const baseRounds = isLiveRoundInProgress ? currentRound - 1 : currentRound;
    const history = latestData?.standings?.standings === standings
        ? buildOpponentHistory(latestData, baseRounds)
        : null;
    const core = getTieSimCore();
    const paired = new Set();
    if (isLiveRoundInProgress) {
        pairingsList.forEach((m) => [1, 2].forEach((slot) => {
            const id = resolvePlayer(getMatchParticipant(m, slot), standingsMap)?.id;
            if (id != null) paired.add(String(id));
        }));
    }
    const allPaired = paired.size === 0;
    const fieldById = new Map(standings.map((p) => [String(p.player?.id), p]));
    const playsNow = (id) => isLiveRoundInProgress && (allPaired || paired.has(String(id)));
    const playedOf = (p) => (history?.get(String(p.player.id))?.played ?? roundsPlayedFromRecord(p, baseRounds))
        + (playsNow(p.player.id) ? 1 : 0);
    const openIds = new Set(liveUnfinishedMatches.flatMap((m) => [String(m.id1), String(m.id2)]));
    // Rywal spoza symulowanego zakresu: znany wynik tej rundy albo średnio 1,5 pkt.
    const outsideMw = (id) => {
        const p = fieldById.get(String(id));
        if (!p) return core.MW_FLOOR;
        const gain = openIds.has(String(id)) ? 1.5 : (fixedMatchDeltas.get(p.player.id) || 0);
        return core.matchWinPct((p.match_points || 0) + gain, playedOf(p));
    };
    const idOf = new Map(scopedStandings.map((p) => [String(p.player.id), p.player.id]));

    const basePlayers = scopedStandings.map(p => {
        const key = String(p.player.id);
        const past = history?.get(key)?.opponents;
        const baseOmwp = p.opponent_match_win_percentage || core.MW_FLOOR;
        const opponents = [];
        let extSum = past ? 0 : baseOmwp * Math.max(1, baseRounds);
        let extN = past ? 0 : Math.max(1, baseRounds);
        (past || []).forEach((o) => {
            if (idOf.has(o)) opponents.push(idOf.get(o));
            else { extSum += outsideMw(o); extN++; }
        });
        // Bieżący rywal spoza zakresu (rywali z zakresu dokłada symulacja).
        const now = isLiveRoundInProgress ? roundPairingPairs.get(p.player.id) : null;
        if (now != null && !idOf.has(String(now))) { extSum += outsideMw(now); extN++; }
        return {
            id: p.player.id,
            name: p.player.best_identifier,
            points: p.match_points,
            baseOmwp,
            gwp: p.game_win_percentage || 0.33,
            ogwp: p.opponent_game_win_percentage || 0.33,
            played: playedOf(p),
            active: allPaired || paired.has(key),
            opponents,
            extSum,
            extN,
            activeOpponentId: roundPairingPairs.get(p.player.id) || null
        };
    });

    // Cele, dla których gracze umawiają remis w ostatniej rundzie. Na DLC ME1 to twardy Top 8
    // i miękkie Top 32 bez względu na to, który próg akurat liczymy.
    const idGoals = getActiveTournamentMode() === 'MAIN1'
        ? [{ size: 8, rule: 'hard' }, { size: SOFT_EUC_CONTINENTALS_CUT, rule: 'soft' }]
        : [{ size: cutSize, rule: cutRule }];
    if (isLiveRoundInProgress && currentRound === totalRounds) {
        const sortedPts = standings.map((p) => p.match_points || 0).sort((a, b) => b - a);
        const ptsOf = (id) => fieldById.get(String(id))?.match_points || 0;
        liveUnfinishedMatches.forEach((m) => {
            m.idProb = core.idProbability(sortedPts, ptsOf(m.id1), ptsOf(m.id2), idGoals, 0);
        });
    }

    const oppBasePlayer = opponentId ? basePlayers.find(p => p.id === opponentId) : null;
    const oppBasePts = oppBasePlayer
        ? (oppBasePlayer.points + (isCurrentMatchFinished ? opponentFixedRoundDelta : 0))
        : 0;

    const isTargetPair = (id1, id2) => {
        if (isCurrentMatchFinished || !opponentId) return false;
        const a = String(id1);
        const b = String(id2);
        const t = String(targetId);
        const o = String(opponentId);
        return (a === t && b === o) || (a === o && b === t);
    };

    // Target/opponent unfinished match is evaluated as hypothetical W/T/L scenarios —
    // do not also RNG it on the board (points overridden anyway). Still record opponent
    // edges so OMWP blending includes the current-round pairing.
    if (!isCurrentMatchFinished && opponentId && scopedIds.has(targetId)) {
        if (!completedRoundOpponents.has(targetId)) completedRoundOpponents.set(targetId, opponentId);
        if (scopedIds.has(opponentId) && !completedRoundOpponents.has(opponentId)) {
            completedRoundOpponents.set(opponentId, targetId);
        }
    }

    const scopedUnfinished = [];
    for (const m of liveUnfinishedMatches) {
        if (isTargetPair(m.id1, m.id2)) continue;
        const in1 = scopedIds.has(m.id1);
        const in2 = scopedIds.has(m.id2);
        if (in1 && in2) {
            scopedUnfinished.push({ id1: m.id1, id2: m.id2, idProb: m.idProb || 0 });
        } else if (scoped && (in1 || in2)) {
            // Cross-boundary pairing: keep the in-scope player’s result via a ghost opponent.
            // Omitting these was a false-safe-TIE bug (pair-downs never scored).
            scopedUnfinished.push({
                id1: in1 ? m.id1 : m.id2,
                id2: null,
                ghost: true,
                idProb: m.idProb || 0
            });
        }
    }

    const fullUnfinished = liveUnfinishedMatches
        .filter(m => !isTargetPair(m.id1, m.id2))
        .map(m => ({ id1: m.id1, id2: m.id2, idProb: m.idProb || 0 }));

    const scopedFixedDeltas = [];
    fixedMatchDeltas.forEach((delta, id) => {
        if (scopedIds.has(id)) scopedFixedDeltas.push([id, delta]);
    });
    const scopedCompletedOpponents = [];
    completedRoundOpponents.forEach((opp, id) => {
        // Rywal spoza zakresu jest już wliczony w extSum.
        if (scopedIds.has(id) && scopedIds.has(opp)) scopedCompletedOpponents.push([id, opp]);
    });

    const simCount = Math.max(20, Number(simCountOverride) || getAdaptiveSimCount(fullPlayerCount));
    const algorithm = (typeof siteConfig !== 'undefined' && siteConfig?.predictionAlgorithm)
        ? siteConfig.predictionAlgorithm
        : 'hybrid';

    return {
        simCount,
        algorithm,
        targetId,
        opponentId,
        cutSize,
        cutRule,
        currentRound,
        totalRounds,
        projectedFinalBubble,
        matchesLeft,
        baseRounds: Math.max(1, baseRounds),
        idGoals,
        isCurrentMatchFinished,
        targetBasePts,
        oppBasePts,
        fixedAheadCount: scoped ? fixedAheadCount : 0,
        basePlayers,
        fixedMatchDeltas: scopedFixedDeltas,
        completedRoundOpponents: scopedCompletedOpponents,
        liveUnfinishedMatches: scoped ? scopedUnfinished : fullUnfinished,
        scoped,
        scopedPlayerCount: basePlayers.length,
        fullPlayerCount,
        targetCap
    };
}

function runLiveTieSimulation(targetPlayer, myOpponent, standings, pairingsList, standingsMap, cutSize, cutRule, currentRound, totalRounds, projectedFinalBubble, isLiveRoundInProgress = true, simCountOverride = null) {
    const ctx = prepareTieSimulationContext(
        targetPlayer, myOpponent, standings, pairingsList, standingsMap,
        cutSize, cutRule, currentRound, totalRounds, projectedFinalBubble,
        isLiveRoundInProgress, simCountOverride
    );
    return getTieSimCore().executePreparedTieSimulation(ctx);
}

function updateRecommendationBanner(sim, myMatch, targetPlayer, myOpponent, activeRound, totalRounds) {
    const banner = document.getElementById('tieRecommendationBanner');
    if (!banner || !sim) return;

    if (sim.matchesLeft === 0) {
        const cutSize = cachedCutContext.cutSize || 4;
        const rank = targetPlayer.liveRank || targetPlayer.rank || 999;
        const inCut = rank <= cutSize;
        if (inCut) {
            banner.className = "recommendation-box rec-safe";
            banner.innerHTML = `🏆 <strong>TURNIEJ ZAKOŃCZONY:</strong> Faza Swiss dobiegła końca. Gracz zakwalifikował się do Top Cut (miejsce #${rank}) z dorobkiem <strong>${targetPlayer.livePoints || targetPlayer.match_points} pkt</strong>!`;
        } else {
            banner.className = "recommendation-box rec-danger";
            banner.innerHTML = `🏁 <strong>TURNIEJ ZAKOŃCZONY:</strong> Faza Swiss dobiegła końca. Gracz ukończył turniej na miejscu #${rank} (<strong>${targetPlayer.livePoints || targetPlayer.match_points} pkt</strong>) poza strefą Top Cut.`;
        }
        return;
    }

    const oppName = escapeHtml(myOpponent?.name || "Twój rywal");

    if (!myOpponent) {
        if (sim.chanceTie >= 80) {
            banner.className = "recommendation-box rec-safe";
            banner.innerHTML = `🎉 <strong>PEWNY AWANS (${sim.chanceTie}%):</strong> Masz wolny los (BYE) lub jesteś bezpieczny w Top Cut!`;
        } else {
            banner.className = "recommendation-box rec-risk";
            banner.innerHTML = `⚠️ <strong>SZANSA PO REMISIE: ${sim.chanceTie}%:</strong> Gra o wygraną daje ${sim.chanceWin}%.`;
        }
        return;
    }

    if (sim.matchesLeft >= 2) {
        if (sim.chanceDoubleTie >= 85 && sim.oppChanceDoubleTie >= 85) {
            banner.className = "recommendation-box rec-safe";
            banner.innerHTML = `
                🤝 <strong>PODWÓJNY ZŁOTY REMIS (PEWNY 2x ID):</strong> Do końca fazy Swiss pozostało ${sim.matchesLeft} meczów. 
                Zarówno Ty (<strong>${sim.chanceDoubleTie}%</strong>), jak i ${oppName} (<strong>${sim.oppChanceDoubleTie}%</strong>) wchodzicie do Top Cut przy 2 remisach z rzędu! 
                <strong>Zaproponuj remis już w tej rundzie – rywal ma dokładnie taki sam interes i powinien natychmiast przyjąć ID!</strong>
            `;
            return;
        }

        if (sim.chanceDoubleTie >= 75 && sim.oppChanceDoubleTie < 50) {
            banner.className = "recommendation-box rec-warning";
            banner.innerHTML = `
                ⚠️ <strong>ASYMETRIA TABELI (RYWAL MOŻE ODRZUCIĆ ID):</strong> 2 remisy z rzędu dają Ci aż <strong>${sim.chanceDoubleTie}%</strong> awansu, 
                ale Twój rywal (${oppName}) przy 2 remisach ma tylko <strong>${sim.oppChanceDoubleTie}%</strong> szans na Cut. 
                <strong>Rywal może odmówić remisu i chcieć grać o 3 punkty!</strong> Zaproponuj ID, ale przygotuj się do twardej walki o zwycięstwo.
            `;
            return;
        }

        if (sim.chanceDoubleTie < 50 && sim.chanceWinTie >= 75) {
            banner.className = "recommendation-box rec-risk";
            banner.innerHTML = `
                🎯 <strong>2x TIE TO ZA MAŁO – POTRZEBNA 1 WYGRANA:</strong> Dwa remisy z rzędu dają tylko <strong>${sim.chanceDoubleTie}%</strong> szans. 
                Aby bezpiecznie wejść do Top Cutu, musisz w pozostałych 2 rundach wygrać przynajmniej 1 mecz (scenariusz 1x WIN + 1x TIE podnosi szanse do <strong>${sim.chanceWinTie}%</strong>). 
                Jeśli zremisujesz teraz, w następnej rundzie będziesz pod presją bezwzględnej wygranej!
            `;
            return;
        }

        if (sim.chanceDoubleWin < 40) {
            banner.className = "recommendation-box rec-danger";
            banner.innerHTML = `
                🛑 <strong>POZA ZASIĘGIEM TOP CUTU:</strong> Nawet 2 zwycięstwa z rzędu (komplet 6 punktów) dają tylko <strong>${sim.chanceDoubleWin}%</strong> szans na wejście do Cutu z powodu niskiego dorobku punktowego lub OMWP.
            `;
            return;
        }

        banner.className = "recommendation-box rec-risk";
        banner.innerHTML = `
            ⚠️ <strong>WALKA O KAŻDY PUNKT:</strong> 2 remisy dają Ci ${sim.chanceDoubleTie}% szans (rywalowi: ${sim.oppChanceDoubleTie}%). 
            Gra o wygraną w tym meczu daje ${sim.chanceWin}% szans na Cut.
        `;
        return;
    }

    // matchesLeft === 1 (Decydujący mecz / ostatnia runda)
    if (sim.chanceTie >= 85 && sim.oppChanceTie >= 85) {
        banner.className = "recommendation-box rec-safe";
        banner.innerHTML = `
            🤝 <strong>OBOPÓLNY ZŁOTY REMIS (PEWNY ID):</strong> To ostatnia runda turnieju! Matematyka jest idealna dla OBU graczy: 
            Zarówno Ty (<strong>${sim.chanceTie}%</strong>), jak i ${oppName} (<strong>${sim.oppChanceTie}%</strong>) wchodzicie do Top Cutu przy remisie. 
            <strong>Zaproponuj Intentional Draw (ID) – rywal natychmiast się zgodzi!</strong>
        `;
        return;
    }

    if (sim.chanceTie >= 70 && sim.oppChanceTie < 50) {
        banner.className = "recommendation-box rec-warning";
        banner.innerHTML = `
            ⚠️ <strong>ASYMETRIA STOŁU (RYWAL MOŻE ODRZUCIĆ ID):</strong> W tej rundzie remis daje Ci aż <strong>${sim.chanceTie}%</strong> awansu, 
            ALE Twój rywal (${oppName}) przy remisie ma zaledwie <strong>${sim.oppChanceTie}%</strong> szans na Top Cut. 
            <strong>Rywal może odrzucić propozycję ID</strong> i grać o pełną pulę (WIN). Zaproponuj remis, ale bądź przygotowany na grę o zwycięstwo!
        `;
        return;
    }

    if (sim.chanceTie < 50 && sim.oppChanceTie >= 70) {
        banner.className = "recommendation-box rec-danger";
        banner.innerHTML = `
            🛑 <strong>NIE BIERZ REMISU (${sim.chanceTie}%):</strong> Remis wyrzuca Cię z Top Cutu! 
            ${oppName} ma lepszy tiebreaker i przy remisie to on zgarnia awans (${sim.oppChanceTie}%), a Ty lądujesz pod kreską. 
            Twoja jedyna droga to gra o zwycięstwo (WIN daje <strong>${sim.chanceWin}%</strong> szans)!
        `;
        return;
    }

    if (sim.chanceTie < 50) {
        banner.className = "recommendation-box rec-danger";
        banner.innerHTML = `
            🛑 <strong>NIEOPŁACALNY REMIS (${sim.chanceTie}%):</strong> Remis zepchnie Cię poniżej progu Cutu przez zwycięzców z innych stołów. 
            Graj o wygraną (WIN daje <strong>${sim.chanceWin}%</strong> szans).
        `;
        return;
    }

    banner.className = "recommendation-box rec-risk";
    banner.innerHTML = `
        ⚠️ <strong>STREFA BUBBLE:</strong> Szansa po remisie wynosi ${sim.chanceTie}% (dla rywala: ${sim.oppChanceTie}%). 
        Obserwuj sąsiednie stoły – jeśli rywale z innych stołów przegrają swoje mecze, sytuacja może ulec poprawie.
    `;
}

// -------------------------------------------------------------
// FUNKCJE POMOCNICZE STRATEGII, STATUSU I ETYKIET CUT
// -------------------------------------------------------------

function derivePlayerStrategy(sim, inCut) {
    // Bez MC (reszta tabeli): lekka heurystyka rankingowa — nie udawaj końca Swiss
    if (!sim) {
        return {
            ptsNeededText: "—",
            strategyText: inCut ? "W strefie Cut" : "Poza Cut (wybierz gracza)",
            rowClass: inCut ? "safe" : "dead"
        };
    }
    if (sim.matchesLeft === 0) {
        return {
            ptsNeededText: "Koniec",
            strategyText: inCut ? "Awans w Cut" : "Odpada",
            rowClass: inCut ? "safe" : "dead"
        };
    }

    if (sim.matchesLeft >= 2) {
        if (sim.chanceDoubleTie >= 90) {
            return { ptsNeededText: "2x TIE (+2)", strategyText: `Pewny 2x ID (${sim.chanceDoubleTie}%)`, rowClass: "safe" };
        } else if (sim.chanceDoubleTie >= 75) {
            return { ptsNeededText: "2x TIE (+2)", strategyText: `Możliwy 2x ID (${sim.chanceDoubleTie}%)`, rowClass: "safe" };
        } else if (sim.chanceWinLoss >= 80) {
            return { ptsNeededText: "1x W + 1x L (+3)", strategyText: `Wystarczy 1x W (${sim.chanceWinLoss}%)`, rowClass: "safe" };
        } else if (sim.chanceWinTie >= 75) {
            return { ptsNeededText: "1x W + 1x T (+4)", strategyText: `Wymaga 1x W + ID (${sim.chanceWinTie}%)`, rowClass: "bubble" };
        } else if (sim.chanceDoubleWin >= 40) {
            return { ptsNeededText: "2x WIN (+6)", strategyText: `Musi wygrać 2x (${sim.chanceDoubleWin}%)`, rowClass: "bubble" };
        } else {
            return { ptsNeededText: "2x WIN", strategyText: "Minimalne szanse", rowClass: "dead" };
        }
    }

    // matchesLeft === 1 (ostatni mecz)
    if (sim.chanceLoss >= 90) {
        return { ptsNeededText: "0 pkt (LOCKED)", strategyText: `Pewny Cut (${sim.chanceLoss}%)`, rowClass: "safe" };
    } else if (sim.chanceTie >= 90 && sim.oppChanceTie >= 90) {
        return { ptsNeededText: "TIE (1 pkt)", strategyText: "Bezpieczny ID", rowClass: "safe" };
    } else if (sim.chanceTie >= 75) {
        return { ptsNeededText: "TIE (1 pkt)", strategyText: `Możliwy ID (${sim.chanceTie}%)`, rowClass: "safe" };
    } else if (sim.chanceWin >= 35) {
        return { ptsNeededText: "WIN (3 pkt)", strategyText: "Wymaga 1x W", rowClass: "bubble" };
    } else {
        return { ptsNeededText: "WIN", strategyText: "Odpada", rowClass: "dead" };
    }
}

function setLiveStatusFilter(filterType) {
    currentLiveStatusFilter = filterType;
    currentPages.live = 1;
    ['filterStatusAll', 'filterStatusCut', 'filterStatusBubble'].forEach(id => {
        const btn = document.getElementById(id);
        if (btn) btn.classList.remove('active');
    });
    if (filterType === 'all') document.getElementById('filterStatusAll')?.classList.add('active');
    if (filterType === 'cut') document.getElementById('filterStatusCut')?.classList.add('active');
    if (filterType === 'bubble') document.getElementById('filterStatusBubble')?.classList.add('active');
    renderLiveStandingsTable();
}

function getCutStatusCategory(player, sim, cutSize) {
    const rank = player.liveRank || 999;
    const inCut = (rank <= cutSize);
    if (!sim) {
        const bubbleBand = Math.max(4, Math.floor(cutSize * 0.25));
        if (rank <= cutSize) return 'cut';
        if (rank <= cutSize + bubbleBand) return 'bubble';
        return 'dead';
    }
    if (sim.matchesLeft === 0) {
        return inCut ? 'cut' : 'dead';
    }
    if (sim.matchesLeft >= 2) {
        if (sim.chanceDoubleTie >= 75 || sim.chanceWinTie >= 75) return 'cut';
        if (sim.chanceDoubleWin >= 40 || sim.chanceWin >= 40) return 'bubble';
        return 'dead';
    } else {
        if (sim.chanceTie >= 75 || sim.chanceWin >= 75) return 'cut';
        if (sim.chanceWin >= 35) return 'bubble';
        return 'dead';
    }
}

function getCutStatusBadge(player, sim, inCut, cutSize, matchesLeft) {
    // Bez pełnego MC: badge z rankingu LIVE (tania heurystyka zamiast N×sims)
    if (!sim) {
        const rank = player.liveRank || 999;
        const bubbleBand = Math.max(4, Math.floor(cutSize * 0.25));
        if (rank <= Math.max(1, Math.floor(cutSize * 0.5))) {
            return `<span class="cut-badge badge-locked" title="Heurystyka rankingu LIVE (bez MC) — górna połowa Cut">🔒 W CUT</span>`;
        }
        if (rank <= cutSize) {
            return `<span class="cut-badge badge-bubble" title="Heurystyka rankingu LIVE — dolna część Cut / bubble">🟡 BUBBLE</span>`;
        }
        if (rank <= cutSize + bubbleBand) {
            return `<span class="cut-badge badge-bubble" title="Heurystyka rankingu LIVE — tuż pod kreską">🟡 BUBBLE</span>`;
        }
        return `<span class="cut-badge badge-eliminated" title="Heurystyka rankingu LIVE — poza zasięgiem Cut">💀 ODPADA</span>`;
    }
    if (matchesLeft === 0) {
        return inCut 
            ? `<span class="cut-badge badge-locked" title="Gracz jest w strefie Top Cut">🔒 W CUT</span>`
            : `<span class="cut-badge badge-eliminated" title="Poza strefą Cut">💀 ODPADA</span>`;
    }

    if (matchesLeft >= 2) {
        if (sim.chanceDoubleTie >= 90) {
            return `<span class="cut-badge badge-locked" title="Pewny awans nawet po 2 remisach (${sim.chanceDoubleTie}%)">🔒 LOCKED</span>`;
        } else if (sim.chanceDoubleTie >= 75) {
            return `<span class="cut-badge badge-safe-id" title="2 remisy dają awans na ${sim.chanceDoubleTie}%">🤝 SAFE ID</span>`;
        } else if (sim.chanceWinTie >= 75) {
            return `<span class="cut-badge badge-win-in" title="1 wygrana i 1 remis dają ${sim.chanceWinTie}% awansu">🎯 WIN & IN</span>`;
        } else if (sim.chanceDoubleWin >= 40) {
            if (sim.chanceDoubleTie < 35 && sim.chanceWinTie < 55) {
                return `<span class="cut-badge badge-must-win" title="Konieczny komplet 2 zwycięstw (${sim.chanceDoubleWin}%)">⚠️ MUST WIN OUT</span>`;
            }
            return `<span class="cut-badge badge-bubble" title="Strefa Bubble - szanse zależne od OMWP (${sim.chanceDoubleWin}%)">🟡 BUBBLE</span>`;
        } else {
            return `<span class="cut-badge badge-eliminated" title="Minimalne szanse na awans">💀 ELIMINATED</span>`;
        }
    } else {
        // matchesLeft === 1
        if (sim.chanceLoss >= 90 || (sim.chanceTie >= 90 && sim.oppChanceTie >= 90)) {
            return `<span class="cut-badge badge-locked" title="Pewny awans do Top Cut">🔒 LOCKED</span>`;
        } else if (sim.chanceTie >= 75) {
            return `<span class="cut-badge badge-safe-id" title="Remis daje ${sim.chanceTie}% szans na Cut">🤝 SAFE ID</span>`;
        } else if (sim.chanceWin >= 75) {
            return `<span class="cut-badge badge-win-in" title="Wygrana daje ${sim.chanceWin}% szans na Cut">🎯 WIN & IN</span>`;
        } else if (sim.chanceWin >= 35) {
            return `<span class="cut-badge badge-bubble" title="Strefa Bubble - o awansie decydują tiebreakery">🟡 BUBBLE</span>`;
        } else {
            return `<span class="cut-badge badge-eliminated" title="Brak realnych szans na awans">💀 ELIMINATED</span>`;
        }
    }
}

// -------------------------------------------------------------
// HISTORIA MECZÓW I INSPEKTOR TIEBREAKERÓW OMWP
// -------------------------------------------------------------

function getPlayerMatchIndexKey(data) {
    if (!data) return '';
    return [
        data.eventId || '',
        data.activeRound || 0,
        data.standingsRound || 0,
        data._slimVersion || 0,
        Object.keys(data.roundsMatches || {}).length
    ].join(':');
}

/**
 * Build playerId → [{round, match, p1Id, p2Id}] once per snapshot.
 * OMWP inspector then does O(rounds_for_player) instead of O(all matches).
 */
function ensurePlayerMatchIndex(data, standingsMap) {
    const key = getPlayerMatchIndexKey(data);
    if (cachedPlayerMatchIndex && cachedPlayerMatchIndexEventKey === key) {
        return cachedPlayerMatchIndex;
    }
    const index = new Map();
    const add = (playerId, entry) => {
        if (playerId == null) return;
        const k = String(playerId);
        let arr = index.get(k);
        if (!arr) {
            arr = [];
            index.set(k, arr);
        }
        arr.push(entry);
    };

    if (data?.roundsMatches && typeof data.roundsMatches === 'object') {
        const roundsKeys = Object.keys(data.roundsMatches).map(Number).sort((a, b) => a - b);
        for (const rNum of roundsKeys) {
            const rData = data.roundsMatches[rNum] || data.roundsMatches[String(rNum)];
            if (!rData) continue;
            const matches = extractPairingsList(rData.matches);
            for (let i = 0; i < matches.length; i++) {
                const m = matches[i];
                const p1 = resolvePlayer(getMatchParticipant(m, 1), standingsMap);
                const p2 = resolvePlayer(getMatchParticipant(m, 2), standingsMap);
                const entry = { round: rNum, match: m, p1, p2 };
                if (p1?.id != null) add(p1.id, entry);
                if (p2?.id != null) add(p2.id, entry);
            }
        }
    } else {
        const currentMatches = getActivePairingsList(data);
        for (let i = 0; i < currentMatches.length; i++) {
            const m = currentMatches[i];
            const p1 = resolvePlayer(getMatchParticipant(m, 1), standingsMap);
            const p2 = resolvePlayer(getMatchParticipant(m, 2), standingsMap);
            const entry = { round: data?.activeRound || 0, match: m, p1, p2 };
            if (p1?.id != null) add(p1.id, entry);
            if (p2?.id != null) add(p2.id, entry);
        }
    }

    cachedPlayerMatchIndex = index;
    cachedPlayerMatchIndexEventKey = key;
    return index;
}

function getPlayerHistoricalMatches(playerId, data) {
    const history = [];
    if (!data) return history;
    const standingsMap = (cachedStandingsMap && cachedStandingsMap.size > 0)
        ? cachedStandingsMap
        : buildStandingsMap(data.standings?.standings || []);
    const pIdStr = String(playerId);
    const index = ensurePlayerMatchIndex(data, standingsMap);
    const entries = index.get(pIdStr) || [];

    for (let i = 0; i < entries.length; i++) {
        const { round: rNum, match: m, p1, p2 } = entries[i];
        const id1 = p1 ? String(p1.id) : null;
        const id2 = p2 ? String(p2.id) : null;
        if (id1 !== pIdStr && id2 !== pIdStr) continue;
        const isP1 = (id1 === pIdStr);
        const opp = isP1 ? p2 : p1;
        const scores = getMatchScores(m);
        const status = (m.status || m.state || "").toUpperCase();
        const isDraw = m.match_is_intentional_draw || m.match_is_unintentional_draw || status === "DRAW";
        const isComplete = isMatchComplete(m);

        let outcome = "W TOKU";
        let myScore = isP1 ? scores.score1 : scores.score2;
        let oppScore = isP1 ? scores.score2 : scores.score1;

        if (isComplete) {
            if (isDraw) outcome = "TIE";
            else if (scores.winnerId != null) {
                outcome = (String(scores.winnerId) === pIdStr) ? "WIN" : "LOSS";
            } else if (myScore > oppScore) {
                outcome = "WIN";
            } else if (oppScore > myScore) {
                outcome = "LOSS";
            }
        }

        history.push({
            round: rNum,
            match: m,
            table: m.table_number || m.tableNumber || "?",
            opponent: opp,
            myScore,
            oppScore,
            outcome,
            isComplete
        });
    }

    return history;
}

function openOmwpInspector(playerId) {
    if (!latestData || !latestData.standings?.standings) return;
    const standings = latestData.standings.standings;
    const targetPlayer = standings.find(p => String(p.player?.id || p.id) === String(playerId));
    if (!targetPlayer) return;

    const modal = document.getElementById('omwpInspectorModal');
    if (!modal) return;

    const name = formatStandingsPlayerName(targetPlayer);
    setElText('omwpPlayerName', name);

    const officialOmwp = ((targetPlayer.opponent_match_win_percentage || 0) * 100).toFixed(2);
    const officialGwp = ((targetPlayer.game_win_percentage || 0) * 100).toFixed(2);
    const officialOgwp = ((targetPlayer.opponent_game_win_percentage || 0) * 100).toFixed(2);
    setElText('omwpCurrentVal', officialOmwp + "%");
    setElText('omwpCurrentGwp', officialGwp + "%");
    setElText('omwpCurrentOgwp', officialOgwp + "%");

    const standingsMap = (cachedStandingsMap && cachedStandingsMap.size > 0)
        ? cachedStandingsMap
        : buildStandingsMap(standings);
    const totalRounds = getEffectiveTotalRounds(latestData);
    const activeRound = resolveActiveRound(latestData);
    const inSwiss = activeRound <= totalRounds;
    const activePairingsList = inSwiss ? getActivePairingsList(latestData) : [];
    const baseRound = Math.min(Number(latestData.standingsRound) || 0, totalRounds);
    const isLive = inSwiss && activeRound > baseRound;

    // Mecze pobrane w całości (z wynikiem w grach) + starsze rundy ze skrótu historii.
    const past = buildOpponentHistory(latestData, baseRound);
    const history = getPlayerHistoricalMatches(playerId, latestData).filter((h) => h.round <= totalRounds && h.opponent?.id != null);
    const known = new Set(history.map((h) => h.round));
    (past?.get(String(playerId))?.rounds || []).forEach((r) => {
        if (known.has(r.round) || r.opponentId == null) return;
        const opp = standingsMap.get(r.opponentId);
        history.push({ round: r.round, opponent: { id: r.opponentId, name: opp?.name }, outcome: r.outcome, isComplete: true });
    });
    history.sort((a, b) => a.round - b.round);
    const liveById = new Map((cachedLiveStandings.length ? cachedLiveStandings : standings)
        .map((p) => [String(p.player?.id ?? p.id), p]));
    const liveMatchOf = new Map();
    if (isLive) {
        activePairingsList.forEach((m) => [0, 1].forEach((slot) => {
            const id = matchSlotPlayerId(m, slot);
            if (id != null) liveMatchOf.set(String(id), m);
        }));
    }
    const core = getTieSimCore();

    const tbody = document.getElementById('omwpOpponentsBody');
    if (!tbody) return;

    if (history.length === 0) {
        tbody.innerHTML = `<tr><td colspan="9" style="padding: 20px; color: #888;">Brak zapisanej historii meczów dla tego gracza w pobranych rundach.</td></tr>`;
        setElText('omwpMaxVal', officialOmwp + "%");
        setElText('omwpMinVal', officialOmwp + "%");
        setElHtml('omwpInsightBox', `Brak danych o rozegranych rundach. Tiebreaker bazuje na oficjalnym OMWP (${officialOmwp}%) oraz OGW% (${officialOgwp}%) z API.`);
        modal.style.display = 'flex';
        return;
    }

    let floorCount = 0;
    let boostCount = 0;
    let dragCount = 0;
    let rowsHtml = "";

    let maxMwpSum = 0;
    let minMwpSum = 0;

    history.forEach(item => {
        const oppId = item.opponent?.id;
        const oppStanding = oppId ? standings.find(p => String(p.player?.id || p.id) === String(oppId)) : null;
        
        let oppName = item.opponent?.name || "Nieznany";
        if (oppStanding) oppName = formatStandingsPlayerName(oppStanding);

        const safeOppName = escapeHtml(oppName);
        const liveMatch = liveMatchOf.get(String(oppId)) || null;
        const isOppStillPlaying = Boolean(liveMatch && !isMatchComplete(liveMatch));
        // Po starcie pucharu tabela Play Hub zawiera też punkty z Top Cutu, a te nie liczą się do OMW% ze Swissa.
        const oppPast = !inSwiss ? past?.get(String(oppId)) : null;
        const oppPts = oppPast ? pointsFromHistory(oppPast) : Number(liveById.get(String(oppId))?.livePoints ?? oppStanding?.match_points ?? 0);
        const oppPlayed = (past?.get(String(oppId))?.played ?? roundsPlayedFromRecord(oppStanding, baseRound))
            + (liveMatch && !isOppStillPlaying ? 1 : 0);
        const oppRecord = escapeHtml(oppStanding ? (oppStanding.record || oppStanding.match_record || `${oppStanding.user_event_status?.matches_won || 0}-${oppStanding.user_event_status?.matches_lost || 0}`) : "-");
        const oppGwp = oppStanding ? ((oppStanding.game_win_percentage || 0) * 100).toFixed(1) + "%" : "-";

        // MW% rywala: jego punkty przez rundy, które sam rozegrał (nie przez wszystkie rundy turnieju).
        const oppMwp = core.matchWinPct(oppPts, oppPlayed);
        const isFloor = oppPlayed === 0 || oppPts / (3 * oppPlayed) < core.MW_FLOOR;
        const liveMatchInfo = isOppStillPlaying
            ? `<span style="color: #f39c12; font-weight: bold;">⚔️ Stół #${escapeHtml(liveMatch.table_number || '?')} (W grze)</span>`
            : "Zakończony";
        maxMwpSum += isOppStillPlaying ? core.matchWinPct(oppPts + 3, oppPlayed + 1) : oppMwp;
        minMwpSum += isOppStillPlaying ? core.matchWinPct(oppPts, oppPlayed + 1) : oppMwp;

        let impactBadge = "";
        const playerOmwpFloat = (targetPlayer.opponent_match_win_percentage || 0.5);
        if (isFloor) {
            impactBadge = `<span class="badge-floor">🛡️ Podłoga 33%</span>`;
            floorCount++;
        } else if (oppMwp > playerOmwpFloat) {
            const diff = ((oppMwp - playerOmwpFloat) * 100).toFixed(1);
            impactBadge = `<span class="badge-boost">🚀 Podbija (+${diff}%)</span>`;
            boostCount++;
        } else {
            const diff = ((playerOmwpFloat - oppMwp) * 100).toFixed(1);
            impactBadge = `<span class="badge-drag">📉 Obniża (-${diff}%)</span>`;
            dragCount++;
        }

        const score = item.myScore != null ? ` (${item.myScore}-${item.oppScore})` : '';
        let resultBadge = `<span style="color: #aaa;">${escapeHtml(item.outcome)}</span>`;
        if (item.outcome === "WIN") resultBadge = `<span style="color: #2ecc71; font-weight: bold;">WIN${score}</span>`;
        if (item.outcome === "LOSS") resultBadge = `<span style="color: #e74c3c; font-weight: bold;">LOSS${score}</span>`;
        if (item.outcome === "TIE") resultBadge = `<span style="color: #f1c40f; font-weight: bold;">TIE${score}</span>`;

        rowsHtml += `
            <tr>
                <td><strong>R${item.round}</strong></td>
                <td style="text-align: left; font-weight: 600;">${safeOppName}</td>
                <td>${resultBadge}</td>
                <td>${oppRecord}</td>
                <td><strong>${oppPts} pkt</strong></td>
                <td><strong>${(oppMwp * 100).toFixed(1)}%</strong></td>
                <td>${oppGwp}</td>
                <td>${impactBadge}</td>
                <td>${liveMatchInfo}</td>
            </tr>
        `;
    });

    tbody.innerHTML = rowsHtml;

    // Bez kompletu rund średnia z części rywali byłaby fałszywa, więc zostaje oficjalna wartość.
    const complete = Boolean(past);
    const maxOmwp = complete ? ((maxMwpSum / history.length) * 100).toFixed(1) : officialOmwp;
    const minOmwp = complete ? ((minMwpSum / history.length) * 100).toFixed(1) : officialOmwp;
    setElText('omwpMaxVal', maxOmwp + "%");
    setElText('omwpMinVal', minOmwp + "%");

    let insightText = complete
        ? `Gracz rozegrał mecze z <strong>${history.length}</strong> rywalami. `
        : `⚠️ Serwer nie ma jeszcze wszystkich rund, więc lista rywali jest niepełna (${history.length}), a OMW% to oficjalna wartość z tabeli. `;
    if (boostCount > 0) insightText += `Aż <strong>${boostCount}</strong> rywali radzi sobie świetnie i ciągnie OMWP w górę (🚀). `;
    if (floorCount > 0) insightText += `<strong>${floorCount}</strong> rywali jest objętych ochronnym limitem 33% (🛡️), dzięki czemu ich porażki nie obniżają OMWP poniżej 33%. `;
    if (maxOmwp !== minOmwp) {
        insightText += `<br/>⚡ <strong>Wpływ trwających meczów:</strong> Część Twoich byłych rywali wciąż gra w tej rundzie! Jeśli wygrają swoje mecze, Twoje OMWP może wzrosnąć nawet do <strong>${maxOmwp}%</strong>.`;
    }
    insightText += `<br/>ℹ️ <strong>OGW% (${officialOgwp}%):</strong> Średnia z indywidualnych Game Win % (GW%) Twoich przeciwników. Jeśli Ty i inny gracz macie identyczne punkty, OMW% i GW%, to właśnie wyższy OGW% decyduje o awansie!`;

    setElHtml('omwpInsightBox', insightText);
    modal.style.display = 'flex';
}

function closeOmwpInspector(event) {
    if (event && event.target && event.target.id !== 'omwpInspectorModal' && !event.target.classList.contains('modal-close-btn')) {
        return;
    }
    const modal = document.getElementById('omwpInspectorModal');
    if (modal) modal.style.display = 'none';
}

// -------------------------------------------------------------
// SYMULATOR PAROWAŃ NA NASTĘPNĄ RUNDĘ (SWISS PREDICTOR)
// -------------------------------------------------------------

function switchPredictorScenario(scenario) {
    currentPredictorScenario = scenario;
    ['scenarioBtnWin', 'scenarioBtnTie', 'scenarioBtnLoss'].forEach(id => {
        document.getElementById(id)?.classList.remove('active');
    });
    if (scenario === 'WIN') document.getElementById('scenarioBtnWin')?.classList.add('active');
    if (scenario === 'TIE') document.getElementById('scenarioBtnTie')?.classList.add('active');
    if (scenario === 'LOSS') document.getElementById('scenarioBtnLoss')?.classList.add('active');
    
    if (latestData && currentSelectedPlayerId) {
        const standings = latestData.standings?.standings || [];
        const targetPlayer = standings.find(p => String(p.player?.id || p.id) === String(currentSelectedPlayerId));
        const activeRound = resolveActiveRound(latestData);
        const totalRounds = getEffectiveTotalRounds(latestData);
        const cached = simulatedResultsCache.get(String(currentSelectedPlayerId));
        if (targetPlayer) {
            recalculateNextRoundPairingsPredictor(cached?.sim, targetPlayer, activeRound, totalRounds);
        }
    }
}

function recalculateNextRoundPairingsPredictor(sim, targetPlayer, activeRound, totalRounds) {
    const panel = document.getElementById('nextRoundPairingsPanel');
    if (!panel) return;

    if (!latestData || activeRound >= totalRounds) {
        panel.style.display = 'none';
        return;
    }

    // Przy bardzo dużych polach ogranicz listę kandydatów (UI), rachunek i tak jest O(N)
    const gateHeavy = shouldGateHeavyUi(resolvePlayerCount(
        latestData,
        latestData.standings?.standings?.length || cachedLiveStandings.length || 0
    ));

    panel.style.display = 'block';
    setElText('predictorNextRoundNum', activeRound + 1);

    const basePts = (targetPlayer.livePoints || targetPlayer.match_points);
    const isFinished = sim?.isCurrentMatchFinished ?? false;

    const pWin = isFinished ? basePts : (basePts + 3);
    const pTie = isFinished ? basePts : (basePts + 1);
    const pLoss = isFinished ? basePts : basePts;

    setElText('predictorWinPts', pWin);
    setElText('predictorTiePts', pTie);
    setElText('predictorLossPts', pLoss);

    let targetScenarioPts = pWin;
    if (currentPredictorScenario === 'TIE') targetScenarioPts = pTie;
    if (currentPredictorScenario === 'LOSS') targetScenarioPts = pLoss;

    const history = getPlayerHistoricalMatches(targetPlayer.player.id, latestData);
    const playedOpponentsIds = new Set(history.map(h => String(h.opponent?.id)).filter(Boolean));
    playedOpponentsIds.add(String(targetPlayer.player.id));

    const standings = latestData.standings?.standings || [];
    const candidates = [];

    standings.forEach(p => {
        const pIdStr = String(p.player?.id || p.id);
        if (playedOpponentsIds.has(pIdStr)) return;

        const candLivePts = (p.livePoints || p.match_points);
        let candExpectedPts = candLivePts;
        if (!isFinished && p.delta === 0) {
            candExpectedPts = candLivePts + 1.5;
        }

        const delta = Math.abs(candExpectedPts - targetScenarioPts);
        let weight = 2;
        let bracketTag = "Możliwy Pair-down";

        if (delta <= 0.8) {
            weight = 100;
            bracketTag = "Ten sam koszyk punktowy";
        } else if (delta <= 1.8) {
            weight = 45;
            bracketTag = (candExpectedPts > targetScenarioPts) ? "Bliski Pair-up (+1)" : "Bliski Pair-down (-1)";
        } else if (delta <= 3.2) {
            weight = 18;
            bracketTag = (candExpectedPts > targetScenarioPts) ? "Pair-up (+3)" : "Pair-down (-3)";
        } else {
            weight = 3;
            bracketTag = (candExpectedPts > targetScenarioPts) ? "Daleki Pair-up" : "Daleki Pair-down";
        }

        const candOmwp = p.opponent_match_win_percentage || 0.5;
        const targetOmwp = targetPlayer.opponent_match_win_percentage || 0.5;
        const omwpCloseness = Math.max(0.5, 1.0 - Math.abs(candOmwp - targetOmwp));
        weight *= omwpCloseness;

        candidates.push({
            player: p,
            name: formatStandingsPlayerName(p),
            pts: candLivePts,
            omwp: (candOmwp * 100).toFixed(1) + "%",
            record: p.record || p.match_record || "-",
            weight,
            bracketTag
        });
    });

    const listEl = document.getElementById('predictorCandidatesList');
    const summaryEl = document.getElementById('predictorSummaryText');
    if (!listEl) return;

    if (candidates.length === 0) {
        listEl.innerHTML = `<div style="grid-column: span 2; padding: 15px; color: #888; text-align: center;">Brak dostępnych rywali w systemie Swiss (grano już ze wszystkimi graczami).</div>`;
        if (summaryEl) summaryEl.innerHTML = `Rozegrano już mecze z każdym uczestnikiem turnieju.`;
        return;
    }

    const totalWeight = candidates.reduce((sum, c) => sum + c.weight, 0);
    candidates.forEach(c => {
        c.prob = Math.max(1, Math.round((c.weight / totalWeight) * 100));
    });

    candidates.sort((a, b) => b.prob - a.prob);
    const topCandidates = candidates.slice(0, gateHeavy ? 5 : 8);

    if (summaryEl) {
        const scenarioLabel = currentPredictorScenario === 'WIN' ? 'WYGRANEJ' : (currentPredictorScenario === 'TIE' ? 'REMISIE' : 'PORAŻCE');
        summaryEl.innerHTML = `
            🎯 Przy Twoim wyniku po <strong>${scenarioLabel}</strong> (${targetScenarioPts} pkt), algorytm zidentyfikował 
            <strong>${candidates.length}</strong> uprawnionych rywali (z którymi jeszcze nie grałeś). Poniżej najbardziej prawdopodobne parowania w Rundzie ${activeRound + 1}:
        `;
    }

    listEl.innerHTML = topCandidates.map(c => `
        <div class="candidate-card clickable-row" onclick="selectPlayerForTie('${escapeJsAttr(c.player.player?.id || c.player.id)}')" title="Kliknij, aby przeanalizować mecz z tym rywalem">
            <div>
                <div class="candidate-name">${escapeHtml(c.name)}</div>
                <div class="candidate-sub">Aktualnie: <strong>${c.pts} pkt</strong> | Bilans: ${escapeHtml(c.record)} | OMWP: ${c.omwp}</div>
                <div class="candidate-bracket-tag">${escapeHtml(c.bracketTag)}</div>
            </div>
            <div class="candidate-prob-badge">
                ${c.prob}%
                <div style="font-size: 10px; color: #94a3b8; font-weight: normal;">szans</div>
            </div>
        </div>
    `).join('');
}

// -------------------------------------------------------------
// KALKULATOR ROZKŁADU KOSZYKÓW PUNKTOWYCH (CUT LINE BREAKDOWN)
// -------------------------------------------------------------

/**
 * Ile stołów musi grać, żeby umówione remisy nie podbiły miękkiego cutu (Top X + remisujący punktami).
 *
 * Liczymy na punktach SPRZED ostatniej rundy: przy progu S każdy stół „S na S”, który weźmie ID,
 * daje dwie osoby na S+1, a rozegrany tylko jedną. Próg zostaje na S, gdy na >= S+1 skończy
 * mniej niż X osób. Pozostałe otwarte stoły („z dołu”) liczymy w najgorszym wariancie, a
 * minTablesBestCase mówi, ile wystarczy, gdy dołożą najmniej osób.
 *
 * options: { activeRound, totalRounds }. Poza ostatnią rundą Swissa wynik nie ma sensu, więc go nie ma.
 */
function calculateSoftCutIdInflation(liveStandings, pairingsList = [], cutSize = 32, options = {}) {
    if (!liveStandings || liveStandings.length === 0) return null;
    const size = Math.max(2, Math.min(256, Number(cutSize) || 32));

    const ptsById = new Map();
    const nameById = new Map();
    for (const p of liveStandings) {
        const id = p?.player?.id ?? p?.id;
        if (id == null) continue;
        ptsById.set(String(id), Number(p.livePoints ?? p.match_points ?? 0));
        nameById.set(String(id), formatStandingsPlayerName(p));
    }
    if (ptsById.size < size) return null;

    const threshOf = (map) => [...map.values()].sort((x, y) => y - x)[size - 1];
    const countGe = (map, min) => {
        let n = 0;
        for (const v of map.values()) if (v >= min) n++;
        return n;
    };
    const currentThresh = threshOf(ptsById);
    const currentInvites = countGe(ptsById, currentThresh);
    const totalRounds = Number(options.totalRounds) || null;
    const idle = (reason) => ({
        cutSize: size,
        relevant: false,
        reason,
        totalRounds,
        currentThresh,
        currentInvites,
        mirrorScore: null,
        bandPts: null,
        lockedIdTables: 0,
        openMirrorTables: 0,
        playedMirrorTables: 0,
        mirrorTables: 0,
        climberTables: 0,
        maxClimbersToBand: 0,
        geBandNow: currentInvites,
        geBandIfAllId: currentInvites,
        geBandIfAllPlay: currentInvites,
        minTablesMustPlay: 0,
        minTablesBestCase: 0,
        minPeopleMustPlay: 0,
        minAchievableSoftCut: currentThresh,
        canReachMinSoftCut: true,
        projectedThreshIfAllId: currentThresh,
        projectedThreshIfAllPlay: currentThresh,
        projectedInvitesIfAllId: currentInvites,
        projectedInvitesIfAllPlay: currentInvites,
        roundOver: false,
        tables: []
    });

    const activeRound = Number(options.activeRound) || null;
    if (activeRound && totalRounds && activeRound < totalRounds) return idle('not_last_round');
    if (activeRound && totalRounds && activeRound > totalRounds) return idle('swiss_over');

    // Mecze rundy + cofnięcie skończonych wyników do punktów sprzed rundy.
    const prePts = new Map(ptsById);
    const tables = [];
    const list = Array.isArray(pairingsList) ? pairingsList : extractPairingsList(pairingsList);
    for (const match of list) {
        if (!match) continue;
        const ids = [1, 2].map((slot) => {
            const raw = getMatchParticipant(match, slot);
            const id = raw && typeof raw === 'object' ? (raw.id ?? raw.player?.id ?? null) : raw;
            return id == null ? null : String(id);
        });
        const [k1, k2] = ids;
        const complete = isMatchComplete(match);
        const status = String(match.status || match.state || '').toUpperCase();
        const draw = Boolean(match.match_is_intentional_draw || match.match_is_unintentional_draw || status === 'DRAW');
        const { score1, score2, winnerId } = getMatchScores(match);
        const winner = winnerId != null ? String(winnerId) : (score1 > score2 ? k1 : (score2 > score1 ? k2 : null));
        if (complete) {
            for (const k of ids) {
                if (k == null || !ptsById.has(k)) continue;
                const gained = draw ? 1 : (winner === k ? 3 : 0);
                prePts.set(k, Math.max(0, ptsById.get(k) - gained));
            }
        }
        if (k1 == null || k2 == null || !ptsById.has(k1) || !ptsById.has(k2)) continue;
        const state = !complete ? 'open' : (draw ? 'locked_id' : 'played');
        tables.push({ table: match.table_number ?? match.tableNumber ?? null, state, ids, winner });
    }

    const pre = (k) => prePts.get(k);
    const isMirror = (t) => pre(t.ids[0]) === pre(t.ids[1]);
    const startThresh = threshOf(prePts);
    // Stół poniżej progu wejściowego nie może go podbić: po ID ma najwyżej tyle, ile próg wynosi już teraz.
    const scores = [...new Set(tables.filter((t) => isMirror(t) && pre(t.ids[0]) >= startThresh && t.state !== 'played')
        .map((t) => pre(t.ids[0])))].sort((x, y) => x - y);
    if (!scores.length) return idle('no_mirrors');

    /** Ile osób z otwartego stołu poza lustrami skończy na >= band: najmniej i najwięcej. */
    const climbRange = (t, band) => {
        const [p1, p2] = t.ids.map(pre);
        const counts = [[3, 0], [0, 3], [1, 1]].map(([g1, g2]) => (p1 + g1 >= band ? 1 : 0) + (p2 + g2 >= band ? 1 : 0));
        return { min: Math.min(...counts), max: Math.max(...counts) };
    };
    const analyse = (score) => {
        const band = score + 1;
        const mirrors = tables.filter((t) => isMirror(t) && pre(t.ids[0]) === score);
        const open = mirrors.filter((t) => t.state === 'open');
        const locked = mirrors.filter((t) => t.state === 'locked_id');
        const others = tables.filter((t) => t.state === 'open' && !mirrors.includes(t));
        const moving = new Set([...open, ...locked, ...others].flatMap((t) => t.ids));
        let fixed = 0;
        for (const [k, v] of ptsById) if (!moving.has(k) && v >= band) fixed++;
        const ranges = others.map((t) => climbRange(t, band));
        const sum = (key) => ranges.reduce((acc, r) => acc + r[key], 0);
        const flex = open.length + locked.length;
        const needed = (climbers) => {
            const k = Math.max(0, fixed + 2 * flex + climbers - (size - 1));
            return k <= flex ? k : null;
        };
        return { score, band, mirrors, open, locked, others, ranges, fixed, flex, worst: needed(sum('max')), best: needed(sum('min')) };
    };
    // Najniższy próg, który da się jeszcze utrzymać; gdy żaden, zostajemy przy pierwszym.
    const analysed = scores.map(analyse);
    const pick = analysed.find((x) => x.best != null) || analysed[0];
    const { score: mirrorScore, band: bandPts, open, locked, others, ranges, flex } = pick;
    const played = pick.mirrors.length - flex;

    /** Punkty na koniec rundy, gdy z luster S na S zagra playCount stołów, a stoły z dołu dołożą najwięcej osób. */
    const project = (playCount) => {
        const m = new Map(ptsById);
        [...open, ...locked].forEach((t, i) => {
            const plays = i < playCount;
            m.set(t.ids[0], mirrorScore + (plays ? 3 : 1));
            m.set(t.ids[1], mirrorScore + (plays ? 0 : 1));
        });
        others.forEach((t, i) => {
            const [p1, p2] = t.ids.map(pre);
            const outcomes = [[3, 0], [0, 3], [1, 1]];
            const best = outcomes.find(([g1, g2]) =>
                (p1 + g1 >= bandPts ? 1 : 0) + (p2 + g2 >= bandPts ? 1 : 0) === ranges[i].max);
            m.set(t.ids[0], p1 + best[0]);
            m.set(t.ids[1], p2 + best[1]);
        });
        return m;
    };
    const ifAllId = project(0);
    const ifAllPlay = project(flex);
    const projectedThreshIfAllId = threshOf(ifAllId);
    const projectedThreshIfAllPlay = threshOf(ifAllPlay);
    const minTablesMustPlay = pick.worst;
    const climbing = others.filter((t, i) => ranges[i].max > t.ids.filter((k) => pre(k) >= bandPts).length);

    return {
        cutSize: size,
        relevant: true,
        reason: 'ok',
        totalRounds,
        currentThresh,
        currentInvites,
        startThresh,
        mirrorScore,
        bandPts,
        lockedIdTables: locked.length,
        openMirrorTables: open.length,
        playedMirrorTables: played,
        mirrorTables: flex,
        climberTables: climbing.length,
        maxClimbersToBand: climbing.reduce((acc, t) => acc + ranges[others.indexOf(t)].max, 0),
        geBandNow: countGe(ptsById, bandPts),
        geBandIfAllId: countGe(ifAllId, bandPts),
        geBandIfAllPlay: countGe(ifAllPlay, bandPts),
        minTablesMustPlay,
        minTablesBestCase: pick.best,
        minPeopleMustPlay: minTablesMustPlay == null ? null : minTablesMustPlay * 2,
        minAchievableSoftCut: projectedThreshIfAllPlay,
        canReachMinSoftCut: minTablesMustPlay != null && projectedThreshIfAllPlay < projectedThreshIfAllId,
        projectedThreshIfAllId,
        projectedThreshIfAllPlay,
        projectedInvitesIfAllId: countGe(ifAllId, projectedThreshIfAllId),
        projectedInvitesIfAllPlay: countGe(ifAllPlay, projectedThreshIfAllPlay),
        roundOver: tables.every((t) => t.state !== 'open'),
        tables: pick.mirrors.map((t) => ({
            table: t.table,
            state: t.state,
            players: t.ids.map((k) => nameById.get(k) || `#${k}`)
        }))
    };
}

/**
 * Soft EUC warnings for intentional-draw inflation (Polish UI).
 * Returns [{ id, severity, short, fold? }] — short is always shown unless fold:true.
 *
 * When each fires (MAIN1 Soft EUC only):
 * - mass_id_risk: open bubble mirrors can still all ID and raise soft cut vs play-for-wins.
 * - mass_id_aftermath: mirrors already all/mostly ID'd and soft cut sits above min achievable.
 * - model_blind_spot: open inflation risk — W/L predictive models cannot foresee mass ID (London).
 * - cut_decided_above: some mirrors already ID'd; remaining open tables cannot (or barely can)
 *   reverse the inflated threshold — players may already be "playing into" it.
 * Live pairings/results keep refreshing the panel as matches finish (unchanged).
 */
function buildSoftCutIdInflationWarnings(info) {
    if (!info || !info.relevant) return [];

    const must = info.minTablesMustPlay;
    const open = Number(info.openMirrorTables) || 0;
    const locked = Number(info.lockedIdTables) || 0;
    const mirrors = Number(info.mirrorTables) || 0;
    const band = info.mirrorScore;
    const high = info.bandPts;
    const minCut = info.minAchievableSoftCut;
    const allIdThresh = info.projectedThreshIfAllId;
    const playThresh = info.projectedThreshIfAllPlay;
    const inflated = Number.isFinite(allIdThresh) && Number.isFinite(minCut) && allIdThresh > minCut;
    const warnings = [];

    if (open > 0 && inflated && (must == null || must > 0)) {
        warnings.push({
            id: 'mass_id_risk',
            severity: 'warn',
            short: `Masowe ID na ${band} (np. wszystkie stoły biorą remis) może podbić soft cut do ${allIdThresh} — wyraźnie wyżej niż przy grze o wygrane (${minCut}).`,
            fold: false
        });
    }

    if (open === 0 && locked > 0 && inflated
        && Number(info.currentThresh) >= Number(allIdThresh)
        && Number(info.currentThresh) > Number(minCut)) {
        warnings.push({
            id: 'mass_id_aftermath',
            severity: 'warn',
            short: `Masowe ID na ${band} już podbiło soft cut do ${info.currentThresh} (przy grze o wygrane byłby ${minCut}).`,
            fold: false
        });
    }

    if (open > 0 && inflated) {
        warnings.push({
            id: 'model_blind_spot',
            severity: 'info',
            short: `Modele „wszyscy grają o W/L” nie przewidzą, że cały pas ${band} weźmie ID (lekcja London R15). LIVE i tak dogrywa wyniki na bieżąco.`,
            fold: false
        });
    }

    // Locked IDs cannot be undone — only open mirrors can still deliver W/L.
    if (open > 0 && locked > 0 && (must == null || must > 0)) {
        const best = info.minTablesBestCase;
        if (best != null && best <= open && (must == null || must > open)) {
            warnings.push({
                id: 'depends_on_climbers',
                severity: 'warn',
                short: `Padło już ${locked} ID, a otwartych stołów ${band} na ${band} jest ${open}. Próg ${minCut} zostanie tylko wtedy, gdy zagra ich co najmniej ${best} i stoły z dołu dołożą mało osób.`,
                fold: false
            });
        } else if (must == null || must > open) {
            warnings.push({
                id: 'cut_decided_above',
                severity: 'alert',
                short: `Wyżej na bubble już padło ${locked} ID — nawet gdy wszystkie ${open} otwarte stoły zagrają, nie złapiecie soft cutu ${minCut}. Gracie już w nadmuchany próg (~${allIdThresh || high}); kolejne ID tylko pogarszają.`,
                fold: false
            });
        } else if (must > 0) {
            warnings.push({
                id: 'cut_decided_above',
                severity: 'warn',
                short: `Część stołów wyżej już wzięła ID (${locked}/${mirrors}). Decyzja o progu w dużej mierze zapadła powyżej — żeby jeszcze złapać ${minCut}, ≥${must} z pozostałych ${open} musi GRAĆ; kolejne ID pogarszają.`,
                fold: false
            });
        }
    }

    return warnings;
}

function formatSoftCutIdInflationWarningsHtml(warnings) {
    if (!Array.isArray(warnings) || warnings.length === 0) return '';
    const visible = warnings.filter((w) => w && !w.fold && w.short);
    const folded = warnings.filter((w) => w && w.fold && w.short);
    const renderOne = (w) => {
        const sev = w.severity === 'alert' ? 'alert' : (w.severity === 'info' ? 'info' : 'warn');
        return `<div class="soft-euc-play-hint__warn soft-euc-play-hint__warn--${sev}" data-soft-euc-warn="${escapeHtml(String(w.id))}">${escapeHtml(w.short)}</div>`;
    };
    let html = visible.map(renderOne).join('');
    if (folded.length) {
        html += `<details class="copy-fold soft-euc-fold soft-euc-warn-fold"><summary>więcej o ryzyku ID</summary>${folded.map(renderOne).join('')}</details>`;
    }
    return html;
}

function formatSoftCutIdInflationHtml(info, { alwaysShow = false } = {}) {
    // Empty / waiting state — still visible when soft cut is on, so the tool isn't "buried".
    if (!info || !info.relevant) {
        if (!alwaysShow) return '';
        const idleText = {
            not_last_round: `Ile stołów musi grać, policzę w ostatniej rundzie Swissa (R${info?.totalRounds}). Wcześniej ID nie decydują jeszcze o progu.`,
            swiss_over: `Swiss skończony. Soft cut: ${info?.currentThresh} pkt, ${info?.currentInvites} osób.`
        }[info?.reason] || 'Czekam na lustrzane stoły na bubble.';
        return `
            <div id="softEucPlayHintCard" class="soft-euc-play-hint soft-euc-play-hint--idle">
                <div class="soft-euc-play-hint__eyebrow">Soft EUC</div>
                <div class="soft-euc-play-hint__title">Minimalny soft cut</div>
                <div class="soft-euc-play-hint__answer">${escapeHtml(idleText)}</div>
            </div>
        `;
    }

    const must = info.minTablesMustPlay;
    const people = info.minPeopleMustPlay;
    const minCut = info.minAchievableSoftCut;
    const band = info.mirrorScore;
    const high = info.bandPts;
    const cut = info.cutSize;
    const geAllId = info.geBandIfAllId;
    const warnings = buildSoftCutIdInflationWarnings(info);
    const warningsHtml = formatSoftCutIdInflationWarningsHtml(warnings);
    let headline;
    let riskTone = 'ok';
    const played = Number(info.playedMirrorTables) || 0;
    const allMirrors = info.mirrorTables + played;
    if (info.roundOver) {
        const held = must === 0;
        riskTone = held ? 'ok' : 'warn';
        const result = `Runda skończona: soft cut ${info.currentThresh} pkt, ${info.currentInvites} osób.`;
        if (held) headline = `${result} Z ${allMirrors} stołów ${band} na ${band} zagrało ${played} i to wystarczyło, żeby nie podbić progu ponad ${band}.`;
        else if (must == null) headline = `${result} Progu ${band} nie dało się utrzymać, nawet gdyby zagrały wszystkie stoły ${band} na ${band} (${allMirrors}).`;
        else headline = `${result} Żeby zostało ${band}, musiało grać ≥ ${must + played} z ${allMirrors} stołów ${band} na ${band} (${(must + played) * 2} osób), a zagrało ${played}.`;
    } else if (info.openMirrorTables === 0 && must !== 0) {
        headline = `Wszystkie stoły ${band} na ${band} są skończone (ID: ${info.lockedIdTables}, zagrało: ${played}). `
            + (info.minTablesBestCase === 0
                ? `Próg ${band} zostanie tylko wtedy, gdy stoły z dołu dołożą mało osób na ≥${high}.`
                : `Progu ${band} nie da się już utrzymać.`);
        riskTone = 'warn';
    } else if (must == null) {
        headline = `Te ${info.mirrorTables} lustrzane stoły same nie zbiją soft progu — nawet gdyby wszystkie grały, próg zostaje przy ${minCut} pkt (za mało, by zejść poniżej Top ${cut} na ≥${high}).`;
        riskTone = 'warn';
    } else if (must === 0) {
        headline = `Soft próg EUC nie zależy już od tych ID — 0 stołów musi grać. Minimalny soft cut z tych mirorów: ${minCut} pkt.`;
        riskTone = 'ok';
    } else {
        headline = `Żeby złapać najszerszy soft cut (${minCut} pkt): ≥ ${must} stołów (${people} osób) na ${band} pkt musi GRAĆ (W/L, nie ID) — z ${info.mirrorTables} lustrzanych.`
            + (played ? ` Zagrało już ${played}, to liczba kolejnych.` : '')
            + (info.minTablesBestCase != null && info.minTablesBestCase < must
                ? ` Wystarczy ${info.minTablesBestCase}, jeśli stoły z dołu dołożą najmniej osób.` : '');
        riskTone = 'warn';
    }
    if (warnings.some((w) => w.severity === 'alert')) riskTone = 'warn';

    const openBit = info.openMirrorTables > 0
        ? `<strong>${info.openMirrorTables}</strong> nadal otwarte (LIVE)`
        : `<strong>0</strong> otwartych`;
    const lockedBit = `<strong>${info.lockedIdTables}</strong> już wzięło ID`;
    const climberBit = (info.climberTables > 0 && info.maxClimbersToBand > 0)
        ? ` W prognozie max wspinaczy z dołu: <strong>+${info.maxClimbersToBand}</strong> na ≥${high} (z ${info.climberTables} stołów poza mirorami) — bez nich „ile musi grać” wyglądałoby zbyt optymistycznie.`
        : '';

    const minCutStat = must == null
        ? `${minCut} pkt <span class="soft-euc-play-hint__stat-note">(tych mirorów nie starczy)</span>`
        : `${minCut} pkt`;
    const playStat = info.roundOver
        ? (must == null ? `zagrało ${played} z ${allMirrors}` : `≥ ${must + played} stołów, zagrało ${played}`)
        : must == null
        ? `niedostępne z tych ${info.mirrorTables} stołów`
        : (must === 0
            ? `0 stołów / 0 osób`
            : `≥ ${must} stołów / ${people} osób na ${band} pkt`);

    const detailBits = [
        `Mirory ${band} pkt → pas ≥${high}: ${lockedBit}, ${openBit}.`,
        `Próg teraz: <strong>${info.currentThresh} pkt</strong> (${info.currentInvites} inv.).`,
        `Wszystkie ID → <strong>${info.projectedThreshIfAllId}</strong>; wszystkie W/L → <strong>${info.projectedThreshIfAllPlay}</strong>.`,
        `1 stół W/L = −1 osoba z ≥${high} (nie −2).`
    ];
    if (climberBit) detailBits.push(climberBit.trim());

    return `
        <div id="softEucPlayHintCard" class="soft-euc-play-hint soft-euc-play-hint--${riskTone}">
            <div class="soft-euc-play-hint__eyebrow">Soft EUC · Top ${cut}</div>
            <div class="soft-euc-play-hint__title">Minimalny soft cut</div>
            <div class="soft-euc-play-hint__stats">
                <div class="soft-euc-play-hint__stat">
                    <div class="soft-euc-play-hint__stat-label">Min. soft cut</div>
                    <div class="soft-euc-play-hint__stat-value">${minCutStat}</div>
                </div>
                <div class="soft-euc-play-hint__stat">
                    <div class="soft-euc-play-hint__stat-label">${info.roundOver ? 'Musiało grać' : 'Musi grać'}</div>
                    <div class="soft-euc-play-hint__stat-value" style="color: ${riskTone === 'warn' ? '#f59e0b' : '#34d399'};">${playStat}</div>
                </div>
            </div>
            <div class="soft-euc-play-hint__answer" style="color: ${riskTone === 'warn' ? '#f59e0b' : '#34d399'};">
                ${escapeHtml(headline)}
            </div>
            ${warningsHtml}
            <details class="copy-fold soft-euc-fold">
                <summary>szczegóły</summary>
                <div class="soft-euc-play-hint__body">${detailBits.join(' ')}</div>
            </details>
        </div>
    `;
}

function calculateCutLineBreakdown(liveStandings, cutSize = 4, cutRule = 'hard') {
    if (!liveStandings || liveStandings.length === 0) {
        return null;
    }

    const sorted = [...liveStandings].sort((a, b) => {
        const ptsA = a.livePoints ?? a.match_points ?? 0;
        const ptsB = b.livePoints ?? b.match_points ?? 0;
        if (ptsB !== ptsA) return ptsB - ptsA;
        if ((b.opponent_match_win_percentage || 0) !== (a.opponent_match_win_percentage || 0)) {
            return (b.opponent_match_win_percentage || 0) - (a.opponent_match_win_percentage || 0);
        }
        if ((b.game_win_percentage || 0) !== (a.game_win_percentage || 0)) {
            return (b.game_win_percentage || 0) - (a.game_win_percentage || 0);
        }
        return (b.opponent_game_win_percentage || 0) - (a.opponent_game_win_percentage || 0);
    });

    const bubbleIdx = Math.min(Math.max(1, cutSize) - 1, sorted.length - 1);
    const gatekeeperPlayer = sorted[bubbleIdx];
    const bubblePts = gatekeeperPlayer.livePoints ?? gatekeeperPlayer.match_points ?? 0;

    const aboveBubblePlayers = sorted.filter(p => (p.livePoints ?? p.match_points ?? 0) > bubblePts);
    const lockedAboveCount = aboveBubblePlayers.length;
    const safePts = lockedAboveCount > 0
        ? Math.min(...aboveBubblePlayers.map(p => p.livePoints ?? p.match_points ?? 0))
        : (bubblePts + 1);

    const bubbleBracketPlayers = sorted.filter(p => (p.livePoints ?? p.match_points ?? 0) === bubblePts);
    const totalInBubbleBracket = bubbleBracketPlayers.length;

    const spotsForBubbleBracket = cutRule === 'soft'
        ? totalInBubbleBracket
        : Math.max(0, Math.min(totalInBubbleBracket, cutSize - lockedAboveCount));

    const missingFromBubbleBracket = Math.max(0, totalInBubbleBracket - spotsForBubbleBracket);
    const bubblePassRatePct = totalInBubbleBracket > 0
        ? Math.round((spotsForBubbleBracket / totalInBubbleBracket) * 100)
        : 0;

    const gatekeeper = {
        rank: bubbleIdx + 1,
        id: gatekeeperPlayer.player?.id || gatekeeperPlayer.id,
        name: formatStandingsPlayerName(gatekeeperPlayer),
        points: bubblePts,
        omwp: Number(((gatekeeperPlayer.opponent_match_win_percentage || 0) * 100).toFixed(2)),
        gwp: Number(((gatekeeperPlayer.game_win_percentage || 0) * 100).toFixed(2)),
        ogwp: Number(((gatekeeperPlayer.opponent_game_win_percentage || 0) * 100).toFixed(2))
    };

    const firstOutIdx = cutRule === 'soft' ? (lockedAboveCount + totalInBubbleBracket) : cutSize;
    const firstOutPlayer = sorted[firstOutIdx] || null;
    let firstOut = null;
    if (firstOutPlayer) {
        const foPts = firstOutPlayer.livePoints ?? firstOutPlayer.match_points ?? 0;
        const foOmwp = Number(((firstOutPlayer.opponent_match_win_percentage || 0) * 100).toFixed(2));
        firstOut = {
            rank: firstOutIdx + 1,
            id: firstOutPlayer.player?.id || firstOutPlayer.id,
            name: formatStandingsPlayerName(firstOutPlayer),
            points: foPts,
            omwp: foOmwp,
            gwp: Number(((firstOutPlayer.game_win_percentage || 0) * 100).toFixed(2)),
            ogwp: Number(((firstOutPlayer.opponent_game_win_percentage || 0) * 100).toFixed(2)),
            samePointsAsBubble: foPts === bubblePts,
            omwpGap: Number((gatekeeper.omwp - foOmwp).toFixed(2))
        };
    }

    // Grupowanie w koszyki punktowe
    const bucketMap = new Map();
    sorted.forEach((p, idx) => {
        const pts = p.livePoints ?? p.match_points ?? 0;
        const rank = idx + 1;
        const inCut = cutRule === 'soft' ? (pts >= bubblePts) : (rank <= cutSize);
        const omwp = Number(((p.opponent_match_win_percentage || 0) * 100).toFixed(1));

        if (!bucketMap.has(pts)) {
            bucketMap.set(pts, {
                points: pts,
                total: 0,
                inCutCount: 0,
                minOmwp: omwp,
                maxOmwp: omwp
            });
        }
        const b = bucketMap.get(pts);
        b.total++;
        if (inCut) b.inCutCount++;
        if (omwp < b.minOmwp) b.minOmwp = omwp;
        if (omwp > b.maxOmwp) b.maxOmwp = omwp;
    });

    const brackets = Array.from(bucketMap.values())
        .sort((a, b) => b.points - a.points)
        .map(b => ({
            ...b,
            passRatePct: Math.round((b.inCutCount / Math.max(1, b.total)) * 100),
            status: b.inCutCount === b.total ? 'safe' : (b.inCutCount > 0 ? 'split' : 'out')
        }));

    return {
        cutSize,
        cutRule,
        bubblePts,
        safePts,
        lockedAboveCount,
        totalInBubbleBracket,
        spotsForBubbleBracket,
        missingFromBubbleBracket,
        bubblePassRatePct,
        gatekeeper,
        firstOut,
        brackets
    };
}

function renderCutLineBreakdownPanel(liveStandings, cutSize, cutRule, activeRound, totalRounds, pairingsList = null) {
    const panel = document.getElementById('cutBreakdownPanel');
    const gridEl = document.getElementById('cutBreakdownMetricsGrid');
    const rowEl = document.getElementById('cutBreakdownBracketsRow');
    const subtitleEl = document.getElementById('breakdownSummarySubtitle');
    if (!panel || !gridEl || !rowEl) return;

    const bd = calculateCutLineBreakdown(liveStandings, cutSize, cutRule);
    if (!bd) {
        panel.style.display = 'none';
        gridEl.innerHTML = '';
        rowEl.innerHTML = '';
        if (subtitleEl) subtitleEl.innerHTML = '';
        const hintHostEmpty = document.getElementById('softEucPlayHint');
        if (hintHostEmpty) {
            hintHostEmpty.style.display = 'none';
            hintHostEmpty.innerHTML = '';
        }
        syncFrontSoftEucHost();
        renderPrizeGoalsPanel();
        return;
    }

    panel.style.display = 'block';
    setElText('breakdownCutSizeLabel', cutSize);

    if (subtitleEl) {
        if (cutRule === 'soft') {
            subtitleEl.innerHTML = `Miękki cut: wszyscy z <strong>≥ ${bd.bubblePts} pkt</strong> dostają soft-slot (obecnie ${bd.lockedAboveCount + bd.totalInBubbleBracket} os.). Hard TB i tak tnie nagrody rzeczowe.`;
        } else if (bd.missingFromBubbleBracket > 0) {
            subtitleEl.innerHTML = `W koszyku <strong>${bd.bubblePts} pkt</strong> o ostatnie <strong>${bd.spotsForBubbleBracket}</strong> miejsc walczy <strong>${bd.totalInBubbleBracket}</strong> graczy (odpada ${bd.missingFromBubbleBracket} na tiebreakerach OMW%)`;
        } else {
            subtitleEl.innerHTML = `Wszyscy gracze z dorobkiem <strong>>= ${bd.bubblePts} pkt</strong> mieszczą się obecnie w Top ${cutSize}`;
        }
    }

    const firstOutHtml = bd.firstOut
        ? `
            <div class="metric-val" style="color: #e74c3c; font-size: 14px;">#${bd.firstOut.rank} ${escapeHtml(bd.firstOut.name)}</div>
            <div class="metric-sub">${bd.firstOut.points} pkt | OMW: <strong>${bd.firstOut.omwp.toFixed(2)}%</strong> ${bd.firstOut.samePointsAsBubble ? `<span style="color:#f39c12;">(-${bd.firstOut.omwpGap.toFixed(2)}% do Cutu)</span>` : ''}</div>
        `
        : `<div class="metric-val" style="color: #888;">Brak graczy poza Cut</div><div class="metric-sub">-</div>`;

    const pairings = pairingsList != null
        ? pairingsList
        : ((cachedPairings && cachedPairings.length)
            ? cachedPairings
            : getActivePairingsList(latestData || {}));
    // Soft EUC panel always models Continentals soft Top32 on MAIN1, even if Can I Tie goal is hard T8/T16.
    const softEucMode = shouldShowSoftEucPanel();
    const softEucCut = softEucMode ? SOFT_EUC_CONTINENTALS_CUT : cutSize;
    const wantSoftInflation = softEucMode || cutRule === 'soft';
    const inflation = wantSoftInflation
        ? calculateSoftCutIdInflation(liveStandings, pairings, softEucCut, { activeRound, totalRounds })
        : null;
    const inflationHtml = wantSoftInflation
        ? formatSoftCutIdInflationHtml(inflation, { alwaysShow: softEucMode })
        : '';

    const hintHost = document.getElementById('softEucPlayHint');
    if (hintHost) {
        // Hidden duplicate source — visible copy lives in #frontSoftEucHost for MAIN1 declutter.
        // syncFrontSoftEucHost may un-hide this when the front host is missing (e.g. old /tests).
        hintHost.style.display = 'none';
        hintHost.setAttribute('hidden', '');
        hintHost.innerHTML = (softEucMode || cutRule === 'soft') ? inflationHtml : '';
    }
    syncFrontSoftEucHost();
    renderPrizeGoalsPanel();

    // Keep panel title aligned with soft-EUC mental model when soft cut is on.
    const titlePrefixEl = document.getElementById('cutBreakdownTitlePrefix');
    if (titlePrefixEl) {
        titlePrefixEl.textContent = cutRule === 'soft'
            ? 'Soft EUC — minimalny soft cut + ile musi grać + kreska (Top '
            : 'Analiza Kreski i Koszyków Punktowych (Top ';
    }

    gridEl.innerHTML = `
        <div class="cut-metric-card">
            <div class="metric-label">🟢 Czysty Awans (Bez OMW%)</div>
            <div class="metric-val" style="color: #2ecc71;">>= ${bd.safePts} pkt (${bd.lockedAboveCount} os.)</div>
            <div class="metric-sub">100% graczy powyżej ${bd.bubblePts} pkt jest w Top ${cutSize}</div>
        </div>
        <div class="cut-metric-card">
            <div class="metric-label">🟡 Koszyk na Kresce (${bd.bubblePts} pkt)</div>
            <div class="metric-val" style="color: #f1c40f;">Wchodzi ${bd.spotsForBubbleBracket} z ${bd.totalInBubbleBracket} (${bd.bubblePassRatePct}%)</div>
            <div class="metric-sub">${bd.missingFromBubbleBracket > 0 ? `Odpada ${bd.missingFromBubbleBracket} graczy z ${bd.bubblePts} pkt przez OMW%` : `Cały koszyk ${bd.bubblePts} pkt wchodzi do Cutu`}</div>
        </div>
        <div class="cut-metric-card clickable-row" onclick="selectPlayerForTie('${escapeJsAttr(bd.gatekeeper.id)}')" title="Kliknij, aby zbadać ostatniego wchodzącego gracza">
            <div class="metric-label">🔒 Ostatni w Cut (#${bd.gatekeeper.rank} Gatekeeper)</div>
            <div class="metric-val" style="color: #3498db; font-size: 14px;">#${bd.gatekeeper.rank} ${escapeHtml(bd.gatekeeper.name)}</div>
            <div class="metric-sub">${bd.gatekeeper.points} pkt | Wymagane OMW: <strong>${bd.gatekeeper.omwp.toFixed(2)}%</strong> (GW: ${bd.gatekeeper.gwp.toFixed(1)}%)</div>
        </div>
        <div class="cut-metric-card ${bd.firstOut ? 'clickable-row' : ''}" ${bd.firstOut ? `onclick="selectPlayerForTie('${escapeJsAttr(bd.firstOut.id)}')"` : ''} title="Pierwszy gracz pod kreską">
            <div class="metric-label">🎯 Pierwszy Poza Cut (Sniper)</div>
            ${firstOutHtml}
        </div>
    `;

    const visibleBrackets = bd.brackets.filter(b => b.points >= Math.max(0, bd.bubblePts - 6));
    rowEl.innerHTML = visibleBrackets.map(b => {
        const pillClass = b.status === 'safe' ? 'pill-safe' : (b.status === 'split' ? 'pill-split' : 'pill-out');
        const statusIcon = b.status === 'safe' ? '🟢' : (b.status === 'split' ? '🟡' : '🔴');
        return `
            <div class="bracket-pill ${pillClass}">
                <div><strong>${statusIcon} ${b.points} pkt:</strong> ${b.inCutCount}/${b.total} w Cut (${b.passRatePct}%)</div>
                <div style="font-size: 10px; color: #94a3b8;">OMW%: ${b.minOmwp}% – ${b.maxOmwp}%</div>
            </div>
        `;
    }).join('');
}

// -------------------------------------------------------------
// SYMULATOR DRABINKI TOP CUT (BRACKET TREE & PLAY/DRAW PREDICTOR)
// -------------------------------------------------------------

let bracketDisplayMode = 'projected'; // 'projected' | 'strict'
let playerPathScenarioMode = 'CURRENT'; // 'CURRENT' | 'WIN' | 'TIE'

function setBracketDisplayMode(mode) {
    bracketDisplayMode = mode === 'strict' ? 'strict' : 'projected';
    const projBtn = document.getElementById('bracketModeProjectedBtn');
    const strictBtn = document.getElementById('bracketModeStrictBtn');
    if (projBtn) projBtn.classList.toggle('active', bracketDisplayMode === 'projected');
    if (strictBtn) strictBtn.classList.toggle('active', bracketDisplayMode === 'strict');
    if (!bracketDrawnOnDemand) return;
    const size = getSelectedBracketDrawSize();
    renderTopCutBracketPanel(cachedLiveStandings, size, { onDemand: true, requestedSize: size });
}

function setPlayerPathScenarioMode(mode) {
    playerPathScenarioMode = mode || 'CURRENT';
    if (currentSelectedPlayerId) {
        recalculateTieForSelectedPlayer();
    }
}

function getBracketSeedOrder(cutSize = 8) {
    let n = 2;
    while (n < Math.max(2, cutSize) && n < 128) {
        n *= 2;
    }
    let seeds = [1];
    while (seeds.length < n) {
        const next = [];
        const sum = seeds.length * 2 + 1;
        for (const s of seeds) {
            next.push(s, sum - s);
        }
        seeds = next;
    }
    return seeds;
}

function getBracketStageLabel(stageSize) {
    if (stageSize >= 64) return '1/32 Finału (Top 64)';
    if (stageSize === 32) return '1/16 Finału (Top 32)';
    if (stageSize === 16) return '1/8 Finału (Top 16)';
    if (stageSize === 8) return 'Ćwierćfinał (Top 8)';
    if (stageSize === 4) return 'Półfinał (Top 4)';
    if (stageSize === 2) return '🏆 Wielki Finał';
    return `Top ${stageSize}`;
}

function generateTopCutBracket(liveStandings, cutSize = 8) {
    if (!liveStandings || liveStandings.length === 0) return { bracketSize: 0, pairings: [] };

    const seedsOrder = getBracketSeedOrder(cutSize);
    const bracketSize = seedsOrder.length;
    const pairings = [];

    for (let i = 0; i < bracketSize; i += 2) {
        const s1 = seedsOrder[i];
        const s2 = seedsOrder[i + 1];
        const highSeed = Math.min(s1, s2);
        const lowSeed = Math.max(s1, s2);

        const pHigh = liveStandings[highSeed - 1] || null;
        const pLow = liveStandings[lowSeed - 1] || null;

        pairings.push({
            matchNumber: (i / 2) + 1,
            bracketHalf: i < bracketSize / 2 ? 'Górna połowa drabinki' : 'Dolna połowa drabinki',
            highSeed,
            lowSeed,
            highSeedPlayer: pHigh ? {
                id: pHigh.player?.id || pHigh.id,
                name: formatStandingsPlayerName(pHigh),
                points: pHigh.livePoints ?? pHigh.match_points ?? 0,
                omwp: Number(((pHigh.opponent_match_win_percentage || 0) * 100).toFixed(1)),
                hasPlayDraw: true,
                raw: pHigh
            } : null,
            lowSeedPlayer: pLow ? {
                id: pLow.player?.id || pLow.id,
                name: formatStandingsPlayerName(pLow),
                points: pLow.livePoints ?? pLow.match_points ?? 0,
                omwp: Number(((pLow.opponent_match_win_percentage || 0) * 100).toFixed(1)),
                hasPlayDraw: false,
                raw: pLow
            } : null
        });
    }

    return { bracketSize, pairings };
}

const pointsFromHistory = (h) => h.rounds.reduce((acc, r) => acc + ({ WIN: 3, BYE: 3, TIE: 1 }[r.outcome] || 0), 0);

/** Dokładna kolejność po Swissie policzona z samych wyników; null bez pełnej historii. GW% nie znamy, remis OMW% jest praktycznie niemożliwy. */
function getSwissOrderFromHistory(data, swissRounds) {
    const hist = buildOpponentHistory(data, swissRounds);
    if (!hist) return null;
    const core = getTieSimCore();
    const pts = new Map();
    hist.forEach((h, id) => pts.set(id, pointsFromHistory(h)));
    const omw = new Map();
    hist.forEach((h, id) => omw.set(id, h.opponents.length
        ? h.opponents.reduce((acc, o) => acc + core.matchWinPct(pts.get(o), hist.get(o).played), 0) / h.opponents.length
        : 0));
    return [...hist.keys()].sort((a, b) => pts.get(b) - pts.get(a) || omw.get(b) - omw.get(a));
}

/** Mecze rund Top Cutu: pełne z serwera albo odtworzone ze skrótu historii. */
function getTopCutRounds(data, swissRounds) {
    const out = {};
    for (let r = swissRounds + 1; r <= resolveActiveRound(data); r++) {
        let list = matchOfRound(data, r);
        if (!list.length && r === resolveActiveRound(data)) list = getActivePairingsList(data);
        const packed = data?.opponentHistory?.rounds?.[r];
        if (!list.length && Array.isArray(packed)) {
            // Serwer zapisuje pary po numerze stołu.
            for (let i = 0; i + 2 < packed.length; i += 3) {
                const [a, b, code] = packed.slice(i, i + 3);
                if (!b) continue;
                list.push({
                    table_number: i / 3 + 1,
                    status: 'COMPLETE',
                    players: [a, b],
                    winning_player: code === 1 ? a : (code === 2 ? b : null)
                });
            }
        }
        if (list.length) out[r] = list;
    }
    return out;
}

/**
 * Top Cut znany z numeru rundy (> Swiss). Seedy pochodzą z par pierwszej rundy pucharowej albo z tabeli
 * po odjęciu punktów za wygrane w pucharze, bo Play Hub dolicza je do tabeli.
 */
function detectTopCutFromRounds(data, standingsMap) {
    const api = getTopCutPredictApi();
    if (!api || !data || data.dataSource === 'melee') return null;
    const swissRounds = getSwissRoundsForTopCut(data);
    const activeRound = resolveActiveRound(data);
    if (!swissRounds || activeRound <= swissRounds) return null;
    const rounds = getTopCutRounds(data, swissRounds);
    const standings = data.standings?.standings || [];
    const found = api.resolveCutSeeds({
        standings, rounds, swissRounds, activeRound, standingsRound: data.standingsRound,
        swissOrder: getSwissOrderFromHistory(data, swissRounds)
    });
    if (!found) return null;

    const swissSeedsByPlayerId = new Map();
    const playersBySwissSeed = new Map();
    found.ids.forEach((id, i) => {
        const row = standings.find((p) => String(p.player?.id ?? p.id) === String(id));
        swissSeedsByPlayerId.set(String(id), i + 1);
        playersBySwissSeed.set(i + 1, {
            id: row?.player?.id ?? id,
            seed: i + 1,
            name: row ? formatStandingsPlayerName(row) : (standingsMap?.get(String(id))?.name || `Gracz #${id}`),
            points: row?.match_points ?? 0,
            omwp: Number(((row?.opponent_match_win_percentage || 0) * 100).toFixed(1)),
            raw: row || null
        });
    });
    return {
        isTopCutActive: true,
        firstElimRoundNum: swissRounds + 1,
        actualBracketSize: found.ids.length,
        approxSeeds: found.approx,
        cutRounds: rounds,
        swissSeedsByPlayerId,
        playersBySwissSeed
    };
}

function detectActualTopCutInfo(roundsMatches, liveStandings = [], standingsMap = null, data = null) {
    if (!roundsMatches || typeof roundsMatches !== 'object') {
        return { isTopCutActive: false };
    }
    const source = data || (latestData?.roundsMatches === roundsMatches ? latestData : null);
    if (source && source.dataSource !== 'melee') {
        const known = detectTopCutFromRounds(source, standingsMap);
        if (known) return known;
        // Runda Swiss: kilka stołów w małym turnieju to jeszcze nie puchar.
        if (Number(source.totalRounds) > 0 && resolveActiveRound(source) <= getSwissRoundsForTopCut(source)) {
            return { isTopCutActive: false };
        }
    }
    const rNums = Object.keys(roundsMatches)
        .map(Number)
        .filter(n => !Number.isNaN(n) && n > 0)
        .sort((a, b) => a - b);

    if (rNums.length < 4) return { isTopCutActive: false };

    const mapToUse = standingsMap || buildStandingsMap(liveStandings || []);
    let firstElimRoundNum = null;
    let actualBracketSize = 0;

    for (let i = 1; i < rNums.length; i++) {
        const rNum = rNums[i];
        if (rNum < 4) continue;
        const curMatches = extractPairingsList(roundsMatches[rNum]?.matches || roundsMatches[rNum]);
        const prevMatches = extractPairingsList(roundsMatches[rNums[i - 1]]?.matches || roundsMatches[rNums[i - 1]]);
        const curCount = curMatches.length;
        const prevCount = prevMatches.length;

        const isPowerOfTwoTables = [1, 2, 4, 8, 16, 32].includes(curCount);
        if (isPowerOfTwoTables && curCount >= 2 && prevCount > curCount * 1.4) {
            firstElimRoundNum = rNum;
            actualBracketSize = curCount * 2;
            break;
        }
    }

    if (!firstElimRoundNum || !actualBracketSize) {
        return { isTopCutActive: false };
    }

    const swissSeedsByPlayerId = new Map();
    const playersBySwissSeed = new Map();
    const firstRoundMatches = extractPairingsList(roundsMatches[firstElimRoundNum]?.matches || roundsMatches[firstElimRoundNum]);

    firstRoundMatches.forEach((m, idx) => {
        const tbl = Number(m.table_number || m.tableNumber || (idx + 1));
        if (tbl < 1 || tbl > actualBracketSize / 2) return;
        const highSeed = tbl;
        const lowSeed = actualBracketSize + 1 - tbl;

        const p1Resolved = resolvePlayer(getMatchParticipant(m, 1), mapToUse);
        const p2Resolved = resolvePlayer(getMatchParticipant(m, 2), mapToUse);

        const buildSeedNode = (resolved, seedNum) => {
            if (!resolved) return null;
            const stObj = resolved.raw || (liveStandings || []).find(s => String(s.player?.id || s.id) === String(resolved.id));
            return {
                id: resolved.id,
                seed: seedNum,
                name: stObj ? formatStandingsPlayerName(stObj) : resolved.name,
                points: stObj ? (stObj.livePoints ?? stObj.match_points ?? 0) : 0,
                omwp: stObj ? Number(((stObj.opponent_match_win_percentage || 0) * 100).toFixed(1)) : 0,
                raw: stObj || resolved
            };
        };

        const nodeHigh = buildSeedNode(p1Resolved, highSeed);
        const nodeLow = buildSeedNode(p2Resolved, lowSeed);

        if (nodeHigh && nodeHigh.id != null) {
            swissSeedsByPlayerId.set(String(nodeHigh.id), highSeed);
            playersBySwissSeed.set(highSeed, nodeHigh);
        }
        if (nodeLow && nodeLow.id != null) {
            swissSeedsByPlayerId.set(String(nodeLow.id), lowSeed);
            playersBySwissSeed.set(lowSeed, nodeLow);
        }
    });

    return {
        isTopCutActive: true,
        firstElimRoundNum,
        actualBracketSize,
        swissSeedsByPlayerId,
        playersBySwissSeed
    };
}

function buildFullTopCutBracketTree(liveStandings, cutSize = 8, roundsMatches = null, standingsMap = null) {
    if (!liveStandings || liveStandings.length === 0) {
        return { bracketSize: 0, isTopCutActive: false, rounds: [], champion: null, projectedChampion: null };
    }

    const mapToUse = standingsMap || buildStandingsMap(liveStandings);
    const topCutInfo = detectActualTopCutInfo(roundsMatches, liveStandings, mapToUse);
    if (topCutInfo.cutRounds) roundsMatches = topCutInfo.cutRounds;

    const seedsOrder = getBracketSeedOrder(cutSize);
    const bracketSize = seedsOrder.length;
    const numRounds = Math.round(Math.log2(bracketSize));

    // Czy rzeczywiste rundy Top Cut w roundsMatches pasują do wybranego rozmiaru drabinki (lub stanowią jej późniejszy etap)?
    let stageZeroRoundNum = null;
    if (topCutInfo.isTopCutActive) {
        if (topCutInfo.actualBracketSize === bracketSize) {
            stageZeroRoundNum = topCutInfo.firstElimRoundNum;
        } else if (topCutInfo.actualBracketSize > bracketSize) {
            const offset = Math.round(Math.log2(topCutInfo.actualBracketSize / bracketSize));
            const candidateRound = topCutInfo.firstElimRoundNum + offset;
            const candMatches = extractPairingsList(roundsMatches?.[candidateRound]?.matches || roundsMatches?.[candidateRound]);
            if (candMatches.length === bracketSize / 2) {
                stageZeroRoundNum = candidateRound;
            }
        }
    }

    const getSeedPlayerFromStandings = (seedNum) => {
        if (topCutInfo.isTopCutActive && topCutInfo.actualBracketSize === bracketSize && topCutInfo.playersBySwissSeed.has(seedNum)) {
            return { ...topCutInfo.playersBySwissSeed.get(seedNum), isConfirmed: true };
        }
        const stObj = liveStandings[seedNum - 1];
        if (!stObj) return null;
        return {
            id: stObj.player?.id || stObj.id,
            seed: seedNum,
            name: formatStandingsPlayerName(stObj),
            points: stObj.livePoints ?? stObj.match_points ?? 0,
            omwp: Number(((stObj.opponent_match_win_percentage || 0) * 100).toFixed(1)),
            isConfirmed: true,
            raw: stObj
        };
    };

    // Nie mamy wyników tej rundy, ale jeden z graczy gra w późniejszej: to on wygrał.
    const laterPlayers = Object.keys(topCutInfo.cutRounds || {}).map((r) => ({
        round: Number(r),
        ids: new Set(topCutInfo.cutRounds[r].flatMap((m) => [0, 1].map((i) => String(matchSlotPlayerId(m, i)))))
    }));
    const evaluateRealMatch = (realMatch, playerA, playerB, roundNum = null) => {
        if (!realMatch && roundNum && playerA && playerB) {
            const later = laterPlayers.filter((x) => x.round > roundNum);
            const inA = later.some((x) => x.ids.has(String(playerA.id)));
            const inB = later.some((x) => x.ids.has(String(playerB.id)));
            if (inA !== inB) {
                return { isCompleted: true, isInProgress: false, scoreA: null, scoreB: null, winnerSlot: inA ? 'A' : 'B', winnerPlayer: inA ? playerA : playerB };
            }
        }
        if (!realMatch) return { isCompleted: false, isInProgress: false, scoreA: null, scoreB: null, winnerSlot: null, winnerPlayer: null };
        const p1 = resolvePlayer(getMatchParticipant(realMatch, 1), mapToUse);
        const p2 = resolvePlayer(getMatchParticipant(realMatch, 2), mapToUse);
        const { score1, score2, hasScore, winnerId } = getMatchScores(realMatch);
        const statusRaw = (realMatch.status || realMatch.state || '').toUpperCase();
        const isCompleted = isMatchComplete(realMatch);
        const isInProgress = !isCompleted && (statusRaw === 'IN_PROGRESS' || statusRaw === 'STARTED' || Boolean(p1 && p2));

        const p1MatchesA = playerA && p1 && String(p1.id) === String(playerA.id);
        const scoreA = hasScore ? (p1MatchesA ? score1 : score2) : null;
        const scoreB = hasScore ? (p1MatchesA ? score2 : score1) : null;

        let winnerSlot = null;
        if (isCompleted) {
            if (winnerId != null) {
                if (playerA && String(winnerId) === String(playerA.id)) winnerSlot = 'A';
                else if (playerB && String(winnerId) === String(playerB.id)) winnerSlot = 'B';
            }
            if (!winnerSlot && scoreA !== null && scoreB !== null && scoreA !== scoreB) {
                winnerSlot = scoreA > scoreB ? 'A' : 'B';
            }
        }
        const winnerPlayer = winnerSlot === 'A' ? playerA : (winnerSlot === 'B' ? playerB : null);
        return { isCompleted, isInProgress, scoreA, scoreB, winnerSlot, winnerPlayer };
    };

    const rounds = [];

    for (let stageIdx = 0; stageIdx < numRounds; stageIdx++) {
        const stageSize = bracketSize / Math.pow(2, stageIdx);
        const stageLabel = getBracketStageLabel(stageSize);
        const realRoundNum = stageZeroRoundNum !== null ? (stageZeroRoundNum + stageIdx) : null;
        const realRoundMatches = realRoundNum ? extractPairingsList(roundsMatches?.[realRoundNum]?.matches || roundsMatches?.[realRoundNum]) : [];
        const stageMatches = [];

        if (stageIdx === 0) {
            const matchCount = bracketSize / 2;
            for (let mIdx = 0; mIdx < matchCount; mIdx++) {
                const s1 = seedsOrder[mIdx * 2];
                const s2 = seedsOrder[mIdx * 2 + 1];
                const highSeed = Math.min(s1, s2);
                const lowSeed = Math.max(s1, s2);

                let slotA = getSeedPlayerFromStandings(highSeed);
                let slotB = getSeedPlayerFromStandings(lowSeed);

                // Szukamy rzeczywistego meczu w 1. rundzie Top Cut
                let realMatch = null;
                if (realRoundMatches.length > 0) {
                    realMatch = realRoundMatches.find(rm => {
                        const rp1 = resolvePlayer(getMatchParticipant(rm, 1), mapToUse);
                        const rp2 = resolvePlayer(getMatchParticipant(rm, 2), mapToUse);
                        if (slotA && slotB && rp1 && rp2) {
                            const ids = [String(rp1.id), String(rp2.id)];
                            return ids.includes(String(slotA.id)) && ids.includes(String(slotB.id));
                        }
                        return Number(rm.table_number || rm.tableNumber) === highSeed;
                    }) || null;
                }

                const outcome = evaluateRealMatch(realMatch, slotA, slotB, realRoundNum);
                const playDrawSlot = (!slotA || !slotB) ? 'A' : (slotA.seed <= slotB.seed ? 'A' : 'B');
                const projectedWinnerSlot = outcome.winnerSlot || playDrawSlot;
                const projectedWinnerPlayer = projectedWinnerSlot === 'A' ? slotA : slotB;
                const contenders = outcome.isCompleted && outcome.winnerPlayer
                    ? [outcome.winnerPlayer]
                    : [slotA, slotB].filter(Boolean).sort((a, b) => a.seed - b.seed);

                const quadrantSize = Math.max(1, matchCount / 4);
                const quadrantNum = Math.min(4, Math.floor(mIdx / quadrantSize) + 1);

                stageMatches.push({
                    stageIndex: stageIdx,
                    stageSize,
                    stageLabel,
                    realRoundNum,
                    matchIndex: mIdx,
                    matchNumber: mIdx + 1,
                    tableNumber: realMatch?.table_number || realMatch?.tableNumber || highSeed,
                    quadrantNum,
                    bracketHalf: mIdx < matchCount / 2 ? 'Górna połowa drabinki' : 'Dolna połowa drabinki',
                    highSeed,
                    lowSeed,
                    slotA,
                    slotB,
                    playDrawSlot,
                    ...outcome,
                    projectedWinnerSlot,
                    projectedWinnerPlayer,
                    contenders,
                    feederA: null,
                    feederB: null
                });
            }
        } else {
            const prevMatches = rounds[stageIdx - 1].matches;
            const matchCount = prevMatches.length / 2;

            for (let mIdx = 0; mIdx < matchCount; mIdx++) {
                const feederA = prevMatches[mIdx * 2];
                const feederB = prevMatches[mIdx * 2 + 1];

                let slotA = feederA.winnerPlayer
                    ? { ...feederA.winnerPlayer, isConfirmed: true }
                    : (feederA.projectedWinnerPlayer ? { ...feederA.projectedWinnerPlayer, isConfirmed: false } : null);
                let slotB = feederB.winnerPlayer
                    ? { ...feederB.winnerPlayer, isConfirmed: true }
                    : (feederB.projectedWinnerPlayer ? { ...feederB.projectedWinnerPlayer, isConfirmed: false } : null);

                // Jeśli w roundsMatches jest rzeczywisty mecz dla tej gałęzi, używamy faktycznych graczy
                let realMatch = null;
                if (realRoundMatches.length > 0) {
                    const contIdsA = new Set(feederA.contenders.map(c => String(c.id)));
                    const contIdsB = new Set(feederB.contenders.map(c => String(c.id)));

                    realMatch = realRoundMatches.find(rm => {
                        const rp1 = resolvePlayer(getMatchParticipant(rm, 1), mapToUse);
                        const rp2 = resolvePlayer(getMatchParticipant(rm, 2), mapToUse);
                        if (!rp1 || !rp2) return false;
                        const id1 = String(rp1.id);
                        const id2 = String(rp2.id);
                        return (contIdsA.has(id1) && contIdsB.has(id2)) || (contIdsA.has(id2) && contIdsB.has(id1));
                    }) || null;

                    if (realMatch) {
                        const rp1 = resolvePlayer(getMatchParticipant(realMatch, 1), mapToUse);
                        const rp2 = resolvePlayer(getMatchParticipant(realMatch, 2), mapToUse);
                        const fromA = feederA.contenders.find(c => String(c.id) === String(rp1?.id)) ||
                                      feederA.contenders.find(c => String(c.id) === String(rp2?.id));
                        const fromB = feederB.contenders.find(c => String(c.id) === String(rp1?.id)) ||
                                      feederB.contenders.find(c => String(c.id) === String(rp2?.id));
                        if (fromA) slotA = { ...fromA, isConfirmed: true };
                        if (fromB) slotB = { ...fromB, isConfirmed: true };
                    }
                }

                const outcome = evaluateRealMatch(realMatch, slotA, slotB, realRoundNum);
                const playDrawSlot = (!slotA || !slotB) ? 'A' : (slotA.seed <= slotB.seed ? 'A' : 'B');
                const projectedWinnerSlot = outcome.winnerSlot || playDrawSlot;
                const projectedWinnerPlayer = projectedWinnerSlot === 'A' ? slotA : slotB;
                const contenders = outcome.isCompleted && outcome.winnerPlayer
                    ? [outcome.winnerPlayer]
                    : [...feederA.contenders, ...feederB.contenders].sort((a, b) => a.seed - b.seed);

                stageMatches.push({
                    stageIndex: stageIdx,
                    stageSize,
                    stageLabel,
                    realRoundNum,
                    matchIndex: mIdx,
                    matchNumber: mIdx + 1,
                    tableNumber: realMatch?.table_number || realMatch?.tableNumber || (mIdx + 1),
                    quadrantNum: feederA.quadrantNum,
                    bracketHalf: mIdx < Math.max(1, matchCount / 2) ? 'Górna połowa drabinki' : 'Dolna połowa drabinki',
                    highSeed: slotA?.seed || null,
                    lowSeed: slotB?.seed || null,
                    slotA,
                    slotB,
                    playDrawSlot,
                    ...outcome,
                    projectedWinnerSlot,
                    projectedWinnerPlayer,
                    contenders,
                    feederA,
                    feederB
                });
            }
        }

        rounds.push({
            stageIndex: stageIdx,
            stageSize,
            stageLabel,
            realRoundNum,
            matches: stageMatches
        });
    }

    const finalMatch = rounds[rounds.length - 1]?.matches?.[0] || null;
    const champion = finalMatch?.isCompleted ? finalMatch.winnerPlayer : null;
    const projectedChampion = finalMatch?.projectedWinnerPlayer || null;

    return {
        bracketSize,
        isTopCutActive: Boolean(stageZeroRoundNum !== null),
        firstElimRoundNum: stageZeroRoundNum,
        actualTournamentCutSize: topCutInfo.actualBracketSize || null,
        rounds,
        champion,
        projectedChampion
    };
}

function getPlayerBracketPath(playerId, bracketTree) {
    if (!playerId || !bracketTree || !bracketTree.rounds || bracketTree.rounds.length === 0) {
        return null;
    }

    const targetIdStr = String(playerId);
    const round0 = bracketTree.rounds[0];
    let matchIdx = -1;
    let myPlayer = null;

    for (let i = 0; i < round0.matches.length; i++) {
        const m = round0.matches[i];
        if (m.slotA && String(m.slotA.id) === targetIdStr) {
            matchIdx = i;
            myPlayer = m.slotA;
            break;
        }
        if (m.slotB && String(m.slotB.id) === targetIdStr) {
            matchIdx = i;
            myPlayer = m.slotB;
            break;
        }
    }

    if (matchIdx === -1 || !myPlayer) return null;

    const stages = [];
    let eliminatedInStage = null;
    let curMatchIdx = matchIdx;

    for (let stageIdx = 0; stageIdx < bracketTree.rounds.length; stageIdx++) {
        const rObj = bracketTree.rounds[stageIdx];
        const match = rObj.matches[curMatchIdx];
        if (!match) break;

        let mySide = 'A';
        if (stageIdx === 0) {
            mySide = (match.slotA && String(match.slotA.id) === targetIdStr) ? 'A' : 'B';
        } else {
            const prevMatchIdx = stages[stageIdx - 1].matchIndex;
            mySide = (prevMatchIdx % 2 === 0) ? 'A' : 'B';
        }

        const oppSlot = mySide === 'A' ? match.slotB : match.slotA;
        const oppFeeder = mySide === 'A' ? match.feederB : match.feederA;

        const decorateOpponent = (opp) => {
            if (!opp) return null;
            const myRole = myPlayer.seed < opp.seed ? 'PLAY' : 'DRAW';
            return {
                id: opp.id,
                seed: opp.seed,
                name: opp.name,
                points: opp.points,
                omwp: opp.omwp,
                myRole
            };
        };

        let confirmedOpponent = null;
        let potentialOpponents = [];

        if (stageIdx === 0) {
            confirmedOpponent = decorateOpponent(oppSlot);
            potentialOpponents = confirmedOpponent ? [confirmedOpponent] : [];
        } else {
            if (oppSlot && oppSlot.isConfirmed) {
                confirmedOpponent = decorateOpponent(oppSlot);
            }
            const rawContenders = oppFeeder?.contenders || (oppSlot ? [oppSlot] : []);
            potentialOpponents = rawContenders.map(decorateOpponent).filter(Boolean);
        }

        const projectedOpponent = confirmedOpponent || potentialOpponents[0] || decorateOpponent(oppSlot);

        let stageStatus = 'PROJECTED_UPCOMING';
        let myScore = null;
        let oppScore = null;

        if (eliminatedInStage !== null) {
            stageStatus = 'ELIMINATED_EARLIER';
        } else {
            const playerReachedThisMatch = stageIdx === 0 || stages[stageIdx - 1]?.stageStatus === 'WON';
            if (playerReachedThisMatch && match.isCompleted) {
                myScore = mySide === 'A' ? match.scoreA : match.scoreB;
                oppScore = mySide === 'A' ? match.scoreB : match.scoreA;
                if (match.winnerPlayer && String(match.winnerPlayer.id) === targetIdStr) {
                    stageStatus = 'WON';
                } else {
                    stageStatus = 'LOST';
                    eliminatedInStage = stageIdx;
                }
            } else if (playerReachedThisMatch && match.isInProgress) {
                stageStatus = 'IN_PROGRESS';
            } else if (confirmedOpponent) {
                stageStatus = 'CONFIRMED_UPCOMING';
            }
        }

        stages.push({
            stageIndex: stageIdx,
            stageSize: rObj.stageSize,
            stageLabel: rObj.stageLabel,
            realRoundNum: rObj.realRoundNum,
            matchIndex: curMatchIdx,
            matchNumber: match.matchNumber,
            tableNumber: match.tableNumber,
            stageStatus,
            myScore,
            oppScore,
            confirmedOpponent,
            projectedOpponent,
            potentialOpponents
        });

        curMatchIdx = Math.floor(curMatchIdx / 2);
    }

    return {
        player: myPlayer,
        bracketSize: bracketTree.bracketSize,
        isTopCutActive: bracketTree.isTopCutActive,
        eliminatedInStage,
        stages
    };
}

function analyzePlayerTopCutSeeding(targetPlayer, myOpponent, isCurrentMatchFinished, liveStandings, cutSize = 8) {
    if (!targetPlayer || !liveStandings || liveStandings.length === 0) return null;

    const seedsOrder = getBracketSeedOrder(cutSize);
    const bracketSize = seedsOrder.length;
    const topHalfCutoff = bracketSize / 2;
    const topQuarterCutoff = Math.max(1, bracketSize / 4);

    const targetId = String(targetPlayer.player?.id || targetPlayer.id);
    const oppId = myOpponent?.id ? String(myOpponent.id) : null;

    const sortBoard = (board) => {
        board.sort((a, b) => {
            if (b.simPts !== a.simPts) return b.simPts - a.simPts;
            if ((b.opponent_match_win_percentage || 0) !== (a.opponent_match_win_percentage || 0)) {
                return (b.opponent_match_win_percentage || 0) - (a.opponent_match_win_percentage || 0);
            }
            if ((b.game_win_percentage || 0) !== (a.game_win_percentage || 0)) {
                return (b.game_win_percentage || 0) - (a.game_win_percentage || 0);
            }
            return (b.opponent_game_win_percentage || 0) - (a.opponent_game_win_percentage || 0);
        });
    };

    const evalScenario = (targetDelta, oppDelta) => {
        const board = liveStandings.map(p => {
            const pid = String(p.player?.id || p.id);
            const currentPts = p.livePoints ?? p.match_points ?? 0;
            const baseUnfinishedPts = isCurrentMatchFinished ? currentPts : (p.match_points ?? currentPts);
            let simPts = currentPts;
            if (!isCurrentMatchFinished) {
                if (pid === targetId) simPts = baseUnfinishedPts + targetDelta;
                else if (oppId && pid === oppId) simPts = baseUnfinishedPts + oppDelta;
            }
            return { ...p, simPts, livePoints: simPts };
        });

        sortBoard(board);
        const idx = board.findIndex(p => String(p.player?.id || p.id) === targetId);
        const seed = idx !== -1 ? idx + 1 : 999;
        const inCut = seed <= bracketSize;
        const hasPlayDrawR1 = inCut && seed <= topHalfCutoff;
        const hasPlayDrawR2 = inCut && seed <= topQuarterCutoff;

        let r1OpponentSeed = null;
        let r1OpponentName = null;
        if (inCut) {
            r1OpponentSeed = bracketSize + 1 - seed;
            const oppObj = board[r1OpponentSeed - 1];
            if (oppObj) {
                r1OpponentName = formatStandingsPlayerName(oppObj);
            }
        }

        return {
            seed,
            points: board[idx]?.simPts ?? 0,
            inCut,
            hasPlayDrawR1,
            hasPlayDrawR2,
            roleR1: !inCut ? 'OUT' : (hasPlayDrawR1 ? 'PLAY' : 'DRAW'),
            r1OpponentSeed,
            r1OpponentName,
            simulatedBoard: board
        };
    };

    const current = evalScenario(0, 0);
    const scenarios = {
        WIN: isCurrentMatchFinished ? current : evalScenario(3, 0),
        TIE: isCurrentMatchFinished ? current : evalScenario(1, 1),
        LOSS: isCurrentMatchFinished ? current : evalScenario(0, 3)
    };

    return {
        bracketSize,
        topHalfCutoff,
        current,
        scenarios
    };
}

function renderPlayerBracketPathHtml(pathData, scenarioTitle = '') {
    if (!pathData || !pathData.stages || pathData.stages.length === 0) return '';

    const stagesHtml = pathData.stages.map((st, idx) => {
        const isFinal = st.stageSize === 2;
        let cardClass = 'path-stage-card';
        if (st.stageStatus === 'WON') cardClass += ' stage-won';
        else if (st.stageStatus === 'LOST' || st.stageStatus === 'ELIMINATED_EARLIER') cardClass += ' stage-lost';
        else if (isFinal) cardClass += ' stage-final';

        let statusBadge = '';
        if (st.stageStatus === 'WON') {
            const scoreTxt = (st.myScore !== null && st.oppScore !== null) ? ` (${st.myScore}:${st.oppScore})` : '';
            statusBadge = `<span style="color:#2ecc71; font-weight:800;">✅ WYGRANA${scoreTxt}</span>`;
        } else if (st.stageStatus === 'LOST') {
            const scoreTxt = (st.myScore !== null && st.oppScore !== null) ? ` (${st.myScore}:${st.oppScore})` : '';
            statusBadge = `<span style="color:#e74c3c; font-weight:800;">❌ PORAŻKA${scoreTxt}</span>`;
        } else if (st.stageStatus === 'ELIMINATED_EARLIER') {
            statusBadge = `<span style="color:#64748b;">Poza grą</span>`;
        } else if (st.stageStatus === 'IN_PROGRESS') {
            statusBadge = `<span style="color:#f39c12; font-weight:800;">⏳ W GRZE</span>`;
        } else if (st.confirmedOpponent) {
            statusBadge = `<span style="color:#38bdf8;">⚔️ Mecz #${st.matchNumber}</span>`;
        } else {
            statusBadge = `<span style="color:#94a3b8;">🔮 Projekcja</span>`;
        }

        const renderRolePill = (role) => role === 'PLAY'
            ? `<span class="play-draw-pill pill-play" title="Twój seed (#${pathData.player.seed}) jest wyższy od rywala — zaczynasz mecz (PLAY)">🟢 PLAY</span>`
            : `<span class="play-draw-pill pill-draw" title="Rywal ma wyższy seed po Swiss — zaczynasz jako drugi (DRAW)">🟡 DRAW</span>`;

        let oppsContent = '';
        if (st.confirmedOpponent) {
            const op = st.confirmedOpponent;
            oppsContent = `
                <div style="font-size: 11px; color: #94a3b8; margin-bottom: 2px;">Bezpośredni przeciwnik:</div>
                <div class="path-opp-item fav-opp" onclick="selectPlayerForTie('${escapeJsAttr(op.id)}')">
                    <div>
                        <span class="bracket-seed-badge">#${op.seed}</span>
                        <strong style="color:#fff;">${escapeHtml(op.name)}</strong>
                        <div style="font-size: 10.5px; color: #94a3b8; margin-top: 2px;">${op.points} pkt • OMW: ${op.omwp}%</div>
                    </div>
                    ${renderRolePill(op.myRole)}
                </div>
            `;
        } else {
            const topOpps = st.potentialOpponents.slice(0, 4);
            const extraCount = Math.max(0, st.potentialOpponents.length - topOpps.length);
            oppsContent = `
                <div style="font-size: 11px; color: #94a3b8; margin-bottom: 2px;">
                    Potencjalni rywale z sąsiedniej gałęzi (${st.potentialOpponents.length}):
                </div>
                ${topOpps.map((op, opIdx) => `
                    <div class="path-opp-item ${opIdx === 0 ? 'fav-opp' : ''}" onclick="selectPlayerForTie('${escapeJsAttr(op.id)}')">
                        <div style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                            <span class="bracket-seed-badge">#${op.seed}</span>
                            <span style="${opIdx === 0 ? 'font-weight:700; color:#fff;' : 'color:#cbd5e1;'}">${escapeHtml(op.name)}</span>
                            ${opIdx === 0 ? `<span style="font-size:10px; color:#f1c40f; margin-left:3px;" title="Najwyższy seed w przeciwnej gałęzi">★ Faworyt</span>` : ''}
                        </div>
                        ${renderRolePill(op.myRole)}
                    </div>
                `).join('')}
                ${extraCount > 0 ? `<div style="font-size: 10.5px; color: #64748b; text-align: right;">+ ${extraCount} innych niższych seedów (wszystkie 🟢 PLAY lub wg seedu)</div>` : ''}
            `;
        }

        return `
            <div class="${cardClass}">
                <div class="path-stage-header">
                    <span>${idx + 1}. ${escapeHtml(st.stageLabel)}</span>
                    ${statusBadge}
                </div>
                ${oppsContent}
            </div>
        `;
    }).join('');

    return `
        <div class="player-bracket-path-box">
            <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
                <div style="font-size: 13px; font-weight: 800; color: #f8fafc;">
                    🗺️ Ścieżka w Drabince Pucharowej: <span style="color: #f1c40f;">Seed #${pathData.player.seed} ${escapeHtml(pathData.player.name)}</span>
                    ${scenarioTitle ? `<span style="font-size: 11px; color: #38bdf8; margin-left: 6px;">(${escapeHtml(scenarioTitle)})</span>` : ''}
                </div>
                <div style="font-size: 11px; color: #94a3b8;">
                    Kliknij dowolnego rywala, aby przeanalizować jego profil
                </div>
            </div>
            <div class="player-bracket-path-grid">
                ${stagesHtml}
            </div>
        </div>
    `;
}

function renderPlayDrawSeedingPanel(targetPlayer, myOpponent, isCurrentMatchFinished, liveStandings, cutSize) {
    const panel = document.getElementById('playDrawSeedingPanel');
    const badgeEl = document.getElementById('playDrawCurrentBadge');
    const bodyEl = document.getElementById('playDrawSeedingBody');
    if (!panel || !badgeEl || !bodyEl) return;

    // MAIN1: soft Top32 = EUC; seeding / drabinka = hard Top 8.
    cutSize = resolveTopCutBracketSize(cutSize);
    const analysis = analyzePlayerTopCutSeeding(targetPlayer, myOpponent, isCurrentMatchFinished, liveStandings, cutSize);
    if (!analysis) {
        panel.style.display = 'none';
        return;
    }

    panel.style.display = 'block';
    const targetId = String(targetPlayer.player?.id || targetPlayer.id);
    const roundsMatches = latestData?.roundsMatches || null;

    // Sprawdzamy, czy gracz już uczestniczy w rzeczywistej fazie Top Cut
    const realBracketTree = buildFullTopCutBracketTree(liveStandings, cutSize, roundsMatches, cachedStandingsMap);
    const realPlayerPath = getPlayerBracketPath(targetId, realBracketTree);

    const cur = analysis.current;
    const effectiveSeed = realPlayerPath ? realPlayerPath.player.seed : cur.seed;
    const effectiveInCut = Boolean(realPlayerPath || cur.inCut);
    const effectiveHasPlayDrawR1 = effectiveInCut && effectiveSeed <= analysis.topHalfCutoff;

    badgeEl.style.background = '';
    badgeEl.style.color = '';
    badgeEl.style.border = '';

    if (effectiveInCut) {
        if (effectiveHasPlayDrawR1) {
            badgeEl.className = 'play-draw-pill pill-play';
            badgeEl.innerText = `SEED #${effectiveSeed} — PRZYWILEJ PLAY 🟢`;
        } else {
            badgeEl.className = 'play-draw-pill pill-draw';
            badgeEl.innerText = `SEED #${effectiveSeed} — NA DRAW 🟡`;
        }
    } else {
        badgeEl.className = 'play-draw-pill';
        badgeEl.style.background = 'rgba(231, 76, 60, 0.2)';
        badgeEl.style.color = '#e74c3c';
        badgeEl.style.border = '1px solid #e74c3c';
        badgeEl.innerText = `SEED #${cur.seed} (POZA TOP ${analysis.bracketSize})`;
    }

    const formatScen = (label, sc, color) => {
        if (!sc.inCut) {
            return `<div>• <strong>${label} (${sc.points} pkt):</strong> Miejsce <strong>#${sc.seed}</strong> — <span style="color:#e74c3c;">Poza Top ${analysis.bracketSize}</span></div>`;
        }
        const pdBadge = sc.hasPlayDrawR1
            ? `<span style="color:#2ecc71; font-weight:bold;">🟢 ZACZYNASZ (PLAY w R1${sc.hasPlayDrawR2 ? ' i R2' : ''})</span>`
            : `<span style="color:#f1c40f; font-weight:bold;">🟡 DRUGI GRACZ (DRAW w R1)</span>`;
        return `<div>• <strong style="color:${color};">${label} (${sc.points} pkt):</strong> Seed <strong>#${sc.seed}</strong> (${pdBadge}) — mecz w R1 Top Cut vs <strong>#${sc.r1OpponentSeed} ${escapeHtml(sc.r1OpponentName || '')}</strong></div>`;
    };

    let tacticalTip = '';
    const { WIN, TIE } = analysis.scenarios;
    if (!isCurrentMatchFinished && !realBracketTree.isTopCutActive && TIE.inCut && WIN.inCut) {
        if (!TIE.hasPlayDrawR1 && WIN.hasPlayDrawR1) {
            tacticalTip = `<div style="margin-top: 8px; padding: 8px 10px; background: rgba(241, 196, 15, 0.12); border-left: 3px solid #f1c40f; border-radius: 4px; color: #fde68a;">
                💡 <strong>Dylemat Play/Draw (Top Half Seeding):</strong> Remis (ID) daje Ci miejsce w Top Cut (#${TIE.seed}), ale spadniesz do dolnej połowy drabinki (będziesz na <strong>DRAW</strong> w R1!). Wygrana daje Ci <strong>Seed #${WIN.seed}</strong> (Top ${analysis.topHalfCutoff}) i przywilej rozpoczynania gry (<strong>PLAY</strong>)!
            </div>`;
        } else if (TIE.hasPlayDrawR1) {
            tacticalTip = `<div style="margin-top: 8px; padding: 8px 10px; background: rgba(46, 204, 113, 0.12); border-left: 3px solid #2ecc71; border-radius: 4px; color: #bbf7d0;">
                ✅ <strong>Komfortowy ID z Play/Draw:</strong> Nawet po wzięciu remisu (ID) utrzymasz Seed <strong>#${TIE.seed}</strong> w górnej połowie (Top ${analysis.topHalfCutoff}) i zachowasz przywilej <strong>PLAY</strong> w 1. rundzie Top Cutu!
            </div>`;
        }
    }

    // Budujemy pełną ścieżkę matchupów w drabince Top Cut dla wybranego gracza
    let bracketPathSectionHtml = '';
    if (realBracketTree.isTopCutActive && realPlayerPath) {
        bracketPathSectionHtml = renderPlayerBracketPathHtml(realPlayerPath, 'Faza pucharowa Top Cut');
    } else {
        // Jeśli mecz w Swiss jeszcze trwa, pozwalamy przełączać podgląd ścieżki w drabince pomiędzy Aktualnym Seedem / Po WIN / Po ID
        const availableModes = [];
        if (cur.inCut) availableModes.push({ key: 'CURRENT', label: `Aktualnie (Seed #${cur.seed})`, sc: cur });
        if (!isCurrentMatchFinished && WIN.inCut) availableModes.push({ key: 'WIN', label: `Po WYGRANEJ (Seed #${WIN.seed})`, sc: WIN });
        if (!isCurrentMatchFinished && TIE.inCut) availableModes.push({ key: 'TIE', label: `Po REMISIE / ID (Seed #${TIE.seed})`, sc: TIE });

        if (availableModes.length > 0) {
            const activeModeObj = availableModes.find(m => m.key === playerPathScenarioMode) || availableModes[0];
            const simTree = buildFullTopCutBracketTree(activeModeObj.sc.simulatedBoard, cutSize, null, cachedStandingsMap);
            const simPath = getPlayerBracketPath(targetId, simTree);

            const modeButtonsHtml = availableModes.length > 1 ? `
                <div style="display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px;">
                    ${availableModes.map(m => `
                        <button type="button" class="bracket-mode-btn ${m.key === activeModeObj.key ? 'active' : ''}" onclick="setPlayerPathScenarioMode('${m.key}')">
                            ${escapeHtml(m.label)}
                        </button>
                    `).join('')}
                </div>
            ` : '';

            bracketPathSectionHtml = modeButtonsHtml + renderPlayerBracketPathHtml(simPath, activeModeObj.label);
        }
    }

    const swissScenariosSummary = realBracketTree.isTopCutActive ? `
        <div style="margin-bottom: 6px; color: #fde68a;">
            ⚡ Turniej znajduje się w <strong>fazie pucharowej (Top ${realBracketTree.bracketSize})</strong>. Rozstawienie po rundach Swiss oraz przywilej <strong>PLAY / DRAW</strong> obowiązują przez całą drabinkę!
        </div>
    ` : `
        <div style="margin-bottom: 6px;">
            W fazie pucharowej Lorcany wyższy seed po fazie Swiss (w R1 miejsca <strong>#1 – #${analysis.topHalfCutoff}</strong>) zawsze wybiera kto zaczyna mecz (<strong>🟢 PLAY</strong>), a niższy seed jest na <strong>🟡 DRAW</strong>.
        </div>
        ${formatScen('Po WYGRANEJ (WIN)', analysis.scenarios.WIN, '#2ecc71')}
        ${formatScen('Po REMISIE (ID)', analysis.scenarios.TIE, '#f1c40f')}
        ${formatScen('Po PORAŻCE (LOSS)', analysis.scenarios.LOSS, '#e74c3c')}
        ${tacticalTip}
    `;

    bodyEl.innerHTML = `
        ${swissScenariosSummary}
        ${bracketPathSectionHtml}
    `;
}

function renderTopCutBracketPanel(liveStandings, cutSize, opts = {}) {
    const panel = document.getElementById('topCutBracketPanel');
    const gridEl = document.getElementById('topCutBracketGrid');
    const statusTextEl = document.getElementById('bracketPhaseStatusText');
    const selectedBannerEl = document.getElementById('bracketSelectedPlayerBanner');
    if (!panel || !gridEl) return;

    const onDemand = Boolean(opts && opts.onDemand);
    if (!onDemand && !bracketDrawnOnDemand) {
        hideTopCutBracketTree();
        return;
    }

    if (!liveStandings || liveStandings.length === 0) {
        hideTopCutBracketTree();
        if (statusTextEl) {
            statusTextEl.textContent = 'Brak tabeli LIVE — najpierw odśwież turniej, potem narysuj drabinkę.';
        }
        return;
    }

    // On-demand: honor user-selected size.
    // Auto/legacy path: MAIN1 hard Top 8; MAIN2 brak playoffów (0).
    let bracketCutSize;
    if (onDemand) {
        const requested = opts.requestedSize != null ? opts.requestedSize : cutSize;
        bracketCutSize = normalizeBracketDrawSize(requested);
    } else {
        bracketCutSize = resolveTopCutBracketSize(cutSize);
    }
    if (!bracketCutSize || bracketCutSize < 2) {
        hideTopCutBracketTree();
        if (statusTextEl) {
            statusTextEl.textContent = 'Ten tryb nie ma fazy pucharowej (MAIN2: hard Top 8 = ranking po Swiss + TB).';
        }
        return;
    }
    const roundsMatches = latestData?.roundsMatches || null;
    const tree = buildFullTopCutBracketTree(liveStandings, bracketCutSize, roundsMatches, cachedStandingsMap);
    if (!tree.rounds || tree.rounds.length === 0) {
        hideTopCutBracketTree();
        return;
    }

    panel.hidden = false;
    panel.style.display = 'block';
    setElText('bracketSizeTitle', tree.bracketSize);

    if (statusTextEl) {
        if (tree.isTopCutActive) {
            statusTextEl.innerHTML = `🔥 <strong>Trwa / zakończono fazę pucharową Top ${tree.bracketSize}</strong> (od Rundy ${tree.firstElimRoundNum}). Drzewko pokazuje rzeczywiste wyniki meczów oraz przywilej <strong>🟢 PLAY / 🟡 DRAW</strong> wg oryginalnego Seedu po Swiss!`;
        } else if (tree.actualTournamentCutSize && tree.actualTournamentCutSize !== tree.bracketSize) {
            statusTextEl.innerHTML = `ℹ️ Ten turniej miał fazę pucharową <strong>Top ${tree.actualTournamentCutSize}</strong> (wybrano widok Top ${tree.bracketSize}). Przełącz próg odcięcia na <strong>Top ${tree.actualTournamentCutSize}</strong>, aby zobaczyć pełne wyniki od 1. rundy pucharowej!`;
        } else {
            statusTextEl.innerHTML = `Oficjalne drzewko pucharowe (od 1. rundy Top ${tree.bracketSize} aż do Finału) na podstawie tabeli LIVE. W każdej rundzie wyższy seed po fazie Swiss ma przywilej <strong>🟢 PLAY</strong>!`;
        }
    }

    // Jeśli wybrany jest gracz, sprawdzamy jego ścieżkę w tej drabince i podświetlamy wszystkie jego mecze
    const selectedPath = currentSelectedPlayerId ? getPlayerBracketPath(currentSelectedPlayerId, tree) : null;
    const selectedStageMatchKeys = new Set();
    if (selectedPath) {
        selectedPath.stages.forEach(st => {
            selectedStageMatchKeys.add(`${st.stageIndex}_${st.matchIndex}`);
        });
    }

    if (selectedBannerEl) {
        if (selectedPath) {
            const pathSummaryParts = selectedPath.stages.map(st => {
                const isPredictedOpp = !st.confirmedOpponent && Boolean(st.projectedOpponent);
                const opp = st.confirmedOpponent || st.projectedOpponent;
                const roleIcon = opp ? (opp.myRole === 'PLAY' ? '🟢 PLAY' : '🟡 DRAW') : '';
                const predBadge = isPredictedOpp
                    ? ` <span class="bracket-pred-badge" title="Przeciwnik spekulacyjny (projekcja awansu)">pred.</span>`
                    : '';
                const oppText = opp
                    ? `<span style="${isPredictedOpp ? 'color:#94a3b8; opacity:0.85;' : ''}">#${opp.seed} ${escapeHtml(opp.name)}${predBadge} (${roleIcon})</span>`
                    : 'TBD';
                return `<span style="white-space:nowrap;"><strong>${escapeHtml(st.stageLabel)}:</strong> vs ${oppText}</span>`;
            });
            selectedBannerEl.style.display = 'block';
            selectedBannerEl.innerHTML = `
                <div style="background: rgba(52, 152, 219, 0.14); border: 1px solid #3498db; border-left: 4px solid #f1c40f; border-radius: 6px; padding: 8px 12px; font-size: 12px; color: #e2e8f0;">
                    <div style="font-weight: 800; color: #fff; margin-bottom: 4px;">
                        🎯 Podświetlona ścieżka w drabince: <span style="color:#f1c40f;">Seed #${selectedPath.player.seed} ${escapeHtml(selectedPath.player.name)}</span>
                    </div>
                    <div style="display: flex; flex-wrap: wrap; gap: 6px 14px; color: #cbd5e1; font-size: 11.5px;">
                        ${pathSummaryParts.join(' <span style="color:#64748b;">➔</span> ')}
                    </div>
                </div>
            `;
        } else {
            selectedBannerEl.style.display = 'none';
            selectedBannerEl.innerHTML = '';
        }
    }

    // Jeśli włączony filtr Tylko Polacy, sprawdzamy czy w drabince jest chociaż jeden Polak
    if (filterOnlyPoles) {
        const anyPoleInCut = tree.rounds[0].matches.some(m =>
            (m.slotA && isPolishPlayer(m.slotA.raw, cachedStandingsMap)) ||
            (m.slotB && isPolishPlayer(m.slotB.raw, cachedStandingsMap))
        );
        if (!anyPoleInCut) {
            gridEl.innerHTML = `<div style="padding: 18px; color: #888; text-align: center;">Brak polskich graczy w prognozowanej drabince Top ${tree.bracketSize}.</div>`;
            return;
        }
    }

    const renderSlotRow = (slotPlayer, feeder, side, match) => {
        const showProjected = bracketDisplayMode === 'projected';
        const isConfirmed = Boolean(slotPlayer && slotPlayer.isConfirmed);
        const isPredicted = Boolean(slotPlayer) && !isConfirmed;
        const displayPlayer = (isConfirmed || showProjected) ? slotPlayer : null;

        const isWinner = match.isCompleted && match.winnerSlot === side;
        const isEliminated = match.isCompleted && match.winnerSlot && match.winnerSlot !== side;
        const isSelectedPlayer = displayPlayer && currentSelectedPlayerId && String(displayPlayer.id) === String(currentSelectedPlayerId);

        const hasPlayDraw = match.playDrawSlot === side;
        const rowSeedClass = hasPlayDraw ? 'bracket-high-seed' : 'bracket-low-seed';
        const winnerClass = isWinner ? 'bracket-winner-row' : (isEliminated ? 'bracket-eliminated-row' : '');
        const selectedRowClass = isSelectedPlayer ? 'bracket-selected-player-row' : '';
        const predictedRowClass = (isPredicted && displayPlayer) ? 'bracket-predicted-row' : '';

        if (!displayPlayer) {
            const feederSeeds = feeder ? feeder.contenders.slice(0, 2).map(c => `#${c.seed}`).join(' / ') : 'TBD';
            const feederLabel = feeder ? `Zwycięzca M#${feeder.matchNumber} (${feederSeeds})` : 'TBD';
            return `
                <div class="bracket-player-row ${rowSeedClass} bracket-predicted-row" style="cursor: default;">
                    <div style="color: #94a3b8; font-style: italic; font-size: 11.5px;">
                        ${escapeHtml(feederLabel)}
                        <span class="bracket-pred-badge" title="Miejsce w drabince jeszcze nie potwierdzone">pred.</span>
                    </div>
                    <span class="play-draw-pill ${hasPlayDraw ? 'pill-play' : 'pill-draw'}">${hasPlayDraw ? '🟢 PLAY' : '🟡 DRAW'}</span>
                </div>
            `;
        }

        const scoreVal = side === 'A' ? match.scoreA : match.scoreB;
        const scoreBadge = (match.isCompleted && scoreVal !== null)
            ? `<span class="bracket-score-pill ${isWinner ? 'win' : ''}">${scoreVal}</span>`
            : '';

        const predBadge = isPredicted
            ? `<span class="bracket-pred-badge" title="Projekcja awansu (wyższy seed) — nie potwierdzony wynik">pred.</span>`
            : '';

        const swissMeta = match.stageIndex === 0
            ? `<span style="font-size: 10.5px; color: #94a3b8; margin-left: 3px;">(${displayPlayer.points}p, ${displayPlayer.omwp}%)</span>`
            : '';

        return `
            <div class="bracket-player-row ${rowSeedClass} ${winnerClass} ${selectedRowClass} ${predictedRowClass}" onclick="selectPlayerForTie('${escapeJsAttr(displayPlayer.id)}')"${isPredicted ? ' title="Projekcja — możliwy awans, nie wynik"' : ''}>
                <div style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1;">
                    <span class="bracket-seed-badge">#${displayPlayer.seed}</span>
                    <span>${escapeHtml(displayPlayer.name)}</span>
                    ${swissMeta}${predBadge}
                </div>
                <div style="display: flex; align-items: center; gap: 4px; flex-shrink: 0;">
                    <span class="play-draw-pill ${hasPlayDraw ? 'pill-play' : 'pill-draw'}" title="${hasPlayDraw ? 'Wyższy seed po Swiss — wybiera PLAY/DRAW' : 'Niższy seed po Swiss — na DRAW'}">
                        ${hasPlayDraw ? '🟢 PLAY' : '🟡 DRAW'}
                    </span>
                    ${scoreBadge}
                </div>
            </div>
        `;
    };

    const columnsHtml = tree.rounds.map(rObj => {
        const completedInStage = rObj.matches.filter(m => m.isCompleted).length;
        const roundSubText = completedInStage > 0
            ? `${completedInStage}/${rObj.matches.length} zakończone`
            : (rObj.realRoundNum ? `Runda ${rObj.realRoundNum}` : `${rObj.matches.length} ${rObj.matches.length === 1 ? 'mecz' : 'mecze/ów'}`);

        const matchesHtml = rObj.matches.map(m => {
            const isSelectedPathMatch = selectedStageMatchKeys.has(`${m.stageIndex}_${m.matchIndex}`);
            const hasPredictedSlot = Boolean(
                (m.slotA && !m.slotA.isConfirmed) ||
                (m.slotB && !m.slotB.isConfirmed)
            );
            const isPredictedMatch = !m.isCompleted && !m.isInProgress && (m.stageIndex > 0 || hasPredictedSlot);
            let matchStatusTag = '';
            if (m.isCompleted) {
                matchStatusTag = `<span style="color:#2ecc71;">✅ Zakończony</span>`;
            } else if (m.isInProgress && tree.isTopCutActive) {
                matchStatusTag = `<span style="color:#f39c12;">⏳ Stół #${escapeHtml(m.tableNumber)}</span>`;
            } else if (isPredictedMatch) {
                matchStatusTag = `<span class="bracket-pred-badge" title="Spekulacyjna para / awans wg seedu">pred.</span>`;
            } else if (m.stageIndex === 0) {
                matchStatusTag = `<span>Ćwiartka ${m.quadrantNum} • #${m.highSeed} vs #${m.lowSeed}</span>`;
            } else {
                matchStatusTag = `<span>M#${m.feederA.matchNumber} vs M#${m.feederB.matchNumber}</span>`;
            }

            return `
                <div class="bracket-match-card ${isSelectedPathMatch ? 'selected-in-bracket' : ''} ${isPredictedMatch ? 'predicted-match' : ''}">
                    <div class="bracket-match-header">
                        <span>Mecz #${m.matchNumber} ${m.stageIndex === 0 ? `(Stół #${escapeHtml(m.tableNumber)})` : ''}</span>
                        ${matchStatusTag}
                    </div>
                    ${renderSlotRow(m.slotA, m.feederA, 'A', m)}
                    ${renderSlotRow(m.slotB, m.feederB, 'B', m)}
                </div>
            `;
        }).join('');

        return `
            <div class="bracket-round-col">
                <div class="bracket-round-header">
                    <span class="bracket-round-title">${escapeHtml(rObj.stageLabel)}</span>
                    <span class="bracket-round-sub">${escapeHtml(roundSubText)}</span>
                </div>
                <div class="bracket-round-matches">
                    ${matchesHtml}
                </div>
            </div>
        `;
    }).join('');

    // Kolumna Triumfatora na końcu drzewka
    const champ = tree.champion || (bracketDisplayMode === 'projected' ? tree.projectedChampion : null);
    const isRealChamp = Boolean(tree.champion);
    const championColHtml = `
        <div class="bracket-round-col" style="width: 230px;">
            <div class="bracket-round-header" style="border-top-color: ${isRealChamp ? '#2ecc71' : 'rgba(125, 211, 252, 0.55)'};">
                <span class="bracket-round-title">${isRealChamp ? '🏆 Zwycięzca' : '👑 Faworyt (pred.)'}</span>
                <span class="bracket-round-sub">Top 1</span>
            </div>
            <div class="bracket-round-matches">
                <div class="bracket-champion-card ${isRealChamp ? '' : 'predicted'}" ${champ ? `style="cursor:pointer;" onclick="selectPlayerForTie('${escapeJsAttr(champ.id)}')"` : ''}>
                    <div style="font-size: 28px; margin-bottom: 6px;${isRealChamp ? '' : ' opacity:0.7;'}">🏆</div>
                    <div style="font-size: 11px; color: ${isRealChamp ? '#fde68a' : '#7dd3fc'}; text-transform: uppercase; font-weight: 800; letter-spacing: 0.5px;">
                        ${isRealChamp
                            ? 'Mistrz Turnieju'
                            : `<span class="bracket-pred-badge" title="Spekulacja wg seedu — nie oficjalny wynik">pred.</span> Projektowany triumfator`}
                    </div>
                    ${champ ? `
                        <div style="font-size: 15px; font-weight: ${isRealChamp ? '800' : '600'}; color: ${isRealChamp ? '#fff' : '#cbd5e1'}; margin-top: 6px;">
                            <span class="bracket-seed-badge">#${champ.seed}</span> ${escapeHtml(champ.name)}
                        </div>
                        <div style="font-size: 11px; color: #94a3b8; margin-top: 4px;">
                            Swiss: ${champ.points} pkt • OMW: ${champ.omwp}%
                        </div>
                    ` : `
                        <div style="font-size: 13px; color: #94a3b8; margin-top: 6px; font-style: italic;">
                            Oczekiwanie na rozstrzygnięcie Finału
                        </div>
                    `}
                </div>
            </div>
        </div>
    `;

    gridEl.innerHTML = `<div class="bracket-tree">${columnsHtml}${championColHtml}</div>`;
}

// -------------------------------------------------------------
// PRZEWIDYWANY WYNIK TOP CUTU (po zakończeniu Swissa)
// -------------------------------------------------------------

function getTopCutPredictApi() {
    if (typeof LorcanaTopCutPredict !== 'undefined') return LorcanaTopCutPredict;
    if (typeof require === 'function') return require('./topcut-predict.js');
    return null;
}

/** Długość Swissa bez rund pucharowych (getEffectiveTotalRounds rośnie razem z activeRound). */
function getSwissRoundsForTopCut(data) {
    const override = getStoredRoundsOverride(data?.eventId);
    if (override != null) return override;
    return getFormatSwissRoundsForActiveMode()
        || Number(data?.swissRounds)
        || Number(data?.totalRounds)
        || getAdminSwissRoundsDefault()
        || 0;
}

function buildTopCutPrediction(data) {
    const api = getTopCutPredictApi();
    if (!api || !data) return null;
    const isMelee = getActiveTournamentSource() === 'melee' || data.dataSource === 'melee';
    // Melee po starcie pucharu nadal zgłasza ostatnią rundę Swiss, więc wyników Top Cutu nie znamy.
    if (isMelee && data.phase === 'topcut') return { status: 'unavailable' };

    const activeRound = resolveActiveRound(data);
    const rounds = getTopCutRounds(data, getSwissRoundsForTopCut(data));

    const state = api.resolveTopCutState({
        standings: data.standings?.standings || [],
        rounds,
        swissRounds: getSwissRoundsForTopCut(data),
        swissOrder: getSwissOrderFromHistory(data, getSwissRoundsForTopCut(data)),
        activeRound,
        standingsRound: data.standingsRound,
        isCompleted: Boolean(data.isCompleted || data.displayStatus === 'complete'),
        hasTopCut: getActiveTournamentMode() !== 'MAIN2',
        cutSize: getDefaultBracketDrawSize()
    });
    if (state.status === 'ready' || state.status === 'finished') {
        state.players = api.predictBracket(state.matches);
        state.matches = state.matches.map((m) => Object.assign({}, m, {
            chanceA: api.winProbability(m.a.seed, m.b.seed)
        }));
    }
    return state;
}

function renderTopCutPredictionPanel(data = latestData) {
    const host = document.getElementById('topCutPrediction');
    if (!host) return;
    const state = buildTopCutPrediction(data);
    if (!state || state.status === 'none') {
        host.innerHTML = '';
        return;
    }
    const wrap = (body) => `<h4 class="topcut-pred__title">Przewidywany wynik Top Cutu</h4>${body}`;
    if (state.status === 'waiting') {
        host.innerHTML = wrap('<div class="bracket-draw-hint">Pojawi się po zakończeniu Swissa, gdy będzie oficjalna tabela ostatniej rundy.</div>');
        return;
    }
    if (state.status === 'unavailable') {
        host.innerHTML = wrap('<div class="bracket-draw-hint">Brak danych, z których da się odtworzyć drabinkę tego Top Cutu.</div>');
        return;
    }

    const rows = data.standings?.standings || [];
    const rowById = new Map(rows.map((r) => [String(r.player?.id ?? r.id), r]));
    const nameOf = (id) => {
        const row = rowById.get(String(id));
        return escapeHtml(row ? formatStandingsPlayerName(row) : `Gracz #${id}`);
    };
    const pct = (v) => (v <= 0 ? '0%' : (v >= 1 ? '100%' : (v < 0.01 ? '<1%' : `${Math.round(v * 100)}%`)));
    const seedTag = (p) => `<span class="bracket-seed-badge">#${state.approxSeeds ? '~' : ''}${p.seed}</span>`;
    const best = state.players[0];

    if (state.status === 'finished') {
        host.innerHTML = wrap(`<div class="topcut-pred__lead">🏆 Wygrywa ${seedTag(best)} <strong>${nameOf(best.id)}</strong></div>`);
        return;
    }

    const stages = [];
    for (let s = state.size / 2; s >= 1; s /= 2) stages.push(s);
    const stageLabel = (s) => (s === 1 ? 'Wygrana' : (s === 2 ? 'Finał' : `Top ${s}`));
    const body = state.players.map((p) => {
        const selected = currentSelectedPlayerId != null && String(currentSelectedPlayerId) === String(p.id);
        return `<tr class="clickable-row ${selected ? 'topcut-pred__me' : ''}" onclick="selectPlayerForTie('${escapeJsAttr(p.id)}')">
            <td class="topcut-pred__name">${seedTag(p)} ${nameOf(p.id)}</td>
            ${stages.map((s) => `<td>${s === 1 ? `<strong>${pct(p.reach[s])}</strong>` : pct(p.reach[s])}</td>`).join('')}
        </tr>`;
    }).join('');
    const pairs = state.matches.map((m) => {
        const side = (p, chance) => `${seedTag(p)} ${nameOf(p.id)} <strong>${m.winnerId != null ? (String(m.winnerId) === String(p.id) ? '✅' : '❌') : pct(chance)}</strong>`;
        return `<li>${side(m.a, m.chanceA)} <span class="topcut-pred__vs">vs</span> ${side(m.b, 1 - m.chanceA)}</li>`;
    }).join('');

    host.innerHTML = wrap(`
        <div class="topcut-pred__lead">Faworyt: ${seedTag(best)} <strong>${nameOf(best.id)}</strong>, ${pct(best.win)} na wygraną</div>
        <div class="topcut-pred__scroll"><table class="topcut-pred__table">
            <thead><tr><th class="topcut-pred__name">Gracz</th>${stages.map((s) => `<th>${stageLabel(s)}</th>`).join('')}</tr></thead>
            <tbody>${body}</tbody>
        </table></div>
        <div class="bracket-draw-hint">${state.paired ? 'Pary tej rundy:' : 'Przewidywane pary:'}</div>
        <ul class="topcut-pred__pairs">${pairs}</ul>
        <div class="bracket-draw-hint">Liczone z miejsca po Swissie. W 1008 meczach pucharowych z Play Hub wyższy seed wygrał 61%, więc to szanse, a nie pewniaki. Talii i formy model nie zna.${state.approxSeeds ? ' Seedy z „~” są odtworzone w przybliżeniu.' : ''}</div>
    `);
}

// -------------------------------------------------------------
// SZYBKI SYMULATOR „WHAT-IF” DLA SĄSIEDNICH STOŁÓW BUBBLE
// -------------------------------------------------------------

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        escapeHtml,
        escapeJsAttr,
        formatLoadDuration,
        runLiveTieSimulation,
        prepareTieSimulationContext,
        fingerprintTieContext,
        fetchSiteConfig,
        applyPublicSiteConfigPayload,
        applySessionEventOverride,
        resetCutPrefsToAdminDefaults,
        getAdminSwissRoundsDefault,
        hasLocalCutSizeOverride,
        hasLocalCutRuleOverride,
        siteConfig,
        getAdaptiveSimCount,
        shouldGateHeavyUi,
        resolveActiveRound,
        resolvePlayerCount,
        LARGE_EVENT_PLAYER_THRESHOLD,
        POLISH_KNOWN_NICKS,
        POLISH_TEAM_TAGS,
        POLISH_TEAM_TAG_CATALOG,
        POLISH_RAT_CREW_LABEL,
        normalizePolishNickKey,
        extractPolishNickCore,
        extractBracketTeamTagsFromText,
        buildPolishTeamTagCatalog,
        textMatchesPolishTeamTag,
        getPlayerIdentityTexts,
        computePolishAvgPointsStats,
        resolvePolishAvgDay2MinPoints,
        formatAvgPointsDisplay,
        formatDay2CountDisplay,
        formatStarPlayerDisplay,
        pickStarPlayer,
        getPolishStatsPlayerLabel,
        polishTeamGroupLabel,
        summarizePolishGroup,
        checkTextForPolishIndicators,
        isPolishPlayer,
        PAGE_SIZE,
        LIVE_ROW_HEIGHT,
        LIVE_VIEWPORT_ROWS,
        LIVE_OVERSCAN,
        LIVE_MAX_DOM_ROWS,
        filterLiveStandingsList,
        getLiveVirtualWindow,
        getLivePageFromScroll,
        changeLivePage,
        computeLiveStandingsList,
        derivePlayerStrategy,
        getCutStatusCategory,
        getCutStatusBadge,
        buildStandingsMap,
        extractPairingsList,
        getActivePairingsList,
        resolvePlayer,
        getMatchParticipant,
        getMatchScores,
        getPlayerInks,
        getPlayerInksFromPayload,
        resolveInkHex,
        renderInkBadgesHtml,
        formatPlayerCellHtml,
        formatStandingsPlayerName,
        INK_HEX_FALLBACKS,
        PLAYER_INKS_STORAGE_PREFIX,
        playerInksStorageKey,
        normalizeCompactInks,
        extractPlayerIdForInks,
        loadPlayerInksCache,
        persistPlayerInksCache,
        rememberPlayerInks,
        lookupCachedPlayerInks,
        harvestPlayerInksFromData,
        playerInksCacheToObject,
        scheduleSyncPlayerInksToServer,
        syncPlayerInksToServer,
        computeTournamentInkMeta,
        renderTournamentMetaPanel,
        inkPairingSortKey,
        playerInksMemoryByEvent,
        getDefaultTotalRounds,
        getApiTotalRounds,
        getEffectiveTotalRounds,
        isMatchComplete,
        buildOpponentHistory,
        projectEndOfSwissCutBubble,
        countCompletedPairings,
        getFormatSwissRoundsForActiveMode,
        buildPrizeEvalOpts,
        getPlayerHistoricalMatches,

        calculateCutLineBreakdown,
        calculateSoftCutIdInflation,
        buildSoftCutIdInflationWarnings,
        formatSoftCutIdInflationWarningsHtml,
        formatSoftCutIdInflationHtml,
        renderPrizeGoalsPanel,
        renderPrizeStatusChipsHtml,
        renderPrizeChipsLegendHtml,
        syncPrizeChipsLegends,
        resolveTopCutBracketSize,
        normalizeBracketDrawSize,
        getDefaultBracketDrawSize,
        getSelectedBracketDrawSize,
        syncBracketDrawSizeDefault,
        updateBracketDrawHint,
        drawTopCutBracketOnDemand,
        clearTopCutBracketOnDemand,
        maybeRefreshDrawnBracket,
        buildTopCutPrediction,
        renderTopCutPredictionPanel,
        hideTopCutBracketTree,
        renderTopCutBracketPanel,
        renderTournamentSwitcher,
        applyTournamentSelection,
        getActiveTournamentMode,
        getPrizeLaddersApi,
        syncFrontSoftEucHost,
        findTournamentById,
        findTournamentByEventId,
        getBracketSeedOrder,
        getBracketStageLabel,
        generateTopCutBracket,
        detectActualTopCutInfo,
        buildFullTopCutBracketTree,
        getPlayerBracketPath,
        analyzePlayerTopCutSeeding,
        initDefaultEventAndAutoTrack,
        loadCutPrefsIntoUi,
        saveCutPrefsFromUi,
        onCutPrefsChanged,
        TIE_GOAL_PRESETS,
        TIE_GOAL_KEYS_BY_MODE,
        SOFT_EUC_CONTINENTALS_CUT,
        getTieGoalPreset,
        getTieGoalKeysForMode,
        getTieGoalCatalogForMode,
        getDefaultTieGoalKeyForMode,
        normalizeTieGoalMode,
        resolveTieGoalKey,
        readUiCutPrefs,
        rebuildTieGoalPicker,
        refreshModeDependentTieUi,
        shouldShowSoftEucPanel,
        shouldShowWorldsHub,
        worldsHubEnabled,
        getActiveTournamentSource,
        syncTieGoalPickerUi,
        applyTieGoalToCutUi,
        onTieGoalSelected,
        STRATEGY_BATCH_SIZE,
        MAIN1_RUNG_TO_TIE_GOAL,
        MAIN1_TIE_GOAL_AMBITION,
        resetStrategyBatchState,
        getStrategyBatchSource,
        getStrategyBatchWindow,
        getStrategyBatchCohort,
        pickMain1TieGoalByRank,
        pickMain1BatchTieGoalForPlayer,
        resolveBatchTieGoalForPlayer,
        resolveCurrentTieGoalKeyForMode,
        computeStrategyForPlayerAsync,
        runNextTop32Strategy,
        updateStrategyBatchUi,
        formatStrategyBatchRange,
        getStrategyBatchState: () => strategyBatchState,
        onRoundsOverrideChanged,
        clearRoundsOverride,
        syncRoundsOverrideUi,
        loadDemo2k12,
        loadR15LondonPreTie,
        applyLoadedTournamentData,
        isTestsPage,
        canReuseCachedEventSnapshot,
        buildDataFingerprint,
        normalizeEventIdDigits,
        bumpUiApplyGeneration,
        getUiApplyGeneration,
        resetTournamentViewForEventSwitch,
        clearStandingsCachesAndDom,
        stampStandingsEventMarker,
        processStandings,
        renderLiveStandingsTable,
        getCachedLiveStandings: () => cachedLiveStandings,
        getCachedOfficialStandings: () => cachedOfficialStandings,
        getLatestData: () => latestData,
        setLatestDataForTest: (data) => { latestData = data; },
        setLastTrackedEventIdForTest: (id) => { lastTrackedEventId = id; },
        getLastTrackedEventId: () => lastTrackedEventId
    };
}