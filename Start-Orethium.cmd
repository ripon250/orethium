@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
 echo Install Node.js 24.21 or later to run Orethium.
 pause
 exit /b 1
)
echo Orethium local devnet - test assets only
if not defined OTH_PORT set "OTH_PORT=19748"
echo Wait for the local node address. Press Ctrl+C here to stop.
node.exe server.mjs
if errorlevel 1 (
 echo Check the node settings and available port before trying again.
 pause
 exit /b 1
)
endlocal
