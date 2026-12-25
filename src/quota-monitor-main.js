'use strict';

/**
 * AntigravityQuotaBar — Electron 主行程唯讀模型用量監控模組
 * 注入於 Antigravity resources/app.asar -> dist/quota-monitor-main.js
 *
 * 零配額消耗設計原則：
 * 1. 僅呼叫本機 LanguageServerService 的純唯讀狀態 RPC：
 *    - GetUserStatus
 *    - RetrieveUserQuotaSummary
 *    絕不呼叫任何 LLM 推論端點，零 Token、零模型配額消耗。
 * 2. 直接讀取同主行程 ./authBootstrap 的本地回環位址與 CSRF 權杖，
 *    僅限 127.0.0.1 回環連線，絕不外傳憑證、不掃描外部埠號、不受系統代理影響。
 * 3. 內建 15 秒節流快取與併發請求合併，多視窗共享結果不重複發送。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');

const TOOL_VERSION = '2.0.0';
const CACHE_TTL_MS = 15000;
const USAGE_CACHE_TTL_MS = 20000;
const MANUAL_COOLDOWN_MS = 3000;
const RPC_TIMEOUT_MS = 10000;

const ALLOWED_EXTERNAL_URL_PREFIXES = [
  'https://aistudio.google.com/',
  'https://console.cloud.google.com/'
];

const DEFAULT_PREFS = Object.freeze({
  autoRefreshMinutes: 5,       // 0 = 僅手動與被動監聽, 1 / 5 / 10 = 低頻唯讀同步
  syncAfterTurn: true,         // 對話完成後被動或單次唯讀同步（受 15 秒節流保護）
  displayMode: 'compact',      // 'compact' | 'detailed'
  windowMode: 'auto',          // 'auto' | '5h' | 'weekly' | 'both'
  pinnedPoolKey: 'auto',       // 'auto' | 'tightest' | <poolKey>
  detailRange: 'all',          // 'today' | '7d' | '30d' | 'all'
  preSendAdvice: true,         // 送出前智慧模型建議（可開關）
  apiKeyMode: 'auto',          // 'auto' | 'on' | 'off'（Gemini API 金鑰 BYOK 用量顯示模式）
  apiBadgeMetric: 'today_cost', // 'today_cost' | 'month_cost' | 'today_tokens'
  apiKeyDetected: false,       // 是否已於宿主介面自動偵測到 Gemini API 金鑰執行中
  apiBillingStartMs: 0,        // 使用者自訂 API 計費起算時間戳（0 表示本月 1 日起）
  uiLanguage: 'auto'           // 'auto' | 'zh-TW' | 'en'（工具介面語言，auto 自動跟隨宿主語言）
});

let ipcRegistered = false;
const hookedWebContents = new WeakSet();
const wcToWindow = new WeakMap();
const quotaOverlayOpenWindows = new WeakSet();
let rendererSourceCache = null;

function getHostWcvZOrderController(overrideController = null) {
  if (overrideController) return overrideController;
  try {
    const mod = require('./wcvZOrderController');
    return mod?.wcvZOrderController || null;
  } catch {
    return null;
  }
}

/**
 * 掛鉤宿主 wcvZOrderController.isElevationBlocked：
 * 當本小工具的下拉面板或詳細視窗開啟時，自動將右側瀏覽器 WebContentsView 與事件攔截層
 * 降回 hubView 下方（且不干擾宿主原本的 windowPortalOpen 狀態）；關閉後即時還原。
 */
function ensureWcvOverlayHook(overrideController = null) {
  const ctrl = getHostWcvZOrderController(overrideController);
  if (!ctrl || typeof ctrl.isElevationBlocked !== 'function') return null;
  if (!ctrl.__agyQuotaOverlayHooked__) {
    const origIsElevationBlocked = ctrl.isElevationBlocked.bind(ctrl);
    ctrl.isElevationBlocked = function (entry, rec) {
      if (entry && entry.parentWindow && quotaOverlayOpenWindows.has(entry.parentWindow)) {
        return true;
      }
      return origIsElevationBlocked(entry, rec);
    };
    ctrl.__agyQuotaOverlayHooked__ = true;
  }
  return ctrl;
}

function setQuotaOverlayOpen(win, open, overrideController = null) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) {
    return { ok: false, active: false };
  }
  const isOpen = Boolean(open);
  if (isOpen) {
    quotaOverlayOpenWindows.add(win);
  } else {
    quotaOverlayOpenWindows.delete(win);
  }
  try {
    const ctrl = ensureWcvOverlayHook(overrideController);
    if (ctrl && typeof ctrl.reconcileWindow === 'function') {
      ctrl.reconcileWindow(win, isOpen ? 'agy-quota-overlay-open' : 'agy-quota-overlay-closed');
      return { ok: true, active: isOpen, via: 'wcvZOrderController' };
    }
    if (ctrl && typeof ctrl.setPortalOverlayOpen === 'function') {
      ctrl.setPortalOverlayOpen(win, isOpen);
      return { ok: true, active: isOpen, via: 'portalOverlayFallback' };
    }
  } catch { }
  return { ok: true, active: isOpen, via: 'noop' };
}

function resolveWindowForWebContents(wc, electronMod = null) {
  if (!wc) return null;
  const mapped = wcToWindow.get(wc);
  if (mapped && !(typeof mapped.isDestroyed === 'function' && mapped.isDestroyed())) {
    return mapped;
  }
  try {
    const el = electronMod || require('electron');
    if (el?.BrowserWindow && typeof el.BrowserWindow.fromWebContents === 'function') {
      const bw = el.BrowserWindow.fromWebContents(wc);
      if (bw) return bw;
    }
    if (el?.BaseWindow && typeof el.BaseWindow.fromWebContents === 'function') {
      const baseWin = el.BaseWindow.fromWebContents(wc);
      if (baseWin) return baseWin;
    }
  } catch { }
  return null;
}

let cachedSnapshot = null;
let lastFetchAtMs = 0;
let inFlightPromise = null;
let activeTurnHint = { cascadeId: '', modelLabel: '', updatedAtMs: 0 };

function getQuotaLedger() {
  try {
    return require('./quota-monitor-ledger');
  } catch {
    return require('./quota-ledger');
  }
}

function recordTurnActivity(info = {}) {
  const cid = String(info?.cascadeId || '').trim();
  const modelLabel = String(info?.modelLabel || '').trim();
  const nowMs = Number.isFinite(Number(info?.nowMs)) ? Number(info.nowMs) : Date.now();
  if (cid) {
    activeTurnHint = {
      cascadeId: cid,
      modelLabel: modelLabel || activeTurnHint.modelLabel || '',
      updatedAtMs: nowMs
    };
  } else if (modelLabel) {
    activeTurnHint.modelLabel = modelLabel;
    activeTurnHint.updatedAtMs = nowMs;
  }
  return { ok: true, activeTurnHint };
}

/**
 * 若渲染層未提供目前對話 ID，唯讀查詢 conversation_summaries.db 找出最近剛變動的主對話
 */
function findRecentlyModifiedRootCascadeId(sinceMs, antigravityDataDir) {
  if (!antigravityDataDir) return '';
  const dbPath = path.join(antigravityDataDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return '';
  let db = null;
  try {
    const sqlite = require('node:sqlite');
    if (!sqlite || typeof sqlite.DatabaseSync !== 'function') return '';
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(
      'SELECT conversation_id, parent_conversation_id, last_modified_time FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 12'
    ).all();
    db.close();
    db = null;
    const cutoff = Math.max(0, Number(sinceMs || 0) - 20000);
    for (const r of rows) {
      const s = String(r.last_modified_time || '').trim();
      const norm = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s)
        ? s.replace(/\s+/, 'T').replace(/(\.\d{3})\d+/, '$1')
        : s;
      const ms = Date.parse(norm);
      if (Number.isFinite(ms) && ms >= cutoff) {
        const parent = String(r.parent_conversation_id || '').trim();
        return parent || String(r.conversation_id || '').trim();
      }
    }
  } catch { } finally {
    try { if (db) db.close(); } catch { }
  }
  return '';
}

function recordQuotaLedgerFromSnapshot(snapshot, options = {}) {
  if (!snapshot || !snapshot.ok) return null;
  try {
    const ledgerMod = getQuotaLedger();
    const stateDir = options.stateDir !== undefined ? options.stateDir : getStateDir();
    if (!stateDir) return null;
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : (snapshot.fetchedAtMs || Date.now());
    const ledger = ledgerMod.loadResilientLedger(stateDir, options.projectLedgerArchivePath || null);

    // 決定歸屬對話：優先採用最近 20 分鐘內的渲染層活躍對話提示，否則唯讀查剛變動的主對話
    let targetCascadeId = String(options.cascadeId || '').trim();
    if (!targetCascadeId && activeTurnHint.cascadeId && (nowMs - activeTurnHint.updatedAtMs) <= 20 * 60 * 1000) {
      targetCascadeId = activeTurnHint.cascadeId;
    }
    if (!targetCascadeId && ledger.lastSnapshot?.ts) {
      const agyDir = options.antigravityDataDir !== undefined
        ? options.antigravityDataDir
        : path.join(os.homedir(), '.gemini', 'antigravity');
      targetCascadeId = findRecentlyModifiedRootCascadeId(ledger.lastSnapshot.ts, agyDir);
    }

    const res = ledgerMod.recordSnapshotTransition(ledger, snapshot, {
      cascadeId: targetCascadeId,
      nowMs
    });
    if (res.changed) {
      ledgerMod.saveResilientLedger(stateDir, ledger, options.projectLedgerArchivePath || null);
    }
    return res;
  } catch {
    return null;
  }
}

function getStateDir() {
  if (process.env.AGY_QUOTA_BAR_STATE_DIR && process.env.AGY_QUOTA_BAR_STATE_DIR.trim()) {
    return path.resolve(process.env.AGY_QUOTA_BAR_STATE_DIR.trim());
  }
  const base = process.platform === 'win32'
    ? (process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'))
    : (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support')
      : path.join(os.homedir(), '.local', 'state'));
  return path.join(base, 'AntigravityQuotaBar');
}

function getPrefsPath() {
  return path.join(getStateDir(), 'prefs.json');
}

function sanitizePrefs(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const validIntervals = new Set([0, 1, 5, 10]);
  let intervalNum = Number(src.autoRefreshMinutes);
  // 舊版頻率自動平順遷移：3 分 -> 1 分、15/30 分 -> 10 分
  if (intervalNum === 3) intervalNum = 1;
  else if (intervalNum === 15 || intervalNum === 30) intervalNum = 10;
  const displayMode = src.displayMode === 'detailed' ? 'detailed' : 'compact';
  const validWindowModes = new Set(['auto', '5h', 'weekly', 'both']);
  const windowMode = validWindowModes.has(src.windowMode) ? src.windowMode : 'auto';
  const pinnedPoolKey = typeof src.pinnedPoolKey === 'string' && src.pinnedPoolKey.trim()
    ? src.pinnedPoolKey.trim().slice(0, 64)
    : 'auto';
  const validDetailRanges = new Set(['today', '7d', '30d', 'all']);
  const detailRange = validDetailRanges.has(src.detailRange) ? src.detailRange : DEFAULT_PREFS.detailRange;
  const validApiKeyModes = new Set(['auto', 'on', 'off']);
  const apiKeyMode = validApiKeyModes.has(src.apiKeyMode) ? src.apiKeyMode : DEFAULT_PREFS.apiKeyMode;
  const validApiMetrics = new Set(['today_cost', 'month_cost', 'today_tokens']);
  const apiBadgeMetric = validApiMetrics.has(src.apiBadgeMetric) ? src.apiBadgeMetric : DEFAULT_PREFS.apiBadgeMetric;
  const apiKeyDetected = src.apiKeyDetected === true;
  const rawStart = Number(src.apiBillingStartMs);
  const apiBillingStartMs = Number.isFinite(rawStart) && rawStart > 0 ? Math.floor(rawStart) : 0;
  const validUiLangs = new Set(['auto', 'zh-TW', 'en']);
  const uiLanguage = validUiLangs.has(src.uiLanguage) ? src.uiLanguage : DEFAULT_PREFS.uiLanguage;

  return {
    autoRefreshMinutes: validIntervals.has(intervalNum) ? intervalNum : DEFAULT_PREFS.autoRefreshMinutes,
    syncAfterTurn: src.syncAfterTurn !== false,
    displayMode,
    windowMode,
    pinnedPoolKey,
    detailRange,
    preSendAdvice: src.preSendAdvice !== false,
    apiKeyMode,
    apiBadgeMetric,
    apiKeyDetected,
    apiBillingStartMs,
    uiLanguage
  };
}

function loadPrefs() {
  try {
    const p = getPrefsPath();
    if (!fs.existsSync(p)) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return sanitizePrefs(parsed);
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(patch = {}) {
  const next = sanitizePrefs({ ...loadPrefs(), ...(patch && typeof patch === 'object' ? patch : {}) });
  try {
    const p = getPrefsPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, p);
  } catch { }
  return next;
}

function resolveLoopbackOrigin(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return null;
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const port = Number(u.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { protocol: u.protocol, hostname: '127.0.0.1', port, origin: `${u.protocol}//127.0.0.1:${port}` };
  } catch {
    return null;
  }
}

function readHostLanguageServerAuth(overrideAuth = null) {
  let mod = overrideAuth;
  if (!mod) {
    try {
      mod = require('./authBootstrap');
    } catch {
      return null;
    }
  }
  if (!mod || typeof mod !== 'object') return null;

  let baseUrl = null;
  try {
    if (typeof mod.getActiveLsBaseUrl === 'function') {
      baseUrl = mod.getActiveLsBaseUrl();
    }
  } catch { }

  if (!baseUrl) {
    try {
      if (typeof mod.getActiveLsPort === 'function') {
        const port = Number(mod.getActiveLsPort());
        if (Number.isInteger(port) && port >= 1 && port <= 65535) {
          baseUrl = `https://127.0.0.1:${port}`;
        }
      }
    } catch { }
  }

  let csrfToken = '';
  try {
    if (typeof mod.getActiveLsCsrfToken === 'function') {
      csrfToken = String(mod.getActiveLsCsrfToken() || '').trim();
    }
  } catch { }

  const endpoint = resolveLoopbackOrigin(baseUrl);
  if (!endpoint || !csrfToken) return null;
  return { ...endpoint, csrfToken };
}

function postLocalRpc(auth, method, payload = {}) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(payload || {});
    const client = auth.protocol === 'https:' ? https : http;
    const req = client.request(
      {
        hostname: auth.hostname,
        port: auth.port,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        method: 'POST',
        agent: false,
        rejectUnauthorized: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': auth.csrfToken
        }
      },
      res => {
        let text = '';
        res.on('data', chunk => {
          text += chunk;
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            return reject(new Error(`HTTP ${res.statusCode}`));
          }
          try {
            resolve(JSON.parse(text || '{}'));
          } catch (e) {
            reject(new Error(`JSON 解析失敗：${e.message}`));
          }
        });
      }
    );
    req.setTimeout(RPC_TIMEOUT_MS, () => {
      req.destroy(new Error('本機服務查詢逾時'));
    });
    req.on('error', reject);
    req.end(bodyStr);
  });
}

function getParser() {
  try {
    return require('./quota-monitor-parser');
  } catch {
    return require('./quota-parser');
  }
}

function getUsageCollector() {
  try {
    return require('./quota-monitor-usage');
  } catch {
    return require('./conversation-usage');
  }
}

let inFlightUsagePromise = null;
let cachedUsageReport = null;
let lastUsageFetchAtMs = 0;
let startupPrewarmScheduled = false;

/**
 * 唯讀取得每個對話的詳細 Token 與費用統計（支援背景預先載入 + 20 秒記憶體快取 + 增量磁碟快取，0 模型配額消耗）
 */
async function fetchConversationUsage(options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const force = options.force === true;
  const useMemCache = !options.rpcCaller || options.useMemoryCache === true;

  if (useMemCache && !force && cachedUsageReport && cachedUsageReport.ok && (nowMs - lastUsageFetchAtMs) < USAGE_CACHE_TTL_MS) {
    return { ...cachedUsageReport, fromMemoryCache: true };
  }

  if (inFlightUsagePromise && !options.rpcCaller) {
    return inFlightUsagePromise;
  }

  const run = async () => {
    const collector = getUsageCollector();
    const rpcCaller = typeof options.rpcCaller === 'function' ? options.rpcCaller : null;
    let auth = null;
    if (!rpcCaller) {
      auth = readHostLanguageServerAuth(options.authBootstrap || null);
    }
    const callRpc = rpcCaller
      ? (method, body) => rpcCaller(method, body)
      : (auth ? (method, body) => postLocalRpc(auth, method, body) : null);

    const defaultAgyDataDir = !rpcCaller
      ? path.join(os.homedir(), '.gemini', 'antigravity')
      : null;

    const prefsNow = loadPrefs();
    const report = await collector.collectConversationUsageReport({
      callRpc,
      stateDir: options.stateDir !== undefined ? options.stateDir : getStateDir(),
      antigravityDataDir: options.antigravityDataDir !== undefined ? options.antigravityDataDir : defaultAgyDataDir,
      force,
      limit: options.limit,
      nowMs: options.nowMs,
      apiBillingStartMs: options.apiBillingStartMs !== undefined ? options.apiBillingStartMs : prefsNow.apiBillingStartMs
    });

    if (useMemCache && report && report.ok) {
      cachedUsageReport = report;
      lastUsageFetchAtMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    }
    return report;
  };

  if (options.rpcCaller) {
    return run();
  }

  inFlightUsagePromise = run().finally(() => {
    inFlightUsagePromise = null;
  });
  return inFlightUsagePromise;
}

/**
 * 唯讀取得目前模型配額快照（內建 15 秒快取＋手動冷卻 3 秒＋併發合併，零配額消耗）
 */
async function fetchQuotaSnapshot(options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const force = options.force === true;
  const elapsed = nowMs - lastFetchAtMs;

  if (cachedSnapshot && cachedSnapshot.ok) {
    if (!force && elapsed < CACHE_TTL_MS) {
      return { ...cachedSnapshot, fromCache: true };
    }
    if (force && elapsed < MANUAL_COOLDOWN_MS) {
      return { ...cachedSnapshot, fromCache: true, throttled: true };
    }
  }

  if (inFlightPromise) {
    return inFlightPromise;
  }

  const run = async () => {
    const parser = getParser();
    const rpcCaller = typeof options.rpcCaller === 'function' ? options.rpcCaller : null;
    let auth = null;

    if (!rpcCaller) {
      auth = readHostLanguageServerAuth(options.authBootstrap || null);
      if (!auth) {
        return {
          ok: false,
          errorKind: 'starting',
          error: 'Antigravity 本機服務正在啟動中，請稍候...',
          fetchedAtMs: nowMs,
          cachedFallback: cachedSnapshot || null
        };
      }
    }

    const callRpc = rpcCaller
      ? (method, body) => rpcCaller(method, body)
      : (method, body) => postLocalRpc(auth, method, body);

    const [uRes, qRes] = await Promise.allSettled([
      callRpc('GetUserStatus', {}),
      callRpc('RetrieveUserQuotaSummary', {})
    ]);

    const userStatusRes = uRes.status === 'fulfilled' ? uRes.value : null;
    const quotaSummaryRes = qRes.status === 'fulfilled' ? qRes.value : null;

    if (!userStatusRes && !quotaSummaryRes) {
      const reason = uRes.status === 'rejected'
        ? uRes.reason?.message
        : (qRes.status === 'rejected' ? qRes.reason?.message : '未知錯誤');
      return {
        ok: false,
        errorKind: 'rpc_error',
        error: `無法讀取配額狀態 (${reason || '連線失敗'})`,
        fetchedAtMs: nowMs,
        cachedFallback: cachedSnapshot || null
      };
    }

    const snapshot = parser.buildQuotaSnapshot({
      userStatusRes,
      quotaSummaryRes,
      nowMs: Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now()
    });

    const result = {
      ...snapshot,
      source: 'readonly_rpc',
      fromCache: false,
      error: snapshot.ok ? null : '尚未偵測到登入帳號的模型配額資料（請確認已登入 Antigravity）'
    };

    if (result.ok) {
      cachedSnapshot = result;
      lastFetchAtMs = result.fetchedAtMs;
      // 實機模式或測試明確指定 stateDir 時，零耗費記錄各對話配額 % 扣除軌跡
      if (!rpcCaller || options.stateDir) {
        recordQuotaLedgerFromSnapshot(result, {
          stateDir: options.stateDir !== undefined ? options.stateDir : getStateDir(),
          antigravityDataDir: options.antigravityDataDir,
          cascadeId: options.cascadeId,
          nowMs: result.fetchedAtMs
        });
      }
    }
    return result;
  };

  inFlightPromise = run().finally(() => {
    inFlightPromise = null;
  });

  return inFlightPromise;
}

function resetCacheForTest() {
  cachedSnapshot = null;
  lastFetchAtMs = 0;
  inFlightPromise = null;
  cachedUsageReport = null;
  lastUsageFetchAtMs = 0;
  inFlightUsagePromise = null;
  activeTurnHint = { cascadeId: '', modelLabel: '', updatedAtMs: 0 };
}

function getRendererBundleCode() {
  if (rendererSourceCache !== null) return rendererSourceCache;
  try {
    const parserCode = fs.readFileSync(path.join(__dirname, 'quota-monitor-parser.js'), 'utf8');
    let advisorCode = '';
    const advisorPath = path.join(__dirname, 'quota-monitor-advisor.js');
    if (fs.existsSync(advisorPath)) {
      advisorCode = fs.readFileSync(advisorPath, 'utf8');
    } else {
      const devAdvisor = path.join(__dirname, 'model-advisor.js');
      if (fs.existsSync(devAdvisor)) advisorCode = fs.readFileSync(devAdvisor, 'utf8');
    }
    const uiCode = fs.readFileSync(path.join(__dirname, 'quota-monitor-renderer.js'), 'utf8');
    rendererSourceCache = `${parserCode}\n;\n${advisorCode}\n;\n${uiCode}\n`;
    return rendererSourceCache;
  } catch (err) {
    console.warn('[AntigravityQuotaBar] 讀取前端監控腳本失敗：', err?.message || err);
    return null;
  }
}

function isLocalHubUrl(urlStr) {
  try {
    const u = new URL(String(urlStr || ''));
    return (u.protocol === 'https:' || u.protocol === 'http:') &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  } catch {
    return false;
  }
}

function ensureIpcRegistered() {
  if (ipcRegistered) return;
  let electron;
  try {
    electron = require('electron');
  } catch {
    return;
  }
  const ipcMain = electron?.ipcMain;
  const app = electron?.app;
  if (!ipcMain || typeof ipcMain.handle !== 'function') return;

  ipcRegistered = true;

  ipcMain.handle('agy-quota-bar:get-snapshot', async (_event, opts) => {
    try {
      return await fetchQuotaSnapshot({ force: Boolean(opts && opts.force === true) });
    } catch (err) {
      return {
        ok: false,
        errorKind: 'exception',
        error: err?.message || '查詢配額時發生未預期錯誤',
        fetchedAtMs: Date.now()
      };
    }
  });

  ipcMain.handle('agy-quota-bar:get-prefs', async () => loadPrefs());

  ipcMain.handle('agy-quota-bar:save-prefs', async (_event, patch) => savePrefs(patch));

  ipcMain.handle('agy-quota-bar:get-meta', async () => ({
    toolVersion: TOOL_VERSION,
    hostVersion: typeof app?.getVersion === 'function' ? String(app.getVersion() || '') : '',
    l10nEnabled: true,
    zeroCostMode: true
  }));

  ipcMain.handle('agy-quota-bar:get-conversation-usage', async (_event, opts) => {
    try {
      return await fetchConversationUsage({
        force: Boolean(opts && opts.force === true),
        limit: opts && opts.limit ? Number(opts.limit) : undefined
      });
    } catch (err) {
      return {
        ok: false,
        error: err?.message || '讀取各對話用量統計失敗'
      };
    }
  });

  ipcMain.handle('agy-quota-bar:set-overlay-open', async (event, opts) => {
    try {
      const win = resolveWindowForWebContents(event?.sender, electron);
      return setQuotaOverlayOpen(win, Boolean(opts && opts.open === true));
    } catch (err) {
      return { ok: false, active: false, error: err?.message || '更新覆蓋層順序失敗' };
    }
  });

  ipcMain.handle('agy-quota-bar:notify-turn-activity', async (_event, info) => {
    try {
      return recordTurnActivity(info || {});
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('agy-quota-bar:open-external', async (_event, opts) => {
    try {
      const url = typeof opts?.url === 'string' ? opts.url.trim() : '';
      const allowed = ALLOWED_EXTERNAL_URL_PREFIXES.some(prefix => url.startsWith(prefix));
      if (!allowed) {
        return { ok: false, error: '不允許開啟此外部網址' };
      }
      if (electron?.shell && typeof electron.shell.openExternal === 'function') {
        await electron.shell.openExternal(url);
        return { ok: true };
      }
      return { ok: false, error: '無法取得系統瀏覽器介面' };
    } catch (err) {
      return { ok: false, error: err?.message || '開啟外部網頁失敗' };
    }
  });
}

function injectIntoWebContents(wc) {
  if (!wc || typeof wc.isDestroyed !== 'function' || wc.isDestroyed()) return;
  try {
    const curUrl = typeof wc.getURL === 'function' ? wc.getURL() : '';
    if (!isLocalHubUrl(curUrl)) return;
    const bundle = getRendererBundleCode();
    if (!bundle) return;
    Promise.resolve(wc.executeJavaScript(bundle, false)).catch(() => { });
  } catch { }
}

/**
 * 掛載至 Antigravity 主 Hub 視窗 (相容 BaseWindow+WebContentsView 與 BrowserWindow)
 */
function installQuotaMonitor(win, explicitContents = null) {
  try {
    ensureIpcRegistered();
    let wc = explicitContents;
    if (!wc && win) {
      if (win.webContents && typeof win.webContents.executeJavaScript === 'function') {
        wc = win.webContents;
      }
    }
    if (!wc || hookedWebContents.has(wc)) return;
    hookedWebContents.add(wc);
    if (win) {
      wcToWindow.set(wc, win);
      ensureWcvOverlayHook();
    }

    const releaseOverlay = () => {
      if (win) setQuotaOverlayOpen(win, false);
    };
    const onReady = () => injectIntoWebContents(wc);
    if (typeof wc.on === 'function') {
      wc.on('did-finish-load', onReady);
      wc.on('did-navigate-in-page', onReady);
      wc.on('did-start-navigation', (_ev, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) releaseOverlay();
      });
    }
    if (typeof wc.once === 'function') {
      wc.once('destroyed', releaseOverlay);
    }
    if (win && typeof win.once === 'function') {
      win.once('closed', () => {
        quotaOverlayOpenWindows.delete(win);
      });
    }

    // 若呼叫時頁面已載入完畢，立即補注一次
    try {
      if (typeof wc.isLoading === 'function' && !wc.isLoading()) {
        injectIntoWebContents(wc);
      }
    } catch { }

    // 啟動後延遲 4 秒背景靜默預熱一次對話詳細用量快取（純唯讀零耗費，讓使用者首次點開「詳細資料」即秒開）
    if (!startupPrewarmScheduled) {
      startupPrewarmScheduled = true;
      const t = setTimeout(() => {
        fetchConversationUsage({ force: false }).catch(() => { });
      }, 4000);
      if (t && typeof t.unref === 'function') t.unref();
    }
  } catch (err) {
    console.warn('[AntigravityQuotaBar] 掛載視窗監控失敗：', err?.message || err);
  }
}

module.exports = {
  TOOL_VERSION,
  CACHE_TTL_MS,
  USAGE_CACHE_TTL_MS,
  MANUAL_COOLDOWN_MS,
  DEFAULT_PREFS,
  getStateDir,
  loadPrefs,
  savePrefs,
  sanitizePrefs,
  readHostLanguageServerAuth,
  fetchQuotaSnapshot,
  fetchConversationUsage,
  resetCacheForTest,
  recordTurnActivity,
  recordQuotaLedgerFromSnapshot,
  ensureWcvOverlayHook,
  setQuotaOverlayOpen,
  ensureIpcRegistered,
  installQuotaMonitor
};
