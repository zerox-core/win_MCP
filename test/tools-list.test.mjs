import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const projectDir = path.resolve(import.meta.dirname, "..");
import { extensionToolNames } from "./support/toolInventory.mjs";
const expected = [
  ...extensionToolNames(),
  "browser_control", "command_task", "command_task_status", "ping", "read_file", "write_file", "edit_file", "create_directory",
  "list_directory", "move_file", "search_files", "get_file_info", "file_archive",
  "list_allowed_directories", "auth", "execute_command", "search_content",  "git_status", "git_diff", "git_workflow", "java_development", "compare_files", "apply_patch", "web_fetch", "transfer_capabilities", "manage_binary_artifact", "manage_text_transfer",
  "todo_write", "todo_read", "ask_user",
  "get_development_task", "list_development_tasks", "read_development_task_logs", "cancel_development_task",
  "inspect_development_environment", "plan_environment_changes", "apply_environment_plan",
  "android_development",
  "windows_development",
  "node_development",
  "python_development",
  "manage_development_project",
  "list_local_workspaces",
  "run_local_workflow",
  "local_dev_server",
  "staging_android_verify",
  "workspace_context",
  "manage_clients",
];

/** Derived, so adding a tool means editing the list once. */
const expectedCount = expected.length;

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

function parseMcp(text) {
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) return JSON.parse(line.slice(5).trim());
  }
  return JSON.parse(text);
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

test("production MCP advertises exactly the expected tool inventory", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "feishu-tools-list-"));
  const port = await freePort();
  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: projectDir,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      MCP_TOOL_PROFILE: "full",
      PORT: String(port),
      ALLOWED_DIRS: root,
      APPROVAL_DATA_DIR: path.join(root, "approvals"),
      LOG_DIR: path.join(root, "logs"),
      MCP_AUTH_TOKEN: "",
      AUTH_MODE: "none",
      AUTH_PIN: "",
      NGROK_DOMAIN: "",
    },
    stdio: "ignore",
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        if ((await fetch(`${base}/health`)).ok) break;
      } catch {}
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const initialized = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: {
        protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "routing-test", version: "1" },
      } }),
    });
    assert.equal(initialized.status, 200);
    const { instructions } = parseMcp(await initialized.text()).result;
    for (const name of ["command_task_status", "git_status", "node_development", "run_local_workflow", "local_dev_server", "read_development_task_logs"]) {
      assert.ok(instructions.includes(name), `Missing client instruction for ${name}`);
    }
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const payload = parseMcp(await response.text());
    assert.equal(response.status, 200);
    // readOnlyHint is a safety claim, not a convenience: a client may skip its
    // approval step for a tool advertising it. Asserting the exact set keeps a
    // mutating tool from being marked read-only by accident, and the second
    // assertion is the half that actually guards the dangerous direction — a
    // future edit that adds a writer here fails even if the list above is edited
    // to match.
    const reads = payload.result.tools.filter(t => t.annotations?.readOnlyHint).map(t => t.name);
    assert.deepEqual(reads.sort(), [
      "ping", "read_file", "list_directory", "search_files", "get_file_info", "list_allowed_directories",
      "git_status", "git_diff", "search_content", "compare_files", "list_local_workspaces", "command_task_status",
      "todo_read", "get_development_task", "list_development_tasks", "read_development_task_logs",
      "inspect_development_environment", "web_fetch", "transfer_capabilities",
    ].sort());
    for (const { name, annotations } of payload.result.tools) {
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
        assert.equal(typeof annotations?.[hint], "boolean", name + "." + hint);
      }
      assert.equal(annotations.destructiveHint, !annotations.readOnlyHint, name);
    }
    const byName = new Map(payload.result.tools.map(t => [t.name, t]));
    assert.deepEqual(byName.get("command_task_status").inputSchema.properties.action.enum, ["poll", "list"]);
    assert.deepEqual(byName.get("command_task").inputSchema.properties.action.enum, ["poll", "stop", "list"]);
    assert.equal(byName.get("web_fetch").annotations.openWorldHint, true);
    assert.equal(byName.get("execute_command").annotations.openWorldHint, true);
    const mutating = payload.result.tools.filter(t => !t.annotations?.readOnlyHint).map(t => t.name);
    for (const name of ["command_task", "write_file", "edit_file", "create_directory", "move_file", "file_archive", "apply_patch", "execute_command", "run_local_workflow", "local_dev_server", "manage_clients"]) {
      assert.ok(mutating.includes(name), `${name} must never advertise readOnlyHint`);
    }
    assert.match(instructions, /one registered recipe/);
    const advertised = payload.result.tools.map((tool) => tool.name);
    // Compare as a set: the order follows registration order and is not part of
    // the contract, so asserting it would fail on harmless reorderings.
    assert.deepEqual([...advertised].sort(), [...expected].sort());
    assert.equal(new Set(advertised).size, expectedCount);
    assert.ok(payload.result.tools.some((tool) => tool.name === "git_workflow"));
    const nodeTool = payload.result.tools.find((tool) => tool.name === "node_development");
    assert.ok(nodeTool);
    assert.deepEqual(Object.keys(nodeTool.inputSchema.properties).sort(), [
      "action", "timeout", "workdir",
    ]);
    assert.deepEqual(nodeTool.inputSchema.required, ["action", "workdir"]);
    assert.deepEqual(nodeTool.inputSchema.properties.action.enum, [
      "pnpm_version", "test_run", "build", "typecheck", "npm_ci", "npm_test", "npm_build", "npm_lint", "npm_typecheck",
    ]);
  } finally {
    await stop(child);
    await rm(root, { recursive: true, force: true });
  }
});

