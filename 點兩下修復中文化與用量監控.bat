@echo off
chcp 65001 >nul
setlocal EnableExtensions
title AntigravityQuotaBar v2.0.0 Tool

pushd "%~dp0" >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Cannot open directory: %~dp0
  pause
  exit /b 1
)

set "NODE_EXE="
for %%I in (node.exe) do set "NODE_EXE=%%~$PATH:I"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE_EXE (
  echo [ERROR] Node.js not found. Install Node.js v20+ from https://nodejs.org
  pause
  popd
  exit /b 1
)

if /I "%~1"=="--auto" goto :DO_REPAIR_DEFAULT
if /I "%~1"=="--no-l10n" goto :DO_REPAIR_DEFAULT
if /I "%~1"=="--with-l10n" goto :DO_REPAIR_WITH_L10N
if /I "%~1"=="--dry-run" goto :DO_DRYRUN
if /I "%~1"=="--help" goto :DO_HELP

cls
"%NODE_EXE%" -e "console.log('======================================================================\n  AntigravityQuotaBar (v2.0.0) 智慧模型建議 + 用量監控 / Advisor & Quota\n======================================================================\n')"
"%NODE_EXE%" "src\installer.js" --status
"%NODE_EXE%" -e "console.log('\n請選擇操作（直接按 Enter 立即安裝預設） / Select an option (Enter = 1):\n  [1] 預設安裝：智慧模型建議 + 用量監控（保留官方原生介面）\n      Default: Smart Advisor + Quota Bar (keep native UI)\n  [2] 選用安裝：智慧模型建議 + 用量監控 + 舊版自訂繁中\n      Optional: Smart Advisor + Quota Bar + Legacy Custom TW L10N\n  [3] 還原為官方原版 / Restore stock version\n  [4] 隔離乾跑測試（不修改本機） / Dry-run test (no changes made)\n  [0] 離開 / Exit\n')"

set "CHOICE="
set /p "CHOICE=Choice [default 1]: "
if "%CHOICE%"=="" set "CHOICE=1"

if "%CHOICE%"=="1" goto :DO_REPAIR_DEFAULT
if "%CHOICE%"=="2" goto :DO_REPAIR_WITH_L10N
if "%CHOICE%"=="3" goto :DO_RESTORE
if "%CHOICE%"=="4" goto :DO_DRYRUN
if "%CHOICE%"=="0" goto :DO_EXIT

echo [INFO] Invalid choice. No changes made.
if not defined AGY_NO_PAUSE pause
popd
exit /b 0

:DO_HELP
"%NODE_EXE%" "src\installer.js" --help
popd
exit /b 0

:DO_EXIT
popd
exit /b 0

:DO_REPAIR_DEFAULT
echo.
"%NODE_EXE%" "src\installer.js" --repair --clean-old-watcher --relaunch --log "last_run.log"
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if "%EXIT_CODE%"=="0" (
  "%NODE_EXE%" -e "console.log('[完成 / Done] 套用成功！已保留官方原生介面並啟用模型建議與用量監控。\n              Applied! Native UI kept with Smart Advisor + Quota Bar enabled.')"
) else (
  "%NODE_EXE%" -e "console.log('[失敗 / Failed] 套用過程發生錯誤，已嘗試自動回滾。請檢視 last_run.log。\n                Error occurred; rollback attempted. See last_run.log.')"
)
echo.
if not defined AGY_NO_PAUSE pause
popd
exit /b %EXIT_CODE%

:DO_REPAIR_WITH_L10N
echo.
"%NODE_EXE%" "src\installer.js" --repair --with-l10n --clean-old-watcher --relaunch --log "last_run.log"
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if "%EXIT_CODE%"=="0" (
  "%NODE_EXE%" -e "console.log('[完成 / Done] 修復成功！已套用模型建議、用量監控與自訂繁體中文化。\n              Repair complete! Smart Advisor, Quota Bar + Custom TW L10N applied.')"
) else (
  "%NODE_EXE%" -e "console.log('[失敗 / Failed] 修復過程發生錯誤，已嘗試自動回滾。請檢視 last_run.log。\n                Error occurred; rollback attempted. See last_run.log.')"
)
echo.
if not defined AGY_NO_PAUSE pause
popd
exit /b %EXIT_CODE%

:DO_RESTORE
echo.
"%NODE_EXE%" "src\installer.js" --restore --log "last_run.log"
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if not defined AGY_NO_PAUSE pause
popd
exit /b %EXIT_CODE%

:DO_DRYRUN
echo.
"%NODE_EXE%" "src\installer.js" --dry-run
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if not defined AGY_NO_PAUSE pause
popd
exit /b %EXIT_CODE%
