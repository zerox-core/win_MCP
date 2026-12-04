# WinMCP 交接说明

更新：2026-12-04。交接对象：接手 WinMCP 的开发者或 Agent。本文只记录可核实的状态，未验证的一律标注。

## 一、当前状态（实测）

| 项目 | 状态 |
|---|---|
| 仓库 | `F:\win_MCP`，分支 `main`，与 `origin/main` 同步于 `6b19665` |
| 本地服务 | 运行中，`127.0.0.1:3000`，健康检查 `ok` |
| 公网入口 | `https://mcp.example.com/mcp` 健康检查 `ok` |
| OAuth AS / 桥接 | 运行中，`127.0.0.1:3012` / `127.0.0.1:3020`，均 `ok` |
| OAuth 公网入口 | `https://mcp-oauth.example.com` 发现端点 `200` |
| 工具数量 | 43 |
| owner 绑定 | 已启用，`OWNER_CLIENT_ID` 指向专用配对 `muse-owner-dedicated` |
| 命令审批 | `OWNER_COMMAND_POLICY=approval`，未放宽 |
| 进程守护 | `scripts/winmcp-daemon.mjs` 单实例守护四个子进程，故障自愈 |
| 开机自启 | **没有配置**。电脑重启后服务不会自动启动，需双击桌面「启动 WinMCP 穿透」 |

桌面「启动 / 停止 WinMCP 穿透」两个快捷方式已改为调用 `scripts/desktop-tunnel.ps1`，
它只是守护进程的薄入口（`-Action Start|Stop|Status`）；真正的重活由
`scripts/winmcp-daemon.mjs` 承担。

## 二、最近完成并验证的工作

1. **Gemini 网页版 OAuth 测试入口**（`oauth-as/` + `oauth-bridge/`）：只开放 `ping` 的独立服务，走 `mcp-test.example.com`。已实测关联成功、`pong` 返回、过期刷新、解绑失效。当前测试入口未随生产一起启动，需要时单独拉起。
2. **Windows 命令引号修复**：PowerShell 管道、Node 单行和嵌套 `cmd` 现在能正确执行。此前失败会表现为「打印脚本文本、退出码 0」，容易被误判为成功。
3. **常用操作路由**：`workspace_context` 会推荐 `git_status`、`git_diff`、`read_file`、`search_content`、`node_development`、`run_local_workflow`、任务查询，而不是让客户端拼 shell。固定验证配方使用后，进度和日志查询不再逐条审批。
4. **owner 绑定**：只有本机 `OWNER_CLIENT_ID` 对应的配对密钥才能使用 owner 身份；共享令牌、普通配对密钥和单独伪造的 `x-aily-user` 都不行。PIN 模式下仍需先 `auth`。
5. **任务签名密钥修复**：生产没有设 `APPROVAL_STATE_SECRET` 时，任务归属键此前会抛错导致 `INTERNAL_ERROR`。现在统一从 `approval.key` 解析，已有任务记录的归属保持稳定。
6. **旧密钥吊销**：曾写进桌面文档的生产密钥已吊销，复验返回 `401`；豆包原有配对保留。
7. **新用户安装引导**：`setup-winmcp.bat` / `scripts/setup-winmcp.ps1` 会自动生成 `.env`、安装构建、创建启停快捷方式和《WinMCP 使用引导.md》。已在隔离副本验证，重复运行不会覆盖已填值或重新生成密钥。

测试情况：全套 `1049` 项通过（`npm test`）。文档一致性测试 `11` 项通过。

### 2026-12-04 断线根因修复（本次）

此前「服务总是断、每次都要人重新点启动」不是单一原因，是四层叠加，逐条修掉：

1. **守护脚本自杀式退出（主因）**。`desktop-tunnel.ps1` 是单发型：拉起一个 node + 一个
   cloudflared 后就在 `while` 里盯着，任一子进程退出就 `throw`；带 `-PauseOnError` 时
   还会停在 `Read-Host` 等回车。结果是：服务已经死了，窗口却还在、日志文件还被占着，
   而 cloudflared 变成没人管的孤儿继续跑 → 公网 502/530，直到人手动重开。
   现场证据：`logs/desktop-mcp.err.log` 最后一行停在 `07:47:27`，cloudflared 却活到
   `07:45:20` 之后，端口 3000/3012/3020 全空。
   **修复**：新增 `scripts/winmcp-daemon.mjs`，单实例锁 + 四个子进程（server / AS /
   bridge / tunnel）全部受管，`/health` 连续 3 次不通即重启，指数退避。
   实测：杀 node 服务 → **2.6 秒**自愈；杀 cloudflared → 公网 **8.7 秒**自愈。

2. **启动必被交互提示卡住**。`node dist/index.js` 启动时会跑 `PUBLIC_HOST` 交互引导，
   而守护进程是非 TTY，`readline` 永远等不到输入 → 冷启动可能卡死。
   **修复**：守护进程给所有子进程注入 `WINMCP_NONINTERACTIVE=1`，`.env` 里也固定写入。

3. **两个 OAuth 生产服务从来没真正启动过（隐性 bug）**。`auth-server-prod.mjs` 与
   `bridge-prod.mjs` 的入口判断写成
   `path.resolve(new URL(import.meta.url).pathname)`，在 Windows 上得到 `/F:/...`，
   与 `process.argv[1]` 的 `F:\...` 永不相等 → `isMain` 恒为 false → **脚本以退出码 0
   静默退出，端口从未监听**。之前「3012/3020 起不来」一直当成配置问题查，其实是这个。
   **修复**：改用 `fileURLToPath(import.meta.url)`。修完后 34 个 OAuth 用例仍全绿。

4. **桥接把 43 个工具全禁掉了（语义 bug）**。bridge 转发时注入 `x-aily-user: owner`，
   但它拿的是普通配对密钥、不是 `OWNER_CLIENT_ID` 那个专用客户端，
   `requestContext.extractRequestContext` 会把这种「冒充 owner」的声称直接丢弃
   （`userId = null`），于是每个 `tools/call` 都返回
   `Authentication required. Call the auth tool before using this tool.`
   **修复**：bridge 注入可配置的非 owner 身份 `BRIDGE_UPSTREAM_USER`（默认
   `gemini-bridge`）。这只会**降低**权限，不会提权；owner 专属工具仍然拒绝。
   同步修正了两处把这个错误行为断言成 `"owner"` 的测试——那正是它一直没被发现的原因。

**为什么这些之前没暴露**：`test/bridge-prod.test.mjs` 与 `e2e-prod.test.mjs` 用 stub
upstream，断言的是「header 等于 owner」，而不是「真实服务器接受这个身份」。
现在新增 `oauth-prod/live-probe.mjs`，对**真实运行中的** 3012 → 3020 → 3000 全链路
跑 9 段验收：授权页 → 发码 → 换 token（PKCE）→ 匿名 401 → initialize → 43 工具列表
→ 真跑 `ping` 拿到 `pong` → 刷新轮换 → 吊销后 401。

## 三、配置与凭据位置

| 内容 | 位置 |
|---|---|
| 运行配置 | `F:\win_MCP\.env`（已被 Git 忽略） |
| 审批密钥 | `%LOCALAPPDATA%\win-mcp\approval.key` |
| 配对登记 | `%LOCALAPPDATA%\win-mcp\clients.json`（只存 SHA-256 摘要） |
| 工作区目录 | `%LOCALAPPDATA%\win-mcp\local-workspaces.json` |
| 已登记工作区 | `win-mcp`（`F:\win_MCP`），配方 `verify`（typecheck）、`build` |
| 加密的 Muse 密钥 | `%LOCALAPPDATA%\win-mcp\muse-owner.pending.dpapi`（Windows 当前用户 DPAPI） |

**桌面 `WinMCP 云端 Agent 接入.md` 含明文 owner 密钥**，仅限本机使用，不要上传到任何对话、团队空间或 Git。

## 四、已知问题与待办

1. **Gemini 生产桥接：代码链路已跑通，但尚未在 Gemini 网页里完成关联**。
   `2026-12-04` 起 `oauth-prod/` 的 AS + bridge 真正能启动，对真实 WinMCP 的 9 段
   全链路验收通过（见第二节）。剩下的只是外部动作：在 Gemini 自定义 MCP 对话框里
   填 `https://mcp-oauth.example.com/mcp` + `AS_GEMINI_CLIENT_ID`，并在 PIN 页确认。
   **仍要注意**：`mcp:full` 会把 `execute_command`、`write_file` 一并开放给 Gemini，
   没有按工具细分 scope。若不想给到这个面，改 bridge 的 allowlist，不要动 AS。
2. **测试入口需要手动启动**：`oauth-as`（3011）与 `oauth-bridge`（3010）不在守护范围内。
3. **开机自启按用户要求未配置**：这是有意设置，不要擅自添加计划任务或服务。
   机器重启后需要人双击「启动 WinMCP 穿透」。
4. **未提交的本地文件**：`scripts/desktop-tunnel.ps1`、`scripts/winmcp-daemon.mjs`、
   `oauth-as/` 下的临时脚本、`.trash/`、`oauth-prod/`（含 `.bak` 备份与 `live-probe.mjs`）。
   提交前逐个判断，不要 `git add -A`。
5. **审批偏多**：默认策略未放宽，评估见 `docs/approval-friction-assessment.md`。若要减少弹窗，按该文的顺序做，不要直接关闭审批。
6. **限流阈值已上调**：`RATE_LIMIT_PER_MIN` 从 60 调到 240。原先 60/分钟在连续
   `list_directory` + `read_file` 的排查场景里会被打到 `rate_limit_exceeded`
   （`logs/desktop-mcp.err.log` 里 23:45 段有连续 8 条），表现就是「突然就不动了」。
   这是为了可用性做的取舍，仍然保留限流，没有关掉。

## 五、接手后的建议顺序

1. `git status` 确认分支和未提交内容；`npm test` 确认基线（应为 1049 通过）。
2. 确认守护在跑：`powershell -File scripts\desktop-tunnel.ps1 -Action Status`
   （三个端口都应是 `200`）。没跑就双击桌面「启动 WinMCP 穿透」。
3. 排查断线先看 `logs/daemon.log`（谁退出、退了几次、重启了几次），
   再看 `logs/daemon-<child>.log`（子进程自己的 stdout/stderr）。
   不要再靠 `desktop-mcp.err.log` 的时间戳猜测，那个文件现在是守护进程接管的。
4. 验证 OAuth 全链路不要再手工拼请求，直接跑 `node oauth-prod\live-probe.mjs`。
5. 改动完成后跑 `npm test`，并在报告里写清通过项与未执行项。

## 六、环境事实（便于快速判断）

- Node.js v24.14.1，npm 11.11.0，pnpm 10.33.2 均可用。
- 审批数据目录在仓库之外，`APPROVAL_DATA_DIR` 指向 `%LOCALAPPDATA%\win-mcp`。
- 生产隧道配置在 `%USERPROFILE%\.cloudflared\config.yml`，与 `mcp-test`、`mcp-oauth` 等独立主机名并存。
- 服务端日志在 `F:\win_MCP\logs\`，`desktop-mcp.err.log` 是生产运行日志。
