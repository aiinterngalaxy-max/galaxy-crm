# Keeps the native voice agent alive: every 30 s, if no main.py agent process exists, start it (with the env it needs).
# Started at logon by the Startup-folder launcher GalaxyVoiceKeepalive.vbs. Log: data\keepalive.log
# NOTE: the agent's command line is relative (".venv-native\Scripts\python.exe main.py"), so match on main.py only.
$d = 'C:\Users\Welcome\OneDrive\Desktop\galaxy-crm\voice-server'
$me = $PID
# only one keep-alive at a time
$others = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'powershell.exe' -and $_.CommandLine -match 'keepalive\.ps1' -and $_.ProcessId -ne $me }
if ($others) { exit }
while ($true) {
  $running = Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -match 'main\.py' -and $_.CommandLine -notmatch 'spawn_main' }
  if (-not $running) {
    Add-Content "$d\data\keepalive.log" "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') agent not running, starting"
    Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "cmd.exe /c `"$d\run_native_hidden.cmd`""; CurrentDirectory = $d } | Out-Null
    Start-Sleep -Seconds 60
  }
  Start-Sleep -Seconds 30
}
