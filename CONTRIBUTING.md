# 参与贡献 / Contributing to win_MCP

感谢你对 **win_MCP** 的兴趣！由于本项目直接运行在个人 Windows 主机上，涉及文件系统、命令执行与 OAuth 鉴权，所有代码合并均以**安全边界与可验证性**为第一原则。

## 1. 分支与提交规范

- `main` 分支始终保持可构建、可运行状态，请勿直接向 `main` 推送大改动。
- 请从最新的 `main` 创建短生命周期分支：
  - 新功能：`feat/<short-name>`
  - 修复：`fix/<short-name>`
  - 文档或教学引导：`docs/<short-name>`
  - 安全加固：`security/<short-name>`
- 提交信息建议使用约定式提交前缀（例如 `feat(panel): ...`、`fix(oauth): ...`、`docs(onboarding): ...`）。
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
- **CI 必须全绿**：所有 PR 必须通过 `Windows Development CI`（含构建、测试、`npm audit` 与密钥扫描）。

## 4. 审核与合并策略

- 所有代码类 PR 均需由仓库维护者（`@zerox-core`，见 `.github/CODEOWNERS`）人工审核通过后方可合并；**外部代码 PR 不启用自动审批**。
- 涉及 `src/security/`、`src/tools/`、`oauth-prod/`、`broker/`、`scripts/`、`.github/` 或 `package.json` 的变更，CI 会自动添加风险提示标签并触发重点人工复核。
- 纯文档错别字修正或明确的小范围改动，通常会在 CI 通过后尽快合并。
