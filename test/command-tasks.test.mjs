import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";

process.env.AUTH_MODE = "pin";
process.env.AUTH_PIN = "test-pin-12345678";
process.env.APPROVAL_STATE_SECRET = "00112233445566778899aabbccddeeff";

const { BackgroundCommandManager } = await import("../dist/tools/commandTasks.js");

test("fast background command completes within initialWaitMs and returns output", async () => {
  const manager = new BackgroundCommandManager();
  try {
    const snap = await manager.start({
      userId: "owner",
      command: "echo hello-fast",
      workdir: os.tmpdir(),
      timeoutMs: 10_000,
      initialWaitMs: 5_000,
    });
    assert.equal(snap.status, "completed");
    assert.equal(snap.exitCode, 0);
    assert.match(snap.stdout, /hello-fast/);
    assert.ok(snap.stdoutCursor > 0);
  } finally {
    await manager.shutdownAll();
  }
});

test("long-running command returns running taskId and poll wakes on completion with incremental cursors", async () => {
  const manager = new BackgroundCommandManager();
  try {
    const cmd = `node -e "console.log('step1'); setTimeout(() => { console.log('step2'); }, 400);"`;
    const initial = await manager.start({
      userId: "owner",
      command: cmd,
      workdir: os.tmpdir(),
      timeoutMs: 10_000,
      initialWaitMs: 120,
    });
    assert.equal(initial.status, "running");
    assert.ok(initial.taskId);

    const polled = await manager.poll({
      userId: "owner",
      taskId: initial.taskId,
      stdoutCursor: initial.stdoutCursor,
      stderrCursor: initial.stderrCursor,
      waitMs: 5_000,
    });
    assert.ok(polled);
    assert.equal(polled.status, "completed");
    assert.equal(polled.exitCode, 0);
    const full = initial.stdout + polled.stdout;
    assert.match(full, /step1/);
    assert.match(full, /step2/);

    // Subsequent poll with latest cursor returns empty delta
    const emptyDelta = await manager.poll({
      userId: "owner",
      taskId: initial.taskId,
      stdoutCursor: polled.stdoutCursor,
      stderrCursor: polled.stderrCursor,
      waitMs: 100,
    });
    assert.equal(emptyDelta.stdout, "");

    // User isolation: another user cannot poll or list this task
    assert.equal(await manager.poll({ userId: "other-user", taskId: initial.taskId, waitMs: 0 }), null);
    assert.equal(manager.list("other-user").length, 0);
    assert.equal(manager.list("owner").length, 1);
  } finally {
    await manager.shutdownAll();
  }
});

test("stop terminates a running background command cleanly", async () => {
  const manager = new BackgroundCommandManager();
  try {
    const cmd = `node -e "setInterval(() => {}, 1000)"`;
    const started = await manager.start({
      userId: "owner",
      command: cmd,
      workdir: os.tmpdir(),
      timeoutMs: 30_000,
      initialWaitMs: 50,
    });
    assert.equal(started.status, "running");

    const stopped = await manager.stop({ userId: "owner", taskId: started.taskId });
    assert.ok(stopped);
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.killed, true);
  } finally {
    await manager.shutdownAll();
  }
});
