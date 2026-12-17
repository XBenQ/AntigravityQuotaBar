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

  const state = {
    prefs: {
      autoRefreshMinutes: 5,
      syncAfterTurn: true,
      displayMode: 'compact',
      windowMode: 'auto',
      pinnedPoolKey: 'auto',
      detailRange: 'all',
      preSendAdvice: true
    },
    meta: {
      toolVersion: '1.7.0',
      hostVersion: '',
      l10nEnabled: true,
      zeroCostMode: true
    },
    rawUserStatus: null,
    rawQuotaSummary: null,
    snapshot: null,
    lastSource: 'init',
    lastError: null,
    loading: false,
    panelOpen: false,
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
              conversationStats: conv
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

  function extractEffortFromText(text) {
    const s = String(text || '');
    if (/\bextra\s*high\b|\bxhigh\b|\bx\s*high\b/i.test(s)) return 'XHigh';
    if (/\bhigh\b|\bthinking\b/i.test(s)) return 'High';
    if (/\bmedium\b/i.test(s)) return 'Medium';
    if (/\blow\b|\bfast\b|\bminimal\b/i.test(s)) return 'Low';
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
        const aria = String(el.getAttribute?.('aria-label') || '');
        const text = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        const combined = `${text} ${aria}`.trim();
        if (!combined) return '';

        const effort = explicitEffort || extractEffortFromText(combined);
        const normComb = parser.normalizeLookup(combined);

        for (const m of known) {
          const normProd = parser.normalizeLookup(m.productLabel);
          if (normProd && normComb.includes(normProd)) {
            return effort ? `${m.productLabel} (${effort})` : m.productLabel;
          }
        }
        // 若尚未載入 snapshot，仍從文字解析常見系列名
        const fallbackMatch = combined.match(/(Gemini\s*4\s*(?:Neon|Carbon|Hydrogen|Argon)|Claude\s*(?:Opus|Sonnet|Haiku)\s*[\d.]+|Orchestrator)/i);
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
    const t = String(elText || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const eff = String(targetEffort || '').trim().toLowerCase();
    if (!t || !eff) return false;
    if (eff === 'xhigh' || eff === 'extra high') return /\bextra\s*high\b|\bxhigh\b/i.test(t);
    if (eff === 'high') return /\bhigh\b/i.test(t) && !/\bextra\s*high\b|\bxhigh\b/i.test(t);
    if (eff === 'medium') return /\bmedium\b/i.test(t);
    if (eff === 'low') return /\blow\b/i.test(t);
    return t.includes(eff);
  }

  function findVisibleMenuElements(selectors) {
    const out = [];
    for (const el of document.querySelectorAll(selectors)) {
      if (el.closest(`#${HOST_ID}, #${POPOVER_ID}`)) continue;
      const r = el.getBoundingClientRect?.();
      if (r && r.width > 0 && r.height > 0) out.push(el);
    }
    return out;
  }

  /**
   * 透過宿主原生模型選單切換至指定模型與思考強度（完全相容二進位 Protobuf 傳輸）
   */
  async function switchHostModelViaDom(composerEl, targetBaseModel, targetEffort) {
    const trigger = findModelTriggerEl(composerEl);
    if (!trigger) return false;

    const normTargetBase = parser.normalizeLookup(targetBaseModel);
    const wantOrchestrator = /orchestrator/i.test(targetBaseModel);

    try {
      trigger.click();
      let modelItem = null;
      for (let attempt = 0; attempt < 8; attempt++) {
        await waitMs(50);
        const items = findVisibleMenuElements('[data-testid="model-selector-item"], [role="menuitem"], [role="option"]');
        for (const el of items) {
          const txt = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          const norm = parser.normalizeLookup(txt);
          if (!norm || !norm.includes(normTargetBase)) continue;
          if (!wantOrchestrator && norm.includes('orchestrator')) continue;
          modelItem = el;
          break;
        }
        if (modelItem) break;
      }

      if (!modelItem) {
        // 找不到選項時關閉選單
        try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch { }
        return false;
      }

      // 先懸停展開右側思考強度子選單（Antigravity v2.40.0 模型選單設計）
      try {
        modelItem.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
        modelItem.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        modelItem.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        modelItem.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      } catch { }

      let effortClicked = false;
      if (targetEffort && targetEffort !== 'Standard') {
        const findAndClickEffort = async (maxLoops) => {
          for (let i = 0; i < maxLoops; i++) {
            await waitMs(50);
            const effNodes = findVisibleMenuElements(
              '[data-testid="model-selector-effort-option"], [data-effort], [role="menuitem"], [role="option"]'
            );
            for (const node of effNodes) {
              if (node === modelItem || node.contains(modelItem)) continue;
              const txt = String(node.getAttribute?.('data-effort') || node.innerText || node.textContent || '').trim();
              // 子選單的強度項目文字通常精簡（如 "Medium"、"Low"、"High"、"Extra High"）
              if (txt.length <= 36 && effortMatchesElementText(txt, targetEffort)) {
                node.click();
                return true;
              }
            }
          }
          return false;
        };

        effortClicked = await findAndClickEffort(5);
        if (!effortClicked) {
          // 若懸停未展開子選單，改以點擊模型項目本身（部分版本點選即切換或展開強度）
          modelItem.click();
          effortClicked = await findAndClickEffort(5);
        }
      } else {
        modelItem.click();
        effortClicked = true;
      }

      await waitMs(140);
      const afterSpec = detectActiveModelSpecFromDom(composerEl);
      const afterNorm = parser.normalizeLookup(afterSpec);
      const baseOk = afterNorm.includes(normTargetBase);
      const effOk = !targetEffort || targetEffort === 'Standard' || effortMatchesElementText(afterSpec, targetEffort);
      return Boolean(baseOk && (effOk || effortClicked));
    } catch {
      return false;
    }
  }

  function triggerComposerSend(composerEl, sendBtnFallback = null) {
    state.bypassGateUntil = Date.now() + 2000;
    notifyMainTurnActivity('turn_start', composerEl);
    schedulePostTurnReadOnlySync();

    const btn =
      composerEl?.querySelector?.('button[data-testid="send-button"]') ||
      sendBtnFallback ||
      document.querySelector('.surface-composer button[data-testid="send-button"]');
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

    const currentLabel = detectActiveModelSpecFromDom(composerEl);
    const liveModels = Array.isArray(state.snapshot?.models) ? state.snapshot.models : [];
    if (!currentLabel || liveModels.length === 0) {
      notifyMainTurnActivity('turn_start', composerEl);
      schedulePostTurnReadOnlySync();
      return;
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
      conversationStats: conv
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
        baseModel: advice.recommendedBaseModel,
        effort: advice.recommendedEffort
      };
      const switched = await switchHostModelViaDom(composerEl, chosenOpt.baseModel, chosenOpt.effort);
      if (switched) {
        triggerComposerSend(composerEl, sendBtnFallback);
      } else {
        // 若宿主新版選單結構改變導致自動點擊未成功，幫使用者展開模型選單並保留文字不送出浪費額度
        const trig = findModelTriggerEl(composerEl);
        if (trig) trig.click();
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

      popoverShadow.appendChild(pStyle);
      popoverShadow.appendChild(panelEl);
      popoverShadow.appendChild(modalBackdropEl);
      popoverShadow.appendChild(gateBackdropEl);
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
        if (typeof opt.remainingPct === 'number') subParts.push(`目前池剩餘 ${opt.remainingPct}%`);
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

    const detected = detectActiveModelFromDom();
    if (detected) state.activeModelHint = detected;

    const badge = state.snapshot
      ? parser.selectToolbarBadge(state.snapshot, {
        activeModelHint: state.activeModelHint,
        pinnedPoolKey: state.prefs.pinnedPoolKey,
        windowMode: state.prefs.windowMode
      })
      : null;

    if (!badge) {
      const label = state.loading ? '讀取配額...' : (state.lastError ? '配額重試' : '模型用量');
      badgeBtn.innerHTML = `${buildRingSvg(null, 'unknown', state.loading)}<span class="model">${escHtml(label)}</span>`;
      badgeBtn.title = state.lastError || '點擊檢視各模型剩餘用量（唯讀查詢・零用量消耗）';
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
      `${badge.poolTitle}：剩餘 ${badge.percentText}（${badge.levelLabel}）`,
      liveReset && liveReset.hasResetTime ? `重置時間：${liveReset.countdownText}（${liveReset.resetClockText}）` : null,
      '點擊展開監控面板（左上角可開各對話詳細花費）'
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
      ? ` · 點數 ${snap.plan.availableCredits}`
      : '';
    const sourceTextMap = {
      passive: '被動零請求同步',
      cache: '15秒快取復用',
      readonly_rpc: '唯讀狀態查詢',
      init: '待命'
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
            ? `<div class="reset-line">重置：${escHtml(liveReset.countdownText)}（${escHtml(liveReset.resetClockText)}）</div>`
            : '';
          return `
            <div class="bucket-row">
              <div class="bucket-meta">
                <span class="bucket-lbl">${escHtml(b.windowLabel || '模型配額')}</span>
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
                ${isCurrent ? '<span class="tag-current">目前顯示</span>' : ''}
              </div>
              <button type="button" class="pin-btn ${isPinned ? 'pinned' : ''}" data-action="pin" data-pool="${escHtml(pool.poolKey)}" title="${isPinned ? '取消釘選，恢復自動追蹤目前模型' : '釘選此配額池到右上角工具列'}">
                ${isPinned ? '📌 已釘選' : '釘選'}
              </button>
            </div>
            ${bucketsHtml || `<div class="reset-line">狀態：${escHtml(pool.percentText)}</div>`}
            ${chipsHtml}
          </div>
        `;
      }).join('')
      : `<div class="empty-state">${state.loading ? '正在安全讀取本機模型配額狀態...' : '尚未取得配額資料，請點擊右上角「↻ 更新」或確認已登入帳號。'}</div>`;

    const refreshOpts = [
      { v: 0, label: '僅手動' },
      { v: 1, label: '1分' },
      { v: 5, label: '5分' },
      { v: 10, label: '10分' }
    ];
    const displayOpts = [
      { v: 'compact', label: '精簡' },
      { v: 'detailed', label: '詳細' }
    ];
    const windowOpts = [
      { v: 'auto', label: '最緊縮' },
      { v: '5h', label: '5h' },
      { v: 'weekly', label: '7d' }
    ];

    const chartSvg = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.5" y="8" width="3" height="6.5" rx="0.8" fill="currentColor"/><rect x="6.5" y="4.5" width="3" height="10" rx="0.8" fill="currentColor"/><rect x="11.5" y="1.5" width="3" height="13" rx="0.8" fill="currentColor"/></svg>';

    panelEl.innerHTML = `
      <div class="hdr">
        <div class="hdr-left-group">
          <button type="button" class="detail-trigger-btn" data-action="open-detail" title="開啟詳細用量視窗：檢視每個對話花了多少 Token 與估算費用（純唯讀・零額度消耗）">
            ${chartSvg}
            <span>詳細資料</span>
          </button>
          <span class="title">模型用量</span>
          <span class="badge-safe">零耗費</span>
        </div>
        <button type="button" class="icon-btn" data-action="refresh" ${state.loading ? 'disabled' : ''}>
          ${state.loading ? '更新中...' : '↻ 更新'}
        </button>
      </div>

      <div class="plan-sub">
        <span>${escHtml(planName + creditsText)}</span>
        ${state.activeModelHint ? `<span>目前：${escHtml(parser.makeShortModelLabel(state.activeModelHint))}</span>` : ''}
      </div>

      ${state.lastError ? `<div class="banner-err">${escHtml(state.lastError)}</div>` : ''}

      <div class="pool-list">${poolsHtml}</div>

      <div class="prefs-box">
        <div class="pref-row">
          <span>自動同步（唯讀零耗費）</span>
          <div class="seg">
            ${refreshOpts.map(o => `<button type="button" class="${Number(state.prefs.autoRefreshMinutes) === o.v ? 'on' : ''}" data-action="pref" data-key="autoRefreshMinutes" data-val="${o.v}">${o.label}</button>`).join('')}
          </div>
        </div>
        <div class="pref-row">
          <span>送出前智慧模型建議</span>
          <div class="seg">
            <button type="button" class="${state.prefs.preSendAdvice !== false ? 'on' : ''}" data-action="pref" data-key="preSendAdvice" data-val="on">開啟</button>
            <button type="button" class="${state.prefs.preSendAdvice === false ? 'on' : ''}" data-action="pref" data-key="preSendAdvice" data-val="off">關閉</button>
          </div>
        </div>
        <div class="pref-row">
          <span>右上角顯示樣式</span>
          <div class="seg">
            ${displayOpts.map(o => `<button type="button" class="${state.prefs.displayMode === o.v ? 'on' : ''}" data-action="pref" data-key="displayMode" data-val="${o.v}">${o.label}</button>`).join('')}
          </div>
        </div>
        <div class="pref-row">
          <span>優先顯示視窗</span>
          <div class="seg">
            ${windowOpts.map(o => `<button type="button" class="${state.prefs.windowMode === o.v ? 'on' : ''}" data-action="pref" data-key="windowMode" data-val="${o.v}">${o.label}</button>`).join('')}
          </div>
        </div>
      </div>

      <div class="footer">
        <span>更新：${escHtml(formatLastUpdated(snap?.fetchedAtMs))}（${escHtml(sourceTextMap[state.lastSource] || '唯讀')}）</span>
        <span>繁中化 · v${escHtml(state.meta.toolVersion || '1.7.0')}</span>
      </div>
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
      } else if (key === 'displayMode' || key === 'windowMode') {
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
    if (state.panelOpen) {
      positionPanel();
      renderPanel();
    }
  }

  // ============================================================================
  // 8. 啟動生命週期與事件清理
  // ============================================================================
  function bindGlobalListeners() {
    document.addEventListener('click', ev => {
      if (!state.panelOpen) return;
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
      if (path.includes(hostEl) || path.includes(popoverHost)) return;
      togglePanel(false);
    }, true);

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
