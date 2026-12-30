@echo off
setlocal
cd /d "%~dp0"
if /i "%~1"=="--compat" (
  node.exe tools/preview.mjs --pool
  if errorlevel 1 exit /b 1
  exit /b 0
)
where pwsh.exe >nul 2>nul
if errorlevel 1 (
  echo PowerShell 7.4 or later is required for local Windows enrollment.
  pause
  exit /b 1
)
echo Orethium Build 39 - Native Rust services. Disposable test assets only.
echo Verify the genesis printed below. Press Ctrl+C here to stop.
set "enroll="
if not exist "%LOCALAPPDATA%\Orethium\private-devnet-39" set "enroll=-Initialize"
pwsh.exe -NoLogo -NoProfile -File "%~dp0Start-Rust.ps1" %enroll% -ReaderPort 27219 -GatewayPort 27218 -EnableMarketArchive -EnableLocalFaucet
if errorlevel 1 (
  echo Check the verified binary, ports and saved enrollment before restarting.
  pause
  exit /b 1
)
endlocal
