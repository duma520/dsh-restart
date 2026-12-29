#Requires -Version 5.1
param(
    # Substring (or full name) of the app process to stop and relaunch.
    [string]$ProcessName = 'DeepSeek Harness',
    # Full path to the executable. When omitted it is resolved from the running
    # process *before* anything is stopped (Get-Process.Path is unreadable after).
    [string]$Exe,
    # Wait this long before touching anything, so a pending reply reaches the
    # screen first.
    [int]$DelaySeconds = 10,
    # How long to let the fresh process run before sampling evidence.
    [int]$WarmupSeconds = 120,
    # Optional log file; only bytes written after the restart are counted.
    [string]$LogPath,
    # Report file. Defaults to <WorkDir>\restart-report.txt.
    [string]$ReportPath,
    # Optional build artifact whose mtime answers "did the new code actually
    # load?" - the single most useful evidence a restart can produce.
    [string]$BuildArtifact,
    # Optional command run at the end (via cmd /c), e.g. a verification script.
    [string]$VerifyCommand,
    # JSON file the notifier plugin reads ("is the app about to restart, and did
    # it come back?"). Written here right before Stop-Process because the app's
    # own process cannot announce its own death.
    # Defaults to the shared path both plugins agree on. It is a default rather
    # than a required argument on purpose: every caller that forgot to pass it used
    # to get a silent restart with no announcement, and the bug looked like "the
    # feature does not work" instead of "this caller forgot a flag".
    [string]$NoticePath = "$env:USERPROFILE\.dsh\dsh-restart\restart-notice.json",
    # Schedule task to deliver as soon as the new process is up. Empty = no
    # resume. Written as a marker file BEFORE Stop-Process because after that
    # point no JS in this app is alive to write anything - and the worker itself
    # is the only component that survives (it is not in the app's process tree).
    # This used to live only in the plugin's API path, which meant every direct
    # script invocation (which is how unattended restarts are triggered) silently
    # lost auto-resume.
    [string]$ResumeScheduleId,
    # Test-only: stop at the "would launch" point and skip Start-Process.
    # Exists because testing this script with a stand-in exe (notepad) actually
    # LAUNCHES that program every run - three stray notepads appeared on the
    # user's desktop that way. A test hook belongs here, not in a caller.
    [switch]$SkipLaunch,
    [string]$WorkDir
)
<#
  Restart a desktop app unattended, then leave an evidence file behind.

  Why this cannot be done from inside the agent
  --------------------------------------------
  Host-side plugin logic is bundled into one JS file the app loads once at
  process start. Closing the window, refreshing the page and reloading the
  plugin all keep the old module in memory. Only a full process exit picks up a
  new build - and the agent runs inside that very process, so it cannot kill it
  and keep talking.

  This worker must therefore be started by restart-detached.ps1 (WMI), never with
  Start-Process from the app's own tree: the app stops its whole process tree, so
  a plain child worker would die together with the process it is meant to revive.

  Everything learned is appended to the report file, so a later session can judge
  the restart without re-deriving it: build time vs process start time (did the
  new code actually load?), per-event log tallies, and an optional verify command.
#>
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($WorkDir)) { $WorkDir = (Get-Location).Path }
if ([string]::IsNullOrWhiteSpace($ReportPath)) { $ReportPath = Join-Path $WorkDir 'restart-report.txt' }
$report = $ReportPath
$reportDir = Split-Path -Parent $report
if (-not [string]::IsNullOrWhiteSpace($reportDir) -and -not (Test-Path -LiteralPath $reportDir)) {
    New-Item -ItemType Directory -Path $reportDir -Force | Out-Null
}

function Say([string[]]$lines) {
    # Tee-Object would write UTF-16LE, which most tools (node, python, the
    # editor that opens this report next session) cannot read without a
    # conversion step. Evidence nobody can open is not evidence: write UTF-8.
    foreach ($line in $lines) {
        $line | Out-Host
        Add-Content -LiteralPath $report -Value $line -Encoding UTF8
    }
}

# Resolve the executable from the process that is actually running. Asking the
# live process is the only portable answer: install locations differ per machine,
# and a hardcoded path is exactly what a release path gate refuses to ship.
function Resolve-AppExe {
    param([string]$Explicit, [object[]]$Running)
    if ($Explicit) { return $Explicit }
    foreach ($p in $Running) {
        try { if ($p.Path) { return $p.Path } } catch { }
    }
    $cmd = Get-Command $ProcessName -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    return $null
}

Say @('', "=== supervised restart  $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ===", '')
Say @("target: $ProcessName")
Say @("workdir: $WorkDir")

$built = $null
if ($BuildArtifact) {
    if (Test-Path -LiteralPath $BuildArtifact) {
        $built = (Get-Item -LiteralPath $BuildArtifact).LastWriteTime
        Say @("build : $BuildArtifact  $($built.ToString('yyyy-MM-dd HH:mm:ss'))")
    } else {
        Say @("build : WARNING - not found: $BuildArtifact")
    }
}

$before = @()
try { $before = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue) } catch { }
# Sort-Object puts $null first, so one unreadable StartTime used to make this
# whole worker die on a NullReferenceException before it ever stopped anything -
# the report then stopped at the build line and the app kept running old code.
# Drop the unreadable entries and say how many were unreadable.
$stamped = @($before | Where-Object { $null -ne $_.StartTime })
$unreadable = $before.Count - $stamped.Count
$suffix = if ($unreadable -gt 0) { ", $unreadable without a readable start time" } else { '' }
if ($before.Count -eq 0) {
    Say @('before: not running')
} elseif ($stamped.Count -gt 0) {
    $oldest = ($stamped | Sort-Object StartTime | Select-Object -First 1).StartTime
    Say @("before: $($before.Count) process(es), oldest $($oldest.ToString('yyyy-MM-dd HH:mm:ss'))$suffix")
} else {
    Say @("before: $($before.Count) process(es), no readable start time$suffix")
}

# Only count log bytes written from here on, so tallies describe the fresh
# process instead of the old one's noise.
$logBefore = if ($LogPath -and (Test-Path -LiteralPath $LogPath)) { (Get-Item -LiteralPath $LogPath).Length } else { 0 }

$exe = Resolve-AppExe -Explicit $Exe -Running $before
if ([string]::IsNullOrWhiteSpace($exe)) {
    Say @('ERROR: cannot determine the executable; pass -Exe <path>')
    exit 1
}
Say @("exe   : $exe")
if (-not (Test-Path -LiteralPath $exe)) {
    Say @("ERROR: not found: $exe")
    exit 1
}

Say @('', "waiting ${DelaySeconds}s before stopping anything...")
Start-Sleep -Seconds $DelaySeconds

# Announce the restart *before* killing anything: once Stop-Process runs, the
# app's own process is gone and cannot report anything. A notifier plugin polls
# this file, so it must exist while there is still a process to notice it.
if (-not [string]::IsNullOrWhiteSpace($NoticePath)) {
    try {
        $noticeDir = Split-Path -Parent $NoticePath
        if ($noticeDir -and -not (Test-Path -LiteralPath $noticeDir)) {
            New-Item -ItemType Directory -Path $noticeDir -Force | Out-Null
        }
        $payload = [ordered]@{
            version     = 1
            phase       = 'imminent'
            at          = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
            processName = $ProcessName
        }
        # NOT Set-Content -Encoding UTF8: on PowerShell 5.1 that writes a BOM, and a
        # JSON reader that does not strip it fails to parse the whole file. The
        # notifier plugin runs on Node, where JSON.parse throws on a leading U+FEFF.
        $json = $payload | ConvertTo-Json -Compress
        [System.IO.File]::WriteAllText($NoticePath, $json, (New-Object System.Text.UTF8Encoding($false)))
        Say @("announced: $NoticePath (imminent)")
        # The notifier polls this file from inside the app, so writing it is not
        # enough: the very next statement kills the process that would send the
        # message. Wait for the notifier's ACK FILE, not for a guessed number of
        # seconds.
        #
        # A fixed sleep was the original design and it was wrong: it assumed the
        # send finishes in 4s. Sending is account resolution + network round trip
        # + possible retry, so on a slow machine or a bad network the process got
        # killed mid-send -- which is exactly "you get the after-restart message
        # but never the before-restart one". The ACK is a fact, the sleep was a
        # guess. Cap it so a broken notifier cannot block the restart forever.
        # Only wait when the notifier is actually looking. Reading its config is
        # cheap and it saves a pointless 20s stall on every restart for anyone who
        # does not run dsh-turn-notify at all, or has turned the switch off.
        # "Cannot tell" counts as "not looking": a missing config means the plugin
        # either is not installed or never wrote one, and in both cases nobody will
        # consume the notice.
        $ackPath = Join-Path (Split-Path -Parent $NoticePath) 'restart-notice-ack.json'
        Remove-Item -LiteralPath $ackPath -ErrorAction SilentlyContinue
        $notifierWants = $false
        $notifyCfg = Join-Path $env:USERPROFILE '.dsh\dsh-turn-notify\config.json'
        if (Test-Path -LiteralPath $notifyCfg) {
            try {
                $cfg = Get-Content -LiteralPath $notifyCfg -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($null -ne $cfg.triggers -and $cfg.triggers.restartNotice -eq $true -and $cfg.enabled -ne $false) {
                    $notifierWants = $true
                }
            } catch {
                $notifierWants = $false
            }
        }
        $waitMs = 0
        if ($notifierWants) {
            while ($waitMs -lt 20000 -and -not (Test-Path -LiteralPath $ackPath)) {
                Start-Sleep -Milliseconds 200
                $waitMs += 200
            }
        } else {
            Say @("notifier is not watching (restartNotice off or plugin absent) - not waiting")
        }
        # Only report an ACK verdict when a wait actually happened. Printing
        # "no notice ACK within 20000ms" right after "not waiting" is a lie: no
        # second was spent, and a reader of this file would chase a notifier
        # problem that does not exist.
        if ($notifierWants) {
            if (Test-Path -LiteralPath $ackPath) {
                Say @("notice acknowledged by notifier after ${waitMs}ms")
            } else {
                Say @("no notice ACK within 20000ms - stopping anyway (notifier may be off)")
            }
        }
    } catch {
        # A failed announcement must never stop the restart itself.
        Say @("WARNING: could not write restart notice: $($_.Exception.Message)")
    }
}

# Arm auto-resume before anything is stopped. Failure must never block the
# restart, but it has to be visible: a silent failure looks exactly like
# "auto-resume is broken" later on.
if (-not [string]::IsNullOrWhiteSpace($ResumeScheduleId)) {
    try {
        $markerDir = Join-Path $env:USERPROFILE '.dsh\dsh-restart'
        if (-not (Test-Path -LiteralPath $markerDir)) { New-Item -ItemType Directory -Path $markerDir -Force | Out-Null }
        $markerPath = Join-Path $markerDir 'pending-resume.json'
        # version must match MARKER_VERSION in lib/resume.js or the plugin discards it.
        $marker = [ordered]@{
            version      = 1
            writtenAt    = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
            scheduleId   = $ResumeScheduleId
            delaySeconds = $DelaySeconds
            processName  = $ProcessName
        }
        [System.IO.File]::WriteAllText($markerPath, ($marker | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))
        Say @("resume armed for $ResumeScheduleId")
    } catch {
        Say @("WARNING: could not arm resume: $($_.Exception.Message)")
    }
} else {
    Say @("resume not armed (no -ResumeScheduleId)")
}

Say @("Stopping $ProcessName (all processes)...")
try { Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Stop-Process -Force } catch { }
Start-Sleep -Seconds 8
$left = @()
try { $left = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue) } catch { }
Say @("stopped: $($left.Count) left")

if ($SkipLaunch) {
    Say @("SkipLaunch: would launch $exe (not starting it)")
    Say @("done (dry run)")
    exit 0
}
Start-Process -FilePath $exe | Out-Null
Say @("launched, waiting ${WarmupSeconds}s for startup...")
Start-Sleep -Seconds $WarmupSeconds

$after = @()
try { $after = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue) } catch { }
if ($after.Count -gt 0) {
    $newest = ($after | Sort-Object StartTime | Select-Object -Last 1).StartTime
    Say @("after : $($after.Count) process(es), newest $($newest.ToString('yyyy-MM-dd HH:mm:ss'))")
    if ($null -ne $built) {
        # The whole point of the restart: the process must be newer than the
        # artifact it is supposed to be running.
        if ($newest -lt $built) {
            Say @('WARNING: the newest process started BEFORE the build - still old code')
        } else {
            Say @('OK: the newest process started after the build - new code is loaded')
        }
    } else {
        Say @("newest process is ${WarmupSeconds}s+ old - it is the one this worker launched")
    }
} else {
    Say @('after : NOT RUNNING (start it manually)')
}

if ($LogPath) {
    Say @('', "--- log events since the restart ($LogPath) ---")
    if (Test-Path -LiteralPath $LogPath) {
        $fs = [System.IO.File]::Open($LogPath, 'Open', 'Read', 'ReadWrite')
        try {
            $fs.Position = $logBefore
            $reader = New-Object System.IO.StreamReader($fs)
            $fresh = $reader.ReadToEnd()
        } finally { $fs.Dispose() }
        $rows = @($fresh -split "`n" | Where-Object { $_.Trim() })
        Say @("new log lines: $($rows.Count)")
        foreach ($name in 'plugin.preset_failure', 'plugin.baseline_skipped', 'plugin.baseline_unavailable', 'plugin.detector_invalid_output', 'plugin.generation_stale', 'plugin.scope_unavailable') {
            $hits = @($rows | Where-Object { $_ -like "*$name*" })
            Say @(("  {0,-32} {1}" -f $name, $hits.Count))
            $hits | Select-Object -First 2 | ForEach-Object {
                $cut = [Math]::Min(300, $_.Length)
                Say @("      $($_.Substring(0, $cut))")
            }
        }
    } else {
        Say @("ERROR: log not found: $LogPath")
    }
}

if ($VerifyCommand) {
    Say @('', "--- verify command ---")
    Say @("> $VerifyCommand")
    # Windows PowerShell 5.1 decodes a native child's stdout with the console
    # code page (GBK on this machine), not UTF-8. A verify script that prints a
    # Chinese or typographic character then lands in the report as mojibake -
    # evidence you cannot read is evidence you cannot trust. Force UTF-8 around
    # the call and put the old encoding back so nothing else changes.
    $savedEncoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
        $output = & cmd /c $VerifyCommand 2>&1
        foreach ($line in @($output)) { Say @("$line") }
    } catch {
        Say @("verify failed: $($_.Exception.Message)")
    } finally {
        [Console]::OutputEncoding = $savedEncoding
    }
}

Say @('', "done at $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')")
Say @("report: $report")
exit 0
