@echo off
setlocal
title Basket Studio - Local server
cd /d "%~dp0"
if not exist "local\server.mjs" (
  echo Required app files are missing. Extract the entire Basket-Studio-Windows.zip.
  echo Download the Windows app from https://github.com/NerdyGeneral/Basket-Trader/releases/latest
  pause
  exit /b 1
)
if not exist "local\web\index.html" (
  echo The app interface has not been built in this folder.
  echo Download Basket-Studio-Windows.zip from:
  echo https://github.com/NerdyGeneral/Basket-Trader/releases/latest
  echo If you extracted a release, use the launcher in the main Basket-Studio folder.
  echo The GitHub source ZIP and the source subfolder require a developer build.
  echo Developers: run npm ci, then npm run build, then start again.
  pause
  exit /b 1
)
set "BASKET_NODE=%~dp0runtime\node.exe"
if exist "%BASKET_NODE%" goto check_version
where node >nul 2>nul
if errorlevel 1 (
  echo This folder does not include the portable runtime.
  echo Download and extract Basket-Studio-Windows.zip from:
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
  echo Extract a fresh copy of Basket-Studio-Windows.zip, or update Node.js.
  pause
  exit /b 1
)
rem Add Windows-trusted roots without disabling TLS validation.
set "NODE_USE_SYSTEM_CA=1"
set "NODE_TLS_REJECT_UNAUTHORIZED=1"
"%BASKET_NODE%" --experimental-strip-types local/server.mjs --open
set "BASKET_START_RESULT=%ERRORLEVEL%"
if not "%BASKET_START_RESULT%"=="0" (
  echo.
  echo If an older copy is still running, use stop-windows.cmd before starting again.
  pause
)
exit /b %BASKET_START_RESULT%
