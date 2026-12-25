'use strict';

/**
 * AntigravityQuotaBar — 雙向智慧模型與思考強度 (Low / Medium / High / XHigh) 適配建議引擎
 * 純函式、零外部相依、零模型配額消耗。
 *
 * 核心能力（v1.7.0 雙向智慧適配版）：
 * 1. 省量降檔（downgrade）：輕量問答、翻譯、格式微調或高頻小改動卻開高階／XHigh 時，提供多個省量降檔選項。
 * 2. 品質升檔（upgrade）：複雜系統架構、跨檔案重構、Stack Trace 根因除錯、演算法或安全診斷卻停在輕量模型／低思考強度時，主動建議升檔以減少反覆試錯。
 * 3. 跨模型適配與配額分流（cross_model）：依任務領域（如前端 UI/UX 精修、程式碼審查、多代理協作）或目前配額池吃緊狀態，推薦其他更適合或配額更充裕的模型選項。
 * 4. 嚴格鎖定現行清單：所有推薦的模型與思考強度皆動態以 Antigravity `GetUserStatus` 實際可用清單 (availableModels) 為準，絕不推薦已下架、無權限或已耗盡 (0%) 的模型。
 */

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.__AGY_MODEL_ADVISOR__ = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const EFFORT_RE = /\((Low|Medium|High|XHigh|Extra(?:\s*High)?|Thinking|Fast|Minimal|Standard|極高|超高|特高|高|中|中等|標準|低|輕量|快速|最大|無)\)\s*$/i;

  const EFFORT_META = {
    XHigh: { rank: 4, mult: 1.45, label: 'XHigh（極深思考）' },
    High: { rank: 3, mult: 1.15, label: 'High（高思考）' },
    Medium: { rank: 2, mult: 0.85, label: 'Medium（中思考）' },
    Low: { rank: 1, mult: 0.65, label: 'Low（輕量思考）' },
    Standard: { rank: 2, mult: 0.90, label: '標準' }
  };

  const LIGHT_TASK_RE = /(中文化|翻譯|翻譯漏|字庫|文案|圖卡|整理|備份|捷徑|查詢|查一下|改字|微調|各種改|問題一大堆|dc|discord|通知|排程|日誌|log|ui|css|樣式|清單|摘要|總結|寫信|郵件|規則)/i;
  const COMPLEX_TASK_RE = /(架構|系統設計|重構|演算法|安全性|漏洞|權限|閃爍|診斷|底層|核心|核心引擎|遷移|migration|compiler|kernel|race condition|deadlock|memory leak)/i;
  const FRONTEND_CRAFT_RE = /(前端架構|介面設計|互動體驗|響應式|rwd|tailwind|動畫細節|視覺美化|設計系統|design system|code review|程式碼審查|可讀性優化|元件庫|component library)/i;
  const MULTI_AGENT_RE = /(多代理|子代理協作|平行分工|全面翻修整個專案|跨專案同步重構|multi-agent|orchestrat)/i;
  const STACK_TRACE_RE = /(Traceback \(most recent call last\)|at\s+[\w$.<>]+\s*\([^)]+:\d+:\d+\)|(?:TypeError|ReferenceError|SyntaxError|RangeError|UnhandledPromiseRejection|Error):\s+\S+|Segmentation fault|panic:\s+)/i;

  function normalizeEffort(raw) {
    const s = String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
    if (s === 'xhigh' || s === 'extrahigh' || s === 'extra' || /^(極高|超高|特高|额外高|極限|最大思考)$/.test(s)) return 'XHigh';
    if (s === 'high' || s === 'thinking' || /^(高|高度|深度|深度思考)$/.test(s)) return 'High';
    if (s === 'medium' || /^(中|中等|適中|普通|一般)$/.test(s)) return 'Medium';
    if (s === 'low' || s === 'fast' || s === 'minimal' || /^(低|低度|快速|精簡|輕量)$/.test(s)) return 'Low';
    return 'Standard';
  }

  function normalizeBaseKey(name) {
    return String(name || '')
      .replace(EFFORT_RE, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  /**
   * 解析模型系列、階層 (1~4)、供應商分組與思考強度
   */
  function parseModelSpec(rawModel) {
    const raw = String(rawModel || '').trim();
    const effMatch = raw.match(EFFORT_RE);
    const effort = effMatch ? normalizeEffort(effMatch[1]) : 'Standard';
    const baseModel = effMatch ? raw.replace(EFFORT_RE, '').trim() : (raw || '未知模型');
    const lower = baseModel.toLowerCase();

    let family = 'other';
    let vendor = 'gemini';
    let tier = 2;
    let baseWeight = 1.0;

    if (/orchestrator/.test(lower)) {
      family = 'orchestrator'; vendor = 'gemini'; tier = 4; baseWeight = 3.2;
    } else if (/opus/.test(lower)) {
      family = 'opus'; vendor = 'claude'; tier = 4; baseWeight = 5.0;
    } else if (/argon/.test(lower)) {
      family = 'argon'; vendor = 'gemini'; tier = 4; baseWeight = 3.2;
    } else if (/sonnet/.test(lower)) {
      family = 'sonnet'; vendor = 'claude'; tier = 3; baseWeight = 2.8;
    } else if (/neon/.test(lower)) {
      family = 'neon'; vendor = 'gemini'; tier = 3; baseWeight = 2.5;
    } else if (/hydrogen/.test(lower)) {
      family = 'hydrogen'; vendor = 'gemini'; tier = 3; baseWeight = 2.2;
    } else if (/gemini.*pro/.test(lower)) {
      family = 'gemini_pro'; vendor = 'gemini'; tier = 3; baseWeight = 2.2;
    } else if (/carbon/.test(lower)) {
      // Carbon 為 Gemini 4 系列中的均衡輕快模型（僅提供 Low / Medium / High）
      family = 'carbon'; vendor = 'gemini'; tier = 2; baseWeight = 1.35;
    } else if (/flash.*lite/.test(lower)) {
      family = 'flash_lite'; vendor = 'gemini'; tier = 1; baseWeight = 0.25;
    } else if (/flash/.test(lower)) {
      family = 'flash'; vendor = 'gemini'; tier = 2; baseWeight = 0.65;
    } else if (/haiku/.test(lower)) {
      family = 'haiku'; vendor = 'claude'; tier = 2; baseWeight = 0.75;
    } else if (/gpt-oss|gpt/.test(lower)) {
      family = 'gpt'; vendor = 'other'; tier = 2; baseWeight = 0.90;
    }

    const effInfo = EFFORT_META[effort] || EFFORT_META.Standard;
    return {
      raw: raw || '未知模型',
      baseModel,
      baseKey: normalizeBaseKey(baseModel),
      family,
      vendor,
      tier,
      effort,
      effortRank: effInfo.rank,
      baseWeight,
      quotaWeight: Number((baseWeight * effInfo.mult).toFixed(3))
    };
  }

  /**
   * 將 Antigravity 現行版本 GetUserStatus 解析出的 models 清單正規化為可挑選的候選模型庫
   */
  function buildLiveCatalog(availableModels) {
    const rawList = Array.isArray(availableModels) ? availableModels : [];
    const items = [];
    const seen = new Set();

    for (const m of rawList) {
      if (!m || typeof m !== 'object') continue;
      if (m.noPermission === true) continue;
      const label = String(m.productLabel || m.label || '').trim();
      if (!label) continue;
      const spec = parseModelSpec(label);
      if (seen.has(spec.baseKey)) continue;
      seen.add(spec.baseKey);

      const rawEfforts = Array.isArray(m.efforts) ? m.efforts : [];
      const efforts = [];
      for (const e of rawEfforts) {
        const ne = normalizeEffort(e);
        if (ne !== 'Standard' && !efforts.includes(ne)) efforts.push(ne);
      }
      // 依 Low -> Medium -> High -> XHigh 排序
      efforts.sort((a, b) => (EFFORT_META[a]?.rank || 0) - (EFFORT_META[b]?.rank || 0));

      const remFrac = typeof m.remainingFraction === 'number' && Number.isFinite(m.remainingFraction)
        ? m.remainingFraction
        : null;
      const isExhausted = m.isExhausted === true || (remFrac !== null && remFrac <= 0);

      items.push({
        label: spec.baseModel,
        baseKey: spec.baseKey,
        spec,
        efforts,
        remainingFraction: remFrac,
        isExhausted,
        poolKey: String(m.poolKey || ''),
        isOrchestrator: spec.family === 'orchestrator'
      });
    }

    // 按基礎耗量權重由低（最省）到高排序
    items.sort((a, b) => (a.spec.baseWeight - b.spec.baseWeight) || (a.spec.tier - b.spec.tier));
    return items;
  }

  function isEntryQuotaHealthy(entry, minFraction = 0.08) {
    if (!entry) return false;
    if (entry.isExhausted) return false;
    if (entry.remainingFraction !== null && entry.remainingFraction < minFraction) return false;
    return true;
  }

  /**
   * 從指定模型支援的思考強度中，選出最接近目標的合法強度
   */
  function pickSupportedEffort(catalogEntry, desiredEffort) {
    const desired = normalizeEffort(desiredEffort);
    if (!catalogEntry || !Array.isArray(catalogEntry.efforts) || catalogEntry.efforts.length === 0) {
      if (catalogEntry?.isOrchestrator) return 'Standard';
      return desired === 'Standard' ? 'Medium' : desired;
    }
    if (catalogEntry.efforts.includes(desired)) return desired;
    const targetRank = EFFORT_META[desired]?.rank || 2;
    const sorted = catalogEntry.efforts.slice().sort((a, b) => {
      const da = Math.abs((EFFORT_META[a]?.rank || 2) - targetRank);
      const db = Math.abs((EFFORT_META[b]?.rank || 2) - targetRank);
      if (da !== db) return da - db;
      return (EFFORT_META[a]?.rank || 2) - (EFFORT_META[b]?.rank || 2);
    });
    return sorted[0];
  }

  /**
   * 挑選「比目前模型更省量」且存在於現行版本的最佳經濟模型（排除已耗盡池）
   */
  function pickEconomyCandidate(catalog, currentSpec, preferSameVendor = false, options = {}) {
    const ignoreQuota = options.ignoreQuota === true;
    const usable = ignoreQuota
      ? catalog.filter(c => !c.isOrchestrator)
      : catalog.filter(c => !c.isOrchestrator && isEntryQuotaHealthy(c, 0.03));
    const pool = usable.length > 0 ? usable : catalog.filter(c => !c.isOrchestrator);
    if (pool.length === 0) return null;

    const sameVendorLighter = pool.filter(
      c => c.spec.vendor === currentSpec.vendor && c.spec.baseWeight < currentSpec.baseWeight * 0.92
    );
    if (sameVendorLighter.length > 0) {
      return sameVendorLighter[0];
    }

    if (preferSameVendor) return null;

    const anyLighter = pool.filter(c => c.spec.baseWeight < currentSpec.baseWeight * 0.92);
    if (anyLighter.length > 0) return anyLighter[0];

    return null;
  }

  /**
   * 挑選「高階主力／推理強項」候選模型（依同供應商或跨供應商排序，並確保配額健康）
   */
  function pickPowerCandidates(catalog, currentSpec, options = {}) {
    const preferCrossVendor = options.preferCrossVendor === true;
    const ignoreQuota = options.ignoreQuota === true;
    const minFraction = typeof options.minFraction === 'number' ? options.minFraction : 0.10;
    const usable = catalog.filter(
      c => !c.isOrchestrator && c.spec.tier >= 3 && (ignoreQuota || isEntryQuotaHealthy(c, minFraction))
    );
    if (usable.length === 0) return [];

    // 優先代表性主力：Gemini 4 Neon > Hydrogen/Argon；Claude Sonnet 5.5 / Claude Opus 5.5
    const familyScore = (entry) => {
      const f = entry.spec.family;
      if (options.preferFrontendCraft) {
        if (f === 'sonnet') return 100;
        if (f === 'neon') return 92;
        if (f === 'opus') return 88;
        if (f === 'hydrogen') return 80;
      }
      if (f === 'neon') return 96;
      if (f === 'opus') return options.extremeDepth ? 98 : 89;
      if (f === 'sonnet') return 92;
      if (f === 'argon') return 90;
      if (f === 'hydrogen') return 84;
      return 75;
    };

    return usable.slice().sort((a, b) => {
      if (preferCrossVendor) {
        const aCross = a.spec.vendor !== currentSpec.vendor ? 1 : 0;
        const bCross = b.spec.vendor !== currentSpec.vendor ? 1 : 0;
        if (aCross !== bCross) return bCross - aCross;
      } else if (options.preferSameVendorFirst) {
        const aSame = a.spec.vendor === currentSpec.vendor ? 1 : 0;
        const bSame = b.spec.vendor === currentSpec.vendor ? 1 : 0;
        if (aSame !== bSame) return bSame - aSame;
      }
      return familyScore(b) - familyScore(a);
    });
  }

  function findLiveMatchForCurrent(catalog, currentSpec) {
    if (!catalog.length) return null;
    const exact = catalog.find(c => c.baseKey === currentSpec.baseKey);
    if (exact) return exact;
    const sameFamily = catalog.find(c => !c.isOrchestrator && c.spec.family === currentSpec.family);
    return sameFamily || null;
  }

  function pickOverallLightestLiveModel(catalog) {
    const usable = catalog.filter(c => !c.isOrchestrator && isEntryQuotaHealthy(c, 0.03));
    if (usable.length > 0) return usable[0];
    const any = catalog.filter(c => !c.isOrchestrator);
    return any.length > 0 ? any[0] : null;
  }

  function formatSpec(baseModel, effort) {
    if (!effort || effort === 'Standard') return baseModel;
    return `${baseModel} (${effort})`;
  }

  function calcSavingsRatio(fromSpec, toBaseModel, toEffort) {
    const toSpec = parseModelSpec(formatSpec(toBaseModel, toEffort));
    if (!fromSpec.quotaWeight || fromSpec.quotaWeight <= toSpec.quotaWeight) return 0;
    const raw = (fromSpec.quotaWeight - toSpec.quotaWeight) / fromSpec.quotaWeight;
    return Math.max(0.08, Math.min(0.75, Number(raw.toFixed(2))));
  }

  /**
   * 建立去重且排除「與目前完全相同」的建議選項清單（最多 maxOptions 個）
   */
  function buildCandidateOptions(currentSpec, rawCandidates, maxOptions = 3) {
    const out = [];
    const seen = new Set();
    const curNorm = `${currentSpec.baseKey}|${currentSpec.effort}`;

    for (const item of (rawCandidates || [])) {
      if (!item || !item.entry) continue;
      const entry = item.entry;
      const effort = entry.isOrchestrator ? 'Standard' : pickSupportedEffort(entry, item.effort || 'Medium');
      const key = `${entry.baseKey}|${effort}`;
      if (key === curNorm || seen.has(key)) continue;
      seen.add(key);

      const label = formatSpec(entry.label, effort);
      const savingRatio = calcSavingsRatio(currentSpec, entry.label, effort);
      const savingPct = Math.round(savingRatio * 100);
      const remPct = entry.remainingFraction !== null ? Math.round(entry.remainingFraction * 100) : null;

      out.push({
        label,
        baseModel: entry.label,
        effort,
        vendor: entry.spec.vendor,
        tier: entry.spec.tier,
        tag: item.tag || '',
        reasonShort: item.reasonShort || '',
        savingPct,
        remainingPct: remPct
      });
      if (out.length >= maxOptions) break;
    }
    return out;
  }

  /**
   * 針對單一歷史對話進行雙向零耗費智慧分析（支援省量降檔 + 品質升檔 + 跨模型適配建議）
   */
  function analyzeConversationRecommendation(conv, usdToTwdRate = 32, availableModels = []) {
    if (!conv || typeof conv !== 'object') return null;
    const calls = Math.max(0, Number(conv.calls || 0));
    const totalTokens = Math.max(0, Number(conv.totalTokens || 0));
    if (calls === 0 || totalTokens === 0) return null;

    const inputTokens = Math.max(0, Number(conv.inputTokens || 0));
    const cacheReadTokens = Math.max(0, Number(conv.cacheReadTokens || 0));
    const outputTokens = Math.max(0, Number(conv.outputTokens || 0));
    const thinkingTokens = Math.max(0, Number(conv.thinkingTokens || 0));
    const costUsd = Math.max(0, Number(conv.costUsd || 0));

    const catalog = buildLiveCatalog(availableModels);
    const hasLiveCatalog = catalog.length > 0;

    const modelsList = Array.isArray(conv.byModel) && conv.byModel.length > 0
      ? conv.byModel.slice().sort((a, b) => ((b.costUsd || 0) - (a.costUsd || 0)) || ((b.calls || 0) - (a.calls || 0)))
      : [{ model: conv.primaryModel || '未知模型', calls, totalTokens, costUsd, outputTokens, thinkingTokens }];

    const dominant = modelsList[0];
    const spec = parseModelSpec(dominant.model);

    const domCalls = Math.max(1, Number(dominant.calls || calls));
    const domOutput = Number(dominant.outputTokens ?? outputTokens);
    const domThinking = Number(dominant.thinkingTokens ?? thinkingTokens);
    const domCostUsd = Number(dominant.costUsd ?? costUsd);
    const domShare = calls > 0 ? domCalls / calls : 1;

    const avgOutputPerCall = Math.round(domOutput / domCalls);
    const avgThinkingPerCall = Math.round(domThinking / domCalls);
    const thinkingRatio = domOutput > 0 ? domThinking / domOutput : 0;
    const avgContextPerCall = Math.round((inputTokens + cacheReadTokens) / Math.max(1, calls));
    const cacheHitRate = (inputTokens + cacheReadTokens) > 0
      ? cacheReadTokens / (inputTokens + cacheReadTokens)
      : 0;

    const title = String(conv.title || '');
    const isLightHint = LIGHT_TASK_RE.test(title);
    const isComplexHint = COMPLEX_TASK_RE.test(title);
    const isFrontendCraftHint = FRONTEND_CRAFT_RE.test(title);

    const liveSelf = hasLiveCatalog ? findLiveMatchForCurrent(catalog, spec) : null;
    const liveEconomy = hasLiveCatalog ? pickEconomyCandidate(catalog, spec, false) : null;
    const liveOverallLightest = hasLiveCatalog ? pickOverallLightestLiveModel(catalog) : null;
    const powerList = hasLiveCatalog
      ? pickPowerCandidates(catalog, spec, { preferSameVendorFirst: true, preferFrontendCraft: isFrontendCraftHint })
      : [];
    const crossPowerList = hasLiveCatalog
      ? pickPowerCandidates(catalog, spec, { preferCrossVendor: true, preferFrontendCraft: isFrontendCraftHint })
      : [];

    const isRetiredModel = hasLiveCatalog && !liveSelf;
    const selfModelEntry = liveSelf || liveOverallLightest || null;
    const selfBaseModel = selfModelEntry ? selfModelEntry.label : spec.baseModel;

    const econEntry = liveEconomy || selfModelEntry;
    const econBaseModel = econEntry ? econEntry.label : (hasLiveCatalog ? selfBaseModel : 'Gemini 4 Carbon');

    const reasons = [];
    let status = 'optimal'; // 'high_saving' | 'medium_saving' | 'light_opt' | 'upgrade_fit' | 'optimal'
    let direction = 'optimal'; // 'downgrade' | 'upgrade' | 'cross_model' | 'optimal'
    let recommendedModel = selfBaseModel;
    let recommendedEffort = selfModelEntry ? pickSupportedEffort(selfModelEntry, spec.effort) : spec.effort;
    let alternativeLabel = null;
    let candidateOptions = [];
    let contextTip = null;

    if (calls >= 80 && avgContextPerCall >= 110000) {
      contextTip = `平均單次脈絡高達 ${Math.round(avgContextPerCall / 1000)}K tokens（共 ${calls} 次呼叫），建議適時用 /compact 壓縮或拆開新對話以大幅省量。`;
    }

    // ---- 雙向決策規則（所有推薦皆受現行模型清單與其支援強度約束） ----
    if (isRetiredModel && spec.tier <= 2) {
      status = 'optimal';
      const subTarget = liveOverallLightest
        ? formatSpec(liveOverallLightest.label, pickSupportedEffort(liveOverallLightest, avgThinkingPerCall < 500 ? 'Medium' : 'High'))
        : null;
      reasons.push(`此歷史對話當時已採用經濟型模型 ${formatSpec(spec.baseModel, spec.effort)}，配額效率良好。`);
      if (subTarget) {
        reasons.push(`現行版本清單已無此舊模型，日後同類任務建議直接選用 ${subTarget}。`);
      }
    } else if (spec.tier <= 2) {
      const effMedium = pickSupportedEffort(selfModelEntry, 'Medium');
      const effLow = pickSupportedEffort(selfModelEntry, 'Low');
      const effHigh = pickSupportedEffort(selfModelEntry, 'High');

      // 雙向新增：若複雜架構／重構／安全除錯對話在輕量模型上反覆呼叫，主動建議升檔或換更強模型
      if ((isComplexHint || isFrontendCraftHint) && !isLightHint && calls >= 8 && powerList.length > 0 && (spec.effortRank <= 2 || calls >= 18)) {
        const primaryPower = isFrontendCraftHint && crossPowerList[0] ? crossPowerList[0] : powerList[0];
        const altPower = powerList.find(p => p.baseKey !== primaryPower.baseKey) || crossPowerList.find(p => p.baseKey !== primaryPower.baseKey) || null;
        status = 'upgrade_fit';
        direction = isFrontendCraftHint && primaryPower.spec.vendor !== spec.vendor ? 'cross_model' : 'upgrade';
        recommendedModel = primaryPower.label;
        recommendedEffort = pickSupportedEffort(primaryPower, isComplexHint ? 'High' : 'Medium');
        if (altPower) {
          alternativeLabel = formatSpec(altPower.label, pickSupportedEffort(altPower, 'High'));
        }
        candidateOptions = buildCandidateOptions(spec, [
          { entry: primaryPower, effort: recommendedEffort, tag: direction === 'cross_model' ? '領域適配首選' : '推薦升檔・一次到位' },
          altPower ? { entry: altPower, effort: 'High', tag: '跨模型強項備選' } : null,
          selfModelEntry ? { entry: selfModelEntry, effort: effHigh, tag: '原模型調高思考' } : null
        ]);
        reasons.push(`此對話屬「${isFrontendCraftHint ? '前端設計／程式碼精修' : '架構重構／深度診斷'}」需求（共 ${calls} 次呼叫），使用輕快模型 ${formatSpec(spec.baseModel, spec.effort)} 容易增加來回修正次數。`);
        reasons.push(`建議改用 ${formatSpec(recommendedModel, recommendedEffort)}${alternativeLabel ? `（或 ${alternativeLabel}）` : ''} 提升單次推理精準度，反而更省總回合數。`);
      } else if (spec.effort === 'XHigh' && avgThinkingPerCall < 1100) {
        status = 'light_opt';
        direction = 'downgrade';
        recommendedModel = selfBaseModel;
        recommendedEffort = avgThinkingPerCall < 600 ? effMedium : effHigh;
        reasons.push(`目前在 ${selfBaseModel} 開啟 XHigh，但平均每次思考僅 ${avgThinkingPerCall} tok，改用 ${recommendedEffort} 即可維持同等品質。`);
      } else if (spec.effort === 'High' && calls <= 12 && avgOutputPerCall < 900 && avgThinkingPerCall < 500 && !isComplexHint) {
        status = 'light_opt';
        direction = 'downgrade';
        recommendedModel = selfBaseModel;
        recommendedEffort = avgThinkingPerCall < 250 ? effLow : effMedium;
        reasons.push(`輕量短對話（${calls} 次呼叫，平均輸出 ${avgOutputPerCall} tok），改用 ${selfBaseModel} (${recommendedEffort}) 更快速省量。`);
      } else {
        status = 'optimal';
        reasons.push(`已使用現行經濟均衡模型 ${formatSpec(selfBaseModel, recommendedEffort)}，配額效率良好。`);
      }
    } else {
      // 主力高階或旗艦模型 (Tier 3/4: Gemini 4 Neon / Hydrogen / Claude Opus / Sonnet / Orchestrator)
      const isHeavyReasoning =
        avgThinkingPerCall >= 2200 ||
        (avgOutputPerCall >= 2800 && avgThinkingPerCall >= 1400) ||
        (isComplexHint && avgThinkingPerCall >= 1500);

      const selfLow = pickSupportedEffort(selfModelEntry, 'Low');
      const selfMedium = pickSupportedEffort(selfModelEntry, 'Medium');
      const selfHigh = pickSupportedEffort(selfModelEntry, 'High');
      const econLow = pickSupportedEffort(econEntry, 'Low');
      const econMedium = pickSupportedEffort(econEntry, 'Medium');
      const econHigh = pickSupportedEffort(econEntry, 'High');
      const hasDistinctEconomy = Boolean(liveEconomy && liveEconomy.baseKey !== (selfModelEntry?.baseKey || spec.baseKey));

      // 若主力模型開在 Low 卻處理複雜架構且反覆多次呼叫 -> 建議調高思考強度或換強項模型
      if (spec.effort === 'Low' && isComplexHint && calls >= 10 && selfModelEntry) {
        status = 'upgrade_fit';
        direction = 'upgrade';
        recommendedModel = selfBaseModel;
        recommendedEffort = selfHigh;
        const crossAlt = crossPowerList[0] || null;
        if (crossAlt) {
          alternativeLabel = formatSpec(crossAlt.label, pickSupportedEffort(crossAlt, 'High'));
        }
        candidateOptions = buildCandidateOptions(spec, [
          { entry: selfModelEntry, effort: selfHigh, tag: '推薦調高思考強度' },
          crossAlt ? { entry: crossAlt, effort: 'High', tag: '跨模型攻堅備選' } : null
        ]);
        reasons.push(`此對話涉及複雜架構／診斷（共 ${calls} 次呼叫），但思考強度設為 Low，限制了模型的深層推理能力。`);
        reasons.push(`建議將思考強度提升至 ${formatSpec(recommendedModel, recommendedEffort)}${alternativeLabel ? ` 或嘗試 ${alternativeLabel}` : ''}。`);
      } else if (isHeavyReasoning) {
        if (spec.effort === 'XHigh' && avgThinkingPerCall < 2600 && !isComplexHint) {
          status = 'light_opt';
          direction = 'downgrade';
          recommendedModel = selfBaseModel;
          recommendedEffort = selfHigh;
          reasons.push(`屬中高難度任務（平均輸出 ${avgOutputPerCall} tok），建議保留 ${selfBaseModel}，思考強度由 XHigh 改為 ${selfHigh} 即可省量又不損品質。`);
        } else {
          status = 'optimal';
          reasons.push(`單次平均思考 ${avgThinkingPerCall} tok、輸出 ${avgOutputPerCall} tok，屬深度複雜推理任務，維持 ${formatSpec(selfBaseModel, recommendedEffort)} 相當合適。`);
        }
      } else if (calls >= 30 && avgOutputPerCall < 1700 && avgThinkingPerCall < 1200) {
        direction = 'downgrade';
        if (isComplexHint || !hasDistinctEconomy) {
          status = 'high_saving';
          recommendedModel = selfBaseModel;
          recommendedEffort = avgThinkingPerCall < 750 ? selfMedium : selfHigh;
          if (hasDistinctEconomy) {
            alternativeLabel = formatSpec(econBaseModel, avgThinkingPerCall < 600 ? econMedium : econHigh);
          }
          reasons.push(`高頻迭代對話（${domCalls} 次呼叫，平均思考僅 ${avgThinkingPerCall} tok、平均輸出 ${avgOutputPerCall} tok）。`);
          reasons.push(`建議維持 ${selfBaseModel} 但把思考強度降為 ${recommendedEffort}${alternativeLabel ? `；例行微調改切 ${alternativeLabel} 更省額度` : ''}。`);
        } else {
          status = 'high_saving';
          recommendedModel = econBaseModel;
          recommendedEffort = avgThinkingPerCall < 550 ? econMedium : econHigh;
          alternativeLabel = formatSpec(selfBaseModel, avgThinkingPerCall < 750 ? selfMedium : selfHigh);
          reasons.push(`高頻微調／工具迴圈型對話（${domCalls} 次呼叫，平均輸出僅 ${avgOutputPerCall} tok、思考僅 ${avgThinkingPerCall} tok）。`);
          if (isLightHint) {
            reasons.push(`此類日常修改／整理／中文化工作改用現行輕快模型 ${formatSpec(recommendedModel, recommendedEffort)} 綽綽有餘，可省下大量 5h / 7d 配額。`);
          } else {
            reasons.push(`主力改用現行 ${formatSpec(recommendedModel, recommendedEffort)} 可明顯省量；若想保留原系列，至少改為 ${alternativeLabel}。`);
          }
        }
      } else if (calls <= 15 && avgOutputPerCall < 1300 && avgThinkingPerCall < 950 && totalTokens < 900000) {
        direction = 'downgrade';
        status = costUsd >= 0.3 ? 'medium_saving' : 'light_opt';
        if (hasDistinctEconomy) {
          recommendedModel = econBaseModel;
          recommendedEffort = avgThinkingPerCall < 450 ? econLow : econMedium;
          alternativeLabel = formatSpec(selfBaseModel, selfLow);
        } else {
          recommendedModel = selfBaseModel;
          recommendedEffort = avgThinkingPerCall < 450 ? selfLow : selfMedium;
        }
        reasons.push(`輕量短對話（僅 ${calls} 次呼叫，平均輸出 ${avgOutputPerCall} tok、思考 ${avgThinkingPerCall} tok）。`);
        reasons.push(`改用 ${formatSpec(recommendedModel, recommendedEffort)} 回應更快，也能把高檔思考額度留給複雜開發任務。`);
      } else if (spec.effort === 'XHigh' && (avgThinkingPerCall < 1600 || thinkingRatio < 0.42)) {
        direction = 'downgrade';
        const targetEff = (avgThinkingPerCall < 850 && !isComplexHint) ? selfMedium : selfHigh;
        status = domCostUsd >= 2.0 ? 'high_saving' : 'medium_saving';
        recommendedModel = selfBaseModel;
        recommendedEffort = targetEff;
        if (hasDistinctEconomy && isLightHint) {
          alternativeLabel = formatSpec(econBaseModel, econHigh);
        }
        reasons.push(`目前開啟 XHigh，但平均每次思考僅 ${avgThinkingPerCall} tok（佔輸出 ${Math.round(thinkingRatio * 100)}%），未充分用到極深思考額度。`);
        reasons.push(`將強度調整為 ${formatSpec(selfBaseModel, targetEff)} 幾乎無品質落差，卻能明顯減緩 5h / 7d 配額消耗速度。`);
      } else if (spec.effort === 'High' && avgThinkingPerCall < 700 && avgOutputPerCall < 1500 && !isComplexHint) {
        direction = 'downgrade';
        status = domCostUsd >= 1.5 ? 'medium_saving' : 'light_opt';
        if (hasDistinctEconomy && isLightHint) {
          recommendedModel = econBaseModel;
          recommendedEffort = econMedium;
          alternativeLabel = formatSpec(selfBaseModel, selfMedium);
        } else {
          recommendedModel = selfBaseModel;
          recommendedEffort = selfMedium;
          if (hasDistinctEconomy) alternativeLabel = formatSpec(econBaseModel, econHigh);
        }
        reasons.push(`平均每次思考僅 ${avgThinkingPerCall} tok、輸出 ${avgOutputPerCall} tok，日常改動降至 ${formatSpec(recommendedModel, recommendedEffort)} 即可。`);
      } else {
        status = 'optimal';
        reasons.push(`任務輸出規模與思考深度與 ${formatSpec(selfBaseModel, recommendedEffort)} 相符，維持目前設定即可。`);
      }
    }

    const sameChoice =
      normalizeBaseKey(recommendedModel) === spec.baseKey &&
      recommendedEffort === spec.effort;
    if (sameChoice) {
      status = 'optimal';
      direction = 'optimal';
    }

    if (status !== 'optimal' && candidateOptions.length === 0 && hasLiveCatalog) {
      const recEntry = catalog.find(c => c.baseKey === normalizeBaseKey(recommendedModel)) || selfModelEntry;
      const altSpec = alternativeLabel ? parseModelSpec(alternativeLabel) : null;
      const altEntry = altSpec ? catalog.find(c => c.baseKey === altSpec.baseKey) : null;
      candidateOptions = buildCandidateOptions(spec, [
        recEntry ? { entry: recEntry, effort: recommendedEffort, tag: direction === 'downgrade' ? '推薦省量首選' : '推薦適配首選' } : null,
        altEntry ? { entry: altEntry, effort: altSpec.effort, tag: '備選方案' } : null
      ]);
    }

    const savingRatio = (status === 'optimal' || status === 'upgrade_fit')
      ? 0
      : calcSavingsRatio(spec, recommendedModel, recommendedEffort);

    const targetSpec = parseModelSpec(formatSpec(recommendedModel, recommendedEffort));
    let eligibleCost = 0;
    for (const m of modelsList) {
      const ms = parseModelSpec(m.model);
      if (ms.quotaWeight > targetSpec.quotaWeight * 1.05) {
        eligibleCost += Math.max(0, Number(m.costUsd || 0));
      }
    }
    const eligibleShare = costUsd > 0 ? Math.min(1, eligibleCost / costUsd) : Math.min(1, domShare);
    const effectiveSavingRatio = Number((savingRatio * eligibleShare).toFixed(2));
    const estimatedSavingsUsd = Number((costUsd * effectiveSavingRatio).toFixed(4));
    const estimatedSavingsTwd = Number((estimatedSavingsUsd * usdToTwdRate).toFixed(1));
    const estimatedSavedTokens = Math.round(totalTokens * effectiveSavingRatio * 0.65);

    const priorityLabelMap = {
      high_saving: '高省量潛力',
      medium_saving: '建議降檔省量',
      light_opt: '輕量降檔優化',
      upgrade_fit: direction === 'cross_model' ? '建議換更適配模型' : '建議升檔提質',
      optimal: '配置合理'
    };

    return {
      cascadeId: conv.cascadeId,
      title: conv.title,
      workspaceName: conv.workspaceName || '',
      lastModifiedMs: conv.lastModifiedMs || 0,
      calls,
      totalTokens,
      costUsd,
      costTwd: Number((costUsd * usdToTwdRate).toFixed(1)),
      currentLabel: formatSpec(spec.baseModel, spec.effort),
      currentBaseModel: spec.baseModel,
      currentEffort: spec.effort,
      currentTier: spec.tier,
      isRetiredModel,
      direction,
      recommendedLabel: formatSpec(recommendedModel, recommendedEffort),
      recommendedBaseModel: recommendedModel,
      recommendedEffort,
      alternativeLabel,
      options: candidateOptions,
      status,
      priorityLabel: priorityLabelMap[status] || '建議調整',
      savingPct: Math.round(effectiveSavingRatio * 100),
      estimatedSavingsUsd,
      estimatedSavingsTwd,
      estimatedSavedTokens,
      metrics: {
        avgOutputPerCall,
        avgThinkingPerCall,
        thinkingRatio: Number(thinkingRatio.toFixed(2)),
        avgContextPerCall,
        cacheHitRate: Number(cacheHitRate.toFixed(2))
      },
      reasons,
      contextTip
    };
  }

  /**
   * 彙整所有選定區間對話的雙向智慧模型建議與個人習慣策略（嚴格使用現行可用模型清單）
   */
  function buildGlobalAdviceReport(conversations, usdToTwdRate = 32, availableModels = []) {
    const list = Array.isArray(conversations) ? conversations : [];
    const catalog = buildLiveCatalog(availableModels);
    const lightestLive = pickOverallLightestLiveModel(catalog);
    const lightestLabel = lightestLive
      ? formatSpec(lightestLive.label, pickSupportedEffort(lightestLive, 'Medium'))
      : '較輕量模型（Medium）';

    const items = [];
    const byId = {};

    let totalCostUsd = 0;
    let totalSavingsUsd = 0;
    let totalCalls = 0;
    let xhighCalls = 0;
    let highTierCalls = 0;
    let longContextCount = 0;
    let upgradeFitCount = 0;
    let savingActionableCount = 0;

    for (const conv of list) {
      const adv = analyzeConversationRecommendation(conv, usdToTwdRate, availableModels);
      if (!adv) continue;
      items.push(adv);
      byId[adv.cascadeId] = adv;
      totalCostUsd += adv.costUsd;
      totalSavingsUsd += adv.estimatedSavingsUsd;
      totalCalls += adv.calls;
      if (adv.currentEffort === 'XHigh') xhighCalls += adv.calls;
      if (adv.currentTier >= 3) highTierCalls += adv.calls;
      if (adv.contextTip) longContextCount += 1;
      if (adv.status === 'upgrade_fit') upgradeFitCount += 1;
      else if (adv.status !== 'optimal') savingActionableCount += 1;
    }

    const actionable = items
      .filter(x => x.status !== 'optimal')
      .sort((a, b) => {
        if (a.status === 'upgrade_fit' && b.status !== 'upgrade_fit' && b.estimatedSavingsUsd >= 1.0) return 1;
        if (b.status === 'upgrade_fit' && a.status !== 'upgrade_fit' && a.estimatedSavingsUsd >= 1.0) return -1;
        return (b.estimatedSavingsUsd - a.estimatedSavingsUsd) || (b.savingPct - a.savingPct) || (b.calls - a.calls);
      });
    const optimal = items
      .filter(x => x.status === 'optimal')
      .sort((a, b) => b.costUsd - a.costUsd);

    const totalSavingPct = totalCostUsd > 0
      ? Math.min(75, Math.round((totalSavingsUsd / totalCostUsd) * 100))
      : 0;
    const xhighSharePct = totalCalls > 0 ? Math.round((xhighCalls / totalCalls) * 100) : 0;
    const highTierSharePct = totalCalls > 0 ? Math.round((highTierCalls / totalCalls) * 100) : 0;

    const strategies = [];
    if (xhighSharePct >= 35) {
      strategies.push(`過往呼叫中有 ${xhighSharePct}% 開啟了 XHigh，但多數對話單次思考不到 1,000 tok；建議平時預設改用 Medium 或 High，僅在架構設計與棘手除錯時再切 XHigh。`);
    }
    if (highTierSharePct >= 60 && lightestLive) {
      strategies.push(`建議採「雙向動態工作流」：架構規劃與複雜除錯用主力高階模型（High），進入日常微調、跑指令與補文案時切至 ${lightestLabel}，兼顧品質與 5h / 7d 配額壽命。`);
    }
    if (upgradeFitCount > 0) {
      strategies.push(`發現 ${upgradeFitCount} 個複雜架構／前端精修對話當時使用較輕量模型或低思考強度，遇到跨檔案重構或深層 Bug 時直接升檔至 High 反而能減少反覆重試。`);
    }
    if (longContextCount > 0) {
      strategies.push(`發現 ${longContextCount} 個對話單次上下文超過 110K tokens，在長對話中每多聊一句都在重複消耗大量脈絡額度，適時輸入 /compact 或另開新對話效益極高。`);
    }
    if (strategies.length === 0 && items.length > 0) {
      strategies.push('目前整體模型與思考強度配置相當均衡！繼續依任務難度動態切換模型與思考強度即可。');
    }

    return {
      analyzedCount: items.length,
      actionableCount: actionable.length,
      savingActionableCount,
      upgradeFitCount,
      optimalCount: optimal.length,
      liveModelLabels: catalog.filter(c => !c.isOrchestrator).map(c => c.label),
      totalCostUsd: Number(totalCostUsd.toFixed(4)),
      totalCostTwd: Number((totalCostUsd * usdToTwdRate).toFixed(1)),
      totalSavingsUsd: Number(totalSavingsUsd.toFixed(4)),
      totalSavingsTwd: Number((totalSavingsUsd * usdToTwdRate).toFixed(1)),
      totalSavingPct,
      xhighSharePct,
      strategies,
      actionable,
      optimal,
      byId
    };
  }

  const HEAVY_PROMPT_RE = /(架構|系統設計|重構|演算法|安全性|漏洞|權限|診斷|底層|核心|遷移|效能瓶頸|除錯|debug|stack\s*trace|race condition|deadlock|memory leak|migration|refactor|architecture|security|root cause|根因|為什麼.*失敗|無法重現|設計.*方案|規劃|plan)/i;
  const TRIVIAL_PROMPT_RE = /^(繼續|好|好的|可以|ok|okay|yes|y|是|對|嗯|謝謝|感謝|沒問題|開始|執行|確認|go|continue|next|下一步|再試一次|重試|retry)[\s。！!.,，~]*$/i;

  /**
   * 送出前即時雙向智慧判斷（純函式、零模型消耗）：
   * 依「本次要送出的提示詞」＋ 目前選用的模型／思考強度 ＋ 各模型即時剩餘配額 ＋ 此對話歷史統計，
   * 同時涵蓋三大輔助情境並提供多個一鍵切換選項：
   *   1. downgrade（省量降檔）：大材小用時建議更省量的模型／較低思考強度
   *   2. upgrade（品質升檔）：複雜架構／深層除錯／長錯誤追蹤卻停在輕量模型或 Low 強度時建議升檔
   *   3. cross_model（跨模型適配／配額分流）：任務領域更適合其他模型，或目前配額池即將見底而另一池配額充裕時建議分流
   */
  function analyzePreSendRecommendation(input = {}) {
    const promptText = String(input.promptText || '').trim();
    const currentLabel = String(input.currentLabel || '').trim();
    const liveModels = Array.isArray(input.liveModels) ? input.liveModels : [];
    const conv = input.conversationStats && typeof input.conversationStats === 'object' ? input.conversationStats : null;
    const apiMode = input.apiMode === true;

    const empty = { shouldPrompt: false, status: 'optimal', direction: 'optimal', options: [], reasons: [], currentLabel };
    if (!currentLabel) return { ...empty, skipReason: 'no_current_model' };

    const spec = parseModelSpec(currentLabel);
    let catalog = buildLiveCatalog(liveModels);
    if (apiMode && catalog.length > 0) {
      const geminiOnly = catalog.filter(c => !c.isOrchestrator && c.spec.vendor === 'gemini');
      if (geminiOnly.length > 0) {
        catalog = geminiOnly;
      }
    }
    if (catalog.length === 0 && apiMode) {
      catalog = buildLiveCatalog([{
        productLabel: spec.baseModel,
        efforts: ['Low', 'Medium', 'High', 'XHigh'],
        remainingFraction: null
      }]);
    }
    if (catalog.length === 0) return { ...empty, skipReason: 'no_live_catalog' };
    if (spec.family === 'orchestrator') return { ...empty, skipReason: 'orchestrator' };

    const liveSelf = findLiveMatchForCurrent(catalog, spec);
    const rawRemainingFraction = Number.isFinite(Number(input.remainingFraction)) && input.remainingFraction !== null
      ? Number(input.remainingFraction)
      : (liveSelf && liveSelf.remainingFraction !== null ? liveSelf.remainingFraction : null);
    const remainingFraction = apiMode ? null : rawRemainingFraction;

    const charCount = promptText.length;
    const lineCount = promptText ? promptText.split(/\r?\n/).length : 0;
    const hasCodeBlock = /```/.test(promptText) || /(^|\n)\s{4,}\S/.test(promptText);
    const hasStackTrace = STACK_TRACE_RE.test(promptText);
    const isTrivial = TRIVIAL_PROMPT_RE.test(promptText);
    const isHeavyHint = HEAVY_PROMPT_RE.test(promptText) || hasStackTrace;
    const isFrontendCraftHint = FRONTEND_CRAFT_RE.test(promptText);
    const isMultiAgentHint = MULTI_AGENT_RE.test(promptText);
    const isLightHint = LIGHT_TASK_RE.test(promptText) && !isFrontendCraftHint;
    const isShort = charCount > 0 && charCount <= 160 && lineCount <= 3;
    const isLong = charCount >= 900 || lineCount >= 25;

    const avgThinking = conv && conv.calls > 0 ? Math.round((conv.thinkingTokens || 0) / conv.calls) : null;
    const avgContext = conv && conv.calls > 0
      ? Math.round(((conv.inputTokens || 0) + (conv.cacheReadTokens || 0)) / conv.calls)
      : null;
    const lowQuota = remainingFraction !== null && remainingFraction <= 0.2;
    const veryLowQuota = remainingFraction !== null && remainingFraction <= 0.08;

    const economy = pickEconomyCandidate(catalog, spec, false, { ignoreQuota: apiMode });
    const hasDistinctEconomy = Boolean(economy && economy.baseKey !== (liveSelf?.baseKey || spec.baseKey));
    const selfEntry = liveSelf || catalog.find(c => !c.isOrchestrator) || null;
    const orchestratorEntry = catalog.find(c => c.isOrchestrator && (apiMode || isEntryQuotaHealthy(c, 0.12))) || null;

    const reasons = [];
    let status = 'optimal';
    let direction = 'optimal';
    let recModel = selfEntry ? selfEntry.label : spec.baseModel;
    let recEffort = selfEntry ? pickSupportedEffort(selfEntry, spec.effort) : spec.effort;
    let altLabel = null;
    let rawOptionSpecs = [];

    const extremeDepthTask = (isHeavyHint && (hasStackTrace || hasCodeBlock || isLong)) || isMultiAgentHint;
    const heavyTask = isHeavyHint || isMultiAgentHint || (isLong && !isLightHint && !isTrivial) || (hasCodeBlock && isLong);
    const lightTask = isTrivial || (isShort && !isHeavyHint && !isFrontendCraftHint && !hasCodeBlock) || (isLightHint && !isHeavyHint && !isLong);

    // 長對話脈絡提醒
    let contextTip = null;
    if (avgContext !== null && conv && conv.calls >= 40 && avgContext >= 110000) {
      contextTip = `此對話平均單次脈絡約 ${Math.round(avgContext / 1000)}K tokens，每多一句都在重複消耗大量額度，建議先輸入 /compact 或另開新對話。`;
    }

    // ========================================================================
    // 情境 A：品質升檔與跨領域模型適配（目前在輕量模型 Tier<=2 或低思考強度 Low）
    // ========================================================================
    if (!isTrivial && (heavyTask || (isFrontendCraftHint && charCount >= 24))) {
      const powerSameFirst = pickPowerCandidates(catalog, spec, {
        preferSameVendorFirst: true,
        preferFrontendCraft: isFrontendCraftHint,
        extremeDepth: extremeDepthTask,
        ignoreQuota: apiMode,
        minFraction: 0.10
      });
      const powerCrossFirst = pickPowerCandidates(catalog, spec, {
        preferCrossVendor: true,
        preferFrontendCraft: isFrontendCraftHint,
        extremeDepth: extremeDepthTask,
        ignoreQuota: apiMode,
        minFraction: 0.10
      });

      if (spec.tier <= 2 && powerSameFirst.length > 0) {
        // 輕量模型遇到架構重構／深層除錯／前端精修 -> 提供升檔與跨模型選項
        const useCrossPrimary = isFrontendCraftHint && !heavyTask && powerCrossFirst.length > 0 && powerCrossFirst[0].spec.vendor !== spec.vendor;
        const primary = useCrossPrimary ? powerCrossFirst[0] : powerSameFirst[0];
        const secondary = (useCrossPrimary ? powerSameFirst : powerCrossFirst).find(c => c.baseKey !== primary.baseKey)
          || powerSameFirst.find(c => c.baseKey !== primary.baseKey)
          || null;
        const desiredPrimaryEff = extremeDepthTask ? 'High' : (heavyTask ? 'High' : 'Medium');

        status = 'upgrade_fit';
        direction = useCrossPrimary ? 'cross_model' : 'upgrade';
        recModel = primary.label;
        recEffort = pickSupportedEffort(primary, desiredPrimaryEff);

        rawOptionSpecs.push({
          entry: primary,
          effort: recEffort,
          tag: useCrossPrimary ? '領域適配首選' : '推薦升檔・深度推理',
          reasonShort: useCrossPrimary ? '前端介面與程式碼精修強項' : '複雜架構與根因診斷更精準'
        });
        if (secondary) {
          const secEff = pickSupportedEffort(secondary, heavyTask ? 'High' : 'Medium');
          rawOptionSpecs.push({
            entry: secondary,
            effort: secEff,
            tag: secondary.spec.vendor !== primary.spec.vendor ? '跨模型強項備選' : '高階備選方案',
            reasonShort: secondary.spec.vendor === 'claude' ? '擅長嚴謹程式重構與審查' : '長脈絡與工具呼叫快速穩定'
          });
        }
        if (isMultiAgentHint && orchestratorEntry) {
          rawOptionSpecs.push({
            entry: orchestratorEntry,
            effort: 'Standard',
            tag: '多代理統籌協作',
            reasonShort: '適合拆解多模組平行任務'
          });
        } else if (extremeDepthTask && primary.efforts.includes('XHigh') && recEffort !== 'XHigh') {
          rawOptionSpecs.push({
            entry: primary,
            effort: 'XHigh',
            tag: '極深思考攻堅',
            reasonShort: '棘手底層 Bug 一次定位'
          });
        } else if (selfEntry && spec.effortRank < 3 && selfEntry.efforts.includes('High')) {
          rawOptionSpecs.push({
            entry: selfEntry,
            effort: 'High',
            tag: '原模型調高思考',
            reasonShort: '維持輕快模型但拉高推理深度'
          });
        }

        if (useCrossPrimary) {
          reasons.push(`這次需求涉及前端介面／程式碼品質精修，目前選用的輕快模型 ${formatSpec(spec.baseModel, spec.effort)} 較適合例行微調。`);
          reasons.push(`建議切換至更擅長此領域的 ${formatSpec(recModel, recEffort)}，或選擇下方其他高階主力模型以獲得更完整成果。`);
        } else {
          reasons.push(`偵測到${hasStackTrace ? '錯誤堆疊追蹤／深層除錯' : '系統架構／重構／高複雜度'}需求，目前選用的 ${formatSpec(spec.baseModel, spec.effort)} 推理深度可能不足。`);
          reasons.push(`建議升檔至 ${formatSpec(recModel, recEffort)} 一次到位解決問題，避免因反覆重試反而消耗更多配額。`);
        }
      } else if (spec.tier >= 3 && heavyTask && spec.effortRank === 1 && selfEntry) {
        // 已選主力高階模型，但思考強度被留在 Low -> 建議調升至 High 並提供跨模型備選
        const targetEff = pickSupportedEffort(selfEntry, 'High');
        if (targetEff !== spec.effort) {
          status = 'upgrade_fit';
          direction = 'upgrade';
          recModel = selfEntry.label;
          recEffort = targetEff;
          const crossAlt = powerCrossFirst.find(c => c.baseKey !== selfEntry.baseKey) || null;

          rawOptionSpecs.push({
            entry: selfEntry,
            effort: targetEff,
            tag: '推薦調高思考強度',
            reasonShort: '釋放主力模型完整推理能力'
          });
          if (crossAlt) {
            rawOptionSpecs.push({
              entry: crossAlt,
              effort: pickSupportedEffort(crossAlt, 'High'),
              tag: '跨模型強項備選',
              reasonShort: '切換另一主力模型交叉攻堅'
            });
          }
          if (extremeDepthTask && selfEntry.efforts.includes('XHigh')) {
            rawOptionSpecs.push({
              entry: selfEntry,
              effort: 'XHigh',
              tag: '極深思考攻堅',
              reasonShort: '適合深層根因與演算法推導'
            });
          }
          reasons.push(`這次屬於複雜架構／除錯任務，但目前 ${selfEntry.label} 的思考強度停留在 Low（輕量思考）。`);
          reasons.push(`建議調升為 ${formatSpec(recModel, recEffort)}，讓模型先完整推理再動手修改。`);
        }
      }
    }

    // ========================================================================
    // 情境 B：跨池配額分流建議（目前模型配額 <= 15% 吃緊，且另一配額池 >= 45% 充裕；API 按量計費模式略過）
    // ========================================================================
    if (!apiMode && status === 'optimal' && !isTrivial && remainingFraction !== null && remainingFraction <= 0.15) {
      const healthyCrossPool = catalog
        .filter(c => !c.isOrchestrator && c.spec.vendor !== spec.vendor && c.spec.tier >= (heavyTask ? 3 : 2) && c.remainingFraction !== null && c.remainingFraction >= 0.45)
        .sort((a, b) => (b.remainingFraction - a.remainingFraction) || (Math.abs(a.spec.tier - spec.tier) - Math.abs(b.spec.tier - spec.tier)));

      if (healthyCrossPool.length > 0) {
        const crossTarget = healthyCrossPool[0];
        const desiredEff = heavyTask ? 'High' : (lightTask ? 'Low' : 'Medium');
        status = 'cross_fit';
        direction = 'cross_model';
        recModel = crossTarget.label;
        recEffort = pickSupportedEffort(crossTarget, desiredEff);
        rawOptionSpecs.push({
          entry: crossTarget,
          effort: recEffort,
          tag: `配額充裕 (${Math.round(crossTarget.remainingFraction * 100)}%)`,
          reasonShort: '分流至充裕配額池，不犧牲任務品質'
        });
        if (hasDistinctEconomy && !heavyTask) {
          rawOptionSpecs.push({
            entry: economy,
            effort: pickSupportedEffort(economy, 'Medium'),
            tag: '同池輕量省額度',
            reasonShort: '留在原系列但降低單次消耗'
          });
        }
        reasons.push(`目前 ${spec.baseModel} 所屬配額池僅剩約 ${Math.round(remainingFraction * 100)}%，繼續執行較大任務容易中途觸頂耗盡。`);
        reasons.push(`另一配額池的 ${formatSpec(recModel, recEffort)} 目前仍有 ${Math.round(crossTarget.remainingFraction * 100)}% 充裕額度，建議切換分流。`);
      }
    }

    // ========================================================================
    // 情境 C：省量降檔建議（大材小用／日常微調卻開高階或 XHigh）
    // ========================================================================
    if (status === 'optimal') {
      if (spec.tier >= 3) {
        const econEntry = hasDistinctEconomy ? economy : selfEntry;
        const selfLow = pickSupportedEffort(selfEntry, 'Low');
        const selfMed = pickSupportedEffort(selfEntry, 'Medium');
        const selfHigh = pickSupportedEffort(selfEntry, 'High');
        const econLow = pickSupportedEffort(econEntry, 'Low');
        const econMed = pickSupportedEffort(econEntry, 'Medium');

        if (lightTask && spec.effortRank >= 3) {
          direction = 'downgrade';
          status = isTrivial || spec.effort === 'XHigh' ? 'high_saving' : 'medium_saving';
          if (hasDistinctEconomy) {
            recModel = econEntry.label;
            recEffort = isTrivial ? econLow : econMed;
            rawOptionSpecs.push({
              entry: econEntry,
              effort: recEffort,
              tag: apiMode ? 'API 省費首選' : '最省額度首選',
              reasonShort: apiMode ? '輕快回應、大幅節省 API Token 費用' : '輕快回應、大幅節省 5h / 7d 配額'
            });
            rawOptionSpecs.push({
              entry: selfEntry,
              effort: isTrivial ? selfLow : selfMed,
              tag: '保留原模型降強度',
              reasonShort: '維持同模型手感並減半思考消耗'
            });
          } else {
            recModel = selfEntry.label;
            recEffort = isTrivial ? selfLow : selfMed;
            rawOptionSpecs.push({
              entry: selfEntry,
              effort: recEffort,
              tag: apiMode ? '推薦降檔省費' : '推薦降檔省量',
              reasonShort: '輕量需求無須高階深度思考'
            });
          }
          reasons.push(
            isTrivial
              ? `這次只是「${promptText.slice(0, 20)}」之類的簡短指示，不需要 ${formatSpec(spec.baseModel, spec.effort)} 的深度思考。`
              : `這次提示僅約 ${charCount} 字、屬輕量需求，使用 ${formatSpec(spec.baseModel, spec.effort)} 有點大材小用。`
          );
          reasons.push(
            apiMode
              ? `改用 ${formatSpec(recModel, recEffort)} 回應更快，並能明顯降低單次 API Token 費用。`
              : `改用 ${formatSpec(recModel, recEffort)} 回應更快，並能把高檔思考額度留給真正困難的任務。`
          );
        } else if (lightTask && !heavyTask && spec.effortRank <= 2 && hasDistinctEconomy) {
          direction = 'downgrade';
          status = isTrivial ? 'high_saving' : 'medium_saving';
          recModel = economy.label;
          recEffort = isTrivial ? econLow : econMed;
          rawOptionSpecs.push({
            entry: economy,
            effort: recEffort,
            tag: apiMode ? 'API 省費首選' : '輕快省量首選',
            reasonShort: apiMode ? '輕量任務改用輕快模型大幅省費' : '保留高階額度給架構／除錯任務'
          });
          if (spec.effort !== 'Low' && selfLow !== spec.effort) {
            rawOptionSpecs.push({
              entry: selfEntry,
              effort: selfLow,
              tag: '同模型降為低思考',
              reasonShort: '維持原模型並減少思考消耗'
            });
          }
          reasons.push(
            isTrivial
              ? `這次只是「${promptText.slice(0, 20)}」之類的簡短指示，改用輕快模型即可立即回應。`
              : `這次提示僅約 ${charCount} 字、屬輕量需求，改用 ${formatSpec(recModel, recEffort)} 更經濟快速。`
          );
        } else if (spec.effort === 'XHigh' && !heavyTask) {
          direction = 'downgrade';
          status = 'medium_saving';
          recModel = selfEntry.label;
          recEffort = lightTask ? selfMed : selfHigh;
          rawOptionSpecs.push({
            entry: selfEntry,
            effort: recEffort,
            tag: '推薦調降思考強度',
            reasonShort: '保留主力模型品質、減少極深思考耗量'
          });
          if (hasDistinctEconomy) {
            rawOptionSpecs.push({
              entry: econEntry,
              effort: econMed,
              tag: '改用輕快模型更省',
              reasonShort: '適合一般日常修改與問答'
            });
          }
          reasons.push('目前開啟 XHigh（極深思考），但這次提示看起來不屬架構／除錯等高難度任務。');
          reasons.push(`改為 ${formatSpec(recModel, recEffort)} 通常品質相當，卻能明顯減緩 5h / 7d 配額消耗。`);
        } else if (spec.effort === 'High' && lightTask && !heavyTask) {
          direction = 'downgrade';
          status = 'light_opt';
          recModel = selfEntry.label;
          recEffort = selfMed;
          rawOptionSpecs.push({
            entry: selfEntry,
            effort: selfMed,
            tag: '同模型降為中思考',
            reasonShort: '回應更俐落且省額度'
          });
          if (hasDistinctEconomy) {
            rawOptionSpecs.push({
              entry: econEntry,
              effort: econMed,
              tag: '輕快模型最省量',
              reasonShort: '最大化保留主力配額'
            });
          }
          reasons.push(`這次需求偏輕量，${formatSpec(recModel, recEffort)} 已足夠。`);
        }
      } else if (spec.tier === 2) {
        const selfLow = pickSupportedEffort(selfEntry, 'Low');
        const selfMed = pickSupportedEffort(selfEntry, 'Medium');
        if (spec.effort === 'XHigh' && !heavyTask) {
          direction = 'downgrade';
          status = 'light_opt';
          recEffort = lightTask ? selfLow : selfMed;
          rawOptionSpecs.push({ entry: selfEntry, effort: recEffort, tag: '推薦調降思考強度' });
          reasons.push(`輕快模型不需開到 XHigh，改為 ${formatSpec(recModel, recEffort)} 即可。`);
        } else if (spec.effort === 'High' && lightTask) {
          direction = 'downgrade';
          status = 'light_opt';
          recEffort = isTrivial ? selfLow : selfMed;
          rawOptionSpecs.push({ entry: selfEntry, effort: recEffort, tag: '輕量快速省額度' });
          reasons.push(`這次需求偏輕量，改為 ${formatSpec(recModel, recEffort)} 更快速省量。`);
        }
      }

      // 配額吃緊時，非重度任務降檔建議更積極
      if (status === 'optimal' && lowQuota && !heavyTask && spec.effortRank >= 3) {
        direction = 'downgrade';
        status = 'medium_saving';
        const selfMed2 = pickSupportedEffort(selfEntry, 'Medium');
        if (hasDistinctEconomy && lightTask) {
          recModel = economy.label;
          recEffort = pickSupportedEffort(economy, 'Medium');
          rawOptionSpecs.push(
            { entry: economy, effort: recEffort, tag: '配額吃緊省量首選' },
            { entry: selfEntry, effort: selfMed2, tag: '同模型降強度備選' }
          );
        } else {
          recModel = selfEntry.label;
          recEffort = selfMed2;
          rawOptionSpecs.push({ entry: selfEntry, effort: selfMed2, tag: '降檔延長可用時間' });
          if (hasDistinctEconomy) {
            rawOptionSpecs.push({ entry: economy, effort: pickSupportedEffort(economy, 'Medium'), tag: '改用輕快模型更省' });
          }
        }
        reasons.push(`目前此模型剩餘配額僅約 ${Math.round(remainingFraction * 100)}%，建議降檔以延長可用時間。`);
      } else if (direction === 'downgrade' && status !== 'optimal' && lowQuota) {
        reasons.push(`提醒：目前此模型剩餘配額僅約 ${Math.round(remainingFraction * 100)}%${veryLowQuota ? '（即將用盡）' : ''}，更值得省著用。`);
        if (status === 'light_opt') status = 'medium_saving';
      }
    }

    const options = buildCandidateOptions(spec, rawOptionSpecs, 3);
    if (options.length > 0) {
      recModel = options[0].baseModel;
      recEffort = options[0].effort;
      altLabel = options[1] ? options[1].label : null;
    }

    const sameChoice = normalizeBaseKey(recModel) === spec.baseKey && recEffort === spec.effort;
    if (sameChoice || options.length === 0) {
      status = 'optimal';
      direction = 'optimal';
    }

    const isUpgradeOrCross = direction === 'upgrade' || direction === 'cross_model';
    const savingRatio = (status === 'optimal' || isUpgradeOrCross)
      ? 0
      : calcSavingsRatio(spec, recModel, recEffort);
    const savingPct = Math.round(savingRatio * 100);
    const shouldPrompt = status !== 'optimal' && (isUpgradeOrCross ? options.length > 0 : savingPct >= 12);

    let badgeLabel = '';
    if (shouldPrompt) {
      if (direction === 'upgrade') {
        badgeLabel = apiMode ? 'API 品質升檔建議 · 複雜任務適配' : '品質升檔建議 · 複雜任務適配';
      } else if (direction === 'cross_model') {
        badgeLabel = (!apiMode && lowQuota)
          ? `配額分流建議 · 目前僅剩 ${Math.round(remainingFraction * 100)}%`
          : (apiMode ? 'API 模型適配建議 · 任務強項匹配' : '模型適配建議 · 任務強項匹配');
      } else {
        const sevText = apiMode
          ? 'API 省費降檔建議'
          : (veryLowQuota ? '配額即將用盡' : (lowQuota ? '配額偏低' : '省量降檔建議'));
        badgeLabel = `${sevText} · 預估可省約 ${savingPct}%`;
      }
    }

    return {
      shouldPrompt,
      status: shouldPrompt ? status : 'optimal',
      direction: shouldPrompt ? direction : 'optimal',
      badgeLabel,
      severity: veryLowQuota ? 'critical' : (lowQuota ? 'warn' : 'info'),
      currentLabel: formatSpec(spec.baseModel, spec.effort),
      currentBaseModel: spec.baseModel,
      currentEffort: spec.effort,
      recommendedLabel: formatSpec(recModel, recEffort),
      recommendedBaseModel: recModel,
      recommendedEffort: recEffort,
      alternativeLabel: altLabel,
      options: shouldPrompt ? options : [],
      savingPct,
      reasons,
      contextTip,
      metrics: {
        charCount,
        lineCount,
        hasCodeBlock,
        hasStackTrace,
        isTrivial,
        isHeavyHint,
        isFrontendCraftHint,
        isMultiAgentHint,
        isLightHint,
        avgThinking,
        avgContext,
        remainingFraction
      }
    };
  }

  // ==========================================================================
  // 送出請求（SendUserCascadeMessage）解析與模型改寫：純函式，可離線單元測試
  // ==========================================================================
  function walkJson(node, visit, path = [], depth = 0) {
    if (depth > 12 || node === null || node === undefined) return;
    visit(node, path);
    if (Array.isArray(node)) {
      node.forEach((v, i) => walkJson(v, visit, path.concat(i), depth + 1));
    } else if (typeof node === 'object') {
      for (const k of Object.keys(node)) walkJson(node[k], visit, path.concat(k), depth + 1);
    }
  }

  function buildModelIdMap(rawUserStatus) {
    const cfgs = rawUserStatus?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
    const idToLabel = new Map();
    const labelToId = new Map();
    if (Array.isArray(cfgs)) {
      for (const c of cfgs) {
        const id = String(c?.modelOrAlias?.model || c?.modelOrAlias?.alias || c?.modelId || '').trim();
        const label = String(c?.label || '').trim();
        if (!id || !label || c.disabled === true) continue;
        idToLabel.set(id, label);
        labelToId.set(label.toLowerCase(), id);
      }
    }
    return { idToLabel, labelToId };
  }

  function extractSendRequestInfo(body, idMap) {
    const result = { promptText: '', cascadeId: '', currentModelId: '', currentLabel: '' };
    if (!body || typeof body !== 'object') return result;
    result.cascadeId = String(body.cascadeId || '').trim();

    const texts = [];
    walkJson(body, (node, path) => {
      if (node && typeof node === 'object' && !Array.isArray(node) && typeof node.text === 'string' && node.text.trim()) {
        const inItems = path.some(p => p === 'items' || p === 'userInput' || p === 'messages');
        if (inItems || path.length <= 2) texts.push(node.text);
      }
    });
    result.promptText = texts.join('\n').trim();

    const map = idMap?.idToLabel;
    if (map && map.size > 0) {
      let hit = '';
      walkJson(body, node => {
        if (!hit && typeof node === 'string' && map.has(node)) hit = node;
      });
      if (hit) {
        result.currentModelId = hit;
        result.currentLabel = map.get(hit) || '';
      }
    }
    return result;
  }

  function rewriteModelInBody(body, fromId, toId) {
    let replaced = 0;
    function clone(node, depth) {
      if (depth > 14) return node;
      if (typeof node === 'string') {
        if (node === fromId) { replaced += 1; return toId; }
        return node;
      }
      if (Array.isArray(node)) return node.map(v => clone(v, depth + 1));
      if (node && typeof node === 'object') {
        const out = {};
        for (const k of Object.keys(node)) out[k] = clone(node[k], depth + 1);
        return out;
      }
      return node;
    }
    const next = clone(body, 0);
    return { body: next, replaced };
  }

  function resolveRecommendedModelId(idMap, baseModel, effort) {
    const labelToId = idMap?.labelToId;
    if (!labelToId || labelToId.size === 0) return null;
    const wanted = [];
    if (effort && effort !== 'Standard') wanted.push(`${baseModel} (${effort})`);
    wanted.push(baseModel);
    for (const w of wanted) {
      const id = labelToId.get(w.toLowerCase());
      if (id) return { id, label: w };
    }
    for (const [label, id] of labelToId.entries()) {
      const spec = parseModelSpec(label);
      if (spec.baseKey === normalizeBaseKey(baseModel) && (effort ? spec.effort === effort : true)) {
        return { id, label };
      }
    }
    return null;
  }

  return {
    parseModelSpec,
    buildLiveCatalog,
    pickSupportedEffort,
    analyzeConversationRecommendation,
    analyzePreSendRecommendation,
    buildModelIdMap,
    extractSendRequestInfo,
    rewriteModelInBody,
    resolveRecommendedModelId,
    buildGlobalAdviceReport
  };
});
