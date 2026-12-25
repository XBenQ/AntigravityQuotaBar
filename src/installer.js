'use strict';

/**
 * AntigravityQuotaBar — 台灣繁體中文化 ＋ 右上角零耗費模型用量監控 一鍵修復安裝器
 *
 * 特性：
 * 1. 永遠從乾淨官方英文原版 app.asar 出發，兩階段於暫存區乾淨組裝（繁體中文化 → 注入用量監控）。
 * 2. 寫入前強制驗證所有核心 JS 語法 (vm.Script) 與 ASAR 結構完整性，失敗自動回滾零風險。
 * 3. 完整備份每一版本的乾淨官方原版 app.asar（附 SHA-256），隨時可一鍵還原。
 * 4. 支援 --dry-run 隔離乾跑、--status 唯讀檢查、--repair 一鍵修復、--restore 還原原版、--clean-old-watcher 清除衝突舊排程。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const childProcess = require('child_process');
const { readAsarLayout, patchAndInjectAsar, sha256File } = require('./asar-utils');
const usageRecovery = require('./usage-recovery');
const quotaLedger = require('./quota-ledger');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const L10N_DIR = path.join(PROJECT_ROOT, 'l10n');
const PROJECT_BACKUPS_DIR = path.join(PROJECT_ROOT, 'backups');
const PROJECT_USAGE_ARCHIVE = path.join(PROJECT_ROOT, 'data', 'usage-history-archive.json');
const PROJECT_LEDGER_ARCHIVE = path.join(PROJECT_ROOT, 'data', 'quota-ledger-archive.json');
const TOOL_VERSION = '2.0.0';

const TAGS = Object.freeze({
  PRELOAD_START: '// --- AntigravityQuotaBar Preload Start ---',
  PRELOAD_END: '// --- AntigravityQuotaBar Preload End ---',
  UTILS_START: '// --- AntigravityQuotaBar Utils Start ---',
  UTILS_END: '// --- AntigravityQuotaBar Utils End ---',
  TW_META: 'ANTIGRAVITY L10N META',
  TW_FLAG: 'const USE_TW = true;',
  TW_MENU: 'MENU TRANSLATION START',
  TW_SIDECAR: 'SIDECAR TRANSLATION START',
  CV_MARKER: 'Antigravity Context Meter'
});

function parseArgs(argv) {
  const args = {
    mode: 'repair', // 'repair' | 'restore' | 'status' | 'dry-run' | 'check-syntax' | 'help'
    noKill: false,
    noL10n: true, // v2.0.0: 預設不套用自訂中文化（配合官方原生介面），需明確傳入 --with-l10n
    relaunch: false,
    cleanOldWatcher: false,
    asarPath: null,
    logPath: null,
    keepDryRun: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repair' || a === '--install') args.mode = 'repair';
    else if (a === '--restore') args.mode = 'restore';
    else if (a === '--status') args.mode = 'status';
    else if (a === '--dry-run') args.mode = 'dry-run';
    else if (a === '--check-syntax') args.mode = 'check-syntax';
    else if (a === '--recover-usage') args.mode = 'recover-usage';
    else if (a === '--help' || a === '-h') args.mode = 'help';
    else if (a === '--no-kill') args.noKill = true;
    else if (a === '--with-l10n') args.noL10n = false;
    else if (a === '--no-l10n' || a === '--skip-l10n') args.noL10n = true;
    else if (a === '--relaunch') args.relaunch = true;
    else if (a === '--clean-old-watcher') args.cleanOldWatcher = true;
    else if (a === '--keep-dry-run') args.keepDryRun = true;
    else if (a === '--asar' && argv[i + 1]) args.asarPath = path.resolve(argv[++i]);
    else if (a === '--log' && argv[i + 1]) args.logPath = path.resolve(argv[++i]);
  }
  return args;
}

function attachLogFile(logPath) {
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, `===== ${new Date().toLocaleString('zh-TW', { hour12: false })} (Node ${process.versions.node}) =====\n`, 'utf8');
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    const append = chunk => {
      try {
        fs.appendFileSync(logPath, typeof chunk === 'string' ? chunk : chunk.toString('utf8'), 'utf8');
      } catch { }
    };
    process.stdout.write = (chunk, encoding, cb) => {
      append(chunk);
      return origOut(chunk, encoding, cb);
    };
    process.stderr.write = (chunk, encoding, cb) => {
      append(chunk);
      return origErr(chunk, encoding, cb);
    };
  } catch { }
}

function getLocalStateDir() {
  if (process.env.AGY_QUOTA_BAR_STATE_DIR && process.env.AGY_QUOTA_BAR_STATE_DIR.trim()) {
    return path.resolve(process.env.AGY_QUOTA_BAR_STATE_DIR.trim());
  }
  const base = process.platform === 'win32'
    ? (process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'))
    : path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'AntigravityQuotaBar');
}

function findAntigravityInstallation(explicitAsar = null) {
  if (explicitAsar) {
    if (!fs.existsSync(explicitAsar)) {
      throw new Error(`指定的 app.asar 不存在：${explicitAsar}`);
    }
    const resDir = path.dirname(explicitAsar);
    const appDir = path.dirname(resDir);
    return {
      asarPath: explicitAsar,
      resDir,
      appDir,
      exePath: path.join(appDir, 'Antigravity.exe')
    };
  }

  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(localApp, 'Programs', 'Antigravity', 'resources', 'app.asar'),
    path.join(localApp, 'Programs', 'antigravity', 'resources', 'app.asar'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Antigravity', 'resources', 'app.asar'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Antigravity', 'resources', 'app.asar')
  ];

  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      const resDir = path.dirname(cand);
      const appDir = path.dirname(resDir);
      return {
        asarPath: cand,
        resDir,
        appDir,
        exePath: path.join(appDir, 'Antigravity.exe')
      };
    }
  }

  throw new Error('找不到本機 Antigravity 安裝路徑（已檢查 AppData\\Local\\Programs\\Antigravity 與 Program Files）。');
}

function inspectAsar(asarPath) {
  if (!asarPath || !fs.existsSync(asarPath)) {
    return { valid: false, reason: '檔案不存在' };
  }
  try {
    const layout = readAsarLayout(asarPath);
    const pkgEntry = layout.files.get('package.json');
    const preloadEntry = layout.files.get('dist/preload.js');
    const utilsEntry = layout.files.get('dist/utils.js');
    const menuEntry = layout.files.get('dist/menu.js');
    if (!pkgEntry || !preloadEntry || !utilsEntry) {
      return { valid: false, reason: '缺少必要檔案 (package.json / dist/preload.js / dist/utils.js)' };
    }
    const pkg = JSON.parse(pkgEntry.body.toString('utf8'));
    const preload = preloadEntry.body.toString('utf8');
    const utils = utilsEntry.body.toString('utf8');
    const menu = menuEntry && menuEntry.body ? menuEntry.body.toString('utf8') : '';

    const hasTw = preload.includes(TAGS.TW_META) || utils.includes(TAGS.TW_SIDECAR) || menu.includes(TAGS.TW_MENU);
    const hasQuotaBar =
      preload.includes(TAGS.PRELOAD_START) ||
      utils.includes(TAGS.UTILS_START) ||
      layout.files.has('dist/quota-monitor-main.js');
    const hasLegacyContextViewer =
      utils.includes(TAGS.CV_MARKER) ||
      preload.includes(TAGS.CV_MARKER) ||
      layout.files.has('dist/meter-main.js');
    const isClean = !hasTw && !hasQuotaBar && !hasLegacyContextViewer;

    return {
      valid: true,
      version: String(pkg.version || '').trim(),
      fileCount: layout.files.size,
      hasTw,
      hasQuotaBar,
      hasLegacyContextViewer,
      isClean,
      layout,
      preload,
      utils,
      menu
    };
  } catch (err) {
    return { valid: false, reason: err.message };
  }
}

function detectLegacyWatchers() {
  if (process.platform !== 'win32') return [];
  const names = ['AntigravityAutoLocalize', 'AntigravityLocalizationWatcher', 'Antigravity Localization Watcher'];
  const found = [];
  for (const name of names) {
    try {
      const r = childProcess.spawnSync('schtasks', ['/Query', '/TN', name], { encoding: 'utf8', stdio: 'pipe' });
      if (r.status === 0) found.push(name);
    } catch { }
  }
  return found;
}

function removeLegacyWatchers(names = []) {
  const removed = [];
  for (const name of names) {
    try {
      const r = childProcess.spawnSync('schtasks', ['/Delete', '/TN', name, '/F'], { encoding: 'utf8', stdio: 'pipe' });
      if (r.status === 0) removed.push(name);
    } catch { }
  }
  return removed;
}

function isAntigravityRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const out = childProcess.execSync('tasklist /fi "imagename eq Antigravity.exe" /nh', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return out.toLowerCase().includes('antigravity.exe');
  } catch {
    return false;
  }
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function closeAntigravityProcesses() {
  console.log('[步驟] 偵測到 Antigravity 正在執行，正在安全關閉以解除檔案鎖定...');
  try { childProcess.execSync('taskkill /im Antigravity.exe >nul 2>nul'); } catch { }
  for (let i = 0; i < 12; i++) {
    sleepSync(300);
    if (!isAntigravityRunning()) return;
  }
  try { childProcess.execSync('taskkill /f /im Antigravity.exe /t >nul 2>nul'); } catch { }
  for (let i = 0; i < 12; i++) {
    sleepSync(300);
    if (!isAntigravityRunning()) return;
  }
  if (isAntigravityRunning()) {
    throw new Error('無法自動關閉 Antigravity.exe，請手動從系統匣完全退出 Antigravity 後再重試。');
  }
}

function findCleanBaseAsar(targetAsar, stateDir, extraDirs = []) {
  const targetInfo = inspectAsar(targetAsar);
  if (!targetInfo.valid) {
    throw new Error(`無法讀取目標 app.asar (${targetAsar})：${targetInfo.reason}`);
  }
  const ver = targetInfo.version;
  const resDir = path.dirname(targetAsar);
  const candidates = [];

  if (targetInfo.isClean) {
    candidates.push({ label: '目前安裝的官方原版 app.asar', path: targetAsar });
  }
  candidates.push({ label: 'resources\\app.asar.bak', path: path.join(resDir, 'app.asar.bak') });
  candidates.push({ label: `本工具備份 (app.asar.official_v${ver}.bak)`, path: path.join(PROJECT_BACKUPS_DIR, `app.asar.official_v${ver}.bak`) });
  candidates.push({ label: `本機狀態備份 (app.asar.official_v${ver}.bak)`, path: path.join(stateDir, 'backups', `app.asar.official_v${ver}.bak`) });

  const scanDirs = [PROJECT_BACKUPS_DIR, path.join(stateDir, 'backups'), ...extraDirs];
  for (const dir of scanDirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name.endsWith('.asar') || name.endsWith('.bak')) {
          candidates.push({ label: `備份檔 (${name})`, path: path.join(dir, name) });
        }
      }
    } catch { }
  }

  const seen = new Set();
  for (const cand of candidates) {
    const resolved = path.resolve(cand.path);
    if (seen.has(resolved) || !fs.existsSync(resolved)) continue;
    seen.add(resolved);
    const info = inspectAsar(resolved);
    if (info.valid && info.isClean && info.version === ver) {
      return { path: resolved, label: cand.label, version: ver };
    }
  }

  throw new Error(
    `找不到符合目前 Antigravity 版本 (v${ver}) 的乾淨官方英文原版 app.asar 備份。\n` +
    '建議重新執行一次 Antigravity 官方安裝程式修復原檔後，再點兩下本工具即可自動完成備份與修復。'
  );
}

function generatePreloadSnippet() {
  return [
    '',
    TAGS.PRELOAD_START,
    'try {',
    '  electron_1.contextBridge.exposeInMainWorld("agyQuotaMonitor", {',
    '    getSnapshot: (opts) => electron_1.ipcRenderer.invoke("agy-quota-bar:get-snapshot", opts || {}),',
    '    getPrefs: () => electron_1.ipcRenderer.invoke("agy-quota-bar:get-prefs"),',
    '    savePrefs: (patch) => electron_1.ipcRenderer.invoke("agy-quota-bar:save-prefs", patch || {}),',
    '    getMeta: () => electron_1.ipcRenderer.invoke("agy-quota-bar:get-meta"),',
    '    getConversationUsage: (opts) => electron_1.ipcRenderer.invoke("agy-quota-bar:get-conversation-usage", opts || {}),',
    '    setOverlayOpen: (open) => electron_1.ipcRenderer.invoke("agy-quota-bar:set-overlay-open", { open: Boolean(open) }),',
    '    notifyTurnActivity: (info) => electron_1.ipcRenderer.invoke("agy-quota-bar:notify-turn-activity", info || {}),',
    '    openExternal: (url) => electron_1.ipcRenderer.invoke("agy-quota-bar:open-external", { url: String(url || "") })',
    '  });',
    '} catch (_agyQuotaPreloadErr) {}',
    TAGS.PRELOAD_END,
    ''
  ].join('\n');
}

function generateUtilsBootstrapSnippet() {
  return [
    '',
    TAGS.UTILS_START,
    'try { require("./quota-monitor-main").ensureIpcRegistered(); } catch (_agyQBootErr) {}',
    TAGS.UTILS_END,
    ''
  ].join('\n');
}

function generateUtilsWindowHookSnippet() {
  return [
    `    ${TAGS.UTILS_START}`,
    '    try { require("./quota-monitor-main").installQuotaMonitor(win, typeof hubContents !== "undefined" ? hubContents : null); } catch (_agyQWinErr) {}',
    `    ${TAGS.UTILS_END}`
  ].join('\n');
}

function injectQuotaIntoPreload(origCode) {
  let code = origCode;
  const re = new RegExp(`\\n?${escapeRegExp(TAGS.PRELOAD_START)}[\\s\\S]*?${escapeRegExp(TAGS.PRELOAD_END)}\\n?`, 'g');
  code = code.replace(re, '\n');
  return `${code.trimEnd()}\n${generatePreloadSnippet()}`;
}

function injectQuotaIntoUtils(origCode) {
  let code = origCode;
  const re = new RegExp(`\\n?[ \\t]*${escapeRegExp(TAGS.UTILS_START)}[\\s\\S]*?${escapeRegExp(TAGS.UTILS_END)}`, 'g');
  code = code.replace(re, '');

  const hookBlock = generateUtilsWindowHookSnippet();
  let injected = false;

  // 錨點 1：Antigravity 2.38+ registerPreviewViewer(hubContents)
  const anchorPreview = /(^[ \t]*\(0,\s*previewViewers_1\.registerPreviewViewer\)\(hubContents\);\s*$)/m;
  if (anchorPreview.test(code)) {
    code = code.replace(anchorPreview, `$1\n${hookBlock}`);
    injected = true;
  }

  // 錨點 2：Antigravity 2.x loadHubWindowUrl(win, url, ...)
  if (!injected) {
    const anchorLoadHub = /(^[ \t]*void\s+loadHubWindowUrl\([^\n]+\);\s*$)/m;
    if (anchorLoadHub.test(code)) {
      code = code.replace(anchorLoadHub, `${hookBlock}\n$1`);
      injected = true;
    }
  }

  // 錨點 3：通用 createWindow 的 return win;
  if (!injected) {
    const fnIdx = code.indexOf('function createWindow(');
    if (fnIdx !== -1) {
      const retIdx = code.indexOf('    return win;', fnIdx);
      if (retIdx !== -1) {
        code = code.slice(0, retIdx) + `${hookBlock}\n` + code.slice(retIdx);
        injected = true;
      }
    }
  }

  if (!injected) {
    throw new Error('無法在 dist/utils.js 中定位 createWindow 視窗建立錨點，請回報新版本結構。');
  }

  // 尾端確保主行程 IPC 提早註冊
  code = `${code.trimEnd()}\n${generateUtilsBootstrapSnippet()}`;
  return code;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function runL10nTwPatch(stageResDir) {
  const inlineCode = [
    "const path = require('path');",
    "const engine = require(path.join(process.argv[1], 'localization_engine.js'));",
    "const ok = engine.install20(process.argv[2], true, true);",
    "if (!ok) process.exit(2);"
  ].join(' ');

  const r = childProcess.spawnSync(process.execPath, ['-e', inlineCode, L10N_DIR, stageResDir, '--tw'], {
    cwd: L10N_DIR,
    encoding: 'utf8',
    stdio: 'pipe'
  });

  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    throw new Error(`台灣繁體中文化套用失敗 (exit=${r.status})`);
  }
}

function verifyFinalAsar(asarPath, options = {}) {
  const expectL10n = options.expectL10n !== false;
  const info = inspectAsar(asarPath);
  if (!info.valid) {
    throw new Error(`最終 app.asar 驗證失敗：${info.reason}`);
  }

  const requiredChecks = [
    ...(expectL10n ? [
      ['繁體中文 L10N 標記', info.preload.includes(TAGS.TW_META)],
      ['啟用台灣繁體模式 (USE_TW = true)', info.preload.includes(TAGS.TW_FLAG)],
      ['繁中引擎已隔離 #agy-quota-bar-host', info.preload.includes('#agy-quota-bar-host')],
      ['原生選單繁體化已套用', info.menu.includes(TAGS.TW_MENU)],
      ['Sidecar 繁體化已套用', info.utils.includes(TAGS.TW_SIDECAR)],
    ] : []),
    ['Preload 橋接 agyQuotaMonitor 已注入', info.preload.includes(TAGS.PRELOAD_START)],
    ['Utils 視窗掛鉤已注入', info.utils.includes(TAGS.UTILS_START)],
    ['已打包 dist/quota-monitor-parser.js', info.layout.files.has('dist/quota-monitor-parser.js')],
    ['已打包 dist/quota-monitor-advisor.js', info.layout.files.has('dist/quota-monitor-advisor.js')],
    ['已打包 dist/quota-monitor-usage-recovery.js', info.layout.files.has('dist/quota-monitor-usage-recovery.js')],
    ['已打包 dist/quota-monitor-ledger.js', info.layout.files.has('dist/quota-monitor-ledger.js')],
    ['已打包 dist/quota-monitor-usage.js', info.layout.files.has('dist/quota-monitor-usage.js')],
    ['已打包 dist/quota-monitor-main.js', info.layout.files.has('dist/quota-monitor-main.js')],
    ['已打包 dist/quota-monitor-renderer.js', info.layout.files.has('dist/quota-monitor-renderer.js')]
  ];

  const failed = requiredChecks.filter(([, ok]) => !ok).map(([name]) => name);
  if (failed.length > 0) {
    throw new Error(`最終 app.asar 缺少預期項目：\n- ${failed.join('\n- ')}`);
  }

  const syntaxTargets = [
    'dist/preload.js',
    'dist/utils.js',
    'dist/menu.js',
    'dist/quota-monitor-parser.js',
    'dist/quota-monitor-advisor.js',
    'dist/quota-monitor-usage-recovery.js',
    'dist/quota-monitor-ledger.js',
    'dist/quota-monitor-usage.js',
    'dist/quota-monitor-main.js',
    'dist/quota-monitor-renderer.js'
  ];
  for (const rel of syntaxTargets) {
    const entry = info.layout.files.get(rel);
    if (!entry || !entry.body) throw new Error(`語法驗證失敗：找不到 ${rel}`);
    try {
      new vm.Script(entry.body.toString('utf8'), { filename: rel });
    } catch (e) {
      throw new Error(`${rel} JavaScript 語法編譯失敗：${e.message}`);
    }
  }

  return info;
}

function cleanElectronCacheSafe() {
  try {
    const engine = require(path.join(L10N_DIR, 'localization_engine.js'));
    if (typeof engine.cleanElectronCache === 'function') {
      engine.cleanElectronCache();
    }
  } catch (err) {
    console.warn(`[提示] 清理 Electron 快取略過：${err.message}`);
  }
}

function checkLocalSourceSyntax() {
  const files = [
    path.join(PROJECT_ROOT, 'src', 'asar-utils.js'),
    path.join(PROJECT_ROOT, 'src', 'quota-parser.js'),
    path.join(PROJECT_ROOT, 'src', 'model-advisor.js'),
    path.join(PROJECT_ROOT, 'src', 'usage-recovery.js'),
    path.join(PROJECT_ROOT, 'src', 'quota-ledger.js'),
    path.join(PROJECT_ROOT, 'src', 'conversation-usage.js'),
    path.join(PROJECT_ROOT, 'src', 'quota-monitor-main.js'),
    path.join(PROJECT_ROOT, 'src', 'quota-monitor-renderer.js'),
    path.join(PROJECT_ROOT, 'src', 'installer.js')
  ];
  for (const f of files) {
    const code = fs.readFileSync(f, 'utf8');
    new vm.Script(code, { filename: path.basename(f) });
    console.log(`[OK] 語法通過：${path.relative(PROJECT_ROOT, f)}`);
  }
}

function runRecoverUsage() {
  const realStateDir = getLocalStateDir();
  const res = usageRecovery.recoverAndSyncAllUsageHistory({
    stateDir: realStateDir,
    projectArchivePath: PROJECT_USAGE_ARCHIVE,
    persist: true
  });
  console.log('==========================================================');
  console.log(' Antigravity 詳細用量歷史紀錄搶救與雙重永久封存');
  console.log('==========================================================');
  console.log(`同步前筆數    ：${res.beforeCount} 個對話`);
  console.log(`同步後總筆數  ：${res.afterCount} 個對話（含 ${res.withTokensCount} 個有 Token 紀錄）`);
  console.log(`SQLite DB 掃描：${res.sqliteScanned} 個對話資料庫`);
  console.log(`累計呼叫次數  ：${res.totalCalls.toLocaleString('zh-TW')} 次`);
  console.log(`累計總 Token  ：${(res.totalTokens / 1e9).toFixed(3)}B`);
  console.log(`本機主快取    ：${res.primaryPath}`);
  console.log(`專案永久封存  ：${res.projectArchivePath}`);
  console.log('==========================================================');
  return res;
}

function runStatus(args) {
  const inst = findAntigravityInstallation(args.asarPath);
  const info = inspectAsar(inst.asarPath);
  const watchers = detectLegacyWatchers();
  const cacheSnapshot = usageRecovery.loadResilientCache(getLocalStateDir(), PROJECT_USAGE_ARCHIVE);
  const savedConvCount = Object.keys(cacheSnapshot.entries || {}).length;
  console.log('==========================================================');
  console.log(` AntigravityQuotaBar (v${TOOL_VERSION}) 狀態檢查 / Status Check`);
  console.log('==========================================================');
  console.log(`工具版本 (Tool Version)    ：v${TOOL_VERSION}（雙向智慧模型建議 + BYOK API / Smart Advisor + API）`);
  console.log(`安裝路徑 (Install Path)    ：${inst.asarPath}`);
  console.log(`Antigravity 版本 (Version) ：v${info.version || '未知 / Unknown'}`);
  console.log(`目前檔案狀態 (Status)      ：${info.isClean ? '官方英文原版 / Stock English' : '已套用自訂補丁 / Patched'}`);
  console.log(`台灣繁體中文化 (TW L10N)   ：${info.hasTw ? '已啟用 / Enabled' : '未套用 / Not Applied'}`);
  console.log(`右上角用量監控 (Quota Bar) ：${info.hasQuotaBar ? '已啟用 / Enabled' : '未套用 / Not Applied'}`);
  console.log(`永久封存紀錄數 (Archived)  ：${savedConvCount} 個歷史對話 / conversations`);
  console.log(`舊版殘留 (Legacy Meter)    ：${info.hasLegacyContextViewer ? '偵測到殘留 / Detected (will clean)' : '無 / None'}`);
  console.log(`衝突背景排程 (Watchers)    ：${watchers.length ? watchers.join(', ') + '（建議移除 / Recommend removing）' : '無 / None'}`);
  console.log(`目前 SHA-256               ：${sha256File(inst.asarPath).slice(0, 16)}...`);
  console.log('==========================================================');
  return { inst, info, watchers, savedConvCount };
}

function runRepair(args) {
  const isDryRun = args.mode === 'dry-run';
  const realInst = findAntigravityInstallation(args.asarPath);
  const realStateDir = getLocalStateDir();

  let dryRoot = null;
  let targetAsar = realInst.asarPath;
  let stateDir = realStateDir;

  if (isDryRun) {
    dryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quotabar-dry-'));
    const dryResDir = path.join(dryRoot, 'resources');
    stateDir = path.join(dryRoot, 'state');
    fs.mkdirSync(dryResDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    targetAsar = path.join(dryResDir, 'app.asar');
    const cleanReal = findCleanBaseAsar(realInst.asarPath, realStateDir);
    fs.copyFileSync(cleanReal.path, targetAsar);
    console.log(`[乾跑模式] 完全隔離於暫存目錄：${dryRoot}`);
  }

  const targetResDir = path.dirname(targetAsar);
  const watchers = isDryRun ? [] : detectLegacyWatchers();
  if (watchers.length > 0) {
    if (args.cleanOldWatcher) {
      const removed = removeLegacyWatchers(watchers);
      console.log(`[清理] 已移除衝突的舊版背景排程：${removed.join(', ') || '無（可能需要系統管理員權限）'}`);
    } else {
      console.warn(`[警告] 偵測到舊版背景守護排程 (${watchers.join(', ')})，每 5 分鐘會覆寫 app.asar 導致小工具消失！可加上 --clean-old-watcher 自動移除。`);
    }
  }

  if (!isDryRun && isAntigravityRunning()) {
    if (args.noKill) {
      throw new Error('偵測到 Antigravity.exe 正在執行，請先完全關閉 Antigravity 後再執行修復。');
    }
    closeAntigravityProcesses();
  }

  // 更新前自動保護並同步所有歷史詳細用量（SQLite DB + 本機快取 + 專案永久封存檔，單調合併永不遺失）
  if (!isDryRun) {
    try {
      const rec = usageRecovery.recoverAndSyncAllUsageHistory({
        stateDir: realStateDir,
        projectArchivePath: PROJECT_USAGE_ARCHIVE,
        persist: true
      });
      // 同步永久備份各對話配額 % 扣除帳本
      usageRecovery.writeArchiveConfig(realStateDir, {
        projectArchivePath: PROJECT_USAGE_ARCHIVE,
        projectLedgerArchivePath: PROJECT_LEDGER_ARCHIVE
      });
      const syncedLedger = quotaLedger.loadResilientLedger(realStateDir, PROJECT_LEDGER_ARCHIVE);
      if (Object.keys(syncedLedger.conversations || {}).length > 0 || syncedLedger.lastSnapshot) {
        quotaLedger.saveResilientLedger(realStateDir, syncedLedger, PROJECT_LEDGER_ARCHIVE);
      }
      console.log(
        `[保護] 已同步永久保存 ${rec.afterCount} 個歷史對話用量（含 ${rec.withTokensCount} 筆有 Token 紀錄，累計 ${(rec.totalTokens / 1e9).toFixed(2)}B Token，更新不遺失）。`
      );
    } catch (recErr) {
      console.warn(`[提示] 歷史用量預先同步略過：${recErr.message}`);
    }
  }

  console.log(`[1/5] 定位乾淨官方英文基準 app.asar...`);
  const cleanBase = findCleanBaseAsar(targetAsar, stateDir);
  console.log(`      找到乾淨基準 (v${cleanBase.version})：${cleanBase.label}`);

  // 確保雙重備份（專案 backups/、LOCALAPPDATA/backups/、以及 resources/app.asar.bak）
  const officialBakName = `app.asar.official_v${cleanBase.version}.bak`;
  const localBakDir = path.join(stateDir, 'backups');
  fs.mkdirSync(localBakDir, { recursive: true });
  const localOfficialBak = path.join(localBakDir, officialBakName);
  if (!fs.existsSync(localOfficialBak)) {
    fs.copyFileSync(cleanBase.path, localOfficialBak);
  }
  if (!isDryRun) {
    fs.mkdirSync(PROJECT_BACKUPS_DIR, { recursive: true });
    const projOfficialBak = path.join(PROJECT_BACKUPS_DIR, officialBakName);
    if (!fs.existsSync(projOfficialBak)) {
      fs.copyFileSync(cleanBase.path, projOfficialBak);
    }
    const hostBak = path.join(targetResDir, 'app.asar.bak');
    const hostBakInfo = inspectAsar(hostBak);
    if (!hostBakInfo.valid || !hostBakInfo.isClean || hostBakInfo.version !== cleanBase.version) {
      fs.copyFileSync(cleanBase.path, hostBak);
    }
  }

  // 緊急回滾快照
  const snapshotDir = path.join(stateDir, 'backups', 'snapshots');
  fs.mkdirSync(snapshotDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const emergencySnapshot = path.join(snapshotDir, `pre-repair-v${cleanBase.version}-${stamp}.asar`);
  fs.copyFileSync(targetAsar, emergencySnapshot);

  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quotabar-stage-'));
  const stageResDir = path.join(stageRoot, 'resources');
  fs.mkdirSync(stageResDir, { recursive: true });

  try {
    // 階段一：於暫存區套用台灣繁體中文化（若指定 --no-l10n 則保留官方英文介面）
    const stageTwAsar = path.join(stageResDir, 'app.asar');
    fs.copyFileSync(cleanBase.path, stageTwAsar);
    if (args.noL10n) {
      console.log('[2/5] 預設模式：保留 Antigravity 官方原生介面（不套用自訂中文化）...');
    } else {
      console.log('[2/5] 選用模式 (--with-l10n)：正在套用舊版自訂台灣繁體中文化...');
      runL10nTwPatch(stageResDir);
    }

    // 階段二：疊加注入右上角零耗費模型用量監控模組
    console.log('[3/5] 正在注入右上角零耗費模型用量監控小工具...');
    const stageFinalAsar = path.join(stageResDir, 'app.final.asar');
    const addMap = new Map([
      ['dist/quota-monitor-parser.js', fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'quota-parser.js'))],
      ['dist/quota-monitor-advisor.js', fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'model-advisor.js'))],
      ['dist/quota-monitor-usage-recovery.js', fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'usage-recovery.js'))],
      ['dist/quota-monitor-ledger.js', fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'quota-ledger.js'))],
      ['dist/quota-monitor-usage.js', fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'conversation-usage.js'))],
      ['dist/quota-monitor-main.js', fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'quota-monitor-main.js'))],
      ['dist/quota-monitor-renderer.js', fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'quota-monitor-renderer.js'))]
    ]);
    const modifyMap = new Map([
      ['dist/preload.js', injectQuotaIntoPreload],
      ['dist/utils.js', injectQuotaIntoUtils]
    ]);
    patchAndInjectAsar(stageTwAsar, stageFinalAsar, modifyMap, addMap);

    // 階段三：嚴格語法與完整性驗證
    console.log('[4/5] 正在執行 JavaScript 語法編譯檢查與 ASAR 完整性驗證...');
    const finalInfo = verifyFinalAsar(stageFinalAsar, { expectL10n: !args.noL10n });

    // 階段四：原子替換目標 app.asar
    console.log('[5/5] 正在安全寫入目標 app.asar...');
    const tmpWrite = path.join(targetResDir, `app.asar.qb_tmp_${Date.now()}`);
    fs.copyFileSync(stageFinalAsar, tmpWrite);
    fs.renameSync(tmpWrite, targetAsar);

    if (!isDryRun) {
      cleanElectronCacheSafe();
    }

    const finalSha = sha256File(targetAsar);
    console.log('');
    console.log('==========================================================');
    console.log(isDryRun
      ? '[成功] 隔離乾跑測試全數通過！'
      : (args.noL10n
        ? '[成功] Antigravity 右上角用量監控 ＋ 智慧模型建議 套用完成（保留英文介面）！'
        : '[成功] Antigravity 台灣繁體中文化 ＋ 右上角用量監控 修復完成！'));
    console.log(`- Antigravity 版本：v${finalInfo.version}`);
    console.log(`- 目標 ASAR       ：${targetAsar}`);
    console.log(`- ASAR SHA-256    ：${finalSha.slice(0, 16)}...`);
    console.log(`- 工具版本        ：v${TOOL_VERSION}（唯讀零耗費模式）`);
    console.log(`- 官方原版備份    ：${localOfficialBak}`);
    console.log('==========================================================');

    if (!isDryRun && args.relaunch && fs.existsSync(realInst.exePath)) {
      console.log('[啟動] 正在重新開啟 Antigravity...');
      const child = childProcess.spawn(realInst.exePath, [], {
        detached: true,
        stdio: 'ignore'
      });
      child.unref();
    }

    return { ok: true, version: finalInfo.version, sha256: finalSha, targetAsar };
  } catch (err) {
    console.error(`\n[錯誤] 修復失敗：${err.message}`);
    try {
      if (fs.existsSync(emergencySnapshot)) {
        const rbTmp = path.join(targetResDir, `app.asar.rb_${Date.now()}`);
        fs.copyFileSync(emergencySnapshot, rbTmp);
        fs.renameSync(rbTmp, targetAsar);
        console.error(`[已回滾] 已自動還原 app.asar 至修復前狀態。`);
      }
    } catch (rbErr) {
      console.error(`[嚴重] 自動回滾失敗：${rbErr.message}，緊急快照位於：${emergencySnapshot}`);
    }
    throw err;
  } finally {
    try { fs.rmSync(stageRoot, { recursive: true, force: true }); } catch { }
    if (isDryRun && dryRoot && !args.keepDryRun) {
      try { fs.rmSync(dryRoot, { recursive: true, force: true }); } catch { }
    }
  }
}

function runRestore(args) {
  const inst = findAntigravityInstallation(args.asarPath);
  const stateDir = getLocalStateDir();
  if (isAntigravityRunning()) {
    if (args.noKill) {
      throw new Error('偵測到 Antigravity.exe 正在執行，請先完全關閉 Antigravity 後再還原。');
    }
    closeAntigravityProcesses();
  }

  const cleanBase = findCleanBaseAsar(inst.asarPath, stateDir);
  if (path.resolve(cleanBase.path) === path.resolve(inst.asarPath)) {
    console.log(`[資訊] 目前 app.asar (v${cleanBase.version}) 已經是乾淨官方英文原版，無須還原。`);
    return { ok: true, version: cleanBase.version, alreadyClean: true };
  }

  const tmp = path.join(inst.resDir, `app.asar.restore_${Date.now()}`);
  fs.copyFileSync(cleanBase.path, tmp);
  fs.renameSync(tmp, inst.asarPath);
  cleanElectronCacheSafe();

  console.log('==========================================================');
  console.log(`[成功] 已還原為官方英文原版 Antigravity (v${cleanBase.version})！`);
  console.log(`- 來源備份：${cleanBase.path}`);
  console.log(`- SHA-256 ：${sha256File(inst.asarPath).slice(0, 16)}...`);
  console.log('==========================================================');
  return { ok: true, version: cleanBase.version };
}

function printHelp() {
  console.log([
    `AntigravityQuotaBar v${TOOL_VERSION} — 雙向智慧模型建議 ＋ 右上角零耗費用量監控（中文化改為選用）`,
    '',
    '用法：node src/installer.js [選項]',
    '  --repair             預設安裝：智慧模型建議 ＋ 用量監控（保留官方原生介面）',
    '  --with-l10n          選用：額外套用舊版自訂台灣繁體中文化',
    '  --no-l10n            明確保留官方原生介面（預設行為，向下相容）',
    '  --restore            還原回官方原版 app.asar',
    '  --status             唯讀檢視目前安裝與補丁狀態',
    '  --dry-run            隔離乾跑測試（絕不修改真實 Antigravity）',
    '  --check-syntax       檢查本工具所有腳本語法',
    '  --recover-usage      離線掃描搶救並雙重封存所有歷史詳細用量紀錄',
    '  --relaunch           修復完成後自動重新啟動 Antigravity',
    '  --clean-old-watcher  一併移除衝突的舊版 AntigravityAutoLocalize 排程',
    '  --no-kill            不自動關閉執行中的 Antigravity',
    '  --asar <path>        手動指定 app.asar 路徑'
  ].join('\n'));
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (args.logPath) attachLogFile(args.logPath);
  try {
    if (args.mode === 'help') printHelp();
    else if (args.mode === 'check-syntax') checkLocalSourceSyntax();
    else if (args.mode === 'recover-usage') runRecoverUsage();
    else if (args.mode === 'status') runStatus(args);
    else if (args.mode === 'restore') runRestore(args);
    else runRepair(args);
  } catch (err) {
    console.error(`\n[失敗] ${err && err.message ? err.message : err}`);
    process.exit(1);
  }
}

module.exports = {
  TAGS,
  TOOL_VERSION,
  inspectAsar,
  findAntigravityInstallation,
  findCleanBaseAsar,
  injectQuotaIntoPreload,
  injectQuotaIntoUtils,
  verifyFinalAsar,
  runStatus,
  runRepair,
  runRestore,
  runRecoverUsage,
  checkLocalSourceSyntax
};
