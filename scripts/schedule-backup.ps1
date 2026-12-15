# Runs the database backup every day on this Windows computer (Task Scheduler, no cost, no administrator needed).
#   npm run db:backup:schedule                 every day at 17:00
#   npm run db:backup:schedule -- -At 20:30    another time
#   npm run db:backup:schedule -- -Remove      stop the daily backup
# If the computer is off at that time, the backup runs soon after it is next on and signed in.
param([string]$At = "17:00", [switch]$Remove)
$ErrorActionPreference = "Stop"
$name = "TutorLink database backup"
if ($Remove) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
  Write-Output "The daily backup is switched off. The backups already made are still there."
  exit 0
}
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node.exe).Source
# conhost --headless: no window pops up every day.
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument "--headless `"$node`" `"$root\scripts\db-backup.mjs`" --scheduled" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RunOnlyIfNetworkAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description "Copies the live TutorLink database to this computer (scripts/db-backup.mjs)." -Force | Out-Null
Write-Output "The backup runs every day at $At."
