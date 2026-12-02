# WinMCP OAuth ping 测试入口

这是 Gemini 网页版的第一阶段兼容性测试，不是生产 WinMCP 的代理。进程只监听回环，独立提供 `ping`，不加载生产配置、文件工具、命令工具或生产 Bearer 密钥。授权码、PKCE、浏览器登录、令牌签发、刷新、解除关联由独立的授权服务负责；本仓库提供一个[单用户测试授权服务](../oauth-as/README.md)。

## 上线前需要确认

- Gemini 弹窗「复制重定向 URI」的完整值。只在独立 OAuth 客户端中精确登记，不接受通配符或客户端自报回调。
- 测试 HTTPS 子域名和托管位置。若选 Windows 本机，再为单独的测试子域名配置流量到 `127.0.0.1:3010`；保持现有生产路由不动。只需公开 `/mcp` 和 OAuth 资源发现路由，不公开本机配置或进程管理端口。
- 授权服务与登录方式。优先用已有的成熟授权服务、单独预注册 Gemini 客户端、限制到指定账号，不复用 WinMCP 配对码、PIN 或桌面接入密钥。先验证手动注册；确有需要再配置受限的动态注册。

## 授权服务契约

- 通过公开 HTTPS 授权服务器元数据提供授权码流程和 PKCE S256；精确匹配重定向 URI 与资源地址。授权服务应能在其账号关联流程记录同意并吊销整个授权及相关刷新令牌。
- 内省默认走 `http://127.0.0.1:3011/introspect`，不配置公网路由。只有显式回环 IP 地址可用 HTTP；外部内省地址必须使用 HTTPS。资源端使用独立的 `client_secret_basic` 凭据（不是给 Gemini 填的客户端密钥）。内省需要返回 `active: true`、`iss`、`sub`、`client_id`、`aud`、`exp` 和包含 `mcp:ping` 的 `scope`。这些字段在内省标准中有的是可选字段，此入口要求授权服务提供它们以绑定身份。`aud` 是测试 MCP 完整 URL，允许字符串或只含这一项的数组，`exp` 为 Unix 秒数。解除关联时授权服务需把旧访问令牌标记为 inactive，并同时使旧刷新令牌失效。
- 授权服务元数据、`authorize`、`token` 和 `revoke` 等端点由所选服务提供，测试入口不冒充授权服务器。参考 [Google OAuth 2.1 指南](https://developers.google.com/connected-apps/mcp/oauth)和 [MCP 授权服务器发现](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery)。

## 启动

需要已安装项目依赖、Node.js 22+。用独立的 `.env.oauth-bridge` 或进程环境配置，不修改生产配置，不保存回调凭据到仓库。

| 变量 | 要求 |
| --- | --- |
| `BRIDGE_RESOURCE_URL` | 测试入口，例如 `https://mcp-test.example.com/mcp` |
| `BRIDGE_PORT` | 本机监听端口，默认 `3010` |
| `BRIDGE_ISSUER` | 外部授权服务的 HTTPS issuer，与内省 `iss` 逐字一致 |
| `BRIDGE_INTROSPECTION_URL` | 内省地址；本机默认 `http://127.0.0.1:3011/introspect`，外部服务使用 HTTPS |
| `BRIDGE_INTROSPECTION_CLIENT_ID` | 资源端内省专用客户端 ID |
| `BRIDGE_INTROSPECTION_CLIENT_SECRET` | 资源端内省专用密钥，仅填在私密配置 |
| `BRIDGE_GEMINI_CLIENT_ID` | Gemini 关联所用的正式 OAuth 客户端 ID |
| `BRIDGE_ALLOWED_SUBJECT` | 授权服务分配给你账号的稳定 subject，不填任意邮件地址 |

```powershell
node --env-file=.env.oauth-bridge oauth-bridge/start.mjs
```

## 验收

```powershell
node --test test/oauth-ping-bridge.test.mjs
```

本机测试使用模拟内省响应，覆盖发现、认证、`ping`、未经授权工具、吊销状态与内省故障。它不会启动隧道、读取生产密钥或接入 Gemini。

真实 Gemini 验收顺序：无令牌的 `/mcp` 返回 `401` 并给出发现地址；Gemini 网页通过授权码和 PKCE 完成关联；工具列表仅含 `ping` 并返回 `pong`；自然过期后正常刷新；解除关联后旧访问令牌和旧刷新令牌均不可用。目录选择、文件访问和授权弹窗另做独立测试，不作为这个入口的功能。
