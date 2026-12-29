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
echo Native Rust committee. Use Start-Preview.cmd for the separate web Devnet.
echo Wait for the local RPC and genesis record. Press Ctrl+C here to stop.
node.exe tools/devnet.mts
if errorlevel 1 (
 echo Check the node settings and available port before trying again.
 pause
 exit /b 1
)
endlocal
