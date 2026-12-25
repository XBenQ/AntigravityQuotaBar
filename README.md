# AntigravityQuotaBar

> **專為 Windows 版 Google Antigravity 打造的輕量助手：雙向智慧模型建議 ＋ 右上角即時用量與 API 費用監控 ＋ 台灣繁體中文化一鍵修復**
>
> **A lightweight, zero-quota-cost companion for Google Antigravity on Windows: two-way smart model advisor, real-time quota & API cost bar, and one-click Traditional Chinese localization repair.**

![Version](https://img.shields.io/badge/version-v2.0.0-emerald)
![Highlight](https://img.shields.io/badge/Smart%20Model%20Advisor-升檔%20%2F%20降檔%20%2F%20跨模型一鍵切換-8b5cf6)
![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-blue)
![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)
![ZeroQuotaCost](https://img.shields.io/badge/AI%20Quota%20Cost-0%20Tokens-success)
![License](https://img.shields.io/badge/license-MIT-lightgrey)

**[繁體中文](#zh-tw) ｜ [English](#en)**

---

<a id="zh-tw"></a>

# 繁體中文說明

**快速跳轉：** [專案特點](#zh-features) ・ [下載方式](#zh-download) ・ [安裝方式](#zh-install) ・ [使用方式](#zh-usage) ・ [更新後修復](#zh-recover) ・ [進階技術補充](#zh-tech)

---

<a id="zh-features"></a>

## 專案特點

AntigravityQuotaBar 專門解決日常使用 Google Antigravity 時最常遇到的三個煩惱，**全程在本機執行、零模型額度消耗**：

1. **🌟 送出前雙向智慧模型建議（主打亮點）**
   - 不再猶豫這題該開哪個模型或思考強度！按下送出的瞬間自動判斷任務難度與剩餘額度，提供最多 **3 個最佳方案**。
   - 複雜重構或跨檔除錯時主動建議**升檔提質**；只打「繼續」或簡單問答時提醒**省量降檔**；配額吃緊時協助**跨池分流**。
   - 點一下選項就能自動切換對話框模型與思考強度（完整支援原生 Base UI 選單），並乾淨關閉選單直接送出。
2. **📊 右上角即時配額與 API 金鑰費用監控**
   - 直接在視窗右上角顯示目前模型的 `5h` / `7d` 剩餘百分比與重置倒數，支援釘選常用配額池與深淺色主題自適應。
   - 若您使用個人 **Gemini API 金鑰（BYOK）**，會自動偵測並統計今日／本月估算費用與 Token 數。
3. **📈 背景預載秒開「詳細資料」＋歷史永久保存**
   - 隨自動同步頻率於背景預先載入，點開 **0 毫秒秒開**查看每個對話的花費與**配額實際從幾 % 扣到幾 %**。
   - 所有歷史紀錄雙重永久封存，更新工具或 Antigravity 都不會歸零，並適時提醒使用 `/compact` 瘦身省額度。
4. **🇹🇼 配合官方原生介面・自訂繁中改為選用**
   - Antigravity 現已內建中文介面，`v2.0.0` 預設**保留官方原生介面**不覆寫；另內建 `自動 / 繁中 / EN` 介面語言切換，需要舊版自訂繁中也可選用 `--with-l10n` 安裝，隨時一鍵還原。

### 實機畫面預覽

![主打亮點：送出前雙向智慧模型建議與多選項一鍵切換](./assets/screenshots/03-pre-send-gate.png)

![右上角配額膠囊與下拉詳細面板](./assets/screenshots/01-quota-panel.png)

![詳細用量明細與智慧模型建議視窗](./assets/screenshots/02-detail-usage.png)

---

<a id="zh-download"></a>

## 下載方式

- **一般使用者最推薦**：前往 **[GitHub Releases 下載頁](https://github.com/XBenQ/AntigravityQuotaBar/releases)**，下載最新版分享包 `.zip` 檔案。
- **備用下載**：點擊本頁面右上角綠色按鈕 **`Code` → `Download ZIP`**。

> 提醒：下載後請先將壓縮檔**完整解壓縮**到電腦固定資料夾（例如 `D:\Tools\AntigravityQuotaBar`），請勿直接在壓縮檔預覽視窗內執行。

---

<a id="zh-install"></a>

## 安裝方式

### 方式一：提示詞懶人版（最推薦）
把以下提示詞直接複製貼給您的 **Antigravity**，讓 AI 自動幫您下載、解壓縮並檢查環境：

```text
幫我從 GitHub (https://github.com/XBenQ/AntigravityQuotaBar/releases) 下載最新版的 AntigravityQuotaBar 分享包 zip，完整解壓縮到固定資料夾，檢查本機 Node.js 版本（需 v20+），完成後打開安裝資料夾讓我雙擊「點兩下修復中文化與用量監控.bat」執行安裝。
```

### 方式二：手動安裝（3 步驟）
1. 確認電腦為 **Windows 10/11**，已安裝 **Google Antigravity** 與 **[Node.js v20 以上 LTS 版](https://nodejs.org/)**。
2. 將下載的 `.zip` 完整解壓縮到固定資料夾。
3. 雙擊執行 **`點兩下修復中文化與用量監控.bat`**，視窗開啟後按 **`Enter`** 即可自動備份原版並套用完成；也可再雙擊 **`點兩下建立桌面捷徑.bat`** 方便日後一鍵修復。

完整圖文步驟請參閱：[使用說明書_請先看我.txt](./使用說明書_請先看我.txt)。

---

<a id="zh-usage"></a>

## 使用方式

1. **查看即時配額與費用**：開啟 Antigravity 後，視窗右上角會自動顯示目前模型剩餘 `%`（或 BYOK API 今日估算費用），點開即可查看各池倒數、釘選模型池、切換自動同步頻率（`僅手動 / 1分 / 5分 / 10分`）及開關「送出前智慧模型建議」。
2. **使用智慧模型建議**：照平常輸入問題並送出即可；若系統判斷可升檔提質、省量降檔或跨池分流，會跳出最多 3 個選項，點選後自動幫您切換模型並送出（選「照原模型送出」後 30 分鐘內同對話不重複打擾）。
3. **查看對話明細**：點擊左上角「**📊 詳細資料**」，即可檢視每個對話的 Token 消耗、估算費用、配額扣減紀錄與優化建議。

---

<a id="zh-recover"></a>

## Antigravity 更新後消失怎麼辦？（一鍵修復）

Google Antigravity 官方每次自動更新時，會覆蓋回英文原版檔案，這是正常現象，**您的歷史用量紀錄完全不會遺失**。只要雙擊桌面的 **`Antigravity 用量監控與中文化修復`** 捷徑（或工具資料夾內的 `點兩下修復中文化與用量監控.bat`）→ 按 **`Enter`**，約 10 秒即可恢復。想還原回英文原版則雙擊 **`點兩下還原官方英文原版.bat`**。

---

<a id="en"></a>

# English Guide

**Quick Jump:** [Features](#en-features) ・ [Download](#en-download) ・ [Installation](#en-install) ・ [Usage](#en-usage) ・ [Update Recovery](#en-recover) ・ [Technical Details](#en-tech)

---

<a id="en-features"></a>

## Features

AntigravityQuotaBar solves the three biggest everyday pain points in **Google Antigravity for Windows** — running **100% locally with zero AI quota cost**:

1. **🌟 Two-Way Smart Model Advisor (Highlight)**
   - Stop guessing which model or thinking effort to use. Right before sending a message, it evaluates prompt complexity and live quota pools, presenting up to **3 best options**.
   - Suggests **upgrading** for complex refactors/debugging, **downgrading** for short follow-ups to save quota, and **switching pools** when a pool runs low.
   - One click switches the native Base UI model selector cleanly (including effort submenus), closes the dropdown, and sends your message.
2. **📊 Top-Right Live Quota & API Cost Monitor**
   - Displays remaining `5h` / `7d` quota percentages and reset timers right in the toolbar, with pool pinning and light/dark theme adaptation.
   - Auto-detects personal **Gemini API Key (BYOK)** mode and displays estimated daily/monthly cost and token usage.
3. **📈 Preloaded Usage Details & Permanent History Archive**
   - Silently preloads in the background for instant opening, showing per-chat token usage, estimated cost, and exact **% quota drops**.
   - Persists history safely across tool and app updates, with `/compact` reminders for oversized conversations.
4. **🇹🇼 Native UI by Default · Custom L10N Optional**
   - Since Antigravity now ships built-in localization, `v2.0.0` keeps the **stock native UI by default** (with an in-panel `Auto / 繁中 / EN` switch). Legacy custom TW L10N remains optional via `--with-l10n` or menu option `[2]`.

---

<a id="en-download"></a>

## Download

- **Recommended:** Download the latest release `.zip` from **[GitHub Releases](https://github.com/XBenQ/AntigravityQuotaBar/releases)**.
- **Alternative:** Click **`Code` → `Download ZIP`** at the top right of this repository.

> Always **extract the entire ZIP** to a permanent folder (e.g., `D:\Tools\AntigravityQuotaBar`) before running it.

---

<a id="en-install"></a>

## Installation

### Option 1: Lazy Prompt Install (Recommended)
Copy and paste this prompt directly into **Antigravity**:

```text
Please download the latest AntigravityQuotaBar release zip from GitHub (https://github.com/XBenQ/AntigravityQuotaBar/releases), extract it to a permanent folder, verify that Node.js v20+ is installed, and open the folder so I can double-click "點兩下修復中文化與用量監控.bat" to install it.
```

### Option 2: Manual Setup (3 Steps)
1. Ensure you have **Windows 10/11**, **Google Antigravity**, and **[Node.js v20+ LTS](https://nodejs.org/)**.
2. Extract the downloaded `.zip` completely into a permanent folder.
3. Double-click **`點兩下修復中文化與用量監控.bat`** and press **`Enter`** (automatically backs up your original `app.asar` and applies the patch). Optionally double-click **`點兩下建立桌面捷徑.bat`** to create a desktop shortcut for future updates.

---

<a id="en-usage"></a>

## Usage

1. **Monitor Live Quota & Cost:** Check the top-right pill for remaining `%` (or daily BYOK API cost). Click it to view all pools, pin favorites, set auto-sync intervals (`Manual / 1m / 5m / 10m`), or toggle the Smart Model Advisor.
2. **Switch Models with One Click:** Type and send normally. When an upgrade, downgrade, or pool switch makes sense, pick one of the recommended options and the tool automatically updates the model selector and sends your prompt.
3. **Inspect Per-Chat Usage:** Open **📊 Detailed Usage** to review tokens, estimated costs, exact quota `%` drops, and model recommendations.

---

<a id="en-recover"></a>

## Recovery After Antigravity Updates

Every official Antigravity update replaces `app.asar` with the stock English version. Your usage history is **never lost** (stored safely outside `app.asar`). Just double-click the **`Antigravity 用量監控與中文化修復`** desktop shortcut (or `點兩下修復中文化與用量監控.bat`) and press **`Enter`**. To restore stock English, run **`點兩下還原官方英文原版.bat`**.

---

<a id="zh-tech"></a>
<a id="en-tech"></a>

<details>
<summary><h2>🛠️ 進階技術補充／開發者資訊 (Technical Details & Developer Notes)</h2></summary>

### 開發者取得原始碼與維護指令

```powershell
git clone https://github.com/XBenQ/AntigravityQuotaBar.git
cd AntigravityQuotaBar

# 唯讀檢查狀態
npm.cmd run status

# 隔離乾跑測試（不修改真實 Antigravity）
npm.cmd run dry-run

# 語法檢查與單元測試（22/22）
npm.cmd run check
npm.cmd test

# 離線搶救 SQLite 歷史紀錄並雙重封存
npm.cmd run recover-usage

# 打包乾淨分享包（自動排除 data/、backups/、logs/）
npm.cmd run pack-share

# 還原官方英文原版 app.asar
npm.cmd run restore
```

### 專案目錄結構

```text
AntigravityQuotaBar/
├── src/
│   ├── model-advisor.js           # 雙向智慧模型建議引擎（升檔／降檔／跨池分流／API 模式過濾）
│   ├── asar-utils.js              # 零相依 ASAR 讀寫與 SHA-256 校驗
│   ├── quota-parser.js            # 多視窗配額與 isUsingLocalGeminiApiKey 解析器
│   ├── usage-recovery.js          # SQLite / Protobuf 離線搶救與單調合併
│   ├── quota-ledger.js            # 各對話配額 % 扣除帳本與永久封存
│   ├── conversation-usage.js      # 唯讀對話明細統計與背景預載快取
│   ├── quota-monitor-main.js      # Electron 主行程 IPC 與 wcvZOrderController 掛鉤
│   ├── quota-monitor-renderer.js  # Shadow DOM 介面與 Antigravity Base UI 自動切換引擎
│   ├── installer.js               # 兩階段乾淨組裝安裝器（含自動回滾）
│   ├── create-shortcut.ps1        # GDI+ 圖示與桌面捷徑建立腳本
│   └── package-share.ps1          # 乾淨分享包打包腳本
├── l10n/                          # 台灣繁體中文化引擎與詞庫
├── assets/screenshots/            # 實機功能截圖
├── test/quota-monitor.test.js     # 22 項核心單元測試
├── AI_INSTALL_GUIDE.md            # AI 代理全自動安裝 SOP
├── 使用說明書_請先看我.txt         # 中文操作手冊
├── CHANGELOG.md                   # 完整更新紀錄
└── THIRD_PARTY_NOTICES.md         # 第三方與詞庫致謝聲明
```

### 隱私、安全與版本資訊
- **純本機零耗費**：僅連線 `127.0.0.1` 唯讀狀態端點並讀取本機 SQLite，絕不發送 AI 推論請求、無遠端遙測。
- **更新紀錄**：完整版本演進請見 [CHANGELOG.md](./CHANGELOG.md)（最新本地版本 `v1.8.4` 已徹底修復 Antigravity `v2.41.1` Base UI 模型選單自動切換與卡住問題，並通過 9/9 語法檢查、22/22 單元測試與 7/7 Chromium E2E 驗證）。
- **授權條款**：[MIT License](./LICENSE)；第三方致謝見 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

</details>
