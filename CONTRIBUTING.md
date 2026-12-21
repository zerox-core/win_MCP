# 参与贡献 / Contributing to win_MCP

感谢你对 **win_MCP** 的兴趣！由于本项目直接运行在个人 Windows 主机上，涉及文件系统、命令执行与 OAuth 鉴权，所有代码合并均以**安全边界与可验证性**为第一原则。

## 1. 分支与提交规范

- `main` 分支始终保持可构建、可运行状态，请勿直接向 `main` 推送大改动。
- 请从最新的 `main` 创建短生命周期分支：
  - 新功能：`feat/<short-name>`
  - 修复：`fix/<short-name>`
  - 扩展插件：`ext/<short-name>`
  - 文档或教学引导：`docs/<short-name>`
  - 安全加固：`security/<short-name>`
- 提交信息建议使用约定式提交前缀（例如 `feat(panel): ...`、`feat(ext): ...`、`fix(oauth): ...`、`docs(onboarding): ...`）。
- 本仓库默认使用 **Squash and merge** 合并 PR，合并后自动清理源分支。

## 2. 本地开发与验证

在提交 PR 前，请至少在本地跑通以下检查：

```powershell
npm ci
npm run typecheck
npm run build
npm test
```

如果改动涉及以下模块，请一并运行对应验证：

- `panel/`：`node --check panel/server.mjs` 与 `node --check panel/public/app.js`
- `oauth-prod/`：`node --test oauth-prod/test/auth-server-prod.test.mjs`
- `broker/`：`dotnet test broker/WinMcp.AdminBroker.Tests/WinMcp.AdminBroker.Tests.csproj`

> 如需端到端联调，请使用独立的测试环境与测试数据目录（参见 README「测试环境」一节），不要直接污染生产配置。

## 3. 安全红线（必读）

- **严禁提交任何本机私密信息**：包括但不限于 `.env*`、`clients.json`、`MCP_AUTH_TOKEN`、`AS_OWNER_PIN`、`AS_JWT_SECRET`、Cloudflare Tunnel UUID / 证书 JSON、ngrok authtoken、个人公网域名或真实本机路径。
- **不要绕过安全门禁**：不要在未充分讨论的情况下放宽 `ALLOWED_DIRS` 边界、路径穿越校验、`.trash/` 软删或默认命令审批策略。
- **CI 必须全绿**：所有 PR 必须通过 `Windows Development CI`（含构建、测试、扩展契约校验、`npm audit` 与密钥扫描）。

## 4. 审核、分区自治与发版策略

仓库通过 GitHub Ruleset（`Protect main`）与 `.github/CODEOWNERS` 将代码划分为两个区域：

- **核心与高敏区（需 `@zerox-core` 人工审批）**：涉及 `src/security/`、`src/tools/`、`src/extensions/contract.ts`、`src/extensions/loader.ts`、`oauth-prod/`、`broker/`、`panel/`、`scripts/`、`.github/`、`package.json` 等核心路径的 PR，必须同时满足 CI 全绿 + `@zerox-core` 审核通过。
- **协作者自治区（CI 全绿即可免审批合并）**：仅改动以下路径的 PR，已获得仓库 `Write` 权限的核心协作者在 `Windows Development CI` 全绿后可直接合并，无需等待主维护者审批：
  - `src/extensions/community/` 与 `src/extensions/registry.ts`（非核心扩展实现与注册）
  - `test/extensions/`（扩展单测）
  - `browser-bridge/`（浏览器桥接扩展）
  - `docs/`（文档）

### 非核心扩展开发协议

- 非核心/实验性工具请统一放置在 `src/extensions/community/`，通过 `defineExtension(...)` 实现并在 `src/extensions/registry.ts` 注册（详见 `src/extensions/community/README.md`）。
- 所有扩展工具名必须使用 `ext_<id>_*` 前缀，自动归入 `discover_tools` / `invoke_tool` 延迟目录，并由 `src/extensions/loader.ts` 统一套用鉴权与并发控制，由 `test/extension-contract.test.mjs` 在 CI 中强制校验。

### 协作者发版流程（Release）

1. 在发布前确认目标 `main` commit 对应的版本号（`package.json` 中的 `version`）已更新。
2. 基于该 `main` commit 创建符合 `vX.Y.Z` 格式的正式 GitHub Release（不要勾选 Pre-release）。
3. Release 发布后会自动触发 `.github/workflows/publish-runtime.yml`，等待对应 `main` commit 的 `Windows Development CI` 通过后，自动校验并挂载 `WinMCP-vX.Y.Z-win-x64.zip` 与 `.sha256` 到 Release（供控制面板一键更新使用）。
