import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startMcpFixture } from "./helpers/mcp-http-fixture.mjs";

test("Gemini drive access and soft approvals stay scoped to the paired client", { skip: process.platform !== "win32" }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "winmcp-gemini-policy-"));
  const work = path.join(temp, "work");
  fs.mkdirSync(work);
  const source = path.join(work, "sample.txt");
  fs.writeFileSync(source, "archive fixture", "utf8");
  let fixture;
  let archiveId;
  try {
    fixture = await startMcpFixture({
      approvalDataDir: path.join(temp, "state"),
      geminiAllDrives: true,
      env: { CONSENT_ABSOLUTE_PATH: "allow", OWNER_COMMAND_POLICY: "approval", GIT_COMMAND_POLICY: "approval" },
    });
    const args = { path: work };
    const guest = await fixture.callModern("list_directory", args, "guest");
    assert.equal(guest.resultType, "input_required");
    const listed = await fixture.callModern("list_directory", args);
    assert.match(listed.content[0].text, /sample\.txt/);
    const init = await fixture.rpc("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" },
    });
    assert.match(init.instructions, /Always read the current state again/);

    const command = { command: "echo gemini-soft-policy", workdir: work };
    const result = await fixture.callModern("execute_command", command);
    assert.match(result.structuredContent.stdout, /gemini-soft-policy/);

    const archive = async (action, rest) => fixture.callModern("file_archive", { action, ...rest });
    const staged = await archive("archive", { paths: [source] });
    archiveId = staged.structuredContent?.archiveId;
    assert.equal(staged.structuredContent?.count, 1, JSON.stringify(staged));
    assert.equal(fs.existsSync(source), false);
    assert.deepEqual((await archive("inspect", { archiveId })).structuredContent.paths, [source]);
    assert.equal((await archive("restore", { archiveId })).structuredContent.count, 1);
    assert.equal(fs.readFileSync(source, "utf8"), "archive fixture");
  } finally {
    await fixture?.stop();
    if (archiveId) {
      const archiveRoot = path.join(path.parse(source).root, ".winmcp-archive");
      try { fs.rmdirSync(path.join(archiveRoot, archiveId)); } catch {}
      try { fs.rmdirSync(archiveRoot); } catch {}
    }
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("all-client drive access uses pairing and leaves owner-only tools scoped", { skip: process.platform !== "win32" }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "winmcp-paired-policy-"));
  const work = path.join(temp, "work");
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, "sample.txt"), "paired fixture", "utf8");
  const sharedToken = "fixture-shared-transport-token";
  let fixture;
  try {
    fixture = await startMcpFixture({
      approvalDataDir: path.join(temp, "state"),
      env: {
        ALL_PAIRED_CLIENTS_FULL_ACCESS: "true",
        AUTH_MODE: "header",
        MCP_AUTH_TOKEN: sharedToken,
        OWNER_COMMAND_POLICY: "approval",
        GIT_COMMAND_POLICY: "approval",
      },
    });
    for (const identity of ["owner", "guest"]) {
      const listed = await fixture.callModern("list_directory", { path: work }, identity);
      assert.match(listed.content[0].text, /sample\.txt/);
      const command = { command: "echo paired-access & echo verified", workdir: work };
      const result = await fixture.callModern("execute_command", command, identity);
      assert.match(result.structuredContent.stdout, /paired-access/);
    }
    const initial = await fixture.rpc("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" },
    }, false, "guest");
    assert.match(initial.instructions, /Always read the current state again/);
    const archive = await fixture.callModern("file_archive", {
      action: "inspect", archiveId: "00000000-0000-4000-8000-000000000000",
    }, "guest");
    assert.equal(archive.structuredContent.code, "OWNER_REQUIRED");
    const shared = await fixture.rpc("tools/call", {
      name: "list_directory", arguments: { path: work },
    }, true, "shared", sharedToken);
    assert.equal(shared.resultType, "input_required");
  } finally {
    await fixture?.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
