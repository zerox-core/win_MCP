import { z } from "zod";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { getRequestUserId } from "../security/requestContext.js";
import { authorizeToolCall } from "../security/toolAccess.js";
import { runTool } from "./registry.js";
import { toolError, toolJson } from "./results.js";

import { DEFAULT_POLL_WAIT_MS, MAX_POLL_WAIT_MS } from "./commandRunner.js";
import { DurableCommandManager } from "./durableCommands.js";
import { APPROVAL_DATA_DIR, BG_COMMAND_RETENTION_DAYS } from "../config.js";
import { join } from "node:path";

export * from "./commandRunner.js";

export const COMMAND_PREVIEW_MAX_CHARS = 160;

export function formatCommandPreview(
  command: string,
  maxChars = COMMAND_PREVIEW_MAX_CHARS,
): { command: string; commandTruncated: boolean } {
  const chars = Array.from(command);
  if (chars.length <= maxChars) {
    return { command, commandTruncated: false };
  }
  return {
    command: `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`,
    commandTruncated: true,
  };
}

export const backgroundCommandManager = new DurableCommandManager(
  join(APPROVAL_DATA_DIR, "background-commands"), BG_COMMAND_RETENTION_DAYS,
);

export function registerCommandTaskTool(server: McpServer): void {
  const register = (name: "command_task" | "command_task_status") => server.registerTool(
    name,
    {
      description: name === "command_task_status"
        ? "Poll or list background commands without stopping them. Poll returns incremental stdout/stderr using the supplied cursors."
        : "Poll, stop, or list background shell commands from execute_command(background=true). " +
          "Prefer command_task_status for polling and listing.",
      inputSchema: {
        action: name === "command_task_status"
          ? z.enum(["poll", "list"])
          : z.enum(["poll", "stop", "list"]).describe("poll | stop | list"),
        taskId: z.string().uuid().optional().describe(name === "command_task_status"
          ? "Task ID (required for poll)." : "Task ID (required for poll/stop)."),
        waitMs: z.number().int().min(0).max(MAX_POLL_WAIT_MS).optional().describe(`Poll wait ms (default ${DEFAULT_POLL_WAIT_MS}, max ${MAX_POLL_WAIT_MS}).`),
        stdoutCursor: z.number().int().min(0).optional().describe("Previous stdoutCursor."),
        stderrCursor: z.number().int().min(0).optional().describe("Previous stderrCursor."),
      },
    },
    async (args, ctx: ServerContext) => {
      const accessError = authorizeToolCall(name, args);
      if (accessError) return accessError;
      const userId = getRequestUserId() ?? "anonymous";

      return runTool(
        {
          name,
          concurrency: args.action === "poll" ? "default" : "ungated",
          subject: { kind: "path", key: args.taskId ?? args.action, display: args.taskId ?? args.action },
        },
        async () => {
          if (args.action === "list") {
            return toolJson({
              ok: true,
              tasks: backgroundCommandManager.list(userId).map((t) => ({
                ...t,
                ...formatCommandPreview(t.command),
              })),
            });
          }
          if (!args.taskId) {
            return toolError("INVALID_ARGUMENT", `taskId is required for ${name} action='${args.action}'.`);
          }
          if (args.action === "poll") {
            const snap = await backgroundCommandManager.poll({
              userId,
              taskId: args.taskId,
              stdoutCursor: args.stdoutCursor,
              stderrCursor: args.stderrCursor,
              waitMs: args.waitMs,
              signal: ctx.mcpReq.signal,
            });
            if (!snap) {
              return toolError("TASK_NOT_FOUND", `Background command task not found: ${args.taskId}`);
            }
            return toolJson({ ok: true, ...snap, ...formatCommandPreview(snap.command) });
          }
          if (name !== "command_task" || args.action !== "stop") {
            return toolError("INVALID_ARGUMENT", "Unsupported command task action.");
          }
          const snap = await backgroundCommandManager.stop({
            userId,
            taskId: args.taskId,
            stdoutCursor: args.stdoutCursor,
            stderrCursor: args.stderrCursor,
          });
          if (!snap) {
            return toolError("TASK_NOT_FOUND", `Background command task not found: ${args.taskId}`);
          }
          return toolJson({ ok: true, ...snap, ...formatCommandPreview(snap.command) });
        },
      );
    },
  );
  register("command_task");
  register("command_task_status");
}
