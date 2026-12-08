# Build report â€?winmcp-oauth-as

Date: 2026-12-03
Location: `~/workspace/winmcp-oauth-as/` (local build only â€?nothing was
touched in `F:\win_MCP` and no production config was changed)

## What was built

A minimal, zero-dependency (Node.js stdlib only) OAuth 2.1 authorization
server for the WinMCP â†?Gemini web integration. It is the authorization
server only; the existing `oauth-bridge` (127.0.0.1:3010) stays the
resource server and validates tokens solely via RFC 7662 introspection
against this AS.

### Files

| File | What it is |
|---|---|
| `auth-server.mjs` | The server. `loadSettings(env)` + `createServer(settings)` (exported for tests); auto-starts on `127.0.0.1:3011` when run directly |
| `test/auth-server.test.mjs` | 12 tests, `node:test` + global `fetch`, server on an ephemeral loopback port with a temp data dir |
| `README.md` | Env-var table, start command, manual Gemini client registration, tunnel routing table, acceptance checklist |
| `BUILD_REPORT.md` | This file |

### Endpoints implemented

- `GET /.well-known/oauth-authorization-server` and `/.well-known/openid-configuration`
  (no `registration_endpoint` â€?manual registration only, as specified)
- `GET /authorize` â€?validates response_type, exact client/redirect/resource,
  S256 PKCE, `mcp:ping` scope; renders PIN + consent page; bad redirect_uri
  â†?400 JSON, never redirects to an unregistered URI
- `POST /authorize` â€?constant-time PIN check, consent required, single-use
  code (10 min), 10 failed PIN attempts / 15 min / IP â†?429
- `POST /token` â€?`authorization_code` (code + redirect + PKCE verified) and
  `refresh_token` (rotates; old refresh token dies). Issues HS256 JWT
  (15 min, `iss`/`sub`/`aud`/`client_id`/`scope`/`exp`/`iat`/`jti`) +
  opaque 256-bit refresh token (30 days)
- `POST /revoke` â€?introspection `client_secret_basic` or the public Gemini
  client for its own tokens; revoking either token kills the pair; always
  200 for unknown tokens (RFC 7009)
- `POST /introspect` â€?introspection `client_secret_basic` only; returns
  exactly the fields the bridge checks (`active`, `iss`, `sub`, `client_id`,
  `aud`, `exp`, `scope`, `token_type`, `iat`, `jti`); unknown/expired/revoked
  â†?`{"active": false}`
- `GET /health` â€?liveness only

### Storage & security

- File-backed JSON in `AS_DATA_DIR` (`clients.json` seeded from env at
  startup, `codes.json`, `tokens.json`), atomic write (temp file + rename).
- Refresh tokens and authorization codes are stored only as SHA-256 hashes.
- Constant-time comparisons for PIN and secrets; `no-store` headers on
  token responses; 64 KB body limit; no PINs, secrets, codes or tokens
  are ever logged. JWT secret comes from env only.

## Test results

`node --test test/auth-server.test.mjs` â€?**12/12 pass**:

```
âœ?discovery metadata has all required fields, no registration_endpoint
âœ?authorize rejects bad redirect_uri with 400 and never redirects elsewhere
âœ?authorize rejects missing PKCE and wrong client
âœ?authorize rejects wrong PIN
âœ?happy path: authorize -> code -> token -> introspect passes bridge-style checks
âœ?PKCE mismatch is rejected
âœ?authorization code reuse is rejected
âœ?refresh rotates: old refresh token is dead, new tokens work
âœ?revoke kills access + refresh tokens
âœ?introspect rejects wrong credentials
âœ?expired token introspects inactive
âœ?unsupported grant type is rejected
â„?tests 12
â„?pass 12
â„?fail 0
â„?duration_ms 351.292446
```

CLI smoke test also passed: started with `node --env-file=.env.oauth-as
auth-server.mjs`, `/health` returned `{"status":"ok",...}` and discovery
returned the full metadata document (test env file and data dir deleted
afterwards).

## What is still NOT done (needs the user's machine)

1. **Transfer**: copy `~/workspace/winmcp-oauth-as/` to the Windows machine
   (suggested `F:\win_MCP\oauth-as\`, next to `oauth-bridge/`).
2. **`.env.oauth-as` values**: generate a real owner PIN (8+ chars) and a
   real JWT secret (32+ chars), set `AS_GEMINI_CLIENT_ID` to the Gemini
   client id, and set the introspection client id/secret â€?the same pair
   the bridge is configured with (`BRIDGE_INTROSPECTION_CLIENT_ID` /
   `BRIDGE_INTROSPECTION_CLIENT_SECRET`). No `.env.oauth-as` file was
   created here, so no secret exists yet.
3. **Tunnel**: add `mcp-test.example.com` routing per the README table
   (AS paths â†?127.0.0.1:3011, `/mcp` + protected-resource metadata â†?   127.0.0.1:3010). Production `mcp.example.com` routing untouched.
4. **Bridge config**: point `BRIDGE_INTROSPECTION_URL` at this AS's
   `/introspect` and confirm `BRIDGE_ISSUER` / `BRIDGE_GEMINI_CLIENT_ID` /
   `BRIDGE_ALLOWED_SUBJECT` match the AS settings.
5. **Gemini association**: run the acceptance checklist in README.md
   (401 without token â†?associate â†?`ping`/`pong` â†?refresh â†?revoke
   kills both tokens). Not done â€?needs the live tunnel + Gemini.
