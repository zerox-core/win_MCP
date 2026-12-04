# WinMCP production OAuth bridge + authorization server

Gemini web → **all 43 production WinMCP tools** via standard OAuth 2.1.
**Zero dependencies** — only Node.js stdlib (`node:http`, `node:crypto`,
`node:fs`, Node.js 22+). Two separate processes on the Windows machine:

| Process | File | Listens on | Role |
|---|---|---|---|
| Authorization server | `auth-server-prod.mjs` | `127.0.0.1:3012` | Issues codes, access + refresh tokens, answers introspection |
| Bridge (resource server) | `bridge-prod.mjs` | `127.0.0.1:3020` | Validates OAuth tokens, proxies MCP JSON-RPC to production WinMCP |

This is the **production** counterpart of the ping-only test entry
(`oauth-bridge/` + `oauth-as/`, scope `mcp:ping`, `mcp-test.example.com`).
The test entry is untouched by this build. Production WinMCP itself is
not modified: the bridge forwards to the existing production endpoint
(`http://127.0.0.1:3000/mcp`) with the existing production client key.

> **Security scope — read this first.** The `mcp:full` scope grants Gemini
> access to **every** production tool, including `read_file`, `write_file`,
> `execute_command`, `git_*` and the development tools. That means Gemini
> can read, write and execute on the Windows machine, subject only to
> WinMCP's own directory approvals and command approvals. The PIN +
> consent page is the only gate: whoever approves there grants all of it.
> Keep the scope small only by not associating; there is no per-tool scope
> in this build.

## Fixed integration values

| Item | Value |
|---|---|
| Issuer | `https://mcp-oauth.example.com` |
| Resource URL | `https://mcp-oauth.example.com/mcp` |
| Scope | `mcp:full` (only scope; all tools are behind it) |
| Access token TTL | 15 min (`expires_in` 900) |
| Refresh token TTL | 30 days, rotated on every use |
| Authorization code TTL | 10 min, single-use |
| AS port | `3012` (loopback only) |
| Bridge port | `3020` (loopback only) |
| Upstream | `http://127.0.0.1:3000/mcp` (production WinMCP) |

## Environment variables

Create the two files next to the scripts (see `.env.example` for the
template with empty values). **Never commit them** — they hold the owner
PIN, the JWT secret, the introspection secret and the production client key.

### Authorization server (`.env.oauth-as-prod`)

| Variable | Required | Description |
|---|---|---|
| `AS_PORT` | no (default `3012`) | Loopback listen port (`0` = ephemeral, tests only) |
| `AS_ISSUER` | no (default `https://mcp-oauth.example.com`) | Absolute HTTPS URL, no trailing slash |
| `AS_RESOURCE_URL` | no (default `https://mcp-oauth.example.com/mcp`) | Must be HTTPS and end in `/mcp` |
| `AS_OWNER_PIN` | **yes**, min 8 chars | Owner PIN checked at `/authorize` (constant-time compare) |
| `AS_JWT_SECRET` | **yes**, min 32 chars | HS256 signing key. Env only, never in files |
| `AS_DATA_DIR` | no (default `./data`) | File-backed JSON store (`clients.json`, `codes.json`, `tokens.json`, `authorize.log`) |
| `AS_GEMINI_CLIENT_ID` | **yes** | Pre-registered public client id for Gemini (fresh UUID, no secret) |
| `AS_GEMINI_REDIRECT_URI` | **yes** | Must equal the captured production redirect URI exactly (see below) |
| `AS_ALLOWED_SUBJECT` | **yes** | Stable subject for the owner, e.g. `owner` |
| `AS_INTROSPECTION_CLIENT_ID` | **yes** | Client id the bridge uses for `client_secret_basic` introspection |
| `AS_INTROSPECTION_CLIENT_SECRET` | **yes** | Matching secret (bridge side only — never give it to Gemini) |

### Bridge (`.env.oauth-bridge-prod`)

| Variable | Required | Description |
|---|---|---|
| `BRIDGE_RESOURCE_URL` | no (default `https://mcp-oauth.example.com/mcp`) | Must end in `/mcp` |
| `BRIDGE_PORT` | no (default `3020`) | Loopback listen port (`0` = ephemeral, tests only) |
| `BRIDGE_ISSUER` | **yes** | Must equal `AS_ISSUER` exactly |
| `BRIDGE_INTROSPECTION_URL` | no (default `http://127.0.0.1:3012/introspect`) | Loopback only; external introspection must be HTTPS |
| `BRIDGE_UPSTREAM_URL` | no (default `http://127.0.0.1:3000/mcp`) | Production WinMCP MCP endpoint |
| `BRIDGE_UPSTREAM_CLIENT_KEY` | **yes** | Production WinMCP client key (the credential the bridge forwards with) |
| `BRIDGE_INTROSPECTION_CLIENT_ID` | **yes** | Must match `AS_INTROSPECTION_CLIENT_ID` |
| `BRIDGE_INTROSPECTION_CLIENT_SECRET` | **yes** | Must match `AS_INTROSPECTION_CLIENT_SECRET` |
| `BRIDGE_GEMINI_CLIENT_ID` | **yes** | Must match `AS_GEMINI_CLIENT_ID` |
| `BRIDGE_ALLOWED_SUBJECT` | **yes** | Must match `AS_ALLOWED_SUBJECT` |

## Start

```powershell
# Terminal 1 — authorization server
node --env-file=.env.oauth-as-prod auth-server-prod.mjs
# Terminal 2 — bridge
node --env-file=.env.oauth-bridge-prod bridge-prod.mjs
```

Both listen on `127.0.0.1` only. Run the tests any time (no services needed):

```powershell
node --test test/auth-server-prod.test.mjs test/bridge-prod.test.mjs test/e2e-prod.test.mjs
```

## Registering the Gemini client (manual — no dynamic registration)

Dynamic client registration is deliberately **not** implemented and not
advertised in discovery metadata. Register once, manually:

1. In Gemini web, open the custom MCP dialog and enter the production
   resource URL first: `https://mcp-oauth.example.com/mcp`.
2. Click **"复制重定向 URI"** and copy the complete value. It is a **new**
   URI, different from the test entry's `...-792ee1df54e8aee691ea9fdb` —
   Gemini generates one per custom app. It will look like
   `https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-<new hash>`.
3. Set `AS_GEMINI_REDIRECT_URI` to that exact value (no wildcards), and
   generate a fresh UUID for `AS_GEMINI_CLIENT_ID` (and the same value for
   `BRIDGE_GEMINI_CLIENT_ID`). The client is public: **no client secret**
   goes in the Gemini dialog.
4. In the Gemini dialog, fill the URL + client ID, leave the secret blank,
   verify the redirect URI matches exactly, then associate.

## Tunnel routing

Public host `mcp-oauth.example.com` (Cloudflare Tunnel on the Windows
machine). Production `mcp.example.com` routing stays untouched, and the
test host `mcp-test.example.com` stays untouched.

| Public path | Target |
|---|---|
| `/mcp` | `127.0.0.1:3020` (bridge) |
| `/.well-known/oauth-protected-resource` | `127.0.0.1:3020` (bridge) |
| `/authorize` | `127.0.0.1:3012` (AS) |
| `/token` | `127.0.0.1:3012` (AS) |
| `/revoke` | `127.0.0.1:3012` (AS) |
| `/.well-known/oauth-authorization-server` | `127.0.0.1:3012` (AS) |
| `/.well-known/openid-configuration` | `127.0.0.1:3012` (AS) |
| `/introspect` | **NOT routed publicly.** The bridge calls `http://127.0.0.1:3012/introspect` directly on loopback. |

## Endpoints

### Authorization server

| Endpoint | Notes |
|---|---|
| `GET /.well-known/oauth-authorization-server`, `GET /.well-known/openid-configuration` | Discovery; no `registration_endpoint` (manual registration only) |
| `GET /authorize` | Validates `response_type=code`, exact `client_id`/`redirect_uri`/`resource`, S256 PKCE, `mcp:full` scope; renders PIN + consent page. Bad `redirect_uri` → 400 JSON, never redirects to an unregistered URI |
| `POST /authorize` | Constant-time PIN check, `consent=approve` required; mints single-use code (10 min). Browsers get a 200 confirmation page with a manual "Continue back to Gemini" link (+ 2s auto-redirect); non-HTML clients get the plain 302. Wrong PIN stays on the form with a visible error; Deny needs no PIN. Max 10 failed PIN attempts per 15 min per IP → 429. Every POST writes one audit line to `data/authorize.log` (UTC time, result, redirect host only — never PIN/code/token/state/full URL) |
| `POST /token` | `authorization_code` (verifies code, redirect, PKCE) and `refresh_token` (rotates; old refresh token dies). Issues HS256 JWT (15 min) + opaque refresh token (30 days) |
| `POST /revoke` | `client_secret_basic` (introspection creds) or the public Gemini client for its own tokens. Revoking either token kills the pair. Always 200 for unknown tokens (RFC 7009) |
| `POST /introspect` | Requires introspection `client_secret_basic`. Returns `active`, `iss`, `sub`, `client_id`, `aud`, `exp`, `scope`, `token_type`, `iat`, `jti`. Unknown/expired/revoked → `{"active": false}` |
| `GET /health` | Liveness only |

### Bridge

| Endpoint | Notes |
|---|---|
| `GET /.well-known/oauth-protected-resource` | Resource metadata: resource, `authorization_servers`, `bearer_methods_supported: ["header"]`, `scopes_supported: ["mcp:full"]` |
| `POST /mcp`, `GET /mcp`, `DELETE /mcp` | MCP Streamable HTTP, proxied to the upstream. Validates the Bearer token via introspection first (see below), then forwards the body as-is |
| `GET /health` | Liveness only |
| `/introspect` | **Not served.** This process has no introspection endpoint |

### Bridge token checks (per request)

Introspection POST to `BRIDGE_INTROSPECTION_URL` with `client_secret_basic`
(the bridge's own credential), 3 s timeout. The token must satisfy **all**
of: `active: true`, `iss` == `BRIDGE_ISSUER` exactly, `sub` ==
`BRIDGE_ALLOWED_SUBJECT`, `client_id` == `BRIDGE_GEMINI_CLIENT_ID`,
`aud` == the full resource URL (string or single-element array),
`exp` in the future, `scope` containing `mcp:full`. Otherwise:

| Condition | Response |
|---|---|
| No token / malformed / inactive / wrong issuer, subject, client, audience, expired | `401` + `WWW-Authenticate: Bearer resource_metadata="...", scope="mcp:full", error="invalid_token"` |
| Valid token, scope missing `mcp:full` | `403` + `WWW-Authenticate` with `error="insufficient_scope"` |
| Introspection unreachable / bad response | `503` `{"error":"authorization_unavailable"}` |
| Upstream unreachable | `502` `{"error":"upstream_unavailable"}` |

On forward, the bridge **strips** the OAuth Bearer token and injects
`Authorization: Bearer <BRIDGE_UPSTREAM_CLIENT_KEY>` plus
`x-aily-user: owner`. The upstream response (status, body, `Mcp-Session-Id`)
is returned as-is, including elicitation `inputRequired` payloads
(directory approval, command confirmation) — those are answered by the
user in Gemini, not by the bridge.

## Acceptance checklist

1. `curl https://mcp-oauth.example.com/mcp` with no token → `401` with `WWW-Authenticate` pointing at the protected-resource metadata.
2. Discovery at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server` is correct (issuer, resource, `mcp:full`).
3. Gemini web completes authorization-code + PKCE association (new production client ID + new redirect URI); the tool list shows the production tools (43, including `ping`, `read_file`, `execute_command`).
4. `ping` returns `pong` through the bridge; a read-only `list_directory` / `read_file` works through Gemini.
5. After the access token naturally expires, Gemini refreshes without re-login.
6. After disconnecting in Gemini, the old access token **and** the old refresh token are both unusable (`/introspect` → `{"active": false}`); the bridge returns `401`.
7. Production `https://mcp.example.com/mcp` and the test entry are unaffected (health still 200, test entry still behaves as before).
