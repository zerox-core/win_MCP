# WinMCP 交接说明

更新：2026-12-04。交接对象：接手 WinMCP 的开发者或 Agent。本文只记录可核实的状态，未验证的一律标注。

## 一、当前状态（实测）

| 项目 | 状态 |
|---|---|
| 仓库 | `F:\win_MCP`，分支 `main`，与 `origin/main` 同步于 `6b19665` |
| 本地服务 | 运行中，`127.0.0.1:3000`，健康检查 `ok` |
| 公网入口 | `https://mcp.example.com/mcp` 健康检查 `ok` |
| 工具数量 | 43 |
| owner 绑定 | 已启用，`OWNER_CLIENT_ID` 指向专用配对 `muse-owner-dedicated` |
| 命令审批 | `OWNER_COMMAND_POLICY=approval`，未放宽 |
| 开机自启 | **没有配置**。电脑重启后服务不会自动启动 |

服务由 `scripts/desktop-tunnel.ps1` 管理，桌面上有「启动 WinMCP 穿透」「停止 WinMCP 穿透」两个快捷方式。

## 二、最近完成并验证的工作

1. **Gemini 网页版 OAuth 测试入口**（`oauth-as/` + `oauth-bridge/`）：只开放 `ping` 的独立服务，走 `mcp-test.example.com`。已实测关联成功、`pong` 返回、过期刷新、解绑失效。当前测试入口未随生产一起启动，需要时单独拉起。
2. **Windows 命令引号修复**：PowerShell 管道、Node 单行和嵌套 `cmd` 现在能正确执行。此前失败会表现为「打印脚本文本、退出码 0」，容易被误判为成功。
3. **常用操作路由**：`workspace_context` 会推荐 `git_status`、`git_diff`、`read_file`、`search_content`、`node_development`、`run_local_workflow`、任务查询，而不是让客户端拼 shell。固定验证配方使用后，进度和日志查询不再逐条审批。
4. **owner 绑定**：只有本机 `OWNER_CLIENT_ID` 对应的配对密钥才能使用 owner 身份；共享令牌、普通配对密钥和单独伪造的 `x-aily-user` 都不行。PIN 模式下仍需先 `auth`。
5. **任务签名密钥修复**：生产没有设 `APPROVAL_STATE_SECRET` 时，任务归属键此前会抛错导致 `INTERNAL_ERROR`。现在统一从 `approval.key` 解析，已有任务记录的归属保持稳定。
6. **旧密钥吊销**：曾写进桌面文档的生产密钥已吊销，复验返回 `401`；豆包原有配对保留。
7. **新用户安装引导**：`setup-winmcp.bat` / `scripts/setup-winmcp.ps1` 会自动生成 `.env`、安装构建、创建启停快捷方式和《WinMCP 使用引导.md》。已在隔离副本验证，重复运行不会覆盖已填值或重新生成密钥。

测试情况：全套 `1049` 项通过（`npm test`）。文档一致性测试 `11` 项通过。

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

1. **Gemini 生产桥接未完成（他人在做）**：仓库里的 `oauth-prod/` 由 Muse 为 Gemini 做优化时产生，计划用 `mcp:full` 把全部 43 个工具暴露给 Gemini。它**尚未部署、未做真实关联验证**，且会把 `execute_command`、`write_file` 一并开放。交接时不要把它当作已完成功能，也不要在未评估前上线。
2. **测试入口需要手动启动**：`oauth-as`（3011）与 `oauth-bridge`（3010）不在生产启动流程内。
3. **开机自启按用户要求未配置**：这是有意设置，不要擅自添加计划任务或服务。
4. **未提交的本地文件**：`scripts/desktop-tunnel.ps1`、`oauth-as/` 下的临时脚本、`.trash/`、`oauth-prod/`。提交前逐个判断，不要 `git add -A`。
5. **审批偏多**：默认策略未放宽，评估见 `docs/approval-friction-assessment.md`。若要减少弹窗，按该文的顺序做，不要直接关闭审批。

## 五、接手后的建议顺序

1. `git status` 确认分支和未提交内容；`npm test` 确认基线。
2. 检查服务是否在跑；没跑就双击桌面「启动 WinMCP 穿透」。
3. 需要改 Gemini 相关时，先读 `oauth-prod/BUILD_REPORT.md` 的「What is still NOT done」，不要假设它已上线。
4. 改动完成后跑 `npm test`，并在报告里写清通过项与未执行项。

## 六、环境事实（便于快速判断）

- Node.js v24.14.1，npm 11.11.0，pnpm 10.33.2 均可用。
- 审批数据目录在仓库之外，`APPROVAL_DATA_DIR` 指向 `%LOCALAPPDATA%\win-mcp`。
- 生产隧道配置在 `%USERPROFILE%\.cloudflared\config.yml`，与 `mcp-test`、`mcp-oauth` 等独立主机名并存。
- 服务端日志在 `F:\win_MCP\logs\`，`desktop-mcp.err.log` 是生产运行日志。
