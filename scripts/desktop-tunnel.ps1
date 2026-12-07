[CmdletBinding()]
param(
    [ValidateSet('Start', 'Stop', 'Status', 'Restart')][string]$Action = 'Start',
    # Kept because both desktop shortcuts pass it. The shortcuts open a console
    # window that closes the instant the script exits, so without a pause a
    # failure flashes past unread. Declaring it here is also what made the
    # shortcuts work again: an undeclared switch makes PowerShell reject the
    # whole invocation with NamedParameterNotFound, so every double-click failed
    # before this script ran a single line.
    [switch]$PauseOnError
)

# Wraps scripts/winmcp-daemon.mjs for the desktop shortcuts.
#
# The previous wrapper (desktop-tunnel.ps1) started one server + one connector,
# then threw and parked on Read-Host when either exited. A dead service kept a
# live-looking window, kept its log files open, and never came back. The daemon
# it now launches restarts its own children, so this script only has to hand off
# and report.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$daemon = Join-Path $root 'scripts\winmcp-daemon.mjs'
$lock = Join-Path $root 'logs\winmcp-daemon.lock'

function Get-DaemonPid {
    if (-not (Test-Path -LiteralPath $lock)) { return $null }
    try {
        $record = Get-Content -LiteralPath $lock -Raw | ConvertFrom-Json
        $daemonPid = [int]$record.pid
    } catch { return $null }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$daemonPid" -ErrorAction SilentlyContinue
    if (-not $proc) { return $null }
    if ($proc.CommandLine -notmatch 'winmcp-daemon') { return $null }
    return $daemonPid
}

try {
switch ($Action) {
    'Status' {
        $daemonPid = Get-DaemonPid
        if ($daemonPid) {
            Write-Host "WinMCP daemon is running. PID: $daemonPid"
            foreach ($port in 3000, 3012, 3020) {
                $state = try {
                    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/health" -TimeoutSec 3 -UseBasicParsing
                    "$($r.StatusCode)"
                } catch { "down" }
                Write-Host ("  port {0}: {1}" -f $port, $state)
            }
        } else {
            Write-Host 'WinMCP daemon is not running.'
            exit 1
        }
        exit 0
    }
    'Stop' {
        $daemonPid = Get-DaemonPid
        if (-not $daemonPid) {
            Write-Host 'WinMCP daemon is not running.'
            exit 0
        }
        Write-Host "Stopping WinMCP daemon PID $daemonPid"
        & taskkill.exe /F /T /PID $daemonPid | Out-Null
        $deadline = [DateTime]::UtcNow.AddSeconds(20)
        while ((Get-DaemonPid) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 300 }
        if (Get-DaemonPid) { throw 'The WinMCP daemon did not stop within 20 seconds.' }
        Write-Host 'WinMCP daemon stopped.'
        exit 0
    }
    'Restart' {
        $daemonPid = Get-DaemonPid
        if ($daemonPid) {
            # This worker was launched by the panel and must survive the restart.
            # Stop only the supervisor; its replacement takes over the old children.
            Stop-Process -Id $daemonPid -Force -ErrorAction Stop
            $deadline = [DateTime]::UtcNow.AddSeconds(20)
            while ((Get-DaemonPid) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 300 }
            if (Get-DaemonPid) { throw 'The old WinMCP daemon did not exit.' }
        }
        $node = (Get-Command node.exe -ErrorAction Stop).Source
        Start-Process -FilePath $node -ArgumentList ('"' + $daemon + '"') -WorkingDirectory $root -WindowStyle Hidden
        exit 0
    }
    'Start' {
        $existing = Get-DaemonPid
        if ($existing) {
            Write-Host "WinMCP daemon is already running. PID: $existing"
            # Double-clicking again is the natural way to reopen the panel, so
            # treat it as "show me the panel" rather than doing nothing.
            $url = "http://127.0.0.1:3101/"
            Write-Host "Opening the control panel: $url"
            try { Start-Process $url } catch { Write-Host "Could not open a browser; visit $url" }
            exit 0
        }
        if (-not (Test-Path -LiteralPath $daemon -PathType Leaf)) { throw "Missing $daemon." }
        $node = (Get-Command node.exe -ErrorAction Stop).Source
        $proc = Start-Process -FilePath $node -ArgumentList $daemon -WorkingDirectory $root -WindowStyle Hidden -PassThru
        Write-Host "WinMCP daemon starting. PID: $($proc.Id)"
        # Report readiness once, then hand off: the daemon is the supervisor.
        $deadline = [DateTime]::UtcNow.AddSeconds(60)
        while ([DateTime]::UtcNow -lt $deadline) {
            try {
                $health = Invoke-RestMethod -Uri 'http://127.0.0.1:3000/health' -TimeoutSec 2
                if ($health.status -eq 'ok') {
                    Write-Host 'Local WinMCP is ready on 127.0.0.1:3000.'
                    Write-Host 'Cloudflared + OAuth services are supervised by the daemon (logs\daemon.log).'
                    # Open the control panel once the server is actually up, so the
                    # operator lands on a page that can already show real state
                    # rather than a "services down" screen.
                    $panelPort = 3101
                    $panelDeadline = [DateTime]::UtcNow.AddSeconds(15)
                    while ([DateTime]::UtcNow -lt $panelDeadline) {
                        try {
                            $null = Invoke-RestMethod -Uri "http://127.0.0.1:$panelPort/api/state" -TimeoutSec 2
                            break
                        } catch { Start-Sleep -Milliseconds 400 }
                    }
                    $panelUrl = "http://127.0.0.1:$panelPort/"
                    Write-Host "Opening the control panel: $panelUrl"
                    try { Start-Process $panelUrl } catch { Write-Host "Could not open a browser; visit $panelUrl" }
                    exit 0
                }
            } catch { }
            Start-Sleep -Milliseconds 500
        }
        throw 'WinMCP did not become healthy within 60 seconds. See logs\daemon.log.'
    }
}
} catch {
    # The shortcut runs in a console that closes as soon as the script exits, so
    # a failure would otherwise vanish. Report it, then honour -PauseOnError.
    [Console]::Error.WriteLine($_.Exception.Message)
    if ($PauseOnError) {
        [void](Read-Host 'Press Enter to close')
    }
    exit 1
}
