import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createServer,
  loadSettings,
  SCOPE,
} from "../auth-server-prod.mjs";

const REDIRECT_URI = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-prod-test-only";
const ISSUER = "https://mcp-oauth.example.com";
const RESOURCE = "https://mcp-oauth.example.com/mcp";

// A second Gemini account's connector gets its own client id and its own
// redirect URI. Both must be accepted by the same server instance.
const SECOND_CLIENT_ID = "gemini-second-client";
const SECOND_REDIRECT_URI = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-second";

const TEST = {
  AS_PORT: "0",
  AS_ISSUER: ISSUER,
  AS_RESOURCE_URL: RESOURCE,
  AS_OWNER_PIN: "test-pin-1234",
  AS_JWT_SECRET: "test-jwt-secret-that-is-long-enough-0123456789",
  AS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "winmcp-as-prod-test-")),
  AS_GEMINI_CLIENT_ID: "gemini-prod-test-client",
  AS_GEMINI_REDIRECT_URI: REDIRECT_URI,
  AS_GEMINI_CLIENTS: `${SECOND_CLIENT_ID}|${SECOND_REDIRECT_URI}`,
  AS_ALLOWED_SUBJECT: "owner",
  AS_INTROSPECTION_CLIENT_ID: "bridge-prod-introspect",
  AS_INTROSPECTION_CLIENT_SECRET: "bridge-prod-introspect-secret",
};

let base;
let server;

test.before(async () => {
  const settings = loadSettings(TEST);
  server = createServer(settings);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TEST.AS_DATA_DIR, { recursive: true, force: true });
});

// --- helpers ---------------------------------------------------------------

function pkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function basic(id, secret) {
  return `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
}

const INTROSPECT_AUTH = basic(TEST.AS_INTROSPECTION_CLIENT_ID, TEST.AS_INTROSPECTION_CLIENT_SECRET);

async function postForm(url, params, headers = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(params),
    redirect: "manual",
  });
}

function authorizeQuery({ scope = SCOPE, state = "s1" } = {}) {
  const p = pkce();
  return {
    params: new URLSearchParams({
      response_type: "code",
      client_id: TEST.AS_GEMINI_CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      scope,
      state,
      code_challenge: p.challenge,
      code_challenge_method: "S256",
      resource: RESOURCE,
    }),
    verifier: p.verifier,
  };
}

async function getCode({ scope = SCOPE, state = "s1", acceptHtml = false } = {}) {
  const { params, verifier } = authorizeQuery({ scope, state });
  const page = await fetch(`${base}/authorize?${params}`);
  assert.equal(page.status, 200, "authorize page should render");
  const headers = acceptHtml ? { Accept: "text/html" } : {};
  const res = await postForm(`${base}/authorize`, {
    response_type: "code",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope,
    state,
    code_challenge: params.get("code_challenge"),
    code_challenge_method: "S256",
    resource: RESOURCE,
    pin: TEST.AS_OWNER_PIN,
    consent: "approve",
  }, headers);
  return { res, verifier, state };
}

async function exchangeCode(code, verifier) {
  const res = await postForm(`${base}/token`, {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    code_verifier: verifier,
  });
  return res;
}

async function introspect(token, auth = INTROSPECT_AUTH) {
  const res = await postForm(
    `${base}/introspect`,
    { token },
    { Authorization: auth },
  );
  return { status: res.status, body: await res.json() };
}

function bridgeStyleChecks(body) {
  // Mirrors the checks the production bridge performs.
  const now = Math.floor(Date.now() / 1000);
  assert.equal(body.active, true);
  assert.equal(body.iss, ISSUER);
  assert.equal(body.sub, TEST.AS_ALLOWED_SUBJECT);
  assert.equal(body.client_id, TEST.AS_GEMINI_CLIENT_ID);
  assert.equal(body.aud, RESOURCE);
  assert.ok(body.exp > now, "exp must be in the future");
  assert.ok(String(body.scope).split(/\s+/).includes(SCOPE));
}

// --- tests -----------------------------------------------------------------

test("discovery metadata uses the production issuer/resource/scope, no registration_endpoint", async () => {
  for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
    const res = await fetch(`${base}${p}`);
    assert.equal(res.status, 200);
    const m = await res.json();
    assert.equal(m.issuer, ISSUER);
    assert.equal(m.authorization_endpoint, `${ISSUER}/authorize`);
    assert.equal(m.token_endpoint, `${ISSUER}/token`);
    assert.equal(m.revocation_endpoint, `${ISSUER}/revoke`);
    assert.equal(m.introspection_endpoint, `${ISSUER}/introspect`);
    assert.ok(!("registration_endpoint" in m), "registration is manual-only, must not be advertised");
    assert.deepEqual(m.response_types_supported, ["code"]);
    assert.deepEqual(m.grant_types_supported, ["authorization_code", "refresh_token"]);
    assert.deepEqual(m.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(m.scopes_supported, [SCOPE]);
    assert.deepEqual(m.token_endpoint_auth_methods_supported, ["none", "client_secret_basic"]);
    assert.deepEqual(m.revocation_endpoint_auth_methods_supported, ["client_secret_basic"]);
  }
});

test("loadSettings rejects a wildcard or non-HTTPS redirect URI", () => {
  assert.throws(
    () => loadSettings({ ...TEST, AS_GEMINI_REDIRECT_URI: "https://oauth-redirect.googleusercontent.com/r/*" }),
    /AS_GEMINI_REDIRECT_URI/,
  );
  assert.throws(
    () => loadSettings({ ...TEST, AS_GEMINI_REDIRECT_URI: "http://example.com/cb" }),
    /AS_GEMINI_REDIRECT_URI/,
  );
});

test("loadSettings rejects wrong issuer/resource shapes", () => {
  assert.throws(() => loadSettings({ ...TEST, AS_ISSUER: "https://mcp-oauth.example.com/" }), /AS_ISSUER/);
  assert.throws(() => loadSettings({ ...TEST, AS_RESOURCE_URL: "https://mcp-oauth.example.com/other" }), /AS_RESOURCE_URL/);
});

test("authorize rejects bad redirect_uri with 400 and never redirects elsewhere", async () => {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    redirect_uri: "https://evil.example.com/cb",
    scope: SCOPE,
    code_challenge: "x",
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const res = await fetch(`${base}/authorize?${q}`, { redirect: "manual" });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error, "invalid_request");
  assert.ok(!res.headers.get("location"));
});

test("authorize rejects missing PKCE and wrong client", async () => {
  const base_q = {
    response_type: "code",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    state: "s2",
    resource: RESOURCE,
  };
  const noPkce = await fetch(`${base}/authorize?${new URLSearchParams(base_q)}`, { redirect: "manual" });
  assert.equal(noPkce.status, 302);
  assert.equal(new URL(noPkce.headers.get("location")).searchParams.get("error"), "invalid_request");
  const wrongClient = await fetch(
    `${base}/authorize?${new URLSearchParams({ ...base_q, client_id: "nope", code_challenge: "x", code_challenge_method: "S256" })}`,
    { redirect: "manual" },
  );
  assert.equal(wrongClient.status, 302);
  assert.equal(new URL(wrongClient.headers.get("location")).searchParams.get("error"), "invalid_client");
});

test("authorize rejects wrong scope (mcp:ping is not enough)", async () => {
  const { params } = authorizeQuery({ scope: "mcp:ping" });
  const res = await fetch(`${base}/authorize?${params}`, { redirect: "manual" });
  assert.equal(res.status, 302);
  assert.equal(new URL(res.headers.get("location")).searchParams.get("error"), "invalid_scope");
});

test("authorize rejects wrong PIN by staying on the form with a visible error", async () => {
  const { params } = authorizeQuery({ state: "s3" });
  await fetch(`${base}/authorize?${params}`);
  const res = await postForm(`${base}/authorize`, {
    response_type: "code",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    state: "s3",
    code_challenge: params.get("code_challenge"),
    code_challenge_method: "S256",
    resource: RESOURCE,
    pin: "wrong-pin-0000",
    consent: "approve",
  });
  assert.equal(res.status, 200, "wrong PIN stays on the form, no redirect");
  assert.ok(!res.headers.get("location"));
  const html = await res.text();
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /role="alert">PIN 不正确，请重新输入。/);
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, /授权 Gemini 访问 WinMCP/);
  assert.match(html, /value="deny" formnovalidate/);
});

test("deny works without a PIN and redirects with access_denied", async () => {
  const { params } = authorizeQuery({ state: "s4" });
  await fetch(`${base}/authorize?${params}`);
  const res = await postForm(`${base}/authorize`, {
    response_type: "code",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    state: "s4",
    code_challenge: params.get("code_challenge"),
    code_challenge_method: "S256",
    resource: RESOURCE,
    consent: "deny",
  });
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("location"));
  assert.equal(loc.searchParams.get("error"), "access_denied");
});

test("happy path: authorize -> code -> token -> introspect passes bridge-style checks", async () => {
  const { res, verifier, state } = await getCode();
  assert.equal(res.status, 302, "non-HTML authorize POST should redirect");
  const loc = new URL(res.headers.get("location"));
  const code = loc.searchParams.get("code");
  assert.ok(code, "code must be issued");
  assert.equal(loc.searchParams.get("state"), "s1");
  assert.equal(state, "s1");
  const tok = await exchangeCode(code, verifier);
  assert.equal(tok.status, 200);
  const t = await tok.json();
  assert.equal(t.token_type, "Bearer");
  assert.equal(t.expires_in, 900);
  assert.equal(t.scope, SCOPE);
  assert.ok(t.access_token);
  assert.ok(t.refresh_token);
  const { status, body } = await introspect(t.access_token);
  assert.equal(status, 200);
  bridgeStyleChecks(body);
  assert.equal(body.token_type, "Bearer");
  assert.ok(body.jti);
});

test("browser authorize POST gets a confirmation page with a manual continue link", async () => {
  const { res, verifier } = await getCode({ acceptHtml: true, state: "s5" });
  assert.equal(res.status, 200, "HTML clients get the confirmation page, not a bare 302");
  const html = await res.text();
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /返回 Gemini/);
  assert.match(html, /http-equiv="refresh" content="2;url=/);
  assert.match(html, new RegExp(REDIRECT_URI.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(html, /code=/);
  // The code on the confirmation page must actually exchange.
  const code = html.match(/code=([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(code, "confirmation page must carry the code in its link");
  const exchanged = await exchangeCode(code, verifier);
  assert.equal(exchanged.status, 200, "code from the confirmation page must exchange");
});

test("authorize POST writes one audit line with no secrets", async () => {
  const logFile = path.join(TEST.AS_DATA_DIR, "authorize.log");
  const before = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
  await getCode({ state: "s6" });
  const after = fs.readFileSync(logFile, "utf8");
  assert.ok(after.length > before.length, "audit log must gain a line");
  const lines = after.trim().split("\n").slice(before.trim() ? before.trim().split("\n").length : 0);
  const last = JSON.parse(lines[lines.length - 1]);
  assert.equal(last.result, "code_issued");
  assert.equal(last.redirect_host, "oauth-redirect.googleusercontent.com");
  assert.ok(last.ts);
  assert.ok(!JSON.stringify(last).includes("test-pin"), "audit must never contain the PIN");
});

test("PKCE mismatch is rejected", async () => {
  const { res, state } = await getCode();
  assert.equal(state, "s1");
  const loc = new URL(res.headers.get("location"));
  const code = loc.searchParams.get("code");
  const bad = await exchangeCode(code, "totally-wrong-verifier");
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "invalid_grant");
});

test("authorization code reuse is rejected", async () => {
  const { res, verifier } = await getCode();
  const code = new URL(res.headers.get("location")).searchParams.get("code");
  const first = await exchangeCode(code, verifier);
  assert.equal(first.status, 200);
  const second = await exchangeCode(code, verifier);
  assert.equal(second.status, 400);
  assert.equal((await second.json()).error, "invalid_grant");
});

test("refresh rotates: old refresh token is dead, new tokens work", async () => {
  const { res, verifier } = await getCode();
  const code = new URL(res.headers.get("location")).searchParams.get("code");
  const first = await (await exchangeCode(code, verifier)).json();
  const rotatedRes = await postForm(`${base}/token`, {
    grant_type: "refresh_token",
    refresh_token: first.refresh_token,
    client_id: TEST.AS_GEMINI_CLIENT_ID,
  });
  assert.equal(rotatedRes.status, 200);
  const rotated = await rotatedRes.json();
  assert.ok(rotated.access_token !== first.access_token);
  assert.ok(rotated.refresh_token !== first.refresh_token);
  const reuse = await postForm(`${base}/token`, {
    grant_type: "refresh_token",
    refresh_token: first.refresh_token,
    client_id: TEST.AS_GEMINI_CLIENT_ID,
  });
  assert.equal(reuse.status, 400);
  assert.equal((await reuse.json()).error, "invalid_grant");
  const { body } = await introspect(rotated.access_token);
  bridgeStyleChecks(body);
  const { body: oldAccessBody } = await introspect(first.access_token);
  assert.equal(oldAccessBody.active, true);
});

test("revoke kills access + refresh tokens", async () => {
  const { res, verifier } = await getCode();
  const code = new URL(res.headers.get("location")).searchParams.get("code");
  const t = await (await exchangeCode(code, verifier)).json();
  const before = await introspect(t.access_token);
  assert.equal(before.body.active, true);
  const revokeRes = await postForm(
    `${base}/revoke`,
    { token: t.access_token, token_type_hint: "access_token", client_id: TEST.AS_GEMINI_CLIENT_ID },
  );
  assert.equal(revokeRes.status, 200);
  const afterAccess = await introspect(t.access_token);
  assert.equal(afterAccess.body.active, false);
  const refreshReuse = await postForm(`${base}/token`, {
    grant_type: "refresh_token",
    refresh_token: t.refresh_token,
    client_id: TEST.AS_GEMINI_CLIENT_ID,
  });
  assert.equal(refreshReuse.status, 400);
  const unknown = await postForm(
    `${base}/revoke`,
    { token: "does-not-exist", client_id: TEST.AS_GEMINI_CLIENT_ID },
  );
  assert.equal(unknown.status, 200);
});

test("introspect rejects wrong credentials", async () => {
  const { res, verifier } = await getCode();
  const code = new URL(res.headers.get("location")).searchParams.get("code");
  const t = await (await exchangeCode(code, verifier)).json();
  const bad = await introspect(t.access_token, basic("bridge-prod-introspect", "wrong-secret"));
  assert.equal(bad.status, 401);
  const none = await introspect(t.access_token, "");
  assert.equal(none.status, 401);
});

test("expired token introspects inactive", async () => {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    iss: ISSUER,
    sub: TEST.AS_ALLOWED_SUBJECT,
    aud: RESOURCE,
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    scope: SCOPE,
    exp: now - 60,
    iat: now - 960,
    jti: "expired-prod-test-jti",
  })).toString("base64url");
  const sig = crypto.createHmac("sha256", TEST.AS_JWT_SECRET).update(`${header}.${payload}`).digest("base64url");
  const { body } = await introspect(`${header}.${payload}.${sig}`);
  assert.equal(body.active, false);
});

test("unsupported grant type is rejected", async () => {
  const res = await postForm(`${base}/token`, {
    grant_type: "client_credentials",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "unsupported_grant_type");
});

test("health reports the production service name", async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.service, "winmcp-oauth-as-prod");
  assert.equal(body.issuer, ISSUER);
});

// --- multi-account ---------------------------------------------------------

test("second Gemini client completes the whole flow without client_id at the token endpoint", async () => {
  const { params, verifier } = authorizeQuery({ state: "second-client" });
  params.set("client_id", SECOND_CLIENT_ID);
  params.set("redirect_uri", SECOND_REDIRECT_URI);

  const page = await fetch(`${base}/authorize?${params}`, { redirect: "manual" });
  assert.equal(page.status, 200, "second client must get the consent page");

  const approval = await postForm(`${base}/authorize`, {
    ...Object.fromEntries(params),
    pin: TEST.AS_OWNER_PIN,
    consent: "approve",
  });
  assert.equal(approval.status, 302);
  const code = new URL(approval.headers.get("location")).searchParams.get("code");
  assert.ok(code, "second client must receive a code");

  // A public client may omit client_id; the code record decides whose it is.
  const token = await postForm(`${base}/token`, {
    grant_type: "authorization_code",
    code,
    redirect_uri: SECOND_REDIRECT_URI,
    code_verifier: verifier,
  });
  assert.equal(token.status, 200);
  const issued = await token.json();
  assert.ok(issued.access_token);

  const { body } = await introspect(issued.access_token);
  assert.equal(body.active, true);
  assert.equal(body.client_id, SECOND_CLIENT_ID);
  assert.equal(body.sub, TEST.AS_ALLOWED_SUBJECT);
});

test("a redirect URI registered to another client is rejected fatally, without redirecting", async () => {
  // First client's id paired with the second client's callback.
  const { params } = authorizeQuery({ state: "cross-client" });
  params.set("redirect_uri", SECOND_REDIRECT_URI);

  const res = await fetch(`${base}/authorize?${params}`, { redirect: "manual" });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "invalid_request");
  assert.equal(res.headers.get("location"), null, "must never redirect to an unregistered URI");
});

test("an unregistered client id is rejected", async () => {
  const { params } = authorizeQuery({ state: "unknown-client" });
  params.set("client_id", "not-a-registered-client");

  const res = await fetch(`${base}/authorize?${params}`, { redirect: "manual" });
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("location"));
  assert.equal(loc.searchParams.get("error"), "invalid_client");
});
