# Build report â€?WinMCP production OAuth bridge + authorization server

Built 2026-12-04 in `~/workspace/winmcp-oauth-prod/` (sandbox). **Nothing was
transferred, committed or pushed.** No production service was touched.

## What was built

Pure Node.js stdlib, zero dependencies (Node 24 in the sandbox; requires 22+).

| File | Size | What it is |
|---|---|---|
| `auth-server-prod.mjs` | ~28 KB | Production authorization server (OAuth 2.1). Adapted from the ping-only test AS, with the deployed test-AS fixes ported over (see below). |
| `bridge-prod.mjs` | ~14 KB | Production MCP resource server: stdlib-only transparent JSON-RPC proxy to production WinMCP. |
| `test/auth-server-prod.test.mjs` | ~17 KB | 19 AS tests. |
| `test/bridge-prod.test.mjs` | ~13 KB | 14 bridge tests (stub introspection + stub upstream). |
| `test/e2e-prod.test.mjs` | ~8 KB | 1 end-to-end test: real AS + real bridge + stub upstream, full OAuth flow â†?proxied tools. |
| `README.md` | ~11 KB | Env tables, start commands, tunnel routing, Gemini registration, acceptance checklist. |
| `.env.example` | ~2 KB | Placeholder templates for both services, all values empty. |

## Design decisions (vs the test entry)

- **Issuer / resource / scope:** `https://mcp-oauth.example.com`, `https://mcp-oauth.example.com/mcp`, scope `mcp:full` (not `mcp:ping`). Ports `3012` (AS) / `3020` (bridge) â€?no clash with the test services on `3011`/`3010`.
- **Redirect URI is NOT hardcoded.** Gemini generates a new redirect URI per custom app, so the production value is unknown until the production app is created in the Gemini dialog. `AS_GEMINI_REDIRECT_URI` comes from env; `loadSettings` rejects wildcards and non-HTTPS values.
- **Bridge is a proxy, not an SDK server.** The test bridge used `@modelcontextprotocol/*` + zod to serve a local `ping`. The production bridge uses only `node:http`: it validates the token via introspection, strips the OAuth token, injects the production client key + `x-aily-user: owner`, and forwards the JSON-RPC body as-is. The full production tool list (43 tools) is exposed unchanged, including elicitation `inputRequired` payloads and `Mcp-Session-Id` passthrough. GET/DELETE on `/mcp` are proxied too (SSE stream / session end).
- **Deployed test-AS fixes ported into the production AS:** after code issuance, browsers get a 200 confirmation page with a manual "Continue back to Gemini" link (+ 2 s auto-redirect) instead of relying only on the 302 (the bare 302 was observed getting lost on the way back to Google); a wrong PIN stays on the form with a visible error; Deny needs no PIN; every authorize POST writes one audit line to `data/authorize.log` (UTC time, result, redirect host only).
- **`/introspect` is loopback-only.** The bridge calls `http://127.0.0.1:3012/introspect` directly; it is not in the tunnel routing table and the bridge serves no introspection endpoint (404).
- **No secrets anywhere in this directory.** All credentials come from env. Test values are obviously fake (`test-pin-1234`, `stub-upstream-client-key`, etc.) and live only in test files.

## Test results

Run: `node --test test/auth-server-prod.test.mjs test/bridge-prod.test.mjs test/e2e-prod.test.mjs`

```
tests 34, pass 34, fail 0
```

- **AS (19):** discovery (prod issuer/resource/scope, no `registration_endpoint`); redirect-URI validation (wildcard/non-HTTPS rejected); bad redirect â†?400 with no redirect; missing PKCE / wrong client; wrong scope (`mcp:ping` rejected); wrong PIN stays on form with visible error; Deny without PIN; happy path authorize â†?code â†?token â†?introspect (bridge-style checks); confirmation page with working code; audit line with no secrets; PKCE mismatch; code reuse; refresh rotation; revoke kills both tokens; introspect wrong creds â†?401; expired token inactive; unsupported grant; health.
- **Bridge (14):** discovery; health; no token â†?401 + `WWW-Authenticate` discovery; malformed token â†?401; inactive token â†?401; valid token without `mcp:full` â†?403 `insufficient_scope`; introspection failure â†?503; introspection uses `client_secret_basic`; proxied `initialize` (OAuth token stripped, upstream key + `x-aily-user: owner` injected, `Mcp-Session-Id` preserved, body forwarded as-is); proxied `tools/list` + `tools/call`; GET passthrough; upstream down â†?502; unknown paths 404, `/introspect` not served; non-loopback HTTP introspection URL rejected.
- **E2E (1):** real AS + real bridge + stub upstream: authorize â†?code â†?token â†?anonymous 401 â†?proxied `initialize` + `tools/list` + `ping` â†?refresh â†?new token still proxies â†?revoke â†?old access token 401, old refresh token rejected.

Note: `node --test test/` (directory form) fails with an empty "test failed" harness error in this Node build; run the three files explicitly as above.

## What is still NOT done

1. **Transfer** this directory to `F:\win_MCP\oauth-prod` on the Windows machine (via WinMCP `write_file` / `create_directory`, as was done for `oauth-as`).
2. **Real env files** with secrets: generate a fresh UUID Gemini client ID, a fresh owner PIN, a 32+ char JWT secret, fresh introspection credentials, and put the production WinMCP client key in `BRIDGE_UPSTREAM_CLIENT_KEY`. Two files: `.env.oauth-as-prod`, `.env.oauth-bridge-prod`. Never commit them.
3. **Capture the production Gemini redirect URI:** in the Gemini custom-MCP dialog, enter `https://mcp-oauth.example.com/mcp` first, copy the redirect URI, and set `AS_GEMINI_REDIRECT_URI` to it exactly. (It will differ from the test entry's `...-792ee1df54e8aee691ea9fdb`.)
4. **Tunnel/DNS:** point `mcp-oauth.example.com` at the Windows machine and route per the README table (bridge `3020`, AS `3012`; `/introspect` loopback only). Production `mcp.example.com` and test `mcp-test.example.com` routing untouched.
5. **Start both services** on the machine and run the README acceptance checklist end to end (401, discovery, association, 43 tools, ping, refresh, revoke, production unaffected).
6. **Gemini association** in the user's own Chrome (device browser only â€?never the cloud browser, per the user's rule).
7. **Decide the rollout risk:** `mcp:full` exposes all 43 tools to Gemini, including `execute_command` and `write_file`. There is no per-tool scope in this build. If the user wants a smaller surface later, that is a bridge allowlist change, not an AS change.

## Not verified in the sandbox

- No call was made to the real production WinMCP server (tests use stub upstreams only).
- The real Gemini association flow, the real tunnel/DNS routing, and the real redirect URI are all still to be done on the Windows machine.
- The production WinMCP server's behavior under the new owner-binding code (merged to `main` as `28f4ade`, not yet deployed) is out of scope for this build; the bridge forwards the shared production client key, which authenticates but is not a bound-owner paired key under that code.
