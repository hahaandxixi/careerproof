@echo off
setlocal
cd /d "%~dp0"
rem Let Windows PowerShell load its own modules when launched from PowerShell 7.
set "PSModulePath="

rem Thin entry for the normal environment. All parameters are forwarded to Start-Local.ps1,
rem which stays the single implementation: preflight, build reuse, migrations, services and
rem stop all live there. Nothing is installed, reset or started twice by this wrapper.
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-Local.ps1" %*
if errorlevel 1 (
  echo.
  echo CareerProof did not start. See the error above.
  if "%~1"=="" pause
  exit /b 1
)

exit /b 0
