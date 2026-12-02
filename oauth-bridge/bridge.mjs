import { createMcpExpressApp } from '@modelcontextprotocol/express';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { z } from 'zod';

const SCOPE = 'mcp:ping';
const META_PATH = '/.well-known/oauth-protected-resource';
const MAX_METADATA_BYTES = 16 * 1024;

function httpsUrl(value, name) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be an absolute HTTPS URL`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTPS URL without credentials, query, or fragment`);
  }
  return url;
}

/**
 * Introspection may target the loopback address over plain HTTP: that traffic
 * never leaves the machine, and the authorized server issues tokens directly to
 * it. Anything non-loopback still has to be HTTPS.
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);

function parseIntrospectionUrl(value, name) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be an absolute URL`); }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must not contain credentials, query, or fragment`);
  }
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return url;
  throw new Error(`${name} must be HTTPS, or HTTP on a loopback host`);
}

export function loadSettings(env) {
  const resource = httpsUrl(env.BRIDGE_RESOURCE_URL, 'BRIDGE_RESOURCE_URL');
  if (resource.pathname !== '/mcp') throw new Error('BRIDGE_RESOURCE_URL must end in /mcp');
  const port = Number(env.BRIDGE_PORT ?? 3010);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid BRIDGE_PORT');
  const required = (name) => {
    const value = env[name];
    if (!value || value.trim() !== value || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`Invalid or missing ${name}`);
    return value;
  };
  const issuer = required('BRIDGE_ISSUER');
  httpsUrl(issuer, 'BRIDGE_ISSUER');
  const introspectionUrl = parseIntrospectionUrl(env.BRIDGE_INTROSPECTION_URL, 'BRIDGE_INTROSPECTION_URL');
  const clientId = required('BRIDGE_INTROSPECTION_CLIENT_ID');
  const clientSecret = required('BRIDGE_INTROSPECTION_CLIENT_SECRET');
  const geminiClientId = required('BRIDGE_GEMINI_CLIENT_ID');
  const subject = required('BRIDGE_ALLOWED_SUBJECT');
  return { resource, port, issuer, introspectionUrl, clientId, clientSecret, geminiClientId, subject };
}

const formEncode = (value) => new URLSearchParams([['', value]]).toString().slice(1);

async function introspect(settings, token, fetchImpl) {
  const credentials = Buffer.from(`${formEncode(settings.clientId)}:${formEncode(settings.clientSecret)}`).toString('base64');
  const response = await fetchImpl(settings.introspectionUrl, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ token, token_type_hint: 'access_token' }),
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok || !response.body || !/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error('Token introspection is unavailable');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_METADATA_BYTES) throw new Error('Token introspection response is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function checkToken(claims, settings, time) {
  const now = Math.floor(time() / 1000);
  if (claims?.active !== true || claims.iss !== settings.issuer || claims.sub !== settings.subject ||
      claims.client_id !== settings.geminiClientId ||
      !(claims.aud === settings.resource.href ||
        (Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === settings.resource.href)) ||
      !Number.isSafeInteger(claims.exp) || claims.exp <= now ||
      (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > now)) ||
      (claims.token_type !== undefined && (typeof claims.token_type !== 'string' || claims.token_type.toLowerCase() !== 'bearer'))) {
    return 401;
  }
  return typeof claims.scope === 'string' && claims.scope.split(/\s+/).includes(SCOPE) ? 200 : 403;
}

function pingServer() {
  const server = new McpServer({ name: 'winmcp-oauth-ping', version: '0.1.0' });
  server.registerTool('ping', {
    description: 'Check that this test MCP server is reachable.',
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return server;
}

export function createBridge(settings, { fetchImpl = globalThis.fetch, time = Date.now } = {}) {
  const app = createMcpExpressApp({
    host: '127.0.0.1',
    allowedHosts: [...new Set(['127.0.0.1', 'localhost', settings.resource.hostname])],
    allowedOrigins: [...new Set(['127.0.0.1', 'localhost', settings.resource.hostname])],
    jsonLimit: '16kb',
  });
  app.disable('x-powered-by');
  app.set('case sensitive routing', true);
  app.set('strict routing', true);
  const handler = createMcpHandler(pingServer);
  const metadataUrl = new URL(META_PATH, settings.resource).href;
  const metadata = {
    resource: settings.resource.href,
    authorization_servers: [settings.issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [SCOPE],
  };
  app.get([META_PATH, `${META_PATH}/mcp`], (_req, res) => res.json(metadata));

  let pendingIntrospections = 0;
  const challenge = (res, status, missing = false) => {
    const error = status === 403 ? 'insufficient_scope' : 'invalid_token';
    const detail = missing ? '' : `, error="${error}"`;
    res.set('WWW-Authenticate', `Bearer resource_metadata="${metadataUrl}", scope="${SCOPE}"${detail}`);
    res.status(status).json({ error: missing ? 'authorization_required' : error });
  };
  app.all('/mcp', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const authorization = req.get('Authorization');
    if (!authorization) return challenge(res, 401, true);
    const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(authorization);
    if (!match || match[1].length > 4096) return challenge(res, 401);

    if (pendingIntrospections >= 8) return res.status(503).json({ error: 'authorization_unavailable' });
    pendingIntrospections++;
    try {
      const status = checkToken(await introspect(settings, match[1], fetchImpl), settings, time);
      if (status !== 200) return challenge(res, status);
    } catch {
      return res.status(503).json({ error: 'authorization_unavailable' });
    } finally {
      pendingIntrospections--;
    }

    try {
      const headers = new Headers();
      for (const name of ['accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id', 'mcp-method', 'mcp-name', 'last-event-id']) {
        const value = req.get(name);
        if (value !== undefined) headers.set(name, value);
      }
      const hasBody = !['GET', 'HEAD', 'DELETE'].includes(req.method);
      const request = new Request(settings.resource, {
        method: req.method, headers,
        body: hasBody && req.body !== undefined ? JSON.stringify(req.body) : undefined,
      });
      const response = await handler.fetch(request, { parsedBody: hasBody ? req.body : undefined });
      res.status(response.status);
      for (const [name, value] of response.headers) {
        if (name !== 'transfer-encoding' && name !== 'cache-control') res.setHeader(name, value);
      }
      if (!response.body) return res.end();
      await pipeline(Readable.fromWeb(response.body), res);
    } catch {
      if (res.headersSent || res.destroyed) res.destroy();
      else res.status(500).json({ error: 'mcp_request_failed' });
    }
  });
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const status = [400, 413, 415].includes(error.status) ? error.status : 500;
    res.status(status).json({ error: status === 500 ? 'mcp_request_failed' : 'invalid_request' });
  });
  return app;
}
