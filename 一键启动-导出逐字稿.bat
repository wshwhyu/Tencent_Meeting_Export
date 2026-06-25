@echo off
setlocal
chcp 65001 >nul
title Tencent Meeting Transcript Exporter
cd /d "%~dp0"

echo ================================================
echo Tencent Meeting Transcript Exporter
echo ================================================
echo Working directory:
echo %CD%
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo ERROR: Node.js was not found. Please install Node.js first.
  echo Download: https://nodejs.org/
  pause
  exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
  echo ERROR: npm was not found. Please reinstall Node.js.
  pause
  exit /b 1
)

if not exist node_modules\playwright-core (
  echo [1/2] Installing dependencies. This is only needed once.
  call npm install --cache "%CD%\.npm-cache"
  if errorlevel 1 (
    echo.
    echo ERROR: Dependency installation failed.
    echo Please keep this window open and send the error text to Codex.
    pause
    exit /b 1
  )
  echo.
)

echo [2/2] Starting exporter...
echo.
node export-transcripts.js
set EXIT_CODE=%ERRORLEVEL%
echo.
if not "%EXIT_CODE%"=="0" (
  echo Exporter exited with code %EXIT_CODE%.
  echo Please keep this window open and send the error text to Codex.
) else (
  echo Exporter finished.
)
echo.
pause
exit /b %EXIT_CODE%
