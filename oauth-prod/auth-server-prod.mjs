#!/usr/bin/env node
/**
 * Minimal self-hosted OAuth 2.1 authorization server for production WinMCP.
 *
 * ZERO dependencies: only node:http, node:crypto, node:fs, node:path.
 *
 * Role: authorization server ONLY. It issues authorization codes, access
 * tokens (HS256 JWT, 15 min) and rotating refresh tokens, and answers RFC 7662
 * introspection for the production WinMCP oauth bridge (bridge-prod.mjs),
 * which validates tokens solely via introspection and proxies MCP calls to
 * the production WinMCP server.
 *
 * Adapted from the ping-only test AS (winmcp-oauth-as/auth-server.mjs) with:
 *   - issuer/resource taken from AS_ISSUER and AS_RESOURCE_URL
 *   - scope mcp:full (the bridge proxies ALL production tools, not just ping)
 *   - listens on 127.0.0.1:3012 by default
 *   - the Gemini redirect URI is NOT hardcoded: Gemini generates a new one
 *     per custom app. Capture it from the Gemini dialog for the production
 *     app and register it verbatim (see README.md).
 *   - the deployed test-AS fixes ported over: after code issuance, browsers
 *     get a 200 confirmation page with a manual "continue" link (+ 2s
 *     auto-redirect) instead of relying only on the 302; a wrong PIN stays
 *     on the form with a visible error; Deny needs no PIN; every authorize
 *     POST writes one audit line (time, result, redirect host only).
 *
 * It does NOT serve MCP itself and does NOT forward to production WinMCP.
 * The resource server (bridge, 127.0.0.1:3020) and this AS (127.0.0.1:3012)
 * are separate processes; a reverse proxy / tunnel routes public paths to
 * each (see README.md).
 *
 * Secrets come from the environment only. Never log PINs, secrets, codes
 * or tokens. Storage is file-backed JSON in AS_DATA_DIR with atomic writes.
 */

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loginPage, confirmationPage, rateLimitedPage } from "./oauth-ui.mjs";

// ---------------------------------------------------------------------------
// Constants (fixed by the production integration)
// ---------------------------------------------------------------------------

// Defaults are placeholders on purpose: a real deployment sets AS_ISSUER and
// AS_RESOURCE_URL explicitly. Hardcoding one operator's domain here both leaked
// that hostname into a public repository and made the defaults wrong for anyone
// else using this server.
export const DEFAULT_ISSUER = "https://mcp-oauth.example.com";
export const DEFAULT_RESOURCE_URL = "https://mcp-oauth.example.com/mcp";
export const SCOPE = "mcp:full";
export const ACCESS_TOKEN_TTL_S = 900; // 15 min
export const ACCESS_TOKEN_REFRESH_GRACE_S = 60; // Keep old access token valid briefly across multi-window refreshes
export const REFRESH_TOKEN_TTL_S = 30 * 24 * 60 * 60; // 30 days
export const CODE_TTL_S = 600; // 10 min
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_FAILED_PIN_PER_IP = 10;
export const PIN_WINDOW_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function b64url(buf) {
  return Buffer.from(buf).toString("base64url");
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256B64url(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("base64url");
}

function randomToken(bytes = 32) {
  return b64url(crypto.randomBytes(bytes));
}

/** Constant-time string comparison (length-mismatch safe). */
export function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a ?? ""), "utf8").digest();
  const hb = crypto.createHash("sha256").update(String(b ?? ""), "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// --- HS256 JWT -------------------------------------------------------------

function signJwt(payload, secret) {
  const header = { alg: "HS256", typ: "JWT" };
  const encHeader = b64url(JSON.stringify(header));
  const encPayload = b64url(JSON.stringify(payload));
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${encHeader}.${encPayload}`)
    .digest("base64url");
  return `${encHeader}.${encPayload}.${sig}`;
}

function verifyJwt(token, secret) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) return null;
  const [encHeader, encPayload, sig] = parts;
  let header;
  try {
    header = JSON.parse(Buffer.from(encHeader, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (header.alg !== "HS256") return null;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${encHeader}.${encPayload}`)
    .digest();
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(encPayload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

// --- Atomic JSON store -----------------------------------------------------

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function saveJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${randomToken(6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * A Gemini redirect URI is generated per custom app, so it must be an absolute
 * HTTPS URL with no wildcard. It is NOT hardcoded: capture it from the Gemini
 * dialog and register it verbatim, otherwise the exact-match check below can
 * never pass.
 */
function validateGeminiRedirectUri(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute HTTPS URL with no wildcard`);
  }
  if (url.protocol !== "https:" || url.username || url.password || value.includes("*")) {
    throw new Error(`${name} must be an absolute HTTPS URL with no wildcard`);
  }
}

/**
 * Registered Gemini clients: client_id -> [redirect_uri, ...].
 *
 * Each Gemini account creates its own custom app and therefore its own public
 * client id and redirect URI, so supporting a second account means supporting
 * more than one registered pair. Repeating a client id with a different
 * redirect URI adds a second URI to that client instead of replacing it.
 *
 * `AS_GEMINI_CLIENTS` holds pairs as `client_id|redirect_uri`, comma separated.
 * The legacy `AS_GEMINI_CLIENT_ID` + `AS_GEMINI_REDIRECT_URI` pair is still read
 * and folded into the same map, so an existing deployment keeps working.
 */
export function parseGeminiClients(env = process.env) {
  const read = (name) => {
    const value = env[name];
    return value === undefined ? undefined : String(value).trim();
  };
  /** @type {Map<string, string[]>} */
  const clients = new Map();
  const add = (clientId, redirectUri, origin) => {
    if (!clientId) throw new Error(`${origin} is missing a client_id`);
    if (!redirectUri) throw new Error(`${origin} is missing a redirect_uri`);
    validateGeminiRedirectUri(redirectUri, origin);
    const list = clients.get(clientId) ?? [];
    if (!list.includes(redirectUri)) list.push(redirectUri);
    clients.set(clientId, list);
  };

  for (const piece of (read("AS_GEMINI_CLIENTS") ?? "").split(",")) {
    const entry = piece.trim();
    if (!entry) continue;
    const separator = entry.indexOf("|");
    if (separator <= 0) {
      throw new Error(`AS_GEMINI_CLIENTS entry "${entry}" must be client_id|redirect_uri`);
    }
    add(entry.slice(0, separator).trim(), entry.slice(separator + 1).trim(), "AS_GEMINI_CLIENTS entry");
  }

  const singleClientId = read("AS_GEMINI_CLIENT_ID");
  const singleRedirectUri = read("AS_GEMINI_REDIRECT_URI");
  if (singleClientId || singleRedirectUri) {
    if (!singleClientId || !singleRedirectUri) {
      throw new Error("AS_GEMINI_CLIENT_ID and AS_GEMINI_REDIRECT_URI must be set together");
    }
    add(singleClientId, singleRedirectUri, "AS_GEMINI_CLIENT_ID/AS_GEMINI_REDIRECT_URI");
  }

  if (clients.size === 0) {
    throw new Error(
      "AS_GEMINI_CLIENTS (or AS_GEMINI_CLIENT_ID plus AS_GEMINI_REDIRECT_URI) is required",
    );
  }
  return clients;
}

export function loadSettings(env = process.env) {
  const get = (name, def) => {
    const v = env[name];
    return v === undefined || v === "" ? def : v;
  };
  const required = (name) => {
    const v = get(name, undefined);
    if (v === undefined) throw new Error(`${name} is required`);
    return v;
  };

  const issuer = get("AS_ISSUER", DEFAULT_ISSUER);
  if (!/^https:\/\/[^/]+$/.test(issuer)) {
    throw new Error("AS_ISSUER must be an absolute HTTPS URL with no trailing slash");
  }
  const resourceUrl = get("AS_RESOURCE_URL", DEFAULT_RESOURCE_URL);
  if (!resourceUrl.endsWith("/mcp") || !resourceUrl.startsWith("https://")) {
    throw new Error("AS_RESOURCE_URL must be an HTTPS URL ending in /mcp");
  }
  const pin = required("AS_OWNER_PIN");
  if (pin.length < 8) throw new Error("AS_OWNER_PIN must be at least 8 characters");
  const jwtSecret = required("AS_JWT_SECRET");
  if (jwtSecret.length < 32) throw new Error("AS_JWT_SECRET must be at least 32 characters");
  const geminiClients = parseGeminiClients(env);
  const allowedSubject = required("AS_ALLOWED_SUBJECT");
  const introspectionClientId = required("AS_INTROSPECTION_CLIENT_ID");
  const introspectionClientSecret = required("AS_INTROSPECTION_CLIENT_SECRET");
  const port = Number(get("AS_PORT", "3012"));
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("AS_PORT must be a valid port number (0 = ephemeral)");
  }
  const dataDir = get("AS_DATA_DIR", path.join(process.cwd(), "data"));
  const envFile =
    get("AS_ENV_FILE", "") ||
    (env === process.env ? path.join(process.cwd(), ".env.oauth-as-prod") : "");

  return {
    port,
    issuer,
    resourceUrl,
    ownerPin: pin,
    jwtSecret,
    geminiClients,
    allowedSubject,
    introspectionClientId,
    introspectionClientSecret,
    dataDir,
    envFile: envFile || null,
  };
}

function parseSimpleEnvFile(filePath) {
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

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export function createServer(settings) {
  const dataDir = settings.dataDir;
  fs.mkdirSync(dataDir, { recursive: true });
  const codesFile = path.join(dataDir, "codes.json");
  const tokensFile = path.join(dataDir, "tokens.json");
  const clientsFile = path.join(dataDir, "clients.json");
  const auditFile = path.join(dataDir, "authorize.log");

  // clients.json is seeded from env at startup (manual registration only).
  // Each Gemini account's custom app is one public client with one redirect URI;
  // a client id registered with several URIs keeps them all.
  const clients = {};
  for (const [clientId, redirectUris] of settings.geminiClients) {
    clients[clientId] = {
      client_id: clientId,
      redirect_uris: [...redirectUris],
      // Kept for compatibility with anything reading the single-URI shape.
      redirect_uri: redirectUris[0],
      public_client: true,
    };
  }
  function writeClientsSnapshot() {
    const snapshot = {};
    for (const [clientId, redirectUris] of settings.geminiClients) {
      snapshot[clientId] = {
        client_id: clientId,
        redirect_uris: [...redirectUris],
        redirect_uri: redirectUris[0],
        public_client: true,
      };
    }
    saveJsonAtomic(clientsFile, snapshot);
  }
  writeClientsSnapshot();

  // Hot-reload Gemini client registrations and owner PIN whenever the panel
  // updates .env.oauth-as-prod, so adding/removing accounts needs zero restart.
  let lastEnvMtimeMs = 0;
  try {
    if (settings.envFile && fs.existsSync(settings.envFile)) {
      lastEnvMtimeMs = fs.statSync(settings.envFile).mtimeMs;
    }
  } catch {
    // Ignore initial stat failures; keep startup settings.
  }

  function refreshHotConfig() {
    if (!settings.envFile) return;
    try {
      const stat = fs.statSync(settings.envFile);
      if (stat.mtimeMs === lastEnvMtimeMs) return;
      const parsed = parseSimpleEnvFile(settings.envFile);
      const nextClients = parseGeminiClients(parsed);
      settings.geminiClients = nextClients;
      if (typeof parsed.AS_OWNER_PIN === "string" && parsed.AS_OWNER_PIN.trim().length >= 8) {
        settings.ownerPin = parsed.AS_OWNER_PIN.trim();
      }
      lastEnvMtimeMs = stat.mtimeMs;
      writeClientsSnapshot();
    } catch {
      // Fail safe: keep previous valid in-memory config if file is mid-write.
    }
  }

  let codes = loadJson(codesFile, {}); // codeHash -> record
  let tokens = loadJson(tokensFile, { access: {}, refresh: {} }); // jti -> rec, hash -> rec
  const saveCodes = () => saveJsonAtomic(codesFile, codes);
  const saveTokens = () => saveJsonAtomic(tokensFile, tokens);

  // Audit log: one JSON line per POST /authorize outcome. Only UTC time,
  // result, and the redirect target host — never PIN, code, token, state,
  // or the full URL.
  function auditAuthorize(result, redirectUri) {
    let host = "";
    try {
      host = new URL(redirectUri ?? "").host;
    } catch {
      host = "";
    }
    const line = JSON.stringify({ ts: new Date().toISOString(), result, redirect_host: host });
    try {
      fs.appendFileSync(auditFile, `${line}\n`, "utf8");
    } catch {
      // Audit failure must not break authorization.
    }
  }

  // Failed-PIN rate limiting: ip -> { count, windowStart }
  const pinFailures = new Map();
  function pinBlocked(ip) {
    const rec = pinFailures.get(ip);
    if (!rec) return false;
    if (Date.now() - rec.windowStart > PIN_WINDOW_MS) {
      pinFailures.delete(ip);
      return false;
    }
    return rec.count >= MAX_FAILED_PIN_PER_IP;
  }
  function pinFailed(ip) {
    const now = Date.now();
    const rec = pinFailures.get(ip);
    if (!rec || now - rec.windowStart > PIN_WINDOW_MS) {
      pinFailures.set(ip, { count: 1, windowStart: now });
    } else {
      rec.count += 1;
    }
  }
  function pinSucceeded(ip) {
    pinFailures.delete(ip);
  }

  // --- Token issuance ------------------------------------------------------

  function issueTokens(clientId) {
    const now = Math.floor(Date.now() / 1000);
    const jti = randomToken(16);
    const accessPayload = {
      iss: settings.issuer,
      sub: settings.allowedSubject,
      aud: settings.resourceUrl,
      client_id: clientId,
      scope: SCOPE,
      exp: now + ACCESS_TOKEN_TTL_S,
      iat: now,
      jti,
    };
    const accessToken = signJwt(accessPayload, settings.jwtSecret);
    const refreshToken = randomToken(32);
    tokens.access[jti] = {
      jti,
      client_id: clientId,
      sub: settings.allowedSubject,
      exp: accessPayload.exp,
      revoked: false,
      refreshHash: sha256Hex(refreshToken),
    };
    tokens.refresh[sha256Hex(refreshToken)] = {
      jti,
      client_id: clientId,
      sub: settings.allowedSubject,
      exp: now + REFRESH_TOKEN_TTL_S,
      revoked: false,
    };
    saveTokens();
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refreshToken,
      scope: SCOPE,
    };
  }

  function revokePair(jti) {
    const acc = tokens.access[jti];
    if (acc) {
      acc.revoked = true;
      if (acc.refreshHash && tokens.refresh[acc.refreshHash]) {
        tokens.refresh[acc.refreshHash].revoked = true;
      }
    }
    saveTokens();
  }

  /** Resolve any token value to its access record (or null). */
  function resolveAccessRecord(token) {
    const payload = verifyJwt(token, settings.jwtSecret);
    if (payload) return { kind: "access", payload, rec: tokens.access[payload.jti] ?? null };
    const rec = tokens.refresh[sha256Hex(token)];
    if (rec) return { kind: "refresh", payload: null, rec };
    return null;
  }

  // --- HTTP helpers --------------------------------------------------------

  function sendJson(res, status, obj, noStore = false) {
    const body = JSON.stringify(obj);
    const headers = { "Content-Type": "application/json" };
    if (noStore) {
      headers["Cache-Control"] = "no-store";
      headers.Pragma = "no-cache";
    }
    res.writeHead(status, headers);
    res.end(body);
  }

  function sendHtml(res, status, html) {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  }

  function oauthError(res, status, error, description) {
    sendJson(res, status, { error, error_description: description }, true);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error("body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  function parseBasicAuth(req) {
    const h = req.headers.authorization ?? "";
    const m = h.match(/^Basic\s+(.+)$/i);
    if (!m) return null;
    try {
      const decoded = Buffer.from(m[1], "base64").toString("utf8");
      const idx = decoded.indexOf(":");
      if (idx < 0) return null;
      return {
        id: decodeURIComponent(decoded.slice(0, idx)),
        secret: decodeURIComponent(decoded.slice(idx + 1)),
      };
    } catch {
      return null;
    }
  }

  function clientIp(req) {
    return req.socket.remoteAddress ?? "unknown";
  }

  function wantsHtml(req) {
    return String(req.headers.accept ?? "").includes("text/html");
  }

  // --- Handlers ------------------------------------------------------------

  function discovery() {
    const base = settings.issuer;
    return {
      issuer: settings.issuer,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      revocation_endpoint: `${base}/revoke`,
      introspection_endpoint: `${base}/introspect`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [SCOPE],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
      revocation_endpoint_auth_methods_supported: ["client_secret_basic"],
    };
  }

  function authorizeParams(search) {
    return {
      responseType: search.get("response_type"),
      clientId: search.get("client_id"),
      redirectUri: search.get("redirect_uri"),
      scope: search.get("scope"),
      state: search.get("state"),
      codeChallenge: search.get("code_challenge"),
      codeChallengeMethod: search.get("code_challenge_method"),
      resource: search.get("resource"),
    };
  }

  /** Registered redirect URIs for a client id, or null when the client is unknown. */
  function registeredRedirectUris(clientId) {
    refreshHotConfig();
    const list = settings.geminiClients.get(clientId);
    return list ? list : null;
  }

  /** True when this client id/redirect URI pair was registered at startup. */
  function isRegisteredClient(clientId, redirectUri) {
    const list = registeredRedirectUris(clientId);
    return Boolean(list) && list.includes(redirectUri);
  }

  function validateAuthorizeParams(p) {
    if (p.responseType !== "code") return { error: "unsupported_response_type", desc: "response_type must be code" };
    if (!p.clientId || !registeredRedirectUris(p.clientId)) {
      return { error: "invalid_client", desc: "unknown client_id" };
    }
    if (!p.redirectUri || !isRegisteredClient(p.clientId, p.redirectUri)) {
      return { error: "invalid_request", desc: "redirect_uri does not match the registered value", fatal: true };
    }
    if (!p.codeChallenge || p.codeChallengeMethod !== "S256") {
      return { error: "invalid_request", desc: "code_challenge with S256 is required" };
    }
    if (!p.resource || p.resource !== settings.resourceUrl) {
      return { error: "invalid_target", desc: "resource must equal the registered resource URL" };
    }
    if (!p.scope || !p.scope.split(/\s+/).includes(SCOPE)) {
      return { error: "invalid_scope", desc: `scope must include ${SCOPE}` };
    }
    return null;
  }

  function redirectWithError(res, redirectUri, error, desc, state) {
    const u = new URL(redirectUri);
    u.searchParams.set("error", error);
    if (desc) u.searchParams.set("error_description", desc);
    if (state) u.searchParams.set("state", state);
    res.writeHead(302, { Location: u.toString() });
    res.end();
  }

  async function handleAuthorizeGet(req, res, url) {
    const p = authorizeParams(url.searchParams);
    const err = validateAuthorizeParams(p);
    if (err) {
      if (err.fatal || !p.redirectUri) {
        return oauthError(res, 400, err.error, err.desc);
      }
      return redirectWithError(res, p.redirectUri, err.error, err.desc, p.state);
    }
    return sendHtml(res, 200, loginPage(p, null));
  }

  async function handleAuthorizePost(req, res) {
    const ip = clientIp(req);
    if (pinBlocked(ip)) {
      auditAuthorize("rate_limited", "");
      if (wantsHtml(req)) {
        return sendHtml(res, 429, rateLimitedPage());
      }
      return sendJson(res, 429, { error: "slow_down", error_description: "too many failed attempts, try again later" }, true);
    }
    let body;
    try {
      body = await readBody(req);
    } catch {
      auditAuthorize("bad_request", "");
      return oauthError(res, 400, "invalid_request", "request body too large");
    }
    const f = new URLSearchParams(body);
    const p = {
      responseType: f.get("response_type"),
      clientId: f.get("client_id"),
      redirectUri: f.get("redirect_uri"),
      scope: f.get("scope"),
      state: f.get("state"),
      codeChallenge: f.get("code_challenge"),
      codeChallengeMethod: f.get("code_challenge_method"),
      resource: f.get("resource"),
    };
    const err = validateAuthorizeParams(p);
    if (err) {
      auditAuthorize("invalid_params", p.redirectUri);
      if (err.fatal || !p.redirectUri) {
        return oauthError(res, 400, err.error, err.desc);
      }
      return redirectWithError(res, p.redirectUri, err.error, err.desc, p.state);
    }
    const consent = f.get("consent");
    // Deny needs no PIN: it is an explicit refusal, not an approval.
    if (consent === "deny") {
      auditAuthorize("denied", p.redirectUri);
      return redirectWithError(res, p.redirectUri, "access_denied", "owner denied the request", p.state);
    }
    refreshHotConfig();
    const pin = f.get("pin") ?? "";
    if (!safeEqual(pin, settings.ownerPin)) {
      pinFailed(ip);
      auditAuthorize("wrong_pin", p.redirectUri);
      // Stay on the form with a visible error instead of redirecting away:
      // a redirect on a wrong PIN looks like a dead page to the user.
      return sendHtml(res, 200, loginPage(p, "PIN 不正确，请重新输入。"));
    }
    if (consent !== "approve") {
      pinSucceeded(ip);
      auditAuthorize("denied", p.redirectUri);
      return redirectWithError(res, p.redirectUri, "access_denied", "owner denied the request", p.state);
    }
    pinSucceeded(ip);
    const code = randomToken(32);
    const now = Math.floor(Date.now() / 1000);
    codes[sha256Hex(code)] = {
      client_id: p.clientId,
      redirect_uri: p.redirectUri,
      code_challenge: p.codeChallenge,
      resource: p.resource,
      scope: p.scope,
      exp: now + CODE_TTL_S,
      used: false,
    };
    saveCodes();
    const u = new URL(p.redirectUri);
    u.searchParams.set("code", code);
    if (p.state) u.searchParams.set("state", p.state);
    auditAuthorize("code_issued", p.redirectUri);
    // Browsers get a confirmation page with a manual continue link (+ 2s
    // auto-redirect); the bare 302 alone was observed to get lost on the way
    // back to Google. Non-HTML clients keep the plain 302.
    if (wantsHtml(req)) {
      return sendHtml(res, 200, confirmationPage(u.toString()));
    }
    res.writeHead(302, { Location: u.toString() });
    res.end();
  }

  async function handleToken(req, res) {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return oauthError(res, 400, "invalid_request", "request body too large");
    }
    const f = new URLSearchParams(body);
    const grantType = f.get("grant_type");
    // When omitted, client_id comes from the grant record, not a default client.
    const clientId = f.get("client_id");

    if (grantType === "authorization_code") {
      const code = f.get("code") ?? "";
      const redirectUri = f.get("redirect_uri") ?? "";
      const verifier = f.get("code_verifier") ?? "";
      const rec = codes[sha256Hex(code)];
      const now = Math.floor(Date.now() / 1000);
      if (!rec || rec.used || rec.exp <= now) {
        return oauthError(res, 400, "invalid_grant", "authorization code is invalid or expired");
      }
      const effectiveClientId = clientId ?? rec.client_id;
      if (effectiveClientId !== rec.client_id || rec.redirect_uri !== redirectUri) {
        return oauthError(res, 400, "invalid_grant", "authorization code does not match client or redirect_uri");
      }
      if (sha256B64url(verifier) !== rec.code_challenge) {
        return oauthError(res, 400, "invalid_grant", "PKCE code_verifier does not match code_challenge");
      }
      rec.used = true;
      saveCodes();
      const tokensOut = issueTokens(rec.client_id);
      return sendJson(res, 200, tokensOut, true);
    }

    if (grantType === "refresh_token") {
      const refreshToken = f.get("refresh_token") ?? "";
      const rec = tokens.refresh[sha256Hex(refreshToken)];
      const now = Math.floor(Date.now() / 1000);
      if (!rec || rec.revoked || rec.exp <= now) {
        return oauthError(res, 400, "invalid_grant", "refresh token is invalid or expired");
      }
      const effectiveClientId = clientId ?? rec.client_id;
      if (effectiveClientId !== rec.client_id) {
        return oauthError(res, 400, "invalid_grant", "refresh token does not belong to this client");
      }
      // Rotate: invalidate the old refresh token immediately, and give its paired
      // access token a short grace window so other open Gemini tabs still using
      // the previous access token do not get hit with an abrupt 401.
      rec.revoked = true;
      const oldAccess = tokens.access[rec.jti];
      if (oldAccess) {
        oldAccess.graceExp = Math.min(oldAccess.exp, now + ACCESS_TOKEN_REFRESH_GRACE_S);
      }
      saveTokens();
      const tokensOut = issueTokens(rec.client_id);
      return sendJson(res, 200, tokensOut, true);
    }

    return oauthError(res, 400, "unsupported_grant_type", `grant_type ${grantType ?? ""} is not supported`);
  }

  async function handleRevoke(req, res) {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return sendJson(res, 200, {}, true); // RFC 7009: always 200
    }
    const f = new URLSearchParams(body);
    const token = f.get("token") ?? "";
    // Auth: introspection client via client_secret_basic, OR the public
    // Gemini client with no secret revoking its own tokens.
    const basic = parseBasicAuth(req);
    const introspectionAuth =
      basic &&
      safeEqual(basic.id, settings.introspectionClientId) &&
      safeEqual(basic.secret, settings.introspectionClientSecret);
    const publicClientAuth =
      !basic && registeredRedirectUris(f.get("client_id") ?? "") !== null;
    if (!introspectionAuth && !publicClientAuth) {
      // RFC 7009: invalid client -> 401, but an unknown token is still 200.
      // Auth failure is about the caller, so report it.
      return sendJson(res, 401, { error: "invalid_client" }, true);
    }
    if (token) {
      const resolved = resolveAccessRecord(token);
      if (resolved?.kind === "access" && resolved.payload) {
        revokePair(resolved.payload.jti);
      } else if (resolved?.kind === "refresh") {
        const rec = resolved.rec;
        if (rec) {
          rec.revoked = true;
          if (tokens.access[rec.jti]) tokens.access[rec.jti].revoked = true;
          saveTokens();
        }
      }
    }
    return sendJson(res, 200, {}, true);
  }

  async function handleIntrospect(req, res) {
    const basic = parseBasicAuth(req);
    if (
      !basic ||
      !safeEqual(basic.id, settings.introspectionClientId) ||
      !safeEqual(basic.secret, settings.introspectionClientSecret)
    ) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="introspection"' });
      res.end(JSON.stringify({ error: "invalid_client" }));
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch {
      return sendJson(res, 200, { active: false }, true);
    }
    const f = new URLSearchParams(body);
    const token = f.get("token") ?? "";
    const now = Math.floor(Date.now() / 1000);
    const resolved = resolveAccessRecord(token);
    if (resolved?.kind === "access" && resolved.payload) {
      const p = resolved.payload;
      const rec = resolved.rec;
      const effectiveExp = rec?.graceExp !== undefined ? Math.min(p.exp, rec.graceExp) : p.exp;
      const active = Boolean(rec) && !rec.revoked && effectiveExp > now;
      if (!active) return sendJson(res, 200, { active: false }, true);
      return sendJson(res, 200, {
        active: true,
        iss: p.iss,
        sub: p.sub,
        client_id: p.client_id,
        aud: p.aud,
        exp: p.exp,
        scope: p.scope,
        token_type: "Bearer",
        iat: p.iat,
        jti: p.jti,
      }, true);
    }
    if (resolved?.kind === "refresh" && resolved.rec) {
      const rec = resolved.rec;
      const active = !rec.revoked && rec.exp > now;
      if (!active) return sendJson(res, 200, { active: false }, true);
      return sendJson(res, 200, {
        active: true,
        iss: settings.issuer,
        sub: rec.sub,
        client_id: rec.client_id,
        aud: settings.resourceUrl,
        exp: rec.exp,
        scope: SCOPE,
        token_type: "Bearer",
        jti: rec.jti,
      }, true);
    }
    return sendJson(res, 200, { active: false }, true);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const p = url.pathname;
      if (req.method === "GET" && (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/openid-configuration")) {
        return sendJson(res, 200, discovery());
      }
      if (req.method === "GET" && p === "/authorize") {
        return handleAuthorizeGet(req, res, url);
      }
      if (req.method === "POST" && p === "/authorize") {
        return handleAuthorizePost(req, res);
      }
      if (req.method === "POST" && p === "/token") {
        return handleToken(req, res);
      }
      if (req.method === "POST" && p === "/revoke") {
        return handleRevoke(req, res);
      }
      if (req.method === "POST" && p === "/introspect") {
        return handleIntrospect(req, res);
      }
      if (req.method === "GET" && p === "/health") {
        return sendJson(res, 200, { status: "ok", service: "winmcp-oauth-as-prod", issuer: settings.issuer });
      }
      return sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      // Never leak internals; never log secrets.
      return sendJson(res, 500, { error: "server_error" }, true);
    }
  });

  return server;
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

// Windows: `new URL(import.meta.url).pathname` yields "/F:/..." and never equals
// process.argv[1] ("F:\\..."), so this guard silently exited 0 and the server
// was never listening. fileURLToPath is the only correct conversion.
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
    console.log(`winmcp-oauth-as-prod listening on 127.0.0.1:${settings.port}`);
    console.log(`issuer: ${settings.issuer}`);
    console.log(`resource: ${settings.resourceUrl}`);
  });
}
