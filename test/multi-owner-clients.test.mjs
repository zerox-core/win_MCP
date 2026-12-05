/**
 * Ownership belongs to the user, not to one credential.
 *
 * One person may reach this machine from several agents at once. Before this,
 * only the single OWNER_CLIENT_ID got owner-only tools, so the same user had
 * different capabilities depending on which client they spoke through — a second
 * agent was told OWNER_REQUIRED for tools the user obviously owns.
 *
 * The boundary these assertions protect is twofold: every configured owner id is
 * equally owner, and nothing else becomes owner. The impersonation case matters
 * most: a non-owner that merely *claims* the owner name must not be upgraded.
 *
 * One fixture for the whole file on purpose. Each fixture boots a real server and
 * every one of them competes for ports with the rest of the suite; four of them
 * here starved concurrently-running files into "server did not become ready",
 * which is a property of the harness, not of the code under test.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startMcpFixture } from "./helpers/mcp-http-fixture.mjs";

const sharedToken = "synthetic-shared-transport-token";

/** Call an owner-only tool as `key`, optionally claiming the owner name. */
async function callTool(fixture, key, identity, tool, args = {}) {
  const response = await fetch(`${fixture.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`,
      ...(identity ? { "x-test-user": identity } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  });
  const text = await response.text();
  const payload = JSON.parse(
    text.split(/\r?\n/).find((line) => line.startsWith("data:"))?.slice(5) ?? text,
  );
  return payload?.result?.content?.[0]?.text ?? JSON.stringify(payload);
}

const isOwnerAnswer = (body) => !/OWNER_REQUIRED|Authentication required/.test(body);

test("every configured owner id is equally the owner, and nothing else is", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "winmcp-multi-owner-"));
  const workdir = path.join(root, "work");
  await mkdir(workdir, { recursive: true });

  // Seed the paired clients BEFORE the server starts: ownership is resolved at
  // boot from these ids, so the order matters or the test would exercise the
  // unconfigured path instead of the one under test.
  const { ClientRegistry } = await import("../dist/security/clientPairing.js");
  const registry = new ClientRegistry(path.join(root, "approvals"));
  const alpha = registry.create("owner-alpha");
  const beta = registry.create("owner-beta");
  const stranger = registry.create("not-an-owner");

  let fixture;
  t.after(async () => {
    await fixture?.stop();
    await rm(root, { recursive: true, force: true });
  });
  fixture = await startMcpFixture({
    approvalDataDir: path.join(root, "approvals"),
    allowedDirs: workdir,
    ownerDefaultDirs: workdir,
    env: {
      AUTH_MODE: "header",
      AUTH_PIN: "",
      MCP_AUTH_TOKEN: sharedToken,
      OWNER_COMMAND_POLICY: "approval",
      // Two ids: the whole point of this change.
      OWNER_CLIENT_IDS: [alpha.client.id, beta.client.id].join(","),
      LOG_DIR: path.join(root, "logs"),
    },
  });

  const ownerTool = "list_development_tasks";

  // Both configured owners get owner-only tools. Before this change only the one
  // client that happened to be OWNER_CLIENT_ID would.
  for (const [label, client] of [["alpha", alpha], ["beta", beta]]) {
    const body = await callTool(fixture, client.clientKey, "owner", ownerTool);
    assert.ok(isOwnerAnswer(body), `${label} is a configured owner but was refused: ${body.slice(0, 160)}`);
  }

  // An unlisted client claiming the owner name is rejected outright: the claim is
  // dropped rather than downgraded, so it cannot reach owner tools.
  const impostor = await callTool(fixture, stranger.clientKey, "owner", ownerTool);
  assert.ok(
    !isOwnerAnswer(impostor),
    `an unlisted client gained owner access by claiming the name: ${impostor.slice(0, 160)}`,
  );

  // ...but that same client still works normally under its own identity. Being
  // outside the owner set must not break ordinary tool use.
  const guest = await callTool(fixture, stranger.clientKey, "guest", "ping", { message: "hi" });
  assert.match(guest, /pong/, `non-owner lost ordinary access: ${guest.slice(0, 160)}`);

  // The shared transport token authenticates without identifying a client, so it
  // is not an owner either.
  const shared = await callTool(fixture, sharedToken, "owner", ownerTool);
  assert.ok(
    !isOwnerAnswer(shared),
    `the shared token was treated as an owner: ${shared.slice(0, 160)}`,
  );
});
