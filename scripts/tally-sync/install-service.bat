@echo off
rem Double-click to install the Tally CRM sync as a scheduled task. Close any open "node sync.mjs" window first.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-service.ps1"
pause
