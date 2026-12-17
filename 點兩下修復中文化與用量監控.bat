@echo off
chcp 65001 >nul
setlocal EnableExtensions
title Antigravity 模型用量監控 ＋ 繁體中文化 一鍵修復工具

pushd "%~dp0" >nul 2>&1
if errorlevel 1 (
  echo [錯誤] 無法切換至工具目錄：%~dp0
  pause
  exit /b 1
)

set "NODE_EXE="
for %%I in (node.exe) do set "NODE_EXE=%%~$PATH:I"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE_EXE (
  echo [錯誤] 找不到 Node.js，請先至 https://nodejs.org 安裝 Node.js（v20 以上）。
  pause
  popd
  exit /b 1
)

if /I "%~1"=="--auto" goto :DO_REPAIR
if /I "%~1"=="--dry-run" goto :DO_DRYRUN
if /I "%~1"=="--help" (
  "%NODE_EXE%" "src\installer.js" --help
  popd
  exit /b 0
)

cls
echo ======================================================================
echo   Antigravity 模型用量監控 ＋ 台灣繁體中文化 (v1.8.3) 一鍵修復工具
echo ======================================================================
echo.
"%NODE_EXE%" "src\installer.js" --status
echo.
echo 請選擇操作（直接按 Enter 立即修復）：
echo   [1] 一鍵修復繁體中文化 ＋ 右上角用量監控（自動關閉並重啟 Antigravity）
echo   [2] 還原為官方英文原版
echo   [3] 隔離乾跑測試（絕不修改本機 Antigravity）
echo   [0] 離開
echo.
set "CHOICE="
set /p "CHOICE=請輸入選項 [預設 1]: "
if "%CHOICE%"=="" set "CHOICE=1"

if "%CHOICE%"=="1" goto :DO_REPAIR
if "%CHOICE%"=="2" goto :DO_RESTORE
if "%CHOICE%"=="3" goto :DO_DRYRUN
if "%CHOICE%"=="0" (
  popd
  exit /b 0
)

echo [提示] 無效的選項，未執行任何變更。
if not defined AGY_NO_PAUSE pause
popd
exit /b 0

:DO_REPAIR
echo.
echo [執行] 正在進行一鍵修復（完整紀錄同步寫入 last_run.log）...
"%NODE_EXE%" "src\installer.js" --repair --clean-old-watcher --relaunch --log "last_run.log"
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if "%EXIT_CODE%"=="0" (
  echo [完成] 修復成功！Antigravity 正在重新啟動，右上角將顯示模型用量與繁體介面。
) else (
  echo [失敗] 修復過程發生錯誤（錯誤碼 %EXIT_CODE%），若原本可運作已自動回滾原檔。
  echo        請檢視 last_run.log 了解詳細資訊。
)
echo.
if not defined AGY_NO_PAUSE pause
popd
exit /b %EXIT_CODE%

:DO_RESTORE
echo.
echo [執行] 正在還原官方英文原版...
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
