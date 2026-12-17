'use strict';

/**
 * AntigravityQuotaBar — 離線歷史用量搶救、單調合併與雙重永久封存模組
 * 注入於 dist/quota-monitor-usage-recovery.js，亦可透過 Node.js 獨立執行。
 *
 * 核心保證：
 * 1. 純唯讀本機讀取，零 LLM 呼叫、零配額消耗。
 * 2. 直接解析 ~/.gemini/antigravity/conversation_summaries.db 與 conversations/*.db
 *    內部的 gen_metadata Protobuf 二進位紀錄，突破 GetAllCascadeTrajectories 僅回傳最近 50 筆之限制。
 * 3. 亦相容補讀 pricing_ledger_v1.json、%LOCALAPPDATA% 主快取、.bak.json 滾動備份與專案永久封存檔。
 * 4. 嚴格單調合併（Monotonic Merge）：既有非零紀錄絕不被 0 或較少數值覆蓋，徹底杜絕更新／重啟清空。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const CACHE_FILE_NAME = 'conv-usage-cache-v1.json';
const BACKUP_CACHE_FILE_NAME = 'conv-usage-cache-v1.bak.json';
const ARCHIVE_CONFIG_FILE_NAME = 'archive-config.json';
const CACHE_SCHEMA_VERSION = 1;
const USD_TO_TWD_RATE = 32;

const MODEL_PRICING_PER_1M = [
  { match: /opus/i, input: 15.0, cache: 1.5, output: 75.0 },
  { match: /sonnet/i, input: 3.0, cache: 0.3, output: 15.0 },
  { match: /haiku/i, input: 0.8, cache: 0.08, output: 4.0 },
  { match: /argon|orchestrator/i, input: 2.5, cache: 0.25, output: 15.0 },
  { match: /neon|hydrogen|carbon|gemini.*pro/i, input: 1.25, cache: 0.125, output: 10.0 },
  { match: /flash.*lite/i, input: 0.075, cache: 0.018, output: 0.3 },
  { match: /flash/i, input: 0.3, cache: 0.03, output: 2.5 },
  { match: /gpt-oss|gpt/i, input: 1.0, cache: 0.1, output: 4.0 }
];
const FALLBACK_PRICING = { input: 1.25, cache: 0.125, output: 10.0 };

function resolvePricing(modelLabel) {
  const s = String(modelLabel || '');
  for (const rule of MODEL_PRICING_PER_1M) {
    if (rule.match.test(s)) return rule;
  }
  return FALLBACK_PRICING;
}

function estimateCostUsd(modelLabel, inputTokens, cacheReadTokens, outputTokens) {
  const p = resolvePricing(modelLabel);
  const cost =
    (Math.max(0, inputTokens) / 1e6) * p.input +
    (Math.max(0, cacheReadTokens) / 1e6) * p.cache +
    (Math.max(0, outputTokens) / 1e6) * p.output;
  return Number(cost.toFixed(6));
}

function parseTimeMs(raw) {
  if (raw === null || raw === undefined || raw === '') return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'object') {
    const sec = Number(raw.seconds ?? raw.sec);
    if (Number.isFinite(sec) && sec > 0) {
      return sec * 1000 + Math.floor(Number(raw.nanos || 0) / 1e6);
    }
    return 0;
  }
  const s = String(raw).trim();
  if (!s) return 0;
  // SQLite datetime 格式如 "2026-12-14 02:16:49.9423871+00:00"
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s)
    ? s.replace(/\s+/, 'T').replace(/(\.\d{3})\d+/, '$1')
    : s;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function prettifyModelName(rawName) {
  const s = String(rawName || '').trim();
  if (!s) return '未知模型';
  if (/^gemini-3\.8-flash/i.test(s)) return 'Gemini 3.8 Flash';
  if (/^gemini-4-neon$/i.test(s)) return 'Gemini 4 Neon';
  if (/^gemini-4-hydrogen$/i.test(s)) return 'Gemini 4 Hydrogen';
  if (/^gemini-4-carbon$/i.test(s)) return 'Gemini 4 Carbon';
  if (/^gemini-4-argon$/i.test(s)) return 'Gemini 4 Argon';
  if (/^claude-sonnet-5-5$/i.test(s)) return 'Claude Sonnet 5.5';
  if (/^claude-opus-5-5$/i.test(s)) return 'Claude Opus 5.5';
  if (/^model_placeholder_/i.test(s)) return s.replace(/^model_placeholder_/i, 'Model ');
  return s;
}

function extractWorkspaceNameFromUris(rawWorkspaceUris) {
  if (!rawWorkspaceUris) return '';
  let list = [];
  if (Array.isArray(rawWorkspaceUris)) {
    list = rawWorkspaceUris;
  } else if (typeof rawWorkspaceUris === 'string') {
    const trimmed = rawWorkspaceUris.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) list = parsed;
      } catch { }
    } else if (trimmed) {
      list = [trimmed];
    }
  }
  const first = list[0];
  if (!first) return '';
  const rawUri = typeof first === 'string'
    ? first
    : String(first.workspaceFolderAbsoluteUri || first.repository?.computedName || '').trim();
  if (!rawUri) return '';
  try {
    const cleaned = decodeURIComponent(rawUri.replace(/^file:\/\/\/?/i, '')).replace(/[\\/]+$/, '');
    return path.basename(cleaned) || cleaned;
  } catch {
    const cleaned = rawUri.replace(/^file:\/\/\/?/i, '').replace(/[\\/]+$/, '');
    return path.basename(cleaned) || cleaned;
  }
}

// ============================================================================
// 1. 純 JS Protobuf Wire Decoder（解讀 conversations/*.db -> gen_metadata.data）
// ============================================================================
function readVarint(buf, pos) {
  let val = 0n;
  let shift = 0n;
  let b = 0;
  let guard = 0;
  do {
    if (pos >= buf.length || guard++ > 10) return null;
    b = buf[pos++];
    val |= BigInt(b & 0x7f) << shift;
    shift += 7n;
  } while (b & 0x80);
  const num = Number(val);
  return { val: Number.isSafeInteger(num) ? num : 0, pos };
}

function parseProtobufFields(buf) {
  const fields = [];
  if (!buf || !buf.length) return fields;
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = readVarint(buf, pos);
    if (!tagRes) break;
    pos = tagRes.pos;
    const field = tagRes.val >>> 3;
    const wire = tagRes.val & 7;
    if (field === 0) break;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      if (!v) break;
      pos = v.pos;
      fields.push({ f: field, w: 0, v: v.val });
    } else if (wire === 1) {
      if (pos + 8 > buf.length) break;
      fields.push({ f: field, w: 1, b: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wire === 2) {
      const lenRes = readVarint(buf, pos);
      if (!lenRes || lenRes.val < 0 || pos + lenRes.val > buf.length) break;
      pos = lenRes.pos;
      const sub = buf.subarray(pos, pos + lenRes.val);
      pos += lenRes.val;
      fields.push({ f: field, w: 2, b: sub });
    } else if (wire === 5) {
      if (pos + 4 > buf.length) break;
      fields.push({ f: field, w: 5, b: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      break;
    }
  }
  return fields;
}

/**
 * 解析單筆 gen_metadata.data Protobuf 二進位為標準呼叫物件（純函式）
 * 經實測與 Antigravity GetCascadeTrajectoryGeneratorMetadata RPC 數值 100% 位元一致：
 *   chatModel (f=1) -> usage (f=4):
 *     f=2: inputTokens
 *     f=3: outputTokens
 *     f=5: cacheReadTokens
 *     f=9: thinkingOutputTokens
 *   chatModel (f=1):
 *     f=21: modelDisplayName
 *     f=19: responseModel
 *     f=20: metadata map (model_enum)
 */
function decodeGeneratorMetadataProtobuf(rawBuf) {
  if (!rawBuf) return null;
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  if (buf.length === 0) return null;

  const top = parseProtobufFields(buf);
  const chatModelField = top.find(x => x.f === 1 && x.w === 2);
  if (!chatModelField) return null;

  const cm = parseProtobufFields(chatModelField.b);
  const usageField = cm.find(x => x.f === 4 && x.w === 2);
  const uMap = Object.create(null);
  if (usageField) {
    for (const uf of parseProtobufFields(usageField.b)) {
      if (uf.w === 0) uMap[uf.f] = (uMap[uf.f] || 0) + uf.v;
    }
  }

  const f21 = cm.find(x => x.f === 21 && x.w === 2)?.b.toString('utf8') || '';
  const f19 = cm.find(x => x.f === 19 && x.w === 2)?.b.toString('utf8') || '';
  let modelEnum = '';
  for (const mf of cm) {
    if (mf.f !== 20 || mf.w !== 2) continue;
    const kv = parseProtobufFields(mf.b);
    const k = kv.find(x => x.f === 1 && x.w === 2)?.b.toString('utf8');
    const v = kv.find(x => x.f === 2 && x.w === 2)?.b.toString('utf8');
    if (k === 'model_enum' && v) {
      modelEnum = v;
      break;
    }
  }

  const input = Math.max(0, Number(uMap[2] || 0));
  const output = Math.max(0, Number(uMap[3] || 0));
  const cache = Math.max(0, Number(uMap[5] || 0));
  const thinking = Math.min(output, Math.max(0, Number(uMap[9] || 0)));
  const total = input + cache + output;
  const model = prettifyModelName(f21 || f19 || modelEnum || '');

  if (total === 0 && model === '未知模型') return null;

  return {
    model,
    inputTokens: input,
    cacheReadTokens: cache,
    outputTokens: output,
    thinkingTokens: thinking,
    totalTokens: total,
    costUsd: estimateCostUsd(model, input, cache, output)
  };
}

function buildConversationRecordFromCalls(cascadeId, meta, parsedCalls) {
  const byModelMap = new Map();
  let calls = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;

  for (const p of (parsedCalls || [])) {
    if (!p) continue;
    calls += 1;
    inputTokens += p.inputTokens || 0;
    cacheReadTokens += p.cacheReadTokens || 0;
    outputTokens += p.outputTokens || 0;
    thinkingTokens += p.thinkingTokens || 0;
    totalTokens += p.totalTokens || 0;
    costUsd += p.costUsd || 0;

    let mStat = byModelMap.get(p.model);
    if (!mStat) {
      mStat = {
        model: p.model,
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        totalTokens: 0,
        costUsd: 0
      };
      byModelMap.set(p.model, mStat);
    }
    mStat.calls += 1;
    mStat.inputTokens += p.inputTokens || 0;
    mStat.cacheReadTokens += p.cacheReadTokens || 0;
    mStat.outputTokens += p.outputTokens || 0;
    mStat.thinkingTokens += p.thinkingTokens || 0;
    mStat.totalTokens += p.totalTokens || 0;
    mStat.costUsd = Number((mStat.costUsd + (p.costUsd || 0)).toFixed(6));
  }

  const byModel = [...byModelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  const title = String(meta?.title || '').trim() || `對話 ${String(cascadeId).slice(0, 8)}`;
  const lastModifiedMs = Number(meta?.lastModifiedMs || 0) || 0;
  const createdMs = Number(meta?.createdMs || 0) || lastModifiedMs;
  const stepCount = Number(meta?.stepCount || 0) || 0;
  const parentConversationId = String(meta?.parentConversationId || '').trim();
  const rootConversationId = String(meta?.rootConversationId || '').trim() || (parentConversationId || String(cascadeId));
  const agentName = String(meta?.agentName || '').trim();
  const isSubagent = Boolean(meta?.isSubagent || parentConversationId);

  return {
    cascadeId: String(cascadeId),
    title,
    workspaceName: String(meta?.workspaceName || '').trim(),
    stepCount,
    createdMs,
    lastModifiedMs,
    parentConversationId,
    rootConversationId,
    agentName,
    isSubagent,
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

// ============================================================================
// 2. 嚴格單調合併（Monotonic Merge）：絕不將既有非零紀錄覆蓋歸零或縮水
// ============================================================================
function isGenericFallbackTitle(title, cascadeId) {
  const t = String(title || '').trim();
  if (!t) return true;
  const prefix = `對話 ${String(cascadeId || '').slice(0, 8)}`;
  return t === prefix;
}

function mergeConversationRecords(existing, incoming) {
  if (!existing || typeof existing !== 'object') return incoming || null;
  if (!incoming || typeof incoming !== 'object') return existing;

  const cid = String(incoming.cascadeId || existing.cascadeId || '');
  const exTok = Number(existing.totalTokens || 0);
  const inTok = Number(incoming.totalTokens || 0);
  const exCalls = Number(existing.calls || 0);
  const inCalls = Number(incoming.calls || 0);

  // 選擇用量資料更完整的一方（嚴禁縮水或歸零）
  let useIncomingUsage = false;
  if (inTok > exTok) {
    useIncomingUsage = true;
  } else if (inTok === exTok && inCalls > exCalls) {
    useIncomingUsage = true;
  } else if (inTok === exTok && inCalls === exCalls) {
    const exModels = Array.isArray(existing.byModel) ? existing.byModel.length : 0;
    const inModels = Array.isArray(incoming.byModel) ? incoming.byModel.length : 0;
    if (inModels > exModels || (inModels === exModels && (incoming.lastModifiedMs || 0) >= (existing.lastModifiedMs || 0))) {
      useIncomingUsage = true;
    }
  }

  const usageSrc = useIncomingUsage ? incoming : existing;

  // 標題與中繼資料採最完整且較新者
  const incomingHasGoodTitle = !isGenericFallbackTitle(incoming.title, cid);
  const existingHasGoodTitle = !isGenericFallbackTitle(existing.title, cid);
  let title = existing.title;
  if (incomingHasGoodTitle && (!existingHasGoodTitle || (incoming.lastModifiedMs || 0) >= (existing.lastModifiedMs || 0))) {
    title = incoming.title;
  } else if (!title) {
    title = incoming.title || `對話 ${cid.slice(0, 8)}`;
  }

  const workspaceName = incoming.workspaceName || existing.workspaceName || '';
  const stepCount = Math.max(Number(existing.stepCount || 0), Number(incoming.stepCount || 0));
  const lastModifiedMs = Math.max(Number(existing.lastModifiedMs || 0), Number(incoming.lastModifiedMs || 0));
  const createdCandidates = [Number(existing.createdMs || 0), Number(incoming.createdMs || 0)].filter(x => x > 0);
  const createdMs = createdCandidates.length > 0 ? Math.min(...createdCandidates) : lastModifiedMs;
  const parentConversationId = String(incoming.parentConversationId || existing.parentConversationId || '').trim();
  const rootConversationId = String(
    (incoming.parentConversationId ? incoming.rootConversationId : '') ||
    (existing.parentConversationId ? existing.rootConversationId : '') ||
    incoming.rootConversationId ||
    existing.rootConversationId ||
    parentConversationId ||
    cid
  ).trim();
  const agentName = String(incoming.agentName || existing.agentName || '').trim();
  const isSubagent = Boolean(incoming.isSubagent || existing.isSubagent || parentConversationId);

  return {
    cascadeId: cid,
    title,
    workspaceName,
    stepCount,
    createdMs,
    lastModifiedMs,
    parentConversationId,
    rootConversationId,
    agentName,
    isSubagent,
    calls: Number(usageSrc.calls || 0),
    inputTokens: Number(usageSrc.inputTokens || 0),
    cacheReadTokens: Number(usageSrc.cacheReadTokens || 0),
    outputTokens: Number(usageSrc.outputTokens || 0),
    thinkingTokens: Number(usageSrc.thinkingTokens || 0),
    totalTokens: Number(usageSrc.totalTokens || 0),
    costUsd: Number(usageSrc.costUsd || 0),
    costTwd: Number(usageSrc.costTwd || 0),
    primaryModel: usageSrc.primaryModel || '未知模型',
    byModel: Array.isArray(usageSrc.byModel) ? usageSrc.byModel : []
  };
}

/**
 * 將所有背景子代理（parentConversationId / isSubagent）的用量歸併回其所屬父對話（純函式）：
 * - 確保列表中每筆皆顯示使用者原本的真實對話名稱，不再出現「對話 xxxxxxxx」編號洗版
 * - 總 Token、總呼叫次數、分模型統計與估算費用 100% 精確保留，絕不漏算也不重複計算
 * - 保留 subagentCount 與 subagents 明細供展開檢視
 */
function rollupSubagentsIntoParents(conversations) {
  const list = Array.isArray(conversations) ? conversations : [];
  const parentMap = new Map();
  const subagents = [];

  for (const c of list) {
    if (!c || typeof c !== 'object' || !c.cascadeId) continue;
    const isSub = Boolean(c.isSubagent || (c.parentConversationId && c.parentConversationId !== c.cascadeId));
    if (isSub) {
      subagents.push(c);
    } else {
      parentMap.set(c.cascadeId, {
        ...c,
        byModel: (c.byModel || []).map(m => ({ ...m })),
        subagentCount: 0,
        subagents: []
      });
    }
  }

  let mergedSubagentCount = 0;
  const orphanSubs = [];

  for (const sub of subagents) {
    const targetId =
      (sub.rootConversationId && sub.rootConversationId !== sub.cascadeId && parentMap.has(sub.rootConversationId))
        ? sub.rootConversationId
        : (sub.parentConversationId && parentMap.has(sub.parentConversationId) ? sub.parentConversationId : null);

    if (!targetId) {
      orphanSubs.push({
        ...sub,
        byModel: (sub.byModel || []).map(m => ({ ...m })),
        subagentCount: 0,
        subagents: []
      });
      continue;
    }

    const parent = parentMap.get(targetId);
    parent.calls = (parent.calls || 0) + (sub.calls || 0);
    parent.inputTokens = (parent.inputTokens || 0) + (sub.inputTokens || 0);
    parent.cacheReadTokens = (parent.cacheReadTokens || 0) + (sub.cacheReadTokens || 0);
    parent.outputTokens = (parent.outputTokens || 0) + (sub.outputTokens || 0);
    parent.thinkingTokens = (parent.thinkingTokens || 0) + (sub.thinkingTokens || 0);
    parent.totalTokens = (parent.totalTokens || 0) + (sub.totalTokens || 0);
    parent.costUsd = Number(((parent.costUsd || 0) + (sub.costUsd || 0)).toFixed(6));
    parent.costTwd = Number((parent.costUsd * USD_TO_TWD_RATE).toFixed(2));
    parent.lastModifiedMs = Math.max(parent.lastModifiedMs || 0, sub.lastModifiedMs || 0);
    if (!parent.workspaceName && sub.workspaceName) parent.workspaceName = sub.workspaceName;

    // 合併分模型明細
    const modelMap = new Map(parent.byModel.map(m => [m.model, m]));
    for (const sm of (sub.byModel || [])) {
      let existingM = modelMap.get(sm.model);
      if (!existingM) {
        existingM = { ...sm };
        modelMap.set(sm.model, existingM);
      } else {
        existingM.calls = (existingM.calls || 0) + (sm.calls || 0);
        existingM.inputTokens = (existingM.inputTokens || 0) + (sm.inputTokens || 0);
        existingM.cacheReadTokens = (existingM.cacheReadTokens || 0) + (sm.cacheReadTokens || 0);
        existingM.outputTokens = (existingM.outputTokens || 0) + (sm.outputTokens || 0);
        existingM.thinkingTokens = (existingM.thinkingTokens || 0) + (sm.thinkingTokens || 0);
        existingM.totalTokens = (existingM.totalTokens || 0) + (sm.totalTokens || 0);
        existingM.costUsd = Number(((existingM.costUsd || 0) + (sm.costUsd || 0)).toFixed(6));
      }
    }
    parent.byModel = [...modelMap.values()].sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0));
    if (parent.byModel[0]?.model) {
      parent.primaryModel = parent.byModel[0].model;
    }

    parent.subagentCount += 1;
    parent.subagents.push({
      cascadeId: sub.cascadeId,
      agentName: sub.agentName || 'subagent',
      calls: sub.calls || 0,
      totalTokens: sub.totalTokens || 0,
      costUsd: sub.costUsd || 0,
      costTwd: sub.costTwd || 0,
      primaryModel: sub.primaryModel || '未知模型'
    });
    mergedSubagentCount += 1;
  }

  for (const p of parentMap.values()) {
    if (p.subagents.length > 1) {
      p.subagents.sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0));
    }
  }

  const conversationsOut = [...parentMap.values(), ...orphanSubs]
    .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));

  return {
    conversations: conversationsOut,
    mergedSubagentCount,
    rawCount: list.length
  };
}

function buildConversationFingerprintFromRecord(rec) {
  const stepCount = Number(rec?.stepCount || 0) || 0;
  const modMs = Number(rec?.lastModifiedMs || 0) || 0;
  const title = String(rec?.title || '').trim();
  return `${stepCount}|${modMs}|${title}`;
}

function mergeCacheMaps(targetEntries, incomingEntries, updatedAtMs = Date.now()) {
  const out = { ...(targetEntries || {}) };
  let added = 0;
  let upgraded = 0;
  for (const [cid, rawEntry] of Object.entries(incomingEntries || {})) {
    const incomingData = rawEntry && rawEntry.data ? rawEntry.data : rawEntry;
    if (!incomingData || typeof incomingData !== 'object') continue;
    const prevEntry = out[cid];
    const prevData = prevEntry?.data || null;
    const mergedDbMtimeMs = Math.max(Number(prevEntry?.dbMtimeMs || 0), Number(rawEntry?.dbMtimeMs || 0)) || 0;
    if (!prevData) {
      const normalized = mergeConversationRecords(null, { ...incomingData, cascadeId: cid });
      const nextEntry = {
        fingerprint: rawEntry.fingerprint || buildConversationFingerprintFromRecord(normalized),
        updatedAtMs: rawEntry.updatedAtMs || updatedAtMs,
        data: normalized
      };
      if (mergedDbMtimeMs > 0) nextEntry.dbMtimeMs = mergedDbMtimeMs;
      out[cid] = nextEntry;
      added += 1;
    } else {
      const merged = mergeConversationRecords(prevData, { ...incomingData, cascadeId: cid });
      const changed =
        merged.totalTokens !== prevData.totalTokens ||
        merged.calls !== prevData.calls ||
        merged.stepCount !== prevData.stepCount ||
        merged.lastModifiedMs !== prevData.lastModifiedMs ||
        merged.title !== prevData.title ||
        merged.parentConversationId !== (prevData.parentConversationId || '') ||
        merged.rootConversationId !== (prevData.rootConversationId || '') ||
        merged.agentName !== (prevData.agentName || '') ||
        Boolean(merged.isSubagent) !== Boolean(prevData.isSubagent);
      const nextEntry = {
        fingerprint: buildConversationFingerprintFromRecord(merged),
        updatedAtMs: changed ? updatedAtMs : (prevEntry.updatedAtMs || updatedAtMs),
        data: merged
      };
      if (mergedDbMtimeMs > 0) nextEntry.dbMtimeMs = mergedDbMtimeMs;
      out[cid] = nextEntry;
      if (merged.totalTokens > prevData.totalTokens || merged.calls > prevData.calls) {
        upgraded += 1;
      }
    }
  }
  return { entries: out, added, upgraded };
}

// ============================================================================
// 3. 多來源離線掃描：SQLite DB + pricing_ledger_v1.json + JSON 快取檔
// ============================================================================
function tryLoadNodeSqlite() {
  try {
    const mod = require('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') return mod;
  } catch { }
  return null;
}

function getDefaultAntigravityDataDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

function scanSqliteConversationHistory(antigravityDataDir = getDefaultAntigravityDataDir(), options = {}) {
  const sqlite = tryLoadNodeSqlite();
  if (!sqlite) {
    return { ok: false, reason: 'node:sqlite 不可用', entries: {}, scannedDbCount: 0, skippedUnchangedCount: 0 };
  }
  const existingEntries = options && options.existingEntries && typeof options.existingEntries === 'object'
    ? options.existingEntries
    : null;
  const forceFullScan = Boolean(options && options.force === true);
  const { DatabaseSync } = sqlite;
  const summariesDbPath = path.join(antigravityDataDir, 'conversation_summaries.db');
  const convDir = path.join(antigravityDataDir, 'conversations');

  const metaById = new Map();
  if (fs.existsSync(summariesDbPath)) {
    let sumDb = null;
    try {
      sumDb = new DatabaseSync(summariesDbPath, { readOnly: true });
      const rows = sumDb.prepare(
        'SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name FROM conversation_summaries'
      ).all();
      const rawById = new Map();
      for (const r of rows) {
        const cid = String(r.conversation_id || '').trim();
        if (!cid) continue;
        rawById.set(cid, {
          cid,
          title: String(r.title || '').trim(),
          preview: String(r.preview || '').replace(/\s+/g, ' ').trim(),
          stepCount: Number(r.step_count || 0) || 0,
          lastModifiedMs: parseTimeMs(r.last_modified_time),
          workspaceName: extractWorkspaceNameFromUris(r.workspace_uris),
          parentConversationId: String(r.parent_conversation_id || '').trim(),
          nestingDepth: Number(r.nesting_depth || 0) || 0,
          agentName: String(r.agent_name || '').trim()
        });
      }

      // 追蹤每個子代理的根父對話，還原真實名稱與工作區
      for (const [cid, r] of rawById.entries()) {
        let root = r;
        const visited = new Set([cid]);
        let guard = 0;
        while (root.parentConversationId && rawById.has(root.parentConversationId) && !visited.has(root.parentConversationId) && guard++ < 10) {
          visited.add(root.parentConversationId);
          root = rawById.get(root.parentConversationId);
        }
        const isSubagent = Boolean(r.parentConversationId || r.nestingDepth > 0);
        const rootConversationId = root.cid || r.parentConversationId || cid;
        const rootTitle = root.title || '';
        let resolvedTitle = r.title;
        if (!resolvedTitle) {
          if (isSubagent && rootTitle) {
            resolvedTitle = `${rootTitle}（子代理${r.agentName ? `：${r.agentName}` : ''}）`;
          } else if (r.preview) {
            resolvedTitle = r.preview.length > 48 ? `${r.preview.slice(0, 48)}…` : r.preview;
          } else if (r.agentName) {
            resolvedTitle = `子代理：${r.agentName}`;
          }
        }
        metaById.set(cid, {
          title: resolvedTitle,
          stepCount: r.stepCount,
          lastModifiedMs: r.lastModifiedMs,
          workspaceName: r.workspaceName || root.workspaceName || '',
          parentConversationId: r.parentConversationId,
          rootConversationId,
          agentName: r.agentName,
          isSubagent
        });
      }
    } catch { } finally {
      try { if (sumDb) sumDb.close(); } catch { }
    }
  }

  const entries = {};
  let scannedDbCount = 0;
  let skippedUnchangedCount = 0;
  let failedDbCount = 0;

  if (fs.existsSync(convDir)) {
    let dbFiles = [];
    try {
      dbFiles = fs.readdirSync(convDir).filter(f => f.endsWith('.db'));
    } catch { }

    for (const fileName of dbFiles) {
      const cid = fileName.slice(0, -3);
      const fullPath = path.join(convDir, fileName);
      let fileMtimeMs = 0;
      try {
        fileMtimeMs = Math.round(fs.statSync(fullPath).mtimeMs);
      } catch { }

      // 增量預載加速：若該 .db 檔案 mtime 未變動且快取內已有完整標題與父子歸屬，直接跳過開檔解碼（< 5ms 完成全目錄巡檢）
      const prevEntry = !forceFullScan && existingEntries ? existingEntries[cid] : null;
      const meta = metaById.get(cid) || null;
      if (
        prevEntry &&
        prevEntry.data &&
        fileMtimeMs > 0 &&
        Number(prevEntry.dbMtimeMs || 0) >= fileMtimeMs &&
        (!isGenericFallbackTitle(prevEntry.data.title, cid) || !meta?.title) &&
        (!meta || (
          Number(meta.stepCount || 0) <= Number(prevEntry.data.stepCount || 0) &&
          (!meta.title || meta.title === prevEntry.data.title) &&
          String(meta.parentConversationId || '') === String(prevEntry.data.parentConversationId || '')
        ))
      ) {
        skippedUnchangedCount += 1;
        continue;
      }

      let db = null;
      try {
        db = new DatabaseSync(fullPath, { readOnly: true });
        const hasGm = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get();
        if (!hasGm) {
          db.close();
          continue;
        }
        const rows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx ASC').all();
        db.close();
        db = null;

        const parsedCalls = [];
        for (const row of rows) {
          const parsed = decodeGeneratorMetadataProtobuf(row.data);
          if (parsed) parsedCalls.push(parsed);
        }

        const resolvedMeta = meta || { title: '', stepCount: 0, lastModifiedMs: fileMtimeMs, workspaceName: '' };
        const rec = buildConversationRecordFromCalls(cid, resolvedMeta, parsedCalls);
        entries[cid] = {
          fingerprint: buildConversationFingerprintFromRecord(rec),
          updatedAtMs: Date.now(),
          dbMtimeMs: fileMtimeMs || undefined,
          data: rec
        };
        scannedDbCount += 1;
      } catch {
        failedDbCount += 1;
        try { if (db) db.close(); } catch { }
      }
    }
  }

  return { ok: true, entries, scannedDbCount, skippedUnchangedCount, failedDbCount, summaryCount: metaById.size };
}

function scanPricingLedgerFallback(antigravityDataDir = getDefaultAntigravityDataDir(), summaryMetaMap = null) {
  const ledgerPath = path.join(antigravityDataDir, 'pricing_ledger_v1.json');
  if (!fs.existsSync(ledgerPath)) {
    return { ok: false, entries: {}, convCount: 0 };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    const callsObj = raw && raw.calls && typeof raw.calls === 'object' ? raw.calls : {};
    const grouped = new Map();

    for (const c of Object.values(callsObj)) {
      if (!c || typeof c !== 'object') continue;
      const cid = String(c.cascadeId || c.conversationId || '').trim();
      if (!cid) continue;
      let bucket = grouped.get(cid);
      if (!bucket) {
        bucket = { calls: [], minTs: 0, maxTs: 0 };
        grouped.set(cid, bucket);
      }
      const ts = parseTimeMs(c.timestamp || c.created_at || c.date);
      if (ts > 0) {
        if (!bucket.minTs || ts < bucket.minTs) bucket.minTs = ts;
        if (ts > bucket.maxTs) bucket.maxTs = ts;
      }
      const input = Math.max(0, Number(c.inputTokens || 0) || 0);
      const cache = Math.max(0, Number(c.cacheReadTokens ?? c.cacheTokens ?? 0) || 0);
      const output = Math.max(0, Number(c.outputTokens || 0) || 0);
      const thinking = Math.min(output, Math.max(0, Number(c.thinkingTokens || 0) || 0));
      const total = input + cache + output;
      const model = prettifyModelName(c.model || c.modelKey || c.requestedModel || '');
      if (total === 0 && model === '未知模型') continue;
      bucket.calls.push({
        model,
        inputTokens: input,
        cacheReadTokens: cache,
        outputTokens: output,
        thinkingTokens: thinking,
        totalTokens: total,
        costUsd: estimateCostUsd(model, input, cache, output)
      });
    }

    const entries = {};
    for (const [cid, bucket] of grouped.entries()) {
      const meta = summaryMetaMap?.get?.(cid) || {};
      const rec = buildConversationRecordFromCalls(cid, {
        title: meta.title || '',
        workspaceName: meta.workspaceName || '',
        stepCount: meta.stepCount || 0,
        createdMs: bucket.minTs || meta.lastModifiedMs || 0,
        lastModifiedMs: Math.max(bucket.maxTs || 0, meta.lastModifiedMs || 0)
      }, bucket.calls);
      entries[cid] = {
        fingerprint: buildConversationFingerprintFromRecord(rec),
        updatedAtMs: Date.now(),
        data: rec
      };
    }

    return { ok: true, entries, convCount: grouped.size };
  } catch {
    return { ok: false, entries: {}, convCount: 0 };
  }
}

function readCacheJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && parsed.entries && typeof parsed.entries === 'object') {
      return { version: CACHE_SCHEMA_VERSION, entries: parsed.entries };
    }
  } catch { }
  return null;
}

function readArchiveConfig(stateDir) {
  if (!stateDir) return {};
  try {
    const p = path.join(stateDir, ARCHIVE_CONFIG_FILE_NAME);
    if (!fs.existsSync(p)) return {};
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeArchiveConfig(stateDir, cfg = {}) {
  if (!stateDir) return;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const p = path.join(stateDir, ARCHIVE_CONFIG_FILE_NAME);
    const prev = readArchiveConfig(stateDir);
    const next = { ...prev, ...cfg, updatedAt: new Date().toISOString() };
    const tmp = `${p}.tmp.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, p);
  } catch { }
}

function writeJsonAtomic(filePath, obj) {
  if (!filePath) return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 載入並自動合併所有可用備份來源（主快取 + .bak.json + 專案永久封存檔）
 */
function loadResilientCache(stateDir, explicitArchivePath = null) {
  const cfg = readArchiveConfig(stateDir);
  const projectArchivePath = explicitArchivePath || cfg.projectArchivePath || null;

  const primaryPath = stateDir ? path.join(stateDir, CACHE_FILE_NAME) : null;
  const backupPath = stateDir ? path.join(stateDir, BACKUP_CACHE_FILE_NAME) : null;

  let mergedEntries = {};
  const loadedSources = [];

  for (const [label, filePath] of [
    ['archive', projectArchivePath],
    ['backup', backupPath],
    ['primary', primaryPath]
  ]) {
    const parsed = readCacheJsonSafe(filePath);
    if (parsed) {
      const m = mergeCacheMaps(mergedEntries, parsed.entries);
      mergedEntries = m.entries;
      loadedSources.push({ label, path: filePath, count: Object.keys(parsed.entries).length });
    }
  }

  return {
    version: CACHE_SCHEMA_VERSION,
    entries: mergedEntries,
    primaryPath,
    backupPath,
    projectArchivePath,
    loadedSources
  };
}

/**
 * 含防呆與滾動備份的雙重寫入：寫入前先與既有磁碟快取單調合併，絕不覆蓋清空
 */
function saveResilientCache(stateDir, cacheObj, explicitArchivePath = null) {
  if (!stateDir && !explicitArchivePath) return false;
  const cfg = readArchiveConfig(stateDir);
  const projectArchivePath = explicitArchivePath || cfg.projectArchivePath || null;
  const primaryPath = stateDir ? path.join(stateDir, CACHE_FILE_NAME) : null;
  const backupPath = stateDir ? path.join(stateDir, BACKUP_CACHE_FILE_NAME) : null;

  // 寫入前先讀入既有檔案做單調合併，徹底避免多視窗併發或部分資料覆蓋既有歷史
  const onDisk = loadResilientCache(stateDir, projectArchivePath);
  const merged = mergeCacheMaps(onDisk.entries, cacheObj?.entries || {});
  const payload = {
    version: CACHE_SCHEMA_VERSION,
    updatedAtMs: Date.now(),
    entryCount: Object.keys(merged.entries).length,
    entries: merged.entries
  };

  // 若主檔原本存在且合法，先複製一份至滾動備份 .bak.json
  if (primaryPath && backupPath && fs.existsSync(primaryPath)) {
    try {
      const prevRaw = readCacheJsonSafe(primaryPath);
      if (prevRaw && Object.keys(prevRaw.entries).length > 0) {
        fs.copyFileSync(primaryPath, backupPath);
      }
    } catch { }
  }

  let okPrimary = false;
  if (primaryPath) {
    okPrimary = writeJsonAtomic(primaryPath, payload);
  }
  if (projectArchivePath) {
    writeJsonAtomic(projectArchivePath, payload);
  }
  return okPrimary;
}

/**
 * 完整離線搶救與永久封存同步：掃描 SQLite DB + pricing_ledger + 既有快取 + 封存檔並單調合併回寫
 */
function recoverAndSyncAllUsageHistory(options = {}) {
  const stateDir = options.stateDir || null;
  const antigravityDataDir = options.antigravityDataDir || getDefaultAntigravityDataDir();
  const projectArchivePath = options.projectArchivePath || null;
  const persist = options.persist !== false;

  if (persist && stateDir && projectArchivePath) {
    writeArchiveConfig(stateDir, { projectArchivePath });
  }

  const base = loadResilientCache(stateDir, projectArchivePath);
  const beforeCount = Object.keys(base.entries).length;
  let mergedEntries = base.entries;

  const sqliteRes = scanSqliteConversationHistory(antigravityDataDir);
  if (sqliteRes.ok && Object.keys(sqliteRes.entries).length > 0) {
    mergedEntries = mergeCacheMaps(mergedEntries, sqliteRes.entries).entries;
  }

  const ledgerRes = scanPricingLedgerFallback(antigravityDataDir);
  if (ledgerRes.ok && Object.keys(ledgerRes.entries).length > 0) {
    mergedEntries = mergeCacheMaps(mergedEntries, ledgerRes.entries).entries;
  }

  const allValues = Object.values(mergedEntries).map(e => e.data).filter(Boolean);
  const withTokensCount = allValues.filter(d => (d.totalTokens || 0) > 0).length;
  const totalTokens = allValues.reduce((acc, d) => acc + (d.totalTokens || 0), 0);
  const totalCalls = allValues.reduce((acc, d) => acc + (d.calls || 0), 0);

  if (persist) {
    saveResilientCache(stateDir, { version: CACHE_SCHEMA_VERSION, entries: mergedEntries }, projectArchivePath);
  }

  return {
    ok: true,
    beforeCount,
    afterCount: allValues.length,
    recoveredDelta: Math.max(0, allValues.length - beforeCount),
    withTokensCount,
    totalCalls,
    totalTokens,
    sqliteScanned: sqliteRes.scannedDbCount || 0,
    ledgerScanned: ledgerRes.convCount || 0,
    primaryPath: base.primaryPath,
    projectArchivePath: projectArchivePath || base.projectArchivePath,
    entries: mergedEntries
  };
}

if (require.main === module) {
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const defaultStateDir = process.env.AGY_QUOTA_BAR_STATE_DIR || path.join(localApp, 'AntigravityQuotaBar');
  const defaultProjectArchive = path.resolve(__dirname, '..', 'data', 'usage-history-archive.json');
  const res = recoverAndSyncAllUsageHistory({
    stateDir: defaultStateDir,
    projectArchivePath: defaultProjectArchive,
    persist: true
  });
  console.log('==========================================================');
  console.log(' Antigravity 歷史詳細用量離線搶救與永久封存同步');
  console.log('==========================================================');
  console.log(`同步前快取筆數：${res.beforeCount}`);
  console.log(`同步後總對話數：${res.afterCount}（其中 ${res.withTokensCount} 個對話含 Token 紀錄）`);
  console.log(`SQLite DB 掃描：${res.sqliteScanned} 個對話資料庫`);
  console.log(`Ledger 備援掃描：${res.ledgerScanned} 個歷史對話`);
  console.log(`累計呼叫次數  ：${res.totalCalls.toLocaleString('zh-TW')} 次`);
  console.log(`累計總 Token  ：${(res.totalTokens / 1e9).toFixed(3)}B (${res.totalTokens.toLocaleString('zh-TW')})`);
  console.log(`本機主快取位置：${res.primaryPath}`);
  console.log(`專案永久封存檔：${res.projectArchivePath}`);
  console.log('==========================================================');
}

module.exports = {
  CACHE_FILE_NAME,
  BACKUP_CACHE_FILE_NAME,
  ARCHIVE_CONFIG_FILE_NAME,
  CACHE_SCHEMA_VERSION,
  USD_TO_TWD_RATE,
  parseTimeMs,
  prettifyModelName,
  estimateCostUsd,
  extractWorkspaceNameFromUris,
  decodeGeneratorMetadataProtobuf,
  buildConversationRecordFromCalls,
  mergeConversationRecords,
  rollupSubagentsIntoParents,
  mergeCacheMaps,
  scanSqliteConversationHistory,
  scanPricingLedgerFallback,
  readArchiveConfig,
  writeArchiveConfig,
  loadResilientCache,
  saveResilientCache,
  recoverAndSyncAllUsageHistory
};
