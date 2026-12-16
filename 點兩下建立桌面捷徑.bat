@echo off
chcp 65001 >nul
setlocal EnableExtensions
title 建立 Antigravity 用量監控與中文化 桌面捷徑

pushd "%~dp0" >nul 2>&1
if errorlevel 1 (
  echo [錯誤] 無法切換至工具目錄：%~dp0
  pause
  exit /b 1
)

echo ======================================================================
echo   正在為您建立桌面捷徑...
echo ======================================================================
echo.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "src\create-shortcut.ps1"
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if "%EXIT_CODE%"=="0" (
  echo [完成] 已在您的桌面建立「Antigravity 用量監控與中文化修復」捷徑！
  echo        日後 Antigravity 更新時，直接點兩下桌面捷徑即可快速修復。
) else (
  echo [失敗] 建立桌面捷徑時發生錯誤（錯誤碼 %EXIT_CODE%）。
)
echo.
if not defined AGY_NO_PAUSE pause
popd
exit /b %EXIT_CODE%
