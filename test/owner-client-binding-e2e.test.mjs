import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startMcpFixture } from "./helpers/mcp-http-fixture.mjs";
import { pairClient } from "./support/clientKey.mjs";

const sharedToken = "synthetic-shared-transport-token";
const callPing = { name: "ping", arguments: {} };
const taskList = { name: "list_development_tasks", arguments: {} };

async function withFixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "winmcp-owner-binding-"));
  const workspaces = [path.join(root, "one"), path.join(root, "two")];
  await Promise.all(workspaces.map((dir) => mkdir(dir)));
  let fixture;
  t.after(async () => {
    await fixture?.stop();
    await rm(root, { recursive: true, force: true });
  });
  fixture = await startMcpFixture({
    approvalDataDir: path.join(root, "approvals"),
    allowedDirs: workspaces.join(","),
    bindOwner: options.bindOwner,
    env: {
      AUTH_MODE: options.mode ?? "header",
      AUTH_PIN: options.pin ?? "",
      AUTH_USER_QUERY_PARAM: "identity",
      OWNER_COMMAND_POLICY: "approval",
      MCP_AUTH_TOKEN: sharedToken,
      LOG_DIR: path.join(root, "logs"),
    },
  });
  return { fixture, workspaces };
}

const ownerList = (fixture, key) => fixture.rpc("tools/call", taskList, true, "owner", key);
const isOwnerList = (result) => result.structuredContent?.ok === true && Array.isArray(result.structuredContent.tasks);

function admin(fixture, key, pathSuffix = "/clients", body) {
  return fetch(`${fixture.baseUrl}${pathSuffix}`, {
    method: body ? "POST" : "GET",
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

test("unbound installation can pair but cannot claim owner", async (t) => {
  const { fixture } = await withFixture(t, { bindOwner: false });
  const fresh = await pairClient(fixture.baseUrl, fixture.output, "owner");
  assert.equal((await ownerList(fixture, fresh.clientKey)).isError, true);
  const ping = await fixture.rpc("tools/call", callPing, true, "regular-client", fresh.clientKey);
  assert.match(ping.content[0].text, /^pong/);
  assert.equal((await admin(fixture, fresh.clientKey)).status, 403);
});

test("bound owner covers all authorized roots; other credentials cannot use its identity or manage keys", async (t) => {
  const { fixture } = await withFixture(t);
  assert.ok(isOwnerList(await ownerList(fixture, fixture.clientKey)));
  const directories = await fixture.callModern("list_allowed_directories", {});
  assert.equal(directories.structuredContent.count, 2);
  for (const key of [fixture.guestKey, sharedToken]) {
    assert.equal((await ownerList(fixture, key)).isError, true);
    assert.match((await fixture.rpc("tools/call", callPing, true, "guest", key)).content[0].text, /^pong/);
    assert.equal((await admin(fixture, key)).status, 403);
    assert.equal((await admin(fixture, key, "/clients/revoke", { id: fixture.clientId })).status, 403);
  }
  const queryClaim = await fetch(`${fixture.baseUrl}/mcp?identity=owner`, {
    method: "POST",
    headers: { Authorization: `Bearer ${fixture.guestKey}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: taskList }),
  });
  assert.match(await queryClaim.text(), /Authentication required/i);
  assert.equal((await admin(fixture, fixture.clientKey)).status, 200);
  assert.equal((await admin(fixture, fixture.clientKey, "/clients/revoke", { id: fixture.clientId })).status, 200);
  assert.equal((await admin(fixture, fixture.clientKey)).status, 403);
  const health = await (await fetch(`${fixture.baseUrl}/health`, { headers: fixture.authHeaders })).json();
  assert.equal(health.status, "ok");
  assert.equal(health.clientPairing, undefined);
  const unauth = await fetch(`${fixture.baseUrl}/mcp`, {
    method: "POST",
    headers: { ...fixture.authHeaders, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(unauth.status, 401);
});

test("bound client still requires PIN when PIN mode is configured", async (t) => {
  const pin = "synthetic-owner-pin-0123";
  const { fixture } = await withFixture(t, { mode: "pin", pin });
  assert.equal((await ownerList(fixture, fixture.clientKey)).isError, true);
  assert.equal((await admin(fixture, fixture.clientKey)).status, 403);
  assert.equal((await fixture.callModern("auth", { pin })).isError, undefined);
  assert.ok(isOwnerList(await ownerList(fixture, fixture.clientKey)));
  assert.equal((await admin(fixture, fixture.clientKey)).status, 200);
  assert.equal((await ownerList(fixture, fixture.guestKey)).isError, true);
});
