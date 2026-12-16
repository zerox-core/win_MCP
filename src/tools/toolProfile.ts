import { z } from "zod";
import { accessMode, allowsTool } from "../security/accessMode.js";
import type { McpServer, ServerContext, ToolAnnotations } from "@modelcontextprotocol/server";
import { toolAnnotations } from "./toolAnnotations.js";
import { toolError, toolJson } from "./results.js";

export type ToolProfileMode = "compact" | "full";

export const CORE_TOOL_NAMES = new Set<string>([
  "ping",
  "auth",
  "read_file",
  "write_file",
  "transfer_capabilities",
  "manage_binary_artifact",
  "edit_file",
  "apply_patch",
  "list_directory",
  "search_files",
  "search_content",
  "get_file_info",
  "create_directory",
  "move_file",
  "file_archive",
  "execute_command",
  "command_task",
  "command_task_status",
  "browser_control",
  "git_status",
  "git_diff",
  "restart_service",
]);

export function resolveToolProfileMode(env: NodeJS.ProcessEnv = process.env): ToolProfileMode {
  const raw = (env.MCP_TOOL_PROFILE ?? "full").trim().toLowerCase();
  return raw === "compact" ? "compact" : "full";
}

interface DeferredToolEntry {
  name: string;
  description: string;
  summary: string;
  annotations: ToolAnnotations;
  inputSchema: unknown;
  callback: (args: unknown, ctx: ServerContext) => Promise<unknown> | unknown;
}

function summarizeDescription(description: string): string {
  const firstSentence = description.split(/(?<=[.!?])\s+/)[0] ?? description;
  return firstSentence.length <= 120 ? firstSentence : `${firstSentence.slice(0, 117)}...`;
}

function buildZodSchema(inputSchema: unknown): z.ZodTypeAny {
  if (!inputSchema) return z.object({});
  if (typeof (inputSchema as { safeParse?: unknown }).safeParse === "function") {
    return inputSchema as z.ZodTypeAny;
  }
  if (typeof inputSchema === "object") {
    return z.object(inputSchema as z.ZodRawShape);
  }
  return z.object({});
}

function toJsonSchemaSafe(inputSchema: unknown): Record<string, unknown> {
  try {
    const schema = buildZodSchema(inputSchema);
    const json = z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<string, unknown>;
    delete json.$schema;
    return json;
  } catch {
    return { type: "object", properties: {} };
  }
}

export interface ProfiledRegistrationResult {
  registrar: McpServer;
  finalize: () => { mode: ToolProfileMode; directCount: number; deferredCount: number };
}

/**
 * Wraps McpServer.registerTool so compact mode exposes only high-frequency core
 * tools directly and moves specialized/heavy tools behind discover_tools +
 * invoke_tool with zero capability loss and full Zod/auth/policy fidelity.
 */
export function createProfiledRegistrar(
  server: McpServer,
  mode: ToolProfileMode = resolveToolProfileMode(),
): ProfiledRegistrationResult {
  const deferred = new Map<string, DeferredToolEntry>();
  let directCount = 0;

  const proxy = new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "registerTool") {
        return (
          name: string,
          config: { description?: string; inputSchema?: unknown; annotations?: ToolAnnotations; [k: string]: unknown },
          callback: (args: unknown, ctx: ServerContext) => Promise<unknown> | unknown,
        ) => {
          if (!allowsTool(name)) return undefined;
          const annotations = toolAnnotations(name, config.annotations);
          if (mode === "full" || CORE_TOOL_NAMES.has(name)) {
            directCount += 1;
            const registered = (target.registerTool as Function).call(target, name, { ...config, annotations }, callback);
            // Keep the legacy compact discovery and invocation path for cached clients.
            if (mode === "full" || name !== "manage_binary_artifact") return registered;
          }
          const description = typeof config?.description === "string" ? config.description : "";
          deferred.set(name, {
            name,
            annotations,
            description,
            summary: summarizeDescription(description),
            inputSchema: config?.inputSchema,
            callback,
          });
          return undefined;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const finalize = () => {
    if (mode === "full" || accessMode === "readonly") return { mode, directCount, deferredCount: 0 } as const;
    server.registerTool(
      "discover_tools",
      {
        annotations: toolAnnotations("discover_tools"),
        description:
          "List specialized deferred tools (Android/Windows/Python/Java/Node dev, workspaces, workflows, dev servers, binary/text transfers, git_workflow, web_fetch, todo, etc.) or inspect one tool's full JSON schema by exact name before calling invoke_tool.",
        inputSchema: {
          query: z.string().max(120).optional().describe("Keyword filter over tool name/summary."),
          name: z.string().max(120).optional().describe("Exact tool name to fetch full description and inputSchema."),
        },
      },
      async (args) => {
        if (args.name) {
          const entry = deferred.get(args.name.trim());
          if (!entry) {
            return toolError(
              "INVALID_ARGUMENT",
              `Deferred tool not found: ${args.name}. Call discover_tools() to list available deferred tools.`,
            );
          }
          return toolJson({
            ok: true,
            tool: {
              name: entry.name,
              description: entry.description,
              annotations: entry.annotations,
              inputSchema: toJsonSchemaSafe(entry.inputSchema),
            },
          });
        }

        const q = (args.query ?? "").trim().toLowerCase();
        const items = [...deferred.values()]
          .filter((t) => !q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q))
          .map((t) => ({ name: t.name, summary: t.summary }))
          .sort((a, b) => a.name.localeCompare(b.name));

        return toolJson({
          ok: true,
          mode: "compact",
          deferredCount: deferred.size,
          matchedCount: items.length,
          tools: items,
        });
      },
    );

    server.registerTool(
      "invoke_tool",
      {
        annotations: toolAnnotations("invoke_tool"),
        description:
          "Invoke any specialized deferred tool discovered via discover_tools using the exact same auth, approval, and validation pipeline.",
        inputSchema: {
          name: z.string().min(1).max(120).describe("Exact deferred tool name from discover_tools."),
          arguments: z.record(z.string(), z.unknown()).optional().describe("Tool arguments object matching its schema."),
        },
      },
      async (args, ctx) => {
        const entry = deferred.get(args.name.trim());
        if (!entry) {
          return toolError(
            "INVALID_ARGUMENT",
            `Deferred tool not found: ${args.name}. Call discover_tools() to list available deferred tools.`,
          );
        }
        const validator = buildZodSchema(entry.inputSchema);
        const parsed = validator.safeParse(args.arguments ?? {});
        if (!parsed.success) {
          return toolError(
            "INVALID_ARGUMENT",
            `Invalid arguments for ${entry.name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`).join("; ")}`,
          );
        }
        return (await entry.callback(parsed.data, ctx)) as ReturnType<typeof toolJson>;
      },
    );

    directCount += 2;
    return { mode: "compact" as const, directCount, deferredCount: deferred.size };
  };

  return { registrar: proxy, finalize };
}
