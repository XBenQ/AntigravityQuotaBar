'use strict';

/**
 * AntigravityQuotaBar — 零配額消耗「各對話詳細 Token 用量」統計模組
 * 注入於 dist/quota-monitor-usage.js
 *
 * 設計原則（v1.4.0 永久防遺失版）：
 * 1. 按需執行：僅於使用者點擊面板左上角「詳細資料」按鈕時呼叫，平時 0 背景掃描。
 * 2. 純唯讀零耗費：僅呼叫本機 127.0.0.1 的 GetAllCascadeTrajectories 與
 *    GetCascadeTrajectoryGeneratorMetadata (includeMessages: false)，絕不呼叫任何 LLM 推論。
 * 3. 永不遺失＆突破 50 筆視窗限制：
 *    - 永遠合併全部已封存歷史快取（%LOCALAPPDATA% 主檔 + .bak.json + 專案永久封存檔）
 *    - 支援自動唯讀回補 ~/.gemini/antigravity/conversations/*.db 離線歷史紀錄
 *    - 嚴格單調合併（Monotonic Merge）：即使更新後冷啟動或按「重新整理」，絕不將既有非零紀錄覆蓋歸零
 *    - 本機服務尚未就緒或 RPC 異常時，仍立即顯示完整本機封存歷史紀錄
 */

const fs = require('fs');
const path = require('path');

function getRecoveryModule() {
  try {
    return require('./quota-monitor-usage-recovery');
  } catch {
    return require('./usage-recovery');
  }
}

function getQuotaLedgerModule() {
  try {
    return require('./quota-monitor-ledger');
  } catch {
    return require('./quota-ledger');
  }
}

const recovery = getRecoveryModule();
const quotaLedger = getQuotaLedgerModule();

const CACHE_FILE_NAME = recovery.CACHE_FILE_NAME || 'conv-usage-cache-v1.json';
const CACHE_SCHEMA_VERSION = recovery.CACHE_SCHEMA_VERSION || 1;
const MAX_RPC_FETCH_DEFAULT = 250;
const FETCH_CONCURRENCY = 4;
const USD_TO_TWD_RATE = recovery.USD_TO_TWD_RATE || 32;

const parseTimeMs = recovery.parseTimeMs;
const estimateCostUsd = recovery.estimateCostUsd;
const prettifyModelName = recovery.prettifyModelName;
const mergeConversationRecords = recovery.mergeConversationRecords;

/**
 * 解析單筆 GeneratorMetadata 呼叫紀錄（純函式）
 */
function parseGeneratorMetadataItem(row) {
  if (!row || typeof row !== 'object') return null;
  const cm = row.chatModel || {};
  const u = cm.usage || row.usage || {};

  const input = Math.max(0, Number(u.inputTokens ?? row.inputTokens ?? row.input_tokens ?? 0) || 0);
  const cache = Math.max(0, Number(u.cacheReadTokens ?? row.cacheReadTokens ?? row.cacheTokens ?? row.cache_read_tokens ?? 0) || 0);
  const output = Math.max(0, Number(u.outputTokens ?? row.outputTokens ?? row.output_tokens ?? 0) || 0);
  const thinking = Math.max(0, Number(u.thinkingOutputTokens ?? row.thinkingOutputTokens ?? row.thinkingTokens ?? row.thinking_output_tokens ?? 0) || 0);
  const total = input + cache + output;

  const model = prettifyModelName(
    cm.modelDisplayName ||
    cm.responseModel ||
    cm.model ||
    row.modelLabel ||
    row.model ||
    row.modelId ||
    cm.chatStartMetadata?.requestedModel ||
    ''
  );

  // 忽略完全無 Token 且無模型資訊的空項目
  if (total === 0 && model === '未知模型') return null;

  return {
    model,
    inputTokens: input,
    cacheReadTokens: cache,
    outputTokens: output,
    thinkingTokens: Math.min(output, thinking),
    totalTokens: total,
    costUsd: estimateCostUsd(model, input, cache, output)
  };
}

/**
 * 彙整單一對話的全部 GeneratorMetadata 為對話統計物件（純函式）
 */
function summarizeConversationMetadata(cascadeId, summaryEntry, gmList) {
  const rows = Array.isArray(gmList) ? gmList : [];
  const byModelMap = new Map();

  let calls = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;

  for (const row of rows) {
    const parsed = parseGeneratorMetadataItem(row);
    if (!parsed) continue;
    calls += 1;
    inputTokens += parsed.inputTokens;
    cacheReadTokens += parsed.cacheReadTokens;
    outputTokens += parsed.outputTokens;
    thinkingTokens += parsed.thinkingTokens;
    totalTokens += parsed.totalTokens;
    costUsd += parsed.costUsd;

    let mStat = byModelMap.get(parsed.model);
    if (!mStat) {
      mStat = {
        model: parsed.model,
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        totalTokens: 0,
        costUsd: 0
      };
      byModelMap.set(parsed.model, mStat);
    }
    mStat.calls += 1;
    mStat.inputTokens += parsed.inputTokens;
    mStat.cacheReadTokens += parsed.cacheReadTokens;
    mStat.outputTokens += parsed.outputTokens;
    mStat.thinkingTokens += parsed.thinkingTokens;
    mStat.totalTokens += parsed.totalTokens;
    mStat.costUsd = Number((mStat.costUsd + parsed.costUsd).toFixed(6));
  }

  const byModel = [...byModelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  const workspaceName = recovery.extractWorkspaceNameFromUris(summaryEntry?.workspaces);

  const title = String(summaryEntry?.summary || '').trim() || `對話 ${String(cascadeId).slice(0, 8)}`;
  const lastModifiedMs = parseTimeMs(summaryEntry?.lastModifiedTime || summaryEntry?.updatedAt || summaryEntry?.createdTime);
  const createdMs = parseTimeMs(summaryEntry?.createdTime) || lastModifiedMs;
  const stepCount = Number(summaryEntry?.stepCount || 0) || 0;

  return {
    cascadeId: String(cascadeId),
    title,
    workspaceName,
    stepCount,
    createdMs,
    lastModifiedMs,
    calls,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    totalTokens,
    costUsd: Number(costUsd.toFixed(6)),
    costTwd: Number((costUsd * USD_TO_TWD_RATE).toFixed(2)),
    primaryModel: byModel[0]?.model || '未知模型',
    byModel
  };
}

function buildConversationFingerprint(summaryEntry) {
  const stepCount = Number(summaryEntry?.stepCount || 0) || 0;
  const modMs = parseTimeMs(summaryEntry?.lastModifiedTime || summaryEntry?.updatedAt);
  const title = String(summaryEntry?.summary || '').trim();
  return `${stepCount}|${modMs}|${title}`;
}

async function fetchAllGeneratorMetadataForCascade(callRpc, cascadeId, maxPages = 20) {
  const all = [];
  let offset = 0;
  for (let p = 0; p < maxPages; p++) {
    const res = await callRpc('GetCascadeTrajectoryGeneratorMetadata', {
      cascadeId,
      generatorMetadataOffset: offset,
      includeMessages: false
    });
    const list = Array.isArray(res?.generatorMetadata) ? res.generatorMetadata : [];
    if (list.length === 0) break;
    all.push(...list);
    // 常見分頁上限約 100~200 筆；若一次回傳量已小於 50 通常即為尾頁
    if (list.length < 50) break;
    offset += list.length;
  }
  return all;
}

function isGeminiApiModelLabel(modelLabel) {
  const s = String(modelLabel || '');
  return /gemini|neon|carbon|hydrogen|argon|flash/i.test(s);
}

/**
 * 專為 Gemini API 金鑰（BYOK）模式計算「今日 / 本月 / 自起算日起」的 Gemini 模型用量與估算費用（純函式）
 */
function summarizeApiKeyUsage(conversations, options = {}) {
  const list = Array.isArray(conversations) ? conversations : [];
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const nowDate = new Date(nowMs);
  const todayStartMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const monthStartMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), 1).getTime();
  const customStartRaw = Number(options.apiBillingStartMs);
  const hasCustomStart = Number.isFinite(customStartRaw) && customStartRaw > 0;
  const sinceStartMs = hasCustomStart ? customStartRaw : monthStartMs;

  function makeBucket(startMs) {
    const modelMap = new Map();
    let conversationCount = 0;
    let calls = 0;
    let inputTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let totalTokens = 0;
    let costUsd = 0;

    for (const c of list) {
      const ts = Number(c.lastModifiedMs || c.createdMs || 0);
      if (!ts || ts < startMs) continue;

      const geminiModels = (Array.isArray(c.byModel) ? c.byModel : [])
        .filter(m => isGeminiApiModelLabel(m.model));
      if (geminiModels.length === 0) continue;

      let convMatched = false;
      for (const m of geminiModels) {
        const mTokens = Number(m.totalTokens || 0);
        const mCalls = Number(m.calls || 0);
        if (mTokens <= 0 && mCalls <= 0) continue;
        convMatched = true;
        calls += mCalls;
        inputTokens += Number(m.inputTokens || 0);
        cacheReadTokens += Number(m.cacheReadTokens || 0);
        outputTokens += Number(m.outputTokens || 0);
        thinkingTokens += Number(m.thinkingTokens || 0);
        totalTokens += mTokens;
        costUsd += Number(m.costUsd || 0);

        let agg = modelMap.get(m.model);
        if (!agg) {
          agg = {
            model: m.model,
            calls: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            totalTokens: 0,
            costUsd: 0,
            costTwd: 0
          };
          modelMap.set(m.model, agg);
        }
        agg.calls += mCalls;
        agg.inputTokens += Number(m.inputTokens || 0);
        agg.cacheReadTokens += Number(m.cacheReadTokens || 0);
        agg.outputTokens += Number(m.outputTokens || 0);
        agg.thinkingTokens += Number(m.thinkingTokens || 0);
        agg.totalTokens += mTokens;
        agg.costUsd = Number((agg.costUsd + Number(m.costUsd || 0)).toFixed(6));
        agg.costTwd = Number((agg.costUsd * USD_TO_TWD_RATE).toFixed(2));
      }
      if (convMatched) conversationCount += 1;
    }

    const inputPlusCache = inputTokens + cacheReadTokens;
    const cacheHitRate = inputPlusCache > 0 ? Number((cacheReadTokens / inputPlusCache).toFixed(4)) : 0;
    const topModels = [...modelMap.values()]
      .sort((a, b) => (b.costUsd - a.costUsd) || (b.totalTokens - a.totalTokens))
      .slice(0, 5);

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
      costTwd: Number((costUsd * USD_TO_TWD_RATE).toFixed(1)),
      topModels
    };
  }

  return {
    generatedAtMs: nowMs,
    usdToTwdRate: USD_TO_TWD_RATE,
    todayStartMs,
    monthStartMs,
    hasCustomStart,
    sinceStartMs,
    today: makeBucket(todayStartMs),
    thisMonth: makeBucket(monthStartMs),
    sinceStart: makeBucket(sinceStartMs)
  };
}

/**
 * 彙整對話陣列的總計與分模型統計（純函式）
 */
function aggregateUsageReport(conversations, options = {}) {
  const list = Array.isArray(conversations) ? conversations : [];
  const modelMap = new Map();

  let totalCalls = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let totalThinkingTokens = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;

  for (const c of list) {
    totalCalls += c.calls || 0;
    totalInputTokens += c.inputTokens || 0;
    totalCacheReadTokens += c.cacheReadTokens || 0;
    totalOutputTokens += c.outputTokens || 0;
    totalThinkingTokens += c.thinkingTokens || 0;
    totalTokens += c.totalTokens || 0;
    totalCostUsd += c.costUsd || 0;

    for (const m of (c.byModel || [])) {
      let agg = modelMap.get(m.model);
      if (!agg) {
        agg = {
          model: m.model,
          calls: 0,
          conversationCount: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          costTwd: 0
        };
        modelMap.set(m.model, agg);
      }
      agg.calls += m.calls || 0;
      agg.conversationCount += 1;
      agg.inputTokens += m.inputTokens || 0;
      agg.cacheReadTokens += m.cacheReadTokens || 0;
      agg.outputTokens += m.outputTokens || 0;
      agg.thinkingTokens += m.thinkingTokens || 0;
      agg.totalTokens += m.totalTokens || 0;
      agg.costUsd = Number((agg.costUsd + (m.costUsd || 0)).toFixed(6));
      agg.costTwd = Number((agg.costUsd * USD_TO_TWD_RATE).toFixed(2));
    }
  }

  const byModel = [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  const inputPlusCache = totalInputTokens + totalCacheReadTokens;
  const cacheHitRate = inputPlusCache > 0 ? Number((totalCacheReadTokens / inputPlusCache).toFixed(4)) : 0;

  return {
    ok: true,
    generatedAtMs: Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now(),
    usdToTwdRate: USD_TO_TWD_RATE,
    fromCacheFallback: Boolean(options.fromCacheFallback),
    fallbackReason: options.fallbackReason || null,
    summary: {
      conversationCount: list.length,
      totalCalls,
      totalInputTokens,
      totalCacheReadTokens,
      totalOutputTokens,
      totalThinkingTokens,
      totalTokens,
      cacheHitRate,
      totalCostUsd: Number(totalCostUsd.toFixed(4)),
      totalCostTwd: Number((totalCostUsd * USD_TO_TWD_RATE).toFixed(1))
    },
    conversations: list,
    byModel,
    apiUsage: summarizeApiKeyUsage(list, {
      nowMs: options.nowMs,
      apiBillingStartMs: options.apiBillingStartMs
    }),
    cacheStats: options.cacheStats || null
  };
}

/**
 * 執行按需增量收集（僅在打開詳細統計視窗時呼叫，0 模型配額消耗）
 * - 永遠保留並合併所有歷史已封存對話，不受 GetAllCascadeTrajectories 50 筆視窗截斷影響
 * - 單調合併：既有非零紀錄絕不被 0 或較小數值覆寫
 * - 本機 RPC 未就緒時直接回傳已封存歷史紀錄
 */
async function collectConversationUsageReport(options = {}) {
  const callRpc = typeof options.callRpc === 'function' ? options.callRpc : null;
  const stateDir = options.stateDir || null;
  const projectArchivePath = options.projectArchivePath || null;
  const antigravityDataDir = options.antigravityDataDir || null;
  const forceRefresh = options.force === true;
  const limit = Number.isInteger(Number(options.limit)) && Number(options.limit) > 0
    ? Number(options.limit)
    : MAX_RPC_FETCH_DEFAULT;

  // 1. 先載入多層容錯快取（主快取 + .bak.json + 專案永久封存檔）
  const cache = recovery.loadResilientCache(stateDir, projectArchivePath);
  let cacheDirty = false;

  // 2. 若提供本機 Antigravity 資料目錄，以 mtime 增量比對唯讀同步 SQLite DB（僅讀取有變動或未建檔的 .db，穩定態 < 10ms）
  let sqliteRecoveredCount = 0;
  let sqliteSkippedCount = 0;
  if (antigravityDataDir && fs.existsSync(antigravityDataDir)) {
    try {
      const cachedVals = Object.values(cache.entries).map(e => e?.data).filter(Boolean);
      const hasUnresolvedGenericTitle = cachedVals.some(d => /^對話 [0-9a-f]{8}$/.test(String(d.title || '')));
      const sqliteRes = recovery.scanSqliteConversationHistory(antigravityDataDir, {
        existingEntries: cache.entries,
        force: forceRefresh
      });
      sqliteSkippedCount = Number(sqliteRes.skippedUnchangedCount || 0);
      if (sqliteRes.ok && Object.keys(sqliteRes.entries).length > 0) {
        const merged = recovery.mergeCacheMaps(cache.entries, sqliteRes.entries);
        cache.entries = merged.entries;
        sqliteRecoveredCount = merged.added + merged.upgraded;
        // 若首次補齊 dbMtimeMs 或有新增／升級紀錄，寫回快取讓後續背景預載秒速跳過
        if (sqliteRecoveredCount > 0 || hasUnresolvedGenericTitle || Object.keys(sqliteRes.entries).length > 0) {
          cacheDirty = true;
        }
      }
    } catch { }
  }

  // 3. 嘗試呼叫本機唯讀 RPC 同步最新進行中的對話；若失敗則平順退回封存快取
  let summaryMap = {};
  let rpcFailedReason = null;
  if (callRpc) {
    try {
      const allSummariesRes = await callRpc('GetAllCascadeTrajectories', {});
      summaryMap = allSummariesRes?.trajectorySummaries || {};
    } catch (err) {
      rpcFailedReason = err?.message || '本機服務暫時無法連線';
    }
  } else {
    rpcFailedReason = 'Antigravity 本機服務尚未就緒，先顯示已永久封存的歷史紀錄。';
  }

  const rpcEntries = Object.entries(summaryMap)
    .map(([cascadeId, entry]) => ({
      cascadeId,
      entry: entry || {},
      lastModifiedMs: parseTimeMs(entry?.lastModifiedTime || entry?.updatedAt || entry?.createdTime)
    }))
    .sort((a, b) => b.lastModifiedMs - a.lastModifiedMs)
    .slice(0, limit);

  const toFetch = [];
  let cacheHits = 0;

  for (const item of rpcEntries) {
    const fp = buildConversationFingerprint(item.entry);
    const cached = cache.entries[item.cascadeId] || null;
    if (!forceRefresh && cached && cached.fingerprint === fp && cached.data) {
      cacheHits += 1;
    } else {
      toFetch.push({ ...item, fingerprint: fp });
    }
  }

  let fetchedCount = 0;
  let failedCount = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < toFetch.length) {
      const idx = cursor++;
      const job = toFetch[idx];
      try {
        const gmList = Number(job.entry?.stepCount || 0) > 0
          ? await fetchAllGeneratorMetadataForCascade(callRpc, job.cascadeId)
          : [];
        const fresh = summarizeConversationMetadata(job.cascadeId, job.entry, gmList);
        const prevEntry = cache.entries[job.cascadeId] || null;
        const prevData = prevEntry?.data || null;
        // 關鍵防呆：嚴格單調合併，絕不因冷啟動或空回傳覆寫既有非零歷史
        const merged = mergeConversationRecords(prevData, fresh);
        const nextEntry = {
          fingerprint: job.fingerprint,
          updatedAtMs: Date.now(),
          data: merged
        };
        if (prevEntry?.dbMtimeMs) nextEntry.dbMtimeMs = prevEntry.dbMtimeMs;
        cache.entries[job.cascadeId] = nextEntry;
        fetchedCount += 1;
        cacheDirty = true;
      } catch {
        failedCount += 1;
      }
    }
  }

  if (callRpc && !rpcFailedReason && toFetch.length > 0) {
    const workers = [];
    const workerCount = Math.min(FETCH_CONCURRENCY, toFetch.length);
    for (let i = 0; i < workerCount; i++) workers.push(worker());
    await Promise.all(workers);
  }

  if (cacheDirty) {
    recovery.saveResilientCache(stateDir, cache, projectArchivePath);
  }

  // 4. 合併輸出「全部」永久封存與即時對話，並將子代理用量歸併回其所屬父對話（徹底消除編號對話且零 Token 漏算）
  const rpcIds = new Set(rpcEntries.map(x => x.cascadeId));
  const rawResults = Object.values(cache.entries)
    .map(entry => entry?.data)
    .filter(d => d && typeof d === 'object' && d.cascadeId);

  const rolled = recovery.rollupSubagentsIntoParents(rawResults);
  let results = rolled.conversations;

  // 5. 附加各對話已記錄的模型配額百分比變化（從幾%被扣到幾%）
  try {
    const ledger = quotaLedger.loadResilientLedger(stateDir, options.projectLedgerArchivePath || null);
    results = quotaLedger.attachQuotaUsageToConversations(results, ledger);
  } catch { }

  const archivedOnlyCount = results.filter(c => !rpcIds.has(c.cascadeId)).length;

  // 若 RPC 失敗且完全沒有任何封存紀錄，才回傳錯誤
  if (rpcFailedReason && results.length === 0) {
    return {
      ok: false,
      error: rpcFailedReason
    };
  }

  return aggregateUsageReport(results, {
    nowMs: options.nowMs,
    apiBillingStartMs: options.apiBillingStartMs,
    fromCacheFallback: Boolean(rpcFailedReason),
    fallbackReason: rpcFailedReason,
    cacheStats: {
      totalAvailable: Math.max(Object.keys(summaryMap).length, results.length),
      rpcWindowCount: Object.keys(summaryMap).length,
      archivedOnlyCount,
      mergedSubagentCount: rolled.mergedSubagentCount,
      rawRecordCount: rolled.rawCount,
      sqliteRecoveredCount,
      sqliteSkippedCount,
      scannedCount: results.length,
      cacheHits,
      fetchedCount,
      failedCount
    }
  });
}

module.exports = {
  USD_TO_TWD_RATE,
  parseTimeMs,
  estimateCostUsd,
  parseGeneratorMetadataItem,
  summarizeConversationMetadata,
  buildConversationFingerprint,
  mergeConversationRecords,
  isGeminiApiModelLabel,
  summarizeApiKeyUsage,
  aggregateUsageReport,
  collectConversationUsageReport
};
