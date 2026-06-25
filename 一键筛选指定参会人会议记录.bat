@echo off
setlocal

set "SCRIPT_DIR=%~dp0"
cd /d "%SCRIPT_DIR%"
if errorlevel 1 (
  echo Failed to enter script directory: %SCRIPT_DIR%
  pause
  exit /b 1
)

echo ================================================
echo Tencent Meeting Participant Meeting Filter
echo ================================================
echo Press Enter when asked to use the default participant.
echo Default participant: shuangjie
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%filter-meetings-by-participant.ps1"
set "EXIT_CODE=%ERRORLEVEL%"

echo.
if not "%EXIT_CODE%"=="0" (
  echo Filter failed. Exit code: %EXIT_CODE%
)
pause
exit /b %EXIT_CODE%
