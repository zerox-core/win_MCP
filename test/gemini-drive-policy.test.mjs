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
