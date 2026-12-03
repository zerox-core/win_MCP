#!/usr/bin/env node
/**
 * Minimal self-hosted OAuth 2.1 authorization server for WinMCP / Gemini.
 *
 * ZERO dependencies: only node:http, node:crypto, node:fs, node:path, node:os.
 *
 * Role: authorization server ONLY. It issues authorization codes, access
 * tokens (HS256 JWT, 15 min) and rotating refresh tokens, and answers RFC 7662
 * introspection for the WinMCP oauth-bridge resource server (which validates
 * tokens solely via introspection).
 *
 * It does NOT serve MCP itself and does NOT forward to production WinMCP.
 * The resource server (bridge, 127.0.0.1:3010) and this AS (127.0.0.1:3011)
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

// ---------------------------------------------------------------------------
// Constants (fixed by the already-captured integration values)
// ---------------------------------------------------------------------------

const SCOPE = "mcp:ping";
export const ACCESS_TOKEN_TTL_S = 900; // 15 min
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

  function httpsSetting(name) {
    const value = required(name);
    let url;
    try { url = new URL(value); } catch { throw new Error(`${name} must be a valid HTTPS URL`); }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.href !== value && url.origin !== value) {
      throw new Error(`${name} must be a canonical HTTPS URL without credentials, query, or fragment`);
    }
    return url;
  }
  const issuer = required("AS_ISSUER");
  if (httpsSetting("AS_ISSUER").origin !== issuer) {
    throw new Error("AS_ISSUER must be an HTTPS origin with no trailing slash");
  }
  const resourceUrl = httpsSetting("AS_RESOURCE_URL").href;
  if (!resourceUrl.endsWith("/mcp")) {
    throw new Error("AS_RESOURCE_URL must be an HTTPS URL ending in /mcp");
  }
  const pin = required("AS_OWNER_PIN");
  if (pin.length < 8) throw new Error("AS_OWNER_PIN must be at least 8 characters");
  const jwtSecret = required("AS_JWT_SECRET");
  if (jwtSecret.length < 32) throw new Error("AS_JWT_SECRET must be at least 32 characters");
  const geminiClientId = required("AS_GEMINI_CLIENT_ID");
  const geminiRedirectUri = httpsSetting("AS_GEMINI_REDIRECT_URI").href;
  const allowedSubject = required("AS_ALLOWED_SUBJECT");
  const introspectionClientId = required("AS_INTROSPECTION_CLIENT_ID");
  const introspectionClientSecret = required("AS_INTROSPECTION_CLIENT_SECRET");
  const port = Number(get("AS_PORT", "3011"));
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("AS_PORT must be a valid port number (0 = ephemeral)");
  }
  const dataDir = get("AS_DATA_DIR", path.join(process.cwd(), "data"));

  return {
    port,
    issuer,
    resourceUrl,
    ownerPin: pin,
    jwtSecret,
    geminiClientId,
    geminiRedirectUri,
    allowedSubject,
    introspectionClientId,
    introspectionClientSecret,
    dataDir,
  };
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
  const authorizeLog = path.join(dataDir, "authorize.log");

  // clients.json is seeded from env at startup (manual registration only).
  const clients = {
    [settings.geminiClientId]: {
      client_id: settings.geminiClientId,
      redirect_uri: settings.geminiRedirectUri,
      public_client: true,
    },
  };
  saveJsonAtomic(clientsFile, clients);

  let codes = loadJson(codesFile, {}); // codeHash -> record
  let tokens = loadJson(tokensFile, { access: {}, refresh: {} }); // jti -> rec, hash -> rec
  const saveCodes = () => saveJsonAtomic(codesFile, codes);
  const saveTokens = () => saveJsonAtomic(tokensFile, tokens);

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

  function sendHtml(res, status, html, headers = {}) {
    const callbackOrigin = new URL(settings.geminiRedirectUri).origin;
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; form-action 'self' ${callbackOrigin}; frame-ancestors 'none'; base-uri 'none'`,
      "Referrer-Policy": "no-referrer",
      ...headers,
    });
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

  // --- Handlers ------------------------------------------------------------

  function discovery() {
    const base = settings.issuer;
    return {
      issuer: settings.issuer,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      revocation_endpoint: `${base}/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [SCOPE],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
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

  function validateAuthorizeParams(p) {
    if (!p.redirectUri || p.redirectUri !== settings.geminiRedirectUri) {
      return { error: "invalid_request", desc: "redirect_uri does not match the registered value", fatal: true };
    }
    if (p.responseType !== "code") return { error: "unsupported_response_type", desc: "response_type must be code" };
    if (!p.clientId || p.clientId !== settings.geminiClientId) {
      return { error: "invalid_client", desc: "unknown client_id" };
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

  function loginPage(p, message = "") {
    const hidden = (name, value) =>
      `<input type="hidden" name="${name}" value="${escapeHtml(value ?? "")}">`;
    const feedback = message ? `<p role="alert">${escapeHtml(message)}</p>` : "";
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>WinMCP — Authorize</title></head>
<body>
<h1>Authorize WinMCP access</h1>
<p>Gemini is requesting access to the WinMCP test resource with scope <code>${escapeHtml(SCOPE)}</code>. Only the owner may approve.</p>
${feedback}
<form method="post" action="/authorize">
${hidden("response_type", p.responseType)}
${hidden("client_id", p.clientId)}
${hidden("redirect_uri", p.redirectUri)}
${hidden("scope", p.scope)}
${hidden("state", p.state)}
${hidden("code_challenge", p.codeChallenge)}
${hidden("code_challenge_method", p.codeChallengeMethod)}
${hidden("resource", p.resource)}
<label>Owner PIN: <input type="password" name="pin" autocomplete="off" required></label><br>
<button type="submit" name="consent" value="approve">Approve</button>
<button type="submit" name="consent" value="deny" formnovalidate>Deny</button>
</form>
</body></html>`;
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
    return sendHtml(res, 200, loginPage(p));
  }

  async function handleAuthorizePost(req, res) {
    const timestamp = new Date().toISOString();
    let recorded = false;
    function record(result, redirectHost = null) {
      recorded = true;
      fs.appendFileSync(authorizeLog, `${JSON.stringify({ timestamp, result, redirect_host: redirectHost })}\n`, "utf8");
    }
    try {
      return await processAuthorizePost(req, res, record);
    } finally {
      if (!recorded) record("other_error");
    }
  }

  function sendConsentResult(req, res, callback, approved) {
    const headers = { Vary: "Accept" };
    const destination = callback.toString();
    const message = approved ? "已授权。请选择下方链接继续。" : "已拒绝授权。你可以返回 Gemini。";
    const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>WinMCP — 授权结果</title></head>
<body><h1>${message}</h1><p><strong><a href="${escapeHtml(destination)}">继续返回 Gemini</a></strong></p></body></html>`;
    if (/\btext\/html\b/i.test(req.headers.accept ?? "")) {
      return sendHtml(res, 200, html, headers);
    }
    return sendHtml(res, 302, html, { ...headers, Location: destination });
  }

  async function processAuthorizePost(req, res, record) {
    const ip = clientIp(req);
    let body;
    try {
      body = await readBody(req);
    } catch {
      record("other_error");
      return oauthError(res, 400, "invalid_request", "request body too large");
    }
    const f = new URLSearchParams(body);
    const p = authorizeParams(f);
    const err = validateAuthorizeParams(p);
    if (err) {
      if (err.fatal || !p.redirectUri) {
        record("other_error");
        return oauthError(res, 400, err.error, err.desc);
      }
      record("other_error", new URL(p.redirectUri).host);
      return redirectWithError(res, p.redirectUri, err.error, err.desc, p.state);
    }
    const consent = f.get("consent");
    if (consent === "deny") {
      const callback = new URL(p.redirectUri);
      callback.searchParams.set("error", "access_denied");
      callback.searchParams.set("error_description", "owner denied the request");
      if (p.state) callback.searchParams.set("state", p.state);
      record("denied", callback.host);
      return sendConsentResult(req, res, callback, false);
    }
    if (consent !== "approve") {
      record("other_error");
      return sendHtml(res, 400, loginPage(p, "Choose Approve or Deny."));
    }
    if (pinBlocked(ip)) {
      record("other_error");
      return sendHtml(res, 429, loginPage(p, "Too many attempts. Try again later or choose Deny."));
    }
    const pin = f.get("pin") ?? "";
    if (!safeEqual(pin, settings.ownerPin)) {
      pinFailed(ip);
      record("invalid_pin");
      return sendHtml(res, 400, loginPage(p, "Owner PIN is missing or incorrect. Try again."));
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
    const callback = new URL(p.redirectUri);
    callback.searchParams.set("code", code);
    if (p.state) callback.searchParams.set("state", p.state);
    record("code_issued", callback.host);
    return sendConsentResult(req, res, callback, true);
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
    const clientId = f.get("client_id");
    const resource = f.get("resource");
    if (clientId !== settings.geminiClientId || req.headers.authorization) {
      return oauthError(res, 400, "invalid_client", "a registered public client is required");
    }
    if (resource !== null && resource !== settings.resourceUrl) {
      return oauthError(res, 400, "invalid_target", "resource must equal the registered resource URL");
    }

    if (grantType === "authorization_code") {
      const code = f.get("code") ?? "";
      const redirectUri = f.get("redirect_uri") ?? "";
      const verifier = f.get("code_verifier") ?? "";
      const rec = codes[sha256Hex(code)];
      const now = Math.floor(Date.now() / 1000);
      if (!rec || rec.used || rec.exp <= now) {
        return oauthError(res, 400, "invalid_grant", "authorization code is invalid or expired");
      }
      if (rec.client_id !== clientId || rec.redirect_uri !== redirectUri) {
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
      if (rec.client_id !== clientId) {
        return oauthError(res, 400, "invalid_grant", "refresh token does not belong to this client");
      }
      // Rotate: invalidate the old refresh token and its access token pair.
      rec.revoked = true;
      if (tokens.access[rec.jti]) tokens.access[rec.jti].revoked = true;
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
      !basic && (f.get("client_id") ?? "") === settings.geminiClientId;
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
      const active = Boolean(rec) && !rec.revoked && p.exp > now;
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
    if (resolved?.kind === "refresh" && resolved.rec && f.get("token_type_hint") !== "access_token") {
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
        token_type: "refresh_token",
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
        return await handleAuthorizeGet(req, res, url);
      }
      if (req.method === "POST" && p === "/authorize") {
        return await handleAuthorizePost(req, res);
      }
      if (req.method === "POST" && p === "/token") {
        return await handleToken(req, res);
      }
      if (req.method === "POST" && p === "/revoke") {
        return await handleRevoke(req, res);
      }
      if (req.method === "POST" && p === "/introspect") {
        return await handleIntrospect(req, res);
      }
      if (req.method === "GET" && p === "/health") {
        return sendJson(res, 200, { status: "ok", service: "winmcp-oauth-as", issuer: settings.issuer });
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

const isMain = (() => {
  if (!process.argv[1]) return false;
  // import.meta.url is a URL pathname (/F:/... on Windows); convert both sides
  // to native filesystem paths before comparing, otherwise the server starts
  // and immediately exits as a no-op on Windows.
  try {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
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
    console.log(`winmcp-oauth-as listening on 127.0.0.1:${settings.port}`);
    console.log(`issuer: ${settings.issuer}`);
    console.log(`resource: ${settings.resourceUrl}`);
  });
}
