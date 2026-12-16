# 启动浏览器中继服务（独立进程组，不与 DSH / Muse 争进程树）
#
# Why a launcher instead of `node bridge-server.mjs` directly:
#   - a dedicated Windows job object keeps the bridge out of this shell's
#     process tree, so closing a terminal or restarting DSH does not take it down
#   - the pid is written to a file so stop/status work without hunting processes
#   - single-instance: starting twice is a no-op instead of a port collision

[CmdletBinding()]
param(
    [ValidateSet('Start', 'Stop', 'Status', 'Restart')][string]$Action = 'Start',
    [ValidateRange(1, 65535)][int]$Port = $(if ($env:BROWSER_BRIDGE_PORT) { [int]$env:BROWSER_BRIDGE_PORT } else { 9334 }),
    [string]$DataRoot = $env:WINMCP_DATA_ROOT
)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$server = Join-Path $here 'server\bridge-server.mjs'
$codeRoot = Split-Path -Parent $here
if (-not $DataRoot) {
    $selection = Join-Path $codeRoot 'data-root.json'
    if (Test-Path -LiteralPath $selection) {
        $DataRoot = (Get-Content -LiteralPath $selection -Raw | ConvertFrom-Json).root
    } elseif (Test-Path -LiteralPath (Join-Path $codeRoot 'runtime.json')) {
        $DataRoot = Join-Path $codeRoot 'data'
    } else {
        $DataRoot = $codeRoot
    }
}
$env:WINMCP_DATA_ROOT = [System.IO.Path]::GetFullPath($DataRoot)
$env:BRIDGE_PORT = [string]$Port
$state = Join-Path $env:WINMCP_DATA_ROOT 'browser-bridge'
$pidFile = Join-Path $state ".bridge-${Port}.pid"
$outLog = Join-Path $state "logs\bridge-${Port}.out.log"
$errLog = Join-Path $state "logs\bridge-${Port}.err.log"

function Get-BridgePid {
    if (-not (Test-Path -LiteralPath $pidFile)) { return $null }
    $raw = (Get-Content -LiteralPath $pidFile -Raw).Trim()
    if (-not $raw) { return $null }
    $candidate = 0
    if (-not [int]::TryParse($raw, [ref]$candidate) -or $candidate -le 0) { return $null }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$candidate" -ErrorAction SilentlyContinue
    if (-not $proc) { return $null }
    if ($proc.CommandLine -notmatch [regex]::Escape('"' + $server + '"')) { return $null }
    return $candidate
}

function Test-PortInUse([int]$p) {
    return [bool](Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue)
}

switch ($Action) {
    'Status' {
        $id = Get-BridgePid
        if (-not $id) {
            Write-Host 'Browser bridge is not running.'
            exit 1
        }
        Write-Host "Browser bridge is running. PID: $id"
        try {
            $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 4
            $count = @($health.profiles).Count
            Write-Host "  connected profiles: $count"
            foreach ($profile in @($health.profiles)) {
                Write-Host ("  - {0}  {1}" -f $profile.profile, $profile.url)
            }
        } catch {
            Write-Host "  health check failed: $($_.Exception.Message)"
        }
        exit 0
    }

    'Stop' {
        $id = Get-BridgePid
        if (-not $id) {
            Write-Host 'Browser bridge is not running.'
            Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
            exit 0
        }
        Write-Host "Stopping browser bridge PID $id"
        # /T kills the whole tree, /F forces. The job object is released with it.
        & taskkill.exe /F /T /PID $id | Out-Null
        Start-Sleep -Milliseconds 500
        Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
        Write-Host 'Stopped.'
        exit 0
    }

    { $_ -in 'Start', 'Restart' } {
        $existing = Get-BridgePid
        if ($existing -and $Action -eq 'Start') {
            Write-Host "Browser bridge already running. PID: $existing"
            exit 0
        }
        if ($existing) {
            Write-Host "Restarting: stopping PID $existing"
            & taskkill.exe /F /T /PID $existing | Out-Null
            Start-Sleep -Milliseconds 600
            Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
        }

        if (Test-PortInUse $Port) {
            throw "Port $Port is already in use by another process. Stop it first (Get-NetTCPConnection -LocalPort $Port)."
        }
        if (-not (Test-Path -LiteralPath $server)) { throw "Missing $server" }

        New-Item -ItemType Directory -Path (Split-Path $outLog) -Force | Out-Null
        $runtime = Split-Path -Parent (Split-Path -Parent $codeRoot)
        $node = @((Join-Path $codeRoot 'node.exe'), (Join-Path $runtime 'node.exe')) |
            Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
            Select-Object -First 1
        if (-not $node) { $node = (Get-Command node.exe -ErrorAction Stop).Source }

        # Start-Process gives the child its own console and process group, so it
        # is not a descendant kill target of this shell, of DSH, or of Muse.
        $proc = Start-Process -FilePath $node `
            -ArgumentList @(('"' + $server + '"')) `
            -WorkingDirectory $here `
            -WindowStyle Hidden `
            -PassThru `
            -RedirectStandardOutput $outLog `
            -RedirectStandardError $errLog
        Set-Content -LiteralPath $pidFile -Value $proc.Id -Encoding ascii

        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        while ([DateTime]::UtcNow -lt $deadline) {
            try {
                $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2
                if ($health.ok -and $health.service -eq 'winmcp-browser-bridge') {
                    Write-Host "Browser bridge started. PID: $($proc.Id), port $Port"
                    Write-Host "  connected profiles: $(@($health.profiles).Count)"
                    exit 0
                }
            } catch { }
            if ($proc.HasExited) { throw "Bridge exited immediately. See $errLog" }
            Start-Sleep -Milliseconds 300
        }
        throw "Bridge did not become healthy within 15s. See $errLog"
    }
}
