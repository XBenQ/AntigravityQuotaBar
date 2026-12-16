'use strict';

/**
 * AntigravityQuotaBar — 智慧模型與思考強度 (Low / Medium / High / XHigh) 省量建議引擎
 * 純函式、零外部相依、零模型配額消耗。
 *
 * 核心保證（v1.3.0+）：
 * 所有推薦的模型與思考強度，皆動態以 Antigravity 現行版本 `GetUserStatus` 回報的
 * 實際可用模型清單 (availableModels) 為主，絕不推薦已下架或帳號無權限的模型與不支援檔位。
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
  const EFFORT_RE = /\((Low|Medium|High|XHigh|Extra\s*High|Thinking|Fast|Minimal|Standard)\)\s*$/i;

  const EFFORT_META = {
    XHigh: { rank: 4, mult: 1.45, label: 'XHigh（極深思考）' },
    High: { rank: 3, mult: 1.15, label: 'High（高思考）' },
    Medium: { rank: 2, mult: 0.85, label: 'Medium（中思考）' },
    Low: { rank: 1, mult: 0.65, label: 'Low（輕量思考）' },
    Standard: { rank: 2, mult: 0.90, label: '標準' }
  };

  const LIGHT_TASK_RE = /(中文化|翻譯|翻譯漏|字庫|文案|圖卡|整理|備份|捷徑|查詢|查一下|改字|微調|各種改|問題一大堆|dc|discord|通知|排程|日誌|log|ui|css|樣式|清單|摘要|總結|寫信|郵件|規則)/i;
  const COMPLEX_TASK_RE = /(架構|系統設計|重構|演算法|安全性|漏洞|權限|閃爍|診斷|底層|核心|核心引擎|遷移|migration|compiler|kernel|race condition|deadlock|memory leak)/i;

  function normalizeEffort(raw) {
    const s = String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
    if (s === 'xhigh' || s === 'extrahigh') return 'XHigh';
    if (s === 'high' || s === 'thinking') return 'High';
    if (s === 'medium') return 'Medium';
    if (s === 'low' || s === 'fast' || s === 'minimal') return 'Low';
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

      items.push({
        label: spec.baseModel,
        baseKey: spec.baseKey,
        spec,
        efforts,
        isOrchestrator: spec.family === 'orchestrator'
      });
    }

    // 按基礎耗量權重由低（最省）到高排序
    items.sort((a, b) => (a.spec.baseWeight - b.spec.baseWeight) || (a.spec.tier - b.spec.tier));
    return items;
  }

  /**
   * 從指定模型支援的思考強度中，選出最接近目標的合法強度
   */
  function pickSupportedEffort(catalogEntry, desiredEffort) {
    const desired = normalizeEffort(desiredEffort);
    if (!catalogEntry || !Array.isArray(catalogEntry.efforts) || catalogEntry.efforts.length === 0) {
      return desired === 'Standard' ? 'Medium' : desired;
    }
    if (catalogEntry.efforts.includes(desired)) return desired;
    const targetRank = EFFORT_META[desired]?.rank || 2;
    // 優先選最接近且不超過目標的，否則選最接近的
    const sorted = catalogEntry.efforts.slice().sort((a, b) => {
      const da = Math.abs((EFFORT_META[a]?.rank || 2) - targetRank);
      const db = Math.abs((EFFORT_META[b]?.rank || 2) - targetRank);
      if (da !== db) return da - db;
      return (EFFORT_META[a]?.rank || 2) - (EFFORT_META[b]?.rank || 2);
    });
    return sorted[0];
  }

  /**
   * 挑選「比目前模型更省量」且存在於現行版本的最佳經濟模型
   */
  function pickEconomyCandidate(catalog, currentSpec, preferSameVendor = false) {
    const usable = catalog.filter(c => !c.isOrchestrator);
    if (usable.length === 0) return null;

    // 1. 優先挑選同供應商且基礎權重明顯更低的模型（例如 Gemini 4 Neon/Hydrogen -> Gemini 4 Carbon；Claude Opus -> Claude Sonnet）
    const sameVendorLighter = usable.filter(
      c => c.spec.vendor === currentSpec.vendor && c.spec.baseWeight < currentSpec.baseWeight * 0.92
    );
    if (sameVendorLighter.length > 0) {
      return sameVendorLighter[0]; // 已按最省量排序
    }

    if (preferSameVendor) return null;

    // 2. 跨供應商最省量模型（排除比目前更貴的）
    const anyLighter = usable.filter(c => c.spec.baseWeight < currentSpec.baseWeight * 0.92);
    if (anyLighter.length > 0) return anyLighter[0];

    return null;
  }

  /**
   * 尋找與目前對話同模型（或同系列）的現行版本項目；若原模型已下架則回傳 null
   */
  function findLiveMatchForCurrent(catalog, currentSpec) {
    if (!catalog.length) return null;
    const exact = catalog.find(c => c.baseKey === currentSpec.baseKey);
    if (exact) return exact;
    const sameFamily = catalog.find(c => !c.isOrchestrator && c.spec.family === currentSpec.family);
    return sameFamily || null;
  }

  /**
   * 找出整個現行版本清單中最省量的非 Orchestrator 模型（用於策略摘要與下架模型替代）
   */
  function pickOverallLightestLiveModel(catalog) {
    const usable = catalog.filter(c => !c.isOrchestrator);
    return usable.length > 0 ? usable[0] : null;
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
   * 針對單一對話進行零耗費智慧分析，嚴格以現行版本可用模型與強度產出建議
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

    // 選出該對話貢獻最高花費（若同則以呼叫次數）的主力模型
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

    // 對應現行版本清單的可用模型
    const liveSelf = hasLiveCatalog ? findLiveMatchForCurrent(catalog, spec) : null;
    const liveEconomy = hasLiveCatalog ? pickEconomyCandidate(catalog, spec, false) : null;
    const liveOverallLightest = hasLiveCatalog ? pickOverallLightestLiveModel(catalog) : null;

    // 若現行清單存在但此對話使用的是已下架舊模型（例如舊版 Gemini 3.8 Flash），找出現行替代基準
    const isRetiredModel = hasLiveCatalog && !liveSelf;
    const selfModelEntry = liveSelf || liveOverallLightest || null;
    const selfBaseModel = selfModelEntry ? selfModelEntry.label : spec.baseModel;

    // 經濟替代方案（嚴格限現行清單存在之模型；若無更輕模型則改同模型降強度）
    const econEntry = liveEconomy || selfModelEntry;
    const econBaseModel = econEntry ? econEntry.label : (hasLiveCatalog ? selfBaseModel : 'Gemini 4 Carbon');

    const reasons = [];
    let status = 'optimal'; // 'high_saving' | 'medium_saving' | 'light_opt' | 'optimal'
    let recommendedModel = selfBaseModel;
    let recommendedEffort = selfModelEntry ? pickSupportedEffort(selfModelEntry, spec.effort) : spec.effort;
    let alternativeLabel = null;
    let contextTip = null;

    if (calls >= 80 && avgContextPerCall >= 110000) {
      contextTip = `平均單次脈絡高達 ${Math.round(avgContextPerCall / 1000)}K tokens（共 ${calls} 次呼叫），建議適時用 /compact 壓縮或拆開新對話以大幅省量。`;
    }

    // ---- 決策規則（所有推薦皆受現行模型清單與其支援強度約束） ----
    if (isRetiredModel && spec.tier <= 2) {
      // 歷史用過已下架的經濟模型（如舊版 Gemini 3.8 Flash），標示已精省並告知現行可選對應
      status = 'optimal';
      const subTarget = liveOverallLightest
        ? formatSpec(liveOverallLightest.label, pickSupportedEffort(liveOverallLightest, avgThinkingPerCall < 500 ? 'Medium' : 'High'))
        : null;
      reasons.push(`此歷史對話當時已採用經濟型模型 ${formatSpec(spec.baseModel, spec.effort)}，配額效率良好。`);
      if (subTarget) {
        reasons.push(`現行版本清單已無此舊模型，日後同類任務建議直接選用 ${subTarget}。`);
      }
    } else if (spec.tier <= 2) {
      // 現行輕量／均衡模型（例如 Gemini 4 Carbon / Flash / Haiku）
      const effMedium = pickSupportedEffort(selfModelEntry, 'Medium');
      const effLow = pickSupportedEffort(selfModelEntry, 'Low');
      const effHigh = pickSupportedEffort(selfModelEntry, 'High');

      if (spec.effort === 'XHigh' && avgThinkingPerCall < 1100) {
        status = 'light_opt';
        recommendedModel = selfBaseModel;
        recommendedEffort = avgThinkingPerCall < 600 ? effMedium : effHigh;
        reasons.push(`目前在 ${selfBaseModel} 開啟 XHigh，但平均每次思考僅 ${avgThinkingPerCall} tok，改用 ${recommendedEffort} 即可維持同等品質。`);
      } else if (spec.effort === 'High' && calls <= 12 && avgOutputPerCall < 900 && avgThinkingPerCall < 500) {
        status = 'light_opt';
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

      if (isHeavyReasoning) {
        if (spec.effort === 'XHigh' && avgThinkingPerCall < 2600 && !isComplexHint) {
          status = 'light_opt';
          recommendedModel = selfBaseModel;
          recommendedEffort = selfHigh;
          reasons.push(`屬中高難度任務（平均輸出 ${avgOutputPerCall} tok），建議保留 ${selfBaseModel}，思考強度由 XHigh 改為 ${selfHigh} 即可省量又不損品質。`);
        } else {
          status = 'optimal';
          reasons.push(`單次平均思考 ${avgThinkingPerCall} tok、輸出 ${avgOutputPerCall} tok，屬深度複雜推理任務，維持 ${formatSpec(selfBaseModel, recommendedEffort)} 相當合適。`);
        }
      } else if (calls >= 30 && avgOutputPerCall < 1700 && avgThinkingPerCall < 1200) {
        // 典型「高頻反覆迭代 / 工具微調」吃額度大戶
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
        // 輕量短問答卻開高階模型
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
    }

    const savingRatio = status === 'optimal'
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
      medium_saving: '建議調整',
      light_opt: '輕量優化',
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
      recommendedLabel: formatSpec(recommendedModel, recommendedEffort),
      recommendedBaseModel: recommendedModel,
      recommendedEffort,
      alternativeLabel,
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
   * 彙整所有選定區間對話的智慧省量建議與個人習慣策略（嚴格使用現行可用模型清單）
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
    }

    const actionable = items
      .filter(x => x.status !== 'optimal')
      .sort((a, b) => (b.estimatedSavingsUsd - a.estimatedSavingsUsd) || (b.savingPct - a.savingPct));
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
      strategies.push(`建議採「雙檔工作流」：開頭需求規劃用高階模型（High），進入反覆修 Bug、改介面、跑指令與補翻譯時改切現行較省量的 ${lightestLabel}，大幅延長 5h / 7d 配額。`);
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
   * 送出前即時判斷（純函式、零模型消耗）：
   * 依「本次要送出的提示詞」＋ 目前選用的模型／思考強度 ＋ 目前模型剩餘配額 ＋（可選）此對話歷史統計，
   * 判斷是否「大材小用／太浪費」，並嚴格以現行版本可用模型清單提供更省量的建議。
   */
  function analyzePreSendRecommendation(input = {}) {
    const promptText = String(input.promptText || '').trim();
    const currentLabel = String(input.currentLabel || '').trim();
    const liveModels = Array.isArray(input.liveModels) ? input.liveModels : [];
    const conv = input.conversationStats && typeof input.conversationStats === 'object' ? input.conversationStats : null;
    const remainingFraction = Number.isFinite(Number(input.remainingFraction)) ? Number(input.remainingFraction) : null;

    const empty = { shouldPrompt: false, status: 'optimal', reasons: [], currentLabel };
    if (!currentLabel) return { ...empty, skipReason: 'no_current_model' };

    const spec = parseModelSpec(currentLabel);
    const catalog = buildLiveCatalog(liveModels);
    if (catalog.length === 0) return { ...empty, skipReason: 'no_live_catalog' };
    if (spec.family === 'orchestrator') return { ...empty, skipReason: 'orchestrator' };

    const charCount = promptText.length;
    const lineCount = promptText ? promptText.split(/\r?\n/).length : 0;
    const hasCodeBlock = /```/.test(promptText) || /(^|\n)\s{4,}\S/.test(promptText);
    const isTrivial = TRIVIAL_PROMPT_RE.test(promptText);
    const isHeavyHint = HEAVY_PROMPT_RE.test(promptText);
    const isLightHint = LIGHT_TASK_RE.test(promptText);
    const isShort = charCount > 0 && charCount <= 160 && lineCount <= 3;
    const isLong = charCount >= 900 || lineCount >= 25;

    const avgThinking = conv && conv.calls > 0 ? Math.round((conv.thinkingTokens || 0) / conv.calls) : null;
    const avgContext = conv && conv.calls > 0
      ? Math.round(((conv.inputTokens || 0) + (conv.cacheReadTokens || 0)) / conv.calls)
      : null;
    const lowQuota = remainingFraction !== null && remainingFraction <= 0.2;
    const veryLowQuota = remainingFraction !== null && remainingFraction <= 0.08;

    const liveSelf = findLiveMatchForCurrent(catalog, spec);
    const economy = pickEconomyCandidate(catalog, spec, false);
    const hasDistinctEconomy = Boolean(economy && economy.baseKey !== (liveSelf?.baseKey || spec.baseKey));
    const selfEntry = liveSelf || catalog.find(c => !c.isOrchestrator) || null;

    const reasons = [];
    let status = 'optimal';
    let recModel = selfEntry ? selfEntry.label : spec.baseModel;
    let recEffort = selfEntry ? pickSupportedEffort(selfEntry, spec.effort) : spec.effort;
    let altLabel = null;

    const heavyTask = isHeavyHint || (isLong && !isLightHint && !isTrivial) || (hasCodeBlock && isLong);
    const lightTask = isTrivial || (isShort && !isHeavyHint && !hasCodeBlock) || (isLightHint && !isHeavyHint && !isLong);

    if (spec.tier >= 3) {
      const econEntry = hasDistinctEconomy ? economy : selfEntry;
      const selfLow = pickSupportedEffort(selfEntry, 'Low');
      const selfMed = pickSupportedEffort(selfEntry, 'Medium');
      const selfHigh = pickSupportedEffort(selfEntry, 'High');
      const econLow = pickSupportedEffort(econEntry, 'Low');
      const econMed = pickSupportedEffort(econEntry, 'Medium');

      if (lightTask && spec.effortRank >= 3) {
        status = isTrivial || spec.effort === 'XHigh' ? 'high_saving' : 'medium_saving';
        if (hasDistinctEconomy) {
          recModel = econEntry.label;
          recEffort = isTrivial ? econLow : econMed;
          altLabel = formatSpec(selfEntry.label, isTrivial ? selfLow : selfMed);
        } else {
          recModel = selfEntry.label;
          recEffort = isTrivial ? selfLow : selfMed;
        }
        reasons.push(
          isTrivial
            ? `這次只是「${promptText.slice(0, 20)}」之類的簡短指示，不需要 ${formatSpec(spec.baseModel, spec.effort)} 的深度思考。`
            : `這次提示僅約 ${charCount} 字、屬輕量需求，使用 ${formatSpec(spec.baseModel, spec.effort)} 有點大材小用。`
        );
        reasons.push(`改用 ${formatSpec(recModel, recEffort)} 回應更快，並能把高檔思考額度留給真正困難的任務。`);
      } else if (spec.effort === 'XHigh' && !heavyTask) {
        status = 'medium_saving';
        recModel = selfEntry.label;
        recEffort = lightTask ? selfMed : selfHigh;
        reasons.push('目前開啟 XHigh（極深思考），但這次提示看起來不屬架構／除錯等高難度任務。');
        reasons.push(`改為 ${formatSpec(recModel, recEffort)} 通常品質相當，卻能明顯減緩 5h / 7d 配額消耗。`);
      } else if (spec.effort === 'High' && lightTask && !heavyTask) {
        status = 'light_opt';
        recModel = selfEntry.label;
        recEffort = selfMed;
        reasons.push(`這次需求偏輕量，${formatSpec(recModel, recEffort)} 已足夠。`);
      }
    } else if (spec.tier === 2) {
      const selfLow = pickSupportedEffort(selfEntry, 'Low');
      const selfMed = pickSupportedEffort(selfEntry, 'Medium');
      if (spec.effort === 'XHigh' && !heavyTask) {
        status = 'light_opt';
        recEffort = lightTask ? selfLow : selfMed;
        reasons.push(`輕快模型不需開到 XHigh，改為 ${formatSpec(recModel, recEffort)} 即可。`);
      } else if (spec.effort === 'High' && lightTask) {
        status = 'light_opt';
        recEffort = isTrivial ? selfLow : selfMed;
        reasons.push(`這次需求偏輕量，改為 ${formatSpec(recModel, recEffort)} 更快速省量。`);
      }
    }

    // 長對話脈絡提醒（不改變是否建議，但提高訊息價值）
    let contextTip = null;
    if (avgContext !== null && conv && conv.calls >= 40 && avgContext >= 110000) {
      contextTip = `此對話平均單次脈絡約 ${Math.round(avgContext / 1000)}K tokens，每多一句都在重複消耗大量額度，建議先輸入 /compact 或另開新對話。`;
    }

    // 配額吃緊時，輕量任務降檔的建議更積極
    if (status === 'optimal' && lowQuota && !heavyTask && spec.effortRank >= 3) {
      status = 'medium_saving';
      const selfMed2 = pickSupportedEffort(selfEntry, 'Medium');
      if (hasDistinctEconomy && lightTask) {
        recModel = economy.label;
        recEffort = pickSupportedEffort(economy, 'Medium');
        altLabel = formatSpec(selfEntry.label, selfMed2);
      } else {
        recModel = selfEntry.label;
        recEffort = selfMed2;
      }
      reasons.push(`目前此模型剩餘配額僅約 ${Math.round(remainingFraction * 100)}%，建議降檔以延長可用時間。`);
    } else if (status !== 'optimal' && lowQuota) {
      reasons.push(`提醒：目前此模型剩餘配額僅約 ${Math.round(remainingFraction * 100)}%${veryLowQuota ? '（即將用盡）' : ''}，更值得省著用。`);
      if (status === 'light_opt') status = 'medium_saving';
    }

    const sameChoice = normalizeBaseKey(recModel) === spec.baseKey && recEffort === spec.effort;
    if (sameChoice) status = 'optimal';

    const savingRatio = status === 'optimal' ? 0 : calcSavingsRatio(spec, recModel, recEffort);
    const savingPct = Math.round(savingRatio * 100);
    const shouldPrompt = status !== 'optimal' && savingPct >= 12;

    return {
      shouldPrompt,
      status: shouldPrompt ? status : 'optimal',
      severity: veryLowQuota ? 'critical' : (lowQuota ? 'warn' : 'info'),
      currentLabel: formatSpec(spec.baseModel, spec.effort),
      currentBaseModel: spec.baseModel,
      currentEffort: spec.effort,
      recommendedLabel: formatSpec(recModel, recEffort),
      recommendedBaseModel: recModel,
      recommendedEffort: recEffort,
      alternativeLabel: altLabel,
      savingPct,
      reasons,
      contextTip,
      metrics: { charCount, lineCount, hasCodeBlock, isTrivial, isHeavyHint, isLightHint, avgThinking, avgContext, remainingFraction }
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

  /**
   * 由 GetUserStatus 的 clientModelConfigs 建立「模型 ID <-> 顯示名稱」對照表
   */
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

  /**
   * 從送出請求 JSON 取出提示詞文字與目前使用的模型（依已知模型 ID 掃描，不依賴固定欄位路徑）
   */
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

  /**
   * 將請求內所有等於 fromId 的模型字串改為 toId，回傳 { body, replaced }（不修改原物件）
   */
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

  /**
   * 依建議的「基礎模型 + 思考強度」找出實際可送出的模型 ID
   */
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
    // 容許強度字樣差異（如 Extra High）：以基礎名稱 + 強度正規化比對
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
