'use strict';

/**
 * AntigravityQuotaBar — 各對話模型配額百分比變化追蹤帳本（從幾%被扣到幾%）
 * 注入於 dist/quota-monitor-ledger.js，零外部相依、零 LLM 配額消耗。
 *
 * 設計重點：
 * 1. 每次唯讀查詢取得新配額快照時，自動比對各配額池（Gemini / Claude 等）之 5h 與 7d 剩餘百分比。
 * 2. 當百分比下降（newPct < prevPct 且同重置視窗）時，記錄 { fromPct, toPct, deltaPct } 歸屬至對應對話：
 *    - 同對話連續扣減自動串接（例如 98%→95% 再 95%→91% 會合併呈現 98% → 91% (-7%)）。
 *    - 穿插其他對話或歷經配額重置（100%）時自動開新分段，累計總扣減 % 精確不誤算其他對話消耗。
 * 3. 嚴格單調雙重封存（%LOCALAPPDATA%\AntigravityQuotaBar\quota-ledger-v1.json + .bak.json + 專案 data\quota-ledger-archive.json），
 *    確保更新工具或 Antigravity 後永不遺失已記錄的配額變化。
 */

const fs = require('fs');
const path = require('path');

const LEDGER_FILE_NAME = 'quota-ledger-v1.json';
const LEDGER_BACKUP_FILE_NAME = 'quota-ledger-v1.bak.json';
const ARCHIVE_CONFIG_FILE_NAME = 'archive-config.json';
const LEDGER_SCHEMA_VERSION = 1;
const RESET_WINDOW_TOLERANCE_MS = 10 * 60 * 1000; // 10 分鐘內視為同一重置視窗

function makeShortPoolTitle(title, poolKey) {
  const s = String(title || '').trim();
  if (/gemini/i.test(s) || poolKey === 'pool_gemini_main') return 'Gemini';
  if (/claude|gpt|3p/i.test(s) || poolKey === 'pool_3p') return 'Claude/GPT';
  if (/flash/i.test(s)) return 'Flash';
  return s || poolKey || '模型';
}

/**
 * 從 buildQuotaSnapshot() 的結果提取各配額池 5h / 7d 剩餘整數百分比
 */
function extractPoolsPctFromSnapshot(snapshot) {
  if (!snapshot || !snapshot.ok || !Array.isArray(snapshot.pools)) return null;
  const pools = {};
  for (const pool of snapshot.pools) {
    if (!pool || !pool.poolKey) continue;
    const entry = {
      title: String(pool.title || pool.poolKey),
      shortTitle: makeShortPoolTitle(pool.title, pool.poolKey),
      h5: null,
      d7: null
    };
    const buckets = Array.isArray(pool.buckets) ? pool.buckets : [];
    for (const b of buckets) {
      if (typeof b.remainingFraction !== 'number' || !Number.isFinite(b.remainingFraction)) continue;
      const pct = Math.max(0, Math.min(100, Math.round(b.remainingFraction * 100)));
      const resetAtMs = Number(b.resetAtMs || 0) || 0;
      if (b.windowKey === '5h') {
        entry.h5 = { pct, resetAtMs };
      } else if (b.windowKey === 'weekly') {
        entry.d7 = { pct, resetAtMs };
      } else if (!entry.h5) {
        entry.h5 = { pct, resetAtMs };
      }
    }
    if (entry.h5 || entry.d7) {
      pools[pool.poolKey] = entry;
    }
  }
  return Object.keys(pools).length > 0 ? pools : null;
}

function isSameResetWindow(resetA, resetB) {
  const a = Number(resetA || 0);
  const b = Number(resetB || 0);
  if (!a || !b) return true;
  return Math.abs(a - b) <= RESET_WINDOW_TOLERANCE_MS;
}

function createEmptyLedger() {
  return {
    version: LEDGER_SCHEMA_VERSION,
    updatedAtMs: 0,
    lastSnapshot: null,
    conversations: {}
  };
}

function appendOrExtendSegment(winBucket, prevPct, newPct, resetAtMs, startTs, endTs) {
  if (!winBucket.segments) winBucket.segments = [];
  const delta = prevPct - newPct;
  if (delta <= 0) return false;

  const segs = winBucket.segments;
  const last = segs.length > 0 ? segs[segs.length - 1] : null;

  // 若與上一筆銜接（上次終點 == 本次起點 且同一個重置視窗），直接延伸該段
  if (last && last.toPct === prevPct && isSameResetWindow(last.resetAtMs, resetAtMs)) {
    last.toPct = newPct;
    last.deltaPct = Math.max(0, last.fromPct - last.toPct);
    last.endTs = Math.max(last.endTs || 0, endTs);
    if (resetAtMs && !last.resetAtMs) last.resetAtMs = resetAtMs;
  } else {
    segs.push({
      fromPct: prevPct,
      toPct: newPct,
      deltaPct: delta,
      resetAtMs: Number(resetAtMs || 0) || 0,
      startTs: Number(startTs || 0) || endTs,
      endTs: Number(endTs || 0) || Date.now()
    });
    // 單對話每視窗最多保留最近 40 段，避免檔案無限膨脹
    if (segs.length > 40) segs.splice(0, segs.length - 40);
  }

  winBucket.totalDeductedPct = segs.reduce((acc, s) => acc + Math.max(0, Number(s.deltaPct || 0)), 0);
  return true;
}

/**
 * 記錄新配額快照與前一次快照的百分比變化，並歸屬至指定對話 cascadeId（純邏輯）
 */
function recordSnapshotTransition(ledger, snapshot, options = {}) {
  const targetLedger = ledger && typeof ledger === 'object' ? ledger : createEmptyLedger();
  if (!targetLedger.conversations || typeof targetLedger.conversations !== 'object') {
    targetLedger.conversations = {};
  }

  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const currPools = extractPoolsPctFromSnapshot(snapshot);
  if (!currPools) {
    return { changed: false, recordedDrops: [] };
  }

  const prevSnap = targetLedger.lastSnapshot;
  const recordedDrops = [];
  const cascadeId = String(options.cascadeId || '').trim();

  if (prevSnap && prevSnap.pools && cascadeId) {
    const startTs = Number(prevSnap.ts || nowMs);

    for (const [poolKey, currPool] of Object.entries(currPools)) {
      const prevPool = prevSnap.pools[poolKey];
      if (!prevPool) continue;

      for (const winKey of ['h5', 'd7']) {
        const pWin = prevPool[winKey];
        const cWin = currPool[winKey];
        if (!pWin || !cWin) continue;
        if (typeof pWin.pct !== 'number' || typeof cWin.pct !== 'number') continue;

        // 僅在剩餘百分比「下降」且屬同一重置週期時記錄（重置回彈如 80%→100% 絕不誤計）
        if (cWin.pct < pWin.pct && isSameResetWindow(pWin.resetAtMs, cWin.resetAtMs)) {
          let convRec = targetLedger.conversations[cascadeId];
          if (!convRec) {
            convRec = { pools: {} };
            targetLedger.conversations[cascadeId] = convRec;
          }
          let poolRec = convRec.pools[poolKey];
          if (!poolRec) {
            poolRec = {
              title: currPool.title,
              shortTitle: currPool.shortTitle,
              h5: { segments: [], totalDeductedPct: 0 },
              d7: { segments: [], totalDeductedPct: 0 }
            };
            convRec.pools[poolKey] = poolRec;
          }
          if (!poolRec[winKey]) poolRec[winKey] = { segments: [], totalDeductedPct: 0 };

          const added = appendOrExtendSegment(
            poolRec[winKey],
            pWin.pct,
            cWin.pct,
            cWin.resetAtMs || pWin.resetAtMs,
            startTs,
            nowMs
          );
          if (added) {
            recordedDrops.push({
              cascadeId,
              poolKey,
              shortTitle: currPool.shortTitle,
              windowKey: winKey,
              fromPct: pWin.pct,
              toPct: cWin.pct,
              deltaPct: pWin.pct - cWin.pct
            });
          }
        }
      }
    }
  }

  // 永遠更新最新基準快照（包含剛啟動首次基準與重置回彈後的 100% 新基準）
  const prevSig = prevSnap ? JSON.stringify(prevSnap.pools) : '';
  const currSig = JSON.stringify(currPools);
  const snapChanged = prevSig !== currSig || !prevSnap;
  if (snapChanged) {
    targetLedger.lastSnapshot = { ts: nowMs, pools: currPools };
    targetLedger.updatedAtMs = nowMs;
  }

  return {
    changed: snapChanged || recordedDrops.length > 0,
    recordedDrops
  };
}

function mergeSegmentLists(segsA = [], segsB = []) {
  const byKey = new Map();
  for (const s of [...(segsA || []), ...(segsB || [])]) {
    if (!s || typeof s !== 'object') continue;
    const fromPct = Number(s.fromPct);
    const toPct = Number(s.toPct);
    if (!Number.isFinite(fromPct) || !Number.isFinite(toPct) || fromPct <= toPct) continue;
    const key = `${s.startTs || 0}|${fromPct}|${s.resetAtMs || 0}`;
    const existing = byKey.get(key);
    if (!existing || (fromPct - toPct) > (existing.fromPct - existing.toPct)) {
      byKey.set(key, {
        fromPct,
        toPct,
        deltaPct: fromPct - toPct,
        resetAtMs: Number(s.resetAtMs || 0) || 0,
        startTs: Number(s.startTs || 0) || 0,
        endTs: Math.max(Number(existing?.endTs || 0), Number(s.endTs || 0))
      });
    }
  }
  const sorted = [...byKey.values()].sort((a, b) => (a.startTs || 0) - (b.startTs || 0));
  // 合併相鄰且首尾相連的同視窗段落
  const merged = [];
  for (const seg of sorted) {
    const prev = merged.length > 0 ? merged[merged.length - 1] : null;
    if (prev && prev.toPct === seg.fromPct && isSameResetWindow(prev.resetAtMs, seg.resetAtMs)) {
      prev.toPct = seg.toPct;
      prev.deltaPct = Math.max(0, prev.fromPct - prev.toPct);
      prev.endTs = Math.max(prev.endTs || 0, seg.endTs || 0);
    } else {
      merged.push({ ...seg });
    }
  }
  return merged.slice(-40);
}

/**
 * 單調合併兩份配額帳本（絕不遺失既有歷史段落）
 */
function mergeQuotaLedgers(baseLedger, incomingLedger) {
  const a = baseLedger && typeof baseLedger === 'object' ? baseLedger : createEmptyLedger();
  const b = incomingLedger && typeof incomingLedger === 'object' ? incomingLedger : createEmptyLedger();

  const out = createEmptyLedger();
  const aTs = Number(a.lastSnapshot?.ts || 0);
  const bTs = Number(b.lastSnapshot?.ts || 0);
  out.lastSnapshot = bTs >= aTs ? (b.lastSnapshot || a.lastSnapshot || null) : (a.lastSnapshot || b.lastSnapshot || null);
  out.updatedAtMs = Math.max(Number(a.updatedAtMs || 0), Number(b.updatedAtMs || 0));

  const allCids = new Set([
    ...Object.keys(a.conversations || {}),
    ...Object.keys(b.conversations || {})
  ]);

  for (const cid of allCids) {
    const ca = a.conversations?.[cid]?.pools || {};
    const cb = b.conversations?.[cid]?.pools || {};
    const mergedPools = {};
    const allPools = new Set([...Object.keys(ca), ...Object.keys(cb)]);
    for (const pk of allPools) {
      const pa = ca[pk] || {};
      const pb = cb[pk] || {};
      const h5Segs = mergeSegmentLists(pa.h5?.segments, pb.h5?.segments);
      const d7Segs = mergeSegmentLists(pa.d7?.segments, pb.d7?.segments);
      if (h5Segs.length === 0 && d7Segs.length === 0) continue;
      mergedPools[pk] = {
        title: pb.title || pa.title || pk,
        shortTitle: pb.shortTitle || pa.shortTitle || makeShortPoolTitle(pb.title || pa.title, pk),
        h5: {
          segments: h5Segs,
          totalDeductedPct: h5Segs.reduce((acc, s) => acc + s.deltaPct, 0)
        },
        d7: {
          segments: d7Segs,
          totalDeductedPct: d7Segs.reduce((acc, s) => acc + s.deltaPct, 0)
        }
      };
    }
    if (Object.keys(mergedPools).length > 0) {
      out.conversations[cid] = { pools: mergedPools };
    }
  }

  return out;
}

function summarizeWindowStats(winObj) {
  const segs = Array.isArray(winObj?.segments) ? winObj.segments.filter(s => s && s.deltaPct > 0) : [];
  if (segs.length === 0) return null;
  const first = segs[0];
  const last = segs[segs.length - 1];
  const totalDeductedPct = segs.reduce((acc, s) => acc + Math.max(0, Number(s.deltaPct || 0)), 0);
  return {
    fromPct: first.fromPct,
    toPct: last.toPct,
    latestFromPct: last.fromPct,
    latestToPct: last.toPct,
    latestDeltaPct: last.deltaPct,
    totalDeductedPct,
    segmentCount: segs.length,
    segments: segs
  };
}

/**
 * 產生供詳細資料 UI 直接渲染的「從幾%被扣到幾%」摘要物件
 */
function summarizeConversationQuota(convLedgerEntry) {
  const poolsObj = convLedgerEntry?.pools;
  if (!poolsObj || typeof poolsObj !== 'object') return null;

  const pools = [];
  for (const [poolKey, p] of Object.entries(poolsObj)) {
    const h5 = summarizeWindowStats(p?.h5);
    const d7 = summarizeWindowStats(p?.d7);
    if (!h5 && !d7) continue;
    const shortTitle = p.shortTitle || makeShortPoolTitle(p.title, poolKey);
    const parts = [];
    if (h5) {
      parts.push(
        h5.segmentCount === 1
          ? `5h ${h5.fromPct}% → ${h5.toPct}% (-${h5.totalDeductedPct}%)`
          : `5h ${h5.latestFromPct}% → ${h5.latestToPct}%（累計扣 ${h5.totalDeductedPct}%）`
      );
    }
    if (d7) {
      parts.push(
        d7.segmentCount === 1
          ? `7d ${d7.fromPct}% → ${d7.toPct}% (-${d7.totalDeductedPct}%)`
          : `7d ${d7.latestFromPct}% → ${d7.latestToPct}%（累計扣 ${d7.totalDeductedPct}%）`
      );
    }
    pools.push({
      poolKey,
      title: p.title || poolKey,
      shortTitle,
      h5,
      d7,
      summaryText: `${shortTitle} ${parts.join(' · ')}`
    });
  }

  if (pools.length === 0) return null;
  // 以累計扣減百分比（優先 5h + 7d）高者排前
  pools.sort((a, b) => {
    const scoreA = (a.h5?.totalDeductedPct || 0) + (a.d7?.totalDeductedPct || 0);
    const scoreB = (b.h5?.totalDeductedPct || 0) + (b.d7?.totalDeductedPct || 0);
    return scoreB - scoreA;
  });

  return {
    hasData: true,
    pools,
    compactSummary: pools.map(p => p.summaryText).join(' ｜ ')
  };
}

/**
 * 將帳本資料附加至已歸併後的對話列表（若有子代理紀錄亦一併併入父對話）
 */
function attachQuotaUsageToConversations(conversations, ledger) {
  const list = Array.isArray(conversations) ? conversations : [];
  const convMap = ledger?.conversations || {};
  return list.map(conv => {
    const ids = [conv.cascadeId, ...(Array.isArray(conv.subagents) ? conv.subagents.map(s => s.cascadeId) : [])].filter(Boolean);
    let combined = null;
    for (const id of ids) {
      const entry = convMap[id];
      if (!entry || !entry.pools) continue;
      if (!combined) {
        combined = { conversations: { [conv.cascadeId]: entry } };
      } else {
        combined = mergeQuotaLedgers(combined, { conversations: { [conv.cascadeId]: entry } });
      }
    }
    const quotaUsage = combined ? summarizeConversationQuota(combined.conversations[conv.cascadeId]) : null;
    return quotaUsage ? { ...conv, quotaUsage } : conv;
  });
}

// ============================================================================
// 磁碟容錯讀寫與雙重永久封存
// ============================================================================
function readLedgerJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.conversations && typeof parsed.conversations === 'object') {
      return parsed;
    }
  } catch { }
  return null;
}

function resolveProjectLedgerArchivePath(stateDir, explicitArchivePath = null) {
  if (explicitArchivePath) return explicitArchivePath;
  if (!stateDir) return null;
  try {
    const cfgPath = path.join(stateDir, ARCHIVE_CONFIG_FILE_NAME);
    if (!fs.existsSync(cfgPath)) return null;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (cfg && typeof cfg.projectLedgerArchivePath === 'string' && cfg.projectLedgerArchivePath.trim()) {
      return cfg.projectLedgerArchivePath.trim();
    }
    if (cfg && typeof cfg.projectArchivePath === 'string' && cfg.projectArchivePath.trim()) {
      return path.join(path.dirname(cfg.projectArchivePath.trim()), 'quota-ledger-archive.json');
    }
  } catch { }
  return null;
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

function loadResilientLedger(stateDir, explicitArchivePath = null) {
  const projectArchivePath = resolveProjectLedgerArchivePath(stateDir, explicitArchivePath);
  const primaryPath = stateDir ? path.join(stateDir, LEDGER_FILE_NAME) : null;
  const backupPath = stateDir ? path.join(stateDir, LEDGER_BACKUP_FILE_NAME) : null;

  let merged = createEmptyLedger();
  for (const fp of [projectArchivePath, backupPath, primaryPath]) {
    const parsed = readLedgerJsonSafe(fp);
    if (parsed) merged = mergeQuotaLedgers(merged, parsed);
  }
  return merged;
}

function saveResilientLedger(stateDir, ledgerObj, explicitArchivePath = null) {
  const projectArchivePath = resolveProjectLedgerArchivePath(stateDir, explicitArchivePath);
  const primaryPath = stateDir ? path.join(stateDir, LEDGER_FILE_NAME) : null;
  const backupPath = stateDir ? path.join(stateDir, LEDGER_BACKUP_FILE_NAME) : null;

  const onDisk = loadResilientLedger(stateDir, projectArchivePath);
  const merged = mergeQuotaLedgers(onDisk, ledgerObj);

  if (primaryPath && backupPath && fs.existsSync(primaryPath)) {
    try {
      const prevRaw = readLedgerJsonSafe(primaryPath);
      if (prevRaw) fs.copyFileSync(primaryPath, backupPath);
    } catch { }
  }

  let okPrimary = false;
  if (primaryPath) okPrimary = writeJsonAtomic(primaryPath, merged);
  if (projectArchivePath) writeJsonAtomic(projectArchivePath, merged);
  return okPrimary;
}

module.exports = {
  LEDGER_FILE_NAME,
  LEDGER_BACKUP_FILE_NAME,
  LEDGER_SCHEMA_VERSION,
  extractPoolsPctFromSnapshot,
  createEmptyLedger,
  recordSnapshotTransition,
  mergeQuotaLedgers,
  summarizeConversationQuota,
  attachQuotaUsageToConversations,
  loadResilientLedger,
  saveResilientLedger
};
