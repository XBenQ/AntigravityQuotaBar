# AI 自動安裝指南 (`AI_INSTALL_GUIDE.md`)

> 本文件專為 AI 開發代理（Google Antigravity / Claude Code / Codex 等）設計。當使用者貼入本儲存庫網址並要求「幫我安裝 Antigravity 中文化與用量監控工具」時，請嚴格依以下步驟執行。

---

## 0. 安全與環境前置規則
1. **僅支援 Windows**（`process.platform === 'win32'`）。
2. **PowerShell 5.1 語法注意**：在 Windows PowerShell 5.1 中請使用 `;` 串接指令（勿用 `&&`），且呼叫 npm 時請使用 `npm.cmd`。
3. **自保防呆（最重要）**：如果你目前正運行於 **Antigravity 內部對話** 中，**嚴禁**執行會自動關閉 `Antigravity.exe` 的 `--repair` 指令（會強制終止你自己的對話行程且造成 `app.asar` 檔案鎖定）。請改走下方「情境 A」的安全流程。

---

## 1. 檢查前置環境
確認使用者電腦已具備以下兩項：
1. **Node.js v20 以上**：執行 `node -v`。若未安裝或版本低於 v20，請優先嘗試透過 `winget install --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements` 自動安裝 LTS 版本（若無 `winget` 再引導使用者至 `https://nodejs.org/` 下載預設 LTS 版本）。
2. **Antigravity 安裝路徑**：確認 `%LOCALAPPDATA%\Programs\Antigravity\resources\app.asar`（或 `Program Files\Antigravity\resources\app.asar`）存在。

---

## 2. 下載並放置於本機固定資料夾
- **不可放在暫存資料夾（如 `Temp`）**，因為桌面修復捷徑會指向此安裝目錄。
- 建議安裝目錄：`%LOCALAPPDATA%\AntigravityQuotaBar_App`（或使用者指定的固定目錄）。
- 若電腦有 `git`：
  ```powershell
  git clone <REPO_URL> "$env:LOCALAPPDATA\AntigravityQuotaBar_App"
  ```
- 若無 `git`，可直接下載 GitHub 的 `main.zip`（`<REPO_URL>/archive/refs/heads/main.zip`），解壓縮並將內層資料夾移動／重新命名至 `"$env:LOCALAPPDATA\AntigravityQuotaBar_App"`。

---

## 3. 執行語法檢查、單元測試與隔離乾跑驗證
進入安裝目錄執行以下命令（皆為唯讀／隔離測試，不會修改真實 `app.asar`）：

```powershell
Set-Location "$env:LOCALAPPDATA\AntigravityQuotaBar_App"
node src/installer.js --check-syntax
npm.cmd test
node src/installer.js --dry-run
```

確認上述三項皆回傳 exit code `0`，且輸出 `[成功] 隔離乾跑測試全數通過！`。

---

## 4. 建立桌面一鍵修復捷徑
執行以下指令在使用者桌面建立專屬圖示捷徑 `Antigravity 用量監控與中文化修復.lnk`：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "src\create-shortcut.ps1"
```

---

## 5. 完成安裝（依執行環境分流）

### 情境 A：你目前在 Antigravity 內部對話中執行（預設常見情況）
- **切勿直接執行 `--repair`**（會殺掉正在執行的 `Antigravity.exe`）。
- 請明確告訴使用者：
  1. 已為您將工具下載至固定目錄、通過相容性乾跑測試，並在桌面建立好 **`Antigravity 用量監控與中文化修復`** 捷徑。
  2. 請直接**點兩下桌面的 `Antigravity 用量監控與中文化修復` 捷徑**，並在跳出的黑底視窗直接按 **`Enter`**。
  3. 腳本會自動關閉 Antigravity、備份官方原版 `app.asar.bak`、套用台灣繁體中文化與右上角用量監控，並自動重新開啟 Antigravity。

### 情境 B：你在外部獨立終端機（非 Antigravity 內部）執行
- 若使用者同意關閉並重啟 Antigravity，可直接執行：
  ```powershell
  node src/installer.js --repair --clean-old-watcher --relaunch --log "last_run.log"
  ```
- 完成後確認 Antigravity 已重新啟動，右上角出現模型用量膠囊且介面已繁體中文化。
