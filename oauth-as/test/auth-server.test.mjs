import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createServer, loadSettings } from "../auth-server.mjs";

const GEMINI_REDIRECT_URI = "https://client.example.com/callback";
const TEST = {
  AS_PORT: "0",
  AS_ISSUER: "https://mcp-test.example.com",
  AS_RESOURCE_URL: "https://mcp-test.example.com/mcp",
  AS_OWNER_PIN: "test-pin-1234",
  AS_JWT_SECRET: "test-jwt-secret-that-is-long-enough-0123456789",
  AS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "winmcp-as-test-")),
  AS_GEMINI_CLIENT_ID: "gemini-test-client",
  AS_GEMINI_REDIRECT_URI: GEMINI_REDIRECT_URI,
  AS_ALLOWED_SUBJECT: "owner",
  AS_INTROSPECTION_CLIENT_ID: "bridge-introspect",
  AS_INTROSPECTION_CLIENT_SECRET: "bridge-introspect-secret",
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

async function getCode({ verifier, challenge, scope = "mcp:ping", state = "s1" } = {}) {
  const p = pkce();
  const v = verifier ?? p.verifier;
  const c = challenge ?? p.challenge;
  const q = new URLSearchParams({
    response_type: "code",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    redirect_uri: GEMINI_REDIRECT_URI,
    scope,
    state,
    code_challenge: c,
    code_challenge_method: "S256",
    resource: TEST.AS_RESOURCE_URL,
  });
  const page = await fetch(`${base}/authorize?${q}`);
  assert.equal(page.status, 200, "authorize page should render");
  const res = await postForm(`${base}/authorize`, {
    response_type: "code",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    redirect_uri: GEMINI_REDIRECT_URI,
    scope,
    state,
    code_challenge: c,
    code_challenge_method: "S256",
    resource: TEST.AS_RESOURCE_URL,
    pin: TEST.AS_OWNER_PIN,
    consent: "approve",
  });
  assert.equal(res.status, 302, "authorize POST should redirect");
  const loc = new URL(res.headers.get("location"));
  return { code: loc.searchParams.get("code"), state: loc.searchParams.get("state"), verifier: v };
}

async function exchangeCode(code, verifier) {
  const res = await postForm(`${base}/token`, {
    grant_type: "authorization_code",
    code,
    redirect_uri: GEMINI_REDIRECT_URI,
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
  // Mirrors the checks the oauth-bridge resource server performs.
  const now = Math.floor(Date.now() / 1000);
  assert.equal(body.active, true);
  assert.equal(body.iss, TEST.AS_ISSUER);
  assert.equal(body.sub, TEST.AS_ALLOWED_SUBJECT);
  assert.equal(body.client_id, TEST.AS_GEMINI_CLIENT_ID);
  assert.equal(body.aud, TEST.AS_RESOURCE_URL);
  assert.ok(body.exp > now, "exp must be in the future");
  assert.ok(String(body.scope).split(/\s+/).includes("mcp:ping"));
}

// --- tests -----------------------------------------------------------------

test("CLI exits with a configuration error instead of silently doing nothing", () => {
  const cli = fileURLToPath(new URL("../auth-server.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli], {
    env: { ...process.env, ...TEST, AS_OWNER_PIN: "" },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /config error: AS_OWNER_PIN is required/);
});

test("discovery metadata has all required fields, no registration_endpoint", async () => {
  for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
    const res = await fetch(`${base}${p}`);
    assert.equal(res.status, 200);
    const m = await res.json();
    assert.equal(m.issuer, TEST.AS_ISSUER);
    assert.equal(m.authorization_endpoint, `${TEST.AS_ISSUER}/authorize`);
    assert.equal(m.token_endpoint, `${TEST.AS_ISSUER}/token`);
    assert.equal(m.revocation_endpoint, `${TEST.AS_ISSUER}/revoke`);
    assert.ok(!('introspection_endpoint' in m), 'loopback introspection must stay private');
    assert.ok(!("registration_endpoint" in m), "registration is manual-only, must not be advertised");
    assert.deepEqual(m.response_types_supported, ["code"]);
    assert.deepEqual(m.grant_types_supported, ["authorization_code", "refresh_token"]);
    assert.deepEqual(m.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(m.scopes_supported, ["mcp:ping"]);
    assert.deepEqual(m.token_endpoint_auth_methods_supported, ["none"]);
    assert.deepEqual(m.revocation_endpoint_auth_methods_supported, ["none", "client_secret_basic"]);
  }
});

test("authorize rejects bad redirect_uri with 400 and never redirects elsewhere", async () => {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    redirect_uri: "https://evil.example.com/cb",
    scope: "mcp:ping",
    code_challenge: "x",
    code_challenge_method: "S256",
    resource: TEST.AS_RESOURCE_URL,
  });
  const res = await fetch(`${base}/authorize?${q}`, { redirect: "manual" });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error, "invalid_request");
  assert.ok(!res.headers.get("location"));
  q.set("client_id", "unregistered");
  const wrongBoth = await fetch(`${base}/authorize?${q}`, { redirect: "manual" });
  assert.equal(wrongBoth.status, 400);
  assert.equal(wrongBoth.headers.get("location"), null);
});

test("authorize rejects missing PKCE and wrong client", async () => {
  const base_q = {
    response_type: "code",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    redirect_uri: GEMINI_REDIRECT_URI,
    scope: "mcp:ping",
    state: "s2",
    resource: TEST.AS_RESOURCE_URL,
  };
  // No PKCE at all -> redirect back with error.
  const noPkce = await fetch(`${base}/authorize?${new URLSearchParams(base_q)}`, { redirect: "manual" });
  assert.equal(noPkce.status, 302);
  assert.equal(new URL(noPkce.headers.get("location")).searchParams.get("error"), "invalid_request");
  // Wrong client -> invalid_client error redirect.
  const wrongClient = await fetch(
    `${base}/authorize?${new URLSearchParams({ ...base_q, client_id: "nope", code_challenge: "x", code_challenge_method: "S256" })}`,
    { redirect: "manual" },
  );
  assert.equal(wrongClient.status, 302);
  assert.equal(new URL(wrongClient.headers.get("location")).searchParams.get("error"), "invalid_client");
});

test("authorize rejects wrong PIN", async () => {
  const p = pkce();
  const q = new URLSearchParams({
    response_type: "code",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    redirect_uri: GEMINI_REDIRECT_URI,
    scope: "mcp:ping",
    state: "s3",
    code_challenge: p.challenge,
    code_challenge_method: "S256",
    resource: TEST.AS_RESOURCE_URL,
  });
  const page = await fetch(`${base}/authorize?${q}`);
  const markup = await page.text();
  assert.match(markup, /<form method="post" action="\/authorize">/);
  assert.match(markup, /name="pin"[^>]+required/);
  assert.match(markup, /<button type="submit" name="consent" value="approve">/);
  assert.match(markup, /<button type="submit" name="consent" value="deny" formnovalidate>/);
  const res = await postForm(`${base}/authorize`, {
    response_type: "code",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    redirect_uri: GEMINI_REDIRECT_URI,
    scope: "mcp:ping",
    state: "s3",
    code_challenge: p.challenge,
    code_challenge_method: "S256",
    resource: TEST.AS_RESOURCE_URL,
    pin: "wrong-pin-0000",
    consent: "approve",
  });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("location"), null);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const errorPage = await res.text();
  assert.match(errorPage, /role="alert">Owner PIN is missing or incorrect/);
  assert.match(errorPage, /name="state" value="s3"/);
  assert.doesNotMatch(errorPage, /wrong-pin-0000/);
});

test("deny redirects without a PIN and never issues an authorization code", async () => {
  const res = await postForm(`${base}/authorize`, {
    response_type: "code",
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    redirect_uri: GEMINI_REDIRECT_URI,
    scope: "mcp:ping",
    state: "deny-state",
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
    resource: TEST.AS_RESOURCE_URL,
    consent: "deny",
  });
  assert.equal(res.status, 302);
  const callback = new URL(res.headers.get("location"));
  assert.equal(callback.searchParams.get("error"), "access_denied");
  assert.equal(callback.searchParams.get("state"), "deny-state");
  assert.equal(callback.searchParams.get("code"), null);
});

test("happy path: authorize -> code -> token -> introspect passes bridge-style checks", async () => {
  const { code, verifier, state } = await getCode();
  assert.ok(code, "code must be issued");
  assert.equal(state, "s1");
  const tok = await exchangeCode(code, verifier);
  assert.equal(tok.status, 200);
  const t = await tok.json();
  assert.equal(t.token_type, "Bearer");
  assert.equal(t.expires_in, 900);
  assert.equal(t.scope, "mcp:ping");
  assert.ok(t.access_token);
  assert.ok(t.refresh_token);
  const { status, body } = await introspect(t.access_token);
  assert.equal(status, 200);
  bridgeStyleChecks(body);
  assert.equal(body.token_type, "Bearer");
  assert.ok(body.jti);
  const hinted = await postForm(`${base}/introspect`, {
    token: t.refresh_token, token_type_hint: "access_token",
  }, { Authorization: INTROSPECT_AUTH });
  assert.deepEqual(await hinted.json(), { active: false });
  assert.equal((await introspect(t.refresh_token)).body.token_type, "refresh_token");
});

test("PKCE mismatch is rejected", async () => {
  const { code } = await getCode();
  const res = await exchangeCode(code, "totally-wrong-verifier");
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "invalid_grant");
});

test("authorization code reuse is rejected", async () => {
  const { code, verifier } = await getCode();
  const first = await exchangeCode(code, verifier);
  assert.equal(first.status, 200);
  const second = await exchangeCode(code, verifier);
  assert.equal(second.status, 400);
  assert.equal((await second.json()).error, "invalid_grant");
});

test("refresh rotates: old refresh token is dead, new tokens work", async () => {
  const { code, verifier } = await getCode();
  const first = await (await exchangeCode(code, verifier)).json();
  const res = await postForm(`${base}/token`, {
    grant_type: "refresh_token",
    refresh_token: first.refresh_token,
    client_id: TEST.AS_GEMINI_CLIENT_ID,
  });
  assert.equal(res.status, 200);
  const rotated = await res.json();
  assert.ok(rotated.access_token !== first.access_token);
  assert.ok(rotated.refresh_token !== first.refresh_token);
  // Old refresh token must now fail.
  const reuse = await postForm(`${base}/token`, {
    grant_type: "refresh_token",
    refresh_token: first.refresh_token,
    client_id: TEST.AS_GEMINI_CLIENT_ID,
  });
  assert.equal(reuse.status, 400);
  assert.equal((await reuse.json()).error, "invalid_grant");
  // New access token introspects fine.
  const { body } = await introspect(rotated.access_token);
  bridgeStyleChecks(body);
});

test("revoke kills access + refresh tokens", async () => {
  const { code, verifier } = await getCode();
  const t = await (await exchangeCode(code, verifier)).json();
  const before = await introspect(t.access_token);
  assert.equal(before.body.active, true);
  const res = await postForm(
    `${base}/revoke`,
    { token: t.access_token, token_type_hint: "access_token", client_id: TEST.AS_GEMINI_CLIENT_ID },
  );
  assert.equal(res.status, 200);
  const afterAccess = await introspect(t.access_token);
  assert.equal(afterAccess.body.active, false);
  // Paired refresh token must be dead too.
  const refreshReuse = await postForm(`${base}/token`, {
    grant_type: "refresh_token",
    refresh_token: t.refresh_token,
    client_id: TEST.AS_GEMINI_CLIENT_ID,
  });
  assert.equal(refreshReuse.status, 400);
  // Revoking an unknown token still returns 200 (RFC 7009).
  const unknown = await postForm(
    `${base}/revoke`,
    { token: "does-not-exist", client_id: TEST.AS_GEMINI_CLIENT_ID },
  );
  assert.equal(unknown.status, 200);
});

test("introspect rejects wrong credentials", async () => {
  const { code, verifier } = await getCode();
  const t = await (await exchangeCode(code, verifier)).json();
  const bad = await introspect(t.access_token, basic("bridge-introspect", "wrong-secret"));
  assert.equal(bad.status, 401);
  const none = await introspect(t.access_token, "");
  assert.equal(none.status, 401);
});

test("expired token introspects inactive", async () => {
  // Craft an expired JWT signed with the test secret.
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    iss: TEST.AS_ISSUER,
    sub: TEST.AS_ALLOWED_SUBJECT,
    aud: TEST.AS_RESOURCE_URL,
    client_id: TEST.AS_GEMINI_CLIENT_ID,
    scope: "mcp:ping",
    exp: now - 60,
    iat: now - 960,
    jti: "expired-test-jti",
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
