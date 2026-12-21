#!/usr/bin/env node
/**
 * Production WinMCP OAuth resource server (bridge) for Gemini web.
 *
 * Uses Node built-ins and WinMCP's tool schema converter.
 *
 * Role: MCP resource server ONLY. It does not implement any tool itself.
 * Every request to POST /mcp must carry a valid OAuth Bearer token issued
 * by the production authorization server (auth-server-prod.mjs, scope
 * mcp:full). The bridge validates the token via RFC 7662 introspection
 * against that AS over loopback, then proxies the JSON-RPC request body
 * as-is to the production WinMCP server (http://127.0.0.1:3000/mcp),
 * stripping the OAuth token and injecting the production client key plus
 * `x-aily-user: owner`. The bridge keeps signed approval state on the host
 * so the local approval command can resume requests from Gemini.
 *
 * Adapted from the ping-only test bridge (oauth-bridge/bridge.mjs), whose
 * introspection-validation and discovery patterns are copied here. The test
 * bridge used the MCP SDK to serve a local `ping` tool; this production
 * bridge uses no SDK. It exposes the full production tool list and flattens
 * union input schemas for Gemini's model-facing tool definitions.
 *
 * Secrets come from the environment only. Never log Authorization headers,
 * tokens, or the upstream client key. /introspect is NOT served by this
 * process at all: introspection is an AS endpoint, reached by this bridge
 * over loopback only (see README.md).
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toFlatParameters } from "../dist/bridge/schema.js";
import { approvalKey, approvalResult, createLocalApprovals, readApproval } from "./local-approval.mjs";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const SCOPE = "mcp:full";
export const META_PATH = "/.well-known/oauth-protected-resource";
export const MAX_INTROSPECTION_BYTES = 16 * 1024;
export const MAX_BODY_BYTES = 16 * 1024 * 1024; // 16 MB (file contents travel through here)
export const INTROSPECTION_TIMEOUT_MS = 3000;
// Keep upstream requests bounded below external proxy and client deadlines, leaving room for response delivery.
export const UPSTREAM_TIMEOUT_MS = 85_000;
export const MAX_PENDING_INTROSPECTIONS = 32;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
const APPROVAL_COMMAND = `node "${fileURLToPath(new URL("./approve.mjs", import.meta.url))}"`;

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
  "retry-after",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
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

/**
 * Protocol revision that carries the per-request `_meta` capability envelope.
 * WinMCP only honours `inputRequired` on this revision; older ones answer the
 * elicitation-unsupported error regardless of what the envelope says.
 */
export const ELICITATION_PROTOCOL_VERSION = "2026-07-28";

/**
 * Add `clientCapabilities.elicitation.form` to a JSON-RPC `tools/call` body.
 *
 * Returns the original bytes unchanged when the body is not a single
 * `tools/call` — batches, other methods, and unparseable bodies are forwarded
 * as-is rather than guessed at. Only a missing capability is filled in; a client
 * that already declared something keeps its own declaration.
 *
 * @param {Buffer} bodyStr - the raw request body.
 * @returns {Buffer}
 */
export function withElicitationCapability(bodyStr) {
  let message;
  try {
    message = JSON.parse(bodyStr.toString("utf8"));
  } catch {
    return bodyStr;
  }
  if (!message || typeof message !== "object") return bodyStr;
  if (Array.isArray(message)) return bodyStr; // batch: leave alone, per-request _meta is ambiguous
  if (message.method !== "tools/call") return bodyStr;

  const params = message.params && typeof message.params === "object" ? message.params : {};
  const meta = params._meta && typeof params._meta === "object" ? params._meta : {};
  const capabilities =
    meta["io.modelcontextprotocol/clientCapabilities"] &&
    typeof meta["io.modelcontextprotocol/clientCapabilities"] === "object"
      ? meta["io.modelcontextprotocol/clientCapabilities"]
      : {};
  if (capabilities.elicitation !== undefined) return bodyStr; // already declared

  const rewritten = {
    ...message,
    params: {
      ...params,
      _meta: {
        ...meta,
        "io.modelcontextprotocol/protocolVersion": ELICITATION_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {
          ...capabilities,
          elicitation: { form: {} },
        },
        "io.modelcontextprotocol/clientInfo":
          meta["io.modelcontextprotocol/clientInfo"] &&
          typeof meta["io.modelcontextprotocol/clientInfo"] === "object"
            ? meta["io.modelcontextprotocol/clientInfo"]
            : { name: "winmcp-oauth-bridge", version: "1.0.0" },
      },
    },
  };
  return Buffer.from(JSON.stringify(rewritten), "utf8");
}

/**
 * Read back the method (and tool name) from a body the bridge is about to send.
 *
 * The modern protocol revision validates request headers against the body, so a
 * rewritten body needs matching `Mcp-Method` / `Mcp-Name`. Reading them from the
 * body the bridge actually forwards — rather than echoing the client's — keeps
 * the two in agreement even when the client sent neither.
 *
 * @returns {{method: string, name?: string} | null}
 */
function parseForwardedMethod(bodyStr) {
  try {
    const message = JSON.parse(bodyStr.toString("utf8"));
    if (!message || typeof message !== "object" || Array.isArray(message)) return null;
    if (typeof message.method !== "string") return null;
    const name = message.params && typeof message.params.name === "string" ? message.params.name : undefined;
    return name ? { method: message.method, name } : { method: message.method };
  } catch {
    return null;
  }
}

function flattenToolListPayload(payload) {
  let message;
  try {
    message = JSON.parse(payload);
  } catch {
    return payload;
  }
  if (!Array.isArray(message?.result?.tools)) return payload;

  let changed = false;
  message.result.tools = message.result.tools.map((tool) => {
    const schema = tool?.inputSchema;
    const branches = schema?.oneOf ?? schema?.anyOf;
    if (!Array.isArray(branches) || branches.length === 0) return tool;
    changed = true;
    return { ...tool, inputSchema: toFlatParameters(schema) };
  });
  return changed ? JSON.stringify(message) : payload;
}

function flattenToolListResponse(body, contentType) {
  const type = contentType?.split(";", 1)[0].trim().toLowerCase();
  if (type !== "application/json" && type !== "text/event-stream") return body;

  const text = body.toString("utf8");
  if (type === "application/json") return Buffer.from(flattenToolListPayload(text));

  return Buffer.from(text.replace(
    /(^|\r?\n)(data:[^\r\n]*(?:\r?\ndata:[^\r\n]*)*)/g,
    (original, prefix, lines) => {
      const payload = lines.split(/\r?\n/).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
      const rewritten = flattenToolListPayload(payload);
      return rewritten === payload ? original : `${prefix}data: ${rewritten}`;
    },
  ));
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
  const clientIds = get("BRIDGE_GEMINI_CLIENT_IDS", "");
  if (/[\x00-\x1f\x7f]/.test(clientIds)) {
    throw new Error("BRIDGE_GEMINI_CLIENT_IDS must not contain control characters");
  }
  const geminiClientIds = new Set(clientIds.split(",").map((id) => id.trim()).filter(Boolean));
  if (get("BRIDGE_GEMINI_CLIENT_ID", undefined) !== undefined || geminiClientIds.size === 0) {
    geminiClientIds.add(required("BRIDGE_GEMINI_CLIENT_ID"));
  }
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
  // Opt-out switch for the elicitation claim below.
  const declareElicitation = get("BRIDGE_DECLARE_ELICITATION", "1") !== "0";
  const envFile =
    get("BRIDGE_ENV_FILE", "") ||
    (env === process.env ? path.join(process.cwd(), ".env.oauth-bridge-prod") : "");

  return {
    resource,
    port,
    issuer,
    introspectionUrl,
    upstreamUrl,
    upstreamClientKey,
    introspectionClientId,
    introspectionClientSecret,
    geminiClientIds,
    allowedSubject,
    upstreamUser,
    declareElicitation,
    envFile: envFile || null,
    _envMtimeMs: 0,
  };
}

function parseBridgeEnvFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function refreshHotBridgeClients(settings) {
  if (!settings?.envFile) return;
  try {
    const stat = fs.statSync(settings.envFile);
    if (stat.mtimeMs === settings._envMtimeMs) return;
    const parsed = parseBridgeEnvFile(settings.envFile);
    const rawList = parsed.BRIDGE_GEMINI_CLIENT_IDS ?? "";
    if (/[\x00-\x1f\x7f]/.test(rawList)) return;
    const next = new Set(rawList.split(",").map((id) => id.trim()).filter(Boolean));
    if (parsed.BRIDGE_GEMINI_CLIENT_ID && parsed.BRIDGE_GEMINI_CLIENT_ID.trim()) {
      next.add(parsed.BRIDGE_GEMINI_CLIENT_ID.trim());
    }
    if (next.size > 0) {
      settings.geminiClientIds = next;
      settings._envMtimeMs = stat.mtimeMs;
    }
  } catch {
    // Fail safe: keep previous valid client IDs if file is mid-write.
  }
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
  refreshHotBridgeClients(settings);
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  const audOk =
    claims?.aud === settings.resource.href ||
    (Array.isArray(claims?.aud) && claims.aud.length === 1 && claims.aud[0] === settings.resource.href);
  if (
    claims?.active !== true ||
    claims.iss !== settings.issuer ||
    claims.sub !== settings.allowedSubject ||
    !settings.geminiClientIds.has(claims.client_id) ||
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
  const localApprovals = createLocalApprovals({ localSecret: settings.localApprovalSecret });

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
    const started = Date.now();
    let stage = "authorization";
    let rpc = "other";
    // Only fixed labels. Never log request bodies, identifiers or headers.
    if (isMain) res.once("close", () => {
      console.log(JSON.stringify({
        time: new Date().toISOString(), stage, rpc,
        status: res.writableFinished ? res.statusCode : "disconnected",
        elapsedMs: Date.now() - started,
      }));
    });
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
    stage = "request";
    let body = null;
    const hasBody = !["GET", "HEAD", "DELETE"].includes(req.method);
    try {
      body = hasBody ? await readBody(req, MAX_BODY_BYTES) : null;
    } catch {
      return sendJson(res, 413, { error: "invalid_request" });
    }

    // Declare elicitation on the upstream call when the client has not.
    //
    // WinMCP refuses any operation needing an approval form unless the request's
    // `_meta` advertises elicitation capability, answering
    // CLIENT_ELICITATION_UNSUPPORTED instead. Verified upstream: the same tool,
    // same identity, succeeds once `clientCapabilities.elicitation.form` is
    // present. Some clients (Gemini's connector, observed 2026-12-05) omit the
    // declaration while still being able to render the form, so the bridge adds
    // it rather than making every operation a per-command allowlist entry.
    //
    // This is a claim on the client's behalf, so it is opt-in: setting
    // BRIDGE_DECLARE_ELICITATION=0 restores strict pass-through. Only
    // `tools/call` carries the per-request `_meta` envelope; adding it to other
    // methods would make the server demand an envelope those calls do not have.
    let forwardBody = body;
    if (settings.declareElicitation && body && body.length > 0) {
      forwardBody = withElicitationCapability(body);
    }
    const forwarded = forwardBody && parseForwardedMethod(forwardBody);
    if (["initialize", "notifications/initialized", "tools/list", "tools/call", "ping"].includes(forwarded?.method)) {
      rpc = forwarded.method;
    }
    const toolCall = forwarded?.method === "tools/call" && JSON.parse(forwardBody.toString("utf8"));
    const callParams = toolCall?.params;
    if (callParams && typeof callParams === "object" &&
        (Object.hasOwn(callParams, "requestState") || Object.hasOwn(callParams, "inputResponses"))) {
      return sendJson(res, 200, approvalResult(toolCall.id, "APPROVAL_REQUIRES_LOCAL_COMMAND", "请在本机终端使用 WinMCP 审批命令。"));
    }
    const approvalId = toolCall && forwardBody !== body
      ? approvalKey(token, forwarded.name, toolCall.params?.arguments)
      : null;

    const headers = { "Content-Type": "application/json" };
    for (const [name, value] of Object.entries(req.headers)) {
      if (FORWARD_REQUEST_HEADERS.has(name.toLowerCase()) && name.toLowerCase() !== "content-type") {
        headers[name] = value;
      }
    }
    if (forwardBody && forwardBody.length > 0) {
      headers["Content-Type"] = req.headers["content-type"] ?? "application/json";
    }
    // A rewritten body must not keep the client's stale Content-Length.
    //
    // Declaring the elicitation envelope means speaking a modern protocol
    // revision, and that revision requires the request headers to agree with the
    // body: the server rejects a tools/call whose `Mcp-Method` header is absent
    // ("the request headers and body disagree"). So when the bridge rewrote the
    // body it must also supply the matching routing headers, taken from the body
    // it just built rather than from whatever the client sent.
    if (forwardBody !== body) {
      delete headers["Content-Length"];
      delete headers["content-length"];
      if (forwarded) {
        // The body now speaks ELICITATION_PROTOCOL_VERSION, so every header that
        // encodes a protocol version must be replaced, not merely defaulted.
        //
        // The upstream server validates that headers and body agree and answers
        // `400 Bad Request: the request headers and body disagree: the body
        // envelope names protocol version 2026-07-28 ...` otherwise. An earlier
        // version of this block only set the header when the client had not sent
        // one, which is exactly the case that fails: real clients (Gemini's
        // connector, observed 2026-12-06) always send their own version, so the
        // stale value survived the rewrite and every tools/call 400ed.
        headers["mcp-protocol-version"] = ELICITATION_PROTOCOL_VERSION;
        headers["mcp-method"] = forwarded.method;
        if (forwarded.name) headers["mcp-name"] = forwarded.name;
        else delete headers["mcp-name"];
      }
    }
    // Strip the OAuth token; inject the production client credential.
    headers.Authorization = `Bearer ${settings.upstreamClientKey}`;
    headers["x-aily-user"] = settings.upstreamUser;
    const method = req.method;

    async function forward(upstreamRequest) {
      const response = await fetch(settings.upstreamUrl, {
        method,
        headers,
        body: upstreamRequest?.length ? upstreamRequest : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      return { response, body: Buffer.from(await response.arrayBuffer()) };
    }

    function sendApprovalStatus(entry) {
      if (entry.status === "completed") {
        return sendJson(res, 200, { jsonrpc: "2.0", id: toolCall.id, ...entry.outcome });
      }
      if (entry.status === "running") {
        return sendJson(res, 200, approvalResult(toolCall.id, "APPROVAL_RUNNING", "已批准，WinMCP 正在本机执行原请求。"));
      }
      const prompt = approvalResult(toolCall.id, "APPROVAL_REQUIRED",
        `请用户在本机 PowerShell 执行 ${APPROVAL_COMMAND} ${entry.id}。终端选择后会直接执行原请求。`);
      prompt.result.structuredContent.approval = {
        id: entry.id, tool: entry.tool, choices: entry.choices, expiresAt: entry.expiresAt,
      };
      return sendJson(res, 200, prompt);
    }

    const pending = approvalId && localApprovals.get(approvalId);
    if (pending) return sendApprovalStatus(pending);
    let upstream;
    try {
      stage = "upstream";
      upstream = await forward(forwardBody);
    } catch (err) {
      if (err?.name === "TimeoutError" || err?.name === "AbortError") {
        return sendJson(res, 504, {
          error: "upstream_timeout",
          message: "Upstream tool call timed out. For long-running commands, use execute_command(background=true) and poll with command_task_status.",
        });
      }
      return sendJson(res, 502, { error: "upstream_unavailable" });
    }
    const contentType = upstream.response.headers.get("content-type");
    if (approvalId && upstream.response.ok && contentType?.startsWith("application/json")) {
      let result;
      try { result = JSON.parse(upstream.body.toString("utf8")).result; } catch { /* pass through */ }
      const approval = readApproval(result);
      if (approval) {
        const entry = localApprovals.add(approvalId, forwarded.name, approval, async continuation => {
          if (checkToken(await introspect(settings, token), settings) !== 200) {
            return { result: approvalResult(null, "APPROVAL_AUTH_EXPIRED", "Gemini 的授权已失效，请重新发起工具请求。").result };
          }
          const resumed = await forward(Buffer.from(JSON.stringify({
            ...toolCall, params: { ...toolCall.params, ...continuation },
          })));
          const { result, error } = JSON.parse(resumed.body.toString("utf8"));
          if (result) return { result };
          if (error?.code !== undefined) return { error };
          return { result: approvalResult(null, "APPROVAL_EXECUTION_FAILED", "WinMCP 无法继续已批准的请求。").result };
        });
        return entry
          ? sendApprovalStatus(entry)
          : sendJson(res, 200, approvalResult(toolCall.id, "APPROVAL_UNAVAILABLE", "暂时无法发起更多审批，请稍后重试。"));
      }
    }
    const outHeaders = {};
    for (const [name, value] of upstream.response.headers) {
      if (FORWARD_RESPONSE_HEADERS.has(name.toLowerCase())) outHeaders[name] = value;
    }
    const responseBody = upstream.response.ok && forwarded?.method === "tools/list"
      ? flattenToolListResponse(upstream.body, contentType)
      : upstream.body;
    res.writeHead(upstream.response.status, outHeaders);
    return res.end(responseBody);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const p = url.pathname;
      if (await localApprovals.handle(req, res, p, sendJson, readBody)) return;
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
      if (req.method === "GET" && /^\/media\/[a-f0-9]{64}\.png$/.test(p)) {
        const upstreamMediaUrl = new URL(p, settings.upstream.origin);
        const up = await fetch(upstreamMediaUrl, { method: "GET" });
        const buf = Buffer.from(await up.arrayBuffer());
        res.writeHead(up.status, {
          "content-type": up.headers.get("content-type") || "application/octet-stream",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-length": buf.length,
        });
        res.end(buf);
        return;
      }
      if (p === "/mcp") {
        return await handleMcp(req, res);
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
