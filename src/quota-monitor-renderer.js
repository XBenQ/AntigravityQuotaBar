'use strict';

/**
 * AntigravityQuotaBar — 右上角工具列零耗費模型用量監控 UI + 詳細對話花費統計視窗
 * 運行於 Antigravity 主介面 Main World，採 Shadow DOM 完全隔離樣式。
 *
 * 雙軌零配額消耗機制：
 * 1. 被動攔截：監聽 Antigravity 前端原本就會發出的 GetUserStatus / RetrieveUserQuotaSummary 回應（0 額外請求）
 * 2. 低頻 / 按需唯讀查詢：透過 Electron Preload IPC 呼叫主行程唯讀狀態端點（0 LLM 呼叫、0 Token 消耗）
 * 3. 左上角「詳細資料」按鈕：按需唯讀讀取各對話 GeneratorMetadata（含增量快取，平時 0 背景掃描）
 */

(function () {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.__AGY_QUOTA_BAR_BOOTSTRAPPED__) return;
  window.__AGY_QUOTA_BAR_BOOTSTRAPPED__ = true;

  const parser = window.__AGY_QUOTA_PARSER__;
  const advisor = window.__AGY_MODEL_ADVISOR__ || null;
  if (!parser) return;

  const HOST_ID = 'agy-quota-bar-host';
  const POPOVER_ID = 'agy-quota-bar-popover';
  const STYLE_FIX_ID = 'agy-quota-bar-host-fix';
  const SETTINGS_API_HOST_ID = 'agy-quota-settings-api-host';
  const AI_STUDIO_USAGE_URL = 'https://aistudio.google.com/usage';
  const GCP_BILLING_URL = 'https://console.cloud.google.com/billing';

  const state = {
    prefs: {
      autoRefreshMinutes: 5,
      syncAfterTurn: true,
      displayMode: 'compact',
      windowMode: 'auto',
      pinnedPoolKey: 'auto',
      detailRange: 'all',
      preSendAdvice: true,
      apiKeyMode: 'auto',
      apiBadgeMetric: 'today_cost',
      apiKeyDetected: false,
      apiBillingStartMs: 0,
      uiLanguage: 'auto'
    },
    meta: {
      toolVersion: '2.0.0',
      hostVersion: '',
      l10nEnabled: false,
      zeroCostMode: true
    },
    rawUserStatus: null,
    rawQuotaSummary: null,
    snapshot: null,
    lastSource: 'init',
    lastError: null,
    loading: false,
    panelOpen: false,
    // Gemini API 金鑰（BYOK）偵測狀態
    apiKeyLiveDetected: null,
    apiKeySuffix: '',
    // 詳細統計視窗狀態
    detailOpen: false,
    gateOpen: false,
    gateResolve: null,
    gateOptions: [],
    gateKeepUntil: {},
    bypassGateUntil: 0,
    lastNotifiedCascadeId: '',
    overlayActive: false,
    detailLoading: false,
    detailPreloading: false,
    lastDetailLoadedAtMs: 0,
    detailError: null,
    detailReport: null,
    detailTab: 'conversations', // 'conversations' | 'models' | 'advice'
    detailRange: 'all',         // 'today' | '7d' | '30d' | 'all'
    detailSort: 'recent',       // 'recent' | 'tokens' | 'cost' | 'calls'
    detailQuery: '',
    adviceShowOptimal: false,
    expandedConvIds: new Set(),

    activeModelHint: '',
    isLightTheme: false,
    mountMode: 'fixed',
    autoTimer: null,
    mountTimer: null,
    turnSyncTimer: null,
    turnFollowupTimer: null
  };

  // ============================================================================
  // 1. 被動監聽（0 額外請求、0 配額消耗）：從 Antigravity 原本的 RPC 回應順手取樣
  // ============================================================================
  function installPassiveFetchObserver() {
    if (window.__AGY_QUOTA_BAR_FETCH_HOOKED__) return;
    if (typeof window.fetch !== 'function') return;
    window.__AGY_QUOTA_BAR_FETCH_HOOKED__ = true;

    const origFetch = window.fetch.bind(window);
    window.fetch = function (...args) {
      const req = args[0];
      let url = '';
      try {
        url = typeof req === 'string' ? req : (req && typeof req.url === 'string' ? req.url : '');
      } catch { }

      const isUserStatus = /\/LanguageServerService\/GetUserStatus(?:$|\?)/i.test(url);
      const isQuotaSummary = /\/LanguageServerService\/RetrieveUserQuotaSummary(?:$|\?)/i.test(url);
      const isSendTurn = /\/LanguageServerService\/(?:SendUserCascadeMessage|StartCascade)(?:$|\?)/i.test(url);

      if (
        isSendTurn &&
        Date.now() > state.bypassGateUntil &&
        state.prefs.preSendAdvice !== false &&
        advisor &&
        typeof advisor.analyzePreSendRecommendation === 'function'
      ) {
        return gatedSend(args, origFetch);
      }

      const promise = origFetch(...args);

      if (isUserStatus || isQuotaSummary) {
        promise.then(res => {
          try {
            if (!res || !res.ok) return;
            const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
            if (!ct.includes('json')) return;
            res.clone().json().then(data => {
              if (!data || typeof data !== 'object') return;
              if (isUserStatus) state.rawUserStatus = data;
              if (isQuotaSummary) state.rawQuotaSummary = data;
              rebuildFromPassiveData();
            }).catch(() => { });
          } catch { }
        }).catch(() => { });
      } else if (isSendTurn) {
        promise.then(() => {
          schedulePostTurnReadOnlySync();
        }).catch(() => { });
      }

      return promise;
    };
  }

  // ============================================================================
  // 1b. 送出前省量檢查：攽截 SendUserCascadeMessage，太浪費時先建議改用模型，確認後才真正送出
  //     全程純本機判斷（零 LLM 呼叫）；任何解析失敗一律「失效開放」直接照原樣送出，絕不阻擋使用者。
  // ============================================================================
  async function readSendBody(args) {
    const req = args[0];
    const init = args[1];
    if (typeof req === 'string' || (typeof URL !== 'undefined' && req instanceof URL)) {
      if (init && typeof init.body === 'string') return { kind: 'init', text: init.body };
      return null;
    }
    if (req && typeof req.clone === 'function' && typeof req.text === 'function') {
      const ct = String(req.headers?.get?.('content-type') || '').toLowerCase();
      if (ct && !ct.includes('json')) return null;
      return { kind: 'request', text: await req.clone().text() };
    }
    return null;
  }

  function buildSendArgs(args, info, newText) {
    if (info.kind === 'init') {
      return [args[0], { ...(args[1] || {}), body: newText }];
    }
    return [new Request(args[0], { body: newText }), ...args.slice(1)];
  }

  async function gatedSend(args, origFetch) {
    let finalArgs = args;
    try {
      const info = await readSendBody(args);
      if (info && info.text) {
        let bodyObj = null;
        try { bodyObj = JSON.parse(info.text); } catch { bodyObj = null; }
        if (bodyObj && typeof bodyObj === 'object') {
          const idMap = advisor.buildModelIdMap(state.rawUserStatus);
          const req = advisor.extractSendRequestInfo(bodyObj, idMap);
          const label = req.currentLabel || state.activeModelHint || '';
          const keepKey = `${req.cascadeId}|${label}`;
          const keepUntil = state.gateKeepUntil[keepKey] || 0;

          if (req.promptText && label && Date.now() > keepUntil && !state.gateOpen) {
            const spec = advisor.parseModelSpec(label);
            const modelEntry = (state.snapshot?.models || []).find(m => m.productLabel === spec.baseModel);
            const conv = (state.detailReport?.conversations || []).find(c => c.cascadeId === req.cascadeId) || null;
            const advice = advisor.analyzePreSendRecommendation({
              promptText: req.promptText,
              currentLabel: label,
              liveModels: state.snapshot?.models || [],
              remainingFraction: typeof modelEntry?.remainingFraction === 'number' ? modelEntry.remainingFraction : null,
              conversationStats: conv,
              apiMode: isApiKeyDisplayActive()
            });

            if (advice && advice.shouldPrompt) {
              const primaryTarget = advisor.resolveRecommendedModelId(idMap, advice.recommendedBaseModel, advice.recommendedEffort);
              const canSwitch = Boolean(req.currentModelId && primaryTarget && primaryTarget.id !== req.currentModelId);
              const gateChoice = await showSendGate(advice, canSwitch, primaryTarget?.label || advice.recommendedLabel);
              const act = typeof gateChoice === 'object' && gateChoice ? gateChoice.action : gateChoice;

              if (act === 'cancel') {
                throw new DOMException('已取消送出（模型建議）', 'AbortError');
              }
              if (act === 'switch' && canSwitch) {
                const opt = (typeof gateChoice === 'object' && gateChoice?.option) || null;
                const chosenTarget = opt
                  ? (advisor.resolveRecommendedModelId(idMap, opt.baseModel, opt.effort) || primaryTarget)
                  : primaryTarget;
                const rewritten = advisor.rewriteModelInBody(bodyObj, req.currentModelId, chosenTarget.id);
                if (rewritten.replaced > 0) {
                  finalArgs = buildSendArgs(args, info, JSON.stringify(rewritten.body));
                  // 同步於背景非同步通知對話框模型選單跳轉至建議模型（讓畫面左下角按鈕與實際發送模型一致）
                  try {
                    const comp = document.querySelector('.surface-composer') || document.querySelector('[data-testid="composer"]') || null;
                    const syncBase = opt?.baseModel || advice.recommendedBaseModel || chosenTarget.label;
                    const syncEffort = opt?.effort || advice.recommendedEffort || '';
                    switchHostModelViaDom(comp, syncBase, syncEffort).catch(() => {});
                  } catch { }
                }
              } else if (act === 'keep') {
                state.gateKeepUntil[keepKey] = Date.now() + 30 * 60 * 1000;
              }
            }
          }
        }
      }
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      finalArgs = args; // 失效開放：任何异常皆照原樣送出
    }

    const promise = origFetch(...finalArgs);
    promise.then(() => { schedulePostTurnReadOnlySync(); }).catch(() => { });
    return promise;
  }

  function rebuildFromPassiveData() {
    if (!state.rawUserStatus && !state.rawQuotaSummary) return;
    try {
      const snap = parser.buildQuotaSnapshot({
        userStatusRes: state.rawUserStatus,
        quotaSummaryRes: state.rawQuotaSummary,
        nowMs: Date.now()
      });
      if (snap && snap.ok) {
        state.snapshot = snap;
        state.lastSource = 'passive';
        state.lastError = null;
        if (snap.plan?.isUsingLocalGeminiApiKey === true && (state.prefs.apiKeyMode || 'auto') === 'auto') {
          markApiKeyAutoDetected(true);
        }
        renderAll();
      }
    } catch { }
  }

  function schedulePostTurnReadOnlySync() {
    if (!state.prefs.syncAfterTurn) return;
    if (state.turnSyncTimer) clearTimeout(state.turnSyncTimer);
    if (state.turnFollowupTimer) clearTimeout(state.turnFollowupTimer);
    // 第一次在送出後 6 秒檢查（短回覆很快結束），第二次監測回應完成後再補抓一次精準的從幾%扣到幾%
    state.turnSyncTimer = setTimeout(() => {
      state.turnSyncTimer = null;
      if (document.hidden) return;
      refreshSnapshot({ force: false, trigger: 'post_turn' });
    }, 6000);
    let checks = 0;
    const pollUntilIdle = () => {
      checks += 1;
      const stopBtn = document.querySelector('.surface-composer button[data-testid="stop-button"], button[data-testid="stop-button"]');
      if (stopBtn && checks < 20) {
        state.turnFollowupTimer = setTimeout(pollUntilIdle, 5000);
        return;
      }
      state.turnFollowupTimer = setTimeout(() => {
        state.turnFollowupTimer = null;
        if (document.hidden) return;
        refreshSnapshot({ force: false, trigger: 'post_turn_idle' });
        loadConversationUsage({ force: false, silent: true, trigger: 'post_turn_idle' });
      }, 3000);
    };
    state.turnFollowupTimer = setTimeout(pollUntilIdle, 18000);
  }

  function extractCurrentCascadeIdFromLocation() {
    try {
      const full = `${window.location.pathname || ''} ${window.location.search || ''} ${window.location.hash || ''}`;
      const m = full.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      return m ? m[0].toLowerCase() : '';
    } catch {
      return '';
    }
  }

  function notifyMainTurnActivity(eventKind = 'active', composerEl = null) {
    try {
      const api = window.agyQuotaMonitor;
      if (!api || typeof api.notifyTurnActivity !== 'function') return;
      const cascadeId = extractCurrentCascadeIdFromLocation();
      const modelLabel = detectActiveModelSpecFromDom(composerEl) || state.activeModelHint || '';
      if (eventKind === 'active' && (!cascadeId || cascadeId === state.lastNotifiedCascadeId)) return;
      if (cascadeId) state.lastNotifiedCascadeId = cascadeId;
      Promise.resolve(api.notifyTurnActivity({ cascadeId, modelLabel, event: eventKind })).catch(() => { });
    } catch { }
  }

  // ============================================================================
  // 1c. 送出前省量檢查（Capture 階段 DOM 攔截 ＋ 宿主原生模型選單切換，完全相容 Protobuf）
  // ============================================================================
  function findComposerContainer(targetEl) {
    if (targetEl && typeof targetEl.closest === 'function') {
      const c = targetEl.closest('.surface-composer, [data-testid="composer"], form');
      if (c) return c;
    }
    return document.querySelector('.surface-composer') || document.querySelector('[data-testid="composer"]') || null;
  }

  function readComposerPromptText(composerEl, fallbackTarget = null) {
    const scope = composerEl || document;
    const editor =
      scope.querySelector?.('[data-lexical-editor="true"][contenteditable="true"]') ||
      scope.querySelector?.('[contenteditable="true"]') ||
      scope.querySelector?.('textarea') ||
      (fallbackTarget && (fallbackTarget.isContentEditable || fallbackTarget.tagName === 'TEXTAREA') ? fallbackTarget : null);
    if (!editor) return '';
    if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
      return String(editor.value || '').trim();
    }
    return String(editor.innerText || editor.textContent || '').replace(/\u200B/g, '').trim();
  }

  function hasOpenAutocompletePopup() {
    try {
      const popups = document.querySelectorAll('[role="listbox"], [role="menu"], [data-testid*="autocomplete" i], [data-testid*="typeahead" i]');
      for (const el of popups) {
        if (el.closest(`#${HOST_ID}, #${POPOVER_ID}`)) continue;
        const r = el.getBoundingClientRect?.();
        if (r && r.width > 0 && r.height > 0) return true;
      }
    } catch { }
    return false;
  }

  const EFFORT_RANK_MAP = Object.freeze({
    none: 0,
    low: 1,
    medium: 2,
    high: 3,
    xhigh: 4,
    max: 5
  });

  function resolveUiLang() {
    const pref = state.prefs?.uiLanguage || 'auto';
    if (pref === 'en' || pref === 'zh-TW') return pref;
    try {
      const docLang = String(document.documentElement?.lang || '').toLowerCase();
      if (docLang.startsWith('zh')) return 'zh-TW';
      if (docLang.startsWith('en')) return 'en';
      const navLang = String(navigator?.language || '').toLowerCase();
      if (navLang.startsWith('zh')) return 'zh-TW';
      return 'en';
    } catch {
      return 'zh-TW';
    }
  }

  function tr(zh, en) {
    return resolveUiLang() === 'en' ? en : zh;
  }

  function canonicalEffortKey(raw) {
    const s = String(raw || '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
    if (!s || s === 'standard' || /^(標準|标准)$/.test(s)) return '';
    // 先匹配英文關鍵字，再匹配原生繁中／簡中思考強度詞
    if (/\bextra\s*high\b|\bxhigh\b|\bx\s*high\b|\bextra\b/i.test(s) || /(極高|超高|特高|额外高|極限|最大思考)/.test(s)) return 'xhigh';
    if (/\bhigh\b|\bthinking\b/i.test(s) || /(?:^|[\s(（·])(高|高度|深度|深度思考)(?:$|[\s)）])/.test(s)) return 'high';
    if (/\bmedium\b|\bmed\b/i.test(s) || /(?:^|[\s(（·])(中|中等|適中|普通|一般)(?:$|[\s)）])/.test(s)) return 'medium';
    if (/\blow\b|\bfast\b|\bminimal\b/i.test(s) || /(?:^|[\s(（·])(低|低度|快速|精簡|輕量)(?:$|[\s)）])/.test(s)) return 'low';
    if (/\bmax\b/i.test(s) || /(?:^|[\s(（·])(最大|最高)(?:$|[\s)）])/.test(s)) return 'max';
    if (/\bnone\b|\boff\b/i.test(s) || /(?:^|[\s(（·])(無|关闭|關閉|不思考)(?:$|[\s)）])/.test(s)) return 'none';
    return '';
  }

  function extractEffortFromText(text) {
    const k = canonicalEffortKey(text);
    if (k === 'xhigh') return 'XHigh';
    if (k === 'high') return 'High';
    if (k === 'medium') return 'Medium';
    if (k === 'low') return 'Low';
    if (k === 'max') return 'Max';
    if (k === 'none') return 'None';
    return '';
  }

  function findModelTriggerEl(composerEl = null) {
    const inComp = composerEl?.querySelector?.('[data-testid="model-selector-trigger"]');
    if (inComp) return inComp;
    const all = Array.from(document.querySelectorAll('[data-testid="model-selector-trigger"]'));
    for (const el of all) {
      if (el.closest(`#${HOST_ID}, #${POPOVER_ID}`)) continue;
      const r = el.getBoundingClientRect?.();
      if (r && r.width > 0 && r.height > 0) return el;
    }
    return null;
  }

  function detectActiveModelSpecFromDom(composerEl = null) {
    try {
      const trigger = findModelTriggerEl(composerEl);
      const known = Array.isArray(state.snapshot?.models)
        ? state.snapshot.models.slice().sort((a, b) => b.productLabel.length - a.productLabel.length)
        : [];

      const parseTrigger = (el) => {
        if (!el) return '';
        const effortNode = el.querySelector?.('[data-testid="model-selector-effort-option"], [data-effort]');
        const explicitEffort = extractEffortFromText(
          effortNode?.getAttribute?.('data-effort') || effortNode?.textContent || ''
        );
        // Antigravity v2.41+ Base UI trigger 直接提供精準 data-model-label（如 "Gemini 4 Neon Extra"）
        const dataLabel = String(el.getAttribute?.('data-model-label') || '').replace(/\s*·\s*[^·]+$/, '').trim();
        const labelNode = el.querySelector?.('[data-testid="model-selector-trigger-label"]');
        const labelText = String(labelNode?.innerText || labelNode?.textContent || el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        const aria = String(el.getAttribute?.('aria-label') || '');
        const primary = dataLabel || labelText || aria;
        if (!primary) return '';

        const effort = explicitEffort || extractEffortFromText(primary) || extractEffortFromText(labelText);
        const normPrimary = parser.normalizeLookup(primary);

        for (const m of known) {
          const normProd = parser.normalizeLookup(m.productLabel);
          if (normProd && normPrimary.includes(normProd)) {
            return effort ? `${m.productLabel} (${effort})` : m.productLabel;
          }
        }
        // 若尚未載入 snapshot 或使用 API 模型名稱，仍從文字解析常見系列名
        const fallbackMatch = primary.match(/(Gemini\s*[\d.]+\s*(?:Neon|Carbon|Hydrogen|Argon|Pro(?:\s*Preview)?|Flash(?:\s*Lite)?|Ultra)|Claude\s*(?:Opus|Sonnet|Haiku)\s*[\d.]+|GPT-OSS(?:\s*\d+[A-Z]*)?|Orchestrator)/i);
        if (fallbackMatch) {
          const base = fallbackMatch[1].replace(/\s+/g, ' ').trim();
          return effort ? `${base} (${effort})` : base;
        }
        return '';
      };

      const fromTrigger = parseTrigger(trigger);
      if (fromTrigger) return fromTrigger;

      // 退回原本通用模型選擇器掃描
      const base = detectActiveModelFromDom();
      return base || '';
    } catch {
      return '';
    }
  }

  function waitMs(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  function effortMatchesElementText(elText, targetEffort) {
    const want = canonicalEffortKey(targetEffort);
    if (!want) return false;
    const got = canonicalEffortKey(elText);
    if (got) return got === want;
    const t = String(elText || '').replace(/\s+/g, ' ').trim().toLowerCase();
    return Boolean(t && t.includes(want));
  }

  function isElementVisible(el) {
    if (!el || el.closest?.(`#${HOST_ID}, #${POPOVER_ID}`)) return false;
    const r = el.getBoundingClientRect?.();
    return Boolean(r && r.width > 0 && r.height > 0);
  }

  function findVisibleMenuElements(selectors) {
    const out = [];
    for (const el of document.querySelectorAll(selectors)) {
      if (isElementVisible(el)) out.push(el);
    }
    return out;
  }

  function normalizeModelMatchKey(raw) {
    return String(raw || '')
      .replace(/[(（](Low|Medium|High|XHigh|Extra(?:\s*High)?|Thinking|Fast|Minimal|Standard|Max|None|極高|超高|特高|高|中等|中|標準|标准|低|快速|輕量|最大|無)[)）]\s*$/i, '')
      .replace(/\s*·\s*[^·]+$/, '')
      .replace(/\s+(Low|Medium|High|XHigh|Extra(?:\s*High)?|Thinking|Max|None|極高|超高|特高|高|中等|中|標準|标准|低|快速|輕量|最大|無)\s*$/i, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function findVisibleModelPanel() {
    const panels = document.querySelectorAll('[data-testid="model-selector-panel"]');
    for (const p of panels) {
      if (isElementVisible(p)) return p;
    }
    // 備援：舊版或自訂結構下，尋找內含模型列的 [role="menu"] / [role="listbox"]
    const menus = document.querySelectorAll('[role="menu"], [role="listbox"]');
    for (const m of menus) {
      if (!isElementVisible(m)) continue;
      if (m.querySelector('[data-testid="model-selector-effort-group-row"], [data-testid="model-selector-item"], [data-testid="model-selector-orchestrator"]')) {
        return m;
      }
    }
    return null;
  }

  function findVisibleEffortOptionSpans(rowEl = null) {
    // 1. 優先透過 Base UI Menu.SubmenuTrigger 的 aria-controls 精準鎖定此列對應之子選單
    const ctrlId = rowEl?.getAttribute?.('aria-controls');
    if (ctrlId) {
      const popup = document.getElementById(ctrlId);
      if (popup && isElementVisible(popup)) {
        const scoped = Array.from(popup.querySelectorAll('[data-testid="model-selector-effort-option"]'))
          .filter(isElementVisible);
        if (scoped.length > 0) return scoped;
      }
    }
    // 2. 掃描目前掛載並可見的 [data-testid="model-selector-effort-option"]
    return Array.from(document.querySelectorAll('[data-testid="model-selector-effort-option"]'))
      .filter(isElementVisible);
  }

  function getRowDisplayedEffortKey(rowEl) {
    if (!rowEl) return '';
    // Antigravity Base UI effort-group-row 結構：
    // <span data-testid="model-selector-effort-group">Gemini 4 Carbon</span>
    // <span class="shrink-0 opacity-70 text-sm">Medium</span>
    const baseSpan = rowEl.querySelector?.('[data-testid="model-selector-effort-group"]');
    if (baseSpan) {
      let sib = baseSpan.nextElementSibling;
      while (sib) {
        const k = canonicalEffortKey(sib.textContent || '');
        if (k) return k;
        sib = sib.nextElementSibling;
      }
    }
    const baseAttr = String(rowEl.getAttribute?.('data-model-base') || '').trim();
    let txt = String(rowEl.innerText || rowEl.textContent || '').replace(/\s+/g, ' ').trim();
    if (baseAttr && txt.toLowerCase().startsWith(baseAttr.toLowerCase())) {
      txt = txt.slice(baseAttr.length).trim();
    }
    return canonicalEffortKey(txt);
  }

  function findMatchingModelRowInPanel(panel, targetBaseModel) {
    if (!panel) return null;
    const wantNorm = normalizeModelMatchKey(targetBaseModel);
    if (!wantNorm) return null;
    const wantOrchestrator = /\borchestrator\b/i.test(wantNorm);
    const wantKeyword = (wantNorm.match(/\b(neon|carbon|hydrogen|argon|flash|pro|ultra|opus|sonnet|haiku|orchestrator|gpt)\b/i) || [])[1] || '';

    const rows = Array.from(panel.querySelectorAll(
      '[data-testid="model-selector-effort-group-row"], [data-testid="model-selector-item"], [data-testid="model-selector-orchestrator"]'
    )).filter(el => {
      if (!isElementVisible(el)) return false;
      if (el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled') || el.hasAttribute('data-disabled')) return false;
      const tid = el.getAttribute('data-testid') || '';
      if (tid === 'model-selector-plan-locked-item' || tid === 'model-selector-manage-api-key') return false;
      return true;
    });

    const scored = [];
    for (const row of rows) {
      const tid = row.getAttribute('data-testid') || '';
      const isEffortGroup = tid === 'model-selector-effort-group-row';
      const rawBase = row.getAttribute('data-model-base')
        || row.getAttribute('data-model-label')
        || row.querySelector?.('[data-testid="model-selector-effort-group"], [data-testid="model-selector-row-label-text"]')?.textContent
        || row.textContent
        || '';
      const rowNorm = normalizeModelMatchKey(rawBase);
      if (!rowNorm) continue;
      if (!wantOrchestrator && /\borchestrator\b/i.test(rowNorm)) continue;

      let score = 0;
      if (rowNorm === wantNorm) {
        score = 1000;
      } else if (rowNorm.includes(wantNorm) || wantNorm.includes(rowNorm)) {
        score = 700 - Math.abs(rowNorm.length - wantNorm.length);
      } else if (wantKeyword && rowNorm.includes(wantKeyword)) {
        const conflict =
          (wantKeyword === 'carbon' && /\b(neon|hydrogen|argon)\b/.test(rowNorm)) ||
          (wantKeyword === 'hydrogen' && /\b(neon|carbon|argon)\b/.test(rowNorm)) ||
          (wantKeyword === 'neon' && /\b(carbon|hydrogen|argon)\b/.test(rowNorm)) ||
          (wantKeyword === 'argon' && /\b(neon|carbon|hydrogen)\b/.test(rowNorm)) ||
          (wantKeyword === 'flash' && /\b(pro|neon|carbon|hydrogen|argon)\b/.test(rowNorm)) ||
          (wantKeyword === 'pro' && /\b(flash|neon|carbon|hydrogen|argon)\b/.test(rowNorm));
        if (!conflict) score = 300;
      }

      if (score > 0) {
        scored.push({ row, isEffortGroup, rowNorm, rawBase: String(rawBase).trim(), score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored[0] || null;
  }

  function pickBestEffortSpan(spans, wantEffortKey) {
    if (!Array.isArray(spans) || spans.length === 0) return null;
    const parsed = spans.map(span => {
      const attrKey = canonicalEffortKey(span.getAttribute?.('data-effort') || '');
      const textKey = canonicalEffortKey(span.textContent || '');
      const effKey = attrKey || textKey;
      return { span, effKey, rank: EFFORT_RANK_MAP[effKey] ?? 2 };
    });
    const exact = parsed.find(p => p.effKey === wantEffortKey);
    if (exact) return exact;
    const wantRank = EFFORT_RANK_MAP[wantEffortKey] ?? 2;
    parsed.sort((a, b) => {
      const da = Math.abs(a.rank - wantRank);
      const db = Math.abs(b.rank - wantRank);
      if (da !== db) return da - db;
      return a.rank - b.rank;
    });
    return parsed[0];
  }

  function dispatchBaseUiHover(el) {
    if (!el) return;
    try {
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 10, top: 10, width: 120, height: 28 };
      const cx = Math.round(rect.left + rect.width / 2);
      const cy = Math.round(rect.top + rect.height / 2);
      const mouseBase = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: window, relatedTarget: document.body };
      const ptrBase = { ...mouseBase, pointerId: 1, pointerType: 'mouse', isPrimary: true };
      // React 透過 pointerover/mouseover 合成 onPointerEnter/onMouseEnter；Base UI Ytb 同時監聽原生 mouseenter 與 React onMouseMove (restMs: 100)
      el.dispatchEvent(new PointerEvent('pointerover', ptrBase));
      el.dispatchEvent(new PointerEvent('pointerenter', { ...ptrBase, bubbles: false }));
      el.dispatchEvent(new MouseEvent('mouseover', mouseBase));
      el.dispatchEvent(new MouseEvent('mouseenter', { ...mouseBase, bubbles: false }));
      el.dispatchEvent(new PointerEvent('pointermove', { ...ptrBase, clientX: cx + 4, movementX: 4, movementY: 0 }));
      el.dispatchEvent(new MouseEvent('mousemove', { ...mouseBase, clientX: cx + 4, movementX: 4, movementY: 0 }));
    } catch { }
  }

  function dispatchBaseUiTouchOpenSubmenu(el) {
    if (!el) return;
    try {
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 10, top: 10, width: 120, height: 28 };
      const cx = Math.round(rect.left + rect.width / 2);
      const cy = Math.round(rect.top + rect.height / 2);
      // Base UI Menu.SubmenuTrigger (vF with ignoreMouse:true, event:'mousedown') 於 touch pointerdown + mousedown 會直接展開子選單且不觸發 onDesktopClick
      el.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, cancelable: true, clientX: cx, clientY: cy,
        button: 0, buttons: 1, pointerId: 2, pointerType: 'touch', isPrimary: true, view: window
      }));
      el.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true, cancelable: true, clientX: cx, clientY: cy,
        button: 0, buttons: 1, view: window
      }));
    } catch { }
  }

  async function closeAnyOpenModelMenu(trigger) {
    try {
      const panel = findVisibleModelPanel();
      if (!panel) return;
      const menuEl = panel.closest?.('[role="menu"]') || panel;
      menuEl.focus?.();
      const escOpts = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
      menuEl.dispatchEvent(new KeyboardEvent('keydown', escOpts));
      document.dispatchEvent(new KeyboardEvent('keydown', escOpts));
      await waitMs(90);
      if (findVisibleModelPanel() && trigger) {
        trigger.click();
        await waitMs(90);
      }
    } catch { }
  }

  /**
   * 透過 Antigravity 宿主原生 Base UI 模型選單切換至指定模型與思考強度（v1.8.4 實證精準版）
   * 支援：
   * - data-testid="model-selector-trigger" (data-model-label)
   * - data-testid="model-selector-panel"
   * - data-testid="model-selector-effort-group-row" (data-model-base) + 右側子選單 [data-testid="model-selector-effort-option"][data-effort]
   * - data-testid="model-selector-item" / data-testid="model-selector-orchestrator"
   */
  async function switchHostModelViaDom(composerEl, targetBaseModel, targetEffort) {
    const debug = {
      at: Date.now(),
      targetBaseModel: String(targetBaseModel || ''),
      targetEffort: String(targetEffort || ''),
      steps: [],
      ok: false,
      reason: ''
    };
    const finish = (ok, reason) => {
      debug.ok = Boolean(ok);
      debug.reason = reason || (ok ? 'switched' : 'failed');
      try { window.__AGY_LAST_SWITCH_DEBUG__ = debug; } catch { }
      return Boolean(ok);
    };

    const trigger = findModelTriggerEl(composerEl);
    if (!trigger) return finish(false, 'no_trigger');
    if (trigger.getAttribute?.('aria-disabled') === 'true' || trigger.disabled) {
      return finish(false, 'trigger_locked');
    }

    const cleanBase = String(targetBaseModel || '')
      .replace(/\((Low|Medium|High|XHigh|Extra(?:\s*High)?|Thinking|Fast|Minimal|Standard|Max|None)\)\s*$/i, '')
      .trim();
    const wantBaseNorm = normalizeModelMatchKey(cleanBase);
    const wantEffortKey = canonicalEffortKey(targetEffort || extractEffortFromText(targetBaseModel));
    if (!wantBaseNorm) return finish(false, 'empty_target');

    const matchesTriggerTarget = (expectedEffortKey = wantEffortKey) => {
      const curSpec = detectActiveModelSpecFromDom(composerEl);
      const curBaseNorm = normalizeModelMatchKey(curSpec);
      const curEffKey = canonicalEffortKey(curSpec);
      const baseOk = Boolean(curBaseNorm && (curBaseNorm === wantBaseNorm || curBaseNorm.includes(wantBaseNorm) || wantBaseNorm.includes(curBaseNorm)));
      const effOk = !expectedEffortKey || curEffKey === expectedEffortKey;
      return { baseOk, effOk, curSpec, curBaseNorm, curEffKey };
    };

    try {
      // 0. 若觸發鈕目前已是目標模型與目標思考強度，直接回傳成功
      const before = matchesTriggerTarget(wantEffortKey);
      debug.before = before.curSpec;
      if (before.baseOk && before.effOk) {
        return finish(true, 'already_selected');
      }

      // 1. 展開 Base UI 模型選單（先確認是否已開啟；未開則以乾淨原生 click() 展開，避免 mousedown+click 雙重切換）
      let panel = findVisibleModelPanel();
      if (!panel) {
        debug.steps.push('click_trigger_1');
        trigger.click();
        for (let i = 0; i < 8; i++) {
          await waitMs(35);
          panel = findVisibleModelPanel();
          if (panel) break;
        }
      }
      if (!panel) {
        // 備援 1：若先前的殘留 pointerdown 讓 Base UI vF 的 p.current 未清零，第一次 click 僅清零，再點一次即可展開
        debug.steps.push('click_trigger_2');
        trigger.click();
        for (let i = 0; i < 7; i++) {
          await waitMs(35);
          panel = findVisibleModelPanel();
          if (panel) break;
        }
      }
      if (!panel) {
        // 備援 2：發送單純 pointerdown + mousedown（不附加 click）
        debug.steps.push('mousedown_trigger');
        const r = trigger.getBoundingClientRect ? trigger.getBoundingClientRect() : { left: 10, top: 10, width: 20, height: 20 };
        const cx = Math.round(r.left + r.width / 2);
        const cy = Math.round(r.top + r.height / 2);
        trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true, view: window }));
        trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 0, buttons: 1, view: window }));
        for (let i = 0; i < 8; i++) {
          await waitMs(35);
          panel = findVisibleModelPanel();
          if (panel) break;
        }
      }

      if (!panel) return finish(false, 'panel_not_opened');

      // 若選單剛載入中，稍候列表掛載完成
      for (let i = 0; i < 12; i++) {
        if (!panel.querySelector('[data-testid="model-selector-loading"]') &&
            panel.querySelector('[data-testid="model-selector-effort-group-row"], [data-testid="model-selector-item"], [data-testid="model-selector-orchestrator"]')) {
          break;
        }
        await waitMs(45);
        panel = findVisibleModelPanel() || panel;
      }

      // 2. 在 model-selector-panel 中以 data-model-base / data-model-label 精準鎖定目標列
      const match = findMatchingModelRowInPanel(panel, cleanBase);
      if (!match) {
        await closeAnyOpenModelMenu(trigger);
        return finish(false, 'row_not_found');
      }
      debug.matchedRow = match.rawBase;
      debug.isEffortGroup = match.isEffortGroup;

      try { match.row.scrollIntoView?.({ block: 'nearest' }); } catch { }
      await waitMs(25);

      let chosenEffortKey = wantEffortKey;

      // 3. 依列類型與目標思考強度進行精準切換
      if (!match.isEffortGroup) {
        debug.steps.push('click_standalone_item');
        match.row.click();
      } else {
        const rowEffortKey = getRowDisplayedEffortKey(match.row);
        debug.rowDisplayedEffort = rowEffortKey;

        if (!wantEffortKey || rowEffortKey === wantEffortKey) {
          // 該列預設顯示的思考強度已與目標完全相符 -> 單次 click() 直接觸發 onDesktopClick 選取並自動關閉選單
          debug.steps.push('click_effort_group_direct');
          chosenEffortKey = rowEffortKey || wantEffortKey;
          match.row.click();
        } else {
          // 需要切換為不同的思考強度 -> 依三段式 Base UI 機制展開右側思考強度子選單
          let effortSpans = [];

          // 第一段：標準桌面懸停（pointerover + mouseenter + mousemove，等待 Base UI Ytb 100ms delay/restMs）
          debug.steps.push('submenu_tier1_hover');
          dispatchBaseUiHover(match.row);
          for (let i = 0; i < 10; i++) {
            await waitMs(38);
            effortSpans = findVisibleEffortOptionSpans(match.row);
            if (effortSpans.length > 0) break;
          }

          // 第二段：Base UI SubmenuTrigger touch pointerdown + mousedown（繞過 hover 延遲且不觸發 onDesktopClick）
          let usedTouchDown = false;
          if (effortSpans.length === 0) {
            debug.steps.push('submenu_tier2_touch_mousedown');
            usedTouchDown = true;
            dispatchBaseUiTouchOpenSubmenu(match.row);
            for (let i = 0; i < 8; i++) {
              await waitMs(38);
              effortSpans = findVisibleEffortOptionSpans(match.row);
              if (effortSpans.length > 0) break;
            }
          }

          // 第三段：鍵盤 focus + ArrowRight
          if (effortSpans.length === 0) {
            if (usedTouchDown) {
              try {
                match.row.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 2, pointerType: 'touch' }));
              } catch { }
              usedTouchDown = false;
            }
            debug.steps.push('submenu_tier3_arrow_right');
            try {
              match.row.focus?.();
              match.row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, which: 39, bubbles: true, cancelable: true }));
            } catch { }
            for (let i = 0; i < 7; i++) {
              await waitMs(38);
              effortSpans = findVisibleEffortOptionSpans(match.row);
              if (effortSpans.length > 0) break;
            }
          }

          if (effortSpans.length > 0) {
            const picked = pickBestEffortSpan(effortSpans, wantEffortKey);
            if (picked && picked.span) {
              chosenEffortKey = picked.effKey || wantEffortKey;
              debug.pickedEffort = chosenEffortKey;
              debug.steps.push('click_effort_option');
              const clickItem = picked.span.closest?.('[role="menuitemradio"], [role="menuitem"], button') || picked.span;
              clickItem.click();
            }
          } else {
            // 若所有展開方式均未掛載子選單：僅在目標主模型與目前不同時才退回點擊主列，避免原地重選
            if (usedTouchDown) {
              try {
                match.row.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 2, pointerType: 'touch' }));
              } catch { }
            }
            if (!before.baseOk) {
              debug.steps.push('fallback_click_row_base_only');
              chosenEffortKey = rowEffortKey || '';
              match.row.click();
            } else {
              await closeAnyOpenModelMenu(trigger);
              return finish(false, 'submenu_not_opened');
            }
          }
        }
      }

      // 4. 輪詢等待 trigger 的 data-model-label 真正更新且選單關閉
      let verified = { baseOk: false, effOk: false, curSpec: '' };
      for (let i = 0; i < 16; i++) {
        await waitMs(38);
        verified = matchesTriggerTarget(chosenEffortKey);
        if (verified.baseOk && verified.effOk && !findVisibleModelPanel()) {
          break;
        }
      }

      // 5. 確保無任何殘留開啟的選單浮層（絕不卡在跳出來的視窗）
      if (findVisibleModelPanel()) {
        debug.steps.push('force_close_lingering_menu');
        await closeAnyOpenModelMenu(trigger);
        verified = matchesTriggerTarget(chosenEffortKey);
      }

      debug.after = verified.curSpec;
      const ok = Boolean(verified.baseOk && verified.effOk);
      return finish(ok, ok ? 'switched' : (verified.baseOk ? 'effort_mismatch' : 'model_not_changed'));
    } catch (err) {
      debug.error = String(err?.message || err || '');
      await closeAnyOpenModelMenu(trigger);
      return finish(false, 'exception');
    }
  }

  function triggerComposerSend(composerEl, sendBtnFallback = null) {
    state.bypassGateUntil = Date.now() + 3500;
    notifyMainTurnActivity('turn_start', composerEl);
    schedulePostTurnReadOnlySync();

    const btn =
      composerEl?.querySelector?.('button[data-testid="send-button"]') ||
      document.querySelector('.surface-composer button[data-testid="send-button"]') ||
      (sendBtnFallback && document.contains(sendBtnFallback) ? sendBtnFallback : null);
    if (btn && !btn.disabled) {
      btn.click();
      return true;
    }
    const editor =
      composerEl?.querySelector?.('[data-lexical-editor="true"][contenteditable="true"]') ||
      composerEl?.querySelector?.('[contenteditable="true"], textarea');
    if (editor) {
      editor.focus?.();
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      return true;
    }
    return false;
  }

  async function runDomPreSendCheck(ev, composerEl, sendBtnFallback = null) {
    if (Date.now() <= state.bypassGateUntil) return;
    if (state.gateOpen) return;
    const promptText = readComposerPromptText(composerEl, ev.target);
    if (!promptText) return;

    // 無論是否觸發省量檢查，先通知主行程活躍對話並排程送出後配額同步（確保精準記錄從幾%扣到幾%）
    if (state.prefs.preSendAdvice === false || !advisor || typeof advisor.analyzePreSendRecommendation !== 'function') {
      notifyMainTurnActivity('turn_start', composerEl);
      schedulePostTurnReadOnlySync();
      return;
    }
    // 斜線指令（如 /compact、/plan、/goal）直接放行不打擾
    if (/^\s*\//.test(promptText)) {
      notifyMainTurnActivity('turn_start', composerEl);
      schedulePostTurnReadOnlySync();
      return;
    }

    const currentLabel = detectActiveModelSpecFromDom(composerEl) || state.activeModelHint || detectActiveModelFromDom();
    const liveModels = Array.isArray(state.snapshot?.models) ? state.snapshot.models : [];
    if (!currentLabel) {
      notifyMainTurnActivity('turn_start', composerEl);
      schedulePostTurnReadOnlySync();
      return;
    }

    const apiActive = isApiKeyDisplayActive();
    // 若處於自動 API 偵測尚未觸發、且目前選用 Gemini 模型但訂閱 Gemini 配額池已全數 0% 耗盡，自動判定為 BYOK API 模式
    if (!apiActive && (state.prefs.apiKeyMode || 'auto') === 'auto' && /gemini/i.test(currentLabel) && liveModels.length > 0) {
      const geminiModels = liveModels.filter(m => /gemini/i.test(String(m?.productLabel || '')) && !/orchestrator/i.test(String(m?.productLabel || '')));
      if (geminiModels.length > 0 && geminiModels.every(m => m.isExhausted === true || (typeof m.remainingFraction === 'number' && m.remainingFraction <= 0))) {
        markApiKeyAutoDetected(true);
      }
    }

    const cascadeId = extractCurrentCascadeIdFromLocation();
    const keepKey = `${cascadeId}|${currentLabel}`;
    if (Date.now() <= (state.gateKeepUntil[keepKey] || 0)) {
      notifyMainTurnActivity('turn_start', composerEl);
      schedulePostTurnReadOnlySync();
      return;
    }

    const spec = advisor.parseModelSpec(currentLabel);
    const modelEntry = liveModels.find(m => parser.normalizeLookup(m.productLabel) === parser.normalizeLookup(spec.baseModel));
    const conv = (state.detailReport?.conversations || []).find(c => c.cascadeId === cascadeId) || null;
    const advice = advisor.analyzePreSendRecommendation({
      promptText,
      currentLabel,
      liveModels,
      remainingFraction: typeof modelEntry?.remainingFraction === 'number' ? modelEntry.remainingFraction : null,
      conversationStats: conv,
      apiMode: isApiKeyDisplayActive()
    });

    if (!advice || !advice.shouldPrompt) {
      notifyMainTurnActivity('turn_start', composerEl);
      schedulePostTurnReadOnlySync();
      return;
    }

    // 攔截原生送出事件，待使用者選擇後才決定是否切換並送出
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();

    const hasTrigger = Boolean(findModelTriggerEl(composerEl));
    const gateChoice = await showSendGate(advice, hasTrigger, advice.recommendedLabel, 'dom');
    const act = typeof gateChoice === 'object' && gateChoice ? gateChoice.action : gateChoice;

    if (act === 'cancel') {
      return;
    }
    if (act === 'switch' && hasTrigger) {
      const chosenOpt = (typeof gateChoice === 'object' && gateChoice?.option) || {
        label: advice.recommendedLabel,
        baseModel: advice.recommendedBaseModel,
        effort: advice.recommendedEffort
      };
      // 等待建議視窗收合與原生浮層 Z-Order 還原後再操作模型選單
      await waitMs(45);
      const switched = await switchHostModelViaDom(composerEl, chosenOpt.baseModel, chosenOpt.effort);
      if (switched) {
        await waitMs(80);
        triggerComposerSend(composerEl, sendBtnFallback);
      } else {
        // 絕不讓模型選單卡在畫面上：確保已乾淨關閉，並以非阻斷 Toast 提示使用者保留草稿手動切換
        const trig = findModelTriggerEl(composerEl);
        await closeAnyOpenModelMenu(trig);
        const wantLabel = chosenOpt.label || `${chosenOpt.baseModel}${chosenOpt.effort && chosenOpt.effort !== 'Standard' ? ` (${chosenOpt.effort})` : ''}`;
        showSwitchToast(`⚠️ 無法自動切換至 ${wantLabel}（已保留訊息未送出，請從左下角手動切換後再送出）`);
      }
      return;
    }
    // act === 'keep'（或 disable）
    if (act === 'keep') {
      state.gateKeepUntil[keepKey] = Date.now() + 30 * 60 * 1000;
    }
    triggerComposerSend(composerEl, sendBtnFallback);
  }

  function installComposerPreSendGate() {
    if (window.__AGY_QUOTA_BAR_DOM_GATE_HOOKED__) return;
    window.__AGY_QUOTA_BAR_DOM_GATE_HOOKED__ = true;

    document.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' || ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey) return;
      if (ev.isComposing || ev.keyCode === 229) return;
      const target = ev.target;
      if (!target || target.closest?.(`#${HOST_ID}, #${POPOVER_ID}`)) return;
      const isComposerEditor = Boolean(
        target.closest?.('.surface-composer [data-lexical-editor="true"][contenteditable="true"]') ||
        target.closest?.('.surface-composer [contenteditable="true"]') ||
        target.closest?.('[data-testid="composer"] [contenteditable="true"], [data-testid="composer"] textarea')
      );
      if (!isComposerEditor) return;
      if (hasOpenAutocompletePopup()) return;
      const composerEl = findComposerContainer(target);
      void runDomPreSendCheck(ev, composerEl, null);
    }, true);

    document.addEventListener('click', ev => {
      const btn = ev.target?.closest?.('button[data-testid="send-button"]');
      if (!btn || btn.disabled || btn.closest?.(`#${HOST_ID}, #${POPOVER_ID}`)) return;
      const composerEl = findComposerContainer(btn);
      void runDomPreSendCheck(ev, composerEl, btn);
    }, true);
  }

  // ============================================================================
  // 2. 主行程 IPC 唯讀查詢（配額快照 + 按需對話明細統計，0 LLM 消耗）
  // ============================================================================
  async function loadInitialPrefsAndMeta() {
    const api = window.agyQuotaMonitor;
    if (!api) return;
    try {
      const [prefs, meta] = await Promise.all([
        typeof api.getPrefs === 'function' ? api.getPrefs() : null,
        typeof api.getMeta === 'function' ? api.getMeta() : null
      ]);
      if (prefs && typeof prefs === 'object') {
        state.prefs = { ...state.prefs, ...prefs };
        if (prefs.detailRange && ['today', '7d', '30d', 'all'].includes(prefs.detailRange)) {
          state.detailRange = prefs.detailRange;
        }
      }
      if (meta && typeof meta === 'object') {
        state.meta = { ...state.meta, ...meta };
      }
    } catch { }
  }

  async function updatePrefs(patch) {
    state.prefs = { ...state.prefs, ...patch };
    restartAutoRefreshTimer();
    if (patch && Number(patch.autoRefreshMinutes) > 0 && !state.detailReport) {
      loadConversationUsage({ force: false, silent: true, trigger: 'pref_enable_preload' });
    }
    renderAll();
    const api = window.agyQuotaMonitor;
    if (api && typeof api.savePrefs === 'function') {
      try {
        const saved = await api.savePrefs(patch);
        if (saved && typeof saved === 'object') {
          state.prefs = { ...state.prefs, ...saved };
        }
      } catch { }
    }
  }

  async function refreshSnapshot(options = {}) {
    const api = window.agyQuotaMonitor;
    if (!api || typeof api.getSnapshot !== 'function') return;
    if (state.loading) return;

    const force = options.force === true;
    state.loading = true;
    renderBadge();
    if (state.panelOpen) renderPanel();

    try {
      const res = await api.getSnapshot({ force });
      if (res && res.ok) {
        state.snapshot = res;
        state.lastSource = res.fromCache ? 'cache' : 'readonly_rpc';
        state.lastError = null;
        if (res.plan?.isUsingLocalGeminiApiKey === true && (state.prefs.apiKeyMode || 'auto') === 'auto') {
          markApiKeyAutoDetected(true);
        }
      } else if (res) {
        state.lastError = res.error || '暫時無法讀取模型配額';
        if (res.cachedFallback && !state.snapshot) {
          state.snapshot = res.cachedFallback;
        }
        if (res.errorKind === 'starting' && options.retryCount !== 1) {
          setTimeout(() => refreshSnapshot({ force: false, retryCount: 1 }), 4000);
        }
      }
    } catch (err) {
      state.lastError = err?.message || '查詢配額失敗';
    } finally {
      state.loading = false;
      renderAll();
    }
  }

  async function loadConversationUsage(options = {}) {
    const silent = options.silent === true;
    const force = options.force === true;
    const api = window.agyQuotaMonitor;
    if (!api || typeof api.getConversationUsage !== 'function') {
      if (!silent) {
        state.detailError = '目前版本尚未啟用詳細統計介面，請重新點兩下桌面修復捷徑更新。';
        renderDetailModal();
      }
      return;
    }
    if (state.detailLoading || (state.detailPreloading && !force)) return;

    if (silent) {
      state.detailPreloading = true;
    } else {
      state.detailLoading = true;
      state.detailError = null;
      if (state.detailOpen) renderDetailModal();
    }

    try {
      const res = await api.getConversationUsage({ force });
      if (res && res.ok) {
        state.detailReport = res;
        state.lastDetailLoadedAtMs = Date.now();
        state.detailError = null;
      } else if (!silent || !state.detailReport) {
        state.detailError = res?.error || '無法讀取對話用量明細';
      }
    } catch (err) {
      if (!silent || !state.detailReport) {
        state.detailError = err?.message || '讀取對話用量明細發生錯誤';
      }
    } finally {
      state.detailLoading = false;
      state.detailPreloading = false;
      if (state.detailOpen) renderDetailModal();
      renderBadge();
      if (state.panelOpen) renderPanel();
      syncSettingsApiUsageCard();
    }
  }

  function restartAutoRefreshTimer() {
    if (state.autoTimer) {
      clearInterval(state.autoTimer);
      state.autoTimer = null;
    }
    const mins = Number(state.prefs.autoRefreshMinutes || 0);
    if (!Number.isFinite(mins) || mins <= 0) return;
    state.autoTimer = setInterval(() => {
      if (document.hidden) return;
      refreshSnapshot({ force: false, trigger: 'interval' });
      // 隨自動同步頻率（1 / 5 / 10 分）在背景靜默預載對話詳細明細（純唯讀增量快取・零配額消耗，點開秒開免等待）
      loadConversationUsage({ force: false, silent: true, trigger: 'interval' });
    }, mins * 60 * 1000);
  }

  // ============================================================================
  // 3. 自動偵測目前對話框選擇的模型 + 宿主深淺主題
  // ============================================================================
  function detectActiveModelFromDom() {
    if (!state.snapshot || !Array.isArray(state.snapshot.models) || state.snapshot.models.length === 0) {
      return '';
    }
    try {
      const candidates = document.querySelectorAll(
        '[data-testid*="model" i], button[aria-haspopup="listbox"], button[aria-haspopup="menu"], [role="combobox"]'
      );
      const known = state.snapshot.models
        .slice()
        .sort((a, b) => b.productLabel.length - a.productLabel.length);

      for (const el of candidates) {
        if (!el || el.closest(`#${HOST_ID}, #${POPOVER_ID}`)) continue;
        const rect = el.getBoundingClientRect?.();
        if (!rect || rect.width <= 0 || rect.height <= 0) continue;
        const testid = String(el.getAttribute?.('data-testid') || '').toLowerCase();
        if (!testid.includes('model') && rect.top < window.innerHeight * 0.45) continue;

        const txt = String(el.textContent || '').trim();
        if (!txt || txt.length > 80) continue;
        const normTxt = parser.normalizeLookup(txt);
        if (!normTxt) continue;

        for (const m of known) {
          const normProd = parser.normalizeLookup(m.productLabel);
          if (normProd && (normTxt.includes(normProd) || normProd.includes(normTxt))) {
            return m.productLabel;
          }
        }
      }
    } catch { }
    return '';
  }

  function detectHostThemeLight() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        return lum > 145;
      }
      if (document.documentElement.classList.contains('light')) return true;
    } catch { }
    return false;
  }

  // ============================================================================
  // 4. 右上角工具列安全定位（原生融合 + WCO 視窗控制按鈕避讓）
  // ============================================================================
  function computeWindowsOverlayWidth() {
    try {
      if (/^Mac/i.test(navigator.platform || '')) return 0;
      const vw = window.innerWidth || 0;
      const wco = navigator.windowControlsOverlay;
      if (wco && wco.visible && typeof wco.getTitlebarAreaRect === 'function') {
        const rect = wco.getTitlebarAreaRect();
        if (rect && rect.width > 0 && vw > 0 && rect.width < vw) {
          return Math.max(0, Math.ceil(vw - rect.right));
        }
      }
      let zoom = 1;
      const nativeZoom = window.electronNative?.getZoomLevel?.();
      if (typeof nativeZoom === 'number' && nativeZoom >= 0.25 && nativeZoom <= 5) {
        zoom = nativeZoom;
      }
      return Math.ceil(138 / zoom);
    } catch {
      return 140;
    }
  }

  function computeSafeRightEdgePx() {
    let minRightGap = computeWindowsOverlayWidth();
    try {
      const vw = window.innerWidth || 0;
      if (vw > 0) {
        const rightSelectors = [
          '[data-testid="window-controls-reserve"]',
          '[data-testid="legacy-window-controls-reserve"]',
          '[data-testid="toggle-aux-sidebar"]',
          '[data-testid="toggle-maximize-pane"]'
        ];
        for (const sel of rightSelectors) {
          const el = document.querySelector(sel);
          if (!el || el.closest(`#${HOST_ID}, #${POPOVER_ID}`)) continue;
          const r = el.getBoundingClientRect();
          if (r && r.width > 0 && r.height > 0 && r.top < 56 && r.left > vw * 0.45) {
            minRightGap = Math.max(minRightGap, Math.ceil(vw - r.left));
          }
        }
      }
    } catch { }
    return minRightGap + 12;
  }

  function findFirstActionChild(container) {
    if (!container || !container.children) return null;
    for (const ch of container.children) {
      if (ch === hostEl) continue;
      if (ch.getAttribute?.('data-testid') === 'right-cluster-fade') continue;
      if (ch.getAttribute?.('aria-hidden') === 'true') continue;
      return ch;
    }
    return null;
  }

  function findBestMountTarget() {
    try {
      // 優先 1（v2.40.0+ 黃金掛載點）：掛進右上角 right-cluster（ref: la）內部、緊鄰視窗按鈕與輔助欄開關左側
      // Antigravity 的 ResizeObserver 會自動將本元件寬度計入 --right-cluster-width，絕不被 window-controls-reserve 蓋住或被 overflow-hidden 切斷
      const auxToggle = document.querySelector('[data-testid="toggle-aux-sidebar"]');
      if (auxToggle && auxToggle.parentElement) {
        const rect = auxToggle.getBoundingClientRect();
        if (rect && rect.height > 0 && rect.top < 56) {
          const innerCluster = auxToggle.parentElement;
          const firstBtn = findFirstActionChild(innerCluster) || auxToggle;
          return { parent: innerCluster, beforeNode: firstBtn, mode: 'flow', slot: 'right-cluster' };
        }
      }

      // 優先 2：即使目前頁無 toggle-aux-sidebar，只要存在 window-controls-reserve，即定位至其所在的 outerCluster (ref: la) 正左側
      const reserve = document.querySelector('[data-testid="window-controls-reserve"]');
      if (reserve && reserve.parentElement) {
        const r = reserve.getBoundingClientRect();
        if (r && r.height > 0 && r.top < 56) {
          const prevSib = reserve.previousElementSibling;
          if (prevSib && prevSib !== hostEl && prevSib.tagName === 'DIV' && prevSib.className.includes('flex')) {
            const firstBtn = findFirstActionChild(prevSib);
            return { parent: prevSib, beforeNode: firstBtn, mode: 'flow', slot: 'right-cluster-inner' };
          }
          return { parent: reserve.parentElement, beforeNode: reserve, mode: 'flow', slot: 'before-reserve' };
        }
      }

      // 優先 3：退回 pane-titlebar-toolbar 的內層按鈕列（位於 paddingRight 安全區內側，絕不 append 到帶 overflow-hidden 的 @container/titlebar 尾端）
      const toolbars = Array.from(document.querySelectorAll('[data-testid="pane-titlebar-toolbar"]'));
      let bestTb = null;
      for (const tb of toolbars) {
        const r = tb.getBoundingClientRect();
        if (!r || r.width <= 0 || r.height <= 0 || r.top >= 56) continue;
        if (!bestTb || r.right > bestTb.rect.right) bestTb = { el: tb, rect: r };
      }
      if (bestTb) {
        const innerFlex = bestTb.el.querySelector(':scope > div.flex') || bestTb.el;
        const firstBtn = findFirstActionChild(innerFlex);
        return { parent: innerFlex, beforeNode: firstBtn, mode: 'flow', slot: 'pane-toolbar' };
      }
    } catch { }
    return { parent: document.body, beforeNode: null, mode: 'fixed', slot: 'fixed' };
  }

  function ensureHostCssRule() {
    if (!document.head) return;
    let styleEl = document.getElementById(STYLE_FIX_ID);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = STYLE_FIX_ID;
      styleEl.textContent = [
        `#${HOST_ID}, #${HOST_ID} *, #${POPOVER_ID}, #${POPOVER_ID} * {`,
        '  -webkit-app-region: no-drag !important;',
        '}'
      ].join('\n');
      document.head.appendChild(styleEl);
    }
  }

  // ============================================================================
  // 5. 格式化工具函式
  // ============================================================================
  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtTokens(n) {
    const v = Number(n || 0);
    if (!Number.isFinite(v) || v <= 0) return '0';
    if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    return String(Math.round(v));
  }

  function fmtUsd(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return '$0.00';
    if (n < 0.01) return '<$0.01';
    return `$${n.toFixed(2)}`;
  }

  function fmtTwd(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return 'NT$0';
    if (n < 1) return '<NT$1';
    return `NT$${Math.round(n).toLocaleString('zh-TW')}`;
  }

  function fmtDateTimeShort(ms) {
    if (!ms) return '未知時間';
    const d = new Date(ms);
    const now = new Date();
    const p = n => String(n).padStart(2, '0');
    const hhmm = `${p(d.getHours())}:${p(d.getMinutes())}`;
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) return `今日 ${hhmm}`;
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const isYest =
      d.getFullYear() === yest.getFullYear() &&
      d.getMonth() === yest.getMonth() &&
      d.getDate() === yest.getDate();
    if (isYest) return `昨日 ${hhmm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
  }

  function formatLastUpdated(ms) {
    if (!ms) return '尚未更新';
    const d = new Date(ms);
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  // ============================================================================
  // 6. Shadow DOM 介面建構與樣式
  // ============================================================================
  let hostEl = null;
  let hostShadow = null;
  let badgeBtn = null;
  let popoverHost = null;
  let popoverShadow = null;
  let panelEl = null;
  let modalBackdropEl = null;
  let modalBoxEl = null;
  let gateBackdropEl = null;
  let gateBoxEl = null;
  let toastEl = null;
  let toastTimer = null;

  function showSwitchToast(message, durationMs = 4500) {
    try {
      ensureDomCreated();
      if (!toastEl) return;
      toastEl.textContent = String(message || '');
      toastEl.classList.add('open');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toastTimer = null;
        if (toastEl) toastEl.classList.remove('open');
      }, durationMs);
    } catch { }
  }

  const BADGE_STYLES = `
    :host {
      display: inline-flex;
      align-items: center;
      flex-shrink: 0;
      vertical-align: middle;
      margin: 0 6px 0 4px;
      -webkit-app-region: no-drag;
      user-select: none;
      font-family: "Segoe UI", "Microsoft JhengHei UI", "PingFang TC", system-ui, sans-serif;
      --bg: rgba(255, 255, 255, 0.06);
      --bg-hover: rgba(255, 255, 255, 0.12);
      --border: rgba(255, 255, 255, 0.14);
      --fg: #ececf1;
      --muted: #a1a1aa;
      --ok: #34d399;
      --warn: #fbbf24;
      --crit: #f87171;
      --none: #9ca3af;
    }
    :host([data-theme="light"]) {
      --bg: rgba(15, 23, 42, 0.05);
      --bg-hover: rgba(15, 23, 42, 0.10);
      --border: rgba(15, 23, 42, 0.14);
      --fg: #18181b;
      --muted: #52525b;
      --ok: #059669;
      --warn: #d97706;
      --crit: #dc2626;
      --none: #71717a;
    }
    .pill {
      all: unset;
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 26px;
      max-width: 260px;
      overflow: hidden;
      padding: 0 9px;
      border-radius: 999px;
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--fg);
      font-size: 12px;
      font-weight: 500;
      line-height: 1;
      cursor: pointer;
      flex-shrink: 0;
      transition: background 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
      white-space: nowrap;
      -webkit-app-region: no-drag;
    }
    .pill:hover {
      background: var(--bg-hover);
      border-color: rgba(148, 163, 184, 0.45);
    }
    .pill.api-mode {
      border-color: rgba(52, 211, 153, 0.42);
      background: rgba(52, 211, 153, 0.09);
    }
    .pill.api-mode:hover {
      border-color: rgba(52, 211, 153, 0.65);
      background: rgba(52, 211, 153, 0.16);
    }
    .api-key-ico {
      font-size: 11px;
      line-height: 1;
      flex-shrink: 0;
    }
    .api-val {
      font-variant-numeric: tabular-nums;
      font-weight: 700;
      color: var(--ok);
      letter-spacing: -0.01em;
    }
    .pill:active { transform: scale(0.98); }
    .model {
      max-width: 90px;
      overflow: hidden;
      text-overflow: ellipsis;
      color: var(--muted);
      font-weight: 500;
    }
    .pct {
      font-variant-numeric: tabular-nums;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .pct.healthy { color: var(--ok); }
    .pct.warn { color: var(--warn); }
    .pct.critical, .pct.exhausted { color: var(--crit); }
    .sub {
      font-size: 11px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }
    .ring { width: 14px; height: 14px; flex-shrink: 0; }
    .spin { animation: agy-spin 0.9s linear infinite; }
    @keyframes agy-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
  `;

  const PANEL_STYLES = `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      pointer-events: none;
      font-family: "Segoe UI", "Microsoft JhengHei UI", "PingFang TC", system-ui, sans-serif;
      --panel-bg: rgba(24, 24, 28, 0.96);
      --modal-bg: rgba(20, 21, 26, 0.98);
      --card-bg: rgba(255, 255, 255, 0.04);
      --card-hover: rgba(255, 255, 255, 0.075);
      --card-hi: rgba(52, 211, 153, 0.08);
      --border: rgba(255, 255, 255, 0.11);
      --fg: #f4f4f5;
      --fg2: #d4d4d8;
      --muted: #9ca3af;
      --track: rgba(255, 255, 255, 0.10);
      --btn-bg: rgba(255, 255, 255, 0.07);
      --btn-hover: rgba(255, 255, 255, 0.14);
      --ok: #34d399;
      --warn: #fbbf24;
      --crit: #f87171;
      --none: #9ca3af;
      --accent: #60a5fa;
      --accent-bg: rgba(96, 165, 250, 0.15);
      --accent-border: rgba(96, 165, 250, 0.36);
      --shadow: 0 18px 46px rgba(0, 0, 0, 0.55), 0 4px 12px rgba(0, 0, 0, 0.35);
    }
    :host([data-theme="light"]) {
      --panel-bg: rgba(255, 255, 255, 0.97);
      --modal-bg: rgba(255, 255, 255, 0.98);
      --card-bg: rgba(15, 23, 42, 0.035);
      --card-hover: rgba(15, 23, 42, 0.065);
      --card-hi: rgba(5, 150, 105, 0.08);
      --border: rgba(15, 23, 42, 0.12);
      --fg: #18181b;
      --fg2: #3f3f46;
      --muted: #71717a;
      --track: rgba(15, 23, 42, 0.10);
      --btn-bg: rgba(15, 23, 42, 0.05);
      --btn-hover: rgba(15, 23, 42, 0.11);
      --ok: #059669;
      --warn: #d97706;
      --crit: #dc2626;
      --none: #71717a;
      --accent: #2563eb;
      --accent-bg: rgba(37, 99, 235, 0.10);
      --accent-border: rgba(37, 99, 235, 0.30);
      --shadow: 0 18px 44px rgba(15, 23, 42, 0.18), 0 4px 12px rgba(15, 23, 42, 0.08);
    }

    /* ---- 右上角下拉面板 ---- */
    .panel {
      position: fixed;
      width: 382px;
      max-width: calc(100vw - 24px);
      max-height: calc(100vh - 70px);
      overflow-y: auto;
      pointer-events: auto;
      background: var(--panel-bg);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      border: 1px solid var(--border);
      border-radius: 14px;
      box-shadow: var(--shadow);
      color: var(--fg);
      padding: 13px 14px;
      box-sizing: border-box;
      display: none;
      -webkit-app-region: no-drag;
    }
    .panel.open { display: block; }
    .hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
    }
    .hdr-left-group {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }
    .detail-trigger-btn {
      all: unset;
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 27px;
      padding: 0 9px;
      border-radius: 8px;
      background: var(--accent-bg);
      border: 1px solid var(--accent-border);
      color: var(--accent);
      font-size: 11.5px;
      font-weight: 700;
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
      transition: filter 0.15s ease, transform 0.1s ease;
    }
    .detail-trigger-btn:hover { filter: brightness(1.12); }
    .detail-trigger-btn:active { transform: scale(0.97); }
    .title {
      font-size: 13.5px;
      font-weight: 700;
      letter-spacing: -0.01em;
      white-space: nowrap;
    }
    .badge-safe {
      font-size: 10px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 999px;
      background: rgba(52, 211, 153, 0.14);
      color: var(--ok);
      border: 1px solid rgba(52, 211, 153, 0.30);
      white-space: nowrap;
    }
    .plan-sub {
      font-size: 11px;
      color: var(--muted);
      margin-bottom: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .icon-btn {
      all: unset;
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 26px;
      padding: 0 9px;
      border-radius: 8px;
      background: var(--btn-bg);
      border: 1px solid var(--border);
      color: var(--fg2);
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      transition: background 0.15s ease;
    }
    .icon-btn:hover { background: var(--btn-hover); }
    .icon-btn:disabled { opacity: 0.5; cursor: default; }
    .banner-err {
      font-size: 11.5px;
      color: var(--warn);
      background: rgba(251, 191, 36, 0.10);
      border: 1px solid rgba(251, 191, 36, 0.28);
      border-radius: 8px;
      padding: 8px 10px;
      margin-bottom: 10px;
      line-height: 1.45;
    }
    .pool-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-bottom: 12px;
    }
    .pool-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 11px;
    }
    .pool-card.active {
      background: var(--card-hi);
      border-color: rgba(52, 211, 153, 0.38);
    }
    .pool-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }
    .pool-name-wrap {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .pool-name {
      font-size: 12.5px;
      font-weight: 700;
      color: var(--fg);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tag-current {
      font-size: 10px;
      font-weight: 600;
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--accent-bg);
      color: var(--accent);
      flex-shrink: 0;
    }
    .pin-btn {
      all: unset;
      font-size: 11px;
      color: var(--muted);
      cursor: pointer;
      padding: 2px 6px;
      border-radius: 6px;
      border: 1px solid transparent;
      white-space: nowrap;
    }
    .pin-btn:hover { background: var(--btn-bg); color: var(--fg); }
    .pin-btn.pinned {
      color: var(--accent);
      border-color: var(--accent-border);
      background: var(--accent-bg);
    }
    .bucket-row { margin-top: 6px; }
    .bucket-meta {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 6px;
      font-size: 11.5px;
      margin-bottom: 4px;
    }
    .bucket-lbl { color: var(--fg2); font-weight: 500; }
    .bucket-val { font-variant-numeric: tabular-nums; font-weight: 700; }
    .bucket-val.healthy { color: var(--ok); }
    .bucket-val.warn { color: var(--warn); }
    .bucket-val.critical, .bucket-val.exhausted { color: var(--crit); }
    .bucket-val.no_permission, .bucket-val.unknown { color: var(--none); }
    .bar-track {
      width: 100%;
      height: 6px;
      border-radius: 999px;
      background: var(--track);
      overflow: hidden;
    }
    .bar-fill {
      height: 100%;
      border-radius: 999px;
      transition: width 0.25s ease;
      background: var(--none);
    }
    .bar-fill.healthy { background: var(--ok); }
    .bar-fill.warn { background: var(--warn); }
    .bar-fill.critical, .bar-fill.exhausted { background: var(--crit); }
    .bar-fill.accent { background: linear-gradient(90deg, var(--ok), var(--accent)); }
    .reset-line {
      margin-top: 3px;
      font-size: 10.5px;
      color: var(--muted);
    }
    .model-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 7px;
    }
    .chip {
      font-size: 10.5px;
      color: var(--muted);
      background: var(--btn-bg);
      border-radius: 5px;
      padding: 2px 6px;
    }
    .prefs-box {
      border-top: 1px solid var(--border);
      padding-top: 10px;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .pref-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11.5px;
      color: var(--fg2);
    }
    .seg {
      display: inline-flex;
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 2px;
      gap: 2px;
    }
    .seg button {
      all: unset;
      font-size: 10.5px;
      padding: 3px 7px;
      border-radius: 5px;
      color: var(--muted);
      cursor: pointer;
      white-space: nowrap;
    }
    .seg button:hover { color: var(--fg); }
    .seg button.on {
      background: var(--btn-hover);
      color: var(--fg);
      font-weight: 600;
    }
    .footer {
      margin-top: 10px;
      padding-top: 8px;
      border-top: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 10.5px;
      color: var(--muted);
      gap: 6px;
    }
    .empty-state {
      text-align: center;
      padding: 22px 12px;
      color: var(--muted);
      font-size: 12px;
      line-height: 1.6;
    }

    /* ---- Gemini API 金鑰（BYOK）即時用量卡片 ---- */
    .api-usage-card {
      background: linear-gradient(135deg, rgba(52, 211, 153, 0.10), rgba(96, 165, 250, 0.07));
      border: 1px solid rgba(52, 211, 153, 0.34);
      border-radius: 10px;
      padding: 10px 11px;
      margin-bottom: 8px;
    }
    :host([data-theme="light"]) .api-usage-card {
      background: linear-gradient(135deg, rgba(5, 150, 105, 0.08), rgba(37, 99, 235, 0.06));
      border-color: rgba(5, 150, 105, 0.32);
    }
    .api-card-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 8px;
    }
    .api-card-title {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      font-weight: 700;
      color: var(--fg);
    }
    .api-status-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 10px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 999px;
      color: var(--ok);
      background: rgba(52, 211, 153, 0.14);
      border: 1px solid rgba(52, 211, 153, 0.30);
    }
    .api-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--ok);
      display: inline-block;
    }
    .api-kpi-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 6px;
      margin-bottom: 7px;
    }
    .api-kpi {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 7px;
      min-width: 0;
    }
    .api-kpi-lbl {
      font-size: 10px;
      color: var(--muted);
      margin-bottom: 2px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .api-kpi-val {
      font-size: 12.5px;
      font-weight: 700;
      color: var(--fg);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .api-kpi-val.money { color: var(--ok); }
    .api-kpi-sub {
      font-size: 10px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
      margin-top: 2px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .api-models-mini {
      display: flex;
      flex-direction: column;
      gap: 3px;
      margin-bottom: 8px;
      padding: 5px 7px;
      border-radius: 7px;
      background: var(--card-bg);
      border: 1px solid var(--border);
    }
    .api-model-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 10.5px;
      color: var(--fg2);
    }
    .api-model-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .api-model-stat {
      font-variant-numeric: tabular-nums;
      color: var(--muted);
      flex-shrink: 0;
    }
    .api-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
    }
    .api-btn {
      all: unset;
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 10.5px;
      font-weight: 600;
      padding: 4px 8px;
      border-radius: 6px;
      background: var(--btn-bg);
      border: 1px solid var(--border);
      color: var(--fg2);
      cursor: pointer;
      white-space: nowrap;
      transition: background 0.14s ease, border-color 0.14s ease;
    }
    .api-btn:hover {
      background: var(--btn-hover);
      color: var(--fg);
      border-color: var(--accent-border);
    }
    .api-btn.primary {
      background: var(--accent-bg);
      border-color: var(--accent-border);
      color: var(--accent);
    }
    .api-note {
      margin-top: 6px;
      font-size: 9.8px;
      color: var(--muted);
      line-height: 1.4;
    }

    /* ---- 詳細對話花費統計視窗 (Modal) ---- */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.56);
      backdrop-filter: blur(4px);
      display: none;
      align-items: center;
      justify-content: center;
      pointer-events: auto;
      padding: 20px;
      box-sizing: border-box;
      -webkit-app-region: no-drag;
    }
    .modal-backdrop.open { display: flex; }
    .modal-box {
      width: 780px;
      max-width: 100%;
      max-height: calc(100vh - 48px);
      display: flex;
      flex-direction: column;
      background: var(--modal-bg);
      border: 1px solid var(--border);
      border-radius: 16px;
      box-shadow: var(--shadow);
      color: var(--fg);
      overflow: hidden;
    }
    .modal-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 14px 18px;
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }
    .modal-title-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex-wrap: wrap;
    }
    .modal-title {
      font-size: 15px;
      font-weight: 700;
    }
    .modal-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .close-btn {
      all: unset;
      width: 28px;
      height: 28px;
      border-radius: 8px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--muted);
      background: var(--btn-bg);
      border: 1px solid var(--border);
      cursor: pointer;
      font-size: 14px;
    }
    .close-btn:hover { background: var(--btn-hover); color: var(--fg); }
    .modal-body {
      padding: 14px 18px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
      flex: 1;
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 8px;
    }
    @media (max-width: 680px) {
      .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .kpi-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .kpi-lbl { font-size: 11px; color: var(--muted); }
    .kpi-val {
      font-size: 18px;
      font-weight: 800;
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.02em;
    }
    .kpi-sub { font-size: 10.5px; color: var(--muted); }
    .toolbar-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .search-input {
      box-sizing: border-box;
      height: 28px;
      min-width: 180px;
      flex: 1;
      max-width: 260px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--card-bg);
      color: var(--fg);
      font-size: 12px;
      outline: none;
    }
    .search-input:focus { border-color: var(--accent); }
    .tab-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .conv-list {
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .conv-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      cursor: pointer;
      transition: background 0.14s ease, border-color 0.14s ease;
    }
    .conv-card:hover {
      background: var(--card-hover);
      border-color: rgba(148, 163, 184, 0.30);
    }
    .conv-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 5px;
    }
    .conv-title-col {
      min-width: 0;
      flex: 1;
    }
    .conv-title {
      font-size: 13px;
      font-weight: 700;
      color: var(--fg);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .conv-meta-line {
      font-size: 11px;
      color: var(--muted);
      margin-top: 2px;
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .ws-pill {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--btn-bg);
      color: var(--fg2);
    }
    .conv-right {
      text-align: right;
      flex-shrink: 0;
    }
    .conv-tok {
      font-size: 13.5px;
      font-weight: 800;
      color: var(--fg);
      font-variant-numeric: tabular-nums;
    }
    .conv-cost {
      font-size: 11px;
      color: var(--ok);
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .conv-breakdown {
      margin-top: 6px;
      font-size: 11px;
      color: var(--muted);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .conv-models-detail {
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px dashed var(--border);
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .sub-model-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11px;
      color: var(--fg2);
    }
    /* ---- 模型省量建議樣式 ---- */
    .advice-hero {
      background: linear-gradient(135deg, rgba(52, 211, 153, 0.10), rgba(96, 165, 250, 0.10));
      border: 1px solid rgba(52, 211, 153, 0.30);
      border-radius: 12px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .advice-hero-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .advice-hero-title {
      font-size: 13px;
      font-weight: 700;
      color: var(--fg);
    }
    .advice-hero-saving {
      font-size: 13px;
      font-weight: 800;
      color: var(--ok);
      font-variant-numeric: tabular-nums;
    }
    .strategy-list {
      margin: 0;
      padding-left: 16px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 11.5px;
      color: var(--fg2);
      line-height: 1.5;
    }
    .advice-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 11px 13px;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .advice-card.high_saving { border-color: rgba(251, 191, 36, 0.38); }
    .advice-card.medium_saving { border-color: rgba(96, 165, 250, 0.34); }
    .advice-card.upgrade_fit, .advice-card.cross_fit { border-color: rgba(167, 139, 250, 0.42); }
    .advice-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
    }
    .prio-pill {
      font-size: 10.5px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 999px;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .prio-pill.high_saving { background: rgba(251, 191, 36, 0.16); color: var(--warn); border: 1px solid rgba(251, 191, 36, 0.36); }
    .prio-pill.medium_saving { background: var(--accent-bg); color: var(--accent); border: 1px solid var(--accent-border); }
    .prio-pill.light_opt { background: rgba(52, 211, 153, 0.14); color: var(--ok); border: 1px solid rgba(52, 211, 153, 0.30); }
    .prio-pill.upgrade_fit, .prio-pill.cross_fit { background: rgba(167, 139, 250, 0.16); color: #c4b5fd; border: 1px solid rgba(167, 139, 250, 0.38); }
    :host([data-theme="light"]) .prio-pill.upgrade_fit, :host([data-theme="light"]) .prio-pill.cross_fit { background: rgba(124, 58, 237, 0.11); color: #6d28d9; border-color: rgba(124, 58, 237, 0.32); }
    .prio-pill.optimal { background: var(--btn-bg); color: var(--muted); border: 1px solid var(--border); }
    .switch-box {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 11.5px;
      padding: 6px 9px;
      border-radius: 8px;
      background: var(--btn-bg);
    }
    .model-from { color: var(--muted); text-decoration: line-through; }
    .model-arrow { color: var(--accent); font-weight: 700; }
    .model-to { color: var(--ok); font-weight: 700; }
    .model-alt { color: var(--fg2); font-size: 11px; }
    .advice-reasons {
      font-size: 11.5px;
      color: var(--fg2);
      line-height: 1.5;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .context-tip {
      font-size: 11px;
      color: var(--warn);
      background: rgba(251, 191, 36, 0.10);
      border: 1px solid rgba(251, 191, 36, 0.25);
      border-radius: 7px;
      padding: 5px 8px;
    }
    .inline-advice-tag {
      margin-top: 6px;
      font-size: 11px;
      color: var(--warn);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
    }
    .inline-advice-tag.upgrade { color: #c4b5fd; }
    :host([data-theme="light"]) .inline-advice-tag.upgrade { color: #6d28d9; }
    .inline-advice-tag.ok { color: var(--muted); }
    .quota-delta-row {
      margin-top: 6px;
      padding: 5px 8px;
      border-radius: 7px;
      font-size: 11px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
      background: rgba(52, 211, 153, 0.09);
      border: 1px solid rgba(52, 211, 153, 0.24);
      color: var(--fg2);
      font-variant-numeric: tabular-nums;
    }
    .quota-delta-row.empty {
      background: transparent;
      border: 1px dashed var(--border);
      color: var(--muted);
      padding: 3px 8px;
      font-size: 10.5px;
    }
    .quota-delta-val {
      color: var(--ok);
      font-weight: 700;
    }
    .gate-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.5);
      backdrop-filter: blur(3px);
      display: none;
      align-items: center;
      justify-content: center;
      pointer-events: auto;
      padding: 20px;
      box-sizing: border-box;
      -webkit-app-region: no-drag;
    }
    .gate-backdrop.open { display: flex; }
    .gate-box {
      width: 490px;
      max-width: 100%;
      background: var(--modal-bg);
      border: 1px solid var(--border);
      border-radius: 14px;
      box-shadow: var(--shadow);
      color: var(--fg);
      padding: 16px 18px;
      box-sizing: border-box;
    }
    .gate-hdr { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .gate-title { font-size: 14.5px; font-weight: 800; }
    .gate-note { margin-top: 10px; font-size: 11px; color: var(--muted); line-height: 1.5; }
    .gate-actions { display: flex; flex-direction: column; gap: 7px; margin-top: 11px; }
    .gate-opt-btn {
      all: unset;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      gap: 3px;
      padding: 9px 12px;
      border-radius: 10px;
      background: var(--card-bg);
      border: 1px solid var(--border);
      color: var(--fg);
      cursor: pointer;
      transition: background 0.14s ease, border-color 0.14s ease, transform 0.08s ease;
    }
    .gate-opt-btn:hover { background: var(--btn-hover); border-color: rgba(148, 163, 184, 0.40); }
    .gate-opt-btn:active { transform: scale(0.99); }
    .gate-opt-btn.primary { background: var(--accent-bg); border-color: var(--accent-border); }
    .gate-opt-btn.primary.upgrade { background: rgba(52, 211, 153, 0.13); border-color: rgba(52, 211, 153, 0.38); }
    .gate-opt-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; flex-wrap: wrap; }
    .gate-opt-main { font-size: 12.5px; font-weight: 700; color: var(--fg); }
    .gate-opt-btn.primary .gate-opt-main { color: var(--accent); font-weight: 800; }
    .gate-opt-btn.primary.upgrade .gate-opt-main { color: var(--ok); }
    .gate-opt-tag {
      font-size: 10.5px;
      font-weight: 700;
      padding: 1px 7px;
      border-radius: 999px;
      background: var(--btn-bg);
      border: 1px solid var(--border);
      color: var(--fg2);
      white-space: nowrap;
    }
    .gate-opt-sub { font-size: 11px; color: var(--muted); }
    .gate-sec-row { display: flex; gap: 7px; margin-top: 2px; }
    .gate-btn {
      all: unset;
      box-sizing: border-box;
      flex: 1;
      text-align: center;
      padding: 8px 10px;
      border-radius: 9px;
      background: var(--btn-bg);
      border: 1px solid var(--border);
      color: var(--fg);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .gate-btn:hover { background: var(--btn-hover); }
    .gate-btn.primary { background: var(--accent-bg); border-color: var(--accent-border); color: var(--accent); font-weight: 800; }
    .gate-foot { margin-top: 10px; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: 10.5px; color: var(--muted); }
    .modal-footer {
      padding: 10px 18px;
      border-top: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11px;
      color: var(--muted);
      flex-shrink: 0;
      gap: 8px;
      flex-wrap: wrap;
    }
    .switch-toast {
      position: fixed;
      bottom: 24px;
      left: 50%;
      transform: translateX(-50%) translateY(10px);
      max-width: min(520px, calc(100vw - 32px));
      padding: 9px 14px;
      border-radius: 10px;
      background: var(--bg);
      color: var(--fg);
      border: 1px solid var(--warn);
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
      font-size: 12px;
      font-weight: 600;
      line-height: 1.45;
      z-index: 2147483640;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.16s ease, transform 0.16s ease;
    }
    .switch-toast.open {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
  `;

  function ensureDomCreated() {
    ensureHostCssRule();

    if (!hostEl || !document.contains(hostEl)) {
      const existing = document.getElementById(HOST_ID);
      if (existing) existing.remove();

      hostEl = document.createElement('div');
      hostEl.id = HOST_ID;
      hostEl.setAttribute('data-agy-quota-bar', '1');
      hostEl.setAttribute('translate', 'no');
      hostShadow = hostEl.attachShadow({ mode: 'open' });

      const style = document.createElement('style');
      style.textContent = BADGE_STYLES;
      badgeBtn = document.createElement('button');
      badgeBtn.type = 'button';
      badgeBtn.className = 'pill';
      badgeBtn.title = '點擊檢視各模型剩餘用量與詳細對話花費（唯讀查詢・零用量消耗）';
      badgeBtn.addEventListener('click', ev => {
        ev.stopPropagation();
        togglePanel();
      });

      hostShadow.appendChild(style);
      hostShadow.appendChild(badgeBtn);
    }

    if (!popoverHost || !document.contains(popoverHost)) {
      const existingPop = document.getElementById(POPOVER_ID);
      if (existingPop) existingPop.remove();

      popoverHost = document.createElement('div');
      popoverHost.id = POPOVER_ID;
      popoverHost.setAttribute('data-agy-quota-bar', '1');
      popoverHost.setAttribute('translate', 'no');
      popoverShadow = popoverHost.attachShadow({ mode: 'open' });

      const pStyle = document.createElement('style');
      pStyle.textContent = PANEL_STYLES;

      panelEl = document.createElement('div');
      panelEl.className = 'panel';
      panelEl.addEventListener('click', handlePanelClick);

      modalBackdropEl = document.createElement('div');
      modalBackdropEl.className = 'modal-backdrop';
      modalBackdropEl.addEventListener('click', ev => {
        if (ev.target === modalBackdropEl) closeDetailModal();
      });

      modalBoxEl = document.createElement('div');
      modalBoxEl.className = 'modal-box';
      modalBoxEl.addEventListener('click', handleModalClick);
      modalBoxEl.addEventListener('input', handleModalInput);
      modalBackdropEl.appendChild(modalBoxEl);

      gateBackdropEl = document.createElement('div');
      gateBackdropEl.className = 'gate-backdrop';
      gateBoxEl = document.createElement('div');
      gateBoxEl.className = 'gate-box';
      gateBoxEl.addEventListener('click', handleGateClick);
      gateBackdropEl.appendChild(gateBoxEl);

      toastEl = document.createElement('div');
      toastEl.className = 'switch-toast';
      toastEl.setAttribute('role', 'status');

      popoverShadow.appendChild(pStyle);
      popoverShadow.appendChild(panelEl);
      popoverShadow.appendChild(modalBackdropEl);
      popoverShadow.appendChild(gateBackdropEl);
      popoverShadow.appendChild(toastEl);
      document.body.appendChild(popoverHost);
    }

    mountHostToToolbar();
  }

  function mountHostToToolbar() {
    if (!hostEl) return;
    const target = findBestMountTarget();
    state.mountMode = target.mode;

    if (target.mode === 'flow' && target.parent) {
      const rightGap = (target.slot === 'before-reserve' || target.slot === 'right-cluster-inner') ? '10px' : '6px';
      hostEl.style.cssText = `position:relative;display:inline-flex;align-items:center;flex-shrink:0;margin-right:${rightGap};z-index:55;-webkit-app-region:no-drag;`;
      const needsMove =
        hostEl.parentElement !== target.parent ||
        (target.beforeNode && target.beforeNode.parentElement === target.parent && hostEl.nextElementSibling !== target.beforeNode);
      if (needsMove) {
        if (target.beforeNode && target.beforeNode.parentElement === target.parent) {
          target.parent.insertBefore(hostEl, target.beforeNode);
        } else {
          target.parent.appendChild(hostEl);
        }
      }
    } else if (document.body) {
      const safeRight = computeSafeRightEdgePx();
      hostEl.style.cssText = `position:fixed;top:6px;right:${safeRight}px;z-index:2147482000;display:inline-flex;align-items:center;flex-shrink:0;-webkit-app-region:no-drag;`;
      if (hostEl.parentElement !== document.body) {
        document.body.appendChild(hostEl);
      }
    }
  }

  function syncTheme() {
    state.isLightTheme = detectHostThemeLight();
    const themeVal = state.isLightTheme ? 'light' : 'dark';
    if (hostEl) hostEl.setAttribute('data-theme', themeVal);
    if (popoverHost) popoverHost.setAttribute('data-theme', themeVal);
  }

  function positionPanel() {
    if (!panelEl || !hostEl) return;
    const rect = hostEl.getBoundingClientRect();
    const top = Math.min(window.innerHeight - 120, Math.max(36, Math.round(rect.bottom + 8)));
    const right = Math.max(12, Math.round(window.innerWidth - rect.right));
    panelEl.style.top = `${top}px`;
    panelEl.style.right = `${right}px`;
  }

  function syncNativeOverlayZOrder(forceSend = false) {
    const wantOpen = Boolean(state.panelOpen || state.detailOpen || state.gateOpen);
    if (!forceSend && state.overlayActive === wantOpen) return;
    state.overlayActive = wantOpen;
    try {
      const api = window.agyQuotaMonitor;
      if (api && typeof api.setOverlayOpen === 'function') {
        Promise.resolve(api.setOverlayOpen(wantOpen)).catch(() => { });
      }
    } catch { }
  }

  function showSendGate(advice, canSwitch, targetLabel, mode = 'fetch') {
    return new Promise(resolve => {
      ensureDomCreated();
      if (state.gateResolve) { try { state.gateResolve({ action: 'keep' }); } catch { } }
      state.gateOpen = true;
      state.panelOpen = false;
      if (panelEl) panelEl.classList.remove('open');

      const normalizedOpts = Array.isArray(advice?.options) && advice.options.length > 0
        ? advice.options
        : [{
          label: targetLabel || advice.recommendedLabel,
          baseModel: advice.recommendedBaseModel,
          effort: advice.recommendedEffort,
          tag: advice.savingPct > 0 ? `預估省 ~${advice.savingPct}%` : '推薦首選',
          reasonShort: '',
          savingPct: advice.savingPct || 0
        }];
      state.gateOptions = normalizedOpts;

      state.gateResolve = choice => {
        state.gateOpen = false;
        state.gateResolve = null;
        if (gateBackdropEl) gateBackdropEl.classList.remove('open');
        syncNativeOverlayZOrder();
        resolve(choice);
      };
      renderSendGate(advice, canSwitch, normalizedOpts, mode);
      if (gateBackdropEl) gateBackdropEl.classList.add('open');
      syncNativeOverlayZOrder();
    });
  }

  function renderSendGate(advice, canSwitch, optionsList, mode = 'fetch') {
    if (!gateBoxEl) return;
    syncTheme();
    const dir = advice.direction || 'downgrade';
    const isUpgrade = dir === 'upgrade';
    const isCross = dir === 'cross_model';
    const titleIcon = isUpgrade ? '🚀' : (isCross ? '🎯' : '💡');
    const titleText = isUpgrade
      ? '送出前模型建議（建議升檔提質）'
      : (isCross ? '送出前模型建議（更適配模型選項）' : '送出前模型建議（省量降檔選項）');
    const badgeText = advice.badgeLabel || (
      advice.savingPct > 0
        ? `省量建議 · 預估可省約 ${advice.savingPct}%`
        : '智慧模型適配建議'
    );
    const noteText = canSwitch
      ? (mode === 'dom'
        ? '點選任一建議方案即自動為您切換對話框的模型／思考強度並立即送出：'
        : '點選建議方案將套用至本則訊息送出：')
      : '無法自動切換選單，請點「取消」後於對話框模型選單手動切換再送出。';

    const optionsHtml = canSwitch
      ? optionsList.map((opt, idx) => {
        const isPrimary = idx === 0;
        const icon = isPrimary ? (isUpgrade ? '🚀' : '✅') : '✨';
        const tagParts = [];
        if (opt.tag) tagParts.push(opt.tag);
        if (opt.savingPct > 0 && (!opt.tag || !opt.tag.includes('%'))) tagParts.push(`估省 ~${opt.savingPct}%`);
        const tagText = tagParts.join(' · ');
        const subParts = [];
        if (opt.reasonShort) subParts.push(opt.reasonShort);
        if (isApiKeyDisplayActive() && opt.vendor === 'gemini') {
          subParts.push('API 按量計費');
        } else if (typeof opt.remainingPct === 'number') {
          subParts.push(`目前池剩餘 ${opt.remainingPct}%`);
        }
        return `
          <button type="button" class="gate-opt-btn ${isPrimary ? 'primary' : 'alt'} ${isUpgrade ? 'upgrade' : ''}" data-gaction="switch-opt" data-opt-idx="${idx}">
            <div class="gate-opt-top">
              <span class="gate-opt-main">${icon} 改用 ${escHtml(opt.label)} 並送出</span>
              ${tagText ? `<span class="gate-opt-tag">${escHtml(tagText)}</span>` : ''}
            </div>
            ${subParts.length ? `<div class="gate-opt-sub">${escHtml(subParts.join(' · '))}</div>` : ''}
          </button>
        `;
      }).join('')
      : '';

    gateBoxEl.innerHTML = `
      <div class="gate-hdr">
        <span class="gate-title">${titleIcon} ${escHtml(titleText)}</span>
        <span class="prio-pill ${escHtml(advice.status)}">${escHtml(badgeText)}</span>
      </div>
      <div class="switch-box" style="margin:10px 0">
        <span>目前選用：</span><span class="model-from">${escHtml(advice.currentLabel)}</span>
        <span class="model-arrow">➜</span>
        <span>首選建議：</span><span class="model-to">${escHtml(optionsList[0]?.label || advice.recommendedLabel)}</span>
      </div>
      <div class="advice-reasons">${advice.reasons.map(r => `<div>• ${escHtml(r)}</div>`).join('')}</div>
      ${advice.contextTip ? `<div class="context-tip" style="margin-top:8px">⚠️ ${escHtml(advice.contextTip)}</div>` : ''}
      <div class="gate-note">${escHtml(noteText)}</div>
      <div class="gate-actions">
        ${optionsHtml}
        <div class="gate-sec-row">
          <button type="button" class="gate-btn" data-gaction="keep">照原模型送出</button>
          <button type="button" class="gate-btn" data-gaction="cancel">取消（不送出）</button>
        </div>
      </div>
      <div class="gate-foot">
        <button type="button" class="pin-btn" data-gaction="disable">關閉送出前建議（可於面板重開）</button>
        <span>照原模型送出後 30 分鐘內同對話不重複詢問</span>
      </div>
    `;
  }

  function handleGateClick(ev) {
    ev.stopPropagation();
    const el = ev.target?.closest?.('[data-gaction]');
    if (!el || !state.gateResolve) return;
    const act = el.getAttribute('data-gaction');
    if (act === 'disable') {
      updatePrefs({ preSendAdvice: false });
      state.gateResolve({ action: 'keep' });
      return;
    }
    if (act === 'switch-opt' || act === 'switch') {
      const idx = Number(el.getAttribute('data-opt-idx') || 0);
      const opt = state.gateOptions[idx] || state.gateOptions[0] || null;
      state.gateResolve({ action: 'switch', option: opt });
      return;
    }
    state.gateResolve({ action: act === 'cancel' ? 'cancel' : 'keep' });
  }

  function togglePanel(forceOpen) {
    state.panelOpen = typeof forceOpen === 'boolean' ? forceOpen : !state.panelOpen;
    if (panelEl) {
      panelEl.classList.toggle('open', state.panelOpen);
      if (state.panelOpen) {
        state.activeModelHint = detectActiveModelFromDom() || state.activeModelHint;
        positionPanel();
        renderPanel();
        if (!state.snapshot) {
          refreshSnapshot({ force: false, trigger: 'panel_open' });
        }
      }
    }
    syncNativeOverlayZOrder();
  }

  function openDetailModal() {
    state.panelOpen = false;
    if (panelEl) panelEl.classList.remove('open');
    state.detailOpen = true;
    if (modalBackdropEl) modalBackdropEl.classList.add('open');
    syncNativeOverlayZOrder();
    // 若已隨自動同步背景預先載入，直接 0 毫秒秒開顯示！僅在尚未預載或距上次同步超過 20 秒時靜默增量檢查
    renderDetailModal();
    if (!state.snapshot) {
      refreshSnapshot({ force: false, trigger: 'detail_open' }).then(() => {
        if (state.detailOpen) renderDetailModal();
      });
    }
    if (!state.detailReport) {
      loadConversationUsage({ force: false, silent: false, trigger: 'detail_open_cold' });
    } else if ((Date.now() - state.lastDetailLoadedAtMs) > 20000) {
      loadConversationUsage({ force: false, silent: true, trigger: 'detail_open_delta' });
    }
  }

  function closeDetailModal() {
    state.detailOpen = false;
    if (modalBackdropEl) modalBackdropEl.classList.remove('open');
    syncNativeOverlayZOrder();
  }

  function isGeminiApiModelName(name) {
    return /gemini|neon|carbon|hydrogen|argon|flash/i.test(String(name || ''));
  }

  function openSafeExternalUrl(url) {
    const safeUrl = String(url || '').trim();
    if (!safeUrl) return;
    const api = window.agyQuotaMonitor;
    if (api && typeof api.openExternal === 'function') {
      api.openExternal(safeUrl).catch(() => { });
      return;
    }
    try {
      window.open(safeUrl, '_blank', 'noopener,noreferrer');
    } catch { }
  }

  function findSettingsApiKeyCardContainer() {
    if (!document.body) return null;
    try {
      const candidates = document.querySelectorAll('div, section');
      let bestEl = null;
      let bestLen = Infinity;
      for (const el of candidates) {
        if (!el || el.id === HOST_ID || el.id === POPOVER_ID || el.id === SETTINGS_API_HOST_ID) continue;
        if (el.closest && (el.closest('#' + HOST_ID) || el.closest('#' + POPOVER_ID) || el.closest('#' + SETTINGS_API_HOST_ID))) continue;
        const txt = String(el.textContent || '');
        if (txt.length < 25 || txt.length > 900) continue;
        const hasTitle = /Gemini\s*API\s*(金鑰|Key)/i.test(txt);
        const hasContext = /(your Google AI Studio key|Google AI Studio|API\s*(金鑰|Keys)|執行中|Active|已儲存\s*Gemini|Saved Gemini|管理\s*API|Manage API|刪除金鑰|Delete key)/i.test(txt);
        if (!hasTitle || !hasContext) continue;
        // 避免抓到包含整個「Gemini 模型 / Claude 和 GPT 模型」的大外框
        if (/每週剩餘限制|Weekly.*limit|Claude\s*(和|and)\s*GPT/i.test(txt)) continue;
        if (txt.length < bestLen) {
          bestEl = el;
          bestLen = txt.length;
        }
      }
      return bestEl;
    } catch {
      return null;
    }
  }

  function markApiKeyAutoDetected(detected) {
    const val = detected === true;
    state.apiKeyLiveDetected = val;
    if (state.prefs.apiKeyDetected !== val) {
      state.prefs.apiKeyDetected = val;
      const api = window.agyQuotaMonitor;
      if (api && typeof api.savePrefs === 'function') {
        api.savePrefs({ apiKeyDetected: val }).catch(() => { });
      }
      renderBadge();
      syncSettingsApiUsageCard();
    }
  }

  function detectByokApiKeyStateFromDom() {
    let liveResult = null;
    let suffix = '';
    try {
      // 1) 檢查設定頁「Gemini API 金鑰」區塊
      const settingsCard = findSettingsApiKeyCardContainer();
      if (settingsCard) {
        const txt = String(settingsCard.textContent || '');
        const hasActiveWord = /執行中|\bActive\b|已儲存\s*Gemini\s*API\s*(?:金鑰|key)|Saved\s*Gemini\s*API\s*key|管理\s*API\s*(?:金鑰|key)|Manage\s*API\s*Key|顯示\s*API\s*(?:金鑰|key)|Show\s*API\s*key|隱藏\s*API\s*(?:金鑰|key)|Hide\s*API\s*key|刪除金鑰|Delete\s*key/i.test(txt);
        const maskMatch = txt.match(/[•●\*]{4,}([A-Za-z0-9_-]{2,6})/) || txt.match(/\bAIza[A-Za-z0-9_-]{4,}([A-Za-z0-9_-]{4})\b/);
        if (maskMatch) suffix = maskMatch[1];
        if (hasActiveWord || Boolean(maskMatch)) {
          liveResult = true;
        } else {
          // 僅當設定頁明確顯示「尚未新增金鑰」且輸入框全空時，才判定為未啟用
          const inputs = settingsCard.querySelectorAll('input');
          let hasInputVal = false;
          for (const inp of inputs) {
            if (String(inp.value || '').trim().length > 0) hasInputVal = true;
          }
          const hasUnconfiguredHint = /新增你的\s*Google\s*AI\s*Studio|Add your\s*Google\s*AI\s*Studio\s*key/i.test(txt);
          if (hasInputVal) {
            liveResult = true;
          } else if (hasUnconfiguredHint) {
            liveResult = false;
          }
        }
      }

      // 2) 檢查目前畫面上開啟的模型選擇器、方案彈窗或橫幅是否顯示 Gemini 平台 API / BYOK 金鑰字樣
      if (liveResult === null) {
        if (document.querySelector('[data-testid="model-selector-api-key-note"], [data-testid="model-selector-manage-api-key"]')) {
          liveResult = true;
        }
      }
      if (liveResult === null) {
        const menus = findVisibleMenuElements('[data-testid="model-selector-panel"], [role="menu"], [role="listbox"], [role="dialog"], [data-state="open"], div');
        for (const el of menus) {
          if (!el || el.id === HOST_ID || el.id === POPOVER_ID || el.id === SETTINGS_API_HOST_ID) continue;
          const txt = String(el.textContent || '');
          if (txt.length > 4500) continue;
          if (/正使用你的\s*Gemini\s*API\s*金鑰|Using your Gemini API key|Gemini\s*平台\s*API|Gemini\s*platform\s*API|僅依實際使用的\s*Token\s*付費|Pay only for the tokens you use|billed through Gemini platform API|已儲存\s*Gemini\s*API\s*金鑰|Saved Gemini API key/i.test(txt)) {
            liveResult = true;
            break;
          }
        }
      }

      // 3) 檢查對話框模型觸發鈕或 Composer 狀態標籤是否帶有 API 金鑰提示
      if (liveResult === null) {
        const trigger = findModelTriggerEl();
        if (trigger) {
          const trigTxt = `${trigger.textContent || ''} ${trigger.getAttribute?.('aria-label') || ''}`;
          if (/Gemini\s*平台\s*API|Gemini\s*platform\s*API|API\s*(?:金鑰|Key)|BYOK/i.test(trigTxt)
            || trigger.querySelector?.('[data-testid*="api-key" i], [aria-label*="API" i]')) {
            liveResult = true;
          }
        }
      }
    } catch { }

    state.apiKeyLiveDetected = liveResult;
    if (suffix) state.apiKeySuffix = suffix;

    if (liveResult === true && state.prefs.apiKeyDetected !== true) {
      state.prefs.apiKeyDetected = true;
      const api = window.agyQuotaMonitor;
      if (api && typeof api.savePrefs === 'function') {
        api.savePrefs({ apiKeyDetected: true }).catch(() => { });
      }
    } else if (liveResult === false && state.prefs.apiKeyDetected === true) {
      state.prefs.apiKeyDetected = false;
      const api = window.agyQuotaMonitor;
      if (api && typeof api.savePrefs === 'function') {
        api.savePrefs({ apiKeyDetected: false }).catch(() => { });
      }
    }
    return liveResult;
  }

  function isApiKeyDisplayActive() {
    const mode = state.prefs.apiKeyMode || 'auto';
    if (mode === 'on') return true;
    if (mode === 'off') return false;
    return state.apiKeyLiveDetected === true || state.prefs.apiKeyDetected === true;
  }

  function computeLocalApiUsageSummary() {
    const report = state.detailReport;
    const usdRate = Number(report?.usdToTwdRate || 32);
    const nowMs = Date.now();
    const nowDate = new Date(nowMs);
    const todayStartMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
    const monthStartMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), 1).getTime();
    const customStartMs = Number(state.prefs.apiBillingStartMs || 0);
    const hasCustomStart = Number.isFinite(customStartMs) && customStartMs > 0;
    const sinceStartMs = hasCustomStart ? customStartMs : monthStartMs;

    const emptyBucket = (startMs) => ({
      startMs,
      conversationCount: 0,
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      cacheHitRate: 0,
      costUsd: 0,
      costTwd: 0,
      topModels: []
    });

    const convs = Array.isArray(report?.conversations) ? report.conversations : [];
    const buildBucket = (startMs) => {
      const modelMap = new Map();
      let conversationCount = 0;
      let calls = 0;
      let inputTokens = 0;
      let cacheReadTokens = 0;
      let outputTokens = 0;
      let thinkingTokens = 0;
      let totalTokens = 0;
      let costUsd = 0;

      for (const c of convs) {
        const ts = Number(c.lastModifiedMs || c.createdMs || 0);
        if (!ts || ts < startMs) continue;
        const gModels = (Array.isArray(c.byModel) ? c.byModel : []).filter(m => isGeminiApiModelName(m.model));
        if (!gModels.length) continue;
        let matched = false;
        for (const m of gModels) {
          const mt = Number(m.totalTokens || 0);
          const mc = Number(m.calls || 0);
          if (mt <= 0 && mc <= 0) continue;
          matched = true;
          calls += mc;
          inputTokens += Number(m.inputTokens || 0);
          cacheReadTokens += Number(m.cacheReadTokens || 0);
          outputTokens += Number(m.outputTokens || 0);
          thinkingTokens += Number(m.thinkingTokens || 0);
          totalTokens += mt;
          costUsd += Number(m.costUsd || 0);

          let agg = modelMap.get(m.model);
          if (!agg) {
            agg = { model: m.model, calls: 0, totalTokens: 0, costUsd: 0, costTwd: 0 };
            modelMap.set(m.model, agg);
          }
          agg.calls += mc;
          agg.totalTokens += mt;
          agg.costUsd = Number((agg.costUsd + Number(m.costUsd || 0)).toFixed(6));
          agg.costTwd = Number((agg.costUsd * usdRate).toFixed(2));
        }
        if (matched) conversationCount += 1;
      }

      const inputPlusCache = inputTokens + cacheReadTokens;
      const cacheHitRate = inputPlusCache > 0 ? Number((cacheReadTokens / inputPlusCache).toFixed(4)) : 0;
      const topModels = [...modelMap.values()]
        .sort((a, b) => (b.costUsd - a.costUsd) || (b.totalTokens - a.totalTokens))
        .slice(0, 4);

      return {
        startMs,
        conversationCount,
        calls,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        thinkingTokens,
        totalTokens,
        cacheHitRate,
        costUsd: Number(costUsd.toFixed(4)),
        costTwd: Number((costUsd * usdRate).toFixed(1)),
        topModels
      };
    };

    const today = report ? buildBucket(todayStartMs) : emptyBucket(todayStartMs);
    const thisMonth = report ? buildBucket(monthStartMs) : emptyBucket(monthStartMs);
    const sinceStart = report ? buildBucket(sinceStartMs) : emptyBucket(sinceStartMs);

    // 目前對話即時統計
    const curCid = extractCurrentCascadeIdFromLocation() || state.lastNotifiedCascadeId || '';
    let currentConv = null;
    if (curCid && convs.length > 0) {
      const hit = convs.find(c => c.cascadeId === curCid);
      if (hit) {
        const gModels = (Array.isArray(hit.byModel) ? hit.byModel : []).filter(m => isGeminiApiModelName(m.model));
        let cCalls = 0;
        let cIn = 0;
        let cCache = 0;
        let cTot = 0;
        let cUsd = 0;
        for (const m of gModels) {
          cCalls += Number(m.calls || 0);
          cIn += Number(m.inputTokens || 0);
          cCache += Number(m.cacheReadTokens || 0);
          cTot += Number(m.totalTokens || 0);
          cUsd += Number(m.costUsd || 0);
        }
        const denom = cIn + cCache;
        currentConv = {
          cascadeId: curCid,
          title: hit.title || '目前對話',
          calls: cCalls,
          totalTokens: cTot,
          costUsd: Number(cUsd.toFixed(4)),
          costTwd: Number((cUsd * usdRate).toFixed(1)),
          cacheHitRate: denom > 0 ? Number((cCache / denom).toFixed(4)) : 0
        };
      }
    }

    return {
      ready: Boolean(report && report.ok),
      usdRate,
      hasCustomStart,
      sinceStartMs,
      today,
      thisMonth,
      sinceStart,
      currentConv
    };
  }

  function buildRingSvg(fraction, level, loading) {
    const r = 5.5;
    const c = 2 * Math.PI * r;
    const f = typeof fraction === 'number' && Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0;
    const offset = c * (1 - f);
    const colorMap = {
      healthy: 'var(--ok)',
      warn: 'var(--warn)',
      critical: 'var(--crit)',
      exhausted: 'var(--crit)',
      no_permission: 'var(--none)',
      unknown: 'var(--none)'
    };
    const stroke = colorMap[level] || 'var(--none)';
    if (loading && !state.snapshot) {
      return `<svg class="ring spin" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="${r}" fill="none" stroke="var(--border)" stroke-width="2"/><path d="M8 2.5 A5.5 5.5 0 0 1 13.5 8" fill="none" stroke="var(--fg)" stroke-width="2" stroke-linecap="round"/></svg>`;
    }
    return `<svg class="ring" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="${r}" fill="none" stroke="var(--border)" stroke-width="2"/><circle cx="8" cy="8" r="${r}" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 8 8)"/></svg>`;
  }

  function renderBadge() {
    if (!badgeBtn) return;
    syncTheme();
    detectByokApiKeyStateFromDom();

    const detected = detectActiveModelFromDom();
    if (detected) state.activeModelHint = detected;

    const badge = state.snapshot
      ? parser.selectToolbarBadge(state.snapshot, {
        activeModelHint: state.activeModelHint,
        pinnedPoolKey: state.prefs.pinnedPoolKey,
        windowMode: state.prefs.windowMode
      })
      : null;

    // Gemini API 金鑰（BYOK）模式：除非使用者主動釘選了特定方案配額池，否則優先顯示即時 API 費用／Token
    const apiActive = isApiKeyDisplayActive() && state.prefs.pinnedPoolKey === 'auto';
    if (apiActive) {
      badgeBtn.classList.add('api-mode');
      const apiSum = computeLocalApiUsageSummary();
      const isDetailed = state.prefs.displayMode === 'detailed';
      const metric = state.prefs.apiBadgeMetric || 'today_cost';

      if (!apiSum.ready) {
        badgeBtn.innerHTML = `<span class="api-key-ico" aria-hidden="true">🔑</span><span class="model">API</span><span class="sub">${state.detailPreloading || state.detailLoading ? tr('統計中...', 'Calculating...') : tr('載入中', 'Loading')}</span>`;
        badgeBtn.title = tr(
          '正使用個人 Gemini API 金鑰（BYOK）\n正在背景唯讀統計本機 Token 與估算費用（零配額消耗）',
          'Using personal Gemini API Key (BYOK)\nCalculating local tokens & estimated cost in background (0 quota cost)'
        );
        return;
      }

      let primaryText = fmtUsd(apiSum.today.costUsd);
      const subParts = [];
      if (metric === 'month_cost') {
        const targetBucket = apiSum.hasCustomStart ? apiSum.sinceStart : apiSum.thisMonth;
        const lbl = apiSum.hasCustomStart ? tr('起算', 'Since') : tr('本月', 'Month');
        primaryText = fmtUsd(targetBucket.costUsd);
        if (isDetailed) {
          subParts.push(lbl);
          subParts.push(fmtTwd(targetBucket.costTwd));
        } else {
          subParts.push(lbl);
        }
      } else if (metric === 'today_tokens') {
        primaryText = fmtTokens(apiSum.today.totalTokens);
        subParts.push(isDetailed ? `${tr('今日', 'Today')} · ${fmtUsd(apiSum.today.costUsd)}` : tr('今日', 'Today'));
      } else {
        // 預設：今日估算費用（USD）
        primaryText = fmtUsd(apiSum.today.costUsd);
        if (isDetailed) {
          subParts.push(fmtTwd(apiSum.today.costTwd));
          subParts.push(fmtTokens(apiSum.today.totalTokens));
        } else {
          subParts.push(tr('今日', 'Today'));
        }
      }

      const subHtml = subParts.length ? `<span class="sub">${escHtml(subParts.join(' · '))}</span>` : '';
      badgeBtn.innerHTML = [
        '<span class="api-key-ico" aria-hidden="true">🔑</span>',
        '<span class="model">API</span>',
        `<span class="api-val">${escHtml(primaryText)}</span>`,
        subHtml
      ].join('');

      const liveReset = badge && badge.resetAtMs ? parser.formatResetMeta(badge.resetAtMs, Date.now()) : null;
      const tipLines = [
        `🔑 ${tr('Gemini API 金鑰（BYOK）即時用量', 'Gemini API Key (BYOK) Live Usage')}${state.apiKeySuffix ? `（••••${state.apiKeySuffix}）` : ''}`,
        `${tr('今日估算', 'Est. Today')}：${fmtUsd(apiSum.today.costUsd)}（${fmtTwd(apiSum.today.costTwd)}）｜${fmtTokens(apiSum.today.totalTokens)} Token（${apiSum.today.calls}${tr(' 次', ' calls')}）`,
        `${apiSum.hasCustomStart ? tr('自起算日起', 'Since Start') : tr('本月累計', 'This Month')}：${fmtUsd((apiSum.hasCustomStart ? apiSum.sinceStart : apiSum.thisMonth).costUsd)}（${fmtTwd((apiSum.hasCustomStart ? apiSum.sinceStart : apiSum.thisMonth).costTwd)}）`,
        apiSum.currentConv ? `${tr('目前對話', 'Current Chat')}：${fmtUsd(apiSum.currentConv.costUsd)}（${fmtTokens(apiSum.currentConv.totalTokens)} Token）` : null,
        badge ? `${tr('原方案', 'Plan')} ${badge.poolTitle}：${badge.percentText}${liveReset && liveReset.hasResetTime ? `（${liveReset.countdownText}）` : ''}` : null,
        tr('點擊展開監控面板（含 AI Studio／GCP 帳單捷徑與各對話明細）', 'Click to open monitor panel (AI Studio / GCP Billing & per-chat details)')
      ].filter(Boolean);
      badgeBtn.title = tipLines.join('\n');
      return;
    }

    badgeBtn.classList.remove('api-mode');

    if (!badge) {
      const label = state.loading ? tr('讀取配額...', 'Loading...') : (state.lastError ? tr('配額重試', 'Retry Quota') : tr('模型用量', 'Quota'));
      badgeBtn.innerHTML = `${buildRingSvg(null, 'unknown', state.loading)}<span class="model">${escHtml(label)}</span>`;
      badgeBtn.title = state.lastError || tr('點擊檢視各模型剩餘用量（唯讀查詢・零用量消耗）', 'Click to inspect remaining model quota (read-only · 0 cost)');
      return;
    }

    const liveReset = badge.resetAtMs ? parser.formatResetMeta(badge.resetAtMs, Date.now()) : null;
    const isDetailed = state.prefs.displayMode === 'detailed';
    const subParts = [];
    if (badge.windowShort && badge.windowShort !== '配額') {
      subParts.push(badge.windowShort);
    }
    if (isDetailed && badge.otherWindowSummary) {
      subParts.push(badge.otherWindowSummary);
    } else if (isDetailed && liveReset && liveReset.hasResetTime) {
      subParts.push(`↻${liveReset.shortCountdown}`);
    }

    const ring = buildRingSvg(badge.remainingFraction, badge.level, state.loading);
    const subHtml = subParts.length ? `<span class="sub">${escHtml(subParts.join(' · '))}</span>` : '';

    badgeBtn.innerHTML = [
      ring,
      `<span class="model">${escHtml(badge.displayName)}</span>`,
      `<span class="pct ${escHtml(badge.level)}">${escHtml(badge.percentText)}</span>`,
      subHtml
    ].join('');

    const tipLines = [
      `${badge.poolTitle}：${tr('剩餘 ', 'Remaining ')}${badge.percentText}（${badge.levelLabel}）`,
      liveReset && liveReset.hasResetTime ? `${tr('重置時間', 'Resets')}: ${liveReset.countdownText}（${liveReset.resetClockText}）` : null,
      tr('點擊展開監控面板（左上角可開各對話詳細花費）', 'Click to open monitor panel (Detailed Usage in top-left)')
    ].filter(Boolean);
    badgeBtn.title = tipLines.join('\n');
  }

  function renderPanel() {
    if (!panelEl) return;
    syncTheme();

    const snap = state.snapshot;
    const nowMs = Date.now();
    const activeBadge = snap
      ? parser.selectToolbarBadge(snap, {
        activeModelHint: state.activeModelHint,
        pinnedPoolKey: state.prefs.pinnedPoolKey,
        windowMode: state.prefs.windowMode
      })
      : null;

    const planName = snap?.plan?.planName || 'Antigravity';
    const creditsText = snap?.plan?.availableCredits != null
      ? ` · ${tr('點數 ', 'Credits ')}${snap.plan.availableCredits}`
      : '';
    const sourceTextMap = {
      passive: tr('被動零請求同步', 'Passive Sync'),
      cache: tr('15秒快取復用', '15s Cache'),
      readonly_rpc: tr('唯讀狀態查詢', 'Read-only RPC'),
      init: tr('待命', 'Idle')
    };

    // 排序規則：已釘選項目永遠置頂最上方；若無釘選則目前顯示池置頂，其餘維持原序
    const orderedPools = snap && Array.isArray(snap.pools)
      ? snap.pools
        .map((pool, idx) => ({ pool, idx }))
        .sort((a, b) => {
          const aPinned = state.prefs.pinnedPoolKey === a.pool.poolKey ? 0 : 1;
          const bPinned = state.prefs.pinnedPoolKey === b.pool.poolKey ? 0 : 1;
          if (aPinned !== bPinned) return aPinned - bPinned;
          const aCur = activeBadge && activeBadge.poolKey === a.pool.poolKey ? 0 : 1;
          const bCur = activeBadge && activeBadge.poolKey === b.pool.poolKey ? 0 : 1;
          if (aCur !== bCur) return aCur - bCur;
          return a.idx - b.idx;
        })
        .map(x => x.pool)
      : [];

    const poolsHtml = orderedPools.length > 0
      ? orderedPools.map(pool => {
        const isCurrent = activeBadge && activeBadge.poolKey === pool.poolKey;
        const isPinned = state.prefs.pinnedPoolKey === pool.poolKey;
        const bucketsHtml = (pool.buckets || []).map(b => {
          const pctNum = typeof b.remainingFraction === 'number'
            ? Math.max(0, Math.min(100, Math.round(b.remainingFraction * 100)))
            : 0;
          const liveReset = b.resetAtMs ? parser.formatResetMeta(b.resetAtMs, nowMs) : null;
          const resetHtml = liveReset && liveReset.hasResetTime
            ? `<div class="reset-line">${tr('重置：', 'Resets: ')}${escHtml(liveReset.countdownText)}（${escHtml(liveReset.resetClockText)}）</div>`
            : '';
          return `
            <div class="bucket-row">
              <div class="bucket-meta">
                <span class="bucket-lbl">${escHtml(b.windowLabel || tr('模型配額', 'Quota'))}</span>
                <span class="bucket-val ${escHtml(b.level)}">${escHtml(b.percentText)} · ${escHtml(b.levelLabel)}</span>
              </div>
              <div class="bar-track">
                <div class="bar-fill ${escHtml(b.level)}" style="width:${pctNum}%"></div>
              </div>
              ${resetHtml}
            </div>
          `;
        }).join('');

        const chipsHtml = (pool.models || []).length > 0
          ? `<div class="model-chips">${pool.models.map(m => {
            const eff = m.efforts && m.efforts.length ? ` (${m.efforts.join('/')})` : '';
            return `<span class="chip">${escHtml(m.productLabel + eff)}</span>`;
          }).join('')}</div>`
          : '';

        return `
          <div class="pool-card ${isCurrent ? 'active' : ''}">
            <div class="pool-top">
              <div class="pool-name-wrap">
                <span class="pool-name">${escHtml(pool.title)}</span>
                ${isCurrent ? `<span class="tag-current">${tr('目前顯示', 'Active')}</span>` : ''}
              </div>
              <button type="button" class="pin-btn ${isPinned ? 'pinned' : ''}" data-action="pin" data-pool="${escHtml(pool.poolKey)}" title="${isPinned ? tr('取消釘選，恢復自動追蹤目前模型', 'Unpin and resume auto-tracking') : tr('釘選此配額池到右上角工具列', 'Pin this pool to the top-right bar')}">
                ${isPinned ? tr('📌 已釘選', '📌 Pinned') : tr('釘選', 'Pin')}
              </button>
            </div>
            ${bucketsHtml || `<div class="reset-line">${tr('狀態：', 'Status: ')}${escHtml(pool.percentText)}</div>`}
            ${chipsHtml}
          </div>
        `;
      }).join('')
      : `<div class="empty-state">${state.loading ? tr('正在安全讀取本機模型配額狀態...', 'Loading local quota status...') : tr('尚未取得配額資料，請點擊右上角「↻ 更新」或確認已登入帳號。', 'No quota data yet. Click Refresh or check your sign-in.')}</div>`;

    const refreshOpts = [
      { v: 0, label: tr('僅手動', 'Manual') },
      { v: 1, label: tr('1分', '1m') },
      { v: 5, label: tr('5分', '5m') },
      { v: 10, label: tr('10分', '10m') }
    ];
    const displayOpts = [
      { v: 'compact', label: tr('精簡', 'Compact') },
      { v: 'detailed', label: tr('詳細', 'Detailed') }
    ];
    const windowOpts = [
      { v: 'auto', label: tr('最緊縮', 'Tightest') },
      { v: '5h', label: '5h' },
      { v: 'weekly', label: '7d' }
    ];

    const chartSvg = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.5" y="8" width="3" height="6.5" rx="0.8" fill="currentColor"/><rect x="6.5" y="4.5" width="3" height="10" rx="0.8" fill="currentColor"/><rect x="11.5" y="1.5" width="3" height="13" rx="0.8" fill="currentColor"/></svg>';

    const apiActive = isApiKeyDisplayActive();
    const apiSum = apiActive ? computeLocalApiUsageSummary() : null;
    const apiModeOpts = [
      { v: 'auto', label: tr('自動', 'Auto') },
      { v: 'on', label: tr('開啟', 'On') },
      { v: 'off', label: tr('關閉', 'Off') }
    ];
    const apiMetricOpts = [
      { v: 'today_cost', label: tr('今日$', 'Today$') },
      { v: 'month_cost', label: tr('本月$', 'Month$') },
      { v: 'today_tokens', label: tr('今日Tok', 'TodayTok') }
    ];

    let apiCardHtml = '';
    if (apiActive && apiSum) {
      const periodBucket = apiSum.hasCustomStart ? apiSum.sinceStart : apiSum.thisMonth;
      const periodTitle = apiSum.hasCustomStart
        ? `${tr('自 ', 'Since ')}${fmtDateTimeShort(apiSum.sinceStartMs)}${tr(' 起', '')}`
        : tr('本月累計', 'This Month');
      const curConvCost = apiSum.currentConv ? fmtUsd(apiSum.currentConv.costUsd) : '—';
      const curConvSub = apiSum.currentConv
        ? `${fmtTokens(apiSum.currentConv.totalTokens)} · ${apiSum.currentConv.calls}${tr('次', ' calls')}`
        : tr('本對話尚無呼叫', 'No calls yet');
      const topModels = (apiSum.today.topModels && apiSum.today.topModels.length > 0)
        ? apiSum.today.topModels.slice(0, 3)
        : (periodBucket.topModels || []).slice(0, 3);
      const topModelsLabel = (apiSum.today.topModels && apiSum.today.topModels.length > 0) ? tr('今日', 'Today') : tr('累計', 'Total');
      const topModelsHtml = topModels.length > 0
        ? `<div class="api-models-mini">${topModels.map(m => `
            <div class="api-model-row">
              <span class="api-model-name">${escHtml(parser.makeShortModelLabel(m.model))}（${topModelsLabel}）</span>
              <span class="api-model-stat">${m.calls}${tr('次', 'x')} · ${fmtTokens(m.totalTokens)} · ${fmtUsd(m.costUsd)}</span>
            </div>`).join('')}</div>`
        : '';

      apiCardHtml = `
        <div class="api-usage-card">
          <div class="api-card-hdr">
            <span class="api-card-title">🔑 ${tr('Gemini API 金鑰用量', 'Gemini API Key Usage')}${state.apiKeySuffix ? ` (••${escHtml(state.apiKeySuffix)})` : ''}</span>
            <span class="api-status-pill"><span class="api-dot"></span>${state.prefs.apiKeyMode === 'on' ? tr('手動檢視', 'Manual') : tr('執行中', 'Active')}</span>
          </div>
          ${apiSum.ready ? `
            <div class="api-kpi-grid">
              <div class="api-kpi">
                <div class="api-kpi-lbl">${tr('今日估算費用', 'Est. Today')}</div>
                <div class="api-kpi-val money">${escHtml(fmtUsd(apiSum.today.costUsd))}</div>
                <div class="api-kpi-sub">${escHtml(fmtTwd(apiSum.today.costTwd))} · ${escHtml(fmtTokens(apiSum.today.totalTokens))}</div>
              </div>
              <div class="api-kpi">
                <div class="api-kpi-lbl">${escHtml(periodTitle)}</div>
                <div class="api-kpi-val">${escHtml(fmtUsd(periodBucket.costUsd))}</div>
                <div class="api-kpi-sub">${escHtml(fmtTwd(periodBucket.costTwd))} · ${escHtml(fmtTokens(periodBucket.totalTokens))}</div>
              </div>
              <div class="api-kpi">
                <div class="api-kpi-lbl">${tr('目前對話', 'Current Chat')}</div>
                <div class="api-kpi-val">${escHtml(curConvCost)}</div>
                <div class="api-kpi-sub">${escHtml(curConvSub)}</div>
              </div>
            </div>
            ${topModelsHtml}
          ` : `<div class="api-note" style="margin-bottom:7px;">${tr('正在唯讀背景彙整本機 API Token 與估算費用，請稍候...', 'Aggregating local API tokens & estimated cost in background...')}</div>`}
          <div class="api-actions">
            <button type="button" class="api-btn primary" data-action="open-detail-today">${tr('📊 各對話明細', '📊 Chat Details')}</button>
            <button type="button" class="api-btn" data-action="open-ext" data-url="${AI_STUDIO_USAGE_URL}" title="${tr('開啟 Google AI Studio 官方 API 用量頁', 'Open Google AI Studio usage page')}">🌐 AI Studio</button>
            <button type="button" class="api-btn" data-action="open-ext" data-url="${GCP_BILLING_URL}" title="${tr('開啟 Google Cloud 實際帳單報表', 'Open Google Cloud Billing report')}">${tr('💳 GCP 帳單', '💳 GCP Billing')}</button>
            <button type="button" class="api-btn" data-action="api-reset-start" title="${apiSum.hasCustomStart ? tr('點擊恢復以本月 1 日起算', 'Click to reset to 1st of month') : tr('以現在時間作為 API 計費起算點', 'Start counting from now')}">${apiSum.hasCustomStart ? tr('↺ 恢復本月', '↺ Reset Month') : tr('⏱ 從現在起算', '⏱ Start Now')}</button>
          </div>
          <div class="api-note">${tr('※ 依本機對話 Token 紀錄與公開參考費率估算（0 配額消耗）；實際扣款以 GCP 帳單為準。', '* Estimated from local token logs & public API rates (0 quota cost). Refer to GCP Billing for actual charges.')}</div>
        </div>
      `;
    }

    panelEl.innerHTML = `
      <div class="hdr">
        <div class="hdr-left-group">
          <button type="button" class="detail-trigger-btn" data-action="open-detail" title="${tr('開啟詳細用量視窗：檢視每個對話花了多少 Token 與估算費用（純唯讀・零額度消耗）', 'Open Detailed Usage: view per-chat tokens & estimated cost (read-only · 0 cost)')}">
            ${chartSvg}
            <span>${tr('詳細資料', 'Details')}</span>
          </button>
          <span class="title">${tr('模型用量', 'Quota')}</span>
          <span class="badge-safe">${tr('零耗費', '0 Cost')}</span>
        </div>
        <button type="button" class="icon-btn" data-action="refresh" ${state.loading ? 'disabled' : ''}>
          ${state.loading ? tr('更新中...', 'Refreshing...') : tr('↻ 更新', '↻ Refresh')}
        </button>
      </div>

      <div class="plan-sub">
        <span>${escHtml(planName + creditsText)}</span>
        ${state.activeModelHint ? `<span>${tr('目前：', 'Active: ')}${escHtml(parser.makeShortModelLabel(state.activeModelHint))}</span>` : ''}
      </div>

      ${state.lastError ? `<div class="banner-err">${escHtml(state.lastError)}</div>` : ''}

      ${apiCardHtml}

      <div class="pool-list">${poolsHtml}</div>

      <div class="prefs-box">
        <div class="pref-row">
          <span>${tr('API 金鑰用量顯示', 'API Key Usage Display')}</span>
          <div class="seg">
            ${apiModeOpts.map(o => `<button type="button" class="${(state.prefs.apiKeyMode || 'auto') === o.v ? 'on' : ''}" data-action="pref" data-key="apiKeyMode" data-val="${o.v}">${o.label}</button>`).join('')}
          </div>
        </div>
        ${apiActive ? `
        <div class="pref-row">
          <span>${tr('API 膠囊指標', 'API Pill Metric')}</span>
          <div class="seg">
            ${apiMetricOpts.map(o => `<button type="button" class="${(state.prefs.apiBadgeMetric || 'today_cost') === o.v ? 'on' : ''}" data-action="pref" data-key="apiBadgeMetric" data-val="${o.v}">${o.label}</button>`).join('')}
          </div>
        </div>
        ` : ''}
        <div class="pref-row">
          <span>${tr('介面語言', 'UI Language')}</span>
          <div class="seg">
            <button type="button" class="${(state.prefs.uiLanguage || 'auto') === 'auto' ? 'on' : ''}" data-action="pref" data-key="uiLanguage" data-val="auto">${tr('自動', 'Auto')}</button>
            <button type="button" class="${state.prefs.uiLanguage === 'zh-TW' ? 'on' : ''}" data-action="pref" data-key="uiLanguage" data-val="zh-TW">繁中</button>
            <button type="button" class="${state.prefs.uiLanguage === 'en' ? 'on' : ''}" data-action="pref" data-key="uiLanguage" data-val="en">EN</button>
          </div>
        </div>
        <div class="pref-row">
          <span>${tr('自動同步（唯讀零耗費）', 'Auto Sync (0 Quota)')}</span>
          <div class="seg">
            ${refreshOpts.map(o => `<button type="button" class="${Number(state.prefs.autoRefreshMinutes) === o.v ? 'on' : ''}" data-action="pref" data-key="autoRefreshMinutes" data-val="${o.v}">${o.label}</button>`).join('')}
          </div>
        </div>
        <div class="pref-row">
          <span>${tr('送出前智慧模型建議', 'Pre-Send Model Advisor')}</span>
          <div class="seg">
            <button type="button" class="${state.prefs.preSendAdvice !== false ? 'on' : ''}" data-action="pref" data-key="preSendAdvice" data-val="on">${tr('開啟', 'On')}</button>
            <button type="button" class="${state.prefs.preSendAdvice === false ? 'on' : ''}" data-action="pref" data-key="preSendAdvice" data-val="off">${tr('關閉', 'Off')}</button>
          </div>
        </div>
        <div class="pref-row">
          <span>${tr('右上角顯示樣式', 'Badge Style')}</span>
          <div class="seg">
            ${displayOpts.map(o => `<button type="button" class="${state.prefs.displayMode === o.v ? 'on' : ''}" data-action="pref" data-key="displayMode" data-val="${o.v}">${o.label}</button>`).join('')}
          </div>
        </div>
        <div class="pref-row">
          <span>${tr('優先顯示視窗', 'Primary Window')}</span>
          <div class="seg">
            ${windowOpts.map(o => `<button type="button" class="${state.prefs.windowMode === o.v ? 'on' : ''}" data-action="pref" data-key="windowMode" data-val="${o.v}">${o.label}</button>`).join('')}
          </div>
        </div>
      </div>

      <div class="footer">
        <span>${tr('更新：', 'Updated: ')}${escHtml(formatLastUpdated(snap?.fetchedAtMs))}（${escHtml(sourceTextMap[state.lastSource] || tr('唯讀', 'Read-only'))}）</span>
        <span>${state.meta.l10nEnabled ? tr('自訂繁中 · ', 'Custom L10N · ') : tr('原生介面 · ', 'Native UI · ')}v${escHtml(state.meta.toolVersion || '2.0.0')}</span>
      </div>
    `;
  }

  // ============================================================================
  // 6.5 設定頁「模型與用量」API 金鑰區塊下方直接嵌入即時用量卡片（Shadow DOM 隔離）
  // ============================================================================
  const SETTINGS_CARD_STYLES = `
    :host {
      display: block;
      margin-top: 6px;
      margin-bottom: 10px;
      width: 100%;
      box-sizing: border-box;
      font-family: "Segoe UI", "Microsoft JhengHei UI", "PingFang TC", system-ui, sans-serif;
      --bg: rgba(52, 211, 153, 0.07);
      --card: rgba(255, 255, 255, 0.04);
      --border: rgba(52, 211, 153, 0.30);
      --sub-border: rgba(255, 255, 255, 0.10);
      --fg: #f4f4f5;
      --fg2: #d4d4d8;
      --muted: #9ca3af;
      --ok: #34d399;
      --accent: #60a5fa;
      --accent-bg: rgba(96, 165, 250, 0.14);
      --accent-border: rgba(96, 165, 250, 0.35);
      --btn-bg: rgba(255, 255, 255, 0.07);
      --btn-hover: rgba(255, 255, 255, 0.14);
    }
    :host([data-theme="light"]) {
      --bg: rgba(5, 150, 105, 0.06);
      --card: rgba(15, 23, 42, 0.035);
      --border: rgba(5, 150, 105, 0.30);
      --sub-border: rgba(15, 23, 42, 0.12);
      --fg: #18181b;
      --fg2: #3f3f46;
      --muted: #71717a;
      --ok: #059669;
      --accent: #2563eb;
      --accent-bg: rgba(37, 99, 235, 0.10);
      --accent-border: rgba(37, 99, 235, 0.30);
      --btn-bg: rgba(15, 23, 42, 0.05);
      --btn-hover: rgba(15, 23, 42, 0.11);
    }
    .box {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px 12px;
      color: var(--fg);
      box-sizing: border-box;
      width: 100%;
    }
    .hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 7px;
      flex-wrap: wrap;
    }
    .hdr-title {
      font-size: 12px;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
    }
    .pill {
      font-size: 10px;
      font-weight: 600;
      color: var(--ok);
      background: rgba(52, 211, 153, 0.14);
      border: 1px solid var(--border);
      padding: 1px 7px;
      border-radius: 999px;
      white-space: nowrap;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 6px;
      margin-bottom: 8px;
    }
    .kpi {
      background: var(--card);
      border: 1px solid var(--sub-border);
      border-radius: 8px;
      padding: 6px 7px;
      min-width: 0;
      box-sizing: border-box;
    }
    .kpi-lbl {
      font-size: 9.5px;
      color: var(--muted);
      margin-bottom: 2px;
      white-space: nowrap;
      letter-spacing: -0.01em;
    }
    .kpi-val {
      font-size: 13.5px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: var(--fg);
      white-space: nowrap;
      letter-spacing: -0.02em;
    }
    .kpi-val.money { color: var(--ok); }
    .kpi-sub {
      font-size: 9.5px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
      margin-top: 2px;
      white-space: nowrap;
      letter-spacing: -0.01em;
    }
    .models {
      background: var(--card);
      border: 1px solid var(--sub-border);
      border-radius: 8px;
      padding: 7px 10px;
      margin-bottom: 8px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .m-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      font-size: 11px;
      color: var(--fg2);
    }
    .m-name {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .m-stat {
      font-variant-numeric: tabular-nums;
      color: var(--muted);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .acts {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 6px;
    }
    .btn {
      all: unset;
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      font-weight: 600;
      padding: 5px 9px;
      border-radius: 6px;
      background: var(--btn-bg);
      border: 1px solid var(--sub-border);
      color: var(--fg2);
      cursor: pointer;
      white-space: nowrap;
    }
    .btn:hover { background: var(--btn-hover); color: var(--fg); border-color: var(--accent-border); }
    .btn.primary { background: var(--accent-bg); border-color: var(--accent-border); color: var(--accent); }
    .note { font-size: 10px; color: var(--muted); line-height: 1.4; }
  `;

  function handleSettingsCardClick(ev) {
    const btn = ev.target?.closest?.('[data-saction]');
    if (!btn) return;
    ev.stopPropagation();
    const act = btn.getAttribute('data-saction');
    if (act === 'open-detail') {
      state.detailRange = 'today';
      openDetailModal();
    } else if (act === 'refresh') {
      loadConversationUsage({ force: true, silent: false, trigger: 'settings_api_refresh' });
    } else if (act === 'open-ext') {
      openSafeExternalUrl(btn.getAttribute('data-url'));
    } else if (act === 'reset-start') {
      const nextStart = Number(state.prefs.apiBillingStartMs || 0) > 0 ? 0 : Date.now();
      updatePrefs({ apiBillingStartMs: nextStart });
      loadConversationUsage({ force: true, silent: true, trigger: 'settings_api_reset_start' });
    }
  }

  function syncSettingsApiUsageCard() {
    if (!document.body) return;
    const anchor = findSettingsApiKeyCardContainer();
    const existing = document.getElementById(SETTINGS_API_HOST_ID);
    const shouldShow = Boolean(anchor) && isApiKeyDisplayActive();

    if (!shouldShow) {
      if (existing) existing.remove();
      return;
    }

    let cardHost = existing;
    if (!cardHost) {
      cardHost = document.createElement('div');
      cardHost.id = SETTINGS_API_HOST_ID;
      cardHost.setAttribute('data-agy-quota-settings-card', '1');
      const sr = cardHost.attachShadow({ mode: 'open' });
      const styleEl = document.createElement('style');
      styleEl.textContent = SETTINGS_CARD_STYLES;
      const rootDiv = document.createElement('div');
      rootDiv.className = 'box';
      rootDiv.addEventListener('click', handleSettingsCardClick);
      sr.appendChild(styleEl);
      sr.appendChild(rootDiv);
    }

    // 依使用者指示：徹底移除「模型選擇器下拉選單」內的內嵌卡片（避免窄版選單裁切文字）
    // 僅在獨立的「設定 > 模型與用量」頁面內完整顯示即時 API 用量卡片！
    const isInsideMenuOrPopper = Boolean(
      anchor.closest?.('[data-testid="model-selector-panel"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], [data-state="open"]')
    );
    if (isInsideMenuOrPopper) {
      if (existing) existing.remove();
      return;
    }

    const parent = anchor.parentNode;
    if (parent) {
      // 一般設定頁：插入於 anchor 下方（與原生設定頁自然流式銜接）
      if (cardHost.previousElementSibling !== anchor) {
        parent.insertBefore(cardHost, anchor.nextSibling);
      }
    }

    const theme = state.isLightTheme ? 'light' : 'dark';
    if (cardHost.getAttribute('data-theme') !== theme) {
      cardHost.setAttribute('data-theme', theme);
    }

    const rootDiv = cardHost.shadowRoot && cardHost.shadowRoot.querySelector('.box');
    if (!rootDiv) return;

    const apiSum = computeLocalApiUsageSummary();
    const periodBucket = apiSum.hasCustomStart ? apiSum.sinceStart : apiSum.thisMonth;
    const periodLabel = apiSum.hasCustomStart
      ? `自 ${fmtDateTimeShort(apiSum.sinceStartMs)} 起`
      : '本月累計估算';
    const hitPct = Math.round((apiSum.today.cacheHitRate || periodBucket.cacheHitRate || 0) * 100);
    const topModels = (apiSum.today.topModels && apiSum.today.topModels.length > 0)
      ? apiSum.today.topModels
      : (periodBucket.topModels || []);
    const topScope = (apiSum.today.topModels && apiSum.today.topModels.length > 0) ? '今日' : '累計';

    rootDiv.innerHTML = `
      <div class="hdr">
        <span class="hdr-title">🔑 Gemini API 金鑰即時用量（本機零耗費統計）</span>
        <span class="pill">AntigravityQuotaBar v${escHtml(state.meta.toolVersion || '1.8.4')}</span>
      </div>
      ${apiSum.ready ? `
        <div class="grid">
          <div class="kpi">
            <div class="kpi-lbl">今日估算費用</div>
            <div class="kpi-val money">${escHtml(fmtUsd(apiSum.today.costUsd))}</div>
            <div class="kpi-sub">約 ${escHtml(fmtTwd(apiSum.today.costTwd))}</div>
          </div>
          <div class="kpi">
            <div class="kpi-lbl">今日消耗 Token</div>
            <div class="kpi-val">${escHtml(fmtTokens(apiSum.today.totalTokens))}</div>
            <div class="kpi-sub">${apiSum.today.calls} 次呼叫 · ${apiSum.today.conversationCount} 對話</div>
          </div>
          <div class="kpi">
            <div class="kpi-lbl">${escHtml(periodLabel)}</div>
            <div class="kpi-val">${escHtml(fmtUsd(periodBucket.costUsd))}</div>
            <div class="kpi-sub">約 ${escHtml(fmtTwd(periodBucket.costTwd))} · ${escHtml(fmtTokens(periodBucket.totalTokens))}</div>
          </div>
          <div class="kpi">
            <div class="kpi-lbl">快取命中率</div>
            <div class="kpi-val">${hitPct}%</div>
            <div class="kpi-sub">本月共 ${apiSum.thisMonth.calls} 次 API 呼叫</div>
          </div>
        </div>
        ${topModels.length > 0 ? `
          <div class="models">
            ${topModels.slice(0, 4).map(m => `
              <div class="m-row">
                <span class="m-name">${escHtml(m.model)}（${topScope}）</span>
                <span class="m-stat">${m.calls} 次 · ${fmtTokens(m.totalTokens)} Token · ${fmtUsd(m.costUsd)}（${fmtTwd(m.costTwd)}）</span>
              </div>
            `).join('')}
          </div>
        ` : ''}
      ` : '<div class="note" style="margin-bottom:8px;">正在背景唯讀彙整本機對話 Token 紀錄，請稍候或點下方「立即刷新」...</div>'}
      <div class="acts">
        <button type="button" class="btn primary" data-saction="open-detail">📊 開啟詳細對話費用</button>
        <button type="button" class="btn" data-saction="refresh">↻ 立即刷新統計</button>
        <button type="button" class="btn" data-saction="reset-start">${apiSum.hasCustomStart ? '↺ 恢復以本月 1 日起算' : '⏱ 以現在為計費起算點'}</button>
        <button type="button" class="btn" data-saction="open-ext" data-url="${AI_STUDIO_USAGE_URL}">🌐 AI Studio 用量頁</button>
        <button type="button" class="btn" data-saction="open-ext" data-url="${GCP_BILLING_URL}">💳 GCP 帳單報表</button>
      </div>
      <div class="note">※ 費用係由本機對話資料庫（gen_metadata）之輸入／快取／輸出 Token 數與公開 API 參考費率即時估算（純唯讀・零額度消耗）；實際扣款金額請以 Google Cloud 帳單為準。</div>
    `;
  }

  // ============================================================================
  // 7. 詳細對話花費統計視窗篩選與渲染
  // ============================================================================
  function getFilteredDetailData() {
    const report = state.detailReport;
    if (!report || !Array.isArray(report.conversations)) {
      return null;
    }
    const now = new Date();
    const nowMs = Date.now();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const min7d = nowMs - 7 * 86400000;
    const min30d = nowMs - 30 * 86400000;

    const rangeCounts = { today: 0, '7d': 0, '30d': 0, all: report.conversations.length };
    for (const c of report.conversations) {
      const m = c.lastModifiedMs || 0;
      if (m >= startOfToday) rangeCounts.today += 1;
      if (m >= min7d) rangeCounts['7d'] += 1;
      if (m >= min30d) rangeCounts['30d'] += 1;
    }

    let minMs = 0;
    if (state.detailRange === 'today') minMs = startOfToday;
    else if (state.detailRange === '7d') minMs = min7d;
    else if (state.detailRange === '30d') minMs = min30d;

    const q = String(state.detailQuery || '').trim().toLowerCase();
    const filtered = report.conversations.filter(c => {
      if (minMs > 0 && (c.lastModifiedMs || 0) < minMs) return false;
      if (!q) return true;
      const hay = [
        c.title,
        c.workspaceName,
        c.primaryModel,
        ...(c.byModel || []).map(m => m.model)
      ].join(' ').toLowerCase();
      return hay.includes(q);
    });

    const sorted = filtered.slice().sort((a, b) => {
      if (state.detailSort === 'tokens') return (b.totalTokens || 0) - (a.totalTokens || 0);
      if (state.detailSort === 'cost') return (b.costUsd || 0) - (a.costUsd || 0);
      if (state.detailSort === 'calls') return (b.calls || 0) - (a.calls || 0);
      return (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0);
    });

    // 即時重算區間總覽與模型彙整
    const rate = report.usdToTwdRate || 32;
    let totalCalls = 0, totalInput = 0, totalCache = 0, totalOutput = 0, totalThinking = 0, totalTokens = 0, totalCostUsd = 0;
    const modelMap = new Map();

    for (const c of sorted) {
      totalCalls += c.calls || 0;
      totalInput += c.inputTokens || 0;
      totalCache += c.cacheReadTokens || 0;
      totalOutput += c.outputTokens || 0;
      totalThinking += c.thinkingTokens || 0;
      totalTokens += c.totalTokens || 0;
      totalCostUsd += c.costUsd || 0;
      for (const m of (c.byModel || [])) {
        let agg = modelMap.get(m.model);
        if (!agg) {
          agg = { model: m.model, calls: 0, convs: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, totalTokens: 0, costUsd: 0 };
          modelMap.set(m.model, agg);
        }
        agg.calls += m.calls || 0;
        agg.convs += 1;
        agg.inputTokens += m.inputTokens || 0;
        agg.cacheReadTokens += m.cacheReadTokens || 0;
        agg.outputTokens += m.outputTokens || 0;
        agg.thinkingTokens += m.thinkingTokens || 0;
        agg.totalTokens += m.totalTokens || 0;
        agg.costUsd += m.costUsd || 0;
      }
    }
    const byModel = [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);
    const inputPlusCache = totalInput + totalCache;
    const cacheHitPct = inputPlusCache > 0 ? ((totalCache / inputPlusCache) * 100).toFixed(1) : '0.0';
    const liveAvailableModels = Array.isArray(state.snapshot?.models) ? state.snapshot.models : [];
    const adviceReport = advisor ? advisor.buildGlobalAdviceReport(sorted, rate, liveAvailableModels) : null;

    return {
      conversations: sorted,
      byModel,
      adviceReport,
      rangeCounts,
      rate,
      summary: {
        conversationCount: sorted.length,
        totalCalls,
        totalInput,
        totalCache,
        totalOutput,
        totalThinking,
        totalTokens,
        totalCostUsd,
        totalCostTwd: totalCostUsd * rate,
        cacheHitPct
      }
    };
  }

  function renderDetailModal() {
    if (!modalBoxEl || !state.detailOpen) return;
    syncTheme();

    const activeFocusIsSearch = popoverShadow?.activeElement?.id === 'agy-detail-search';
    const selStart = activeFocusIsSearch ? popoverShadow.activeElement.selectionStart : null;

    const data = getFilteredDetailData();
    const rc = data?.rangeCounts || { today: 0, '7d': 0, '30d': 0, all: 0 };
    const rangeOpts = [
      { v: 'today', label: `今日 (${rc.today})` },
      { v: '7d', label: `近 7 天 (${rc['7d']})` },
      { v: '30d', label: `近 30 天 (${rc['30d']})` },
      { v: 'all', label: `全部 (${rc.all})` }
    ];
    const sortOpts = [
      { v: 'recent', label: '最新' },
      { v: 'tokens', label: 'Token 最多' },
      { v: 'cost', label: '費用最高' },
      { v: 'calls', label: '呼叫最多' }
    ];

    let bodyHtml = '';
    if (state.detailError) {
      bodyHtml += `<div class="banner-err">${escHtml(state.detailError)}</div>`;
    } else if (state.detailReport?.fromCacheFallback) {
      bodyHtml += `<div class="banner-err">ℹ️ ${escHtml(state.detailReport.fallbackReason || '目前先顯示已永久保存的本機歷史紀錄，待服務就緒後可點「↻ 重新整理」補齊最新對話。')}</div>`;
    }

    if (state.detailLoading && !data) {
      bodyHtml += `<div class="empty-state">正在唯讀彙整各對話 Token 用量（使用本機增量快取，零模型配額消耗）...</div>`;
    } else if (data) {
      const s = data.summary;
      bodyHtml += `
        <div class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-lbl">總消耗 Token</div>
            <div class="kpi-val">${escHtml(fmtTokens(s.totalTokens))}</div>
            <div class="kpi-sub">輸入 ${escHtml(fmtTokens(s.totalInput))} · 輸出 ${escHtml(fmtTokens(s.totalOutput))}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-lbl">估算等效 API 費用</div>
            <div class="kpi-val" style="color:var(--ok)">${escHtml(fmtTwd(s.totalCostTwd))}</div>
            <div class="kpi-sub">約 ${escHtml(fmtUsd(s.totalCostUsd))} USD（參考值）</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-lbl">統計對話 / 呼叫次數</div>
            <div class="kpi-val">${s.conversationCount} <span style="font-size:12px;font-weight:600;color:var(--muted)">個對話</span></div>
            <div class="kpi-sub">共 ${s.totalCalls.toLocaleString('zh-TW')} 次模型呼叫</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-lbl">快取命中省量</div>
            <div class="kpi-val" style="color:var(--accent)">${escHtml(s.cacheHitPct)}%</div>
            <div class="kpi-sub">快取 ${escHtml(fmtTokens(s.totalCache))} · 思考 ${escHtml(fmtTokens(s.totalThinking))}</div>
          </div>
        </div>

        <div class="toolbar-row">
          <div class="seg">
            ${rangeOpts.map(o => `<button type="button" class="${state.detailRange === o.v ? 'on' : ''}" data-maction="range" data-val="${o.v}">${o.label}</button>`).join('')}
          </div>
          <div class="seg">
            ${sortOpts.map(o => `<button type="button" class="${state.detailSort === o.v ? 'on' : ''}" data-maction="sort" data-val="${o.v}">${o.label}</button>`).join('')}
          </div>
          <input id="agy-detail-search" class="search-input" type="search" placeholder="搜尋對話標題、專案或模型..." value="${escHtml(state.detailQuery)}" />
        </div>

        <div class="tab-row">
          <div class="seg">
            <button type="button" class="${state.detailTab === 'conversations' ? 'on' : ''}" data-maction="tab" data-val="conversations">💬 每個對話明細 (${data.conversations.length})</button>
            <button type="button" class="${state.detailTab === 'advice' ? 'on' : ''}" data-maction="tab" data-val="advice">💡 智慧模型建議 (${data.adviceReport ? data.adviceReport.actionableCount : 0})</button>
            <button type="button" class="${state.detailTab === 'models' ? 'on' : ''}" data-maction="tab" data-val="models">🤖 依模型統計 (${data.byModel.length})</button>
          </div>
          ${(state.detailLoading || state.detailPreloading) ? '<span style="font-size:11px;color:var(--muted)">背景增量同步中...</span>' : ''}
        </div>
      `;

      if (state.detailTab === 'conversations') {
        if (data.conversations.length === 0) {
          bodyHtml += `<div class="empty-state">此篩選條件下沒有符合的對話紀錄，可切換時間區間為「全部」檢視。</div>`;
        } else {
          const maxTok = Math.max(1, ...data.conversations.map(c => c.totalTokens || 0));
          bodyHtml += `<div class="conv-list">${data.conversations.map(c => {
            const barPct = Math.max(2, Math.round(((c.totalTokens || 0) / maxTok) * 100));
            const expanded = state.expandedConvIds.has(c.cascadeId);
            const adv = data.adviceReport?.byId?.[c.cascadeId] || null;
            const isUpgradeAdv = adv && adv.status === 'upgrade_fit';
            const inlineAdvHtml = adv && adv.status !== 'optimal'
              ? (isUpgradeAdv
                ? `<div class="inline-advice-tag upgrade"><span>🚀 建議改用 <b>${escHtml(adv.recommendedLabel)}</b>${adv.alternativeLabel ? `（或 ${escHtml(adv.alternativeLabel)}）` : ''}</span><span>${escHtml(adv.priorityLabel)}</span></div>`
                : `<div class="inline-advice-tag"><span>💡 建議改用 <b>${escHtml(adv.recommendedLabel)}</b>${adv.alternativeLabel ? `（或 ${escHtml(adv.alternativeLabel)}）` : ''}</span><span>估省 ~${adv.savingPct}%</span></div>`)
              : '';
            const expandedReasonHtml = expanded && adv
              ? `<div class="advice-reasons" style="margin-top:6px">${adv.reasons.map(r => `<div>• ${escHtml(r)}</div>`).join('')}${adv.contextTip ? `<div class="context-tip">⚠️ ${escHtml(adv.contextTip)}</div>` : ''}</div>`
              : '';
            const qu = c.quotaUsage && c.quotaUsage.hasData ? c.quotaUsage : null;
            const quotaDeltaRowHtml = qu
              ? `<div class="quota-delta-row"><span>📉 模型配額變化</span><span class="quota-delta-val">${escHtml(qu.compactSummary)}</span></div>`
              : `<div class="quota-delta-row empty"><span>📉 模型配額變化：尚無即時紀錄（啟用後新對話將自動記錄從幾%扣到幾%）</span></div>`;
            const quotaDetailRows = [];
            if (expanded && qu && Array.isArray(qu.pools)) {
              for (const p of qu.pools) {
                for (const [wLabel, wObj] of [['5h', p.h5], ['7d', p.d7]]) {
                  if (!wObj || !Array.isArray(wObj.segments)) continue;
                  for (const seg of wObj.segments) {
                    quotaDetailRows.push(
                      `<div class="sub-model-row"><span>• ${escHtml(fmtDateTimeShort(seg.endTs || seg.startTs))} · ${escHtml(p.shortTitle)} ${wLabel}</span><span style="color:var(--ok);font-weight:600">${seg.fromPct}% → ${seg.toPct}%（扣 ${seg.deltaPct}%）</span></div>`
                    );
                  }
                }
              }
            }
            const quotaDetailHtml = quotaDetailRows.length > 0
              ? `<div style="margin-top:6px;padding-top:6px;border-top:1px dashed var(--border);display:flex;flex-direction:column;gap:4px">
                  <div style="font-size:10.5px;color:var(--muted);font-weight:600">📉 配額百分比扣減分段紀錄（從幾% → 幾%）</div>
                  ${quotaDetailRows.join('')}
                </div>`
              : '';
            const subagentDetailHtml = expanded && Array.isArray(c.subagents) && c.subagents.length > 0
              ? `<div style="margin-top:6px;padding-top:6px;border-top:1px dashed var(--border);display:flex;flex-direction:column;gap:4px">
                  <div style="font-size:10.5px;color:var(--muted);font-weight:600">🤖 已併入此對話之子代理明細（共 ${c.subagents.length} 個）</div>
                  ${c.subagents.map(sa => `
                    <div class="sub-model-row">
                      <span>• ${escHtml(sa.agentName || 'subagent')}（${sa.calls || 0} 次・${escHtml(parser.makeShortModelLabel(sa.primaryModel || ''))}）</span>
                      <span>${escHtml(fmtTokens(sa.totalTokens))} tok · ${escHtml(fmtTwd((sa.costUsd || 0) * data.rate))}</span>
                    </div>
                  `).join('')}
                </div>`
              : '';
            const modelsDetailHtml = expanded && ((Array.isArray(c.byModel) && c.byModel.length > 0) || subagentDetailHtml || quotaDetailHtml)
              ? `<div class="conv-models-detail">${(c.byModel || []).map(m => `
                  <div class="sub-model-row">
                    <span>• ${escHtml(m.model)}（${m.calls} 次）</span>
                    <span>總 ${escHtml(fmtTokens(m.totalTokens))}（輸入 ${escHtml(fmtTokens(m.inputTokens))} / 快取 ${escHtml(fmtTokens(m.cacheReadTokens))} / 輸出 ${escHtml(fmtTokens(m.outputTokens))}）· ${escHtml(fmtTwd(m.costUsd * data.rate))}</span>
                  </div>
                `).join('')}${quotaDetailHtml}${subagentDetailHtml}${expandedReasonHtml}</div>`
              : '';
            const modelBadges = (c.byModel || []).slice(0, 3).map(m => `<span class="chip">${escHtml(parser.makeShortModelLabel(m.model))}</span>`).join('');
            return `
              <div class="conv-card" data-maction="toggle-conv" data-cid="${escHtml(c.cascadeId)}" title="點擊展開或收合此對話各模型用量拆解、配額扣減與省量建議">
                <div class="conv-top">
                  <div class="conv-title-col">
                    <div class="conv-title">${expanded ? '▾ ' : '▸ '}${escHtml(c.title)}</div>
                    <div class="conv-meta-line">
                      ${c.workspaceName ? `<span class="ws-pill">${escHtml(c.workspaceName)}</span>` : ''}
                      ${c.subagentCount > 0 ? `<span class="ws-pill">含 ${c.subagentCount} 個子代理</span>` : ''}
                      <span>${escHtml(fmtDateTimeShort(c.lastModifiedMs))}</span>
                      <span>· ${c.calls || 0} 次呼叫</span>
                    </div>
                  </div>
                  <div class="conv-right">
                    <div class="conv-tok">${escHtml(fmtTokens(c.totalTokens))} tok</div>
                    <div class="conv-cost">≈ ${escHtml(fmtTwd(c.costTwd))} (${escHtml(fmtUsd(c.costUsd))})</div>
                  </div>
                </div>
                <div class="bar-track"><div class="bar-fill accent" style="width:${barPct}%"></div></div>
                <div class="conv-breakdown">
                  <span>輸入 ${escHtml(fmtTokens(c.inputTokens))} · 快取 ${escHtml(fmtTokens(c.cacheReadTokens))} · 輸出 ${escHtml(fmtTokens(c.outputTokens))}${c.thinkingTokens > 0 ? `（思考 ${escHtml(fmtTokens(c.thinkingTokens))}）` : ''}</span>
                  <span class="model-chips" style="margin-top:0">${modelBadges}</span>
                </div>
                ${quotaDeltaRowHtml}
                ${inlineAdvHtml}
                ${modelsDetailHtml}
              </div>
            `;
          }).join('')}</div>`;
        }
      } else if (state.detailTab === 'advice') {
        const advRep = data.adviceReport;
        if (!advRep || advRep.analyzedCount === 0) {
          bodyHtml += `<div class="empty-state">此區間尚無可分析的模型用量紀錄，請切換時間區間為「近 30 天」或「全部」。</div>`;
        } else {
          const displayItems = state.adviceShowOptimal
            ? [...advRep.actionable, ...advRep.optimal]
            : advRep.actionable;
          const fitBreakdownText = advRep.upgradeFitCount > 0
            ? `（含 ${advRep.savingActionableCount || 0} 個省量降檔・${advRep.upgradeFitCount} 個升檔／適配）`
            : '';
          bodyHtml += `
            <div class="advice-hero">
              <div class="advice-hero-top">
                <span class="advice-hero-title">💡 依據過往 ${advRep.analyzedCount} 個對話分析：發現 ${advRep.actionableCount} 個可優化對話${escHtml(fitBreakdownText)}</span>
                <span class="advice-hero-saving">預估可省約 ${advRep.totalSavingPct}%（≈ ${escHtml(fmtTwd(advRep.totalSavingsTwd))} / ${escHtml(fmtUsd(advRep.totalSavingsUsd))}）</span>
              </div>
              <ul class="strategy-list">
                ${advRep.strategies.map(st => `<li>${escHtml(st)}</li>`).join('')}
              </ul>
            </div>

            <div class="toolbar-row">
              <span style="font-size:11.5px;color:var(--muted)">依現行版本可用模型分析${advRep.liveModelLabels && advRep.liveModelLabels.length ? `（${escHtml(advRep.liveModelLabels.join(' / '))}）` : ''}</span>
              <div class="seg">
                <button type="button" class="${!state.adviceShowOptimal ? 'on' : ''}" data-maction="advice-filter" data-val="actionable">僅看可優化 (${advRep.actionableCount})</button>
                <button type="button" class="${state.adviceShowOptimal ? 'on' : ''}" data-maction="advice-filter" data-val="all">含配置合理 (${advRep.analyzedCount})</button>
              </div>
            </div>
          `;
          if (displayItems.length === 0) {
            bodyHtml += `<div class="empty-state">🎉 太棒了！這個區間內的所有對話模型與思考強度配置都相當精省。</div>`;
          } else {
            bodyHtml += `<div class="conv-list">${displayItems.map(a => {
              const isOpt = a.status === 'optimal';
              const isUp = a.status === 'upgrade_fit';
              const extraOpts = Array.isArray(a.options) && a.options.length > 1
                ? a.options.slice(1).map(o => o.label).join(' ／ ')
                : a.alternativeLabel;
              const switchHtml = isOpt
                ? `<div class="switch-box"><span>目前維持：</span><span class="model-to">${escHtml(a.currentLabel)}</span><span class="model-alt">（配置合適，無須調整）</span></div>`
                : `<div class="switch-box">
                     <span>目前：</span><span class="model-from">${escHtml(a.currentLabel)}</span>
                     <span class="model-arrow">➜</span>
                     <span>建議首選：</span><span class="model-to">${escHtml(a.recommendedLabel)}</span>
                     ${extraOpts ? `<span class="model-alt">（其他建議選項：${escHtml(extraOpts)}）</span>` : ''}
                   </div>`;
              const benefitHtml = isOpt
                ? ''
                : (isUp
                  ? `<div class="conv-cost" style="margin-top:4px;color:var(--accent)">提升推理品質・減少重試</div>`
                  : `<div class="conv-cost" style="margin-top:4px">估省 ~${a.savingPct}%（${escHtml(fmtTwd(a.estimatedSavingsTwd))}）</div>`);
              return `
                <div class="advice-card ${escHtml(a.status)}">
                  <div class="advice-head">
                    <div class="conv-title-col">
                      <div class="conv-title">${escHtml(a.title)}</div>
                      <div class="conv-meta-line">
                        ${a.workspaceName ? `<span class="ws-pill">${escHtml(a.workspaceName)}</span>` : ''}
                        <span>${a.calls} 次呼叫</span>
                        <span>· 平均輸出 ${escHtml(fmtTokens(a.metrics.avgOutputPerCall))}</span>
                        <span>· 平均思考 ${escHtml(fmtTokens(a.metrics.avgThinkingPerCall))}</span>
                        <span>· 單次脈絡 ${escHtml(fmtTokens(a.metrics.avgContextPerCall))}</span>
                      </div>
                    </div>
                    <div class="conv-right">
                      <span class="prio-pill ${escHtml(a.status)}">${escHtml(a.priorityLabel)}</span>
                      ${benefitHtml}
                    </div>
                  </div>
                  ${switchHtml}
                  <div class="advice-reasons">
                    ${a.reasons.map(r => `<div>• ${escHtml(r)}</div>`).join('')}
                  </div>
                  ${a.contextTip ? `<div class="context-tip">⚠️ ${escHtml(a.contextTip)}</div>` : ''}
                </div>
              `;
            }).join('')}</div>`;
          }
        }
      } else {
        if (data.byModel.length === 0) {
          bodyHtml += `<div class="empty-state">此區間尚無模型呼叫紀錄。</div>`;
        } else {
          const maxModelTok = Math.max(1, ...data.byModel.map(m => m.totalTokens || 0));
          bodyHtml += `<div class="conv-list">${data.byModel.map(m => {
            const barPct = Math.max(2, Math.round(((m.totalTokens || 0) / maxModelTok) * 100));
            const sharePct = s.totalTokens > 0 ? ((m.totalTokens / s.totalTokens) * 100).toFixed(1) : '0.0';
            return `
              <div class="conv-card" style="cursor:default">
                <div class="conv-top">
                  <div class="conv-title-col">
                    <div class="conv-title">${escHtml(m.model)}</div>
                    <div class="conv-meta-line">
                      <span>出現於 ${m.convs} 個對話</span>
                      <span>· ${m.calls.toLocaleString('zh-TW')} 次呼叫</span>
                      <span>· 占總量 ${sharePct}%</span>
                    </div>
                  </div>
                  <div class="conv-right">
                    <div class="conv-tok">${escHtml(fmtTokens(m.totalTokens))} tok</div>
                    <div class="conv-cost">≈ ${escHtml(fmtTwd(m.costUsd * data.rate))} (${escHtml(fmtUsd(m.costUsd))})</div>
                  </div>
                </div>
                <div class="bar-track"><div class="bar-fill accent" style="width:${barPct}%"></div></div>
                <div class="conv-breakdown">
                  <span>輸入 ${escHtml(fmtTokens(m.inputTokens))} · 快取 ${escHtml(fmtTokens(m.cacheReadTokens))} · 輸出 ${escHtml(fmtTokens(m.outputTokens))}${m.thinkingTokens > 0 ? `（思考 ${escHtml(fmtTokens(m.thinkingTokens))}）` : ''}</span>
                </div>
              </div>
            `;
          }).join('')}</div>`;
        }
      }
    }

    const cs = state.detailReport?.cacheStats;
    const subMergedText = cs && cs.mergedSubagentCount > 0 ? `・含 ${cs.mergedSubagentCount} 個子代理已併入原對話` : '';
    const cacheInfo = cs
      ? `已永久保存 ${cs.scannedCount} 個歷史對話（即時視窗 ${cs.rpcWindowCount ?? cs.totalAvailable}・封存保留 ${cs.archivedOnlyCount ?? 0}${subMergedText}・更新不遺失）`
      : '點擊任一對話可展開各模型細項（歷史紀錄已永久封存）';

    modalBoxEl.innerHTML = `
      <div class="modal-hdr">
        <div class="modal-title-wrap">
          <span class="modal-title">📊 Antigravity 詳細用量明細</span>
          <span class="badge-safe">本機唯讀統計・零配額消耗</span>
        </div>
        <div class="modal-actions">
          <button type="button" class="icon-btn" data-maction="rescan" ${state.detailLoading ? 'disabled' : ''}>
            ${state.detailLoading ? '掃描中...' : '↻ 重新整理'}
          </button>
          <button type="button" class="close-btn" data-maction="close" title="關閉 (Esc)">✕</button>
        </div>
      </div>
      <div class="modal-body">${bodyHtml}</div>
      <div class="modal-footer">
        <span>${escHtml(cacheInfo)}</span>
        <span>估算費用依公開 API 單價換算（1 USD ≈ NT$${state.detailReport?.usdToTwdRate || 32}），訂閱方案內不另扣款</span>
      </div>
    `;

    if (activeFocusIsSearch) {
      const inp = popoverShadow.getElementById('agy-detail-search');
      if (inp) {
        inp.focus();
        if (selStart !== null) {
          try { inp.setSelectionRange(selStart, selStart); } catch { }
        }
      }
    }
  }

  function handlePanelClick(ev) {
    ev.stopPropagation();
    const btn = ev.target?.closest?.('[data-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    if (action === 'open-detail') {
      openDetailModal();
    } else if (action === 'open-detail-today') {
      state.detailRange = 'today';
      openDetailModal();
    } else if (action === 'open-ext') {
      openSafeExternalUrl(btn.getAttribute('data-url'));
    } else if (action === 'api-reset-start') {
      const nextStart = Number(state.prefs.apiBillingStartMs || 0) > 0 ? 0 : Date.now();
      updatePrefs({ apiBillingStartMs: nextStart });
      loadConversationUsage({ force: true, silent: true, trigger: 'panel_api_reset_start' });
    } else if (action === 'refresh') {
      refreshSnapshot({ force: true, trigger: 'manual' });
      loadConversationUsage({ force: false, silent: true, trigger: 'manual_panel_refresh' });
    } else if (action === 'pin') {
      const pool = btn.getAttribute('data-pool') || 'auto';
      const next = state.prefs.pinnedPoolKey === pool ? 'auto' : pool;
      updatePrefs({ pinnedPoolKey: next });
    } else if (action === 'pref') {
      const key = btn.getAttribute('data-key');
      const rawVal = btn.getAttribute('data-val');
      if (key === 'preSendAdvice') {
        updatePrefs({ preSendAdvice: rawVal !== 'off' });
      } else if (key === 'autoRefreshMinutes') {
        updatePrefs({ autoRefreshMinutes: Number(rawVal) });
      } else if (key === 'displayMode' || key === 'windowMode' || key === 'apiKeyMode' || key === 'apiBadgeMetric' || key === 'uiLanguage') {
        updatePrefs({ [key]: rawVal });
      }
    }
  }

  function handleModalClick(ev) {
    ev.stopPropagation();
    const el = ev.target?.closest?.('[data-maction]');
    if (!el) return;
    const act = el.getAttribute('data-maction');
    if (act === 'close') {
      closeDetailModal();
    } else if (act === 'rescan') {
      loadConversationUsage({ force: true });
    } else if (act === 'range') {
      state.detailRange = el.getAttribute('data-val') || 'all';
      updatePrefs({ detailRange: state.detailRange });
      renderDetailModal();
    } else if (act === 'sort') {
      state.detailSort = el.getAttribute('data-val') || 'recent';
      renderDetailModal();
    } else if (act === 'tab') {
      state.detailTab = el.getAttribute('data-val') || 'conversations';
      renderDetailModal();
    } else if (act === 'advice-filter') {
      state.adviceShowOptimal = el.getAttribute('data-val') === 'all';
      renderDetailModal();
    } else if (act === 'toggle-conv') {
      const cid = el.getAttribute('data-cid');
      if (cid) {
        if (state.expandedConvIds.has(cid)) state.expandedConvIds.delete(cid);
        else state.expandedConvIds.add(cid);
        renderDetailModal();
      }
    }
  }

  function handleModalInput(ev) {
    if (ev.target && ev.target.id === 'agy-detail-search') {
      state.detailQuery = ev.target.value || '';
      renderDetailModal();
    }
  }

  function renderAll() {
    ensureDomCreated();
    renderBadge();
    syncSettingsApiUsageCard();
    if (state.panelOpen) {
      positionPanel();
      renderPanel();
    }
  }

  // ============================================================================
  // 8. 啟動生命週期與事件清理
  // ============================================================================
  function bindGlobalListeners() {
    let byokDomTimer = null;
    const scheduleByokDomCheck = (delayMs = 220) => {
      if (byokDomTimer) clearTimeout(byokDomTimer);
      byokDomTimer = setTimeout(() => {
        byokDomTimer = null;
        const prev = state.apiKeyLiveDetected;
        detectByokApiKeyStateFromDom();
        syncSettingsApiUsageCard();
        if (prev !== state.apiKeyLiveDetected) renderBadge();
      }, delayMs);
    };

    document.addEventListener('click', ev => {
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
      const insideSelf = path.includes(hostEl) || path.includes(popoverHost);
      if (state.panelOpen && !insideSelf) {
        togglePanel(false);
      }
      if (!insideSelf) {
        scheduleByokDomCheck(180);
      }
    }, true);

    // 鍵盤切換選單／設定頁或 DOM 動態掛載彈窗時也能自動偵測 BYOK 金鑰狀態
    if (document.body && typeof MutationObserver === 'function') {
      let mutQueued = false;
      const byokObserver = new MutationObserver(() => {
        if ((state.prefs.apiKeyMode || 'auto') !== 'auto') return;
        if (mutQueued) return;
        mutQueued = true;
        setTimeout(() => {
          mutQueued = false;
          const prev = state.apiKeyLiveDetected;
          detectByokApiKeyStateFromDom();
          syncSettingsApiUsageCard();
          if (prev !== state.apiKeyLiveDetected) renderBadge();
        }, 700);
      });
      byokObserver.observe(document.body, { childList: true, subtree: true });
    }

    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') {
        if (state.gateOpen && state.gateResolve) state.gateResolve({ action: 'cancel' });
        else if (state.detailOpen) closeDetailModal();
        else if (state.panelOpen) togglePanel(false);
      }
    });

    window.addEventListener('resize', () => {
      mountHostToToolbar();
      if (state.panelOpen) positionPanel();
    }, { passive: true });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        renderBadge();
      }
    });

    window.addEventListener('beforeunload', () => {
      if (state.overlayActive) {
        state.panelOpen = false;
        state.detailOpen = false;
        syncNativeOverlayZOrder(true);
      }
    });
  }

  async function bootstrap() {
    installPassiveFetchObserver();
    installComposerPreSendGate();
    bindGlobalListeners();
    await loadInitialPrefsAndMeta();
    notifyMainTurnActivity('active');

    const tryMount = () => {
      if (!document.body) return;
      ensureDomCreated();
      renderBadge();
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', tryMount, { once: true });
    } else {
      tryMount();
    }

    state.mountTimer = setInterval(() => {
      if (!document.body) return;
      if (!hostEl || !document.contains(hostEl)) {
        ensureDomCreated();
      } else {
        mountHostToToolbar();
      }
      renderBadge();
      syncSettingsApiUsageCard();
      if (state.panelOpen) renderPanel();
      notifyMainTurnActivity('active');
    }, 5000);

    restartAutoRefreshTimer();

    setTimeout(() => {
      if (!state.snapshot) {
        refreshSnapshot({ force: false, trigger: 'startup' });
      }
    }, 1500);

    // 啟動後 3.2 秒於背景靜默預先載入一次詳細資料明細（純唯讀增量快取・零配額消耗，確保首次點開「詳細資料」即 0 毫秒秒開）
    setTimeout(() => {
      if (!state.detailReport) {
        loadConversationUsage({ force: false, silent: true, trigger: 'startup_preload' });
      }
    }, 3200);
  }

  bootstrap();
})();
