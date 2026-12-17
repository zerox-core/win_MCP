[CmdletBinding()]
param(
    [string]$AllowedDirs = '',
    [string]$OwnerUserId = 'owner',
    [string]$PublicHost = '',
    [string]$DesktopDir = '',
    [switch]$LocalOnly,
    [switch]$NoShortcuts,
    [switch]$Force
)

# Non-interactive setup for a fresh clone.
#
# Creates (or completes) .env, builds the server, writes the guided handoff
# document, and creates desktop Start/Stop shortcuts. It never starts the
# service, never touches an existing key file, and never overwrites a field the
# operator already filled in unless -Force is passed.
#
# The caller is expected to run this from the repository root once.

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $repo '.env'
$exampleFile = Join-Path $repo '.env.example'
$dataDir = Join-Path $env:LOCALAPPDATA 'win-mcp'

function Write-Step([string]$Text) { Write-Host "`n== $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text) { Write-Host "   $Text" -ForegroundColor Green }
function Write-Warn([string]$Text) { Write-Host "   $Text" -ForegroundColor Yellow }

function Read-EnvMap([string]$Path) {
    $map = [ordered]@{}
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $map }
    foreach ($line in [IO.File]::ReadAllLines($Path)) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
        $idx = $trimmed.IndexOf('=')
        if ($idx -le 0) { continue }
        $name = $trimmed.Substring(0, $idx).Trim()
        $map[$name] = $trimmed.Substring($idx + 1)
    }
    return $map
}

function Set-EnvValue([string]$Path, [string]$Name, [string]$Value, [switch]$ForceWrite) {
    $escaped = [regex]::Escape($Name)
    $pattern = "(?m)^[ \t]*(?:export[ \t]+)?$escaped[ \t]*=.*$"
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Missing $Path" }
    $text = [IO.File]::ReadAllText($Path)
    $found = [regex]::Matches($text, $pattern)
    $eol = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
    $line = "$Name=$Value"
    if ($found.Count -eq 0) {
        if (-not $text.EndsWith("`n")) { $text += $eol }
        $text += $line + $eol
    } elseif ($found.Count -eq 1) {
        $current = ($found[0].Value -split '=', 2)[1].Trim()
        if ($current -and -not $ForceWrite) { return }
        $text = [regex]::Replace($text, $pattern, [System.Text.RegularExpressions.MatchEvaluator]{ param($m) $line })
    } else {
        throw "Duplicate $Name entries in .env; fix manually."
    }
    [IO.File]::WriteAllText($Path, $text, [Text.UTF8Encoding]::new($false))
}

function New-RandomHex([int]$Bytes) {
    $buffer = New-Object byte[] $Bytes
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($buffer) } finally { $rng.Dispose() }
    return ([BitConverter]::ToString($buffer)).Replace('-', '').ToLowerInvariant()
}

Write-Step 'Checking prerequisites'
$node = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $node) { throw 'Node.js 20+ is required and was not found in PATH.' }
$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npm) { throw 'npm was not found in PATH.' }
$nodeText = (& $node.Source --version).Trim()
$nodeVersion = [int](($nodeText.TrimStart('v') -split '\.')[0])
if ($nodeVersion -lt 20) { throw "Node.js 20+ is required; found $nodeVersion." }
Write-Ok "node $nodeText"

Write-Step 'Preparing configuration (.env)'
if (-not (Test-Path -LiteralPath $exampleFile -PathType Leaf)) { throw '.env.example is missing from the repository.' }
$freshInstall = -not (Test-Path -LiteralPath $envFile -PathType Leaf)
if ($freshInstall) {
    Copy-Item -LiteralPath $exampleFile -Destination $envFile
    Write-Ok 'Created .env from .env.example'
} else {
    Write-Ok 'Existing .env detected; only empty or missing fields are filled'
}

$existing = Read-EnvMap $envFile

if (-not $AllowedDirs) {
    $AllowedDirs = if ($existing['ALLOWED_DIRS']) { $existing['ALLOWED_DIRS'] } else { $repo }
}
if (-not $OwnerUserId) { $OwnerUserId = 'owner' }

# Values the installer owns: always normalised so a fresh clone cannot keep an
# unusable default (for example HOST=0.0.0.0 or AUTH_MODE=pin without a PIN).
Set-EnvValue $envFile 'HOST' '127.0.0.1' -ForceWrite
Set-EnvValue $envFile 'PORT' '3000'
Set-EnvValue $envFile 'ALLOWED_DIRS' $AllowedDirs
Set-EnvValue $envFile 'OWNER_USER_ID' $OwnerUserId -ForceWrite:$freshInstall
Set-EnvValue $envFile 'AUTH_MODE' 'header' -ForceWrite
Set-EnvValue $envFile 'AUTH_USER_HEADER' 'x-aily-user' -ForceWrite
Set-EnvValue $envFile 'APPROVAL_DATA_DIR' $dataDir
# New installations inherit the entire preset from .env.example. On upgrades
# even absent policy keys have meaning, so do not fill or reset them here.
if (-not $existing['MCP_AUTH_TOKEN']) {
    Set-EnvValue $envFile 'MCP_AUTH_TOKEN' (New-RandomHex 32)
}
if ($PublicHost) {
    if ($PublicHost -notmatch '^[A-Za-z0-9.-]+$') { throw 'PublicHost must be a bare hostname (no scheme or path).' }
    Set-EnvValue $envFile 'PUBLIC_HOST' $PublicHost
}
Write-Ok "ALLOWED_DIRS = $AllowedDirs"
Write-Ok "APPROVAL_DATA_DIR = $dataDir"
if ($freshInstall) {
    Write-Warn 'Full access: paired clients can run commands and read sensitive files on mounted drives. Change the preset in the panel before sharing.'
} else {
    Write-Ok 'Existing permission policies preserved'
}

Write-Step 'Installing dependencies and building'
Push-Location $repo
try {
    if (-not (Test-Path -LiteralPath (Join-Path $repo 'node_modules') -PathType Container)) {
        & $npm.Source install
        if ($LASTEXITCODE -ne 0) { throw 'npm install failed.' }
    } else {
        Write-Ok 'node_modules already present'
    }
    & $npm.Source run build
    if ($LASTEXITCODE -ne 0) { throw 'npm run build failed.' }
} finally { Pop-Location }
Write-Ok 'Build succeeded (dist/index.js)'

Write-Step 'Creating desktop shortcuts'
if ($NoShortcuts) {
    Write-Warn 'Skipped by -NoShortcuts'
} else {
    if (-not $DesktopDir) {
        $DesktopDir = [Environment]::GetFolderPath('DesktopDirectory')
    }
    if (-not $DesktopDir -or -not (Test-Path -LiteralPath $DesktopDir -PathType Container)) {
        throw 'Desktop directory could not be resolved; pass -DesktopDir.'
    }
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $launcher = Join-Path $repo 'scripts\desktop-tunnel.ps1'
    $shell = New-Object -ComObject WScript.Shell
    $items = @(
        @{ Name = '启动 WinMCP'; Action = 'Start'; Local = $LocalOnly; Icon = 137 },
        @{ Name = '停止 WinMCP'; Action = 'Stop'; Local = $false; Icon = 27 }
    )
    foreach ($item in $items) {
        $file = Join-Path $DesktopDir ($item.Name + '.lnk')
        if ((Test-Path -LiteralPath $file) -and -not $Force) {
            Write-Warn "Exists, left untouched: $($item.Name).lnk"
            continue
        }
        $arguments = '-NoLogo -NoProfile -ExecutionPolicy Bypass -File "{0}" -Action {1} -PauseOnError' -f $launcher, $item.Action
        if ($item.Local) { $arguments += ' -LocalOnly' }
        $shortcut = $shell.CreateShortcut($file)
        $shortcut.TargetPath = $psExe
        $shortcut.Arguments = $arguments
        $shortcut.WorkingDirectory = $repo
        $shortcut.Description = $item.Name
        $icon = Join-Path $repo 'assets\winmcp.ico'
        if ($item.Action -eq 'Start' -and (Test-Path -LiteralPath $icon -PathType Leaf)) {
            $shortcut.IconLocation = $icon + ',0'
        } else {
            $shortcut.IconLocation = (Join-Path $env:SystemRoot 'System32\shell32.dll') + ',' + $item.Icon
        }
        $shortcut.Save()
        $check = $shell.CreateShortcut($file)
        if ($check.TargetPath -ne $psExe -or $check.Arguments -ne $arguments) { throw "Shortcut verification failed: $file" }
        Write-Ok $file
    }
}

Write-Step 'Writing the guided handoff document'
$docPath = Join-Path $(if ($DesktopDir) { $DesktopDir } else { $repo }) 'WinMCP 使用引导.md'
if ((Test-Path -LiteralPath $docPath -PathType Leaf) -and -not $Force) {
    Write-Warn 'Exists, left untouched: WinMCP 使用引导.md (use -Force to regenerate)'
} else {
    $doc = @'
# WinMCP 使用引导

本机已经完成基础配置。本文用来说明如何启动、如何把客户端接进来，以及日常怎么用。

## 一、启动与停止

双击桌面快捷方式：

- **启动 WinMCP**：启动本地服务和公网隧道，窗口要一直开着。
- **停止 WinMCP**：关闭这次启动的服务和隧道。

电脑重启后不会自动启动，需要再点一次「启动 WinMCP」。

## 二、先在本机确认服务正常

启动后，另开一个 PowerShell 窗口：

```powershell
Invoke-RestMethod http://127.0.0.1:3000/health
```

看到 `status: ok` 表示本地服务可达。配对前打开 [系统设置](http://127.0.0.1:3101/#cfg) 核对权限档位。要保留新装默认的「全开放」，还是选择「信任」「标准」或「严格」？全开放允许所有配对客户端访问挂载盘、读取密钥并直接执行命令。修改后重启通道。

## 三、配对一次，拿到客户端密钥

首次启动时，启动窗口会打印一次性配对码，形如 `K7M3-PX9Q`，10 分钟内有效、只能用一次。

```powershell
$pair = Invoke-RestMethod http://127.0.0.1:3000/pair -Method Post -ContentType 'application/json' -Body '{"code":"<粘配对码>","label":"muse"}'
$pair.clientKey          # 只在自己屏幕上看，别贴到聊天里
$pair.client.id          # 需要 owner 权限时填进 .env 的 OWNER_CLIENT_ID
```

密钥跨重启有效，只需配对一次。若想给 owner 使用，把 `client.id` 写进本机 `.env` 的 `OWNER_CLIENT_ID`，并设置 `OWNER_USER_ID`，然后停止并重新启动服务。

## 四、接入客户端

### Muse：用 Bearer 密钥连正式服务

在 Muse 里编辑 WinMCP 连接器：

| 字段 | 值 |
|---|---|
| 传输 | Streamable HTTP |
| 地址 | `https://<你的公网域名>/mcp` |
| 固定请求头 | `x-aily-user: <你的 OWNER_USER_ID>` |
| Bearer Token | 上一步返回的 `clientKey` |

保存后让 Muse 调用 `ping`，返回 `pong` 即成功。目标是让 Muse 使用 win-mcp 的工具，而不是让它拼 shell 命令。

### Gemini 网页版：使用 OAuth

按仓库 `oauth-prod/README.md` 配置自己的 HTTPS 域名和 OAuth 服务，在本机面板「接入引导」中选择 Gemini。关联后让 Gemini 通过公网地址调用 `ping` 验证。

Gemini 网页的工具确认弹窗有时显示不稳定。被 Gemini 判定为高风险的指令会强制弹窗。检查 Gemini 工具权限和浏览器当前站点的弹窗设置，核对执行记录后再重试。本机权限档位无法替代 Gemini 确认。

### 不方便配置连接器的客户端

有些客户端不能设置自定义请求头或 OAuth。这种情况下不要绕过认证，改用能配置请求头的客户端，或使用仓库自带的桥接程序（`npm run bridge`，见 README）。

## 五、日常用法

优先说清楚要做什么，让客户端挑工具，而不是让它拼 shell 命令：

- 查看项目状态：`git_status` / `git_diff`
- 读文件、搜代码：`read_file` / `search_content`
- 构建、测试：`node_development`，或已登记配方的 `run_local_workflow`
- 后台任务：用返回的 task ID 调 `get_development_task` 和 `read_development_task_logs`

## 六、安全边界

- `.env`、客户端密钥、审批数据都在本机，不要提交到 Git，也不要贴进聊天。
- 新安装默认「全开放」。所有已配对客户端可访问挂载盘、读取密钥等敏感文件并直接执行命令。只给可信客户端配对。
- 在「系统设置」切换权限档位后重启通道。Gemini 另有独立的工具确认设置，同步工具后请核对。
'@
    [IO.File]::WriteAllText($docPath, $doc, [Text.UTF8Encoding]::new($false))
    Write-Ok $docPath
}

Write-Step 'Done'
Write-Host @"

下一步：
  1. 双击桌面「启动 WinMCP」
  2. 让客户端调用 ping，确认返回 pong
  3. 按桌面《WinMCP 使用引导.md》接入 Muse 或 Gemini

服务端不会开机自启，重启电脑后需要手动启动。

"@
