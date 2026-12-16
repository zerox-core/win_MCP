import assert from "node:assert/strict";
import test from "node:test";
import { runShellCommand } from "../dist/tools/processRunner.js";

const options = { cwd: process.cwd(), timeoutMs: 500, maxOutputBytes: 1024 };

test("an inherited Windows output pipe cannot block a timed out command", {
  skip: process.platform !== "win32",
}, async () => {
  const result = await runShellCommand(
    'start "" /b node -e "setTimeout(()=>{},4500)" & echo done', options);
  assert.match(result.stdout, /done/);
  assert.equal(result.timedOut, true);
  assert.equal(result.truncated, true);
  assert.ok(result.durationMs < 3500, String(result.durationMs));
});

test("timeout stops a running command and preserves normal output afterwards", async () => {
  const result = await runShellCommand('node -e "setTimeout(()=>{},5000)"', options);
  assert.equal(result.timedOut, true);
  assert.equal(result.killed, true);
  assert.ok(result.durationMs < 3500);
  const next = await runShellCommand("echo ready", { ...options, timeoutMs: 3000 });
  assert.equal(next.exitCode, 0);
  assert.equal(next.stdout.trim(), "ready");
  assert.equal(next.truncated, false);
});
