@echo off
chcp 65001 >nul
setlocal EnableExtensions
title 還原 Antigravity 官方英文原版

pushd "%~dp0" >nul 2>&1
set "NODE_EXE="
for %%I in (node.exe) do set "NODE_EXE=%%~$PATH:I"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE_EXE (
  echo [錯誤] 找不到 Node.js。
  pause
  popd
  exit /b 1
)

echo ======================================================================
echo   還原 Antigravity 官方英文原版
echo ======================================================================
echo.
"%NODE_EXE%" "src\installer.js" --restore
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if not defined AGY_NO_PAUSE pause
popd
exit /b %EXIT_CODE%
