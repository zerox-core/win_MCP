import type { McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import { authorizeOwnerToolCall, authorizeToolCall } from "../security/toolAccess.js";
import { runTool } from "../tools/registry.js";
import { CORE_TOOL_NAMES } from "../tools/toolProfile.js";
import {
  EXTENSION_ID_PATTERN,
  EXTENSION_TOOL_NAME_PATTERN,
  EXTENSION_TOOL_PREFIX,
  EXTENSION_VERSION_PATTERN,
  normalizeExtensionNamespace,
  type ExtensionToolDefinition,
  type WinMcpExtension,
} from "./contract.js";

const READ_ONLY_HINTS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const DEFAULT_MUTATING_HINTS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export interface ExtensionRegistrationSummary {
  extensionCount: number;
  toolCount: number;
  toolNames: string[];
}

export function validateExtension(
  ext: WinMcpExtension,
  seenExtensionIds = new Set<string>(),
  seenToolNames = new Set<string>(),
): void {
  if (!ext || typeof ext !== "object") {
    throw new Error("Extension must be an object.");
  }
  if (!EXTENSION_ID_PATTERN.test(ext.id)) {
    throw new Error(
      `Invalid extension id "${ext.id}": must match ${EXTENSION_ID_PATTERN}.`,
    );
  }
  if (seenExtensionIds.has(ext.id)) {
    throw new Error(`Duplicate extension id "${ext.id}".`);
  }
  seenExtensionIds.add(ext.id);

  if (!EXTENSION_VERSION_PATTERN.test(ext.version)) {
    throw new Error(
      `Invalid version "${ext.version}" in extension "${ext.id}": must be SemVer X.Y.Z.`,
    );
  }
  if (typeof ext.description !== "string" || ext.description.trim().length < 5) {
    throw new Error(
      `Extension "${ext.id}" must provide a non-empty description (at least 5 chars).`,
    );
  }
  if (!Array.isArray(ext.tools) || ext.tools.length === 0) {
    throw new Error(`Extension "${ext.id}" must declare at least one tool.`);
  }

  const requiredPrefix = `${EXTENSION_TOOL_PREFIX}${normalizeExtensionNamespace(ext.id)}_`;

  for (const tool of ext.tools) {
    if (!tool || typeof tool !== "object") {
      throw new Error(`Extension "${ext.id}" contains an invalid tool entry.`);
    }
    if (!EXTENSION_TOOL_NAME_PATTERN.test(tool.name)) {
      throw new Error(
        `Invalid extension tool name "${tool.name}" in "${ext.id}": must match ${EXTENSION_TOOL_NAME_PATTERN}.`,
      );
    }
    if (!tool.name.startsWith(requiredPrefix)) {
      throw new Error(
        `Extension tool "${tool.name}" in "${ext.id}" must start with "${requiredPrefix}".`,
      );
    }
    if (CORE_TOOL_NAMES.has(tool.name)) {
      throw new Error(
        `Extension tool "${tool.name}" cannot collide with a core WinMCP tool.`,
      );
    }
    if (seenToolNames.has(tool.name)) {
      throw new Error(`Duplicate extension tool name "${tool.name}".`);
    }
    if (typeof tool.description !== "string" || tool.description.trim().length < 5) {
      throw new Error(
        `Extension tool "${tool.name}" must provide a non-empty description.`,
      );
    }
    if (typeof tool.handler !== "function") {
      throw new Error(`Extension tool "${tool.name}" must provide a handler function.`);
    }
    if (tool.access !== undefined && tool.access !== "owner" && tool.access !== "authenticated") {
      throw new Error(
        `Extension tool "${tool.name}" has invalid access "${String(tool.access)}".`,
      );
    }
    if (
      tool.concurrency !== undefined &&
      !["default", "command", "search", "fetch", "artifact"].includes(tool.concurrency)
    ) {
      throw new Error(
        `Extension tool "${tool.name}" has invalid concurrency "${String(tool.concurrency)}".`,
      );
    }
    seenToolNames.add(tool.name);
  }
}

function buildExtensionAnnotations(tool: ExtensionToolDefinition): ToolAnnotations {
  const base = tool.readOnly ? READ_ONLY_HINTS : DEFAULT_MUTATING_HINTS;
  return { ...tool.annotations, ...base };
}

/**
 * Validates and registers community/non-core extensions on the profiled MCP
 * registrar. Every extension tool automatically receives:
 *   1. Namespaced `ext_<id>_*` isolation (never promoted to CORE_TOOL_NAMES,
 *      so compact mode exposes it via `discover_tools` + `invoke_tool`).
 *   2. Centralized auth (`authorizeOwnerToolCall` by default, or `authorizeToolCall`).
 *   3. Centralized concurrency limiting and redacted audit logging via `runTool`.
 */
export function registerExtensions(
  registrar: McpServer,
  extensions: ReadonlyArray<WinMcpExtension>,
): ExtensionRegistrationSummary {
  const seenExtensionIds = new Set<string>();
  const seenToolNames = new Set<string>();

  for (const ext of extensions) {
    validateExtension(ext, seenExtensionIds, seenToolNames);
  }

  const toolNames: string[] = [];

  for (const ext of extensions) {
    for (const tool of ext.tools) {
      const access = tool.access ?? "owner";
      const concurrency = tool.concurrency ?? "default";
      const annotations = buildExtensionAnnotations(tool);

      registrar.registerTool(
        tool.name,
        {
          description: `[Extension: ${ext.id}@${ext.version}] ${tool.description}`,
          inputSchema: tool.inputSchema,
          annotations,
        },
        async (args, ctx) => {
          const accessError =
            access === "authenticated"
              ? authorizeToolCall(tool.name, args)
              : authorizeOwnerToolCall(tool.name, args);
          if (accessError) return accessError;

          return runTool(
            {
              name: tool.name,
              concurrency,
              subject: {
                kind: "development",
                key: `${ext.id}:${tool.name}`,
                display: tool.name,
              },
            },
            async () => tool.handler(args, ctx),
          );
        },
      );

      toolNames.push(tool.name);
    }
  }

  return {
    extensionCount: extensions.length,
    toolCount: toolNames.length,
    toolNames,
  };
}
