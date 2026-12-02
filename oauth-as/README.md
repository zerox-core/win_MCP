# WinMCP OAuth test authorization server

This Node.js 22+ service is an isolated authorization server for the `ping`-only [MCP test bridge](../oauth-bridge/README.md). It implements authorization code + S256 PKCE, 15-minute access tokens, rotating refresh tokens, and revocation. Both services bind to loopback and never use production WinMCP credentials. This server is intended for a single-owner test, not a production identity provider.

## Private configuration

Set the following in an ignored `.env.oauth-as` next to the server. Restrict access to the env file and data directory to the operator's account. Do not reuse a production PIN or any production client key.

| Variable | Value |
| --- | --- |
| `AS_PORT` | Local listening port, default `3011` |
| `AS_ISSUER` | Public HTTPS test origin, without trailing slash |
| `AS_RESOURCE_URL` | Test MCP URL, e.g. `https://mcp-test.example.com/mcp` |
| `AS_GEMINI_CLIENT_ID` | Pre-registered public-client ID for the Gemini test |
| `AS_GEMINI_REDIRECT_URI` | Exact HTTPS callback from that Gemini connection dialog |
| `AS_OWNER_PIN` | Independent strong test PIN, at least 8 characters |
| `AS_JWT_SECRET` | Random signing secret, at least 32 characters |
| `AS_ALLOWED_SUBJECT` | Stable test subject, e.g. `owner` |
| `AS_INTROSPECTION_CLIENT_ID` | Bridge-only introspection client ID |
| `AS_INTROSPECTION_CLIENT_SECRET` | Bridge-only random client secret |
| `AS_DATA_DIR` | Private storage, default `./data` when launched here; keep overrides outside the repository |

Start from this directory using `node --env-file=.env.oauth-as auth-server.mjs`. From the repository root, `node oauth-as/gen-bridge-env.mjs` generates the ignored bridge config without printing values. The generator targets the standard local test ports. Keep both matching when changing ports.

## Public HTTPS routing

| Paths | Loopback target |
| --- | --- |
| `/mcp`, `/.well-known/oauth-protected-resource` | `127.0.0.1:3010` |
| `/authorize`, `/token`, `/revoke` | `127.0.0.1:3011` |
| `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration` | `127.0.0.1:3011` |
| Everything else, including `/introspect` | 404 |

Use a separate test tunnel with a final 404 rule and no production routes. Introspection uses Basic credentials over loopback. It is not advertised in public metadata. Do not publish the AS health endpoint or the runtime data directory. Unnecessary public routes, automatic client registration, and production forwarding are out of scope.

## Gemini web verification

In the custom MCP connection dialog, enter the public test `/mcp` URL. Use the configured client ID and leave the client secret empty; the test implements manual public-client registration only. The registered callback must match exactly. Approve access at the test server using its own PIN. Confirm the tool list shows only `ping`, run it to get `pong`, then separately verify refresh after expiry and unlinking. If the web UI requires a nonempty client secret or dynamic registration, stop and capture the sanitized error rather than reusing the introspection credentials or changing production auth.

From the repository root:

```powershell
node --test test/oauth-ping-bridge.test.mjs oauth-as/test/auth-server.test.mjs
node --env-file=oauth-as/.env.oauth-as oauth-bridge/verify-deployment.mjs
```

The second command exercises the public test deployment, revokes the pair it generates, and prints only pass/fail checks. It verifies neither an actual Gemini browser association nor Google-managed refresh or unlinking.
