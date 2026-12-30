@echo off
setlocal
rem Internal Orca launcher. Set ORCA_INTERNAL_ORIGIN or pass the origin as the first argument.
if "%ORCA_INTERNAL_ORIGIN%"=="" if not "%~1"=="" set "ORCA_INTERNAL_ORIGIN=%~1"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch-orca-internal.ps1" %*
exit /b %ERRORLEVEL%
