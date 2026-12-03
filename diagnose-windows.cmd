@echo off
setlocal
title Basket Studio - Connection check
cd /d "%~dp0"
if not exist "runtime\node.exe" (
  echo Extract the complete Windows package before running this check.
  pause
  exit /b 1
)
set "NODE_USE_SYSTEM_CA=1"
set "NODE_TLS_REJECT_UNAUTHORIZED=1"
"%~dp0runtime\node.exe" local/diagnose-connection.mjs
pause
