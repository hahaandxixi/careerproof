@echo off
call "%~dp0Start-Local.cmd" -WithDemo %*
exit /b %errorlevel%
