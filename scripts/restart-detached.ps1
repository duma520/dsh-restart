#Requires -Version 5.1
param(
    # Substring (or full name) of the app process to stop and relaunch.
    [string]$ProcessName = 'DeepSeek Harness',
    # Full path to the executable. When omitted the worker resolves it from the
    # running process before stopping anything.
    [string]$Exe,
    # Seconds the detached worker waits before it stops anything.
    [int]$DelaySeconds = 10,
    # Seconds it lets the fresh process run before sampling evidence.
    [int]$WarmupSeconds = 120,
    # Optional log file to count new events in. Relative paths resolve against
    # -WorkDir.
    [string]$LogPath,
    # Report file the worker appends to. Defaults to <WorkDir>\restart-report.txt.
    [string]$ReportPath,
    # Optional verification command run at the end, e.g.
    #   -VerifyCommand 'node probes\verify-live.mjs'
    [string]$VerifyCommand,
    # Optional build artifact whose mtime proves whether the new code loaded.
    [string]$BuildArtifact,
    # JSON file the notifier plugin polls: written by the worker right before it
    # stops the app, so "about to restart" reaches the user while a process still
    # exists to send it.
    # Defaults to the shared path both plugins agree on. It is a default rather
    # than a required argument on purpose: every caller that forgot to pass it used
    # to get a silent restart with no announcement, and the bug looked like "the
    # feature does not work" instead of "this caller forgot a flag".
    [string]$NoticePath = "$env:USERPROFILE\.dsh\dsh-restart\restart-notice.json",
    # Schedule task to re-deliver once the new process is up. Must be forwarded:
    # a launcher that silently drops it produces restarts that never resume, and
    # the symptom (nothing happens after restart) points at the wrong component.
    [string]$ResumeScheduleId,
    [string]$WorkDir
)
<#
  Launch a supervised restart so that the worker is NOT a descendant of the app.

  Why a separate launcher exists
  -----------------------------
  Starting the worker with `Start-Process` from a shell that is itself a child of
  the app process tree does not survive the restart. The app stops its whole tree
  (Windows job object), so the worker dies together with the process it was
  supposed to bring back: the evidence file stops at "Stopping ..." and nothing
  ever starts again. That failure is silent and looks like "the restart just did
  not happen".

  Win32_Process.Create hands the new process to WmiPrvSE, a provider host the app
  does not own and cannot kill, so the worker survives the restart it performs.

  Usage
  -----
    powershell -NoProfile -ExecutionPolicy Bypass -File restart-detached.ps1 `
      -ProcessName 'DeepSeek Harness' -DelaySeconds 10 -WarmupSeconds 120 `
      -LogPath "$env:USERPROFILE\.dsh\myplugin\logs\plugin.log" `
      -VerifyCommand 'node probes\verify-live.mjs'

  This launcher returns immediately. The worker keeps running after the app exits.
#>
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$worker = Join-Path $here 'supervised-restart.ps1'
if (-not (Test-Path -LiteralPath $worker)) {
    Write-Error "worker not found: $worker"
    exit 1
}
if ([string]::IsNullOrWhiteSpace($WorkDir)) { $WorkDir = (Get-Location).Path }
if (-not (Test-Path -LiteralPath $WorkDir)) {
    Write-Error "work dir not found: $WorkDir"
    exit 1
}

$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = @(
    '"{0}"' -f $ps
    '-NoProfile'
    '-ExecutionPolicy Bypass'
    '-File "{0}"' -f $worker
    '-ProcessName "{0}"' -f $ProcessName
    '-DelaySeconds {0}' -f $DelaySeconds
    '-WarmupSeconds {0}' -f $WarmupSeconds
    '-WorkDir "{0}"' -f $WorkDir
)
if (-not [string]::IsNullOrWhiteSpace($Exe)) { $arguments += '-Exe "{0}"' -f $Exe }
if (-not [string]::IsNullOrWhiteSpace($LogPath)) { $arguments += '-LogPath "{0}"' -f $LogPath }
if (-not [string]::IsNullOrWhiteSpace($ReportPath)) { $arguments += '-ReportPath "{0}"' -f $ReportPath }
if (-not [string]::IsNullOrWhiteSpace($VerifyCommand)) { $arguments += '-VerifyCommand "{0}"' -f $VerifyCommand }
if (-not [string]::IsNullOrWhiteSpace($BuildArtifact)) { $arguments += '-BuildArtifact "{0}"' -f $BuildArtifact }
if (-not [string]::IsNullOrWhiteSpace($NoticePath)) { $arguments += '-NoticePath "{0}"' -f $NoticePath }
if (-not [string]::IsNullOrWhiteSpace($ResumeScheduleId)) { $arguments += '-ResumeScheduleId "{0}"' -f $ResumeScheduleId }
$commandLine = $arguments -join ' '

$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine      = $commandLine
    CurrentDirectory = $WorkDir
}

if ($result.ReturnValue -ne 0) {
    Write-Error "Win32_Process.Create failed with return value $($result.ReturnValue)"
    exit 1
}

Write-Output "detached worker pid : $($result.ProcessId)"
Write-Output 'parent is now WmiPrvSE, not this app tree'
Write-Output "process             : $ProcessName"
Write-Output "delay ${DelaySeconds}s, warmup ${WarmupSeconds}s"
if ([string]::IsNullOrWhiteSpace($ReportPath)) {
    Write-Output "evidence will land in: $(Join-Path $WorkDir 'restart-report.txt')"
} else {
    Write-Output "evidence will land in: $ReportPath"
}
Write-Output ''
Write-Output 'This launcher returns immediately; the worker keeps running after the app exits.'
