#!/usr/bin/env node
/**
 * Production WinMCP OAuth resource server (bridge) for Gemini web.
 *
 * ZERO dependencies: only node:http, node:crypto.
 *
 * Role: MCP resource server ONLY. It does not implement any tool itself.
 * Every request to POST /mcp must carry a valid OAuth Bearer token issued
 * by the production authorization server (auth-server-prod.mjs, scope
 * mcp:full). The bridge validates the token via RFC 7662 introspection
 * against that AS over loopback, then proxies the JSON-RPC request body
 * as-is to the production WinMCP server (http://127.0.0.1:3000/mcp),
 * stripping the OAuth token and injecting the production client key plus
 * `x-aily-user: owner`, and returns the upstream response as-is —
 * including elicitation `inputRequired` payloads (directory approval etc.)
 * and Mcp-Session-Id headers.
 *
 * Adapted from the ping-only test bridge (oauth-bridge/bridge.mjs), whose
 * introspection-validation and discovery patterns are copied here. The test
 * bridge used the MCP SDK to serve a local `ping` tool; this production
 * bridge deliberately uses no SDK and no dependencies — it is a transparent
 * proxy, so the full production tool list (43 tools) is exposed unchanged.
 *
 * Secrets come from the environment only. Never log Authorization headers,
 * tokens, or the upstream client key. /introspect is NOT served by this
 * process at all: introspection is an AS endpoint, reached by this bridge
 * over loopback only (see README.md).
 */

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const SCOPE = "mcp:full";
export const META_PATH = "/.well-known/oauth-protected-resource";
export const MAX_INTROSPECTION_BYTES = 16 * 1024;
export const MAX_BODY_BYTES = 16 * 1024 * 1024; // 16 MB (file contents travel through here)
export const INTROSPECTION_TIMEOUT_MS = 3000;
export const UPSTREAM_TIMEOUT_MS = 120_000; // 2 min (long tool calls)
export const MAX_PENDING_INTROSPECTIONS = 8;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

// Headers forwarded from the Gemini request to the upstream (allowlist).
const FORWARD_REQUEST_HEADERS = new Set([
  "accept",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
  "mcp-method",
  "mcp-name",
  "last-event-id",
  "cache-control",
]);

// Headers copied from the upstream response back to Gemini (allowlist).
const FORWARD_RESPONSE_HEADERS = new Set([
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "cache-control",
]);

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function httpsUrl(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute HTTPS URL`);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTPS URL without credentials, query, or fragment`);
  }
  return url;
}

function parseIntrospectionUrl(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must not contain credentials, query, or fragment`);
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return url;
  throw new Error(`${name} must be HTTPS, or HTTP on a loopback host`);
}

function parseUpstreamUrl(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must not contain credentials, query, or fragment`);
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return url;
  throw new Error(`${name} must be HTTPS, or HTTP on a loopback host`);
}

export function loadSettings(env = process.env) {
  const get = (name, def) => {
    const v = env[name];
    return v === undefined || v === "" ? def : v;
  };
  const required = (name) => {
    const v = get(name, undefined);
    if (v === undefined || v.trim() !== v || /[\x00-\x1f\x7f]/.test(v)) {
      throw new Error(`${name} is required`);
    }
    return v;
  };

  const resource = httpsUrl(get("BRIDGE_RESOURCE_URL", "https://mcp-oauth.example.com/mcp"), "BRIDGE_RESOURCE_URL");
  if (resource.pathname !== "/mcp") throw new Error("BRIDGE_RESOURCE_URL must end in /mcp");
  const port = Number(get("BRIDGE_PORT", "3020"));
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("BRIDGE_PORT must be a valid port number (0 = ephemeral)");
  }
  const issuer = required("BRIDGE_ISSUER");
  httpsUrl(issuer, "BRIDGE_ISSUER");
  const introspectionUrl = parseIntrospectionUrl(
    get("BRIDGE_INTROSPECTION_URL", "http://127.0.0.1:3012/introspect"),
    "BRIDGE_INTROSPECTION_URL",
  );
  const upstreamUrl = parseUpstreamUrl(
    get("BRIDGE_UPSTREAM_URL", "http://127.0.0.1:3000/mcp"),
    "BRIDGE_UPSTREAM_URL",
  );
  const upstreamClientKey = required("BRIDGE_UPSTREAM_CLIENT_KEY");
  const introspectionClientId = required("BRIDGE_INTROSPECTION_CLIENT_ID");
  const introspectionClientSecret = required("BRIDGE_INTROSPECTION_CLIENT_SECRET");
  const geminiClientId = required("BRIDGE_GEMINI_CLIENT_ID");
  const allowedSubject = required("BRIDGE_ALLOWED_SUBJECT");
  // Identity asserted to the upstream server. It must NOT equal the server's
  // OWNER_USER_ID: WinMCP drops an owner claim that does not come from the
  // bound owner client, which silently turned every tool call into
  // "Authentication required". A non-owner identity authenticates normally
  // under AUTH_MODE=header and still cannot reach owner-only tools.
  const upstreamUser = get("BRIDGE_UPSTREAM_USER", "gemini-bridge");
  if (!/^[A-Za-z0-9._@-]{1,64}$/.test(upstreamUser)) {
    throw new Error("BRIDGE_UPSTREAM_USER must be a simple identity token");
  }

  return {
    resource,
    port,
    issuer,
    introspectionUrl,
    upstreamUrl,
    upstreamClientKey,
    introspectionClientId,
    introspectionClientSecret,
    geminiClientId,
    allowedSubject,
    upstreamUser,
  };
}

// ---------------------------------------------------------------------------
// Introspection
// ---------------------------------------------------------------------------

function formEncode(value) {
  return new URLSearchParams([["", value]]).toString().slice(1);
}

async function introspect(settings, token) {
  const credentials = Buffer.from(
    `${formEncode(settings.introspectionClientId)}:${formEncode(settings.introspectionClientSecret)}`,
  ).toString("base64");
  const response = await fetch(settings.introspectionUrl, {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ token, token_type_hint: "access_token" }),
    redirect: "error",
    signal: AbortSignal.timeout(INTROSPECTION_TIMEOUT_MS),
  });
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok || !/^application\/json\b/i.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Token introspection is unavailable");
  }
  const text = await response.text();
  if (text.length > MAX_INTROSPECTION_BYTES) {
    throw new Error("Token introspection response is too large");
  }
  return JSON.parse(text);
}

/**
 * Mirrors the test bridge's checks. Returns 200 (ok), 401 (bad token) or
 * 403 (valid token, missing scope).
 */
function checkToken(claims, settings, nowSeconds) {
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  const audOk =
    claims?.aud === settings.resource.href ||
    (Array.isArray(claims?.aud) && claims.aud.length === 1 && claims.aud[0] === settings.resource.href);
  if (
    claims?.active !== true ||
    claims.iss !== settings.issuer ||
    claims.sub !== settings.allowedSubject ||
    claims.client_id !== settings.geminiClientId ||
    !audOk ||
    !Number.isSafeInteger(claims.exp) ||
    claims.exp <= now ||
    (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > now)) ||
    (claims.token_type !== undefined &&
      (typeof claims.token_type !== "string" || claims.token_type.toLowerCase() !== "bearer"))
  ) {
    return 401;
  }
  return typeof claims.scope === "string" && claims.scope.split(/\s+/).includes(SCOPE) ? 200 : 403;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export function createServer(settings) {
  const metadataUrl = new URL(META_PATH, settings.resource).href;
  const metadata = {
    resource: settings.resource.href,
    authorization_servers: [settings.issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: [SCOPE],
  };

  let pendingIntrospections = 0;

  function sendJson(res, status, obj, extraHeaders = {}) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
    res.end(body);
  }

  function challenge(res, status, missing = false) {
    const error = status === 403 ? "insufficient_scope" : "invalid_token";
    const detail = missing ? "" : `, error="${error}"`;
    res.setHeader(
      "WWW-Authenticate",
      `Bearer resource_metadata="${metadataUrl}", scope="${SCOPE}"${detail}`,
    );
    sendJson(res, status, { error: missing ? "authorization_required" : error });
  }

  function readBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(new Error("body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  async function handleMcp(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const authorization = req.headers.authorization;
    if (!authorization) return challenge(res, 401, true);
    const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(authorization);
    if (!match || match[1].length > 4096) return challenge(res, 401);
    const token = match[1];

    if (pendingIntrospections >= MAX_PENDING_INTROSPECTIONS) {
      return sendJson(res, 503, { error: "authorization_unavailable" });
    }
    pendingIntrospections++;
    let tokenStatus;
    try {
      tokenStatus = checkToken(await introspect(settings, token), settings);
    } catch {
      return sendJson(res, 503, { error: "authorization_unavailable" });
    } finally {
      pendingIntrospections--;
    }
    if (tokenStatus !== 200) return challenge(res, tokenStatus);

    // Token is valid: proxy to the production WinMCP server.
    let body = null;
    const hasBody = !["GET", "HEAD", "DELETE"].includes(req.method);
    try {
      body = hasBody ? await readBody(req, MAX_BODY_BYTES) : null;
    } catch {
      return sendJson(res, 413, { error: "invalid_request" });
    }

    const headers = { "Content-Type": "application/json" };
    for (const [name, value] of Object.entries(req.headers)) {
      if (FORWARD_REQUEST_HEADERS.has(name.toLowerCase()) && name.toLowerCase() !== "content-type") {
        headers[name] = value;
      }
    }
    if (body && body.length > 0) {
      headers["Content-Type"] = req.headers["content-type"] ?? "application/json";
    }
    // Strip the OAuth token; inject the production client credential.
    headers.Authorization = `Bearer ${settings.upstreamClientKey}`;
    headers["x-aily-user"] = settings.upstreamUser;

    let upstream;
    try {
      upstream = await fetch(settings.upstreamUrl, {
        method: req.method,
        headers,
        body: body && body.length > 0 ? body : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch {
      return sendJson(res, 502, { error: "upstream_unavailable" });
    }

    const outHeaders = {};
    for (const [name, value] of upstream.headers) {
      if (FORWARD_RESPONSE_HEADERS.has(name.toLowerCase())) outHeaders[name] = value;
    }
    // Upstream JSON-RPC responses carry the session id; pass it through.
    const upstreamBody = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, outHeaders);
    res.end(upstreamBody);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const p = url.pathname;
      if (req.method === "GET" && (p === META_PATH || p === `${META_PATH}/mcp`)) {
        return sendJson(res, 200, metadata);
      }
      if (req.method === "GET" && p === "/health") {
        return sendJson(res, 200, {
          status: "ok",
          service: "winmcp-oauth-bridge-prod",
          resource: settings.resource.href,
        });
      }
      if (p === "/mcp") {
        return handleMcp(req, res);
      }
      return sendJson(res, 404, { error: "not_found" });
    } catch {
      if (!res.headersSent) return sendJson(res, 500, { error: "mcp_request_failed" });
      res.destroy();
    }
  });

  return server;
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

// See auth-server-prod.mjs: the URL-pathname form of this guard is always false
// on Windows, which made the bridge exit 0 without ever listening on :3020.
const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  let settings;
  try {
    settings = loadSettings(process.env);
  } catch (err) {
    console.error(`config error: ${err.message}`);
    process.exit(1);
  }
  const server = createServer(settings);
  server.listen(settings.port, "127.0.0.1", () => {
    console.log(`winmcp-oauth-bridge-prod listening on 127.0.0.1:${settings.port}`);
    console.log(`resource: ${settings.resource.href}`);
    console.log(`upstream: ${settings.upstreamUrl.href}`);
  });
}
