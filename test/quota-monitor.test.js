'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const parser = require('../src/quota-parser');
const advisor = require('../src/model-advisor');
const usageRecovery = require('../src/usage-recovery');
const quotaLedger = require('../src/quota-ledger');
const usage = require('../src/conversation-usage');
const monitorMain = require('../src/quota-monitor-main');
const installer = require('../src/installer');
const { validateRuntimeRulesObject } = require('../l10n/src/rules_schema');

const FIXED_NOW = Date.parse('2026-12-07T03:00:00+08:00');

function createSampleResponses() {
  return {
    userStatusRes: {
      userStatus: {
        email: 'ben@example.com',
        userTier: { id: 'pro', name: 'Google AI Pro' },
        planStatus: { availablePromptCredits: 120 },
        cascadeModelConfigData: {
          defaultOverrideModelConfig: { label: 'Gemini 4 Neon (XHigh)' },
          clientModelConfigs: [
            {
              label: 'Gemini 4 Neon (Low)',
              modelOrAlias: { model: 'gemini-4-neon-low' },
              quotaInfo: { remainingFraction: 0.82, resetTime: '2026-12-07T06:30:00+08:00' }
            },
            {
              label: 'Gemini 4 Neon (XHigh)',
              modelOrAlias: { model: 'gemini-4-neon-xhigh' },
              quotaInfo: { remainingFraction: 0.82, resetTime: '2026-12-07T06:30:00+08:00' }
            },
            {
              label: 'Claude Sonnet 5.5',
              modelOrAlias: { model: 'claude-sonnet-5-5' },
              // Protobuf 省略 remainingFraction=0 且存在未來 resetTime -> 應正確判為已耗盡 (0%)
              quotaInfo: { resetTime: '2026-12-07T08:00:00+08:00' }
            },
            {
              label: 'Gemini 4 Carbon',
              modelOrAlias: { model: 'gemini-4-carbon' },
              disabled: true,
              // 無權限模型不應被判為 0% 已耗盡
              quotaInfo: {}
            }
          ]
        }
      }
    },
    quotaSummaryRes: {
      groups: [
        {
          groupId: 'gemini_main',
          displayName: 'Gemini 主力配額池',
          modelIds: ['gemini-4-neon-low', 'gemini-4-neon-xhigh'],
          buckets: [
            { bucketId: 'b5h', window: '5h', remainingFraction: 0.82, resetTime: '2026-12-07T06:30:00+08:00' },
            { bucketId: 'b7d', window: 'weekly', remainingFraction: 0.45, resetTime: '2026-12-12T00:00:00+08:00' }
          ]
        },
        {
          groupId: '3p_pool',
          displayName: 'Claude / 第三方共享池',
          modelIds: ['claude-sonnet-5-5'],
          buckets: [
            { bucketId: 'c5h', window: '5h', resetTime: '2026-12-07T08:00:00+08:00' }
          ]
        }
      ]
    }
  };
}

test('quota-parser 正確解析多視窗、摺疊檔位、區分已耗盡與無權限', () => {
  const { userStatusRes, quotaSummaryRes } = createSampleResponses();
  const snap = parser.buildQuotaSnapshot({ userStatusRes, quotaSummaryRes, nowMs: FIXED_NOW });

  assert.equal(snap.ok, true);
  assert.equal(snap.plan.planName, 'Google AI Pro');
  assert.equal(snap.plan.availableCredits, 120);

  // Gemini 4 Neon Low + XHigh 應摺疊為單一產品並保留兩個檔位
  const neon = snap.models.find(m => m.productLabel === 'Gemini 4 Neon');
  assert.ok(neon);
  assert.deepEqual(neon.efforts, ['Low', 'XHigh']);
  assert.equal(neon.percentText, '82%');

  // Claude Sonnet 省略 fraction 且有未來 resetTime -> 0% 已耗盡
  const claude = snap.models.find(m => m.productLabel === 'Claude Sonnet 5.5');
  assert.ok(claude);
  assert.equal(claude.remainingFraction, 0);
  assert.equal(claude.isExhausted, true);
  assert.equal(claude.percentText, '0%');
  assert.equal(claude.level, 'exhausted');

  // Carbon disabled -> 無權限，而非 0%
  const carbon = snap.models.find(m => m.productLabel === 'Gemini 4 Carbon');
  assert.ok(carbon);
  assert.equal(carbon.noPermission, true);
  assert.equal(carbon.remainingFraction, null);
  assert.equal(carbon.percentText, '無權限');

  // 主力池有 5h (82%) 和 7d (45%)，自動模式應挑最緊縮的 7d (45%)
  const mainPool = snap.pools.find(p => p.poolKey === 'pool_gemini_main');
  assert.ok(mainPool);
  assert.equal(mainPool.buckets.length, 2);
  assert.equal(mainPool.primaryBucket.windowKey, 'weekly');
  assert.equal(mainPool.percentText, '45%');
});

test('selectToolbarBadge 優先匹配目前對話模型並支援視窗切換與釘選', () => {
  const { userStatusRes, quotaSummaryRes } = createSampleResponses();
  const snap = parser.buildQuotaSnapshot({ userStatusRes, quotaSummaryRes, nowMs: FIXED_NOW });

  const badgeAuto = parser.selectToolbarBadge(snap, {
    activeModelHint: 'Gemini 4 Neon (XHigh)',
    pinnedPoolKey: 'auto',
    windowMode: 'auto'
  });
  assert.equal(badgeAuto.displayName, 'Neon');
  assert.equal(badgeAuto.matchReason, 'active_model');
  assert.equal(badgeAuto.percentText, '45%');
  assert.equal(badgeAuto.dualSummary, '5h 82% · 7d 45%');

  const badge5h = parser.selectToolbarBadge(snap, {
    activeModelHint: 'Gemini 4 Neon (XHigh)',
    pinnedPoolKey: 'auto',
    windowMode: '5h'
  });
  assert.equal(badge5h.percentText, '82%');
  assert.equal(badge5h.windowShort, '5h');

  const badgePinned = parser.selectToolbarBadge(snap, {
    activeModelHint: 'Gemini 4 Neon (XHigh)',
    pinnedPoolKey: 'pool_3p',
    windowMode: 'auto'
  });
  assert.equal(badgePinned.poolKey, 'pool_3p');
  assert.equal(badgePinned.matchReason, 'pinned');
  assert.equal(badgePinned.percentText, '0%');
});

test('quota-monitor-main 嚴格零配額消耗：僅呼叫唯讀 RPC 且 15 秒快取與 3 秒手動冷卻生效', async () => {
  monitorMain.resetCacheForTest();
  const { userStatusRes, quotaSummaryRes } = createSampleResponses();
  const calledMethods = [];
  let fetchRounds = 0;

  const mockRpc = async (method) => {
    calledMethods.push(method);
    if (method === 'GetUserStatus') {
      fetchRounds += 1;
      return userStatusRes;
    }
    if (method === 'RetrieveUserQuotaSummary') {
      return quotaSummaryRes;
    }
    throw new Error(`不允許呼叫非唯讀方法：${method}`);
  };

  // 第 1 次查詢
  const r1 = await monitorMain.fetchQuotaSnapshot({ rpcCaller: mockRpc, nowMs: FIXED_NOW });
  assert.equal(r1.ok, true);
  assert.equal(r1.fromCache, false);
  assert.equal(fetchRounds, 1);
  assert.deepEqual(calledMethods.sort(), ['GetUserStatus', 'RetrieveUserQuotaSummary']);

  // 5 秒後再次一般查詢 -> 應直接命中快取，不重發 RPC
  const r2 = await monitorMain.fetchQuotaSnapshot({ rpcCaller: mockRpc, nowMs: FIXED_NOW + 5000 });
  assert.equal(r2.fromCache, true);
  assert.equal(fetchRounds, 1);

  // 1 秒後強制手動刷新 -> 應被 3 秒冷卻節流保護
  const r3 = await monitorMain.fetchQuotaSnapshot({ rpcCaller: mockRpc, nowMs: FIXED_NOW + 1000, force: true });
  assert.equal(r3.fromCache, true);
  assert.equal(r3.throttled, true);
  assert.equal(fetchRounds, 1);

  // 4 秒後強制手動刷新 -> 超過 3 秒冷卻，允許更新一次
  const r4 = await monitorMain.fetchQuotaSnapshot({ rpcCaller: mockRpc, nowMs: FIXED_NOW + 4000, force: true });
  assert.equal(r4.fromCache, false);
  assert.equal(fetchRounds, 2);
});

test('prefs 讀寫與防呆過濾在隔離目錄正常運作', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qb-prefs-'));
  const prevEnv = process.env.AGY_QUOTA_BAR_STATE_DIR;
  process.env.AGY_QUOTA_BAR_STATE_DIR = tmpDir;
  try {
    const def = monitorMain.loadPrefs();
    assert.equal(def.autoRefreshMinutes, 5);
    assert.equal(def.displayMode, 'compact');

    const saved = monitorMain.savePrefs({
      autoRefreshMinutes: 1,
      displayMode: 'detailed',
      windowMode: '5h',
      pinnedPoolKey: 'pool_gemini_main',
      detailRange: '30d'
    });
    assert.equal(saved.autoRefreshMinutes, 1);
    assert.equal(saved.displayMode, 'detailed');
    assert.equal(saved.windowMode, '5h');
    assert.equal(saved.pinnedPoolKey, 'pool_gemini_main');
    assert.equal(saved.detailRange, '30d');

    const saved10 = monitorMain.savePrefs({ autoRefreshMinutes: 10 });
    assert.equal(saved10.autoRefreshMinutes, 10);

    // 舊版同步頻率應平順遷移：3 分 -> 1 分、15 分 -> 10 分
    assert.equal(monitorMain.sanitizePrefs({ autoRefreshMinutes: 3 }).autoRefreshMinutes, 1);
    assert.equal(monitorMain.sanitizePrefs({ autoRefreshMinutes: 15 }).autoRefreshMinutes, 10);

    // 非法值應自動回落
    const sanitized = monitorMain.savePrefs({ autoRefreshMinutes: 999, displayMode: 'bad', detailRange: 'bad' });
    assert.equal(sanitized.autoRefreshMinutes, 5);
    assert.equal(sanitized.displayMode, 'compact');
    assert.equal(sanitized.detailRange, 'all');
  } finally {
    if (prevEnv === undefined) delete process.env.AGY_QUOTA_BAR_STATE_DIR;
    else process.env.AGY_QUOTA_BAR_STATE_DIR = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('installer preload/utils 注入具冪等性且通過 vm.Script 語法檢查', () => {
  const samplePreload = '"use strict";\nconst electron_1 = require("electron");\n';
  const onceP = installer.injectQuotaIntoPreload(samplePreload);
  const twiceP = installer.injectQuotaIntoPreload(onceP);
  assert.equal(onceP, twiceP);
  new vm.Script(onceP, { filename: 'preload.js' });

  const sampleUtils = [
    '"use strict";',
    'function createWindow(url) {',
    '    const win = {};',
    '    const hubContents = {};',
    '    (0, previewViewers_1.registerPreviewViewer)(hubContents);',
    '    return win;',
    '}'
  ].join('\n');
  const onceU = installer.injectQuotaIntoUtils(sampleUtils);
  const twiceU = installer.injectQuotaIntoUtils(onceU);
  assert.equal(onceU, twiceU);
  new vm.Script(onceU, { filename: 'utils.js' });
});

test('conversation-usage 正確統計每個對話花費並啟用增量磁碟快取（零重複請求、零 LLM 消耗）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qb-usage-'));
  try {
    let gmFetchLog = [];
    let conv1Steps = 10;

    const mockCallRpc = async (method, body) => {
      if (method === 'GetAllCascadeTrajectories') {
        return {
          trajectorySummaries: {
            'conv-aaa': {
              summary: '開發 Antigravity 用量監控',
              stepCount: conv1Steps,
              lastModifiedTime: '2026-12-07T03:10:00+08:00',
              workspaces: [{ workspaceFolderAbsoluteUri: 'file:///E:/Google/AI' }]
            },
            'conv-bbb': {
              summary: '睡覺模式喚醒日誌分析',
              stepCount: 6,
              lastModifiedTime: '2026-12-06T22:00:00+08:00'
            }
          }
        };
      }
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
        assert.equal(body.includeMessages, false);
        gmFetchLog.push(body.cascadeId);
        if (body.cascadeId === 'conv-aaa') {
          return {
            generatorMetadata: [
              {
                chatModel: {
                  modelDisplayName: 'Gemini 4 Neon (XHigh)',
                  usage: { inputTokens: 100000, cacheReadTokens: 400000, outputTokens: 20000, thinkingOutputTokens: 5000 }
                }
              },
              {
                chatModel: {
                  modelDisplayName: 'Claude Sonnet 5.5',
                  usage: { inputTokens: 50000, cacheReadTokens: 100000, outputTokens: 10000 }
                }
              }
            ]
          };
        }
        return {
          generatorMetadata: [
            {
              chatModel: {
                modelDisplayName: 'Gemini 3.8 Flash',
                usage: { inputTokens: 20000, cacheReadTokens: 80000, outputTokens: 5000 }
              }
            }
          ]
        };
      }
      throw new Error(`禁止呼叫非唯讀端點：${method}`);
    };

    // 第 1 次：兩個對話皆需讀取
    const r1 = await usage.collectConversationUsageReport({
      callRpc: mockCallRpc,
      stateDir: tmpDir,
      nowMs: FIXED_NOW
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.summary.conversationCount, 2);
    assert.equal(r1.summary.totalCalls, 3);
    assert.equal(r1.summary.totalInputTokens, 170000);
    assert.equal(r1.summary.totalCacheReadTokens, 580000);
    assert.equal(r1.summary.totalOutputTokens, 35000);
    assert.equal(r1.summary.totalThinkingTokens, 5000);
    assert.equal(r1.cacheStats.cacheHits, 0);
    assert.equal(r1.cacheStats.fetchedCount, 2);
    assert.equal(r1.conversations[0].workspaceName, 'AI');
    assert.equal(r1.conversations[0].byModel.length, 2);
    assert.ok(r1.summary.totalCostUsd > 0);
    assert.ok(r1.summary.totalCostTwd > 0);

    // 第 2 次（未變動）：2 個皆應命中磁碟快取，0 次 GeneratorMetadata RPC
    gmFetchLog = [];
    const r2 = await usage.collectConversationUsageReport({
      callRpc: mockCallRpc,
      stateDir: tmpDir,
      nowMs: FIXED_NOW + 5000
    });
    assert.equal(r2.cacheStats.cacheHits, 2);
    assert.equal(r2.cacheStats.fetchedCount, 0);
    assert.equal(gmFetchLog.length, 0);

    // 第 3 次（僅 conv-aaa 新增步數）：應只增量更新 conv-aaa，conv-bbb 續用快取
    conv1Steps = 12;
    gmFetchLog = [];
    const r3 = await usage.collectConversationUsageReport({
      callRpc: mockCallRpc,
      stateDir: tmpDir,
      nowMs: FIXED_NOW + 10000
    });
    assert.equal(r3.cacheStats.cacheHits, 1);
    assert.equal(r3.cacheStats.fetchedCount, 1);
    assert.deepEqual(gmFetchLog, ['conv-aaa']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.38.0 繁中補全字庫與 runtime_rules 皆合法且完整覆蓋環境設定截圖詞條', () => {
  const additionsPath = path.join(__dirname, '..', 'l10n', 'dicts_tw', 'page_v238_additions.json');
  const additions = JSON.parse(fs.readFileSync(additionsPath, 'utf8'));
  const requiredScreenshotKeys = [
    'Configure global network secrets and environment variables for your remote environments.',
    'Network secrets',
    '+ Add secret',
    'Never exposed inside your environment. Injected by the proxy only on requests to allowed hosts.',
    'No global network secrets saved yet.',
    'Environment variables',
    '+ Add variable',
    'Available directly inside your environment. Code running in the environment can read these values.',
    'No global environment variables saved yet.'
  ];
  for (const k of requiredScreenshotKeys) {
    assert.ok(typeof additions[k] === 'string' && additions[k].trim().length > 0, `缺少翻譯詞條：${k}`);
  }

  const rulesPath = path.join(__dirname, '..', 'l10n', 'rules', 'runtime_rules.json');
  const rules = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
  assert.doesNotThrow(() => validateRuntimeRulesObject(rules));
});

test('model-advisor 嚴格依 Antigravity 現行版本可用模型與支援強度產出建議，絕不推薦已下架模型', () => {
  // 模擬 Antigravity v2.40.0 現行實際清單（無 Gemini 3.8 Flash，Carbon 僅支援 Low/Medium/High）
  const liveV240Models = [
    { productLabel: 'Gemini 4 Neon', efforts: ['High', 'XHigh', 'Medium', 'Low'], noPermission: false },
    { productLabel: 'Gemini 4 Carbon', efforts: ['Medium', 'High', 'Low'], noPermission: false },
    { productLabel: 'Gemini 4 Hydrogen', efforts: ['High', 'XHigh', 'Medium', 'Low'], noPermission: false },
    { productLabel: 'Orchestrator', efforts: [], noPermission: false },
    { productLabel: 'Claude Opus 5.5', efforts: ['Low', 'Medium', 'High'], noPermission: false },
    { productLabel: 'Claude Sonnet 5.5', efforts: ['Low', 'Medium', 'High'], noPermission: false }
  ];
  const liveAllowedBaseNames = new Set(liveV240Models.map(m => m.productLabel));

  const convHighIter = {
    cascadeId: 'c1',
    title: '問題一大堆',
    calls: 400,
    inputTokens: 6000000,
    cacheReadTokens: 80000000,
    outputTokens: 480000,
    thinkingTokens: 240000,
    totalTokens: 86480000,
    costUsd: 24.0,
    byModel: [
      { model: 'Gemini 4 Hydrogen (XHigh)', calls: 380, outputTokens: 460000, thinkingTokens: 230000, totalTokens: 82000000, costUsd: 23.5 },
      { model: 'Gemini 3.8 Flash (High)', calls: 20, outputTokens: 20000, thinkingTokens: 10000, totalTokens: 4480000, costUsd: 0.5 }
    ]
  };
  const convHeavyArch = {
    cascadeId: 'c2',
    title: '核心系統架構重構與安全診斷',
    calls: 18,
    inputTokens: 400000,
    cacheReadTokens: 1200000,
    outputTokens: 65000,
    thinkingTokens: 48000,
    totalTokens: 1665000,
    costUsd: 2.2,
    byModel: [
      { model: 'Gemini 4 Neon (XHigh)', calls: 18, outputTokens: 65000, thinkingTokens: 48000, totalTokens: 1665000, costUsd: 2.2 }
    ]
  };
  const convRetiredFlash = {
    cascadeId: 'c3',
    title: '各種改',
    calls: 200,
    inputTokens: 800000,
    cacheReadTokens: 20000000,
    outputTokens: 80000,
    thinkingTokens: 40000,
    totalTokens: 20880000,
    costUsd: 1.2,
    byModel: [
      { model: 'Gemini 3.8 Flash (High)', calls: 200, outputTokens: 80000, thinkingTokens: 40000, totalTokens: 20880000, costUsd: 1.2 }
    ]
  };
  const convClaudeOpusLight = {
    cascadeId: 'c4',
    title: '寫個簡單通知文案',
    calls: 6,
    inputTokens: 40000,
    cacheReadTokens: 80000,
    outputTokens: 3600,
    thinkingTokens: 1200,
    totalTokens: 123600,
    costUsd: 0.9,
    byModel: [
      { model: 'Claude Opus 5.5 (High)', calls: 6, outputTokens: 3600, thinkingTokens: 1200, totalTokens: 123600, costUsd: 0.9 }
    ]
  };

  const r1 = advisor.analyzeConversationRecommendation(convHighIter, 32, liveV240Models);
  assert.equal(r1.status, 'high_saving');
  assert.equal(r1.recommendedBaseModel, 'Gemini 4 Carbon');
  assert.ok(['Low', 'Medium', 'High'].includes(r1.recommendedEffort));
  assert.ok(liveAllowedBaseNames.has(r1.recommendedBaseModel));
  assert.ok(!r1.recommendedLabel.includes('Flash'), '不應推薦現行版本已下架的 Flash');
  assert.ok(r1.contextTip && r1.contextTip.includes('/compact'));

  const r2 = advisor.analyzeConversationRecommendation(convHeavyArch, 32, liveV240Models);
  assert.equal(r2.status, 'optimal');
  assert.equal(r2.savingPct, 0);

  const r3 = advisor.analyzeConversationRecommendation(convRetiredFlash, 32, liveV240Models);
  assert.equal(r3.status, 'optimal');
  assert.equal(r3.isRetiredModel, true);
  assert.ok(r3.reasons.some(t => t.includes('Gemini 4 Carbon')));

  const r4 = advisor.analyzeConversationRecommendation(convClaudeOpusLight, 32, liveV240Models);
  assert.notEqual(r4.status, 'optimal');
  assert.equal(r4.recommendedBaseModel, 'Claude Sonnet 5.5');
  assert.ok(liveAllowedBaseNames.has(r4.recommendedBaseModel));

  const globalRep = advisor.buildGlobalAdviceReport(
    [convHighIter, convHeavyArch, convRetiredFlash, convClaudeOpusLight],
    32,
    liveV240Models
  );
  assert.equal(globalRep.analyzedCount, 4);
  assert.equal(globalRep.actionableCount, 2);
  assert.equal(globalRep.optimalCount, 2);
  assert.ok(globalRep.strategies.every(s => !s.includes('Gemini 3.8 Flash')));
  assert.ok(globalRep.actionable.every(a => liveAllowedBaseNames.has(a.recommendedBaseModel)));
});

test('quota-parser 精簡 Gemini Models 名稱並避免雙視窗重複顯示同一百分比', () => {
  assert.equal(parser.makeShortModelLabel('Gemini Models'), 'Gemini');
  const { userStatusRes, quotaSummaryRes } = createSampleResponses();
  const snap = parser.buildQuotaSnapshot({ userStatusRes, quotaSummaryRes, nowMs: FIXED_NOW });
  const badge5h = parser.selectToolbarBadge(snap, { activeModelHint: 'Gemini 4 Neon', windowMode: '5h' });
  assert.equal(badge5h.percentText, '82%');
  assert.equal(badge5h.windowShort, '5h');
  assert.equal(badge5h.otherWindowSummary, '7d 45%');
});

test('usage-recovery 單調合併防歸零、突破 50 筆截斷、離線退回快取與雙重封存還原', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qb-rec-state-'));
  const tmpArchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qb-rec-arch-'));
  const projectArchivePath = path.join(tmpArchDir, 'usage-history-archive.json');
  try {
    // 1. 先寫入一筆歷史對話到主快取與專案永久封存檔
    const rInit = await usage.collectConversationUsageReport({
      stateDir: tmpState,
      projectArchivePath,
      nowMs: FIXED_NOW,
      callRpc: async (method, body) => {
        if (method === 'GetAllCascadeTrajectories') {
          return {
            trajectorySummaries: {
              'conv-old': { summary: '舊對話歷史', stepCount: 40, lastModifiedTime: '2026-11-10T10:00:00+08:00' },
              'conv-new': { summary: '新對話', stepCount: 10, lastModifiedTime: '2026-12-07T02:00:00+08:00' }
            }
          };
        }
        if (body.cascadeId === 'conv-old') {
          return {
            generatorMetadata: [
              { chatModel: { modelDisplayName: 'Gemini 4 Hydrogen (XHigh)', usage: { inputTokens: 500000, cacheReadTokens: 2000000, outputTokens: 50000, thinkingOutputTokens: 20000 } } }
            ]
          };
        }
        return {
          generatorMetadata: [
            { chatModel: { modelDisplayName: 'Gemini 4 Neon (High)', usage: { inputTokens: 100000, cacheReadTokens: 300000, outputTokens: 10000, thinkingOutputTokens: 3000 } } }
          ]
        };
      }
    });
    assert.equal(rInit.summary.conversationCount, 2);
    assert.ok(fs.existsSync(projectArchivePath), '應同步寫入專案永久封存檔');

    // 2. 模擬更新後 GetAllCascadeTrajectories 僅回傳 conv-new，且 force=true 時 RPC 回傳空陣列 []
    //    驗證：conv-old 不可消失，且 conv-new 不可被歸零覆蓋！
    const rAfterUpdate = await usage.collectConversationUsageReport({
      stateDir: tmpState,
      projectArchivePath,
      force: true,
      nowMs: FIXED_NOW + 60000,
      callRpc: async (method) => {
        if (method === 'GetAllCascadeTrajectories') {
          return {
            trajectorySummaries: {
              'conv-new': { summary: '新對話', stepCount: 10, lastModifiedTime: '2026-12-07T02:00:00+08:00' }
            }
          };
        }
        return { generatorMetadata: [] };
      }
    });
    assert.equal(rAfterUpdate.summary.conversationCount, 2, '舊對話不在 50 筆視窗內仍必須完整保留');
    assert.equal(rAfterUpdate.cacheStats.archivedOnlyCount, 1);
    const oldRec = rAfterUpdate.conversations.find(c => c.cascadeId === 'conv-old');
    const newRec = rAfterUpdate.conversations.find(c => c.cascadeId === 'conv-new');
    assert.equal(oldRec.totalTokens, 2550000);
    assert.equal(newRec.totalTokens, 410000, '即使 force=true 遇到空回傳也絕不可將既有非零 Token 歸零');

    // 3. 模擬本機主快取被誤刪 + 本機 RPC 尚未就緒（callRpc=null），應自動從專案永久封存檔完整還原
    fs.rmSync(path.join(tmpState, usageRecovery.CACHE_FILE_NAME), { force: true });
    fs.rmSync(path.join(tmpState, usageRecovery.BACKUP_CACHE_FILE_NAME), { force: true });
    const rFallback = await usage.collectConversationUsageReport({
      stateDir: tmpState,
      projectArchivePath,
      callRpc: null,
      nowMs: FIXED_NOW + 120000
    });
    assert.equal(rFallback.ok, true);
    assert.equal(rFallback.fromCacheFallback, true);
    assert.equal(rFallback.summary.conversationCount, 2);
    assert.equal(rFallback.summary.totalTokens, 2960000);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpArchDir, { recursive: true, force: true });
  }
});

test('usage-recovery Protobuf 解碼器正確解析 gen_metadata 二進位欄位', () => {
  function encodeVarint(n) {
    const out = [];
    let v = BigInt(n);
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    out.push(Number(v));
    return Buffer.from(out);
  }
  function encodeFieldVarint(field, val) {
    return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(val)]);
  }
  function encodeFieldBytes(field, buf) {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
    return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(b.length), b]);
  }

  const usageBuf = Buffer.concat([
    encodeFieldVarint(2, 12345),  // inputTokens
    encodeFieldVarint(3, 678),    // outputTokens
    encodeFieldVarint(5, 90000),  // cacheReadTokens
    encodeFieldVarint(9, 250)     // thinkingOutputTokens
  ]);
  const chatModelBuf = Buffer.concat([
    encodeFieldBytes(4, usageBuf),
    encodeFieldBytes(21, 'Gemini 4 Neon (XHigh)')
  ]);
  const topBuf = encodeFieldBytes(1, chatModelBuf);

  const decoded = usageRecovery.decodeGeneratorMetadataProtobuf(topBuf);
  assert.ok(decoded);
  assert.equal(decoded.model, 'Gemini 4 Neon (XHigh)');
  assert.equal(decoded.inputTokens, 12345);
  assert.equal(decoded.cacheReadTokens, 90000);
  assert.equal(decoded.outputTokens, 678);
  assert.equal(decoded.thinkingTokens, 250);
  assert.equal(decoded.totalTokens, 12345 + 90000 + 678);
  assert.ok(decoded.costUsd > 0);
});

test('rollupSubagentsIntoParents 將背景子代理精準併回原對話名稱且零 Token 漏算', () => {
  const parent = {
    cascadeId: '445c63d5-parent',
    title: '英文德文影片分析與中文字幕',
    workspaceName: 'Camtek',
    lastModifiedMs: 1000,
    calls: 20,
    inputTokens: 100000,
    cacheReadTokens: 1000000,
    outputTokens: 10000,
    thinkingTokens: 4000,
    totalTokens: 1110000,
    costUsd: 0.35,
    costTwd: 11.2,
    primaryModel: 'Gemini 4 Neon (XHigh)',
    byModel: [
      { model: 'Gemini 4 Neon (XHigh)', calls: 20, inputTokens: 100000, cacheReadTokens: 1000000, outputTokens: 10000, thinkingTokens: 4000, totalTokens: 1110000, costUsd: 0.35 }
    ]
  };
  const sub1 = {
    cascadeId: '02145313-sub1',
    title: '英文德文影片分析與中文字幕（子代理：audio-transcriber）',
    workspaceName: 'Camtek',
    parentConversationId: '445c63d5-parent',
    rootConversationId: '445c63d5-parent',
    agentName: 'audio-transcriber',
    isSubagent: true,
    lastModifiedMs: 2500,
    calls: 3,
    inputTokens: 79500,
    cacheReadTokens: 96100,
    outputTokens: 19100,
    thinkingTokens: 9100,
    totalTokens: 194700,
    costUsd: 0.30,
    costTwd: 9.6,
    primaryModel: 'Gemini 4 Neon (XHigh)',
    byModel: [
      { model: 'Gemini 4 Neon (XHigh)', calls: 3, inputTokens: 79500, cacheReadTokens: 96100, outputTokens: 19100, thinkingTokens: 9100, totalTokens: 194700, costUsd: 0.30 }
    ]
  };
  const sub2 = {
    cascadeId: '41668f4e-sub2',
    title: '英文德文影片分析與中文字幕（子代理：browser）',
    workspaceName: 'Camtek',
    parentConversationId: '445c63d5-parent',
    rootConversationId: '445c63d5-parent',
    agentName: 'browser',
    isSubagent: true,
    lastModifiedMs: 2000,
    calls: 5,
    inputTokens: 20000,
    cacheReadTokens: 50000,
    outputTokens: 5000,
    thinkingTokens: 1000,
    totalTokens: 75000,
    costUsd: 0.10,
    costTwd: 3.2,
    primaryModel: 'Gemini 4 Carbon (Medium)',
    byModel: [
      { model: 'Gemini 4 Carbon (Medium)', calls: 5, inputTokens: 20000, cacheReadTokens: 50000, outputTokens: 5000, thinkingTokens: 1000, totalTokens: 75000, costUsd: 0.10 }
    ]
  };

  const rolled = usageRecovery.rollupSubagentsIntoParents([parent, sub1, sub2]);
  assert.equal(rolled.mergedSubagentCount, 2);
  assert.equal(rolled.conversations.length, 1);
  const merged = rolled.conversations[0];
  assert.equal(merged.title, '英文德文影片分析與中文字幕');
  assert.equal(merged.calls, 28);
  assert.equal(merged.totalTokens, 1110000 + 194700 + 75000);
  assert.equal(merged.lastModifiedMs, 2500);
  assert.equal(merged.subagentCount, 2);
  assert.equal(merged.subagents.length, 2);
  assert.equal(merged.byModel.length, 2);
});

test('送出前省量檢查：輕量提示用高階 XHigh 時建議降檔、重任務不打擾、可改寫送出請求模型', () => {
  const liveModels = [
    { productLabel: 'Gemini 4 Neon', efforts: ['High', 'XHigh', 'Medium', 'Low'], noPermission: false },
    { productLabel: 'Gemini 4 Carbon', efforts: ['Medium', 'High', 'Low'], noPermission: false },
    { productLabel: 'Gemini 4 Hydrogen', efforts: ['High', 'XHigh', 'Medium', 'Low'], noPermission: false },
    { productLabel: 'Claude Sonnet 5.5', efforts: ['Low', 'Medium', 'High'], noPermission: false }
  ];

  // 1. 輕量提示 + XHigh 旗艦 -> 應提示並建議更省的模型
  const light = advisor.analyzePreSendRecommendation({
    promptText: '幫我把這句翻成中文',
    currentLabel: 'Gemini 4 Neon (XHigh)',
    liveModels,
    remainingFraction: 0.5
  });
  assert.equal(light.shouldPrompt, true);
  assert.ok(light.savingPct >= 12);
  assert.ok(['Gemini 4 Carbon', 'Gemini 4 Neon'].includes(light.recommendedBaseModel));
  assert.notEqual(light.recommendedLabel, 'Gemini 4 Neon (XHigh)');

  // 2. 「繼續」之類簡短確認 -> 應提示
  const trivial = advisor.analyzePreSendRecommendation({
    promptText: '繼續',
    currentLabel: 'Gemini 4 Hydrogen (High)',
    liveModels
  });
  assert.equal(trivial.shouldPrompt, true);

  // 3. 架構重構類重任務 + High -> 不打擾
  const heavy = advisor.analyzePreSendRecommendation({
    promptText: '請針對整個系統架構進行重構與安全性診斷，找出根因並設計遷移方案',
    currentLabel: 'Gemini 4 Neon (High)',
    liveModels
  });
  assert.equal(heavy.shouldPrompt, false);

  // 4. 已是輕量模型低強度 -> 不打擾；無清單／無模型 -> 不打擾
  assert.equal(advisor.analyzePreSendRecommendation({ promptText: '好', currentLabel: 'Gemini 4 Carbon (Low)', liveModels }).shouldPrompt, false);
  assert.equal(advisor.analyzePreSendRecommendation({ promptText: '好', currentLabel: '', liveModels }).shouldPrompt, false);
  assert.equal(advisor.analyzePreSendRecommendation({ promptText: '好', currentLabel: 'Gemini 4 Neon (XHigh)', liveModels: [] }).shouldPrompt, false);

  // 5. 配額偏低時，原本合理的 High 輕量任務更積極建議降檔，並標示嚴重度
  const lowQuota = advisor.analyzePreSendRecommendation({
    promptText: '整理一下這份清單',
    currentLabel: 'Gemini 4 Neon (High)',
    liveModels,
    remainingFraction: 0.05
  });
  assert.equal(lowQuota.shouldPrompt, true);
  assert.equal(lowQuota.severity, 'critical');

  // 6. 送出請求解析與模型改寫
  const rawUserStatus = {
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini 4 Neon (XHigh)', modelOrAlias: { model: 'MODEL_NEON_XHIGH' } },
          { label: 'Gemini 4 Carbon (Medium)', modelOrAlias: { model: 'MODEL_CARBON_MED' } },
          { label: 'Gemini 4 Neon (Medium)', modelOrAlias: { model: 'MODEL_NEON_MED' } }
        ]
      }
    }
  };
  const idMap = advisor.buildModelIdMap(rawUserStatus);
  const body = {
    cascadeId: 'casc-1',
    items: [{ text: '幫我把這句翻成中文' }],
    cascadeConfig: { plannerConfig: { requestedModel: { model: 'MODEL_NEON_XHIGH' }, planModel: 'MODEL_NEON_XHIGH' } }
  };
  const req = advisor.extractSendRequestInfo(body, idMap);
  assert.equal(req.promptText, '幫我把這句翻成中文');
  assert.equal(req.currentModelId, 'MODEL_NEON_XHIGH');
  assert.equal(req.currentLabel, 'Gemini 4 Neon (XHigh)');
  assert.equal(req.cascadeId, 'casc-1');

  const target = advisor.resolveRecommendedModelId(idMap, 'Gemini 4 Carbon', 'Medium');
  assert.equal(target.id, 'MODEL_CARBON_MED');
  assert.equal(advisor.resolveRecommendedModelId(idMap, 'Gemini 4 Hydrogen', 'Low'), null);

  const rewritten = advisor.rewriteModelInBody(body, 'MODEL_NEON_XHIGH', target.id);
  assert.equal(rewritten.replaced, 2);
  assert.equal(rewritten.body.cascadeConfig.plannerConfig.requestedModel.model, 'MODEL_CARBON_MED');
  assert.equal(body.cascadeConfig.plannerConfig.planModel, 'MODEL_NEON_XHIGH', '不可修改原物件');
  assert.equal(rewritten.body.items[0].text, '幫我把這句翻成中文');
});

test('prefs preSendAdvice 預設開啟且可關閉', () => {
  assert.equal(monitorMain.sanitizePrefs({}).preSendAdvice, true);
  assert.equal(monitorMain.sanitizePrefs({ preSendAdvice: false }).preSendAdvice, false);
});

test('quota-monitor-main wcvZOrderController 覆蓋層掛鉤在面板開啟時降下瀏覽器圖層並於關閉後還原', () => {
  const mockWin = { isDestroyed: () => false };
  const otherWin = { isDestroyed: () => false };
  const reconcileCalls = [];
  let hostPortalOpen = false;

  const mockController = {
    isElevationBlocked(entry) {
      return entry.parentWindow === mockWin ? hostPortalOpen : false;
    },
    reconcileWindow(win, reason) {
      reconcileCalls.push({ win, reason });
    }
  };

  // 開啟小工具面板 -> mockWin 瀏覽器圖層應被阻止抬升，不影響 otherWin
  const openRes = monitorMain.setQuotaOverlayOpen(mockWin, true, mockController);
  assert.equal(openRes.ok, true);
  assert.equal(openRes.active, true);
  assert.equal(mockController.isElevationBlocked({ parentWindow: mockWin }), true);
  assert.equal(mockController.isElevationBlocked({ parentWindow: otherWin }), false);
  assert.equal(reconcileCalls[0].reason, 'agy-quota-overlay-open');

  // 即使宿主自己將 portal 設為 false，只要本小工具仍開啟，仍須維持置頂保護
  hostPortalOpen = false;
  assert.equal(mockController.isElevationBlocked({ parentWindow: mockWin }), true);

  // 關閉小工具面板 -> 恢復由宿主控制
  const closeRes = monitorMain.setQuotaOverlayOpen(mockWin, false, mockController);
  assert.equal(closeRes.ok, true);
  assert.equal(closeRes.active, false);
  assert.equal(mockController.isElevationBlocked({ parentWindow: mockWin }), false);
  assert.equal(reconcileCalls[1].reason, 'agy-quota-overlay-closed');

  // 若宿主自身有其他 modal 開啟 (hostPortalOpen = true)，關閉本小工具絕不破壞宿主狀態
  hostPortalOpen = true;
  assert.equal(mockController.isElevationBlocked({ parentWindow: mockWin }), true);
});

test('quota-ledger 精準追蹤各對話從幾%扣到幾%、串接連續扣減、穿插對話不誤算且跨重置不扣負數', () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qb-ledger-'));
  const tmpArch = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qb-ledger-arch-'));
  const archPath = path.join(tmpArch, 'quota-ledger-archive.json');
  const reset1 = FIXED_NOW + 3 * 3600000;
  const reset2 = FIXED_NOW + 9 * 3600000;
  const reset7d = FIXED_NOW + 120 * 3600000;

  const mkSnap = (h5Frac, d7Frac, h5Reset = reset1) => ({
    ok: true,
    pools: [
      {
        poolKey: 'pool_gemini_main',
        title: 'Gemini Models',
        buckets: [
          { windowKey: '5h', remainingFraction: h5Frac, resetAtMs: h5Reset },
          { windowKey: 'weekly', remainingFraction: d7Frac, resetAtMs: reset7d }
        ]
      }
    ]
  });

  try {
    const ledger = quotaLedger.createEmptyLedger();

    // 基準快照：5h 98%, 7d 94%
    quotaLedger.recordSnapshotTransition(ledger, mkSnap(0.98, 0.94), { cascadeId: 'conv-A', nowMs: FIXED_NOW });
    // conv-A 第一回合：98% -> 95%, 7d 94% -> 93%
    quotaLedger.recordSnapshotTransition(ledger, mkSnap(0.95, 0.93), { cascadeId: 'conv-A', nowMs: FIXED_NOW + 60000 });
    // conv-A 第二回合（連續銜接）：95% -> 91%, 7d 不變 -> 應合併為單段 98% -> 91% (-7%)
    quotaLedger.recordSnapshotTransition(ledger, mkSnap(0.91, 0.93), { cascadeId: 'conv-A', nowMs: FIXED_NOW + 120000 });
    // 穿插 conv-B：91% -> 86%, 7d 93% -> 92%
    quotaLedger.recordSnapshotTransition(ledger, mkSnap(0.86, 0.92), { cascadeId: 'conv-B', nowMs: FIXED_NOW + 180000 });
    // 回到 conv-A：86% -> 83% -> 應另開第 2 段，不誤算 conv-B 的 -5%
    quotaLedger.recordSnapshotTransition(ledger, mkSnap(0.83, 0.92), { cascadeId: 'conv-A', nowMs: FIXED_NOW + 240000 });
    // 5h 配額重置回 100% -> 不可記為負扣減
    const resetRes = quotaLedger.recordSnapshotTransition(ledger, mkSnap(1.0, 0.92, reset2), { cascadeId: 'conv-A', nowMs: FIXED_NOW + 5 * 3600000 });
    assert.equal(resetRes.recordedDrops.length, 0);

    const sumA = quotaLedger.summarizeConversationQuota(ledger.conversations['conv-A']);
    assert.ok(sumA && sumA.hasData);
    assert.equal(sumA.pools[0].h5.segmentCount, 2);
    assert.equal(sumA.pools[0].h5.totalDeductedPct, 10, 'conv-A 僅應累計 7% + 3% = 10%，絕不混入 conv-B');
    assert.equal(sumA.pools[0].d7.fromPct, 94);
    assert.equal(sumA.pools[0].d7.toPct, 93);

    const sumB = quotaLedger.summarizeConversationQuota(ledger.conversations['conv-B']);
    assert.equal(sumB.pools[0].h5.fromPct, 91);
    assert.equal(sumB.pools[0].h5.toPct, 86);
    assert.equal(sumB.pools[0].h5.totalDeductedPct, 5);
    assert.ok(sumB.compactSummary.includes('91% → 86% (-5%)'));

    // 雙重封存與主檔誤刪還原測試
    quotaLedger.saveResilientLedger(tmpState, ledger, archPath);
    assert.ok(fs.existsSync(archPath));
    fs.rmSync(path.join(tmpState, quotaLedger.LEDGER_FILE_NAME), { force: true });
    const restored = quotaLedger.loadResilientLedger(tmpState, archPath);
    const attached = quotaLedger.attachQuotaUsageToConversations([{ cascadeId: 'conv-B' }], restored);
    assert.equal(attached[0].quotaUsage.pools[0].h5.totalDeductedPct, 5);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(tmpArch, { recursive: true, force: true });
  }
});

test('雙向智慧模型建議 (v1.7.0)：複雜任務升檔、跨模型強項／配額池分流與多選項輸出（絕不推薦 0% 耗盡池）', () => {
  const liveModels = [
    { productLabel: 'Gemini 4 Neon', efforts: ['Low', 'Medium', 'High', 'XHigh'], remainingFraction: 0.85, noPermission: false },
    { productLabel: 'Gemini 4 Carbon', efforts: ['Low', 'Medium', 'High'], remainingFraction: 0.85, noPermission: false },
    { productLabel: 'Gemini 4 Hydrogen', efforts: ['Low', 'Medium', 'High', 'XHigh'], remainingFraction: 0.85, noPermission: false },
    { productLabel: 'Orchestrator', efforts: [], remainingFraction: 0.85, noPermission: false },
    { productLabel: 'Claude Sonnet 5.5', efforts: ['Low', 'Medium', 'High'], remainingFraction: 0.90, noPermission: false },
    { productLabel: 'Claude Opus 5.5', efforts: ['Low', 'Medium', 'High'], remainingFraction: 0, isExhausted: true, noPermission: false }
  ];

  // 1. 品質升檔：目前在輕量模型 Carbon (Low)，卻送出複雜架構＋Stack Trace 除錯 -> 建議升檔並提供多個選項，且排除已耗盡的 Opus
  const up = advisor.analyzePreSendRecommendation({
    promptText: '請診斷這個底層核心架構的 race condition 與 memory leak 根因，並設計完整重構方案：\nTypeError: Cannot read properties of undefined\n    at PoolManager.acquire (core.js:142:19)',
    currentLabel: 'Gemini 4 Carbon (Low)',
    liveModels
  });
  assert.equal(up.shouldPrompt, true);
  assert.equal(up.direction, 'upgrade');
  assert.equal(up.savingPct, 0);
  assert.ok(up.options.length >= 2, '應提供至少 2 個可一鍵切換的升檔／跨模型選項');
  assert.equal(up.options[0].baseModel, 'Gemini 4 Neon');
  assert.equal(up.options[0].effort, 'High');
  assert.ok(up.options.some(o => o.baseModel === 'Claude Sonnet 5.5'), '應同時提供跨模型強項備選');
  assert.ok(up.options.every(o => o.baseModel !== 'Claude Opus 5.5'), '絕不可推薦 remainingFraction=0 已耗盡的模型');

  // 2. 主力模型但停在 Low 思考強度處理重構任務 -> 建議調高至 High
  const upEffort = advisor.analyzePreSendRecommendation({
    promptText: '請針對整個系統進行跨模組安全性診斷與架構遷移規劃',
    currentLabel: 'Gemini 4 Neon (Low)',
    liveModels
  });
  assert.equal(upEffort.shouldPrompt, true);
  assert.equal(upEffort.direction, 'upgrade');
  assert.equal(upEffort.recommendedLabel, 'Gemini 4 Neon (High)');

  // 3. 領域跨模型適配：目前在 Carbon (Medium)，處理前端設計系統／元件庫與 Code Review -> 首選推薦前端強項 Claude Sonnet 5.5 + 備選 Gemini 4 Neon
  const uiFit = advisor.analyzePreSendRecommendation({
    promptText: '請幫我設計一套高質感的 RWD 前端設計系統與元件庫互動體驗，並進行完整程式碼審查 Code Review',
    currentLabel: 'Gemini 4 Carbon (Medium)',
    liveModels
  });
  assert.equal(uiFit.shouldPrompt, true);
  assert.equal(uiFit.direction, 'cross_model');
  assert.equal(uiFit.options[0].baseModel, 'Claude Sonnet 5.5');
  assert.ok(uiFit.options.some(o => o.baseModel === 'Gemini 4 Neon'));

  // 4. 跨池配額分流：目前 Gemini 池僅剩 10%，而 Claude Sonnet 5.5 池還有 90%，送出重度架構任務時主動建議分流至 Claude
  const lowGeminiModels = liveModels.map(m =>
    m.productLabel.startsWith('Gemini') ? { ...m, remainingFraction: 0.10 } : m
  );
  const poolDivert = advisor.analyzePreSendRecommendation({
    promptText: '請幫我重構這套後端微服務權限驗證架構並排查潛在漏洞',
    currentLabel: 'Gemini 4 Neon (High)',
    liveModels: lowGeminiModels,
    remainingFraction: 0.10
  });
  assert.equal(poolDivert.shouldPrompt, true);
  assert.equal(poolDivert.direction, 'cross_model');
  assert.equal(poolDivert.recommendedBaseModel, 'Claude Sonnet 5.5');

  // 5. 歷史對話雙向分析：複雜核心架構對話卻在 Carbon (Low) 來回呼叫 25 次 -> 智慧模型建議分頁應標示為 upgrade_fit
  const underPoweredConv = {
    cascadeId: 'c-under',
    title: '核心系統架構重構與 memory leak 診斷',
    calls: 25,
    inputTokens: 500000,
    cacheReadTokens: 2500000,
    outputTokens: 35000,
    thinkingTokens: 5000,
    totalTokens: 3035000,
    costUsd: 0.95,
    byModel: [
      { model: 'Gemini 4 Carbon (Low)', calls: 25, outputTokens: 35000, thinkingTokens: 5000, totalTokens: 3035000, costUsd: 0.95 }
    ]
  };
  const convAdv = advisor.analyzeConversationRecommendation(underPoweredConv, 32, liveModels);
  assert.equal(convAdv.status, 'upgrade_fit');
  assert.equal(convAdv.direction, 'upgrade');
  assert.equal(convAdv.recommendedBaseModel, 'Gemini 4 Neon');
  assert.ok(convAdv.options.length >= 2);
});

test('詳細資料背景預載與增量快取 (v1.7.0)：SQLite mtime 未變動秒速跳過、主行程 20 秒記憶體快取生效', async () => {
  monitorMain.resetCacheForTest();
  const sqlite = (() => {
    try { return require('node:sqlite'); } catch { return null; }
  })();
  const tmpAgy = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qb-preload-db-'));
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qb-preload-state-'));

  try {
    if (sqlite && typeof sqlite.DatabaseSync === 'function') {
      const convDir = path.join(tmpAgy, 'conversations');
      fs.mkdirSync(convDir, { recursive: true });
      const sumDb = new sqlite.DatabaseSync(path.join(tmpAgy, 'conversation_summaries.db'));
      sumDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          step_count INTEGER,
          last_modified_time TEXT,
          workspace_uris TEXT,
          parent_conversation_id TEXT,
          nesting_depth INTEGER,
          agent_name TEXT
        );
      `);
      sumDb.prepare(
        'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run('cid-preload-1', '預先載入測試對話', '測試預載', 5, '2026-12-17 08:00:00+00:00', '["file:///E:/AI"]', '', 0, '');
      sumDb.close();

      const cdb = new sqlite.DatabaseSync(path.join(convDir, 'cid-preload-1.db'));
      cdb.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
      // 寫入一筆合法的最小 gen_metadata Protobuf
      const proto = Buffer.from([0x0a, 0x16, 0x22, 0x06, 0x10, 0xe8, 0x07, 0x18, 0x64, 0xaa, 0x01, 0x0d, ...Buffer.from('Gemini 4 Neon')]);
      cdb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, proto);
      cdb.close();

      // 第 1 次掃描：應讀取 1 個 .db 並寫入 dbMtimeMs
      const s1 = usageRecovery.scanSqliteConversationHistory(tmpAgy);
      assert.equal(s1.ok, true);
      assert.equal(s1.scannedDbCount, 1);
      assert.equal(s1.skippedUnchangedCount, 0);
      assert.ok(s1.entries['cid-preload-1'].dbMtimeMs > 0);

      // 第 2 次增量預載掃描（帶入 existingEntries）：檔案未變動，應 100% 跳過開檔解碼！
      const s2 = usageRecovery.scanSqliteConversationHistory(tmpAgy, { existingEntries: s1.entries });
      assert.equal(s2.ok, true);
      assert.equal(s2.scannedDbCount, 0);
      assert.equal(s2.skippedUnchangedCount, 1);
    }

    // 測試主行程 fetchConversationUsage 20 秒記憶體預載快取（點開詳細資料時 0 RPC 等待直接秒回）
    let rpcHits = 0;
    const mockRpc = async (method) => {
      rpcHits += 1;
      if (method === 'GetAllCascadeTrajectories') {
        return {
          trajectorySummaries: {
            'cid-mem-1': { summary: '自動同步預載對話', stepCount: 3, lastModifiedTime: '2026-12-17T08:10:00+08:00' }
          }
        };
      }
      return {
        generatorMetadata: [
          { chatModel: { modelDisplayName: 'Gemini 4 Carbon (Medium)', usage: { inputTokens: 5000, cacheReadTokens: 10000, outputTokens: 800 } } }
        ]
      };
    };

    // 背景自動同步預載（t = 0）
    const p1 = await monitorMain.fetchConversationUsage({
      rpcCaller: mockRpc,
      useMemoryCache: true,
      stateDir: tmpState,
      antigravityDataDir: null,
      nowMs: FIXED_NOW
    });
    assert.equal(p1.ok, true);
    assert.equal(Boolean(p1.fromMemoryCache), false);
    const firstRpcCount = rpcHits;
    assert.ok(firstRpcCount >= 2);

    // 5 秒後使用者點開「詳細資料」-> 應直接命中記憶體預載快取（0 次新 RPC、0 毫秒等待）
    const p2 = await monitorMain.fetchConversationUsage({
      rpcCaller: mockRpc,
      useMemoryCache: true,
      stateDir: tmpState,
      antigravityDataDir: null,
      nowMs: FIXED_NOW + 5000
    });
    assert.equal(p2.ok, true);
    assert.equal(p2.fromMemoryCache, true);
    assert.equal(rpcHits, firstRpcCount, '命中預載記憶體快取時不應發出任何額外 RPC');

    // 使用者手動點「↻ 重新整理」(force: true) -> 立即穿透記憶體快取重新同步
    const p3 = await monitorMain.fetchConversationUsage({
      rpcCaller: mockRpc,
      useMemoryCache: true,
      stateDir: tmpState,
      antigravityDataDir: null,
      force: true,
      nowMs: FIXED_NOW + 6000
    });
    assert.equal(p3.ok, true);
    assert.equal(Boolean(p3.fromMemoryCache), false);
    assert.ok(rpcHits > firstRpcCount);
  } finally {
    monitorMain.resetCacheForTest();
    fs.rmSync(tmpAgy, { recursive: true, force: true });
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('v1.8.0 summarizeApiKeyUsage：僅統計 Gemini 系列模型並正確切分今日／本月／自訂起算點', () => {
  const nowMs = new Date(2026, 11, 17, 23, 30, 0).getTime(); // 2026-12-17 23:30 本地時間
  const todayTs = new Date(2026, 11, 17, 14, 0, 0).getTime();
  const earlierThisMonthTs = new Date(2026, 11, 5, 10, 0, 0).getTime();
  const lastMonthTs = new Date(2026, 10, 20, 10, 0, 0).getTime();
  const customStartMs = new Date(2026, 11, 10, 0, 0, 0).getTime();

  const conversations = [
    {
      cascadeId: 'conv-today',
      title: '今日 BYOK 對話',
      lastModifiedMs: todayTs,
      createdMs: todayTs,
      calls: 4,
      inputTokens: 50000,
      cacheReadTokens: 100000,
      outputTokens: 3000,
      thinkingTokens: 1000,
      totalTokens: 153000,
      costUsd: 0.25,
      byModel: [
        {
          model: 'Gemini 4 Neon (Medium)',
          calls: 3,
          inputTokens: 40000,
          cacheReadTokens: 100000,
          outputTokens: 2000,
          thinkingTokens: 1000,
          totalTokens: 142000,
          costUsd: 0.12
        },
        {
          model: 'Claude Sonnet 5.5 (High)',
          calls: 1,
          inputTokens: 10000,
          cacheReadTokens: 0,
          outputTokens: 1000,
          thinkingTokens: 0,
          totalTokens: 11000,
          costUsd: 0.13
        }
      ]
    },
    {
      cascadeId: 'conv-month',
      title: '本月初 Gemini 對話',
      lastModifiedMs: earlierThisMonthTs,
      createdMs: earlierThisMonthTs,
      calls: 2,
      inputTokens: 20000,
      cacheReadTokens: 0,
      outputTokens: 1000,
      thinkingTokens: 0,
      totalTokens: 21000,
      costUsd: 0.05,
      byModel: [
        {
          model: 'Gemini 4 Carbon (Low)',
          calls: 2,
          inputTokens: 20000,
          cacheReadTokens: 0,
          outputTokens: 1000,
          thinkingTokens: 0,
          totalTokens: 21000,
          costUsd: 0.05
        }
      ]
    },
    {
      cascadeId: 'conv-last-month',
      title: '上月對話',
      lastModifiedMs: lastMonthTs,
      createdMs: lastMonthTs,
      calls: 5,
      inputTokens: 100000,
      cacheReadTokens: 0,
      outputTokens: 5000,
      thinkingTokens: 0,
      totalTokens: 105000,
      costUsd: 0.5,
      byModel: [
        {
          model: 'Gemini 3.8 Flash',
          calls: 5,
          inputTokens: 100000,
          cacheReadTokens: 0,
          outputTokens: 5000,
          thinkingTokens: 0,
          totalTokens: 105000,
          costUsd: 0.5
        }
      ]
    }
  ];

  const report = usage.aggregateUsageReport(conversations, {
    nowMs,
    apiBillingStartMs: customStartMs
  });
  assert.ok(report.apiUsage, 'aggregateUsageReport 應包含 apiUsage 摘要');
  // 今日只算 Gemini 4 Neon（排除 Claude Sonnet）
  assert.equal(report.apiUsage.today.calls, 3);
  assert.equal(report.apiUsage.today.totalTokens, 142000);
  assert.equal(report.apiUsage.today.costUsd, 0.12);
  assert.equal(report.apiUsage.today.conversationCount, 1);
  // 本月合計 = 今日 Gemini + 12/05 Gemini（排除 11/20 上月與 Claude）
  assert.equal(report.apiUsage.thisMonth.calls, 5);
  assert.equal(report.apiUsage.thisMonth.totalTokens, 163000);
  assert.equal(report.apiUsage.thisMonth.costUsd, 0.17);
  // 自訂起算點 12/10 -> 僅計入今日（排除 12/05）
  assert.equal(report.apiUsage.hasCustomStart, true);
  assert.equal(report.apiUsage.sinceStart.calls, 3);
  assert.equal(report.apiUsage.sinceStart.costUsd, 0.12);
});

test('v1.8.0 sanitizePrefs：正確驗證 API 金鑰偏好鍵值並防呆', () => {
  const clean = monitorMain.sanitizePrefs({
    apiKeyMode: 'on',
    apiBadgeMetric: 'month_cost',
    apiKeyDetected: true,
    apiBillingStartMs: 1797520000000
  });
  assert.equal(clean.apiKeyMode, 'on');
  assert.equal(clean.apiBadgeMetric, 'month_cost');
  assert.equal(clean.apiKeyDetected, true);
  assert.equal(clean.apiBillingStartMs, 1797520000000);

  const fallback = monitorMain.sanitizePrefs({
    apiKeyMode: 'invalid',
    apiBadgeMetric: 'unknown',
    apiKeyDetected: 'yes',
    apiBillingStartMs: -123
  });
  assert.equal(fallback.apiKeyMode, 'auto');
  assert.equal(fallback.apiBadgeMetric, 'today_cost');
  assert.equal(fallback.apiKeyDetected, false);
  assert.equal(fallback.apiBillingStartMs, 0);
});

test('v1.8.1 apiMode 智慧模型建議：訂閱配額歸零仍正常給出升檔／省費建議，且 Tier>=3 Medium/Standard 輕量任務也會觸發省費建議', () => {
  const exhaustedGeminiModels = [
    { productLabel: 'Gemini 4 Neon', efforts: ['Low', 'Medium', 'High', 'XHigh'], remainingFraction: 0, isExhausted: true, noPermission: false },
    { productLabel: 'Gemini 4 Carbon', efforts: ['Low', 'Medium', 'High'], remainingFraction: 0, isExhausted: true, noPermission: false },
    { productLabel: 'Gemini 4 Hydrogen', efforts: ['Low', 'Medium', 'High', 'XHigh'], remainingFraction: 0, isExhausted: true, noPermission: false },
    { productLabel: 'Claude Sonnet 5.5', efforts: ['Low', 'Medium', 'High'], remainingFraction: 0.90, noPermission: false }
  ];

  // 1. API 模式下即使 Gemini 訂閱池 0%，輕量模型處理重構除錯仍應建議升檔至 Neon (High)
  const apiUp = advisor.analyzePreSendRecommendation({
    promptText: '請診斷這個系統架構的 race condition 根因並重構模組：\nTypeError: Cannot read properties of undefined\n    at Pool.run (app.js:42:10)',
    currentLabel: 'Gemini 4 Carbon (Low)',
    liveModels: exhaustedGeminiModels,
    remainingFraction: 0,
    apiMode: true
  });
  assert.equal(apiUp.shouldPrompt, true);
  assert.equal(apiUp.direction, 'upgrade');
  assert.equal(apiUp.options[0].baseModel, 'Gemini 4 Neon');
  assert.ok(apiUp.badgeLabel.includes('API'));

  // 2. API 模式下在 Gemini 4 Neon (Medium) 或未標強度 (Standard) 送出輕量指示 -> 應建議切至 Carbon 省費，且不顯示配額即將用盡
  const apiDownMed = advisor.analyzePreSendRecommendation({
    promptText: '幫我把這句翻成中文',
    currentLabel: 'Gemini 4 Neon (Medium)',
    liveModels: exhaustedGeminiModels,
    remainingFraction: 0,
    apiMode: true
  });
  assert.equal(apiDownMed.shouldPrompt, true);
  assert.equal(apiDownMed.direction, 'downgrade');
  assert.equal(apiDownMed.recommendedBaseModel, 'Gemini 4 Carbon');
  assert.ok(!apiDownMed.badgeLabel.includes('配額即將用盡'));
  assert.ok(apiDownMed.badgeLabel.includes('API 省費降檔建議'));

  // 3. 即使 liveModels 暫時為空，仍能解析目前模型給出建議不靜默略過
  const noCatalogDown = advisor.analyzePreSendRecommendation({
    promptText: '謝謝',
    currentLabel: 'Gemini 4 Neon (XHigh)',
    liveModels: [],
    apiMode: true
  });
  assert.equal(noCatalogDown.shouldPrompt, true);
  assert.equal(noCatalogDown.direction, 'downgrade');
});

test('v1.8.4 Base UI 模型切換輔助：解析 Extra 強度、isUsingLocalGeminiApiKey 與 API 模式僅推薦 Gemini 模型', () => {
  // 1. parseModelSpec 應把 Antigravity v2.41+ 的 "Extra" 強度正確對應為 XHigh
  const specExtra = advisor.parseModelSpec('Gemini 4 Neon (Extra)');
  assert.equal(specExtra.baseModel, 'Gemini 4 Neon');
  assert.equal(specExtra.effort, 'XHigh');
  assert.equal(specExtra.effortRank, 4);

  // 2. quota-parser 應從 GetUserStatus 正確讀取 isUsingLocalGeminiApiKey
  const { userStatusRes, quotaSummaryRes } = createSampleResponses();
  userStatusRes.userStatus.isUsingLocalGeminiApiKey = true;
  const snap = parser.buildQuotaSnapshot({ userStatusRes, quotaSummaryRes, nowMs: FIXED_NOW });
  assert.equal(snap.plan.isUsingLocalGeminiApiKey, true);

  // 3. BYOK Gemini API 模式下，即使訂閱清單含有 Claude / Orchestrator，前端精修或複雜任務也只推薦 Gemini 系列模型（選單裡真正看得到的項目）
  const mixedCatalog = [
    { productLabel: 'Gemini 4 Neon', efforts: ['Low', 'Medium', 'High', 'XHigh'], remainingFraction: 0, isExhausted: true, noPermission: false },
    { productLabel: 'Gemini 4 Carbon', efforts: ['Low', 'Medium', 'High'], remainingFraction: 0, isExhausted: true, noPermission: false },
    { productLabel: 'Gemini 4 Hydrogen', efforts: ['Low', 'Medium', 'High', 'XHigh'], remainingFraction: 0, isExhausted: true, noPermission: false },
    { productLabel: 'Gemini 3.8 Flash', efforts: ['Low', 'Medium', 'High'], remainingFraction: 0, isExhausted: true, noPermission: false },
    { productLabel: 'Claude Sonnet 5.5', efforts: ['Low', 'Medium', 'High'], remainingFraction: 0.95, noPermission: false },
    { productLabel: 'Orchestrator', efforts: [], remainingFraction: 0.8, noPermission: false }
  ];
  const apiFrontend = advisor.analyzePreSendRecommendation({
    promptText: '請幫我做前端架構設計系統、響應式互動體驗與視覺美化的全面程式碼審查與重構',
    currentLabel: 'Gemini 3.8 Flash (Low)',
    liveModels: mixedCatalog,
    apiMode: true
  });
  assert.equal(apiFrontend.shouldPrompt, true);
  assert.ok(apiFrontend.options.length > 0);
  assert.ok(
    apiFrontend.options.every(o => o.vendor === 'gemini' && !/claude|orchestrator/i.test(o.baseModel)),
    `API 模式不應推薦非 Gemini 模型：${JSON.stringify(apiFrontend.options)}`
  );

  // 4. 確認 renderer 實作已徹底改用 Antigravity v2.41 Base UI 精準選擇器（不再把 model-selector-effort-group-row 濾掉）
  const rendererSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'quota-monitor-renderer.js'), 'utf8');
  assert.ok(rendererSrc.includes('model-selector-panel'), '應支援 Base UI model-selector-panel');
  assert.ok(rendererSrc.includes('model-selector-effort-group-row'), '應支援 Base UI model-selector-effort-group-row');
  assert.ok(rendererSrc.includes('data-model-base'), '應讀取 data-model-base');
  assert.ok(rendererSrc.includes('data-model-label'), '應讀取 trigger 的 data-model-label');
  assert.ok(!rendererSrc.includes("el.matches('[data-testid*=\"effort\"]')"), '絕不可誤濾 model-selector-effort-group-row');
});

test('v2.0.0 原生中文介面相容：預設不套用自訂中文化、辨識中文思考強度與 uiLanguage 偏好', () => {
  // 1. model-advisor 支援原生繁中／簡中思考強度後綴
  assert.equal(advisor.parseModelSpec('Gemini 4 Neon (極高)').effort, 'XHigh');
  assert.equal(advisor.parseModelSpec('Gemini 4 Neon (超高)').effort, 'XHigh');
  assert.equal(advisor.parseModelSpec('Gemini 4 Carbon (中)').effort, 'Medium');
  assert.equal(advisor.parseModelSpec('Gemini 4 Carbon (低)').effort, 'Low');
  assert.equal(advisor.parseModelSpec('Gemini 4 Neon (高)').effort, 'High');

  // 2. uiLanguage 偏好預設 auto，並正確驗證合法值
  assert.equal(monitorMain.sanitizePrefs({}).uiLanguage, 'auto');
  assert.equal(monitorMain.sanitizePrefs({ uiLanguage: 'en' }).uiLanguage, 'en');
  assert.equal(monitorMain.sanitizePrefs({ uiLanguage: 'zh-TW' }).uiLanguage, 'zh-TW');
  assert.equal(monitorMain.sanitizePrefs({ uiLanguage: 'fr' }).uiLanguage, 'auto');

  // 3. installer.js 預設 TOOL_VERSION 為 2.0.0 且預設 noL10n = true（中文化改為選用 --with-l10n）
  assert.equal(installer.TOOL_VERSION, '2.0.0');
  const instSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'installer.js'), 'utf8');
  assert.ok(instSrc.includes('noL10n: true'), '預設應不套用自訂中文化');
  assert.ok(instSrc.includes('--with-l10n'), '應支援選用 --with-l10n');

  // 4. renderer 應包含中文思考強度辨識與 uiLanguage 切換
  const rendererSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'quota-monitor-renderer.js'), 'utf8');
  assert.ok(rendererSrc.includes('極高|超高'), '應辨識原生中文極高／超高思考強度');
  assert.ok(rendererSrc.includes('data-key="uiLanguage"'), '面板應提供介面語言切換開關');
});
