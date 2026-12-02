// Operator-run check: load the private AS environment and never print credentials,
// response bodies, redirect locations, or errors that could contain them.
import { createHash, randomBytes } from 'node:crypto';
import { loadSettings } from '../oauth-as/auth-server.mjs';

let step = 'load private test settings';
function requireCheck(ok) {
  if (!ok) throw new Error('unexpected result');
}
function pass(label) {
  console.log(`PASS ${label}`);
}

try {
  const s = loadSettings(process.env);
  const as = new URL(s.issuer);
  const resource = new URL(s.resourceUrl);
  requireCheck(as.origin === resource.origin && resource.pathname === '/mcp');
  const local = `http://127.0.0.1:${s.port}`;
  const request = (url, options = {}) => fetch(url, {
    ...options, redirect: 'manual', signal: AbortSignal.timeout(10_000),
  });
  const post = (url, params, headers = {}) => request(url, {
    method: 'POST', headers, body: new URLSearchParams(params),
  });
  const basicValue = (value) => new URLSearchParams([['', value]]).toString().slice(1);
  const basic = 'Basic ' + Buffer.from(`${basicValue(s.introspectionClientId)}:${basicValue(s.introspectionClientSecret)}`).toString('base64');
  const inspect = async (token) => {
    const res = await post(`${local}/introspect`, { token }, { Authorization: basic });
    requireCheck(res.status === 200);
    return res.json();
  };
  let id = 0;
  const rpc = async (method, params, token, session) => {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (session) headers['Mcp-Session-Id'] = session;
    if (method !== 'initialize') headers['MCP-Protocol-Version'] = '2025-06-18';
    const res = await request(resource, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const text = await res.text();
    const data = text.match(/^data:\s*(.+)$/m)?.[1] ?? text;
    return { res, data: JSON.parse(data) };
  };

  step = 'public authorization challenge';
  const unauth = await rpc('tools/list', {});
  requireCheck(unauth.res.status === 401);
  const metaValue = unauth.res.headers.get('WWW-Authenticate')?.match(/resource_metadata="([^"]+)"/)?.[1];
  const metaUrl = new URL(metaValue);
  requireCheck(metaUrl.origin === resource.origin && metaUrl.pathname === '/.well-known/oauth-protected-resource');
  pass('public /mcp -> 401 with reachable OAuth discovery location');

  step = 'public discovery';
  const metaResponse = await request(metaUrl);
  const meta = await metaResponse.json();
  requireCheck(metaResponse.status === 200 && meta.resource === s.resourceUrl && meta.authorization_servers?.includes(s.issuer));
  for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
    const response = await request(new URL(path, as));
    const metadata = await response.json();
    requireCheck(response.status === 200 && metadata.issuer === s.issuer && metadata.code_challenge_methods_supported?.includes('S256') &&
      metadata.authorization_endpoint === `${s.issuer}/authorize` && metadata.token_endpoint === `${s.issuer}/token` &&
      metadata.revocation_endpoint === `${s.issuer}/revoke` && !('introspection_endpoint' in metadata));
  }
  const internal = await post(new URL('/introspect', as), {});
  requireCheck(internal.status === 404);
  pass('public discovery -> 200; public /introspect -> 404');

  step = 'authorization via PKCE';
  const verifier = randomBytes(32).toString('base64url');
  const authorizeParams = {
    client_id: s.geminiClientId, redirect_uri: s.geminiRedirectUri, response_type: 'code',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256', resource: s.resourceUrl, scope: 'mcp:ping',
    state: randomBytes(18).toString('base64url'),
  };
  const authorizeUrl = new URL('/authorize', as);
  const page = await request(`${authorizeUrl}?${new URLSearchParams(authorizeParams)}`);
  requireCheck(page.status === 200 && page.headers.get('Cache-Control')?.includes('no-store'));
  await page.body?.cancel();
  const consent = await post(authorizeUrl, { ...authorizeParams, consent: 'approve', pin: s.ownerPin }, { Origin: as.origin });
  requireCheck(consent.status === 302);
  const redirect = new URL(consent.headers.get('Location'));
  requireCheck(redirect.origin + redirect.pathname === s.geminiRedirectUri && redirect.searchParams.get('state') === authorizeParams.state);
  const code = redirect.searchParams.get('code');
  requireCheck(typeof code === 'string' && code.length > 0);
  const credentials = { client_id: s.geminiClientId, resource: s.resourceUrl };
  const exchange = await post(new URL('/token', as), {
    ...credentials, grant_type: 'authorization_code', code, redirect_uri: s.geminiRedirectUri, code_verifier: verifier,
  });
  requireCheck(exchange.status === 200);
  const first = await exchange.json();
  requireCheck(first.access_token && first.refresh_token);
  const claims = await inspect(first.access_token);
  requireCheck(claims.active && claims.aud === s.resourceUrl && claims.sub === s.allowedSubject);
  pass('owner consent -> PKCE exchange 200 -> local introspection active');

  step = 'authorized MCP and tool isolation';
  const initialize = await rpc('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'oauth-deployment-check', version: '1' },
  }, first.access_token);
  requireCheck(initialize.res.status === 200 && initialize.data.result?.serverInfo?.name === 'winmcp-oauth-ping');
  const session = initialize.res.headers.get('Mcp-Session-Id');
  const list = await rpc('tools/list', {}, first.access_token, session);
  requireCheck(list.res.status === 200 && list.data.result?.tools?.length === 1 && list.data.result.tools[0].name === 'ping');
  const ping = await rpc('tools/call', { name: 'ping', arguments: {} }, first.access_token, session);
  requireCheck(ping.res.status === 200 && ping.data.result?.content?.[0]?.text === 'pong');
  requireCheck((await rpc('tools/list', {}, first.refresh_token, session)).res.status === 401);
  pass('public tools/list -> ping only; ping -> pong; refresh token as bearer -> 401');

  step = 'refresh and revocation';
  const refresh = (token) => post(new URL('/token', as), { ...credentials, grant_type: 'refresh_token', refresh_token: token });
  const renew = await refresh(first.refresh_token);
  requireCheck(renew.status === 200);
  const fresh = await renew.json();
  requireCheck(fresh.access_token && fresh.refresh_token && fresh.refresh_token !== first.refresh_token);
  requireCheck((await inspect(fresh.access_token)).active === true);
  requireCheck((await refresh(first.refresh_token)).status === 400);
  const revoke = await post(new URL('/revoke', as), { client_id: s.geminiClientId, token: fresh.refresh_token, token_type_hint: 'refresh_token' });
  requireCheck(revoke.status === 200 && (await inspect(fresh.access_token)).active === false && (await inspect(fresh.refresh_token)).active === false);
  requireCheck((await rpc('tools/list', {}, fresh.access_token, session)).res.status === 401);
  const reused = await refresh(fresh.refresh_token);
  requireCheck(reused.status === 400 && (await reused.json()).error === 'invalid_grant');
  pass('refresh -> 200; revoke -> 200; both tokens inactive; MCP -> 401; refresh -> invalid_grant');
} catch {
  console.error(`FAIL ${step}`);
  process.exitCode = 1;
}
