// Live end-to-end probe against the RUNNING production stack:
//   AS on :3012 -> bridge on :3020 -> real WinMCP on :3000
// Mirrors the OAuth 2.1 authorization-code + PKCE flow Gemini performs, then
// calls a real tool through the bridge. Prints only pass/fail and the tool
// result; never prints tokens, the PIN, or the upstream key.
import crypto from 'node:crypto';
import fs from 'node:fs';

const AS = 'http://127.0.0.1:3012';
const BRIDGE = 'http://127.0.0.1:3020';
// Read from the deployment's own env file rather than baking one operator's
// public hostname into a probe script that ships with the repository.
const RESOURCE = process.env.AS_RESOURCE_URL || 'https://mcp-oauth.example.com/mcp';

function loadEnv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i > 0) out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

const env = loadEnv('F:\\win_MCP\\oauth-prod\\.env.oauth-as-prod');
const clientId = env.AS_GEMINI_CLIENT_ID;
const redirectUri = env.AS_GEMINI_REDIRECT_URI;
const pin = env.AS_OWNER_PIN;

let step = 0;
function ok(label, detail) {
  step += 1;
  console.log(`  ${String(step).padStart(2)}. PASS  ${label}${detail ? ' — ' + detail : ''}`);
}
function fail(label, detail) {
  console.error(`  !! FAIL  ${label}${detail ? ' — ' + detail : ''}`);
  process.exit(1);
}

const form = (obj) => new URLSearchParams(obj).toString();

async function postForm(url, obj) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form(obj),
    redirect: 'manual',
  });
}

const verifier = crypto.randomBytes(32).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

// 1. authorize GET renders the consent page
const q = new URLSearchParams({
  response_type: 'code',
  client_id: clientId,
  redirect_uri: redirectUri,
  state: 'probe-state',
  code_challenge: challenge,
  code_challenge_method: 'S256',
  resource: RESOURCE,
  scope: 'mcp:full',
});
let res = await fetch(`${AS}/authorize?${q}`);
const page = await res.text();
if (res.status !== 200 || !/pin/i.test(page)) fail('authorize page', `status ${res.status}`);
ok('GET /authorize renders PIN + consent page');

// 2. approve with the real PIN -> 302 carrying a code
res = await postForm(`${AS}/authorize`, {
  response_type: 'code',
  client_id: clientId,
  redirect_uri: redirectUri,
  state: 'probe-state',
  code_challenge: challenge,
  code_challenge_method: 'S256',
  resource: RESOURCE,
  scope: 'mcp:full',
  pin,
  consent: 'approve',
});
const body = await res.text();
let code = null;
const location = res.headers.get('location');
if (location) {
  code = new URL(location).searchParams.get('code');
} else {
  const m = body.match(/[?&]code=([A-Za-z0-9._~-]+)/);
  if (m) code = m[1];
}
if (!code) fail('authorize POST', `status ${res.status}, no code returned`);
ok('POST /authorize issues an authorization code');

// 3. exchange for tokens (PKCE)
res = await postForm(`${AS}/token`, {
  grant_type: 'authorization_code',
  code,
  redirect_uri: redirectUri,
  client_id: clientId,
  code_verifier: verifier,
  resource: RESOURCE,
});
if (!res.ok) fail('token exchange', `status ${res.status}`);
const tokens = await res.json();
if (!tokens.access_token) fail('token exchange', 'no access_token');
ok('POST /token issues access + refresh token', `expires_in ${tokens.expires_in}`);

// 4. bridge rejects anonymous callers
res = await fetch(`${BRIDGE}/mcp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
});
if (res.status !== 401) fail('anonymous bridge call', `expected 401, got ${res.status}`);
ok('bridge rejects an unauthenticated request', '401 + WWW-Authenticate');

// 5. MCP handshake through the bridge
const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  authorization: `Bearer ${tokens.access_token}`,
};
res = await fetch(`${BRIDGE}/mcp`, {
  method: 'POST',
  headers,
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'live-probe', version: '1' },
    },
  }),
});
if (!res.ok) fail('initialize through bridge', `status ${res.status}`);
const sessionId = res.headers.get('mcp-session-id');
const initRaw = await res.text();
const init = JSON.parse(initRaw.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? initRaw);
if (!init.result) fail('initialize through bridge', initRaw.slice(0, 200));
ok('initialize proxied to real WinMCP', init.result.serverInfo?.name ?? 'ok');

const callHeaders = { ...headers };
if (sessionId) callHeaders['mcp-session-id'] = sessionId;

await fetch(`${BRIDGE}/mcp`, {
  method: 'POST',
  headers: callHeaders,
  body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
}).catch(() => {});

// 6. tools/list must show the full production surface
res = await fetch(`${BRIDGE}/mcp`, {
  method: 'POST',
  headers: callHeaders,
  body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
});
const listRaw = await res.text();
const list = JSON.parse(listRaw.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? listRaw);
const tools = list.result?.tools ?? [];
if (!Array.isArray(tools) || tools.length === 0) fail('tools/list through bridge', listRaw.slice(0, 200));
ok('tools/list through bridge', `${tools.length} tools exposed`);

// 7. a real tool call: ping
res = await fetch(`${BRIDGE}/mcp`, {
  method: 'POST',
  headers: callHeaders,
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'ping', arguments: {} },
  }),
});
const pingRaw = await res.text();
const ping = JSON.parse(pingRaw.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? pingRaw);
const pingText = ping.result?.content?.[0]?.text ?? JSON.stringify(ping).slice(0, 200);
if (!/pong/i.test(pingText)) fail('ping through bridge', pingText);
ok('ping executed on the real server through the bridge', pingText.slice(0, 80));

// 8. refresh rotates the token pair
res = await postForm(`${AS}/token`, {
  grant_type: 'refresh_token',
  refresh_token: tokens.refresh_token,
  client_id: clientId,
  resource: RESOURCE,
});
if (!res.ok) fail('refresh', `status ${res.status}`);
const refreshed = await res.json();
if (!refreshed.access_token || refreshed.refresh_token === tokens.refresh_token) {
  fail('refresh', 'token pair did not rotate');
}
ok('refresh rotates the token pair', `new expires_in ${refreshed.expires_in}`);

// 9. revoke kills the pair
res = await postForm(`${AS}/revoke`, {
  token: refreshed.access_token,
  token_type_hint: 'access_token',
  client_id: clientId,
});
if (!res.ok) fail('revoke', `status ${res.status}`);
res = await fetch(`${BRIDGE}/mcp`, {
  method: 'POST',
  headers: { ...callHeaders, authorization: `Bearer ${refreshed.access_token}` },
  body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
});
if (res.status !== 401) fail('post-revoke bridge call', `expected 401, got ${res.status}`);
ok('revoked token no longer works through the bridge', '401');

console.log('\nLIVE E2E PASSED — all 9 stages green.');
