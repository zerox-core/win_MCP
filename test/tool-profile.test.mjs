import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { createProfiledRegistrar } from "../dist/tools/toolProfile.js";
import { sanitizeTerminalOutput } from "../dist/tools/commandTasks.js";
import { formatLocalCliHint, loadLocalCliRegistry } from "../dist/config/localClis.js";

function createFakeServer() {
  const registered = new Map();
  return {
    registered,
    registerTool(name, config, callback) {
      registered.set(name, { name, config, callback });
    },
  };
}

test("compact tool profile defers specialized tools and invokes them via discover_tools + invoke_tool", async () => {
  const fake = createFakeServer();
  const { registrar, finalize } = createProfiledRegistrar(fake, "compact");

  registrar.registerTool("ping", { description: "Health check.", inputSchema: {} }, async () => ({
    content: [{ type: "text", text: "pong" }],
  }));

  let calledWith = null;
  registrar.registerTool(
    "windows_development",
    {
      description: "Owner-only Windows development adapter. Supports build and inspect.",
      inputSchema: {
        action: z.enum(["inspect", "build"]).describe("Action name."),
        target: z.string().min(1).describe("Target path."),
      },
    },
    async (args) => {
      calledWith = args;
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, echoed: args }) }] };
    },
  );

  const stats = finalize();
  assert.equal(stats.mode, "compact");
  assert.equal(fake.registered.has("ping"), true);
  assert.equal(fake.registered.has("windows_development"), false);
  assert.equal(fake.registered.has("discover_tools"), true);
  assert.equal(fake.registered.has("invoke_tool"), true);

  // Discover list
  const discover = fake.registered.get("discover_tools").callback;
  const listRes = await discover({ query: "windows" }, {});
  const listJson = JSON.parse(listRes.content[0].text);
  assert.equal(listJson.ok, true);
  assert.equal(listJson.matchedCount, 1);
  assert.equal(listJson.tools[0].name, "windows_development");

  // Discover exact schema
  const schemaRes = await discover({ name: "windows_development" }, {});
  const schemaJson = JSON.parse(schemaRes.content[0].text);
  assert.equal(schemaJson.ok, true);
  assert.deepEqual(schemaJson.tool.inputSchema.properties.action.enum, ["inspect", "build"]);

  // Invoke with invalid args -> rejected cleanly by Zod
  const invoke = fake.registered.get("invoke_tool").callback;
  const badRes = await invoke({ name: "windows_development", arguments: { action: "invalid" } }, {});
  assert.equal(badRes.isError, true);

  // Invoke with valid args -> runs real callback
  const goodRes = await invoke(
    { name: "windows_development", arguments: { action: "inspect", target: "F:\\app" } },
    {},
  );
  assert.equal(goodRes.isError, undefined);
  assert.deepEqual(calledWith, { action: "inspect", target: "F:\\app" });
});

test("sanitizeTerminalOutput strips ANSI escape codes and collapses CR progress bars", () => {
  const raw = "\x1b[32mBuilding\x1b[0m\n10%\r50%\r100% done\r\n\x1b[1;34mOK\x1b[0m";
  assert.equal(sanitizeTerminalOutput(raw), "Building\n100% done\nOK");
});

test("loadLocalCliRegistry reads config/local-clis.json and formats concise hint", () => {
  const entries = loadLocalCliRegistry();
  assert.ok(entries.some((e) => e.name === "codex"));
  assert.ok(entries.some((e) => e.name === "dsh"));
  const hint = formatLocalCliHint(entries);
  assert.match(hint, /codex/);
  assert.match(hint, /dsh/);
});
