@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-Cue.ps1" %*
if %errorlevel% neq 0 pause
