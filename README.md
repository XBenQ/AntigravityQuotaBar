# AntigravityQuotaBar

> 專為 **Windows 版 Google Antigravity** 打造的 **右上角零配額消耗模型用量監控 ＋ 完整台灣繁體中文化 ＋ 一鍵修復工具**

![Version](https://img.shields.io/badge/version-v1.7.0-emerald)
![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-blue)
![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)
![ZeroQuotaCost](https://img.shields.io/badge/AI%20Quota%20Cost-0%20Tokens-success)
![License](https://img.shields.io/badge/license-MIT-lightgrey)

---

## ✨ 專案簡介

使用 Google Antigravity 時，常會遇到兩個痛點：
1. **無法隨時掌握各模型剩餘額度**（`5h` 短窗／`7d` 每週限額），也不知道哪個對話最吃 Token。
2. **官方介面為英文**，且每次 Antigravity 自動更新後，自訂中文化與外掛就會被覆蓋還原。

**AntigravityQuotaBar** 以純 Node.js（零外部 npm 依賴）與 Shadow DOM 打造，直接在 Antigravity 右上角工具列無縫嵌入即時配額膠囊，並整合完整的台灣繁體中文化引擎與桌面一鍵修復捷徑；**全程唯讀查詢，保證 0 模型配額消耗**。

---

## 📸 介面實機截圖

### 1. 右上角工具列膠囊與下拉配額面板
即時顯示目前模型剩餘百分比（`5h` / `7d`），點開可檢視所有配額池、釘選置頂、切換 `1 / 5 / 10 分` 自動同步（同步預載詳細明細）與開關「送出前智慧模型建議」：

![右上角配額膠囊與下拉詳細面板](./assets/screenshots/01-quota-panel.png)

### 2. 左上角「📊 詳細資料」各對話花費、配額扣減與雙向模型建議（預載秒開）
隨自動同步頻率於背景靜默預載，點開 **0 毫秒秒開免等待**；完整統計各對話與模型消耗的 Token、配額從幾%被扣到幾%、估算等效費用、快取命中率與子代理明細：

![詳細用量明細與模型省量建議視窗](./assets/screenshots/02-detail-usage.png)

### 3. 「🚀 送出前智慧模型建議」多選項輔助決策（升檔／降檔／跨模型一鍵切換）
送出前依任務複雜度、領域特性與各池即時剩餘配額雙向判斷：複雜架構除錯停在輕量模型時建議升檔、輕量任務開 `XHigh` 時建議降檔、配額池吃緊時建議跨池分流，並提供**多個候選方案按鈕一鍵切換後送出**：

![送出前智慧模型建議多選項彈窗](./assets/screenshots/03-pre-send-gate.png)

---

## 🚀 核心功能

### 1. 右上角工具列即時配額監控（保證 0 額度消耗）
- **雙軌唯讀機制**：
  - **被動零請求同步**：靜默監聽 Antigravity 前端原本就會發出的 `GetUserStatus` / `RetrieveUserQuotaSummary` 回應，零額外負擔。
  - **低頻／按需唯讀查詢**：僅連線本機回環 `127.0.0.1` 查詢狀態，**絕不發送任何 LLM 提示詞、0 Token、0 配額扣除**。
- **智慧顯示與釘選**：自動追蹤目前對話框選用的模型；支援 **`📌 已釘選` 配額池置頂**、精簡／詳細樣式切換、`5h / 7d / 最緊縮` 視窗切換、自動同步頻率設定（`僅手動 / 1分 / 5分 / 10分`）與深淺色主題自適應。
- **永遠浮於瀏覽器上層**：當右側開啟內建瀏覽器分頁時，自動透過宿主 `wcvZOrderController` 將瀏覽器圖層降回下層，面板與視窗絕不被遮擋。

### 2. 左上角「📊 詳細資料」背景預載秒開與永久封存
- **隨自動同步預先載入（0 毫秒秒開）**：跟隨您設定的 `1 / 5 / 10 分` 自動同步頻率（以及啟動與對話完成後）於背景靜默執行 `SQLite mtime` 增量預載（純唯讀・0 配額消耗），點開「詳細資料」瞬間呈現、無須等待掃描。
- **每個對話明細（含配額從幾%扣到幾%）**：統計各對話的輸入／快取／輸出／思考 Token、呼叫次數、快取命中率、估算等效 API 費用（USD / TWD），並**即時記錄每個對話讓 `5h` / `7d` 模型配額從幾%被扣到幾%**（例如 `Gemini 5h 98% → 91% (-7%) · 7d 94% → 92% (-2%)`），點擊卡片可展開各模型、子代理與配額扣減分段明細。
- **歷史永久保存不遺失**：直接唯讀解碼本機 `~/.gemini/antigravity/conversations/*.db`（Protobuf）並以**嚴格單調合併（Monotonic Merge）**雙寫封存於 `%LOCALAPPDATA%\AntigravityQuotaBar\` 與 `data/`，突破 50 筆視窗限制，更新工具或 Antigravity 絕不清空紀錄。

### 3. 💡 雙向智慧模型建議（升檔提質／省量降檔／跨模型分流）
- **送出前多選項輔助決策（預設開啟，可隨時關閉）**：於訊息送出前即時雙向分析提示詞需求、目前模型／思考強度與各池剩餘配額，自動列出 **最多 3 個現行版本可用建議選項**（自動排除無權限與 `0%` 耗盡模型），點選任一方案即自動切換對話框模型選單並送出：
  - **🚀 品質升檔**：複雜架構、跨模組重構、`Stack Trace` 深層除錯卻停在輕量模型或 `Low` 強度時，建議升檔至 `Gemini 4 Neon (High / XHigh)`、`Claude Sonnet / Opus (High)` 等主力模型，減少反覆試錯。
  - **🎯 跨模型強項／配額池分流**：前端設計系統與 `Code Review` 主動推薦適配強項模型；當目前配額池低於 `15%` 而另一池仍充裕時，主動建議跨池分流避免中途斷炊。
  - **💡 省量降檔**：簡短確認或例行翻譯／微調卻開高階 `XHigh` 時，提供輕快模型首選與同模型降強度備選，大幅延長 `5h` / `7d` 配額。
- **歷史對話雙向診斷**：詳細視窗「💡 智慧模型建議」分頁同步針對過往對話給出省量降檔、升檔提質與 `/compact` 脈絡瘦身建議。

### 4. 完整台灣繁體中文化 ＋ 桌面一鍵修復
- 涵蓋主介面、設定頁（網路機密／環境變數／權限／討論串／Git Worktree）、原生頂部選單、系統匣、更新彈窗與遠端 SSH/WSL 提示，並隔離 `#agy-quota-bar-host` 避免 DOM 衝突。
- 官方更新後只要**點兩下桌面捷徑**即可在數秒內自動備份新版原檔並無痛修復；亦可隨時一鍵還原回官方英文原版。

---

## 📦 安裝方式

### 方式 A：把提示詞貼給 AI 助手，全自動安裝（推薦）
直接複製以下提示詞貼進您的 **Antigravity**（或其他 AI 助手），由 AI 全自動幫您完成環境檢查與安裝：

```text
請幫我安裝 Antigravity 右上角模型用量監控與繁體中文化工具：
儲存庫網址：https://github.com/XBenQ/AntigravityQuotaBar

請先確認我的電腦為 Windows 且已安裝 Google Antigravity，並檢查是否已安裝 Node.js v20 以上（若尚未安裝，請幫我透過 winget 安裝 OpenJS.NodeJS.LTS 或引導我至 https://nodejs.org/ 下載預設 LTS 版）。
接著請讀取儲存庫裡的 AI_INSTALL_GUIDE.md，嚴格依照步驟幫我下載到本機固定資料夾、完成語法與 --dry-run 隔離測試，並在我的桌面建立一鍵修復捷徑。
（如果目前正在 Antigravity 內部對話執行，請勿直接關閉 Antigravity，建好捷徑後引導我點兩下桌面捷徑完成重啟套用即可。）
```

> AI 操作指南詳見：[AI_INSTALL_GUIDE.md](./AI_INSTALL_GUIDE.md)

---

### 方式 B：手動下載與一鍵執行
1. 下載本儲存庫（點右上角 **`Code` → `Download ZIP`**）並**完整解壓縮**到電腦固定資料夾（例如 `D:\Tools\AntigravityQuotaBar`）。
2. 點兩下執行 **`點兩下修復中文化與用量監控.bat`**，視窗開啟後按 **`Enter`**（會自動關閉並重啟 Antigravity，同時備份您的官方原版 `app.asar.bak`）。
3. 點兩下 **`點兩下建立桌面捷徑.bat`**，在桌面建立專屬圖示捷徑，日後 Antigravity 官方更新時直接點兩下桌面捷徑即可快速修復。
4. 完整圖文說明請見：[使用說明書_請先看我.txt](./使用說明書_請先看我.txt)。

---

## 🔄 Antigravity 更新後中文化／小工具消失怎麼辦？（Recover 修復指南）

> **這是正常現象！** Google Antigravity 每次背景自動更新時，都會以官方新版英文 `app.asar` 覆蓋原本的檔案，導致中文化與右上角監控小工具暫時消失。
>
> **請放心：你的歷史詳細用量紀錄完全不會消失！** 所有對話統計皆雙重永久封存於 `%LOCALAPPDATA%\AntigravityQuotaBar\` 與工具目錄 `data\`，修復後會自動完整載回。

### ⚡ 10 秒快速 Recover（任選一種方式）

1. **方式 1（最推薦，點桌面捷徑）**：
   - 直接點兩下桌面上的 **`Antigravity 用量監控與中文化修復`** 捷徑 → 跳出黑底視窗後直接按 **`Enter`**（預設選項 `[1]`）。
   - 工具會自動關閉 Antigravity、備份新版官方原版 `app.asar.bak`、重新套用繁體中文化與右上角用量監控，並自動重新啟動 Antigravity。
2. **方式 2（從工具資料夾執行）**：
   - 打開您當初存放工具的資料夾，點兩下 **`點兩下修復中文化與用量監控.bat`** → 按 **`Enter`**。
3. **方式 3（終端機指令）**：
   ```powershell
   npm.cmd run repair
   ```

### 🧰 其他 Recover 與排除情境
- **想先確認新版 Antigravity 是否相容再套用**：執行修復工具時輸入 **`3`**（或執行 `npm.cmd run dry-run`），會在系統暫存區做完整隔離乾跑與語法檢查，完全不動真實檔案。
- **想手動搶救／補齊所有歷史對話用量紀錄**：執行 `npm.cmd run recover-usage`，會直接從本機 `~/.gemini/antigravity/conversations/*.db` 離線重建並雙重封存。
- **更新後想還原回官方英文原版**：點兩下 **`點兩下還原官方英文原版.bat`**（或在修復選單輸入 **`2`**），即可無損還原回官方英文原版。
- **若修復過程發生任何例外**：安裝器在寫入前必先建立緊急快照並做 `vm.Script` 語法驗證，失敗會**自動回滾還原**，不會讓 Antigravity 打不開。

---

## 🛠️ 開發者與維護常用指令

```powershell
# 唯讀檢查目前安裝與補丁狀態
npm.cmd run status

# 隔離乾跑測試（於系統暫存區模擬完整封裝與 vm.Script 檢查，絕不修改真實 Antigravity）
npm.cmd run dry-run

# 執行語法檢查與單元測試（18 項核心測試）
npm.cmd run check
npm.cmd test

# 離線掃描本機 SQLite 歷史紀錄並雙重同步封存
npm.cmd run recover-usage

# 打包乾淨的分享用 ZIP（自動排除個人 data/、backups/ 與 logs/）
npm.cmd run pack-share

# 還原回官方英文原版 app.asar
npm.cmd run restore
```

---

## 📁 專案目錄結構

```text
AntigravityQuotaBar/
├── src/
│   ├── asar-utils.js              # 零相依 ASAR 讀寫與 SHA-256 校驗引擎
│   ├── quota-parser.js            # 多視窗配額解析器（5h / 7d / 檔位折疊 / 已耗盡判定）
│   ├── model-advisor.js           # 雙向智慧模型適配建議（升檔／降檔／跨模型分流）引擎
│   ├── usage-recovery.js          # SQLite / Protobuf 增量 mtime 歷史搶救與單調合併模組
│   ├── quota-ledger.js            # 各對話模型配額 % 扣除軌跡帳本與雙重永久封存
│   ├── conversation-usage.js      # 唯讀對話明細統計、背景預載與永久快取層
│   ├── quota-monitor-main.js      # Electron 主行程預熱快取、IPC 與 wcvZOrderController 置頂掛鉤
│   ├── quota-monitor-renderer.js  # Shadow DOM 右上角膠囊、秒開詳細視窗與多選項送出建議 UI
│   ├── installer.js               # 兩階段乾淨組裝安裝器（含自動回滾）
│   ├── create-shortcut.ps1        # GDI+ 多尺寸 .ico 圖示產生與桌面捷徑建立
│   └── package-share.ps1          # 乾淨分享包一鍵打包腳本
├── l10n/                          # 台灣繁體中文化引擎、字典與動態規則
├── assets/                        # 專屬圖示與預覽圖
├── test/quota-monitor.test.js     # 18 項核心單元測試
├── AI_INSTALL_GUIDE.md            # AI 代理全自動安裝 SOP
├── 使用說明書_請先看我.txt         # 繁體中文一般使用者操作手冊
├── CHANGELOG.md                   # 完整版本更新歷史
└── THIRD_PARTY_NOTICES.md         # 第三方與中文化詞庫致謝聲明
```

---

## 📅 更新歷史摘要（詳細內容請見 [CHANGELOG.md](./CHANGELOG.md)）

- **`v1.7.0`**（2026-12-17）：升級為「雙向智慧模型適配建議」（支援複雜任務**升檔提質**、例行任務**省量降檔**、前端／程式碼強項與低配額池**跨模型分流**，送出前提供最多 3 個候選選項一鍵切換送出）；「📊 詳細資料」改隨 `1 / 5 / 10 分` 自動同步頻率＋`SQLite mtime` 增量快取於背景靜默預先載入，點開 **0 毫秒秒開免等待**。
- **`v1.6.0`**（2026-12-16）：詳細資料新增每個對話「模型配額從幾%被扣到幾%」即時追蹤與雙重永久封存（`src/quota-ledger.js`，支援連續合併與跨重置分段）；全面改寫「送出前省量檢查」為 Capture 階段 DOM 攔截＋自動切換宿主原生模型選單後送出（完整相容二進位 Protobuf 與 Antigravity `v2.41.1`）。
- **`v1.5.0`**（2026-12-16）：新增「送出前省量檢查」；補齊朋友分享包一鍵打包、`點兩下建立桌面捷徑.bat` 與 `AI_INSTALL_GUIDE.md`。
- **`v1.4.1`**（2026-12-14）：將背景子代理用量精準歸併回原對話名稱（消除編號對話、總 Token 100% 守恆）；掛鉤 `wcvZOrderController` 讓小工具面板與詳細視窗永遠浮於右側瀏覽器最上層。
- **`v1.4.0`**（2026-12-14）：新增 SQLite / Protobuf 離線搶救與雙重永久封存機制，徹底解決更新後詳細紀錄消失問題；自動同步頻率調整為 `1 / 5 / 10 分`。
- **`v1.3.0`**（2026-12-14）：已釘選配額池永遠置頂顯示；省量建議引擎動態鎖定現行版本可用模型與支援強度，絕不推薦已下架模型。
- **`v1.2.0`**（2026-12-13）：相容 Antigravity `v2.40.0` `right-cluster` 排版修正右側遮擋；新增「💡 模型省量建議」引擎與第 3 分頁；補齊 `v2.40.0` 繁中詞條。
- **`v1.1.0`**（2026-12-07）：新增詳細對話用量統計視窗與增量快取；全面補齊 `v2.38.0` 設定頁漏譯詞條。
- **`v1.0.0`**（2026-12-07）：專案首次發布，實作零配額消耗雙軌監控、台灣繁體中文化與桌面一鍵修復捷徑。

---

## 🔒 隱私與安全保證
- **純本機執行**：所有統計與中文化皆在您自己的電腦本地運行，無任何遠端遙測、無帳號密碼收集、無資料上傳。
- **不消耗 AI 額度**：嚴格僅呼叫本機 `127.0.0.1` 唯讀狀態端點與讀取本機 SQLite，絕不觸發任何模型推論。
- **可逆安全機制**：每次修改前必自動備份原版 `app.asar` 並驗證所有 JavaScript 語法，失敗自動回滾，隨時可還原回官方英文原版。

---

## 📄 授權與致謝
本專案採用 [MIT License](./LICENSE) 授權。繁體中文化引擎與基礎詞庫之引用與改作說明請參閱 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
