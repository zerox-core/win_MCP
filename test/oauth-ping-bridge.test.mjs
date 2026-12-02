import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createBridge, loadSettings } from '../oauth-bridge/bridge.mjs';

const env = {
  BRIDGE_RESOURCE_URL: 'https://mcp-test.example.com/mcp',
  BRIDGE_ISSUER: 'https://auth.example.com',
  BRIDGE_INTROSPECTION_URL: 'https://auth.example.com/introspect',
  BRIDGE_INTROSPECTION_CLIENT_ID: 'resource-client',
  BRIDGE_INTROSPECTION_CLIENT_SECRET: 'fixture:secret',
  BRIDGE_GEMINI_CLIENT_ID: 'gemini-web',
  BRIDGE_ALLOWED_SUBJECT: 'test-owner',
};
const now = 1_800_000_000;
const claims = {
  active: true, iss: env.BRIDGE_ISSUER, sub: env.BRIDGE_ALLOWED_SUBJECT,
  aud: env.BRIDGE_RESOURCE_URL, client_id: env.BRIDGE_GEMINI_CLIENT_ID,
  exp: now + 60, scope: 'mcp:ping', token_type: 'Bearer',
};

async function fixture(t, resolveToken = () => Response.json(claims)) {
  const sent = [];
  const app = createBridge(loadSettings(env), {
    time: () => now * 1000,
    fetchImpl: async (url, options) => {
      sent.push({ url: url.href, options });
      return resolveToken(options.body.get('token'));
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  let id = 0;
  const rpc = (method, params, token = 'test-token', extraHeaders = {}) => fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
  return { base, rpc, sent };
}

async function payload(response) {
  const text = await response.text();
  return JSON.parse(text.match(/^data:\s*(.+)$/m)?.[1] ?? text);
}

test('requires explicit isolated HTTPS resource and identity configuration', () => {
  assert.throws(() => loadSettings({}), /BRIDGE_RESOURCE_URL/);
  assert.throws(() => loadSettings({ ...env, BRIDGE_RESOURCE_URL: 'http://localhost/mcp' }), /HTTPS/);
  assert.throws(() => loadSettings({ ...env, BRIDGE_RESOURCE_URL: 'https://mcp-test.example.com/' }), /\/mcp/);
  assert.throws(() => loadSettings({ ...env, BRIDGE_GEMINI_CLIENT_ID: '' }), /BRIDGE_GEMINI_CLIENT_ID/);
  const local = 'http://127.0.0.1:3011/introspect';
  assert.equal(loadSettings({ ...env, BRIDGE_INTROSPECTION_URL: local }).introspectionUrl.href, local);
  assert.throws(() => loadSettings({ ...env, BRIDGE_INTROSPECTION_URL: 'http://auth.example.com/introspect' }), /loopback/);
});

test('publishes discovery and challenges unauthenticated MCP without querying the issuer', async (t) => {
  const { base, rpc, sent } = await fixture(t);
  const response = await rpc('tools/list', {}, null);
  assert.equal(response.status, 401);
  assert.match(response.headers.get('www-authenticate'), /resource_metadata="https:\/\/mcp-test\.example\.com\/\.well-known\/oauth-protected-resource"/);
  assert.match(response.headers.get('www-authenticate'), /scope="mcp:ping"/);
  await response.json();
  for (const suffix of ['', '/mcp']) {
    const metadata = await fetch(`${base}/.well-known/oauth-protected-resource${suffix}`);
    assert.deepEqual(await metadata.json(), {
      resource: env.BRIDGE_RESOURCE_URL, authorization_servers: [env.BRIDGE_ISSUER],
      bearer_methods_supported: ['header'], scopes_supported: ['mcp:ping'],
    });
  }
  for (const path of ['/', '/pair', '/token', '/authorize']) {
    const other = await fetch(base + path);
    assert.equal(other.status, 404);
    await other.text();
  }
  assert.equal(sent.length, 0);
});

test('an authorized client sees only ping and cannot invoke filesystem or command tools', async (t) => {
  const { rpc, sent } = await fixture(t);
  const initialized = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(initialized.status, 200);
  assert.equal((await payload(initialized)).result.serverInfo.name, 'winmcp-oauth-ping');
  const listed = await rpc('tools/list', {});
  assert.equal(listed.status, 200);
  assert.deepEqual((await payload(listed)).result.tools.map(({ name }) => name), ['ping']);
  const ping = await rpc('tools/call', { name: 'ping', arguments: {} });
  assert.equal(ping.status, 200);
  assert.equal((await payload(ping)).result.content[0].text, 'pong');
  for (const name of ['read_file', 'list_directory', 'execute_command', 'manage_clients']) {
    const response = await payload(await rpc('tools/call', { name, arguments: {} }, 'test-token', { 'x-aily-user': 'owner' }));
    assert.ok(response.error || response.result?.isError, `${name} must be rejected`);
  }
  assert.equal(sent[0].url, env.BRIDGE_INTROSPECTION_URL);
  assert.equal(sent[0].options.redirect, 'error');
  assert.equal(sent[0].options.body.get('token_type_hint'), 'access_token');
  assert.equal(Buffer.from(sent[0].options.headers.Authorization.slice(6), 'base64').toString(), 'resource-client:fixture%3Asecret');
});

test('rejects revoked, expired, not yet valid, and wrongly bound tokens; scope failures are 403', async (t) => {
  const variants = {
    expired: { exp: now }, future: { nbf: now + 1 }, issuer: { iss: 'https://other.example.com' },
    audience: { aud: 'https://other.example.com/mcp' }, subject: { sub: 'other-user' },
    client: { client_id: 'other-client' }, revoked: { active: false },
    mixed: { aud: [env.BRIDGE_RESOURCE_URL, 'https://other.example.com/mcp'] },
    scope: { scope: 'mcp:other' }, wrongtype: { token_type: 'refresh_token' },
  };
  const { rpc } = await fixture(t, (token) => Response.json({ ...claims, ...variants[token] }));
  for (const token of Object.keys(variants)) {
    const response = await rpc('tools/list', {}, token, { 'x-aily-user': 'owner' });
    assert.equal(response.status, token === 'scope' ? 403 : 401, token);
    await response.json();
  }
});

test('rechecks token activity and fails closed when introspection becomes unavailable', async (t) => {
  let mode = 'active';
  const { rpc, sent } = await fixture(t, () => {
    if (mode === 'down') throw new Error('private provider failure');
    return Response.json({ ...claims, active: mode === 'active' });
  });
  const ok = await rpc('tools/list', {});
  assert.equal(ok.status, 200);
  await ok.text();
  mode = 'revoked';
  const unauthorized = await rpc('tools/list', {});
  assert.equal(unauthorized.status, 401);
  await unauthorized.json();
  mode = 'down';
  const unavailable = await rpc('tools/list', {});
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: 'authorization_unavailable' });
  assert.equal(sent.length, 3);
});
