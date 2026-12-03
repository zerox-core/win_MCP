/**
 * The approval signing key has one source of truth.
 *
 * Deployments without APPROVAL_STATE_SECRET rely on the persisted approval.key.
 * Task owner keys and environment plans must derive from the same accessor, or
 * those features fail with INTERNAL_ERROR on an otherwise healthy install.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const projectDir = path.resolve(import.meta.dirname, "..");

function run(script, env) {
  return spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: projectDir,
    encoding: "utf8",
    env: { ...process.env, AUTH_MODE: "none", OWNER_USER_ID: "owner", LOG_LEVEL: "error", ...env },
  });
}

test("a task owner key resolves from the persisted key when no secret is configured", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "winmcp-owner-key-"));
  try {
    const script = "const m=await import('./dist/development/tasks/ownerKey.js');process.stdout.write(m.developmentOwnerKey('owner'));";
    const first = run(script, { APPROVAL_DATA_DIR: dataDir, APPROVAL_STATE_SECRET: "" });
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(path.join(dataDir, "approval.key")));

    // A second process must reuse the persisted key instead of regenerating one,
    // otherwise previously stored task records would stop resolving.
    const second = run(script, { APPROVAL_DATA_DIR: dataDir, APPROVAL_STATE_SECRET: "" });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.stdout, first.stdout);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a configured secret still takes precedence and must be long enough", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "winmcp-owner-key-env-"));
  try {
    const script = "const m=await import('./dist/development/tasks/ownerKey.js');process.stdout.write(m.developmentOwnerKey('owner'));";
    const configured = run(script, {
      APPROVAL_DATA_DIR: dataDir,
      APPROVAL_STATE_SECRET: "operator-configured-secret-0123456789abcdef",
    });
    assert.equal(configured.status, 0, configured.stderr);
    assert.match(configured.stdout, /^[0-9a-f]{64}$/);

    // With the env var set, no key file is needed to satisfy the derivation.
    await writeFile(path.join(dataDir, "approval.key"), "persisted-key-value-0123456789abcdef", "utf8");
    const withFile = run(script, {
      APPROVAL_DATA_DIR: dataDir,
      APPROVAL_STATE_SECRET: "operator-configured-secret-0123456789abcdef",
    });
    assert.equal(withFile.status, 0, withFile.stderr);
    assert.equal(withFile.stdout, configured.stdout, "configured secret must win over the key file");

    const tooShort = run(script, { APPROVAL_DATA_DIR: dataDir, APPROVAL_STATE_SECRET: "too-short" });
    assert.notEqual(tooShort.status, 0);
    assert.match(tooShort.stderr, /at least 32 bytes/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("environment plans derive from the same signing key", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "winmcp-plan-key-"));
  try {
    const script = "const p=await import('./dist/development/environment/planner.js');process.stdout.write(typeof p.PLAN_LIFETIME_MS);";
    const result = run(script, { APPROVAL_DATA_DIR: dataDir, APPROVAL_STATE_SECRET: "" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "number");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
