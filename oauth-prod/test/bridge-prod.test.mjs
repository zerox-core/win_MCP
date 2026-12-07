import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { createServer, loadSettings, SCOPE } from "../bridge-prod.mjs";

const ISSUER = "https://mcp-oauth.example.com";
const RESOURCE = "https://mcp-oauth.example.com/mcp";
const GEMINI_CLIENT_ID = "gemini-prod-test-client";
const SECOND_CLIENT_ID = "gemini-second-client";
const TOKEN_CLIENT_IDS = new Map([
  ["good-token", GEMINI_CLIENT_ID],
  ["good-token-second", SECOND_CLIENT_ID],
  ["unregistered-client-token", "unregistered-gemini-client"],
]);
const SUBJECT = "owner";
const UPSTREAM_KEY = "stub-upstream-client-key";
const LOCAL_SECRET = "stub-local-admin-secret-for-command-approvals";
const workspaceTool = {
  name: "workspace_context",
  inputSchema: {
    type: "object",
    oneOf: [
      {
        type: "object",
        properties: {
          action: { type: "string", const: "bootstrap" },
          workspaceId: { type: "string" },
        },
        required: ["action"],
      },
      {
        type: "object",
        properties: {
          action: { type: "string", const: "clear" },
          contextId: { type: "string", format: "uuid" },
        },
        required: ["action", "contextId"],
      },
    ],
  },
};

let introspectBase;
let upstreamBase;
let bridgeBase;
let bridgeServer;
let introspectServer;
let upstreamServer;

// Mutable stub behavior, switched per test.
let introspectMode = "ok"; // "ok" | "inactive" | "wrong-scope" | "error"
let lastIntrospectAuth = null;
let lastUpstreamRequest = null; // { method, headers, body }

function startStubIntrospection() {
  return new Promise((resolve) => {
    introspectServer = http.createServer(async (req, res) => {
      lastIntrospectAuth = req.headers.authorization ?? null;
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (introspectMode === "error") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "boom" }));
          return;
        }
        const token = new URLSearchParams(body).get("token");
        const clientId = TOKEN_CLIENT_IDS.get(token);
        const now = Math.floor(Date.now() / 1000);
        const claims =
          clientId && introspectMode !== "inactive"
            ? {
                active: true, iss: ISSUER, sub: SUBJECT, client_id: clientId,
                aud: RESOURCE, exp: now + 900, scope: "mcp:full", token_type: "Bearer",
              }
            : token === "wrong-scope-token"
              ? {
                  active: true, iss: ISSUER, sub: SUBJECT, client_id: GEMINI_CLIENT_ID,
                  aud: RESOURCE, exp: now + 900, scope: "mcp:ping", token_type: "Bearer",
                }
              : { active: false };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(claims));
      });
    });
    introspectServer.listen(0, "127.0.0.1", () => {
      introspectBase = `http://127.0.0.1:${introspectServer.address().port}`;
      resolve();
    });
  });
}

function startStubUpstream() {
  return new Promise((resolve) => {
    upstreamServer = http.createServer(async (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        lastUpstreamRequest = {
          method: req.method,
          headers: { ...req.headers },
          body,
        };
        let parsed = null;
        try {
          parsed = JSON.parse(body);
        } catch {
          parsed = null;
        }
        const id = parsed?.id ?? null;
        const method = parsed?.method;
        let result;
        if (method === "initialize") {
          result = {
            protocolVersion: "2024-11-05",
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "win-mcp", version: "1.0.0" },
          };
        } else if (method === "tools/list") {
          result = {
            tools: [
              { name: "ping", description: "pong", inputSchema: { type: "object" } },
              { name: "read_file", description: "read a file", inputSchema: { type: "object" } },
              { name: "execute_command", description: "run a command", inputSchema: { type: "object" } },
              workspaceTool,
            ],
          };
        } else if (method === "tools/call") {
          const { name, requestState, inputResponses } = parsed.params;
          if (name === "approval_test" && !requestState) {
            result = {
              resultType: "input_required",
              requestState: "private-signed-state",
              inputRequests: {
                directory_approval: {
                  method: "elicitation/create",
                  params: {
                    message: "Directory 1: E:\\",
                    requestedSchema: { properties: { decision: { enum: ["allow_once", "deny"] } } },
                  },
                },
              },
            };
          } else {
            const text = name === "approval_test" ? inputResponses?.directory_approval?.content?.decision : `stubbed:${name ?? "?"}`;
            result = { content: [{ type: "text", text }] };
          }
        } else {
          result = { echoed: true };
        }
        const headers = { "Content-Type": "application/json" };
        if (method === "initialize") headers["Mcp-Session-Id"] = "stub-session-123";
        const payload = JSON.stringify({ jsonrpc: "2.0", id, result });
        if (method === "tools/list" && req.headers.accept === "text/event-stream") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          return res.end(`event: message\r\nid: page-1\r\ndata: ${payload}\r\n\r\n`);
        }
        res.writeHead(200, headers);
        res.end(payload);
      });
    });
    upstreamServer.listen(0, "127.0.0.1", () => {
      upstreamBase = `http://127.0.0.1:${upstreamServer.address().port}`;
      resolve();
    });
  });
}

test.before(async () => {
  await startStubIntrospection();
  await startStubUpstream();
  const settings = loadSettings({
    BRIDGE_RESOURCE_URL: RESOURCE,
    BRIDGE_PORT: "0",
    BRIDGE_ISSUER: ISSUER,
    BRIDGE_INTROSPECTION_URL: `${introspectBase}/introspect`,
    BRIDGE_UPSTREAM_URL: `${upstreamBase}/mcp`,
    BRIDGE_UPSTREAM_CLIENT_KEY: UPSTREAM_KEY,
    BRIDGE_INTROSPECTION_CLIENT_ID: "bridge-prod-introspect",
    BRIDGE_INTROSPECTION_CLIENT_SECRET: "bridge-prod-introspect-secret",
    BRIDGE_GEMINI_CLIENT_ID: GEMINI_CLIENT_ID,
    BRIDGE_GEMINI_CLIENT_IDS: SECOND_CLIENT_ID,
    BRIDGE_ALLOWED_SUBJECT: SUBJECT,
  });
  bridgeServer = createServer({ ...settings, localApprovalSecret: () => LOCAL_SECRET });
  await new Promise((resolve) => bridgeServer.listen(0, "127.0.0.1", resolve));
  bridgeBase = `http://127.0.0.1:${bridgeServer.address().port}`;
});

test.after(async () => {
  for (const s of [bridgeServer, introspectServer, upstreamServer]) {
    if (s) await new Promise((resolve) => s.close(resolve));
  }
});

test.beforeEach(() => {
  introspectMode = "ok";
  lastUpstreamRequest = null;
});

async function postMcp(body, token, extraHeaders = {}) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...extraHeaders };
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  return fetch(`${bridgeBase}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function postLocalApproval(body, headers = {}) {
  return fetch(`${bridgeBase}/_winmcp/local-approval`, {
    method: "POST",
    headers: { "x-winmcp-local-admin": LOCAL_SECRET, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("local command executes a signed operation once and its result can be read without executing again", async () => {
  const name = "approval_test";
  const params = { name, arguments: { path: "E:\\", limit: 1 } };
  const call = { jsonrpc: "2.0", method: "tools/call", id: 142, params };
  const initial = await postMcp(call, "good-token");
  const result = (await initial.json()).result;
  assert.equal(result.structuredContent.code, "APPROVAL_REQUIRED");
  assert.doesNotMatch(JSON.stringify(result), /private-signed-state|inputRequests/);
  assert.match(result.content[0].text, /approve\.mjs/);
  assert.equal((await postLocalApproval({ action: "pending" }, { Origin: "https://gemini.google.com" })).status, 404);
  assert.equal((await postLocalApproval({ action: "pending" }, { "x-winmcp-local-admin": "", Authorization: "Bearer good-token" })).status, 401);
  assert.equal((await fetch(`${bridgeBase}/_winmcp/browser-approval`, { method: "POST" })).status, 404);

  const { approvals: [approval] } = await (await postLocalApproval({ action: "pending" })).json();
  assert.deepEqual(approval.choices, ["allow_once", "deny"]);
  assert.equal(approval.tool, name);
  assert.equal(approval.requestState, undefined);
  assert.equal(approval.id, result.structuredContent.approval.id);
  const decision = { action: "decide", id: approval.id };
  assert.equal((await postLocalApproval({ ...decision, decision: "allow_permanent" })).status, 409);
  const forged = await postMcp({ ...call, params: { ...params, requestState: "private-signed-state" } }, "good-token");
  assert.equal((await forged.json()).result.structuredContent.code, "APPROVAL_REQUIRES_LOCAL_COMMAND");
  const execution = await postLocalApproval({ ...decision, decision: "allow_once" });
  assert.equal((await execution.json()).result.content[0].text, "allow_once");
  assert.equal((await postLocalApproval({ ...decision, decision: "allow_once" })).status, 409);
  const executed = lastUpstreamRequest;
  const resumed = await postMcp({ ...call, id: 149, params: { name, arguments: { limit: 1, path: "E:\\" } } }, "good-token");
  assert.equal(lastUpstreamRequest, executed);
  const reply = await resumed.json();
  assert.equal(reply.id, 149);
  assert.equal(reply.result.content[0].text, "allow_once");
  assert.deepEqual((await (await postLocalApproval({ action: "pending" })).json()).approvals, []);
});

test("local rejection keeps the original operation from executing", async () => {
  const call = { jsonrpc: "2.0", method: "tools/call", id: 143, params: { name: "approval_test", arguments: { path: "E:\\other" } } };
  const first = await (await postMcp(call, "good-token")).json();
  const { id } = first.result.structuredContent.approval;
  const beforeDenial = lastUpstreamRequest;
  const denial = await postLocalApproval({ action: "decide", id, decision: "deny" });
  assert.equal((await denial.json()).result.structuredContent.code, "APPROVAL_DENIED");
  assert.equal((await (await postMcp(call, "good-token")).json()).result.structuredContent.code, "APPROVAL_DENIED");
  assert.equal(lastUpstreamRequest, beforeDenial);
});

test("local approval does not run an operation after the originating OAuth token is revoked", async () => {
  const call = { jsonrpc: "2.0", method: "tools/call", id: 144,
    params: { name: "approval_test", arguments: { path: "E:\\revoked" } } };
  const first = await (await postMcp(call, "good-token")).json();
  const { id } = first.result.structuredContent.approval;
  const beforeRetry = lastUpstreamRequest;
  introspectMode = "inactive";
  const response = await postLocalApproval({ action: "decide", id, decision: "allow_once" });
  assert.equal((await response.json()).result.structuredContent.code, "APPROVAL_AUTH_EXPIRED");
  assert.equal(lastUpstreamRequest, beforeRetry);
});

// --- tests -----------------------------------------------------------------

test("discovery metadata points at the production issuer and mcp:full scope", async () => {
  const res = await fetch(`${bridgeBase}/.well-known/oauth-protected-resource`);
  assert.equal(res.status, 200);
  const m = await res.json();
  assert.equal(m.resource, RESOURCE);
  assert.deepEqual(m.authorization_servers, [ISSUER]);
  assert.deepEqual(m.bearer_methods_supported, ["header"]);
  assert.deepEqual(m.scopes_supported, [SCOPE]);
});

test("health reports the production bridge", async () => {
  const res = await fetch(`${bridgeBase}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.service, "winmcp-oauth-bridge-prod");
  assert.equal(body.resource, RESOURCE);
});

test("POST /mcp without a token returns 401 with WWW-Authenticate discovery", async () => {
  const res = await postMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(res.status, 401);
  const www = res.headers.get("www-authenticate") ?? "";
  assert.match(www, /resource_metadata="https:\/\/mcp-oauth\.example\.com\/\.well-known\/oauth-protected-resource"/);
  assert.match(www, /scope="mcp:full"/);
  assert.equal((await res.json()).error, "authorization_required");
  assert.equal(lastUpstreamRequest, null, "unauthorized request must never reach upstream");
});

test("POST /mcp with a malformed token returns 401", async () => {
  const res = await postMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, "not a token!!");
  assert.equal(res.status, 401);
  assert.equal(lastUpstreamRequest, null);
});

test("POST /mcp with an inactive token returns 401", async () => {
  const res = await postMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, "inactive-token");
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, "invalid_token");
  assert.equal(lastUpstreamRequest, null);
});

test("POST /mcp accepts a token for the second registered Gemini client", async () => {
  const res = await postMcp({ jsonrpc: "2.0", method: "ping", id: 1 }, "good-token-second");
  assert.equal(res.status, 200);
});

test("POST /mcp rejects an active token for an unregistered client", async () => {
  const res = await postMcp({ jsonrpc: "2.0", method: "ping", id: 1 }, "unregistered-client-token");
  assert.equal(res.status, 401);
  assert.equal(lastUpstreamRequest, null);
});

test("POST /mcp with a valid token lacking mcp:full returns 403 insufficient_scope", async () => {
  const res = await postMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, "wrong-scope-token");
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, "insufficient_scope");
  assert.match(res.headers.get("www-authenticate") ?? "", /insufficient_scope/);
  assert.equal(lastUpstreamRequest, null);
});

test("POST /mcp when introspection fails returns 503", async () => {
  introspectMode = "error";
  const res = await postMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, "good-token");
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "authorization_unavailable");
  assert.equal(lastUpstreamRequest, null);
});

test("introspection is called with client_secret_basic", async () => {
  await postMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, "good-token");
  assert.ok(lastIntrospectAuth?.startsWith("Basic "));
  const decoded = Buffer.from(lastIntrospectAuth.slice("Basic ".length), "base64").toString("utf8");
  assert.equal(decoded, "bridge-prod-introspect:bridge-prod-introspect-secret");
});

test("proxied initialize: OAuth token stripped, upstream key injected, session id preserved", async () => {
  const res = await postMcp(
    { jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    "good-token",
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("mcp-session-id"), "stub-session-123");
  const body = await res.json();
  assert.equal(body.result.serverInfo.name, "win-mcp");
  assert.ok(lastUpstreamRequest, "request must reach upstream");
  assert.equal(lastUpstreamRequest.headers.authorization, `Bearer ${UPSTREAM_KEY}`);
  // The bridge must not claim to be the WinMCP owner: an owner claim without the
  // bound owner client is dropped upstream, which makes every tool call fail
  // with "Authentication required". Default is a plain authenticated identity.
  assert.equal(
    lastUpstreamRequest.headers["x-aily-user"],
    process.env.BRIDGE_UPSTREAM_USER || "gemini-bridge",
  );
  assert.notEqual(
    lastUpstreamRequest.headers["x-aily-user"],
    "owner",
    "the bridge is not the bound owner client and must not impersonate it",
  );
  assert.ok(!lastUpstreamRequest.body.includes("good-token"), "OAuth token must not leak upstream");
  const forwarded = JSON.parse(lastUpstreamRequest.body);
  assert.equal(forwarded.method, "initialize");
  assert.equal(forwarded.id, 7);
});

test("tools/list exposes a flat workspace schema and tools/call preserves the result", async () => {
  const listRes = await postMcp({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, "good-token");
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.deepEqual(
    list.result.tools.map((t) => t.name),
    ["ping", "read_file", "execute_command", "workspace_context"],
  );
  assert.deepEqual(list.result.tools[0].inputSchema, { type: "object" });
  const input = list.result.tools[3].inputSchema;
  assert.deepEqual(input.properties.action.enum, ["bootstrap", "clear"]);
  assert.deepEqual(input.required, ["action"]);
  assert.equal(input.properties.workspaceId.type, "string");
  assert.equal(input.oneOf, undefined);

  const callRes = await postMcp(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_file", arguments: { path: "x" } } },
    "good-token",
    { "Mcp-Protocol-Version": "2025-06-18", "Mcp-Method": "tools/list", "Mcp-Name": "workspace_context" },
  );
  assert.equal(callRes.status, 200);
  const call = await callRes.json();
  assert.equal(call.result.content[0].text, "stubbed:read_file");
  const forwarded = JSON.parse(lastUpstreamRequest.body);
  assert.equal(forwarded.method, "tools/call");
  // The bridge declares elicitation on a tools/call whose client did not, so the
  // upstream will offer an approval form instead of refusing outright. The
  // client's own params must survive: only the capability envelope is added.
  assert.equal(forwarded.params.name, "read_file");
  assert.deepEqual(forwarded.params.arguments, { path: "x" });
  const meta = forwarded.params._meta;
  assert.equal(meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
  assert.deepEqual(meta["io.modelcontextprotocol/clientCapabilities"].elicitation, { form: {} });
  assert.equal(lastUpstreamRequest.headers["mcp-protocol-version"], "2026-07-28");
  assert.equal(lastUpstreamRequest.headers["mcp-method"], "tools/call");
  assert.equal(lastUpstreamRequest.headers["mcp-name"], "read_file");
});

test("tools/list also flattens SSE responses and preserves their event framing", async () => {
  const response = await postMcp(
    { jsonrpc: "2.0", id: 8, method: "tools/list" },
    "good-token",
    { Accept: "text/event-stream" },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const body = await response.text();
  assert.match(body, /^event: message\r\nid: page-1\r\ndata: /);
  assert.ok(body.endsWith("\r\n\r\n"));
  const list = JSON.parse(body.split("\r\n")[2].slice(6));
  assert.equal(list.id, 8);
  const input = list.result.tools.find((tool) => tool.name === "workspace_context").inputSchema;
  assert.deepEqual(input.properties.action.enum, ["bootstrap", "clear"]);
  assert.equal(input.oneOf, undefined);
});

test("a client that already declares elicitation keeps its own capability object", async () => {
  const res = await postMcp(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "read_file",
        arguments: { path: "y" },
        _meta: {
          "io.modelcontextprotocol/clientCapabilities": { elicitation: { url: {} } },
        },
      },
    },
    "good-token",
  );
  assert.equal(res.status, 200);
  const forwarded = JSON.parse(lastUpstreamRequest.body);
  // A declared capability means the client knows what it can render; the bridge
  // must not overwrite it with a different mode.
  assert.deepEqual(
    forwarded.params._meta["io.modelcontextprotocol/clientCapabilities"].elicitation,
    { url: {} },
  );
});

test("methods other than tools/call are forwarded without an envelope", async () => {
  // Only tools/call carries a per-request `_meta`; adding one to initialize or
  // tools/list makes the server demand an envelope those calls do not have.
  const res = await postMcp({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }, "good-token");
  assert.equal(res.status, 200);
  const forwarded = JSON.parse(lastUpstreamRequest.body);
  assert.deepEqual(forwarded.params, {});
});

test("GET /mcp with a valid token proxies the stream request", async () => {
  const res = await fetch(`${bridgeBase}/mcp`, {
    method: "GET",
    headers: { Authorization: "Bearer good-token", Accept: "text/event-stream" },
  });
  assert.equal(res.status, 200);
  assert.ok(lastUpstreamRequest, "GET must reach upstream");
  assert.equal(lastUpstreamRequest.method, "GET");
  assert.equal(lastUpstreamRequest.headers.authorization, `Bearer ${UPSTREAM_KEY}`);
});

test("upstream down returns 502 and does not leak internals", async () => {
  // A bridge pointed at a dead upstream port.
  const deadPort = await new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  const settings = loadSettings({
    BRIDGE_RESOURCE_URL: RESOURCE,
    BRIDGE_PORT: "0",
    BRIDGE_ISSUER: ISSUER,
    BRIDGE_INTROSPECTION_URL: `${introspectBase}/introspect`,
    BRIDGE_UPSTREAM_URL: `http://127.0.0.1:${deadPort}/mcp`,
    BRIDGE_UPSTREAM_CLIENT_KEY: UPSTREAM_KEY,
    BRIDGE_INTROSPECTION_CLIENT_ID: "bridge-prod-introspect",
    BRIDGE_INTROSPECTION_CLIENT_SECRET: "bridge-prod-introspect-secret",
    BRIDGE_GEMINI_CLIENT_ID: GEMINI_CLIENT_ID,
    BRIDGE_ALLOWED_SUBJECT: SUBJECT,
  });
  const deadBridge = createServer(settings);
  await new Promise((resolve) => deadBridge.listen(0, "127.0.0.1", resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${deadBridge.address().port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer good-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error, "upstream_unavailable");
  } finally {
    await new Promise((resolve) => deadBridge.close(resolve));
  }
});

test("unknown paths return 404 and /introspect is not served", async () => {
  const no = await fetch(`${bridgeBase}/nope`);
  assert.equal(no.status, 404);
  const introspect = await fetch(`${bridgeBase}/introspect`, { method: "POST" });
  assert.equal(introspect.status, 404);
});

test("loadSettings rejects a non-loopback HTTP introspection URL", () => {
  assert.throws(
    () =>
      loadSettings({
        BRIDGE_RESOURCE_URL: RESOURCE,
        BRIDGE_ISSUER: ISSUER,
        BRIDGE_INTROSPECTION_URL: "http://example.com/introspect",
        BRIDGE_UPSTREAM_CLIENT_KEY: UPSTREAM_KEY,
        BRIDGE_INTROSPECTION_CLIENT_ID: "x",
        BRIDGE_INTROSPECTION_CLIENT_SECRET: "y",
        BRIDGE_GEMINI_CLIENT_ID: GEMINI_CLIENT_ID,
        BRIDGE_ALLOWED_SUBJECT: SUBJECT,
      }),
    /BRIDGE_INTROSPECTION_URL/,
  );
});
