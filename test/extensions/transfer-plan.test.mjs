import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startMcpFixture } from "../helpers/mcp-http-fixture.mjs";

test("owner upload planning follows the runtime configuration without file access", async () => {
  process.env.AUTH_MODE = "pin";
  process.env.WINMCP_TRANSFER_PLAN = "1";
  process.env.AUTH_PIN = "test-pin-12345678";
  process.env.BINARY_ARTIFACT_UPLOAD_MAX_BYTES = "1048576";
  process.env.BINARY_ARTIFACT_CHUNK_BYTES = "524288";
  const { COMMUNITY_EXTENSIONS } = await import("../../dist/extensions/registry.js");
  const tool = COMMUNITY_EXTENSIONS.find(x => x.id === "transfer-plan").tools[0];
  assert.equal(tool.access, "owner");
  assert.equal(tool.readOnly, true);
  const schema = z.object(tool.inputSchema);
  for (const bytes of [0, -1, 1.2, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(schema.safeParse({ bytes }).success, false);
  }
  for (const [bytes, chunks, allowed] of [[1, 1, true], [524289, 2, true], [1048576, 2, true], [1048577, 3, false]]) {
    const result = await tool.handler(schema.parse({ bytes }));
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.withinSizeLimit, allowed);
    assert.equal(body.chunks, chunks);
    assert.equal(body.maxBytes, 1048576);
  }
});

test("opt-in transfer planner runs over HTTP and excludes guests", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "transfer-plan-test-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const fixture = await startMcpFixture({
    approvalDataDir: root,
    env: { WINMCP_TRANSFER_PLAN: "1", MCP_TOOL_PROFILE: "full" },
  });
  try {
    const name = "ext_transfer_plan_check";
    const result = await fixture.callLegacy(name, { bytes: 1 });
    assert.equal(JSON.parse(result.content[0].text).chunks, 1);
    const guest = await fixture.callLegacy(name, { bytes: 1 }, "guest");
    assert.equal(guest.isError, true);
  } finally {
    await fixture.stop();
  }
});
