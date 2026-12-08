import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

import { createServer as createAs, loadSettings as loadAsSettings } from "../auth-server-prod.mjs";
import { createServer as createBridge, loadSettings as loadBridgeSettings } from "../bridge-prod.mjs";

const REDIRECT_URI = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-prod-e2e-only";
const ISSUER = "https://mcp-oauth.example.com";
const RESOURCE = "https://mcp-oauth.example.com/mcp";
const GEMINI_CLIENT_ID = "gemini-prod-e2e-client";
const UPSTREAM_KEY = "stub-upstream-key-e2e";

let asBase;
let bridgeBase;
let asServer;
let bridgeServer;
let upstreamServer;
let lastUpstreamAuth = null;

const AS_ENV = {
  AS_PORT: "0",
  AS_ISSUER: ISSUER,
  AS_RESOURCE_URL: RESOURCE,
  AS_OWNER_PIN: "e2e-pin-1234",
  AS_JWT_SECRET: "e2e-jwt-secret-that-is-long-enough-0123456789",
  AS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "winmcp-prod-e2e-")),
  AS_GEMINI_CLIENT_ID: GEMINI_CLIENT_ID,
  AS_GEMINI_REDIRECT_URI: REDIRECT_URI,
  AS_ALLOWED_SUBJECT: "owner",
  AS_INTROSPECTION_CLIENT_ID: "bridge-prod-e2e-introspect",
  AS_INTROSPECTION_CLIENT_SECRET: "bridge-prod-e2e-introspect-secret",
};

test.before(async () => {
  // Stub production upstream: a minimal MCP server that records auth headers.
  upstreamServer = http.createServer(async (req, res) => {
    lastUpstreamAuth = {
      authorization: req.headers.authorization ?? null,
      xAilyUser: req.headers["x-aily-user"] ?? null,
    };
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      let result;
      if (parsed.method === "initialize") {
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "win-mcp", version: "1.0.0" },
        };
      } else if (parsed.method === "tools/list") {
        result = { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
      } else {
        result = { content: [{ type: "text", text: "pong" }] };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }));
    });
  });
  await new Promise((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  const upstreamBase = `http://127.0.0.1:${upstreamServer.address().port}`;

  asServer = createAs(loadAsSettings(AS_ENV));
  await new Promise((resolve) => asServer.listen(0, "127.0.0.1", resolve));
  asBase = `http://127.0.0.1:${asServer.address().port}`;

  bridgeServer = createBridge(
    loadBridgeSettings({
      BRIDGE_RESOURCE_URL: RESOURCE,
      BRIDGE_PORT: "0",
      BRIDGE_ISSUER: ISSUER,
      BRIDGE_INTROSPECTION_URL: `${asBase}/introspect`,
      BRIDGE_UPSTREAM_URL: `${upstreamBase}/mcp`,
      BRIDGE_UPSTREAM_CLIENT_KEY: UPSTREAM_KEY,
      BRIDGE_INTROSPECTION_CLIENT_ID: AS_ENV.AS_INTROSPECTION_CLIENT_ID,
      BRIDGE_INTROSPECTION_CLIENT_SECRET: AS_ENV.AS_INTROSPECTION_CLIENT_SECRET,
      BRIDGE_GEMINI_CLIENT_ID: GEMINI_CLIENT_ID,
      BRIDGE_ALLOWED_SUBJECT: "owner",
    }),
  );
  await new Promise((resolve) => bridgeServer.listen(0, "127.0.0.1", resolve));
  bridgeBase = `http://127.0.0.1:${bridgeServer.address().port}`;
});

test.after(async () => {
  for (const s of [bridgeServer, asServer, upstreamServer]) {
    if (s) await new Promise((resolve) => s.close(resolve));
  }
  fs.rmSync(AS_ENV.AS_DATA_DIR, { recursive: true, force: true });
});

async function postForm(url, params, headers = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(params),
    redirect: "manual",
  });
}

test("full flow: authorize -> code -> token -> proxied initialize + tools/list + ping", async () => {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({
    response_type: "code",
    client_id: GEMINI_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: "mcp:full",
    state: "e2e1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const page = await fetch(`${asBase}/authorize?${q}`);
  assert.equal(page.status, 200);

  const authRes = await postForm(`${asBase}/authorize`, {
    response_type: "code",
    client_id: GEMINI_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: "mcp:full",
    state: "e2e1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    pin: AS_ENV.AS_OWNER_PIN,
    consent: "approve",
  });
  assert.equal(authRes.status, 302);
  const code = new URL(authRes.headers.get("location")).searchParams.get("code");
  assert.ok(code);

  const tokRes = await postForm(`${asBase}/token`, {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: GEMINI_CLIENT_ID,
    code_verifier: verifier,
  });
  assert.equal(tokRes.status, 200);
  const tokens = await tokRes.json();
  assert.equal(tokens.scope, "mcp:full");

  // No token -> 401 with discovery.
  const anon = await fetch(`${bridgeBase}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  assert.equal(anon.status, 401);

  const authHeaders = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${tokens.access_token}`,
    "Mcp-Protocol-Version": "2024-11-05",
  };
  const init = await fetch(`${bridgeBase}/mcp`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "e2e", version: "0" } },
    }),
  });
  assert.equal(init.status, 200);
  const initBody = await init.json();
  assert.equal(initBody.result.serverInfo.name, "win-mcp");
  assert.equal(lastUpstreamAuth.authorization, `Bearer ${UPSTREAM_KEY}`);
  // See bridge-prod.test.mjs: claiming "owner" without the bound owner client is
  // dropped upstream and breaks every tool call, so the default is a plain identity.
  assert.equal(
    lastUpstreamAuth.xAilyUser,
    process.env.BRIDGE_UPSTREAM_USER || "gemini-bridge",
  );

  const list = await fetch(`${bridgeBase}/mcp`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).result.tools.map((t) => t.name), ["ping"]);

  const call = await fetch(`${bridgeBase}/mcp`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ping", arguments: {} } }),
  });
  assert.equal(call.status, 200);
  assert.equal((await call.json()).result.content[0].text, "pong");

  // Refresh the token, then the new access token still proxies.
  const refreshRes = await postForm(`${asBase}/token`, {
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
    client_id: GEMINI_CLIENT_ID,
  });
  assert.equal(refreshRes.status, 200);
  const rotated = await refreshRes.json();
  const afterRefresh = await fetch(`${bridgeBase}/mcp`, {
    method: "POST",
    headers: { ...authHeaders, Authorization: `Bearer ${rotated.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
  });
  assert.equal(afterRefresh.status, 200);

  // Revoke via the public client: both tokens die, bridge rejects them.
  const revokeRes = await postForm(`${asBase}/revoke`, {
    token: tokens.access_token,
    client_id: GEMINI_CLIENT_ID,
  });
  assert.equal(revokeRes.status, 200);
  const afterRevoke = await fetch(`${bridgeBase}/mcp`, {
    method: "POST",
    headers: { ...authHeaders, Authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }),
  });
  assert.equal(afterRevoke.status, 401);
  const refreshAfterRevoke = await postForm(`${asBase}/token`, {
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
    client_id: GEMINI_CLIENT_ID,
  });
  assert.equal(refreshAfterRevoke.status, 400);
});
