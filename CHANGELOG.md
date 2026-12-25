# Changelog

## `v2.0.0` — 2026-12-26
### Changed
- **因應 Antigravity 已內建官方中文介面，全面調整定位為「雙向智慧模型建議 ＋ 用量監控」為主、自訂繁體中文化改為選用（Optional）**：
  - `src/installer.js`：預設 `noL10n: true`（保留官方原生介面，不再預設覆寫中文化）；新增 **`--with-l10n`** 旗標供需要舊版自訂台灣繁體中文化的使用者選用（並保留 `--no-l10n` 向下相容）。
  - `點兩下修復中文化與用量監控.bat`（保留原檔名以確保桌面捷徑相容）：預設 **`[1]`** 改為安裝「智慧模型建議＋用量監控（保留官方原生介面）」，**`[2]`** 為選用舊版自訂繁中，**`[3]`** 還原官方原版，**`[4]`** 隔離乾跑測試，**`[0]`** 離開（全選單維持中英雙語，並根治 `cmd.exe` UTF-8 偏移問題）。
- **新增工具介面語言切換偏好（`uiLanguage`: `auto` / `zh-TW` / `en`）**：
  - `src/quota-monitor-main.js` 與 `src/quota-monitor-renderer.js`：新增 `uiLanguage` 偏好設定，支援自動跟隨宿主語言或於下拉面板手動切換繁體中文／English。

### Fixed
- **修復 Antigravity 原生中文介面下模型切換失敗之問題**：
  - 升級 `src/quota-monitor-renderer.js`（`canonicalEffortKey`、`normalizeModelMatchKey`）與 `src/model-advisor.js`（`EFFORT_RE`、`normalizeEffort`），全面支援原生繁中／簡中思考強度詞（`低`、`中`、`中等`、`高`、`極高`、`超高`、`特高`、`標準`、`最大`、`無`）與全形括號 `（）`，並維持 `data-model-base` / `data-effort` / `data-model-label` 屬性優先解析。

## `v1.8.4` — 2026-12-21
### Fixed
- **徹底修復 Antigravity `v2.41.1` Base UI 模型選單自動切換失效與卡在開啟視窗之問題（實機編譯碼逆向分析＋7/7 Chromium E2E 驗證通過）**：
  - **關鍵根因 1（選取器錯用）**：Antigravity `v2.41.1` 已改用 `@base-ui-components/react`（Base UI），而非 Radix UI；原本檢查 `[data-radix-popper-content-wrapper]` 永遠為空，導致選單誤判未開啟而重複點擊 `trigger` 卡住。
  - **關鍵根因 2（誤跳過 Effort 模型列）**：舊邏輯跳過所有 `[data-testid*="effort"]` 元素，導致實際渲染為 `data-testid="model-selector-effort-group-row"`（帶 `data-model-base`）的模型列全數被忽略。
  - **關鍵根因 3（`Extra` 思考強度識別）**：Antigravity `v2.41.1` 將 `xhigh` 顯示為 `"Extra"`，補齊 `normalizeEffort()` 與 `canonicalEffortKey()` 對應。
  - **關鍵根因 4（三段式子選單展開與安全關閉）**：改以 `model-selector-trigger` / `model-selector-panel` / `model-selector-effort-group-row` / `model-selector-effort-option[data-effort]` 精準操作，排除 `model-selector-plan-locked-item`；切換不同思考強度時依序支援：1. 桌面懸停（`hover` > 100ms）、2. 觸控 `pointerdown + mousedown`、3. `ArrowRight` 鍵盤備援；切換完畢或失敗皆保證呼叫 `closeAnyOpenModelMenu()` 並以非阻斷 Toast 提示，**絕不卡在跳出來的選單視窗**。
  - **BYOK Gemini API 模式精準過濾**：讀取 `userStatus.isUsingLocalGeminiApiKey === true` 立即啟用 API 模式偵測；於 `apiMode: true` 時，送出前建議僅推薦 Gemini 系列模型（避免建議下拉選單中隱藏的 Claude / Orchestrator）。
- **診斷與測試補強**：新增 `window.__AGY_LAST_SWITCH_DEBUG__` 切換追蹤物件、第 22 項單元測試（`test/quota-monitor.test.js`）與完整 Chromium Base UI 實機狀態機 E2E 驗證（7/7 全數通過）。

## `v1.8.3` — 2026-12-18
### Fixed
- **徹底解決左下角模型選單裁切問題：改回乾淨原生選單並僅在獨立設定頁完整呈現 API 卡片**：
  - 查明 Antigravity 宿主模型下拉選單自帶 `overflow: hidden` 且高度受限，移除強行內嵌於下拉選單內的 API 卡片與全域覆蓋 CSS，還原清爽流暢的原生下拉選單體驗。
  - API 即時用量與費用統計卡片維持完整顯示於 **「右上角監控膠囊下拉面板」** 與獨立寬版的 **「設定 > 模型與用量」** 頁面（絕無任何裁切）。
- **徹底修復「模型建議點選後卡在選單或未切換至目標模型」之嚴重互動問題**：
  - 查明兩大主因：(1) 宿主採用 Radix UI DropdownMenu，原生 `el.click()` 與主頁面全域查詢容易誤點到觸發鈕本身或帶別的模型名稱的列；(2) 子選單需由 `pointerdown` / `pointermove` 搭配 `ArrowRight` 鍵盤與完整主/子選單隔離掃描才能可靠展開點擊。
  - 實作標準 `fireRadixSelect()` 與 `fireRadixHover()`，鎖定只在已展開的 `[data-radix-popper-content-wrapper]` 內定位模型列，並將獨立彈出的子選單置於最高優先掃描（明確排除帶模型名稱之列），最後安全收合選單並驗證觸發鈕已跳轉。

## `v1.8.2` — 2026-12-18
### Changed
- **模型選單內嵌 API 用量卡片版面拓寬至 520px（徹底解決文字擠壓與省略號）**：
  - 更新 `src/quota-monitor-renderer.js`：注入全域樣式強化，強制拓寬 `@radix-ui/react-popover` 下拉層級至 `min-width: 520px !important; max-width: 95vw !important;`，並將內嵌宿主 `#agy-quota-settings-api-host` 寬度設為 `min-width: 480px !important; width: 100% !important;`。
  - 移除 KPI 卡片項目標題與數值強制的 `overflow: hidden; text-overflow: ellipsis;`，四欄網格間距由 `6px` 微調為 `8px`，使「今日估算費用」、「今日消耗 Token」、「本月累計估算」、「快取命中率」及對應數字完全展開不擠壓。
- **一鍵修復 .bat 與狀態檢查即時顯示工具版本與 Antigravity 宿主版本**：
  - 更新 `點兩下修復中文化與用量監控.bat` 標題列為 `Antigravity 模型用量監控 ＋ 台灣繁體中文化 (v1.8.2) 一鍵修復工具`。
  - 升級 `src/installer.js`（`TOOL_VERSION: '1.8.2'`）：`--status` 輸出的前兩行明確包含工具版本（`v1.8.2`）與 Antigravity 宿主版本（如 `v2.41.1`），使用者雙擊執行時第一時間一目了然。
- **智慧模型建議切換後自動連動對話框模型選單跳轉**：
  - 強化 `src/quota-monitor-renderer.js` 之 `switchHostModelViaDom()`：調高選單展開與點擊後的等待時延（`220ms`），加入目標切換驗證與二次點擊保證，切換完成自動發送 Escape 安全關閉下拉選單。
  - 強化底層 `fetch` 攔截軌道：當使用者在建議視窗點選「改用建議模型」時，背景非同步觸發 `switchHostModelViaDom()`，確保對話框左下角按鈕視覺也立即跳轉至建議的模型與強度。

## `v1.8.1` — 2026-12-18
### Fixed
- **修復「API 金鑰用量顯示」設為「自動 (`auto`)」時未自動切換為 API 模式之問題（`src/quota-monitor-renderer.js`）**：
  - 擴充 `detectByokApiKeyStateFromDom()` 與 `findSettingsApiKeyCardContainer()` 偵測條件，全面涵蓋 Antigravity `v2.41.1` 實機詞條（`Gemini 平台 API` / `Gemini platform API`、`僅依實際使用的 Token 付費`、`已儲存 Gemini API 金鑰`、`管理 API 金鑰`、`顯示／隱藏／刪除 API 金鑰`、`AIza...` 遮罩與輸入框），並放寬彈窗文字長度上限與新增對話框模型按鈕／`MutationObserver` 主動偵測；僅在設定頁明確顯示「尚未新增 Google AI Studio 金鑰」且輸入框全空時才判定為未啟用，避免誤判洗掉 `apiKeyDetected`。
  - 新增「Gemini 訂閱池全數 0% 耗盡＋仍使用 Gemini 模型送出」被動自動推論機制：處於 `auto` 模式且所有 Gemini 訂閱配額池皆為 `0%` 卻送出 Gemini 對話時，自動啟用 BYOK API 用量顯示並持久化 `apiKeyDetected: true`。
- **修復使用個人 Gemini API 金鑰（BYOK）時送出前智慧模型建議未彈出之問題（`src/model-advisor.js`、`src/quota-monitor-renderer.js`）**：
  - 放寬 `detectActiveModelSpecFromDom()` 模型名稱後備解析，新增支援 `Gemini 2.x / 3.x / 4.x Pro / Flash / Flash-Lite / Ultra` 與 `GPT-OSS`；`runDomPreSendCheck()` 改為退回 `state.activeModelHint` / `detectActiveModelFromDom()`，且不再因 `liveModels` 暫時為空而靜默略過。
  - `analyzePreSendRecommendation()` 支援 `apiMode: true`：API 按量計費模式下忽略訂閱配額池 `0%` 耗盡過濾（`ignoreQuota`），不因 Gemini 訂閱額度用盡而無法推薦 `Neon` / `Hydrogen` / `Carbon`，並略過訂閱跨池分流與「配額即將用盡」警告，改以 API 省費／品質升檔標籤呈現。
  - 補齊 `Tier >= 3` 且思考強度為 `Medium` / `Standard`（含未顯示強度後綴之 API 模型）於輕量任務時的省費降檔建議分支。

## `v1.8.0` — 2026-12-17
### Added
- **Gemini API 金鑰（BYOK）即時用量與估算費用整合（零配額消耗）**：
  - 升級 `src/conversation-usage.js`：新增純函式 `summarizeApiKeyUsage()` 與 `isGeminiApiModelLabel()`，專為個人 Gemini API 金鑰模式精準統計 Gemini 系列模型的 **今日／本月／自訂起算日起** Token 消耗、呼叫次數、快取命中率、主力模型拆解與估算費用（USD / TWD），自動隨 `aggregateUsageReport()` 輸出。
  - 升級 `src/quota-monitor-main.js` 與 `src/installer.js`：新增偏好設定 `apiKeyMode`（`auto` / `on` / `off`）、`apiBadgeMetric`（`today_cost` / `month_cost` / `today_tokens`）、`apiKeyDetected` 與 `apiBillingStartMs`；新增白名單保護之 `agy-quota-bar:open-external` IPC（僅允許直開 `https://aistudio.google.com/` 與 `https://console.cloud.google.com/`）。
  - 升級 `src/quota-monitor-renderer.js` 三大介面：
    1. **右上角工具列膠囊**：自動偵測宿主「正使用你的 Gemini API 金鑰」或設定頁「Gemini API 金鑰 • 執行中」狀態（並持久化記憶），免釘選時自動切換顯示 **`🔑 API $X.XX 今日`**（支援切換今日費用／本月費用／今日 Token，詳細模式附台幣與 Token 數）。
    2. **下拉監控面板**：頂部新增專屬 **「🔑 Gemini API 金鑰用量」卡片**（三欄 KPI：今日估算／本月累計或自起算日起／目前對話，附主力模型明細、`📊 各對話明細`、`🌐 AI Studio`、`💳 GCP 帳單` 與 `⏱ 從現在起算` 快捷按鈕），並於設定區提供 `API 金鑰用量顯示` 與 `API 膠囊指標` 切換。
    3. **「設定 > 模型與用量」原生頁面內嵌卡片**：自動在「Gemini API 金鑰 • 執行中」區塊正下方以 Shadow DOM 隔離嵌入即時用量卡片，直接顯示今日估算費用、今日 Token、本月／自起算累計、快取命中率與主力模型明細，並附一鍵開啟 AI Studio／GCP 帳單按鈕。
- 備份 `v1.7.0` 原檔至 `backups/v1.7.0/`；擴充 `test/quota-monitor.test.js` 至 20 項單元測試，通過 9/9 語法檢查、20/20 單元測試、無頭瀏覽器 BYOK E2E 驗證與 Antigravity `v2.41.1` 隔離乾跑。

## `v1.7.0` — 2026-12-17
### Changed
- **升級為「雙向智慧模型與思考強度適配建議」（升檔提質／省量降檔／跨模型強項與配額池分流＋多選項一鍵切換）**：
  - 全面升級 `src/model-advisor.js`（`analyzePreSendRecommendation`、`analyzeConversationRecommendation`、`buildGlobalAdviceReport`）與 `src/quota-monitor-renderer.js` 送出前建議視窗，不再僅限於降檔省量，而是雙向輔助使用者挑出最適合當下需求的模型與思考強度（`Low / Medium / High / XHigh`）：
    1. **品質升檔建議（`upgrade`）**：當目前停留在輕量模型（如 `Gemini 4 Carbon`）或 `Low` 輕量思考強度，卻送出複雜系統架構、跨檔案重構、錯誤堆疊追蹤（`Stack Trace`）根因除錯或安全性診斷時，主動建議升檔至主力高階模型（如 `Gemini 4 Neon (High)`、`Claude Sonnet 5.5 (High)`、極深思考 `XHigh` 或多代理 `Orchestrator`），避免因推理深度不足而反覆重試消耗更多配額。
    2. **跨模型強項適配與配額池分流（`cross_model`）**：針對前端介面設計系統／元件互動與程式碼審查（`Code Review`）等任務主動推薦強項模型選項；此外當目前模型所屬配額池吃緊（`<= 15%`）而另一供應商配額池仍充裕（`>= 45%`）時，主動建議跨池分流，不犧牲品質又能避免中途觸頂。
    3. **省量降檔建議（`downgrade`）**：簡短確認或日常翻譯／整理／微調卻開啟高階模型或 `XHigh` 時，同時提供「輕快模型最省量首選」與「保留原模型調降思考強度」多個選項。
  - **多選項一鍵切換並送出**：送出前建議視窗一次列出 **最多 3 個現行版本可用候選方案**（附推薦原因標籤、預估省量或目前配額池剩餘 `%`，且自動排除無權限與 `0%` 已耗盡池），點擊任一選項即透過 `switchHostModelViaDom()` 自動操作宿主模型選單切換後立即送出。
  - 詳細資料視窗第 3 分頁同步升級為「💡 智慧模型建議」，同時標示過往可省量降檔與建議升檔／換模型的對話。
- **「📊 詳細資料」明細隨自動同步頻率背景預先載入（點開 0 毫秒秒開免等待）**：
  - 升級 `src/usage-recovery.js`（`scanSqliteConversationHistory`）：為每筆對話快取記錄 `.db` 檔案 `dbMtimeMs`，背景增量同步時直接秒速跳過未變動的歷史 `.db` 檔（200+ 對話穩定態巡檢 `< 10 ms`）。
  - 升級 `src/quota-monitor-main.js`（`fetchConversationUsage`）：新增啟動後延遲靜默預熱與 20 秒主行程記憶體快取（`USAGE_CACHE_TTL_MS`），避免短時間重複觸發本機查詢。
  - 升級 `src/quota-monitor-renderer.js`：於啟動後、每次自動同步頻率（`1 / 5 / 10 分`）觸發時，以及每輪對話回應完成後於背景靜默預載更新 `state.detailReport`（全程 100% 本機唯讀、0 模型配額消耗）；使用者點開左上角「📊 詳細資料」時直接自記憶體渲染，達成 **0 毫秒秒開免等待**。
- 備份 `v1.6.0` 原檔至 `backups/v1.6.0/`；擴充 `test/quota-monitor.test.js` 至 18 項單元測試，並通過無頭瀏覽器 E2E 驗證與 Antigravity `v2.41.1` 隔離乾跑。

## `v1.6.0` — 2026-12-16
### Added
- **詳細資料顯示每個對話「模型配額從幾%被扣到幾%」**：
  - 新增零外部相依、零模型額度消耗之配額追蹤帳本模組 `src/quota-ledger.js`（打包為 `dist/quota-monitor-ledger.js`），於每次唯讀查詢配額快照時自動比對各配額池 `5h` / `7d` 剩餘百分比，精準記錄 `{ fromPct → toPct, deltaPct }` 並歸屬至對應對話（支援渲染層活躍對話提示與 `conversation_summaries.db` 唯讀回退歸屬）。
  - 智慧分段串接：同對話連續扣減自動串接為單一段（如 `98% → 91% (-7%)`）；穿插其他對話或跨配額重置（回彈至 `100%`）時自動開新分段，絕不誤計他對話消耗或將重置記為負數。
  - 雙重永久封存於 `%LOCALAPPDATA%\AntigravityQuotaBar\quota-ledger-v1.json`（含 `.bak.json`）與 `data/quota-ledger-archive.json`，且每次更新修復時自動同步保護；於詳細資料卡片新增「📉 模型配額變化」列與展開分段明細（歷史舊對話無原生百分比快照則誠實標註）。
### Fixed
- **徹底修復「送出前省量檢查」於實機未觸發的問題**：
  - 查明根因：Antigravity 的 `SendUserCascadeMessage` 與 `GetUserStatus` 在前端採二進位 `Protobuf`（`Uint8Array`）傳輸而非純 JSON 字串，且舊版 `detectActiveModelFromDom()` 未解析思考強度（`Extra High / High / Medium / Low`）。
  - 全面升級 `src/quota-monitor-renderer.js` 改採 **Capture 階段 DOM 送出攔截**（攔截聊天輸入框 `Enter` 與 `button[data-testid="send-button"]`，自動放行 IME 選字、`/` 斜線指令與自動補全選單），精準解析 `[data-testid="model-selector-trigger"]` 的完整「模型＋思考強度」。
  - 點擊「✅ 改用建議模型並送出」時，透過 `switchHostModelViaDom()` 自動操作宿主原生模型選單切換至建議模型與強度後立即送出（已通過實機無頭瀏覽器 E2E 驗證）。
- 備份 `v1.5.0` 原檔至 `backups/v1.5.0/`；擴充 `test/quota-monitor.test.js` 至 16 項單元測試並通過 `v2.41.1` 隔離乾跑驗證。

## `v1.5.0` — 2026-12-14
### Added
- **新增「送出前省量檢查」**：對話訊息送出前先判斷目前模型／思考強度與用量是否太浪費，太浪費時彈出建議視窗，使用者選擇後才送出。
  - `src/quota-monitor-renderer.js`：攔截 `SendUserCascadeMessage` / `StartCascade` 請求（`gatedSend`），彈出「改用建議模型送出／照原模型送出／取消（不送出）」三選一視窗（`Esc` = 取消、30 分鐘內同對話同模型選擇「照原模型」不再重複詢問、可一鍵「不再提醒」）。「改用建議模型」僅改寫該則訊息請求內的模型 ID（由 `GetUserStatus` 的 `clientModelConfigs` 建立 ID↔名稱對照）；無法改寫時視窗會提示改至對話框模型選單手動切換。解析或改寫任何環節失敗一律「失效開放」，照原樣送出，絕不卡住使用者。
  - `src/model-advisor.js`：新增純函式 `analyzePreSendRecommendation`（依提示詞長度／關鍵字／程式碼區塊、目前模型與強度、模型剩餘配額、可選的此對話歷史脈絡判斷，建議嚴格限現行可用模型與其支援強度）、`buildModelIdMap`、`extractSendRequestInfo`、`rewriteModelInBody`、`resolveRecommendedModelId`。
  - 面板新增「送出前省量檢查 開啟／關閉」開關（`prefs.preSendAdvice`，預設開啟）；視窗開啟時同步沿用 `v1.4.1` 的原生圖層置頂機制避免被瀏覽器蓋住。
  - 全程本機判斷，零 LLM 呼叫、零配額消耗。
- 備份 `v1.4.1` 原檔至 `backups/v1.4.1/`（`model-advisor.js` 為純增量擴充）；測試擴充至 15 項並全數通過。

## `v1.4.1` — 2026-12-14
### Fixed
- **修正詳細資料出現「對話 xxxxxxxx」編號問題，全面還原原本對話名稱**：
  - 查明 `39` 筆編號對話全數為背景子代理（如 `audio-transcriber`、`browser`、`research`、`image-generator`、`firestore-rules-author`），其 `conversation_summaries.db` 之 `title` 為空字串、實際透過 `parent_conversation_id` 隸屬於原對話。
  - 升級 `src/usage-recovery.js` 與 `src/conversation-usage.js`：解析 `parent_conversation_id`、`nesting_depth`、`agent_name` 與 `preview`，新增純函式 `rollupSubagentsIntoParents()` 將子代理 Token、呼叫次數、費用與模型明細精準歸併回其所屬原本對話名稱（本機實測 220 筆原始紀錄歸併為 181 個真實對話＋39 個子代理、殘留編號數 `0`、總 Token `2.172B` 100% 守恆）。
  - 於 `src/quota-monitor-renderer.js` 對話卡片顯示 `含 N 個子代理` 標籤，點擊展開可同時檢視分模型與各子代理耗量明細。
- **修正右側開啟內建瀏覽器時，小工具下拉面板與詳細視窗被瀏覽器蓋住的問題**：
  - 於 `src/quota-monitor-main.js` 實作安全掛鉤宿主 `wcvZOrderController.isElevationBlocked`（`setQuotaOverlayOpen`）與 IPC `agy-quota-bar:set-overlay-open`，並於 `src/installer.js` Preload 暴露 `window.agyQuotaMonitor.setOverlayOpen`。
  - 當小工具下拉面板或詳細統計視窗開啟時，自動透過 `reconcileWindow` 將右側瀏覽器 `WebContentsView` 與事件攔截層降回 `hubView` 下層（不破壞宿主自身 `windowPortalOpen` 狀態），確保小工具永遠浮於最上層且點擊／捲動完全暢通；關閉或頁面卸載時即時還原。
- 備份 `v1.4.0` 原檔至 `backups/v1.4.0/`；擴充 `test/quota-monitor.test.js` 至 13 項單元測試並全數通過。

## `v1.4.0` — 2026-12-14
### Fixed
- **徹底解決更新後「詳細資料」紀錄消失／縮水問題並找回全部 209 個歷史對話**：
  - 查明根因：(1) Antigravity 的 `GetAllCascadeTrajectories` 僅回傳最近約 50 筆對話，舊版未將先前記錄的歷史快取合併回清單，導致較早對話隨時間與排程任務推送而從畫面消失；(2) 更新重啟冷啟動或點「重新整理」遇到空回傳時會將既有紀錄覆寫歸零，且服務尚未就緒時未先顯示既有快取；(3) 預設時間區間固定鎖死 `近 7 天` 且重啟即重置。
  - 新增純 JS 離線搶救與永久封存模組 `src/usage-recovery.js`（打包為 `dist/quota-monitor-usage-recovery.js`）：直接唯讀解碼 `~/.gemini/antigravity/conversation_summaries.db` 與 `conversations/*.db` 內之 `gen_metadata` Protobuf 紀錄（與即時 RPC 數值 100% 一致），並整合 `pricing_ledger_v1.json` 備援。
  - 實作**嚴格單調合併（Monotonic Merge）與雙重永久封存**：既有非零 Token／呼叫次數絕不被 0 或較小數值覆寫；寫入前自動建立 `.bak.json` 滾動備份並雙寫至 `%LOCALAPPDATA%\AntigravityQuotaBar\conv-usage-cache-v1.json` 與專案永久封存檔 `data/usage-history-archive.json`；每次執行一鍵修復／更新前皆自動先同步保護全部歷史紀錄。
  - 本機實機搶救完成：快取紀錄由 `50` 筆完整找回至 **`209` 個歷史對話**（含 `170` 個具 Token 消耗對話、累計 `11,470` 次呼叫、約 `2.126B` Token，涵蓋 `2026-10-30` 至今）。
### Changed
- **自動同步頻率調整為 `1 / 5 / 10 分`（保留 `僅手動`）**：更新 `src/quota-monitor-main.js` 與 `src/quota-monitor-renderer.js` 同步選項，並自動將舊版已存設定平順遷移（`3 分 → 1 分`、`15/30 分 → 10 分`）。
- **詳細資料視窗時間區間體驗優化**：持久化儲存使用者選擇的 `detailRange`（預設 `全部`），並在時間按鈕即時顯示各區間對話筆數（`今日 (N)`／`近 7 天 (N)`／`近 30 天 (N)`／`全部 (N)`）與頁尾永久封存統計；服務剛重啟尚未就緒時立即退回顯示完整本機封存歷史。
### Added
- 新增 CLI 指令 `node src/installer.js --recover-usage` 與 `npm.cmd run recover-usage`，可隨時單獨離線搶救並同步雙重封存檔；`--status` 同步顯示永久封存對話總數。
- 備份 `v1.3.0` 原檔至 `backups/v1.3.0/`；擴充 `test/quota-monitor.test.js` 至 11 項單元測試並全數通過。

## `v1.3.0` — 2026-12-14
### Changed
- **已釘選配額池永遠置頂顯示**：調整 `src/quota-monitor-renderer.js` 中 `renderPanel()` 的卡片排序，將使用者已釘選（`📌 已釘選`）的配額池固定排於最上方第 1 張卡片；未釘選時則將目前顯示池置頂。
- **省量建議嚴格鎖定 Antigravity 現行版本可用模型與支援強度**：
  - 升級 `src/model-advisor.js`，接收來自現行 `GetUserStatus` 的即時可用模型與支援思考強度清單（`state.snapshot.models`），自動過濾無權限與已下架舊模型（例如 `v2.40.0` 已無 `Gemini 3.8 Flash`，改動態推薦現行可用的 `Gemini 4 Carbon (Low/Medium/High)`、`Gemini 4 Hydrogen (Low/Medium/High)`、`Gemini 4 Neon (Medium/High)` 與 `Claude Sonnet 5.5 (Medium/High)` 等），並保證推薦強度符合各模型實際支援檔位。
  - 對過往曾使用已下架舊經濟模型的歷史對話，標示原本配置精省並提示現行版本對應替代模型；同步在建議分頁顯示現行可用模型列表。
### Added
- 順手於 `l10n/dicts_tw/page_v238_additions.json` 補齊模型選擇器底部 2 條繁中詞條（`Higher limits on AI Ultra`、`Upgrade to AI Ultra`）。
- 備份 `v1.2.0` 原檔至 `backups/v1.2.0/`；更新 `test/quota-monitor.test.js` 驗證現行 `v2.40.0` 清單零下架模型推薦。

## `v1.2.0` — 2026-12-13
### Fixed
- **修正 Antigravity `v2.40.0` 更新後右上角膠囊右側被遮擋／截斷問題**：
  - 查明 `v2.40.0` 新增實心背景 `window-controls-reserve` 與 `right-cluster`（由 `ResizeObserver` 即時維護 `--right-cluster-width`），舊版在無 `toggle-aux-sidebar` 時落回 `appendChild` 至具 `overflow-hidden` 之 `@container/titlebar` 尾端導致右側遭蓋住切平。
  - 重寫 `src/quota-monitor-renderer.js` 的 `findBestMountTarget()`：優先掛載於 `right-cluster` 內部（`toggle-aux-sidebar` 或 `window-controls-reserve` 左側，自動觸發宿主擴展 `--right-cluster-width` 讓出空間），次選 `[data-testid="pane-titlebar-toolbar"]` 內側安全區，保底 `fixed` 模式動態量測右上角最左佔位邊界＋`12px` 留白。
  - 優化 `src/quota-parser.js` 與膠囊文字顯示：將 `Gemini Models` 精簡為 `Gemini`，並在 `detailed` 模式下消除 `91% 5h 91%` 重複百分比問題。
### Added
- **新增「💡 模型省量建議」功能（依過往用量建議改用模型與思考強度 Low / Medium / High / XHigh）**：
  - 新增純本機零配額消耗模組 `src/model-advisor.js`（打包為 `dist/quota-monitor-advisor.js`），依每個對話的實際呼叫次數、平均單次輸出 Token、平均思考 Token、思考占比、單次上下文大小與任務類型，精準判斷可降級之對話（建議改用 `Gemini 3.8 Flash (High/Medium)` 或同模型降至 `Medium / High`），並保留真正高難度推理任務（標註「配置合理」不誤降），另對單次脈絡超過 `110K` 之超長對話提供 `/compact` 瘦身提醒。
  - 於詳細用量統計視窗新增「💡 模型省量建議」第 3 分頁（含總節省潛力橫幅、個人化配額策略、高省量優先排序卡片與完整數據依據），並於「💬 每個對話明細」卡片內嵌精簡建議提示。
- **補齊 `v2.40.0` 新增台灣繁中詞條**：於 `l10n/dicts_tw/page_v238_additions.json` 增補 34 條 `v2.40.0` 新介面詞條（涵蓋引導式模型選擇、電腦操作、備用重置次數庫、5 小時用量上限與語音聽寫提示等）。
- 備份 `v1.1.0` 檔案至 `backups/v1.1.0/` 並備份 `v2.40.0` 官方原版 `app.asar`；擴充 `test/quota-monitor.test.js` 至 9 項測試並全數通過。

## `v1.1.0` — 2026-12-07
### Added
- **詳細對話用量統計視窗（面板左上角「詳細資料」按鈕）**：
  - 新增 `src/conversation-usage.js`（打包為 `dist/quota-monitor-usage.js`），於點擊面板左上角「詳細資料」按鈕時按需唯讀呼叫本機 `GetAllCascadeTrajectories` 與 `GetCascadeTrajectoryGeneratorMetadata (includeMessages: false)`，平時 0 背景掃描、0 模型配額消耗。
  - 實作增量磁碟快取（`%LOCALAPPDATA%\AntigravityQuotaBar\conv-usage-cache-v1.json`），以對話 `stepCount + lastModifiedTime` 比對指紋，歷史未變動對話秒讀快取不重查。
  - 升級 `src/quota-monitor-renderer.js`，於下拉面板左上角新增醒目「詳細資料」按鈕；點開後顯示置中毛玻璃統計視窗，含 4 張 KPI 卡片（總 Token、估算等效 USD/TWD 費用、對話與呼叫數、快取命中省量）、時間區間快選（今日／近 7 天／近 30 天／全部）、排序與搜尋、「每個對話明細（點擊可展開各模型耗量）」及「依模型統計」雙分頁。
- **全面補齊 Antigravity `v2.38.0` 繁體中文化漏譯**：
  - 離線掃描 `v2.38.0` 完整前端 bundle 與所有 Settings 註冊項目，新增 `l10n/dicts_tw/page_v238_additions.json`（236 條台灣繁體中文詞條）與 `l10n/rules/runtime_rules.json` 新增 20 條通過 `rules_schema.js` 安全驗證之動態規則。
  - 完整涵蓋「環境（網路機密／環境變數／新增與刪除彈窗）」、「API 金鑰（Gemini API Key）」、「備用重置次數（Banked Resets）」、「網站存取權限與瀏覽器檔案下載」、「Chrome 設定檔與 Cookie 匯入」、「電腦操作應用程式權限」、「工作區信任與受限模式」、「隱藏姓名與電子郵件」、「節慶點綴效果」、「對話討論串」、「Git Worktree 分支」與「語音通話回饋」。
- 備份 `v1.0.0` 受影響檔案至 `backups/v1.0.0/`，擴充 `test/quota-monitor.test.js` 至 7 項測試並通過完整 `v2.38.0` 隔離乾跑驗證。

## `v1.0.0` — 2026-12-07
### Added
- 建立獨立專案 `AntigravityQuotaBar/`，支援 Antigravity `v2.38.0` 及後續 2.x 版本。
- 新增 `src/asar-utils.js`：零外部相依 ASAR 解析、檔案新增／修改與 `SHA-256` 區塊完整性計算引擎。
- 新增 `src/quota-parser.js`：純函式配額解析器，支援 `GetUserStatus` 與 `RetrieveUserQuotaSummary`、多視窗（`5h` / `7d`）、同模型多檔位折疊（`Low`/`High`/`XHigh`）、精準區分 `0% 已耗盡` 與 `無權限`、繁中重置時間倒數格式化與目前模型配對。
- 新增 `src/quota-monitor-main.js`：Electron 主行程唯讀監控模組，直接讀取同行程 `authBootstrap` 進行 `127.0.0.1` 唯讀 RPC，內建 `15 秒` 快取、`3 秒` 手動冷卻與併發合併，保證 0 模型用量消耗。
- 新增 `src/quota-monitor-renderer.js`：Shadow DOM 隔離的右上角工具列膠囊與下拉詳細面板，支援被動監聽＋低頻唯讀同步、自動偵測目前模型、釘選配額池、自動更新頻率切換（僅手動/3分/5分/15分）與深淺色主題自適應。
- 整合 `l10n/` 台灣繁體中文化引擎與完整 6 大繁中字典，加入 `#agy-quota-bar-host` DOM 隔離。
- 新增 `src/installer.js`、`點兩下修復中文化與用量監控.bat`、`點兩下還原官方英文原版.bat`、`src/create-shortcut.ps1` 與高畫質專屬圖示 `assets/agy-quota-repair.ico`，並建立桌面一鍵修復捷徑 `Antigravity 用量監控與中文化修復.lnk`。
- 新增 `test/quota-monitor.test.js`（5 項核心單元測試）並完成 `v2.38.0` 隔離乾跑端對端驗證。
