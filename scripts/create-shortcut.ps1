[CmdletBinding()]
param([string]$DesktopDir = [Environment]::GetFolderPath('DesktopDirectory'))

$ErrorActionPreference = 'Stop'
$base = Split-Path -Parent $PSScriptRoot
$target = Join-Path $base 'WinMCP.cmd'
$icon = Join-Path $base 'assets\winmcp.ico'
$version = (Get-Content -Raw -LiteralPath (Join-Path $base 'package.json') | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid WinMCP version.' }
foreach ($file in $target, $icon) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw 'Extract the entire WinMCP ZIP first.' }
}
if (-not $DesktopDir -or -not (Test-Path -LiteralPath $DesktopDir -PathType Container)) { throw 'Desktop unavailable.' }
$link = Join-Path $DesktopDir "WinMCP $version.lnk"
if (Test-Path -LiteralPath $link) {
    Write-Host 'Shortcut already exists. Rename it first if you want to replace it.'
    return
}
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($link)
$shortcut.TargetPath = $target
$shortcut.WorkingDirectory = $base
$shortcut.Description = "WinMCP $version"
$shortcut.IconLocation = $icon + ',0'
$shortcut.Save()
$check = $shell.CreateShortcut($link)
if ($check.TargetPath -ne $target -or $check.Arguments -or $check.IconLocation -ne ($icon + ',0') -or $check.WorkingDirectory -ne $base) {
    throw 'Shortcut verification failed.'
}
Write-Host "Created WinMCP $version desktop shortcut."
