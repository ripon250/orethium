@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
 echo Install Node.js 24.21 or later to run the preview.
 pause
 exit /b 1
)
echo Orethium devnet - four validators, read-only Explorer and pool viewer.
echo The first run creates a separate encrypted test pool account. Mining stays off.
node.exe tools/preview.mjs --pool
if errorlevel 1 (
 echo Check for an existing preview or an occupied port before trying again.
 pause
 exit /b 1
)
endlocal
