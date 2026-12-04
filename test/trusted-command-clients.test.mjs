/**
 * A trusted client may run one of the allowlisted commands without an approval
 * card, and nothing else.
 *
 * The property under test is the boundary, not the feature: widening owner would
 * have given this client every owner-only capability, so the allowlist has to
 * refuse everything it does not name. Each "denied" case below is a real way a
 * looser implementation would have leaked authority.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startMcpFixture } from "./helpers/mcp-http-fixture.mjs";

const sharedToken = "synthetic-shared-transport-token";

/** Run one command as a specific credential and report the tool outcome. */
async function run(fixture, key, identity, command, workdir) {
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
      params: { name: "execute_command", arguments: { command, workdir } },
    }),
  });
  const text = await response.text();
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) return JSON.parse(line.slice(5).trim());
  }
  return JSON.parse(text);
}

/**
 * A fixture whose guest client id is known to the server at boot.
 *
 * `startMcpFixture` seeds both clients before spawning, so the guest id exists
 * by the time we can read it; the server is restarted here with that id in
 * TRUSTED_COMMAND_CLIENTS. Written as its own helper because getting the order
 * wrong silently tests the untrusted path instead.
 */
async function withAllowlistedGuest(t, allowlist) {
  const root = await mkdtemp(path.join(os.tmpdir(), "winmcp-trusted-"));
  const workdir = path.join(root, "work");
  await mkdir(workdir, { recursive: true });
  const { ClientRegistry } = await import("../dist/security/clientPairing.js");
  const registry = new ClientRegistry(path.join(root, "approvals"));
  const guest = registry.create("trusted-guest");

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
      MCP_AUTH_TOKEN: sharedToken,
      OWNER_COMMAND_POLICY: "approval",
      TRUSTED_COMMAND_CLIENTS: guest.client.id,
      TRUSTED_COMMAND_ALLOWLIST: allowlist,
      LOG_DIR: path.join(root, "logs"),
    },
  });
  return { fixture, workdir, guestKey: guest.clientKey, guestId: guest.client.id };
}

test("an allowlisted command runs for the trusted client with no approval card", async (t) => {
  const { fixture, workdir, guestKey } = await withAllowlistedGuest(t, "npm --version");
  const payload = await run(fixture, guestKey, "trusted-guest", "npm --version", workdir);
  const text = payload?.result?.content?.[0]?.text ?? "";
  assert.ok(!/CLIENT_ELICITATION_UNSUPPORTED/.test(text), `unexpected approval demand: ${text}`);
  assert.match(text, /exitCode/, `expected a command result, got: ${text}`);
});

test("a command outside the allowlist still demands approval", async (t) => {
  const { fixture, workdir, guestKey } = await withAllowlistedGuest(t, "npm --version");
  const payload = await run(fixture, guestKey, "trusted-guest", "echo hi", workdir);
  const text = payload?.result?.content?.[0]?.text ?? "";
  assert.match(
    text,
    /CLIENT_ELICITATION_UNSUPPORTED|APPROVAL_REQUIRED/,
    `an unlisted command must not run: ${text}`,
  );
});

test("the shared token is not trusted even when it is authenticated", async (t) => {
  const { fixture, workdir } = await withAllowlistedGuest(t, "npm --version");
  // Shared-key callers carry no paired client id, so the trusted branch must not
  // apply — otherwise the allowlist would leak to every configured client.
  const payload = await run(fixture, sharedToken, "trusted-guest", "npm --version", workdir);
  const text = payload?.result?.content?.[0]?.text ?? "";
  assert.match(
    text,
    /CLIENT_ELICITATION_UNSUPPORTED|APPROVAL_REQUIRED/,
    `shared token must not skip approval: ${text}`,
  );
});

test("allowlist matching is exact, not by executable name", async (t) => {
  const { fixture, workdir, guestKey } = await withAllowlistedGuest(t, "npm --version");
  // `npm --version` is allowlisted; a variant or a different npm invocation is not. A
  // prefix or executable-name rule would wave both of these through.
  for (const command of ["npm --version extra", "npm run nonexistent-script"]) {
    const payload = await run(fixture, guestKey, "trusted-guest", command, workdir);
    const text = payload?.result?.content?.[0]?.text ?? "";
    assert.match(
      text,
      /CLIENT_ELICITATION_UNSUPPORTED|APPROVAL_REQUIRED/,
      `"${command}" must not inherit the allowlist entry: ${text}`,
    );
  }
});

test("a trusted client is still not the owner for owner-only tools", async (t) => {
  const { fixture, guestKey } = await withAllowlistedGuest(t, "npm --version");
  const response = await fetch(`${fixture.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${guestKey}`,
      "x-test-user": "trusted-guest",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_development_tasks", arguments: {} },
    }),
  });
  const text = await response.text();
  const payload = JSON.parse(
    text.split(/\r?\n/).find((line) => line.startsWith("data:"))?.slice(5) ?? text,
  );
  const body = payload?.result?.content?.[0]?.text ?? "";
  assert.match(body, /OWNER_REQUIRED/, `trusted client must not gain owner tools: ${body}`);
});
