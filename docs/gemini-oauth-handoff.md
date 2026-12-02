# WinMCP → Gemini 网页版 OAuth 交接

## 已验证

- [授权服务](../oauth-as/README.md)和 [MCP 桥接](../oauth-bridge/README.md)是独立于生产 WinMCP 的测试实例，分别监听回环的 3011 和 3010。通过独立测试隧道访问；没有修改生产服务、隧道配置或现有 DNS 记录。公开路由只包含 `/mcp`、发现、授权、令牌交换和吊销，内省只走回环。
- 本机回归测试 18 项通过：授权服务 13 项（含 Windows CLI 启动回归）、桥接 5 项。
- 脱敏[部署验收](../oauth-bridge/verify-deployment.mjs)通过：公开 `/mcp` 无令牌返回 `401` 和资源发现地址；发现返回 `200`；公开 `/introspect` 返回 `404`；授权码 + PKCE 交换返回 `200`；OAuth 后工具列表只有 `ping`，调用返回 `pong`；刷新令牌不能当访问令牌使用；刷新后吊销，访问和刷新令牌都失效。
- 配置和授权数据不纳入 Git；旧有桌面脚本及已知问题的无关改动未混入。生产审批没有放宽；后续方向单独记录在[审批精简评估](approval-friction-assessment.md)。

## 下一步：真实 Gemini 网页端

1. 在登录的 Gemini 网页打开「关联的应用 → 自定义 → 连接到 MCP 服务器」。填写现有测试部署的 HTTPS `/mcp` 地址和本机测试授权服务中预注册的客户端 ID。测试客户端为公有客户端，密钥栏留空。不要填写生产 Bearer 密钥或内省专用密钥。
2. 对照本地私密配置核对 Gemini 给出的回调地址是否完全相同。进入测试授权页时，核对地址为测试域名，再输入测试 PIN 并确认。不在聊天、截图和日志中记录 PIN、授权码、回调参数或令牌。
3. 确认关联成功、工具列表只有 `ping`、Gemini 实际收到 `pong`。测试 API 跑通不能代替这一步。若网页强制要求客户端密钥、动态注册或其他未约定字段，记录脱敏错误并停止；不猜填、不更改生产鉴权。
4. 分别验证自然过期后 Gemini 能刷新，以及解除关联后旧访问、刷新令牌都不可用。当前测试授权服务每次轮换刷新令牌；若真实 Gemini 持久关联与此不兼容，按浏览器实测结果调整测试服务策略，不当作已验证。

可从仓库根目录运行：

```powershell
node --test test/oauth-ping-bridge.test.mjs oauth-as/test/auth-server.test.mjs
node --env-file=oauth-as/.env.oauth-as oauth-bridge/verify-deployment.mjs
```

这两个命令均不会访问生产 WinMCP。涉及登录的真实 Gemini 验收仍需在登录的浏览器中完成。
