'use strict';

/**
 * AntigravityQuotaBar — 零配額消耗模型用量解析器 (純函式、零相依)
 * 同時相容 Electron 主行程 (CommonJS) 與渲染層 (Browser IIFE)
 *
 * 資料來源皆為 Antigravity 本機 LanguageServerService 唯讀狀態查詢：
 * - GetUserStatus (帳號方案 + 各模型 cascadeModelConfigData.clientModelConfigs[].quotaInfo)
 * - RetrieveUserQuotaSummary (各共享配額池與 5h / 7d 視窗餘額與重置時間)
 * 絕不呼叫任何 LLM 推論端點，零 Token / 零配額消耗。
 */

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.__AGY_QUOTA_PARSER__ = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const EFFORT_SUFFIX_RE = /\s*\((Low|Medium|High|XHigh|Thinking|Fast|Standard|Minimal)\)\s*$/i;

  function normalizeLookup(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/\(.*?\)/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function parseTimestampMs(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      if (raw <= 0) return null;
      return raw < 1e12 ? raw * 1000 : raw;
    }
    if (typeof raw === 'object') {
      const sec = Number(raw.seconds ?? raw.sec);
      if (Number.isFinite(sec) && sec > 0) {
        const nanos = Number(raw.nanos || 0);
        return sec * 1000 + Math.floor((Number.isFinite(nanos) ? nanos : 0) / 1e6);
      }
      return null;
    }
    const str = String(raw).trim();
    if (!str) return null;
    const ms = Date.parse(str);
    return Number.isFinite(ms) ? ms : null;
  }

  /**
   * 格式化重置時間與倒數（繁體中文）
   */
  function formatResetMeta(rawResetTime, nowMs = Date.now()) {
    const resetAtMs = parseTimestampMs(rawResetTime);
    if (!resetAtMs) {
      return {
        hasResetTime: false,
        resetAtMs: null,
        resetTimeIso: null,
        countdownText: null,
        shortCountdown: null,
        resetClockText: null,
        isPassed: false
      };
    }

    const diffMs = resetAtMs - nowMs;
    const isPassed = diffMs <= 0;
    let countdownText = '即將重置';
    let shortCountdown = '即將重置';

    if (!isPassed) {
      const totalMins = Math.max(1, Math.ceil(diffMs / 60000));
      const days = Math.floor(totalMins / 1440);
      const hours = Math.floor((totalMins % 1440) / 60);
      const mins = totalMins % 60;
      if (days > 0) {
        countdownText = hours > 0 ? `剩 ${days} 天 ${hours} 小時` : `剩 ${days} 天`;
        shortCountdown = hours > 0 ? `${days}d${hours}h` : `${days}d`;
      } else if (hours > 0) {
        countdownText = mins > 0 ? `剩 ${hours} 小時 ${mins} 分` : `剩 ${hours} 小時`;
        shortCountdown = mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
      } else {
        countdownText = `剩 ${mins} 分鐘`;
        shortCountdown = `${mins}m`;
      }
    }

    const resetDate = new Date(resetAtMs);
    const nowDate = new Date(nowMs);
    const pad2 = n => String(n).padStart(2, '0');
    const hhmm = `${pad2(resetDate.getHours())}:${pad2(resetDate.getMinutes())}`;
    const sameDay =
      resetDate.getFullYear() === nowDate.getFullYear() &&
      resetDate.getMonth() === nowDate.getMonth() &&
      resetDate.getDate() === nowDate.getDate();
    const tomorrow = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1);
    const isTomorrow =
      resetDate.getFullYear() === tomorrow.getFullYear() &&
      resetDate.getMonth() === tomorrow.getMonth() &&
      resetDate.getDate() === tomorrow.getDate();

    let resetClockText;
    if (sameDay) {
      resetClockText = `今日 ${hhmm}`;
    } else if (isTomorrow) {
      resetClockText = `明日 ${hhmm}`;
    } else {
      resetClockText = `${resetDate.getMonth() + 1}/${resetDate.getDate()} ${hhmm}`;
    }

    return {
      hasResetTime: true,
      resetAtMs,
      resetTimeIso: resetDate.toISOString(),
      countdownText,
      shortCountdown,
      resetClockText,
      isPassed
    };
  }

  /**
   * 精準解析 remainingFraction：
   * Protobuf JSON 中 0 值常被省略；僅在模型可用且存在未來 resetTime 時，才將省略值視為 0（已耗盡）。
   */
  function parseQuotaFraction(obj, options = {}) {
    const unavailable = Boolean(options.unavailable);
    if (unavailable) {
      return { fraction: null, hasValue: false, isExhausted: false, source: 'unavailable' };
    }
    if (!obj || typeof obj !== 'object') {
      return { fraction: null, hasValue: false, isExhausted: false, source: 'missing' };
    }

    const directCandidates = [
      obj.remainingFraction,
      obj.remaining_fraction,
      obj.remainingRatio,
      obj.remaining_ratio
    ];
    for (const raw of directCandidates) {
      if (raw !== undefined && raw !== null && raw !== '') {
        const num = Number(raw);
        if (Number.isFinite(num)) {
          const clamped = Math.max(0, Math.min(1, num));
          return {
            fraction: clamped,
            hasValue: true,
            isExhausted: clamped <= 0.0005,
            source: 'explicit'
          };
        }
      }
    }

    const pctCandidates = [obj.remainingPercent, obj.remaining_percent];
    for (const raw of pctCandidates) {
      if (raw !== undefined && raw !== null && raw !== '') {
        const num = Number(raw);
        if (Number.isFinite(num)) {
          const clamped = Math.max(0, Math.min(1, num > 1 ? num / 100 : num));
          return {
            fraction: clamped,
            hasValue: true,
            isExhausted: clamped <= 0.0005,
            source: 'percent'
          };
        }
      }
    }

    const resetMs = parseTimestampMs(obj.resetTime || obj.reset_time);
    if (resetMs !== null && !obj.disabled) {
      return {
        fraction: 0,
        hasValue: true,
        isExhausted: true,
        source: 'omitted_zero_with_reset'
      };
    }

    return { fraction: null, hasValue: false, isExhausted: false, source: 'missing' };
  }

  function formatPercentText(fraction) {
    if (fraction === null || fraction === undefined || !Number.isFinite(Number(fraction))) {
      return '--';
    }
    const pct = Math.max(0, Math.min(100, Math.round(Number(fraction) * 100)));
    return `${pct}%`;
  }

  function classifyLevel(fraction, noPermission = false) {
    if (noPermission) return { level: 'no_permission', label: '無權限' };
    if (fraction === null || fraction === undefined || !Number.isFinite(Number(fraction))) {
      return { level: 'unknown', label: '未知' };
    }
    const f = Number(fraction);
    if (f <= 0.0005) return { level: 'exhausted', label: '已耗盡' };
    if (f < 0.2) return { level: 'critical', label: '偏低' };
    if (f < 0.5) return { level: 'warn', label: '注意' };
    return { level: 'healthy', label: '充足' };
  }

  function inferWindowMeta(rawWindow, fallbackId = '') {
    const text = `${String(rawWindow || '')} ${String(fallbackId || '')}`.toLowerCase();
    if (text.includes('5h') || text.includes('5_hour') || text.includes('5 hour') || text.includes('hour')) {
      return { key: '5h', short: '5h', label: '5 小時限額', rank: 0 };
    }
    if (text.includes('24h') || text.includes('daily') || text.includes('1d') || text.includes('day')) {
      return { key: 'daily', short: '24h', label: '每日限額', rank: 1 };
    }
    if (text.includes('week') || text.includes('7d') || text.includes('weekly')) {
      return { key: 'weekly', short: '7d', label: '每週限額', rank: 2 };
    }
    return { key: 'quota', short: '配額', label: '模型配額', rank: 3 };
  }

  function inferPoolKeyFromHints(hintsText) {
    const s = String(hintsText || '').toLowerCase();
    if (s.includes('3p') || s.includes('claude') || s.includes('sonnet') || s.includes('opus') || s.includes('gpt-oss') || s.includes('gpt_oss')) {
      return 'pool_3p';
    }
    if (s.includes('argon') || s.includes('orchestrator')) {
      return 'pool_gemini_argon';
    }
    if (s.includes('carbon')) {
      return 'pool_gemini_carbon';
    }
    if (s.includes('neon') || s.includes('hydrogen') || s.includes('flash') || s.includes('gemini')) {
      return 'pool_gemini_main';
    }
    return `pool_${normalizeLookup(hintsText).replace(/\s+/g, '_') || 'other'}`;
  }

  const DEFAULT_POOL_TITLES = {
    pool_gemini_main: 'Gemini 主力配額池',
    pool_3p: 'Claude / 第三方模型池',
    pool_gemini_argon: 'Gemini Argon 池',
    pool_gemini_carbon: 'Gemini Carbon 池'
  };

  function stripEffortSuffix(label) {
    const raw = String(label || '').trim();
    const match = raw.match(EFFORT_SUFFIX_RE);
    if (!match) {
      return { productLabel: raw || '未命名模型', effort: null };
    }
    return {
      productLabel: raw.replace(EFFORT_SUFFIX_RE, '').trim() || raw,
      effort: match[1]
    };
  }

  function makeShortModelLabel(label) {
    const cleaned = stripEffortSuffix(label).productLabel;
    if (/^gemini\s*(models|main|主力配額池)$/i.test(cleaned)) return 'Gemini';
    if (/gemini\s*4\s*neon/i.test(cleaned)) return 'Neon';
    if (/gemini\s*4\s*hydrogen/i.test(cleaned)) return 'Hydrogen';
    if (/gemini\s*4\s*argon/i.test(cleaned)) return 'Argon';
    if (/gemini\s*4\s*carbon/i.test(cleaned)) return 'Carbon';
    if (/gemini\s*[\d.]+\s*flash/i.test(cleaned)) {
      const m = cleaned.match(/gemini\s*([\d.]+)\s*flash/i);
      return m ? `Flash ${m[1]}` : 'Flash';
    }
    if (/gemini\s*[\d.]+\s*pro/i.test(cleaned)) {
      const m = cleaned.match(/gemini\s*([\d.]+)\s*pro/i);
      return m ? `Pro ${m[1]}` : 'Pro';
    }
    if (/claude\s*opus/i.test(cleaned)) return 'Opus';
    if (/claude\s*sonnet/i.test(cleaned)) return 'Sonnet';
    if (/gpt-oss/i.test(cleaned)) return 'GPT-OSS';
    if (cleaned.length <= 16) return cleaned;
    return `${cleaned.slice(0, 14)}…`;
  }

  function isRetiredOrInternalConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return true;
    if (cfg.isHistorical === true || cfg.isInternal === true) return true;
    const rawId = String(cfg.modelId || cfg.model || cfg.modelOrAlias?.model || '').trim().toLowerCase();
    const rawLabel = String(cfg.label || '').trim();
    if (/^chat_\d+$/.test(rawId) || rawId.startsWith('tab_')) return true;
    if (/^gemini-2\.5-/i.test(rawId) || /^gemini\s*2\.5\b/i.test(rawLabel)) return true;
    return false;
  }

  function parsePlanInfo(userStatusRes) {
    const root = userStatusRes?.userStatus || userStatusRes || null;
    if (!root || typeof root !== 'object') return null;
    const plan = root.planStatus || {};
    const planInfo = plan.planInfo || {};
    const tier = root.userTier || {};
    const email = String(root.email || root.userEmail || '').trim() || null;
    const planName =
      String(
        tier.name ||
        planInfo.planName ||
        planInfo.teamsTier ||
        plan.planName ||
        ''
      ).trim() || null;

    let availableCredits = null;
    const creditCandidates = [
      plan.availablePromptCredits,
      plan.availableFlowCredits,
      plan.availableCredits,
      planInfo.monthlyPromptCredits
    ];
    for (const c of creditCandidates) {
      if (c !== undefined && c !== null && Number.isFinite(Number(c))) {
        availableCredits = Number(c);
        break;
      }
    }

    return {
      email,
      planName: planName || '個人方案',
      tierId: String(tier.id || planInfo.teamsTier || '').trim() || null,
      availableCredits,
      isUsingLocalGeminiApiKey: root.isUsingLocalGeminiApiKey === true
    };
  }

  function pickPrimaryBucket(buckets, preferredWindow = 'auto') {
    if (!Array.isArray(buckets) || buckets.length === 0) return null;
    const withValue = buckets.filter(b => b.remainingFraction !== null && b.remainingFraction !== undefined);
    if (withValue.length === 0) return buckets[0];

    if (preferredWindow === '5h' || preferredWindow === 'weekly') {
      const exact = withValue.find(b => b.windowKey === preferredWindow);
      if (exact) return exact;
    }

    // auto / both：取最緊縮（剩餘比例最低）的視窗，相同比例優先 5h -> daily -> weekly
    return withValue.slice().sort((a, b) => {
      const diff = Number(a.remainingFraction) - Number(b.remainingFraction);
      if (Math.abs(diff) > 1e-6) return diff;
      return (a.rank ?? 9) - (b.rank ?? 9);
    })[0];
  }

  /**
   * 建置完整模型用量快照（純函式）
   */
  function buildQuotaSnapshot(input = {}) {
    const nowMs = Number.isFinite(Number(input.nowMs)) ? Number(input.nowMs) : Date.now();
    const userStatusRes = input.userStatusRes || null;
    const quotaSummaryRes = input.quotaSummaryRes || null;
    const userRoot = userStatusRes?.userStatus || userStatusRes || null;
    const cascadeData = userRoot?.cascadeModelConfigData || {};
    const rawConfigs = Array.isArray(cascadeData.clientModelConfigs)
      ? cascadeData.clientModelConfigs
      : [];
    const defaultOverride = cascadeData.defaultOverrideModelConfig || null;
    const plan = parsePlanInfo(userStatusRes);

    const summaryRoot = quotaSummaryRes?.response || quotaSummaryRes || null;
    const rawGroups = Array.isArray(summaryRoot?.groups) ? summaryRoot.groups : [];

    // 1. 解析 RetrieveUserQuotaSummary 共享池與多視窗
    const parsedSummaryGroups = rawGroups.map((g, idx) => {
      const title = String(g.displayName || g.name || g.groupId || `配額池 ${idx + 1}`).trim();
      const desc = String(g.description || '').trim();
      const modelIds = Array.isArray(g.modelIds) ? g.modelIds.map(String) : [];
      const poolKey = inferPoolKeyFromHints([g.groupId, title, desc, ...modelIds].join(' '));
      const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
      const buckets = rawBuckets.map((b, bIdx) => {
        const wMeta = inferWindowMeta(b.window, b.bucketId || b.id || `b-${bIdx}`);
        const frac = parseQuotaFraction(b, { unavailable: Boolean(b.disabled) });
        const resetMeta = formatResetMeta(b.resetTime || b.reset_time || null, nowMs);
        const lv = classifyLevel(frac.fraction, Boolean(b.disabled));
        return {
          bucketId: String(b.bucketId || b.id || `${poolKey}-${wMeta.key}-${bIdx}`),
          windowKey: wMeta.key,
          windowShort: wMeta.short,
          windowLabel: wMeta.label,
          rank: wMeta.rank,
          remainingFraction: frac.fraction,
          percentText: formatPercentText(frac.fraction),
          isExhausted: frac.isExhausted,
          level: lv.level,
          levelLabel: lv.label,
          ...resetMeta
        };
      });
      return {
        groupId: String(g.groupId || `group-${idx}`),
        poolKey,
        title,
        description: desc,
        modelIds,
        normalizedHints: [title, desc, ...modelIds].map(normalizeLookup).filter(Boolean),
        buckets
      };
    });

    // 2. 將 clientModelConfigs 按模型產品摺疊多檔位 (Low/Medium/High/XHigh)
    const productMap = new Map();
    for (const cfg of rawConfigs) {
      if (isRetiredOrInternalConfig(cfg)) continue;
      const rawLabel = String(cfg.label || cfg.modelId || cfg.modelOrAlias?.model || '').trim();
      const { productLabel, effort } = stripEffortSuffix(rawLabel);
      const productKey = normalizeLookup(productLabel) || normalizeLookup(cfg.modelId || cfg.modelOrAlias?.model);
      if (!productKey) continue;

      const modelId = String(cfg.modelId || cfg.model || cfg.modelOrAlias?.model || '').trim();
      const disabled = Boolean(cfg.disabled || cfg.isDisabled || cfg.quotaInfo?.disabled);
      const frac = parseQuotaFraction(cfg.quotaInfo || {}, { unavailable: disabled });
      const resetMeta = formatResetMeta(cfg.quotaInfo?.resetTime || null, nowMs);

      const matchedGroup = parsedSummaryGroups.find(sg => {
        if (modelId && sg.modelIds.some(id => id.toLowerCase() === modelId.toLowerCase())) return true;
        return sg.normalizedHints.some(h => h && (h.includes(productKey) || productKey.includes(h)));
      }) || null;

      const poolKey = matchedGroup
        ? matchedGroup.poolKey
        : inferPoolKeyFromHints(`${productLabel} ${modelId}`);

      const mapKey = `${poolKey}::${productKey}`;
      let prod = productMap.get(mapKey);
      if (!prod) {
        prod = {
          productKey,
          productLabel,
          shortLabel: makeShortModelLabel(productLabel),
          poolKey,
          efforts: [],
          modelIds: [],
          remainingFraction: null,
          isExhausted: false,
          hasAvailableMember: false,
          noPermission: false,
          ...formatResetMeta(null, nowMs)
        };
        productMap.set(mapKey, prod);
      }

      if (effort && !prod.efforts.includes(effort)) prod.efforts.push(effort);
      if (modelId && !prod.modelIds.includes(modelId)) prod.modelIds.push(modelId);
      if (!disabled) prod.hasAvailableMember = true;

      if (frac.hasValue) {
        if (prod.remainingFraction === null || frac.fraction < prod.remainingFraction) {
          prod.remainingFraction = frac.fraction;
          prod.isExhausted = frac.isExhausted;
        }
      }
      if (resetMeta.hasResetTime) {
        if (!prod.hasResetTime || (prod.resetAtMs !== null && resetMeta.resetAtMs < prod.resetAtMs)) {
          Object.assign(prod, resetMeta);
        }
      }
    }

    const products = [];
    for (const prod of productMap.values()) {
      prod.noPermission = !prod.hasAvailableMember;
      delete prod.hasAvailableMember;
      if (prod.noPermission) {
        prod.remainingFraction = null;
        prod.isExhausted = false;
      }
      const lv = classifyLevel(prod.remainingFraction, prod.noPermission);
      prod.level = lv.level;
      prod.levelLabel = lv.label;
      prod.percentText = prod.noPermission ? '無權限' : formatPercentText(prod.remainingFraction);
      products.push(prod);
    }

    // 3. 彙整共享配額池清單
    const poolMap = new Map();
    const ensurePool = (poolKey, summaryGroup = null) => {
      let pool = poolMap.get(poolKey);
      if (!pool) {
        pool = {
          poolKey,
          title: summaryGroup?.title || DEFAULT_POOL_TITLES[poolKey] || poolKey,
          description: summaryGroup?.description || '',
          buckets: summaryGroup ? summaryGroup.buckets.map(b => ({ ...b })) : [],
          models: [],
          remainingFraction: null,
          percentText: '--',
          isExhausted: false,
          noPermission: false,
          level: 'unknown',
          levelLabel: '未知',
          primaryBucket: null,
          ...formatResetMeta(null, nowMs)
        };
        poolMap.set(poolKey, pool);
      }
      return pool;
    };

    for (const sg of parsedSummaryGroups) {
      ensurePool(sg.poolKey, sg);
    }
    for (const prod of products) {
      const pool = ensurePool(prod.poolKey, null);
      pool.models.push(prod);
    }

    const pools = [];
    for (const pool of poolMap.values()) {
      // 若該池沒有 quotaSummary buckets，從其下屬模型的 quotaInfo 合成單一配額視窗
      if (pool.buckets.length === 0 && pool.models.length > 0) {
        const availableModels = pool.models.filter(m => !m.noPermission);
        if (availableModels.length === 0) {
          pool.noPermission = true;
        } else {
          let minFrac = null;
          let earliestReset = null;
          for (const m of availableModels) {
            if (m.remainingFraction !== null && (minFrac === null || m.remainingFraction < minFrac)) {
              minFrac = m.remainingFraction;
            }
            if (m.hasResetTime && (!earliestReset || m.resetAtMs < earliestReset.resetAtMs)) {
              earliestReset = m;
            }
          }
          const wMeta = pool.poolKey === 'pool_gemini_argon'
            ? inferWindowMeta('weekly', 'weekly')
            : inferWindowMeta('quota', 'quota');
          const lv = classifyLevel(minFrac, false);
          pool.buckets.push({
            bucketId: `${pool.poolKey}-${wMeta.key}`,
            windowKey: wMeta.key,
            windowShort: wMeta.short,
            windowLabel: wMeta.label,
            rank: wMeta.rank,
            remainingFraction: minFrac,
            percentText: formatPercentText(minFrac),
            isExhausted: minFrac !== null && minFrac <= 0.0005,
            level: lv.level,
            levelLabel: lv.label,
            ...(earliestReset ? {
              hasResetTime: earliestReset.hasResetTime,
              resetAtMs: earliestReset.resetAtMs,
              resetTimeIso: earliestReset.resetTimeIso,
              countdownText: earliestReset.countdownText,
              shortCountdown: earliestReset.shortCountdown,
              resetClockText: earliestReset.resetClockText,
              isPassed: earliestReset.isPassed
            } : formatResetMeta(null, nowMs))
          });
        }
      }

      pool.buckets.sort((a, b) => (a.rank ?? 9) - (b.rank ?? 9));
      const primary = pickPrimaryBucket(pool.buckets, 'auto');
      pool.primaryBucket = primary;

      if (primary && !pool.noPermission) {
        pool.remainingFraction = primary.remainingFraction;
        pool.percentText = primary.percentText;
        pool.isExhausted = primary.isExhausted;
        pool.level = primary.level;
        pool.levelLabel = primary.levelLabel;
        pool.hasResetTime = primary.hasResetTime;
        pool.resetAtMs = primary.resetAtMs;
        pool.resetTimeIso = primary.resetTimeIso;
        pool.countdownText = primary.countdownText;
        pool.shortCountdown = primary.shortCountdown;
        pool.resetClockText = primary.resetClockText;
        pool.isPassed = primary.isPassed;
      } else if (pool.noPermission) {
        pool.percentText = '無權限';
        pool.level = 'no_permission';
        pool.levelLabel = '無權限';
      }

      // 若名稱還是英文預設 key 且底下有模型，自動用精簡模型名組成友善名稱
      if (pool.title === pool.poolKey && pool.models.length > 0) {
        pool.title = pool.models.slice(0, 3).map(m => m.shortLabel).join(' / ');
      }

      pools.push(pool);
    }

    // 排序：主力池優先，其次第三方池，再依剩餘比例由低到高
    const poolOrder = { pool_gemini_main: 0, pool_3p: 1, pool_gemini_argon: 2, pool_gemini_carbon: 3 };
    pools.sort((a, b) => {
      const oa = poolOrder[a.poolKey] ?? 10;
      const ob = poolOrder[b.poolKey] ?? 10;
      if (oa !== ob) return oa - ob;
      const fa = a.remainingFraction ?? 2;
      const fb = b.remainingFraction ?? 2;
      return fa - fb;
    });

    const defaultModelLabel =
      String(defaultOverride?.label || defaultOverride?.modelOrAlias?.model || '').trim() || null;

    return {
      ok: pools.length > 0 || products.length > 0,
      fetchedAtMs: nowMs,
      plan,
      defaultModelLabel,
      pools,
      models: products
    };
  }

  /**
   * 依據目前對話模型、使用者釘選偏好與視窗模式，挑選出右上角工具列最應該呈現的主顯示項目
   */
  function selectToolbarBadge(snapshot, options = {}) {
    if (!snapshot || !Array.isArray(snapshot.pools) || snapshot.pools.length === 0) {
      return null;
    }

    const activeModelHint = String(options.activeModelHint || snapshot.defaultModelLabel || '').trim();
    const pinnedPoolKey = String(options.pinnedPoolKey || 'auto').trim();
    const windowMode = String(options.windowMode || 'auto').trim();

    let targetPool = null;
    let matchedModel = null;
    let matchReason = 'fallback';

    // 1. 使用者手動釘選特定配額池
    if (pinnedPoolKey && pinnedPoolKey !== 'auto' && pinnedPoolKey !== 'tightest') {
      targetPool = snapshot.pools.find(p => p.poolKey === pinnedPoolKey) || null;
      if (targetPool) matchReason = 'pinned';
    }

    // 2. 自動比對目前選用的模型
    if (!targetPool && pinnedPoolKey !== 'tightest' && activeModelHint) {
      const normHint = normalizeLookup(activeModelHint);
      if (normHint) {
        matchedModel = (snapshot.models || []).find(m => {
          const normProd = normalizeLookup(m.productLabel);
          const normShort = normalizeLookup(m.shortLabel);
          if (normProd && (normHint === normProd || normHint.includes(normProd) || normProd.includes(normHint))) {
            return true;
          }
          if (normShort && normShort.length >= 3 && normHint.includes(normShort)) {
            return true;
          }
          return (m.modelIds || []).some(id => normalizeLookup(id) === normHint);
        }) || null;

        if (matchedModel) {
          targetPool = snapshot.pools.find(p => p.poolKey === matchedModel.poolKey) || null;
          if (targetPool) matchReason = 'active_model';
        }
      }
    }

    // 3. 最緊縮可用池優先
    if (!targetPool) {
      const available = snapshot.pools.filter(p => !p.noPermission && p.remainingFraction !== null);
      if (available.length > 0) {
        targetPool = available.slice().sort((a, b) => a.remainingFraction - b.remainingFraction)[0];
        matchReason = 'tightest';
      } else {
        targetPool = snapshot.pools[0];
      }
    }

    const bucket = pickPrimaryBucket(targetPool.buckets, windowMode) || targetPool.primaryBucket;
    const bucket5h = (targetPool.buckets || []).find(b => b.windowKey === '5h') || null;
    const bucket7d = (targetPool.buckets || []).find(b => b.windowKey === 'weekly') || null;

    const displayName = matchedModel
      ? matchedModel.shortLabel
      : (targetPool.models && targetPool.models.length === 1
        ? targetPool.models[0].shortLabel
        : (targetPool.poolKey === 'pool_gemini_main'
          ? 'Gemini'
          : targetPool.poolKey === 'pool_3p'
            ? 'Claude/3P'
            : makeShortModelLabel(targetPool.title)));

    const fraction = bucket ? bucket.remainingFraction : targetPool.remainingFraction;
    const levelInfo = classifyLevel(fraction, targetPool.noPermission);

    const otherBucket = (bucket && bucket.windowKey === '5h')
      ? bucket7d
      : (bucket && bucket.windowKey === 'weekly' ? bucket5h : null);

    return {
      poolKey: targetPool.poolKey,
      poolTitle: targetPool.title,
      displayName,
      matchedModelLabel: matchedModel ? matchedModel.productLabel : null,
      matchReason,
      remainingFraction: fraction,
      percentText: targetPool.noPermission ? '無權限' : formatPercentText(fraction),
      level: levelInfo.level,
      levelLabel: levelInfo.label,
      windowShort: bucket ? bucket.windowShort : null,
      windowLabel: bucket ? bucket.windowLabel : null,
      hasResetTime: Boolean(bucket ? bucket.hasResetTime : targetPool.hasResetTime),
      resetAtMs: bucket ? bucket.resetAtMs : targetPool.resetAtMs,
      countdownText: bucket ? bucket.countdownText : targetPool.countdownText,
      shortCountdown: bucket ? bucket.shortCountdown : targetPool.shortCountdown,
      resetClockText: bucket ? bucket.resetClockText : targetPool.resetClockText,
      otherWindowSummary: otherBucket ? `${otherBucket.windowShort} ${otherBucket.percentText}` : null,
      dualSummary: (bucket5h && bucket7d)
        ? `5h ${bucket5h.percentText} · 7d ${bucket7d.percentText}`
        : null
    };
  }

  return {
    normalizeLookup,
    parseTimestampMs,
    formatResetMeta,
    parseQuotaFraction,
    formatPercentText,
    classifyLevel,
    inferWindowMeta,
    stripEffortSuffix,
    makeShortModelLabel,
    parsePlanInfo,
    pickPrimaryBucket,
    buildQuotaSnapshot,
    selectToolbarBadge
  };
});
