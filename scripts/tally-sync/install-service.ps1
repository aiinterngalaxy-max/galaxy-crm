# Keeps the Tally -> CRM sync running on this PC: registers a Windows scheduled task that starts it when you log in
# and checks every 30 minutes that it is still alive (a second copy is never started). Run it with install-service.bat.
# Needs: Node.js installed, and config.json in this folder.
$ErrorActionPreference = 'Stop'

$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not (Test-Path (Join-Path $dir 'config.json'))) { throw "config.json not found in $dir" }
$node = (Get-Command node -ErrorAction Stop).Source
$name = 'Tally CRM sync'
$user = "$env:USERDOMAIN\$env:USERNAME"

# Hidden window; everything it prints goes to sync.log in this folder.
$command = "& '$node' sync.mjs *>> sync.log"
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -WorkingDirectory $dir `
  -Argument ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -Command "' + $command + '"')

$atLogon = New-ScheduledTaskTrigger -AtLogOn -User $user
$every30 = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 30) -RepetitionDuration (New-TimeSpan -Days 3650)

$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 5)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $name -Action $action -Trigger @($atLogon, $every30) -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $name

Write-Host ''
Write-Host "Done. '$name' is installed and started. It runs from: $dir"
Write-Host 'It starts at every log-in and is re-checked every 30 minutes.'
Write-Host 'To see what it is doing, open sync.log in this folder (or run: type sync.log).'
