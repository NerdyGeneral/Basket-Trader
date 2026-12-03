@echo off
setlocal
title Basket Studio - Stop local server
cd /d "%~dp0"
if not exist "local\stop.mjs" (
  echo Extract the entire updated Basket Studio ZIP before using this stop control.
  pause
  exit /b 1
)
set "BASKET_NODE=%~dp0runtime\node.exe"
if exist "%BASKET_NODE%" goto stop_server
where node >nul 2>nul
if errorlevel 1 (
  echo This folder does not include the portable runtime.
  echo Extract the entire Basket-Studio-Windows.zip archive, then try again.
  pause
  exit /b 1
)
set "BASKET_NODE=node"
:stop_server
"%BASKET_NODE%" local\stop.mjs
set "BASKET_STOP_RESULT=%ERRORLEVEL%"
echo.
if "%BASKET_STOP_RESULT%"=="0" echo You can close this window. To start again, use start-windows.cmd.
pause
exit /b %BASKET_STOP_RESULT%
