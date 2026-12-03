import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startMcpFixture } from "./helpers/mcp-http-fixture.mjs";

test("source and Git queries plus background verification need only one confirmation", { timeout: 35_000 }, async (t) => {
  try {
    execFileSync(process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "pnpm",
      process.platform === "win32" ? ["/d", "/s", "/c", "pnpm.cmd --version"] : ["--version"], { stdio: "ignore" });
  } catch {
    return t.skip("PNPM is not available on this test host");
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "winmcp-routed-workflow-"));
  const project = path.join(root, "project");
  const approvalDataDir = path.join(root, "approvals");
  let fixture;
  try {
    await Promise.all([mkdir(project), mkdir(approvalDataDir)]);
    const catalogPath = path.join(approvalDataDir, "local-workspaces.json");
    await Promise.all([
      writeFile(path.join(project, "README.md"), "workflow-fixture-marker\n"),
      writeFile(path.join(project, "package.json"), JSON.stringify({
        name: "winmcp-routed-workflow-fixture", private: true,
        scripts: { typecheck: "node typecheck.cjs", "test:run": "node --test", build: "node build.cjs" },
      })),
      writeFile(path.join(project, "typecheck.cjs"), 'console.log("fixture-typecheck-ok");\n'),
      writeFile(path.join(project, "build.cjs"), 'console.log("fixture-build-ok");\n'),
      writeFile(path.join(project, "smoke.test.cjs"), 'require("node:test")("fixture-test-ok", () => {});\n'),
      writeFile(catalogPath, JSON.stringify({ version: 1, workspaces: [{
        id: "demo", label: "Demo", root: project, artifactDirs: [], packageManager: "pnpm",
        hints: { capabilities: ["git_read", "node_workflow", "content_search"] },
        recipes: [{ id: "verify", label: "Verify", packageManager: "pnpm", steps: [
          { id: "typecheck", kind: "typecheck", enabled: true },
          { id: "test_selected", kind: "test_selected", enabled: true },
          { id: "build", kind: "build", enabled: true },
        ] }],
      }] })),
    ]);
    execFileSync("git", ["init"], { cwd: project, stdio: "ignore" });
    fixture = await startMcpFixture({
      allowedDirs: project, approvalDataDir, env: {
        AUTH_MODE: "header", LOG_DIR: path.join(root, "logs"), LOCAL_WORKSPACE_CATALOG_PATH: catalogPath,
        DEV_TASK_DATA_DIR: path.join(approvalDataDir, "tasks"), OWNER_COMMAND_POLICY: "approval",
      },
    });
    const expectSuccess = (result) => {
      assert.notEqual(result?.resultType, "input_required");
      assert.equal(result?.structuredContent?.ok, true, JSON.stringify(result));
      return result.structuredContent;
    };
    const search = expectSuccess(await fixture.callModern("search_content", { path: ".", pattern: "workflow-fixture-marker", include: "README.md" }));
    assert.equal(search.matchCount, 1);
    expectSuccess(await fixture.callModern("git_status", { path: "." }));
    const args = { workspaceId: "demo", recipeId: "verify", testFiles: ["smoke.test.cjs"] };
    const pending = await fixture.callModern("run_local_workflow", args);
    assert.equal(pending.resultType, "input_required");
    assert.deepEqual(Object.keys(pending.inputRequests), ["approval"]);
    const { taskId } = expectSuccess(await fixture.retryModern("run_local_workflow", args, pending, {
      approval: { action: "accept", content: { decision: "allow_once" } },
    }));
    let task;
    const deadline = Date.now() + 20_000;
    do {
      ({ task } = expectSuccess(await fixture.callModern("get_development_task", { taskId })));
      if (["succeeded", "failed", "interrupted", "cancelled"].includes(task.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    const logs = expectSuccess(await fixture.callModern("read_development_task_logs", { taskId }));
    assert.equal(task.state, "succeeded", JSON.stringify({ task, logs }));
    assert.match(logs.stdout, /fixture-typecheck-ok/);
    assert.match(logs.stdout, /fixture-test-ok/);
    assert.match(logs.stdout, /fixture-build-ok/);
  } finally {
    await fixture?.stop();
    await rm(root, { recursive: true, force: true });
  }
});
