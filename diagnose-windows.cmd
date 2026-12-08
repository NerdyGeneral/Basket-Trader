@echo off
setlocal
title Basket Studio - Connection check
cd /d "%~dp0"
if not exist "local\diagnose-connection.mjs" (
  echo The connection check files are missing. Download and extract the complete Windows app:
  echo https://github.com/NerdyGeneral/Basket-Trader/releases/latest
  pause
  exit /b 1
)
set "BASKET_NODE=%~dp0runtime\node.exe"
if exist "%BASKET_NODE%" goto check_version
where node >nul 2>nul
if errorlevel 1 (
  echo This folder does not include the portable runtime.
  echo Download Basket-Studio-Windows.zip from:
  echo https://github.com/NerdyGeneral/Basket-Trader/releases/latest
  echo or install Node.js 22.13 or newer from https://nodejs.org.
  pause
  exit /b 1
)
set "BASKET_NODE=node"
:check_version
"%BASKET_NODE%" -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)" >nul 2>nul
if errorlevel 1 (
  echo Basket Studio requires Node.js 22.13 or newer.
  echo Download the latest Basket-Studio-Windows.zip, or update Node.js.
  pause
  exit /b 1
)
set "NODE_USE_SYSTEM_CA=1"
set "NODE_TLS_REJECT_UNAUTHORIZED=1"
"%BASKET_NODE%" local/diagnose-connection.mjs
set "BASKET_DIAGNOSE_RESULT=%ERRORLEVEL%"
pause
exit /b %BASKET_DIAGNOSE_RESULT%
