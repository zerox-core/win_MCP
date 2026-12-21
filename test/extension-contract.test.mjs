import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import { defineExtension } from "../dist/extensions/contract.js";
import { registerExtensions, validateExtension } from "../dist/extensions/loader.js";
import { COMMUNITY_EXTENSIONS } from "../dist/extensions/registry.js";
import { CORE_TOOL_NAMES, createProfiledRegistrar } from "../dist/tools/toolProfile.js";
import { toolJson } from "../dist/tools/results.js";

test("all registered community extensions satisfy the extension contract", () => {
  const seenIds = new Set();
  const seenTools = new Set();
  for (const ext of COMMUNITY_EXTENSIONS) {
    validateExtension(ext, seenIds, seenTools);
    for (const tool of ext.tools) {
      assert.ok(
        !CORE_TOOL_NAMES.has(tool.name),
        `Extension tool ${tool.name} must not be in CORE_TOOL_NAMES`,
      );
    }
  }
});

test("registerExtensions routes community tools into compact deferred registry", () => {
  const server = new McpServer({ name: "ext-test", version: "0.0.1" });
  const { registrar, finalize } = createProfiledRegistrar(server, "compact");

  const sample = defineExtension({
    id: "demo-pack",
    version: "1.0.0",
    description: "Demo extension for contract verification.",
    owner: "@contributor",
    tools: [
      {
        name: "ext_demo_pack_echo",
        description: "Echo input text.",
        readOnly: true,
        inputSchema: { text: z.string().min(1) },
        handler: async ({ text }) => toolJson({ ok: true, text }),
      },
    ],
  });

  const summary = registerExtensions(registrar, [sample]);
  assert.equal(summary.extensionCount, 1);
  assert.equal(summary.toolCount, 1);
  assert.deepEqual(summary.toolNames, ["ext_demo_pack_echo"]);

  const profileStats = finalize();
  assert.equal(profileStats.mode, "compact");
  assert.equal(profileStats.deferredCount, 1);
});

test("validateExtension rejects unprefixed, duplicate, or invalid extension definitions", () => {
  assert.throws(
    () =>
      validateExtension(
        defineExtension({
          id: "my-plugin",
          version: "1.0.0",
          description: "Valid description.",
          tools: [
            {
              name: "wrong_prefix_tool",
              description: "Should fail prefix check.",
              inputSchema: {},
              handler: async () => toolJson({ ok: true }),
            },
          ],
        }),
      ),
    /must match|must start with/,
  );

  assert.throws(
    () =>
      validateExtension(
        defineExtension({
          id: "my-plugin",
          version: "1.0.0",
          description: "Valid description.",
          tools: [
            {
              name: "ext_other_tool",
              description: "Wrong namespace prefix.",
              inputSchema: {},
              handler: async () => toolJson({ ok: true }),
            },
          ],
        }),
      ),
    /must start with "ext_my_plugin_"/,
  );

  assert.throws(
    () =>
      validateExtension(
        defineExtension({
          id: "bad-ver",
          version: "v1.0",
          description: "Valid description.",
          tools: [
            {
              name: "ext_bad_ver_ping",
              description: "Valid tool description.",
              inputSchema: {},
              handler: async () => toolJson({ ok: true }),
            },
          ],
        }),
      ),
    /SemVer/,
  );

  assert.throws(
    () =>
      validateExtension(
        defineExtension({
          id: "dup-tools",
          version: "1.0.0",
          description: "Valid description.",
          tools: [
            {
              name: "ext_dup_tools_a",
              description: "First tool.",
              inputSchema: {},
              handler: async () => toolJson({ ok: true }),
            },
            {
              name: "ext_dup_tools_a",
              description: "Duplicate tool.",
              inputSchema: {},
              handler: async () => toolJson({ ok: true }),
            },
          ],
        }),
      ),
    /Duplicate extension tool name/,
  );
});
