@echo off
setlocal
title Basket Studio - Local server
cd /d "%~dp0"
if not exist "local\server.mjs" (
  echo Extract the entire Basket Studio ZIP before starting the app.
  pause
  exit /b 1
)
if not exist "local\web\index.html" (
  echo The interface files are missing. Extract a fresh, complete copy of the ZIP.
  pause
  exit /b 1
)
set "BASKET_NODE=%~dp0runtime\node.exe"
if exist "%BASKET_NODE%" goto check_version
where node >nul 2>nul
if errorlevel 1 (
  echo This folder does not include the portable runtime.
  echo Download Basket-Studio-Windows.zip and extract the entire archive,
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
