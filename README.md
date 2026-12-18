# WinMCP · 在 Windows 上连接你的 AI 客户端

从 Gemini 网页、飞书 Aily 或桌面 MCP 客户端访问这台电脑上的项目。你可以在本机面板管理配对、目录权限、命令审批和后台任务。

**[下载 Windows x64 正式包](https://github.com/zerox-core/win_MCP/releases/latest)**　·　[接入教程](docs/connection-guide.md)　·　[让 AI 带你安装](skills/personal-mcp-onboarding/SKILL.md)

| 你想做什么 | 从哪里开始 |
| --- | --- |
| 直接使用 | 从 Releases 的 Assets 下载 `WinMCP-v…-win-x64.zip` 和对应的 `.sha256`，核对 SHA256 后完整解压到可写目录。双击 `WinMCP.cmd`，无需另装 Node.js。 |
| 修改源码 | 安装 Git、Node.js 20+ 和 npm，按下方步骤克隆并运行 `setup-winmcp.bat`。GitHub 的 Source code 压缩包也属于源码。 |

首次使用正式包时，程序在解压目录的 `data` 下建立配置。请保留该目录。已有安装请先结束任务、备份并停掉旧服务，解压到新目录，运行 `WinMCP.cmd "已有 .env 所在目录"`。不要同时启动两套。含 `Create-Shortcut.cmd` 的版本可双击它创建带蓝色 W 图标的桌面入口，快捷方式会使用该包上次选择的数据目录。服务已启动时直接打开[本机面板](http://127.0.0.1:3101/)。

## 配对前，你希望客户端获得哪些权限？

**新安装默认「全开放」**，会影响当前和以后配对的所有客户端。它们可以访问挂载盘、读取 `.env` 和密钥、直接执行命令。机主专属工具仍要求机主身份。只配对你信任的客户端。升级时先查看现有档位，无需重置。

| 权限档位 | 文件访问 | 命令与 Git |
| --- | --- | --- |
| 全开放（默认） | 挂载盘和敏感文件均可读 | 可直接执行命令 |
| 信任 | 可访问挂载盘，敏感文件需要确认 | 可直接执行命令 |
| 标准 | 限授权目录，敏感文件需要确认 | 每次审批 |
| 严格 | 限授权目录，禁止读取敏感文件 | 每次审批 |

在[系统设置 → 权限档位](http://127.0.0.1:3101/#cfg)选择档位、核对授权目录。改动后重启通道，确认生效再配对。`compact` 只改变工具展示方式，不限制访问权限。

**遇到弹窗，先看是谁在请求确认。** WinMCP 的审批请在本机网页的「系统设置 → 权限档位」检查。浏览器拦截弹窗时，在地址栏的站点设置中检查当前网页的「弹出式窗口和重定向」权限。只为可信站点调整。

**Gemini 网页端**的工具确认弹窗有时显示不稳定。被 Gemini 判为高风险的指令会强制弹窗确认，即使 WinMCP 已选「全开放」。请检查 Gemini 网页的工具授权和待确认提示，核对操作后再决定是否允许。没有看到结果时先检查任务记录，避免重复执行。

> **新接手？先读 [HANDOFF.md](HANDOFF.md)** — 含五分钟上手、代码地图、安全模型与下一步任务。
>
> 部署前请先阅读 [SECURITY.md](SECURITY.md)。每台电脑必须使用自己的 `.env`、
> `MCP_AUTH_TOKEN`、授权目录和隧道配置。不要共享或提交这些信息。

## 连接方式

```text
你的 Aily 工作台  →  HTTPS 隧道  →  你电脑上的 MCP  →  你的项目目录与工具链
                         Bearer 鉴权       目录边界、审批、审计和限额
```

源代码可以通过 Git 分享；Token、ngrok authtoken、`.env`、日志、审批数据、构建输出和
个人路径不能分享。

## 10 分钟个人接入

> **🚀 推荐：克隆后直接让你的 AI Agent 一步步带你配（最省心）**
>
> 首次部署涉及 `.env`、公网网关/DNS（Cloudflare 或 ngrok）与客户端配对，直接双击启动再回头补网关容易迷路。拉取仓库后，直接在 **Claude Code / Codex / Cursor / Cline** 等本地 Coding Agent 里打开项目目录，复制下面这句话发给它，它会按内置教学 Skill 一步一确认地带你完成全流程：
>
> ```text
> 请先完整阅读本仓库的 skills/personal-mcp-onboarding/SKILL.md，然后严格按里面的交互式向导流程，一步一步引导我完成这台 Windows 电脑上的 WinMCP 配置与接入（每次只推进当前一步，确认通过后再进入下一步）。
> ```
>
> 如果你更习惯手动配置，直接按下面的第 1–8 步操作即可。

> **先选客户端**：本服务支持多种调用方式，服务端完全相同，只是客户端不同。
>
> | 方式 | 适合谁 | 要不要写代码 |
> |---|---|---|
> | **本地通道指挥台 (`http://127.0.0.1:3101/`)** | 所有 Windows 用户（首选） | 不用（可视化看 6 节点拓扑、动态拼装提示词/JSON、在线改 `.env`） |
> | **Gemini 网页版（OAuth 2.1 + PKCE）** | 在 Gemini 网页关联本机工具，默认 `compact` 模式按需发现专项工具 | 不用（见 [oauth-prod/README.md](oauth-prod/README.md)） |
> | 飞书 Aily | 日常在飞书里对话 | 不用 |
> | MCP 客户端（桌面：Claude Desktop / Cline / Cursor；**手机：豆包 App**） | 想用现成客户端操作本机 | 不用 |
> | 纯 API 桥接（DeepSeek / OpenAI / 本地 Ollama…） | 只有 API key，客户端不支持 MCP | 不用（仓库自带） |
>
> 豆包 App 支持自定义 MCP 与审批弹窗，直接按远程客户端配置即可，
> 不需要桥接程序。三条路（含豆包）的完整教程见
> **[docs/connection-guide.md](docs/connection-guide.md)**。

### 1. 克隆并安装（推荐一键引导）

```powershell
git clone https://github.com/zerox-core/win_MCP.git
cd win_MCP
```

然后**双击 `setup-winmcp.bat`**，或在 PowerShell 里运行：

```powershell
.\scripts\setup-winmcp.ps1 -AllowedDirs "F:\MyProjects" -OwnerUserId owner
```

完成安装后先核对上方的权限档位，再按客户端类型配对。云端客户端还需要自己的公网 HTTPS 入口。

安装脚本会生成 `.env` 和随机令牌、构建服务并创建桌面快捷方式和使用引导。再次运行安装脚本会保留已有权限设置。

可用 `-PublicHost mcp.your-domain.com` 指定公网域名，用 `-DesktopDir` 指定快捷方式位置，或用 `-NoShortcuts` 跳过快捷方式。只有明确要覆盖已有快捷方式与引导时才使用 `-Force`。

> 服务端**不设置开机自启**，重启电脑后双击桌面「启动 WinMCP」即可。密钥、审批数据和 `.env` 都留在本机。

### 从面板升级

打开[系统设置](http://127.0.0.1:3101/#cfg)，点击「检查更新」。有新版时选择「查看更新」，核对提交摘要，结束重要任务后点击「确认更新并重启」。旧版面板首次使用需先手动同步到包含升级功能的版本，并重新启停 WinMCP。

支持守护进程托管的独立 Git 克隆。当前分支须为 `main` 且能快进到官方上游。遇到本地改动或分叉时会停止，Fork 用户的远程仓库不会被改写。详见[升级条件和恢复点](panel/API.md#更新并重启)。

### 2. 手动配置（等价步骤）

如果不想运行脚本，按下述步骤手动操作。

复制 `.env.example` 为 `.env`，然后只填写自己的项目目录和随机生成的 Token。不要把
其他电脑的 `.env` 复制过来。

```env
# 项目根目录，可用逗号分隔多个目录。全开放模式下配对客户端还能访问其他挂载盘。
ALLOWED_DIRS=F:\MyProjects

# 身份模式：header 用配对密钥 + 请求头；pin 每次会话需先调用 auth
AUTH_MODE=header
AUTH_USER_HEADER=x-aily-user

# 公网可达的自有主机名（Cloudflare 命名隧道前置的域名，见下文）
PUBLIC_HOST=mcp.example.com

# 新装模板中的配对权限
ALL_PAIRED_CLIENTS_FULL_ACCESS=true
OWNER_COMMAND_POLICY=direct
```

> `MCP_AUTH_TOKEN` 不是必填项。首次启动会自动生成一个**永久客户端密钥**并打印
> **一次性配对码**，客户端用它绑定一次即可，详见下面的「客户端配对」。

`AUTH_MODE=none` 仅适合完全由你自己控制的个人入口。

### 3. 客户端配对与本地通道指挥台（推荐）

服务启动前，请先在 `.env` 配好自己的网关条件（Gemini 网页版、飞书 Aily、豆包手机 App 等云端客户端必须填写 `PUBLIC_HOST` 或 `NGROK_DOMAIN`；仅在同台电脑直连 Claude Desktop / Cursor / Cline 等本地桌面客户端时可留空）并启动隧道；随后打开仅本机回环可访问的 **WinMCP 通道指挥台**（`http://127.0.0.1:3101/`）：可对照查看 6 节点全链路光学拓扑（MCP `3000` / OAuth 授权 `3012` / OAuth 桥接 `3020` / 公网隧道 `20241` / 公网入口 / 浏览器桥 `9334`）、实时工具模式与数量、OAuth 授权审计表与脱敏日志，并可在「.env 配置」页直接切换 `MCP_TOOL_PROFILE`（`compact` / `full`），在「客户端接入」页直接按**对话式动态提示词**或**配置文件式 JSON** 一键签发和复制（地址与目录边界会自动同步你刚配好的网关环境）。如需命令行手动配对，按以下两层机制操作：

外部客户端需要一个长期凭据，但手输 64 位密钥不现实，所以拆成两层：

| | 客户端密钥 | 配对码 |
|---|---|---|
| 形态 | 64 位十六进制 | 8 位，如 `K7M3-PX9Q` |
| 寿命 | **永久**，重启/升级不变 | 10 分钟，**只用一次** |
| 粒度 | 每个客户端一个，可单独吊销 | 一次重启一个可用码 |

首次 `npm start` 时，控制台会打印配对码：

```
 One-time code:  K7M3-PX9Q
 Expires:        2026-11-22T17:48:31.920Z
   POST http://127.0.0.1:3000/pair   {"code":"K7M3-PX9Q"}
```

用它换密钥：

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:3000/pair -Method Post `
  -ContentType 'application/json' -Body '{"code":"K7M3-PX9Q","label":"laptop"}'
```

返回的 `clientKey` 填进客户端的私密 Bearer 凭据栏。该密钥跨重启有效，能单独吊销。

**每个安装和 Fork 要使用自己的 owner 绑定。** 把同一配对响应的 `client.id` 填入本机 `.env` 的 `OWNER_CLIENT_ID`，并设置 `OWNER_USER_ID`（例如 `owner`），然后重启。客户端使用对应的 `clientKey` 和 `x-aily-user` 请求头；`pin` 模式下仍先调用 `auth`。只配对、只填写身份头或使用共享 `MCP_AUTH_TOKEN`，都不会取得 owner 权限。未绑定仍可启动和配对，owner 专用工具和 owner 目录默认不可用。

已有安装可在本机的审批数据目录查看 `clients.json`，只取你确认是专用客户端的 `id`，不要复制摘要或共享密钥。如果不能确认旧密钥只存于该客户端，重新配对一把。不要提交本机配置或在不同安装间共享审批数据目录。绑定后，owner 可以使用全部现有授权目录，无须逐个重新登记；命令和敏感操作的审批策略不变。

**每个客户端单独一个密钥。** 以下管理接口需要已绑定的 owner 密钥，PIN 模式还需先完成 `auth`：

```powershell
# 查看已配对的客户端
Invoke-RestMethod -Uri http://127.0.0.1:3000/clients `
  -Headers @{ Authorization = "Bearer <clientKey>" }

# 单独吊销某个（其他客户端不受影响）
Invoke-RestMethod -Uri http://127.0.0.1:3000/clients/revoke -Method Post `
  -ContentType 'application/json' -Headers @{ Authorization = "Bearer <clientKey>" } `
  -Body '{"label":"laptop"}'
```

注册表 `clients.json` **只存密钥的 SHA-256 摘要，不存明文**，
即使文件泄露也无法当凭据用。

不想用了就吊销那一个，不用打扰其他客户端。彻底重来则删除
`APPROVAL_DATA_DIR\clients.json` 后重启。

### 4. 启动本地 MCP 与公网连接器

本地 MCP 与公网传输彼此解耦。Windows 推荐双击仓库根目录的：

```text
start-winmcp.bat
```

启动器只负责本地服务：它会构建服务、检查本地健康状态并启动 `node dist/index.js`，
不会替你再启动任何隧道进程。它从 `.env` 读取 `PUBLIC_HOST` 并打印预期公网地址；
公网连接器是否健康由下面第 4 步的手动 Tunnel supervisor 或
`scripts\test-cloudflare-tunnel.ps1` 检查。你也可以手动运行：

```powershell
npm run build
npm start
```

本地健康检查：

```powershell
Invoke-RestMethod http://127.0.0.1:3000/health
```

正常时应返回 `status: ok`，带鉴权请求时还会报告当前暴露的工具数与模式。若你使用 Clash Fake-IP，对公网
`/health` 的回访失败只说明反向探测受限；本地服务和连接器仍可正常工作。

### 5. 先选择公网传输

在配置隧道前，先确定两件事：你使用 **Cloudflare** 还是 **ngrok**，以及是否拥有一个可
专用于此 MCP 的独立域名。

| 选择 | 是否有独立 MCP 域名 | 建议 |
| --- | --- | --- |
| Cloudflare | 有 | 使用 Cloudflare 命名隧道，并分配 `mcp.<你的域名>` 等专用子域名。这是主路径。 |
| Cloudflare | 没有 | 不要默认把现有业务域名暴露给本 MCP；建议先注册专用域名，或暂时使用 ngrok。 |
| ngrok | 不限 | 使用自己的 ngrok 账号和 HTTPS 地址；适合临时接入、没有独立域名时使用，或作为 Cloudflare 的回滚方案。 |

**同一时间只能启用一个同用途的 Aily MCP 条目。** 两个条目同时提供同一批工具会使
工具路由产生歧义。切换时请遵循：先新建目标条目，验证 `ping` 与工具发现成功，最后再
关闭旧条目。

### 6. 公网传输（默认 Cloudflare 命名隧道，回滚备用 ngrok）

**主路径：Cloudflare 命名隧道 + 自有主机名。** 在 Cloudflare 控制台完成以下一次性配置
（不要在仓库或截图里放凭据、tunnel UUID 或证书 JSON）：

1. 安装 cloudflared，并在你的终端完成 `cloudflared tunnel login`。
2. 创建命名隧道：`cloudflared tunnel create win-mcp`（记下打印的 UUID）。
3. 绑定主机名：`cloudflared tunnel route dns win-mcp mcp.example.com`（该子域需在
   Cloudflare DNS 中被代理）。
4. 在 `%USERPROFILE%\.cloudflared\config.yml` 写外部连接配置，`ingress` 指向
   `http://127.0.0.1:3000`（以 `.env` 的 `PORT` 为准），并为证书 JSON 和 config.yml
   收紧 NTFS ACL。
5. 保持手动启动：运行 `scripts\start-cf-mcp.ps1`，它会在当前会话启动 supervisor；
   不安装 Windows 服务，也不创建开机启动项。

把 `PUBLIC_HOST` 设置为这个自有主机名并重启本地启动器。随后运行有界健康验证（区分
本地与公网失败，退出码非零即失败）：

```powershell
.\scripts\test-cloudflare-tunnel.ps1 -PublicHost mcp.example.com -Port 3000 -MetricsPort 20241 -TunnelName win-mcp
```

手动会话状态与停止命令：

```powershell
.\scripts\tunnel-supervisor.ps1 -Action Status
.\scripts\stop-cf-mcp.ps1
```

完整恢复说明见 [`docs/MANUAL_CLOUDFLARE_TUNNEL_RECOVERY.md`](docs/MANUAL_CLOUDFLARE_TUNNEL_RECOVERY.md)。

**回滚备用：ngrok。** 观察期内如公网中断超过 5 分钟且原因未明，可按
[MANUAL_CLOUDFLARE_TUNNEL_RECOVERY.md](docs/MANUAL_CLOUDFLARE_TUNNEL_RECOVERY.md) 快速恢复或回滚：
先运行 `scripts\stop-cf-mcp.ps1`，再在 `.env` 恢复 `NGROK_DOMAIN` 与 `NGROK_AUTHTOKEN`，
运行 `.\scripts\start-ngrok.ps1`，并把 Aily endpoint 改回旧 ngrok 地址。不要把
`mcp.example.com` 当作凭据，也不要把它复制给其他使用者。

### 测试环境（与正式环境隔离）

正式服务只使用 `.env`、`127.0.0.1:3000` 和 `mcp.example.com`。测试服务使用另一份
`.env.test`、`127.0.0.1:3001` 和 `mcp-test.example.com`，其审批数据、任务、日志、
工作区目录及 Cloudflare 凭据都必须独立。测试脚本不会读取、修改、重启或停止正式 MCP。

```powershell
# 1. 复制 .env.test.example 为 .env.test，并只填写测试值
.\scripts\start-test-mcp.ps1

# 2. 如需公网测试，再使用独立的测试 Cloudflare 配置
.\scripts\start-test-cloudflared.ps1 -ConfigPath C:\test-cloudflared\config.yml
```

完成测试后停止测试进程即可。合并或发布代码是另一项独立操作；生产仍保持 `.env` 和
3000 端口，除非你明确启动正式服务。

### 7. 在 Aily 添加 MCP

在 Aily 中添加企业自定义 MCP，Endpoint 类型选 **Streamable HTTP**。使用 Cloudflare
时将 `<你的公网主机名>` 替换为 `PUBLIC_HOST`；使用 ngrok 时替换为自己的 ngrok 域名：

```text
MCP endpoint: https://<你的公网主机名>/mcp
Authorization: Bearer <your-paired-clientKey>
x-aily-user: <your-own-OWNER_USER_ID>
```

`Authorization` 和 `x-aily-user` 必须添加在**请求头**中。个人使用时，可以把 `Authorization` 设为固定值，
供 Aily 在注册阶段发现工具。用作 owner 时，这把密钥必须与本机 `OWNER_CLIENT_ID` 绑定的配对记录对应；
不要把密钥填入展示名称、描述、图片或对话中。

保存后，重新打开 Aily 对话，验证 `ping` 和工具发现，再关闭旧条目。若出现 `401`，检查配对密钥和 `Bearer ` 前缀；
若能连接但不能使用 owner 工具，检查绑定和 `x-aily-user`，PIN 模式下还要先调用 `auth`。

### 8. 在 Gemini 网页版接入（OAuth 2.1 + PKCE）

Gemini 网页版通过 `oauth-prod/` 下的独立授权服务（`127.0.0.1:3012`）与桥接服务（`127.0.0.1:3020`）接入生产工具（默认 `compact` 精简模式，可在面板切回 `full`）：

1. 按 [oauth-prod/README.md](oauth-prod/README.md) 在 `oauth-prod/` 下配置 `.env.oauth-as-prod` 与 `.env.oauth-bridge-prod`，并在其中**自行设定** `AS_OWNER_PIN`（至少 8 位，不是随机验证码，授权页内也提供 `?` 提示说明）。
2. 打开本地工作台 `http://127.0.0.1:3101/`，在「Gemini 账号」卡片里填 client_id 与回调地址，保存并重启通道。面板会同时写入两个 OAuth 环境文件，避免只登记一半导致授权成功却调用 401。
3. 在 Gemini 网页打开自定义 MCP，填写你的公网 `https://<your-domain>/mcp` 与上面登记的 client_id（公有客户端，密钥栏留空），重定向 URI 用 Gemini 生成的那个原样登记。
4. 点击关联后会打开 WinMCP OAuth 授权页，输入你设定的 `AS_OWNER_PIN` 批准后自动跳转回 Gemini 完成绑定。

**多个 Google 账号**：每个账号在 Gemini 里建连接器都会拿到不同的回调地址，所以每个账号都要在面板里单独登记一条 `client_id` + `redirect_uri`。它们共用同一个 `/mcp` 地址、同一个 PIN、同一份 owner 权限——第二个账号看到的能力和第一个完全一样。手工维护时用 `AS_GEMINI_CLIENTS`（`client_id|redirect_uri` 逗号分隔）与 `BRIDGE_GEMINI_CLIENT_IDS`（client_id 逗号分隔）；旧的单值 `AS_GEMINI_CLIENT_ID` / `AS_GEMINI_REDIRECT_URI` / `BRIDGE_GEMINI_CLIENT_ID` 仍可用。

> **注意：OAuth 桥接（`3020`）与直连主服务（`3000`）不可混用凭据。**  
> 公网域名指向 `127.0.0.1:3020`（OAuth Bridge）后，该入口**只认 OAuth 2.1 签发的 Access Token，不认静态 `clientKey`**。如果在 Muse、飞书 Aily、豆包等客户端用静态 `clientKey` 去打这个地址，会直接返回 **`401 invalid_token`**（直连 `3000` 端口密钥错误时返回的是 `Unauthorized: invalid or missing Bearer token`）。  
> - **同时用 Gemini（OAuth）+ Muse / Aily / 豆包（静态密钥）**：保留原域名指 `3020` 给 Gemini，另在 Cloudflare Tunnel 中增加一条专用子域名直接转发到 `http://127.0.0.1:3000` 供静态密钥客户端使用。  
> - **只用 Muse / Aily / 豆包、不用 Gemini**：直接把隧道转发目标指向 `http://127.0.0.1:3000`。

## Android 与 Windows 本地开发环境

项目内提供 [个人 MCP 接入教学 Skill](skills/personal-mcp-onboarding/SKILL.md)。它适合
让 Aily 或 Codex 先检查你的设备，再给出**手动**安装与接入步骤。

它会按项目需要检查：

- Node.js、npm、Git、本地 MCP、ngrok；
- Android Studio、Android SDK、JDK、Gradle wrapper、`adb`；
- Visual Studio Build Tools、MSVC、Windows SDK、CMake。

它不会替你注册 ngrok、安装软件、填写 Token、修改 `.env` 或改变系统环境。示例提问：

```text
检查我的 Windows 电脑是否能运行这个 MCP，并给我手动接入 Aily 的步骤。
检查这个 Android 项目缺少哪些 SDK、JDK 和 adb 配置，只给我手动修复方法。
检查这个 Windows 原生项目需要的 MSVC、Windows SDK 和 CMake 环境。
```

## 能力概览

常规启动时有 48 个业务工具。新安装默认使用 `MCP_TOOL_PROFILE=compact`，直接提供 21 项常用能力（含传输查询及上传）和 `discover_tools`、`invoke_tool` 两个入口，其余 27 个专项工具按需调用。支持重启的托管启动器还会注册 `restart_service`。设置 `MCP_TOOL_PROFILE=full` 即可直接列出全部业务工具。两种模式沿用同一套校验、鉴权与审批规则，所有者专用工具仍需机主身份。

本机 CLI（如 `codex`、`claude`、`agy`）可在 `config/local-clis.json` 中自定义登记，`browser_control` 截图会额外返回 5 分钟有效期的签名 `previewUrl`。

工具清单由服务在 `tools/list` 中实际返回；Aily 的文字总结可能合并或漏列工具，
应以该响应和 `/health` 为准。

| 分组 | 工具 |
|---|---|
| 连通与授权 | `ping`、`auth`、`list_allowed_directories` |
| 客户端管理 | `manage_clients`（owner 专用：签发配对码、列出已配对客户端、按 id 或 label 单独吊销） |
| 文件与目录 | `read_file`、`write_file`、`edit_file`、`create_directory`、`list_directory`、`move_file`、`search_files`、`search_content`、`get_file_info`、`compare_files`、`apply_patch` |
| 命令与 Git | `execute_command`（支持 `background=true` 异步后台执行）、`command_task_status`（只读轮询、增量日志及任务列表）、`command_task`（停止任务，兼容原有轮询和列表查询）、`git_status`、`git_diff` |
| 浏览器控制 | `browser_control`（仅 owner；通过 WinMCP Browser Bridge 9334 端口控制本机 Chrome 标签页、快照、点击、输入、截图等） |
| 结构化 Git | `git_workflow`（固定 Git 工作流 action） |
| 网络与任务 | `web_fetch`、`todo_write`、`todo_read`、`ask_user` |
| 开发环境 | `get_development_task`、`list_development_tasks`、`read_development_task_logs`、`cancel_development_task`、`inspect_development_environment`、`plan_environment_changes`、`apply_environment_plan`、`android_development`、`windows_development`、`node_development`、`python_development`、`java_development`、`manage_development_project` |
| 本地工作流 | `list_local_workspaces`（列出受保护目录中的工作空间和配方）、`run_local_workflow`（异步执行已登记的受控验证配方） |
| 本地开发服务 | `local_dev_server`（仅 owner；启动、查询日志或停止 catalog 声明的本机/LAN 开发服务；不接受任意命令，也不会自动通过 Cloudflare 公开） |
| 工作区路由 | `workspace_context`（owner 专用：选择/恢复受信任工作区，返回确定性的 `route.recommended`：Android 走 `android_development`、固定 Node 校验走 `run_local_workflow`，并提供 `error.nextAction`） |
| 二进制制品 | `transfer_capabilities`、`manage_binary_artifact` |
| 大文本传输 | `manage_text_transfer` |
| Android 验证 | `staging_android_verify`（按应用 Profile 执行受控的 SSH/ADB staging 验证） |

`manage_binary_artifact` 用于验证、分块接收、存储和原子落盘 PNG、ZIP 等二进制制品；
`manage_text_transfer` 用于超过单次 MCP 请求限制的 UTF-8 源码：先 `begin`（目标路径、字节数、SHA-256），再按返回的 48 KiB 上限调用 `append`，可用 `inspect` 查询断点，最后 `commit` 完成校验后的原子替换。小文件继续使用 `edit_file`；该工具只传输文本，绝不执行内容。
它不提供任意二进制执行或解压能力。二进制构建产物通常应放在制品存储或 Release，
而不是提交到 Git。

`python_development` 用于受控的 Python 版本检查、脚本运行和 pytest 验证。它会优先选择工作目录下的 `.venv`，再回退到系统 launcher，不接受任意 shell 字符串或原始 pytest flags。

`manage_clients`（owner 专用）用于管理已配对的客户端，可以不开终端直接在对话里操作：

| action | 作用 |
|---|---|
| `issue_code` | 签发新配对码，旧码立即失效。**不用重启服务**，返回可直接复制的 `curl` 命令 |
| `list` | 列出已配对客户端（id、label、创建/最后使用时间）和配对码状态 |
| `revoke` | 按 `id` 或 `label` 吊销一个客户端，其他客户端不受影响 |
| `revoke_all` | 吊销全部客户端（所有客户端都要重新配对，慎用） |

给新设备配对时用 `issue_code`：说一句「发个新配对码」即可，已配好的客户端不受影响。
吊销立即生效：该客户端的密钥马上失效，无需重启。

## Windows x64 运行包

从 [正式版下载页](https://github.com/zerox-core/win_MCP/releases/latest) 选择 `WinMCP-v版本号-win-x64.zip`，解压到独立目录。运行包已包含 Node.js 和生产依赖。双击 `WinMCP.cmd` 启动，本地面板默认使用 `http://127.0.0.1:3101`。首次运行会在包内创建 `data` 目录。OAuth、隧道和浏览器桥仍需要另行配置。

旧部署首次迁移前，先完成旧任务并正常退出旧守护进程，避免两个启动器同时运行。将原部署目录拖到新版 `WinMCP.cmd`，或运行 `WinMCP.cmd "F:\win_MCP"`。它会记住此目录，继续从中读取原配置、OAuth 数据和日志，不切换 Git 分支。请保留原目录，并避免同时使用旧版开机启动项。

系统设置的「正式版」按 GitHub 最新稳定版检查。查看变更并确认后，面板下载带 SHA-256 的 Windows 包，校验并解压到 `versions`，切换运行目录，检查服务与面板版本。失败时尝试恢复原版。手动回滚会复用当前数据，不恢复旧配置或数据库。开发者可以在独立 Git 克隆中选择「Git 开发版」，仍需干净的 main 分支。旧面板首次迁移需使用运行包。

发布者应先等待 main 的三平台检查和 Windows 包冒烟测试通过，再对同一提交创建与包版本一致的稳定 Release。发布工作流会附加该次检查生成的 ZIP 和校验文件。运行包只适用于 Windows x64。

## 长时间运行的后台命令

耗时命令使用 `execute_command(background=true)`。默认先等 15 秒，仍在运行就返回 `taskId`。
关闭网页或重启 WinMCP 主服务后，使用同一身份调用 `command_task_status(action="list")` 找回任务，
再用 `action="poll"` 和原来的 `taskId` 查询。传回上次的 `stdoutCursor` 和 `stderrCursor` 可以只取增量。
手动停止使用 `command_task(action="stop", taskId=...)`。

在面板「目录与限额」中设置后台命令时限和结果保留天数，保存后重启服务生效。

- `BG_COMMAND_TIMEOUT_MINUTES=0` 默认不限时。正值限制新后台命令，调用参数 `timeout` 仍为毫秒，两者取较短时限。轮询不会续期。
- `BG_COMMAND_RETENTION_DAYS=30` 从结束时计算。主服务启动及每小时清理过期结果，不清理运行中的命令。
- 独立进程持有命令和计时器。服务重启时保持相同的 `APPROVAL_DATA_DIR`，即可接管仍在运行的任务。电脑重启或执行进程丢失后，心跳失效的任务会标为 `interrupted`，不会自动重放命令。程序自身的断点恢复需要另行支持。
- 命令、工作目录和输出保存在 `APPROVAL_DATA_DIR/background-commands`，标准输出、错误输出各保留最近 512 Ki 个字符。请勿在命令或输出中包含密钥。升级前已在旧版内存中运行的命令无法迁移。

## 构建与测试命令

结构化开发工具遵循 context-first 流程：
`workspace_context bootstrap/select` → 阅读声明的指令文件 →
`workspace_context mark_instructions_read` → 使用 `git_workflow`、
`java_development`、`node_development` 或 `python_development`。Node 工具还提供固定的
`npm_ci`、`npm_test`、`npm_build`、`npm_lint`、`npm_typecheck` action；Python 工具提供固定的
`python_version`、`script_run`、`pytest_run` action；
调用方不得用任意 shell 命令替代这些结构化 action。

`execute_command` 是本地 MCP 的通用命令工具；Aily 可能不会把任意 Shell 执行能力
交给智能体。Node/PNPM 验证应优先使用结构化的 `node_development`：它要求已授权的
`workdir`，且只允许 `pnpm_version`、`test_run`、`build`、`typecheck` 四个 action。
Windows 上会以完全固定的 `pnpm.cmd` 命令片段启动包管理器；调用方仍不能传入任意命令或
参数。两类工具都受目录边界、受保护
内部目录、审批、超时、输出上限、取消、并发限制和审计约束。

在 Aily 中可这样请求：

```text
请调用 node_development，action 为 typecheck，workdir 为已授权 Node 项目目录。
如果要做 Python 校验，请调用 python_development，action 为 pytest_run，workdir 为已授权 Python 项目目录。
如需审批，请在当前窗口展示审批卡；不要改用任意 shell 命令。
```

使用「全开放」时，所有配对客户端的常规命令都跳过服务端审批。关闭全盘访问后，`OWNER_COMMAND_POLICY=direct` 只对机主生效。超时、输出限制和内部数据保护仍然生效。

Gemini 单独保存每个连接器的工具确认偏好。同步工具后，请在「关联的应用」中核对只读和写入/删除两组权限。选择「始终允许」后，Gemini 可能直接执行命令和修改文件，仅对可信连接器使用。

## 安全模型

- **传输鉴权**：`MCP_AUTH_TOKEN` 保护公网 MCP 入口，错误或缺失会返回 401。
- **工具授权**：支持 `pin`、`header` 和 `none`；公网 `header` 模式只能放在可信网关后。
- **目录白名单**：仅允许 `ALLOWED_DIRS` 中的项目目录，解析后防止路径穿越和符号链接逃逸。
- **操作确认**：文件写入、风险命令、敏感路径与首次网络来源按策略要求确认。
- **审计与限流**：操作写入审计日志，Token 仅以哈希形式记录；并发、频率、大小和时间均有上限。
- **软删除**：覆盖或移动文件会先进入项目的 `.trash/`；它不保证撤销网络、包管理器或外部系统副作用。

永远不要以管理员身份运行 MCP。不要把整个磁盘授权给日常 Aily 对话；优先只授权一个
项目根目录。

## 常见问题

### Muse / 自定义客户端报 `401 invalid_token`（或先遇 Cloudflare 403）

- **`401 invalid_token`**：这个精确错误只来自 **OAuth 桥接（`127.0.0.1:3020`）**，说明你拿静态 `clientKey` 打到了给 Gemini 网页版准备的 OAuth 入口（直连 `3000` 密钥错误时会报 `Unauthorized: invalid or missing Bearer token`）。如需同时用 Gemini 和 Muse/Aily/豆包，请在 Cloudflare Tunnel 另配一条独立子域名直连 `http://127.0.0.1:3000`；若只连静态密钥客户端，把隧道转发目标改为 `http://127.0.0.1:3000`。另确认安全存储里没多粘贴 `Bearer ` 前缀或首尾空格。
- **Cloudflare 403**：部分脚本/自定义客户端默认 Python `User-Agent` 会被 Cloudflare 拦截，显式设置常规 `User-Agent` 即可放行。

### Aily 显示 401 或没有工具

按这个顺序查：

1. **客户端密钥配对了吗**。首次使用前必须用配对码换过密钥（第 3 节）。
   没配对就直接调 `/mcp` 一定 401。
2. **密钥对不对**。Aily 的 `Authorization` 必须是固定请求头，值形如
   `Bearer <64位clientKey>`。Aily 的描述栏不会代替真实请求头值。
3. **endpoint 是不是 `/mcp`**。
4. **`PUBLIC_HOST` 配了吗**。没配的话服务端会拒绝非 localhost 的 Host/Origin，
   外部访问表现为连不上或 403。
5. 本地 `/health` 是否正常、隧道是否在线。

排查技巧：不带密钥请求 `/health` 只会返回 `status/service/version/timestamp`
四个字段（这是有意设计，防止扫描器探测）。带正确密钥才会返回工具清单等完整诊断——
如果带密钥也只有四个字段，说明**密钥不对**，回第 1 步。

### Aily 的文字回答只列出一部分工具

在 `compact` 模式下，可用 `discover_tools` 和 `invoke_tool` 查找并调用专项工具。Aily 可能因平台安全策略只把
其中一部分交给智能体；如果没有 `execute_command`，请使用 `node_development` 完成四个
受限的 PNPM 操作；如果要验证 Python 脚本或 pytest，请使用 `python_development`，而不要
要求智能体改用任意 Shell。

### 启动器报告公网 health 超时

在 Clash Fake-IP 等本机 DNS 场景可能发生。确认 `http://127.0.0.1:3000/health` 和 ngrok
隧道状态；启动器不会因为该公网回访警告停止健康的本地服务。

### Android 或 Windows 构建环境缺失

使用 [个人 MCP 接入教学 Skill](skills/personal-mcp-onboarding/SKILL.md) 先检测，再按
Android Studio SDK Manager 或 Visual Studio Installer 的手动步骤安装相应组件。

## 项目结构

```text
win_mcp/
├── src/                         # MCP 服务、鉴权、工具和安全边界
├── panel/                       # 本机回环通道指挥台（http://127.0.0.1:3101）
├── oauth-prod/                  # 生产 OAuth 2.1 授权服务、桥接与游戏化授权前端
├── broker/                      # Windows 提权环境变更代理（C#）
├── scripts/                     # Windows 启动器与辅助脚本
├── skills/
│   └── personal-mcp-onboarding/ # 个人电脑接入教学 Skill
├── docs/                        # 设计、计划与接入参考
├── test/                        # Node 测试
├── .env.example                 # 本地配置模板，不含真实密钥
├── start-winmcp.bat         # Windows 启动入口
└── SECURITY.md                  # 安全部署要求
```

## 开发与验证

```powershell
npm install
npm run build
npm run typecheck
```

运行某一组测试时使用 Node 内置测试运行器，例如：

```powershell
node --test test/launcher.test.mjs
```

完整配置项以 `.env.example` 和 `src/config.ts` 为准；详细 Aily 接入说明见
[docs/aily-integration-guide.md](docs/aily-integration-guide.md)。

## License

MIT
