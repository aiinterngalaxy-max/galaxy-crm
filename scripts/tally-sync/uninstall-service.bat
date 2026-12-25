@echo off
rem Double-click to stop and remove the Tally CRM sync scheduled task.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Stop-ScheduledTask -TaskName 'Tally CRM sync' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName 'Tally CRM sync' -Confirm:$false; Write-Host 'Removed.'"
pause
