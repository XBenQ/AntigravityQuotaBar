# PROJECT_HISTORY — Antigravity 右上角零耗費模型用量監控 ＋ 繁體中文化修復工具 (`AntigravityQuotaBar`)

## 1. 專案總覽與環境資訊 (Project Overview & Environment)
- **專案目標**：打造輕量、透明、零配額消耗的 Antigravity 專屬工具，提供「雙向智慧模型與思考強度建議（升檔提質／省量降檔／跨模型分流＋一鍵切換送出）」、「右上角工具列即時剩餘配額與個人 Gemini API 金鑰（BYOK）費用監控（唯讀零耗費）」、「背景預載秒開詳細用量與每對話配額 `%` 扣減追蹤」、「完整台灣繁體中文化」及「桌面一鍵修復捷徑（官方更新後點兩下即可修復）」。
- **專案位置**：`e:\Google雲端硬碟\Ben\Antigravity project\AI\AntigravityQuotaBar`
- **公開 GitHub 儲存庫**：`https://github.com/XBenQ/AntigravityQuotaBar`（遠端 `main` 目前為 Commit `497b41ab`、最新公開 Release 為 `v1.7.0`；本機已推進至 `v1.8.1`）
- **技術棧**：Node.js (`v24.14.1`)、零外部 npm 依賴、原生 ASAR 讀寫與 SHA-256 校驗、Electron Main/Preload IPC、Shadow DOM Web Component、Windows Batch + PowerShell GDI+ ICO 產生器。
- **目標宿主環境**：
  - Antigravity 安裝路徑：`C:\Users\User\AppData\Local\Programs\Antigravity\resources\app.asar`
  - 目前宿主版本：`v2.41.1`（已實機套用 `AntigravityQuotaBar v1.8.0`，現行 `app.asar` `SHA-256`：`d814b50a03f5e9fa...`；已備份乾淨官方原版 `app.asar.official_v2.38.0.bak`、`v2.39.0`、`v2.40.0`、`v2.41.1`）
  - 本機使用者偏好與備份路徑：`%LOCALAPPDATA%\AntigravityQuotaBar\`（含 `prefs.json`、`conv-usage-cache-v1.json`、`conv-usage-cache-v1.bak.json`、`quota-ledger-v1.json`、`archive-config.json`、`agy-quota-repair.ico`、`backups/`）
  - 專案永久封存路徑：`AntigravityQuotaBar\data\usage-history-archive.json`（`235` 個歷史對話、累計 `2.27B` Token）與 `AntigravityQuotaBar\data\quota-ledger-archive.json`（`4` 個已追蹤對話之配額 `%` 扣減帳本），隨雲端同步且更新絕不清空
  - 最新分享包路徑：`AntigravityQuotaBar\release\AntigravityQuotaBar_v1.8.1_分享包.zip`（`1.25 MB`）
  - 桌面一鍵修復捷徑：`C:\Users\User\Desktop\Antigravity 用量監控與中文化修復.lnk`
- **常用指令**：
  - `npm.cmd run check`：檢查全專案腳本語法（9/9）
  - `npm.cmd test`：執行單元測試（`node --test test/quota-monitor.test.js`，21/21）
  - `npm.cmd run recover-usage`：離線搶救全部 SQLite 歷史紀錄並同步雙重永久封存
  - `npm.cmd run status`：唯讀檢查目前 Antigravity 補丁與封存狀態
  - `npm.cmd run dry-run`：在隔離暫存區模擬完整修復與 `vm.Script` 驗證（不動真實檔案）
  - `npm.cmd run repair` / `npm.cmd run restore`：實機修復或還原官方英文原版
  - `npm.cmd run pack-share`：打包乾淨的可分享 `.zip`（自動排除 `data/`、`backups/` 與 `logs/`）

---

## 2. 當前進度與狀態快照 (Current Status Snapshot)
- **目前版本**：`v1.8.1`（最後更新：`2026-12-18 00:18 +08:00`）
- **最新狀態補充**：已完成 `v1.8.1` 修復並通過 `9/9` 語法與 `21/21` 單元測試，待使用者雙擊 `點兩下修復中文化與用量監控.bat` 套用至本機 Antigravity `v2.41.1` 實機驗證。
- **當前狀態**：**`v1.8.0` 已於 `2026-12-17 23:52` 實機套用至本機 Antigravity `v2.41.1` 並正常運作中**（`app.asar` `SHA-256`：`d814b50a03f5e9fa...`，台灣繁體中文化與右上角用量監控皆已啟用，永久封存 `235` 個歷史對話／累計 `2.27B` Token 與 `4` 個對話配額 `%` 扣減紀錄，無舊版 ContextMeter 或衝突背景排程）。`v1.8.0` 完整實作個人 Gemini API 金鑰（BYOK）即時用量與估算費用整合（右上角 `🔑 API $X.XX 今日` 膠囊、下拉面板頂部專屬三欄 KPI 卡片、以及「設定 > 模型與用量」API 金鑰區塊正下方 Shadow DOM 內嵌即時卡片，附 AI Studio／GCP 帳單直開與自訂起算點），9/9 語法檢查、20/20 單元測試全數通過並已產出 `AntigravityQuotaBar_v1.8.0_分享包.zip`。目前 `README.md`、`使用說明書_請先看我.txt` 與公開 GitHub（`XBenQ/AntigravityQuotaBar` `main` Commit `497b41ab` / `v1.7.0` Release）尚停留在 `v1.7.0`，待實機體驗確認後決定是否同步更新說明文件並發佈 GitHub `v1.8.0` Release。

---

## 3. 無縫交接指南與下一步待辦 (Handover Guide & Next Steps)
- **進行中任務（In-Progress）**：無（`v1.8.0` 已完成實機套用與全數測試驗證，處於穩定運作檢查點）。
- **下一步行動（Next Actions）**：
  1. 實機驗收並確認 `v1.8.0` 的個人 Gemini API 金鑰（BYOK）功能體驗是否符合需求：(a) 右上角膠囊自動切換為 `🔑 API $X.XX 今日`；(b) 下拉面板頂部顯示「Gemini API 金鑰用量」三欄 KPI 卡片與 AI Studio／GCP 帳單捷徑；(c)「設定 > 模型與用量」API 金鑰區塊正下方正常內嵌即時用量卡片與自訂起算點。
  2. 實機確認無須微調後，同步更新 `README.md`、`使用說明書_請先看我.txt`（視需要補拍 `v1.8.0` BYOK 實機截圖），重新打包 `release/AntigravityQuotaBar_v1.8.0_分享包.zip`，並透過 `gh.exe` 推送至公開 GitHub `XBenQ/AntigravityQuotaBar` `main` 及發佈 `v1.8.0` Release。
  3. （可選整理）資料夾內殘留早期 Google 雲端硬碟同步衝突檔 `PROJECT_HISTORY (1).md`（內容停留在 `v1.1.0`），若要清理須先經使用者確認後再刪除。
- **已知問題與注意事項（Known Issues & Decisions）**：
  - **嚴禁在 Antigravity 自身對話內直接 kill `Antigravity.exe` 或覆寫運行中的 `app.asar`**。
  - 零耗費原則：`src/quota-monitor-main.js` 嚴格僅呼叫本機回環唯讀狀態端點 `GetUserStatus` 與 `RetrieveUserQuotaSummary`，並搭配 `quota-monitor-renderer.js` 被動攔截前端回應，絕不可引入任何會送出提示詞或消耗模型配額的探測邏輯。
  - `src/create-shortcut.ps1` 必須維持 UTF-8 with BOM 儲存（Windows PowerShell 5.1 讀取中文必要條件）；`.bat` 檔案須維持 UTF-8 without BOM + CRLF，且 `if (...)` 區塊內嚴禁出現未跳脫的半形 `)`。
  - 桌面捷徑圖示刻意同步一份至 `%LOCALAPPDATA%\AntigravityQuotaBar\agy-quota-repair.ico`，避免 Google 雲端硬碟剛開機掛載較慢時捷徑圖示變白紙。
  - 本機環境未安裝 `git.exe`，推送程式碼與發佈 Release 至 GitHub `XBenQ/AntigravityQuotaBar` 須透過 `C:\Program Files\GitHub CLI\gh.exe`（已登入 `XBenQ`）搭配 GitHub Git Data API 執行。

---

## 4. 檔案與模組索引 (Key Files & Modules Index)
- `src/asar-utils.js`：零相依 ASAR 讀寫、新增／修改檔案與 `SHA-256` 完整性計算引擎。
- `src/quota-parser.js`：純函式配額解析與格式化模組（支援雙視窗 `5h`/`7d`、多檔位摺疊、已耗盡 vs 無權限判定、目前模型匹配、精簡 `Gemini Models` 與防重複視窗摘要）。
- `src/model-advisor.js`：純本機零配額消耗之「雙向智慧模型與思考強度（`Low`/`Medium`/`High`/`XHigh`）適配建議引擎」（支援複雜任務升檔、跨模型強項／低配額池分流與輕量任務降檔，最多產出 3 個現行可用選項；打包為 `dist/quota-monitor-advisor.js`）。
- `src/usage-recovery.js`：純 JS Protobuf／SQLite 離線歷史搶救、`.db` 檔案 `dbMtimeMs` 增量跳過、嚴格單調合併防歸零與雙重永久封存模組（打包為 `dist/quota-monitor-usage-recovery.js`，亦可執行 `npm.cmd run recover-usage`）。
- `src/quota-ledger.js`：零配額消耗之每對話「模型配額從幾%被扣到幾%」追蹤帳本與智慧分段串接模組（打包為 `dist/quota-monitor-ledger.js`）。
- `src/conversation-usage.js`：背景預載＋增量快取對話用量收集、背景子代理歸併（`rollupSubagentsIntoParents`）、全量封存合併，以及 `summarizeApiKeyUsage()` 個人 Gemini API 金鑰（BYOK）今日／本月／自訂起算點 Token 與 USD/TWD 費用統計模組。
- `src/quota-monitor-main.js`：注入至 `dist/quota-monitor-main.js` 的 Electron 主行程唯讀監控、20 秒用量記憶體預熱快取、`wcvZOrderController` 瀏覽器圖層保護、BYOK 偏好管理與白名單外連 IPC（`agy-quota-bar:open-external`）模組。
- `src/quota-monitor-renderer.js`：注入至主視窗的 Shadow DOM 右上角膠囊（支援訂閱配額與 `🔑 API $X.XX 今日` 自動切換）、下拉面板（釘選置頂＋BYOK 卡片）、設定頁原生 API 金鑰區塊內嵌卡片、背景預載 0 毫秒秒開詳細統計視窗，以及 Capture 階段 DOM 送出前多選項智慧建議與自動切換送出視窗。
- `src/installer.js`：一鍵修復／還原／狀態檢查／乾跑驗證主程式（`v1.8.0`）。
- `src/create-shortcut.ps1`：GDI+ 多尺寸 `.ico` 圖示產生與桌面捷徑建立腳本（UTF-8 with BOM）。
- `src/package-share.ps1`：乾淨分享包打包腳本（`npm.cmd run pack-share`，自動排除個人 `data/`、`backups/` 與 `last_run.log`）。
- `data/usage-history-archive.json`、`data/quota-ledger-archive.json`：專案層級永久歷史對話用量（`235` 對話）與配額 `%` 扣減帳本雙重封存檔（與 `%LOCALAPPDATA%\AntigravityQuotaBar\` 雙重同步，更新或重裝絕不遺失）。
- `l10n/`（含 `l10n/dicts_tw/page_v238_additions.json` 與 `l10n/rules/runtime_rules.json`）：自包含的台灣繁體中文化引擎、完整繁中字典與動態規則（已加入 `#agy-quota-bar-host` DOM 隔離）。
- `test/quota-monitor.test.js`：核心單元測試套件（20 項測試，涵蓋配額解析、零耗費節流、SQLite `mtime` 跳過、配額 `%` 帳本、雙向智慧模型建議、BYOK API 用量統計與偏好防呆等）。
- `README.md`、`AI_INSTALL_GUIDE.md`、`使用說明書_請先看我.txt`、`CHANGELOG.md`、`LICENSE`、`THIRD_PARTY_NOTICES.md`：公開開源文件、AI 一鍵安裝提示詞、手動使用說明與完整版本變更紀錄。
- `assets/screenshots/01-quota-panel.png`～`03-pre-send-gate.png`：`2x` 高畫質實機介面截圖。
- `release/AntigravityQuotaBar_v1.8.0_分享包.zip`（含歷代 `v1.5.0`～`v1.7.0` 分享包）：可直接提供給朋友安裝的乾淨壓縮包。
- `backups/`：歷史版本原始碼備份（`v1.0.0`～`v1.7.0`、`v1.7.0_docs_bak`）與官方乾淨英文原版 `app.asar.official_v2.38.0`～`v2.41.1.bak`。
- `點兩下修復中文化與用量監控.bat`、`點兩下建立桌面捷徑.bat`、`點兩下還原官方英文原版.bat`：Windows 一鍵修復／建立捷徑／還原入口。

---

## 5. 詳細變更歷程 (Chronological History Log)

### `v1.8.1` — 2026-12-18 00:18 (+08:00)
- **變更類型**：`Fixed`
- **受影響檔案**：`backups/v1.8.0/*`、`src/model-advisor.js`、`src/quota-monitor-renderer.js`、`test/quota-monitor.test.js`、`package.json`、`CHANGELOG.md`、`release/AntigravityQuotaBar_v1.8.1_分享包.zip`、`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：備份 `v1.8.0` 後修復兩項實機問題：(1) `quota-monitor-renderer.js` 擴充 `detectByokApiKeyStateFromDom()` 與 `findSettingsApiKeyCardContainer()` 偵測詞條（`Gemini 平台 API`、`已儲存／管理／顯示／隱藏／刪除 API 金鑰`、`AIza...`）、改為僅在設定頁明確未設定且輸入框全空時才重設為 `false`、新增 `MutationObserver` 與模型觸發鈕掃描，並新增「Gemini 訂閱池全數 `0%` 耗盡仍送出 Gemini 對話時自動判定為 BYOK API 模式」；(2) 放寬 `detectActiveModelSpecFromDom()` 支援 `Gemini 2.x/3.x/4.x Pro/Flash` 與 `GPT-OSS`，`runDomPreSendCheck()` 退回 `activeModelHint` 並傳入 `apiMode`；`model-advisor.js` 在 `apiMode: true` 時忽略訂閱配額 `0%` 過濾、略過跨池配額警告並改用 API 省費標籤，同時補齊 `Tier >= 3` `Medium`/`Standard` 輕量任務省費降檔建議。
- **測試與驗證結果**：`npm.cmd run check`（9/9 通過）與 `npm.cmd test`（21/21 通過，`143.5 ms`）全數通過。

### `v1.8.0`（實機套用狀態確認與專案進度同步檢查點） — 2026-12-17 23:55 (+08:00)
- **變更類型**：`Changed`
- **受影響檔案**：`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：執行唯讀實機巡檢並同步雙層專案歷程：確認使用者已於 `2026-12-17 23:52:37` 成功將 `v1.8.0` 實機套用至本機 Antigravity `v2.41.1`（`app.asar` `SHA-256`：`d814b50a03f5e9fa...`，繁體中文化與右上角監控皆啟用，永久封存 `235` 個歷史對話／`2.27B` Token 與 `4` 個對話配額 `%` 扣減紀錄）；全面補齊第 1 節環境資訊與第 4 節模組索引（補入 `quota-ledger.js`、`package-share.ps1`、GitHub 資訊、`release/`、`assets/screenshots/` 與全部官方 ASAR 備份），並明確標註 `README.md`、`使用說明書_請先看我.txt` 與公開 GitHub（`v1.7.0` / Commit `497b41ab`）待實機驗收後再行同步發佈 `v1.8.0`。
- **測試與驗證結果**：`npm.cmd run status`、`npm.cmd run check`（9/9 通過）與 `npm.cmd test`（20/20 通過，`134.2 ms`）全數綠燈。

### `v1.8.0` — 2026-12-17 23:48 (+08:00)
- **變更類型**：`Added` / `Changed`
- **受影響檔案**：`backups/v1.7.0/*`、`src/conversation-usage.js`、`src/quota-monitor-main.js`、`src/quota-monitor-renderer.js`、`src/installer.js`、`test/quota-monitor.test.js`、`package.json`、`CHANGELOG.md`、`release/AntigravityQuotaBar_v1.8.0_分享包.zip`、`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：備份 `v1.7.0` 後升級至 `v1.8.0`，新增個人 Gemini API 金鑰（BYOK）即時用量與估算費用整合：(1) `conversation-usage.js` 新增 `summarizeApiKeyUsage()` 精準統計 Gemini 系列模型的今日／本月／自訂起算日起 Token、快取命中率與 USD/TWD 估算費用；(2) `quota-monitor-main.js` 與 `installer.js` 新增 `apiKeyMode`／`apiBadgeMetric`／`apiKeyDetected`／`apiBillingStartMs` 偏好及白名單外部連結 IPC（`agy-quota-bar:open-external`）；(3) `quota-monitor-renderer.js` 自動偵測 BYOK 狀態，同步支援右上角 `🔑 API $X.XX 今日` 膠囊、下拉面板頂部 API 用量卡片與「設定 > 模型與用量」API 金鑰區塊正下方 Shadow DOM 即時用量卡片（附 AI Studio／GCP 帳單直開與自訂起算點）。
- **測試與驗證結果**：`npm.cmd run check`（9/9）、`npm.cmd test`（20/20）、無頭瀏覽器 BYOK E2E 實測（`pillClass="pill api-mode"`, `pillText="🔑API$0.35今日"`, `hasSettingsCard=true`, `settingsHasCost=true`, `settingsHasMonth=true`, `panelHasApiCard=true`, `panelHasSuffix=true`）與 `npm.cmd run dry-run`（對 `v2.41.1` 通過）全數通過。

### `v1.7.0`（首頁與說明書主打亮點調整） — 2026-12-17 18:08 (+08:00)
- **變更類型**：`Changed`
- **受影響檔案**：`backups/v1.7.0_docs_bak/*`、`README.md`、`使用說明書_請先看我.txt`、`package.json`、`release/AntigravityQuotaBar_v1.7.0_分享包.zip`、`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：將「🌟 雙向智慧模型建議（升檔提質／省量降檔／跨模型分流＋一鍵切換送出）」移至 `README.md` 最開頭新增主打亮點專區（含三大情境對照表與首張 `2x` 實機截圖，並排為核心功能第 1 項）、`使用說明書_請先看我.txt` 首條特色與第 1 項功能說明，同步更新 `package.json` 與 GitHub 儲存庫 About 簡介、重包 `v1.7.0` 分享包並推送更新至 GitHub `main` 與 `v1.7.0` Release。
- **測試與驗證結果**：`npm.cmd run pack-share` 與 GitHub `main` / Release 同步驗證全數通過。

### `v1.7.0` — 2026-12-17 17:16 (+08:00)
- **變更類型**：`Changed` / `Added`
- **受影響檔案**：`backups/v1.6.0/*`、`src/model-advisor.js`、`src/usage-recovery.js`、`src/conversation-usage.js`、`src/quota-monitor-main.js`、`src/quota-monitor-renderer.js`、`src/installer.js`、`test/quota-monitor.test.js`、`assets/screenshots/03-pre-send-gate.png`、`package.json`、`CHANGELOG.md`、`README.md`、`使用說明書_請先看我.txt`、`release/AntigravityQuotaBar_v1.7.0_分享包.zip`、`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：備份 `v1.6.0` 後升級至 `v1.7.0`：(1) 將模型建議引擎與送出前攔截視窗升級為「雙向智慧模型與思考強度適配建議」，涵蓋品質升檔（`upgrade`）、跨模型強項適配與低配額池分流（`cross_model`）及省量降檔（`downgrade`），一次提供最多 3 個現行可用方案按鈕（自動排除無權限與 `0%` 已耗盡模型）支援一鍵切換宿主選單並送出，同時升級詳細視窗第 3 分頁為雙向「💡 智慧模型建議」；(2) 新增 `SQLite` 檔案 `dbMtimeMs` 增量跳過與主行程 20 秒記憶體預熱快取，並使前端隨 `1 / 5 / 10 分` 自動同步頻率、啟動與回合完成後於背景靜默預先載入明細（純唯讀・零配額消耗），點開「詳細資料」即 0 毫秒秒開免等待；(3) 更新 `03-pre-send-gate.png` `2x` 截圖、產出 `AntigravityQuotaBar_v1.7.0_分享包.zip` 並同步發佈至 GitHub `XBenQ/AntigravityQuotaBar` `v1.7.0` Release。
- **測試與驗證結果**：`npm.cmd run check`（9/9）、`npm.cmd test`（18/18）、無頭瀏覽器 E2E 實測（背景預載秒開 `beforeCalls=1, afterCalls=1, hasLoadingPlaceholder=false`；多選項跨模型點選第 2 備選自動切換 `Claude Sonnet 5.5 High` 並送出 `sendCount=1`）與 `node src/installer.js --dry-run`（對 `v2.41.1` 通過）全數通過。

### `v1.6.0` — 2026-12-16 20:20 (+08:00)
- **變更類型**：`Added` / `Fixed`
- **受影響檔案**：`backups/v1.5.0/*`、`src/quota-ledger.js`、`src/quota-monitor-main.js`、`src/conversation-usage.js`、`src/quota-monitor-renderer.js`、`src/installer.js`、`test/quota-monitor.test.js`、`assets/screenshots/02-detail-usage.png`、`package.json`、`CHANGELOG.md`、`README.md`、`使用說明書_請先看我.txt`、`release/AntigravityQuotaBar_v1.6.0_分享包.zip`、`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：備份 `v1.5.0` 後升級至 `v1.6.0`：(1) 新增 `src/quota-ledger.js`（打包為 `dist/quota-monitor-ledger.js`）與 `agy-quota-bar:notify-turn-activity` IPC，零額度消耗自動追蹤每個對話讓 `5h / 7d` 模型配額從幾%被扣到幾%，雙重永久封存於 `%LOCALAPPDATA%` 與 `data/quota-ledger-archive.json` 並呈現於詳細資料卡片與展開分段明細；(2) 徹底修復「送出前省量檢查」因前端二進位 Protobuf 傳輸而不觸發的問題，改採 Capture 階段 DOM 送出攔截（`Enter` ＋ `send-button`）搭配解析 `[data-testid="model-selector-trigger"]` 完整模型＋檔位，並透過 `switchHostModelViaDom()` 自動操作原生模型選單切換後送出；(3) 將 `README.md` 與 `AI_INSTALL_GUIDE.md` 的 `Node.js v20+` 前置檢查直接整合進 AI 一鍵安裝提示詞（若未安裝由 AI 透過 `winget` 自動補裝），同步更新 GitHub `main`（Commit `2770ae88`）與 `v1.6.0` Release。
- **測試與驗證結果**：`npm.cmd run check`（9/9）、`npm.cmd test`（16/16）、無頭瀏覽器 DOM 送出攔截與自動切換模型 E2E 實測（`sendCountAfterIntercept=0` → `sentModel=Gemini 4 Carbon Medium`, `sendCount=1`）與 `node src/installer.js --dry-run`（對 `v2.41.1` 通過，真實 `app.asar` `SHA-256` 未變）全數通過。

### `v1.5.0`（分享包與 GitHub AI 安裝指南補齊） — 2026-12-16 15:52 (+08:00)
- **變更類型**：`Added`
- **受影響檔案**：`.gitignore`、`AI_INSTALL_GUIDE.md`、`LICENSE`、`README.md`、`src/package-share.ps1`、`點兩下建立桌面捷徑.bat`、`使用說明書_請先看我.txt`、`package.json`、`release/AntigravityQuotaBar_v1.5.0_分享包.zip`、`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：升級 `README.md` 為完整開源專案首頁並補齊 `LICENSE` (MIT)、`.gitignore`、`AI_INSTALL_GUIDE.md`、`使用說明書_請先看我.txt`、`點兩下建立桌面捷徑.bat`、3 張 `2x` 高畫質實機介面截圖（`assets/screenshots/01~03`）與「Antigravity 更新後中文化消失 Recover 修復指南」；透過 `gh` CLI 與 Git Data API 推送至公開儲存庫 `https://github.com/XBenQ/AntigravityQuotaBar`（最新 Commit `870c4026`），並同步發佈／更新 `v1.5.0` Release（附 `AntigravityQuotaBar_v1.5.0_分享包.zip`）及專案 Topics。
- **測試與驗證結果**：`npm.cmd run pack-share`（0.59 MB、45 檔、0 筆隱私/備份洩漏）、`npm.cmd run check`（8/8）、`npm.cmd test`（15/15）與 GitHub Release/API 驗證全數通過。

### `v1.5.0` — 2026-12-14 22:20 (+08:00)
- **變更類型**：`Added`
- **受影響檔案**：`backups/v1.4.1/*`、`src/model-advisor.js`、`src/quota-monitor-renderer.js`、`src/quota-monitor-main.js`、`src/installer.js`、`test/quota-monitor.test.js`、`package.json`、`CHANGELOG.md`、`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：新增送出前省量檢查（見 CHANGELOG `v1.5.0`）。
- **測試與驗證結果**：`npm.cmd run check`（8/8）、`npm.cmd test`（15/15）、`node src/installer.js --dry-run` 通過且真實 `app.asar` SHA-256 未變。**待實機確認**：實際請求 body 是否為 JSON、模型 ID 欄位是否能被改寫（否則僅提示、需手動切換）。

### `v1.4.1` — 2026-12-14 19:16 (+08:00)
- **變更類型**：`Fixed` / `Changed`
- **受影響檔案**：`backups/v1.4.0/*`、`src/usage-recovery.js`、`src/conversation-usage.js`、`src/quota-monitor-main.js`、`src/quota-monitor-renderer.js`、`src/installer.js`、`data/usage-history-archive.json`、`test/quota-monitor.test.js`、`package.json`、`CHANGELOG.md`、`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：備份 `v1.4.0` 後升級至 `v1.4.1`：(1) 解析 `conversation_summaries.db` 的 `parent_conversation_id`、`nesting_depth`、`agent_name` 與 `preview`，新增 `rollupSubagentsIntoParents()` 將 39 個無標題背景子代理精準併回原本對話名稱（附 `含 N 個子代理` 標籤與展開明細），徹底消除 `對話 xxxxxxxx` 並保持總 Token 100% 守恆；(2) 於 `quota-monitor-main.js` 掛鉤宿主 `wcvZOrderController.isElevationBlocked` 與 `reconcileWindow`（經 `agy-quota-bar:set-overlay-open` IPC 同步），開啟下拉面板或詳細視窗時自動將右側瀏覽器 `WebContentsView` 與事件攔截層降回 `hubView` 下方，關閉後即時還原。
- **測試與驗證結果**：`npm.cmd run check`（8/8）、`npm.cmd test`（13/13）、`npm.cmd run recover-usage`＋歸併驗收（181 對話＋39 子代理、0 筆編號殘留、Token 守恆 `2,172,087,130`）與 `node src/installer.js --dry-run`（`v2.40.0` 隔離乾跑、真實 `app.asar` `SHA-256` 未變）全數通過。

### `v1.4.0` — 2026-12-14 10:23 (+08:00)
- **變更類型**：`Fixed` / `Added` / `Changed`
- **受影響檔案**：`backups/v1.3.0/*`、`src/usage-recovery.js`、`src/conversation-usage.js`、`src/quota-monitor-main.js`、`src/quota-monitor-renderer.js`、`src/installer.js`、`data/usage-history-archive.json`、`test/quota-monitor.test.js`、`package.json`、`CHANGELOG.md`、`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：備份 `v1.3.0` 後升級至 `v1.4.0`：新增 `src/usage-recovery.js` 直接唯讀解碼 `~/.gemini/antigravity/conversations/*.db` (`gen_metadata` Protobuf) 與 `conversation_summaries.db`、`pricing_ledger_v1.json`，成功搶救全部 `209` 個歷史對話（含 `170` 個有 Token 消耗紀錄、共 `11,470` 次呼叫、`2.126B` Token）並雙寫保存於 `%LOCALAPPDATA%\AntigravityQuotaBar\conv-usage-cache-v1.json`（附 `.bak.json`）與 `data/usage-history-archive.json`；升級 `src/conversation-usage.js` 永遠合併全量封存紀錄（突破 50 筆 RPC 截斷）、以嚴格單調合併防止冷啟動／重整覆寫歸零、RPC 未就緒時退回顯示封存紀錄；整合 `installer.js` 於每次更新修復前自動同步保護；將自動同步頻率調整為 `1 / 5 / 10 分`（保留 `僅手動` 與舊設定自動遷移）並持久化詳細視窗時間區間（預設 `全部` 並標註筆數）。
- **測試與驗證結果**：`npm.cmd run check`（8/8）、`npm.cmd test`（11/11）、`npm.cmd run recover-usage`（50 → 209 對話、2.126B Token 搶救驗證）與 `點兩下修復中文化與用量監控.bat --dry-run`（對 `v2.40.0` 隔離乾跑、真實 `app.asar` `SHA-256` 未變）全數通過。

### `v1.3.0` — 2026-12-14 10:15 (+08:00)
- **變更類型**：`Changed` / `Added`
- **受影響檔案**：`backups/v1.2.0/*`、`src/model-advisor.js`、`src/quota-monitor-renderer.js`、`src/quota-monitor-main.js`、`src/installer.js`、`l10n/dicts_tw/page_v238_additions.json`、`test/quota-monitor.test.js`、`package.json`、`CHANGELOG.md`、`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：備份 `v1.2.0` 後升級至 `v1.3.0`：下拉面板新增釘選置頂排序（已釘選之配額池永遠排於最上方，無釘選時由目前顯示池置頂）；升級 `src/model-advisor.js` 動態讀取 Antigravity 現行版本 `state.snapshot.models` 實際可用模型與支援思考強度清單，絕不推薦已下架模型（如舊版 `Gemini 3.8 Flash`）或無效檔位；增補模型選單底部 `Higher limits on AI Ultra` 與 `Upgrade to AI Ultra` 繁中翻譯。
- **測試與驗證結果**：`npm.cmd run check`（7/7）、`npm.cmd test`（9/9）、本機 48 對話對現行 `v2.40.0` 清單零下架模型推薦驗證與 `點兩下修復中文化與用量監控.bat --dry-run` 全數通過。

### `v1.2.0` — 2026-12-13 22:22 (+08:00)
- **變更類型**：`Fixed` / `Added` / `Changed`
- **受影響檔案**：`backups/v1.1.0/*`、`backups/app.asar.official_v2.40.0.bak`、`src/model-advisor.js`、`src/quota-parser.js`、`src/quota-monitor-main.js`、`src/quota-monitor-renderer.js`、`src/installer.js`、`l10n/dicts_tw/page_v238_additions.json`、`test/quota-monitor.test.js`、`package.json`、`CHANGELOG.md`、`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：備份 `v1.1.0` 與 `v2.40.0` 官方原檔後升級至 `v1.2.0`：重寫右上角掛載定位以完整相容 `v2.40.0` 的 `right-cluster` 與 `window-controls-reserve`（避免被實心保留區或 `overflow-hidden` 裁切），並精簡 `Gemini Models` 與消除詳細模式重複百分比；新增純本機零耗費「💡 模型省量建議」引擎（`src/model-advisor.js`），依各對話歷史呼叫次數、平均輸出／思考 Token 與脈絡大小提供建議改用模型與思考強度（`Low`/`Medium`/`High`/`XHigh`）及 `/compact` 提醒，整合為詳細視窗第 3 分頁與每對話卡片建議提示；另增補 34 條 `v2.40.0` 新繁中詞條。
- **測試與驗證結果**：`npm.cmd run check`（7/7）、`npm.cmd test`（9/9）與 `點兩下修復中文化與用量監控.bat --dry-run`（對本機 `v2.40.0` 完整隔離乾跑與 8 份 JS `vm.Script` 驗證）全數通過，現行 `app.asar` `SHA-256` 未更動。

### `v1.1.0` — 2026-12-07 03:25 (+08:00)
- **變更類型**：`Added` / `Changed`
- **受影響檔案**：`backups/v1.0.0/*`、`l10n/dicts_tw/page_v238_additions.json`、`l10n/rules/runtime_rules.json`、`src/conversation-usage.js`、`src/quota-monitor-main.js`、`src/quota-monitor-renderer.js`、`src/installer.js`、`test/quota-monitor.test.js`、`package.json`、`CHANGELOG.md`、`PROJECT_HISTORY.md`、`../PROJECT_HISTORY.md`
- **具體變更內容**：備份 `v1.0.0` 後，全面離線掃描 Antigravity `v2.38.0` 前端 bundle 與全部 Settings 項目，補齊 236 條繁體中文詞條與 20 條安全動態規則（涵蓋環境／網路機密／環境變數、Gemini API Key、備用重置次數、網站權限、Chrome 設定檔、電腦操作權限、工作區信任受限模式、討論串與 Git Worktree 等）；新增按需唯讀對話用量統計模組 `src/conversation-usage.js`（增量磁碟快取＋0 模型配額消耗）並在用量監控面板左上角加入「詳細資料」按鈕，點開可檢視每個對話花費的 Token、呼叫次數、快取命中率、模型拆解與估算等效 USD/TWD 費用。
- **測試與驗證結果**：`npm.cmd run check`（6/6）、`npm.cmd test`（7/7）、`點兩下修復中文化與用量監控.bat --dry-run` 與打包產出 `preload.js` 詞條／IPC 抽檢（9/9）全數通過。

### `v1.0.0` — 2026-12-07 03:12 (+08:00)
- **變更類型**：`Added`
- **受影響檔案**：`AntigravityQuotaBar/**/*`、`C:\Users\User\Desktop\Antigravity 用量監控與中文化修復.lnk`、`%LOCALAPPDATA%\AntigravityQuotaBar\agy-quota-repair.ico`、`../PROJECT_HISTORY.md`
- **具體變更內容**：建立隔離子專案 `AntigravityQuotaBar/`，備份現行 Antigravity `v2.38.0` 官方原版 `app.asar`；自主實作零外部相依 ASAR 讀寫引擎、純函式配額解析器、Electron 主行程零配額消耗唯讀監控模組（`authBootstrap` 回環直連 `GetUserStatus` / `RetrieveUserQuotaSummary`＋15 秒快取＋3 秒冷卻）、Shadow DOM 右上角工具列 UI（被動攔截前端回應＋低頻/按需唯讀同步＋自動追蹤目前模型＋繁中詳細面板）；整合自包含台灣繁體中文化引擎與 DOM 隔離；製作高畫質專屬 `.ico`（修正 GDI+ 漸層折返瑕疵並目視驗收通過）與桌面一鍵修復捷徑。
- **測試與驗證結果**：
  - `npm.cmd run check`：5 個核心模組全數通過。
  - `npm.cmd test`：5/5 單元測試全數通過（含多視窗、摺疊檔位、已耗盡/無權限判定、15 秒快取與 3 秒冷卻零耗費驗證、注入冪等性）。
  - `點兩下修復中文化與用量監控.bat --help` 與 `--dry-run`：通過（exit code `0`，於隔離暫存區完整完成 `v2.38.0` 繁體中文化 20+ 模組＋用量監控 3 模組注入＋10 項標記與 6 份 `vm.Script` 語法驗證，且真實 `app.asar` `SHA-256` 驗證未變）。
