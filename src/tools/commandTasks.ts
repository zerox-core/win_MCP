import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { getRequestUserId } from "../security/requestContext.js";
import { authorizeToolCall } from "../security/toolAccess.js";
import { runTool } from "./registry.js";
import { toolError, toolJson } from "./results.js";

export type CommandTaskStatus = "running" | "completed" | "failed" | "timed_out" | "stopped";

export interface StartCommandTaskOptions {
  userId: string;
  command: string;
  workdir: string;
  timeoutMs: number;
  initialWaitMs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface CommandTaskSnapshot {
  taskId: string;
  status: CommandTaskStatus;
  command: string;
  workdir: string;
  pid: number | null;
  exitCode: number | null;
  killed: boolean;
  timedOut: boolean;
  truncated: boolean;
  startedAt: string;
  finishedAt: string | null;
  elapsedMs: number;
  stdout: string;
  stderr: string;
  stdoutCursor: number;
  stderrCursor: number;
  totalStdoutChars: number;
  totalStderrChars: number;
}

export interface CommandTaskSummary {
  taskId: string;
  status: CommandTaskStatus;
  command: string;
  workdir: string;
  pid: number | null;
  exitCode: number | null;
  startedAt: string;
  finishedAt: string | null;
  elapsedMs: number;
}

export const DEFAULT_BG_TIMEOUT_MS = 15 * 60 * 1000; // 15 min
export const MAX_BG_TIMEOUT_MS = 60 * 60 * 1000; // 60 min
export const DEFAULT_INITIAL_WAIT_MS = 15_000;
export const DEFAULT_POLL_WAIT_MS = 20_000;
export const MAX_POLL_WAIT_MS = 25_000;
export const MAX_BG_OUTPUT_CHARS = 512 * 1024; // 512K chars per stream
export const MAX_ACTIVE_BG_TASKS = 16;
export const MAX_RETAINED_TERMINAL_TASKS = 50;
export const TERMINAL_RETENTION_MS = 60 * 60 * 1000; // 1 hour

interface ManagedTask {
  id: string;
  userId: string;
  command: string;
  workdir: string;
  child: ChildProcess;
  pid: number | null;
  status: CommandTaskStatus;
  exitCode: number | null;
  killed: boolean;
  timedOut: boolean;
  truncated: boolean;
  startedPerf: number;
  startedAt: string;
  finishedAt: string | null;
  finishedEpochMs: number | null;
  durationMs: number | null;
  stdout: string;
  stderr: string;
  stdoutOffset: number; // chars dropped from front if ring trimmed
  stderrOffset: number;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  waiters: Set<() => void>;
  termination: Promise<void>;
}

async function terminateProcessTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.once("error", () => resolve());
      killer.once("exit", () => resolve());
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already exited
    }
  }
}

function appendBounded(
  current: string,
  offset: number,
  chunk: string,
  maxChars: number,
): { text: string; offset: number; truncated: boolean } {
  const combined = current + chunk;
  if (combined.length <= maxChars) {
    return { text: combined, offset, truncated: false };
  }
  const drop = combined.length - maxChars;
  return {
    text: combined.slice(drop),
    offset: offset + drop,
    truncated: true,
  };
}

// Strip ANSI CSI/OSC escape sequences and collapse carriage-return progress-bar spam.
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

export function sanitizeTerminalOutput(text: string): string {
  if (!text) return "";
  const noAnsi = text.replace(ANSI_ESCAPE_RE, "");
  if (!noAnsi.includes("\r")) return noAnsi;
  // Preserve CRLF as LF, then collapse standalone CR overwrites to the last segment on each line.
  const normalized = noAnsi.replace(/\r\n/g, "\n");
  if (!normalized.includes("\r")) return normalized;
  return normalized
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r").filter((p) => p.length > 0);
      return parts.length > 0 ? parts[parts.length - 1] : "";
    })
    .join("\n");
}

function sliceFromCursor(buffer: string, offset: number, cursor: number): { delta: string; nextCursor: number; total: number } {
  const total = offset + buffer.length;
  const clampedCursor = Math.max(offset, Math.min(cursor, total));
  const localStart = clampedCursor - offset;
  return {
    delta: sanitizeTerminalOutput(buffer.slice(localStart)),
    nextCursor: total,
    total,
  };
}

export class BackgroundCommandManager {
  private readonly tasks = new Map<string, ManagedTask>();
  private readonly maxActive: number;
  private readonly maxOutputChars: number;

  constructor(options?: { maxActive?: number; maxOutputChars?: number }) {
    this.maxActive = options?.maxActive ?? MAX_ACTIVE_BG_TASKS;
    this.maxOutputChars = options?.maxOutputChars ?? MAX_BG_OUTPUT_CHARS;
  }

  private pruneTerminalTasks(): void {
    const now = Date.now();
    const terminal: ManagedTask[] = [];
    for (const task of this.tasks.values()) {
      if (task.status !== "running") {
        if (task.finishedEpochMs !== null && now - task.finishedEpochMs > TERMINAL_RETENTION_MS) {
          this.tasks.delete(task.id);
        } else {
          terminal.push(task);
        }
      }
    }
    if (terminal.length > MAX_RETAINED_TERMINAL_TASKS) {
      terminal.sort((a, b) => (a.finishedEpochMs ?? 0) - (b.finishedEpochMs ?? 0));
      const excess = terminal.length - MAX_RETAINED_TERMINAL_TASKS;
      for (let i = 0; i < excess; i += 1) {
        this.tasks.delete(terminal[i].id);
      }
    }
  }

  private activeCount(): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.status === "running") count += 1;
    }
    return count;
  }

  private notifyWaiters(task: ManagedTask): void {
    for (const wake of [...task.waiters]) {
      task.waiters.delete(wake);
      wake();
    }
  }

  private snapshot(task: ManagedTask, stdoutCursor = 0, stderrCursor = 0): CommandTaskSnapshot {
    const out = sliceFromCursor(task.stdout, task.stdoutOffset, stdoutCursor);
    const err = sliceFromCursor(task.stderr, task.stderrOffset, stderrCursor);
    const elapsedMs = task.durationMs ?? Math.round(performance.now() - task.startedPerf);
    return {
      taskId: task.id,
      status: task.status,
      command: task.command,
      workdir: task.workdir,
      pid: task.pid,
      exitCode: task.exitCode,
      killed: task.killed,
      timedOut: task.timedOut,
      truncated: task.truncated,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      elapsedMs,
      stdout: out.delta,
      stderr: err.delta,
      stdoutCursor: out.nextCursor,
      stderrCursor: err.nextCursor,
      totalStdoutChars: out.total,
      totalStderrChars: err.total,
    };
  }

  private waitForExitOrTimeout(task: ManagedTask, waitMs: number, signal?: AbortSignal): Promise<void> {
    if (task.status !== "running" || waitMs <= 0 || signal?.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        task.waiters.delete(finish);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      task.waiters.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  async start(options: StartCommandTaskOptions): Promise<CommandTaskSnapshot> {
    this.pruneTerminalTasks();
    if (this.activeCount() >= this.maxActive) {
      throw new Error(`Too many active background command tasks (limit: ${this.maxActive}). Stop or wait for an existing task first.`);
    }

    const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs, MAX_BG_TIMEOUT_MS));
    const initialWaitMs = Math.max(0, Math.min(options.initialWaitMs ?? DEFAULT_INITIAL_WAIT_MS, MAX_POLL_WAIT_MS));

    const child =
      process.platform === "win32"
        ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${options.command}"`], {
            cwd: options.workdir,
            env: options.env ?? process.env,
            shell: false,
            windowsVerbatimArguments: true,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : spawn("/bin/sh", ["-c", options.command], {
            cwd: options.workdir,
            env: options.env ?? process.env,
            shell: false,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
          });

    const task: ManagedTask = {
      id: randomUUID(),
      userId: options.userId,
      command: options.command,
      workdir: options.workdir,
      child,
      pid: child.pid ?? null,
      status: "running",
      exitCode: null,
      killed: false,
      timedOut: false,
      truncated: false,
      startedPerf: performance.now(),
      startedAt: new Date().toISOString(),
      finishedAt: null,
      finishedEpochMs: null,
      durationMs: null,
      stdout: "",
      stderr: "",
      stdoutOffset: 0,
      stderrOffset: 0,
      timeoutTimer: null,
      waiters: new Set(),
      termination: Promise.resolve(),
    };

    this.tasks.set(task.id, task);

    child.stdout?.on("data", (chunk: Buffer) => {
      const next = appendBounded(task.stdout, task.stdoutOffset, chunk.toString("utf8"), this.maxOutputChars);
      task.stdout = next.text;
      task.stdoutOffset = next.offset;
      if (next.truncated) task.truncated = true;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const next = appendBounded(task.stderr, task.stderrOffset, chunk.toString("utf8"), this.maxOutputChars);
      task.stderr = next.text;
      task.stderrOffset = next.offset;
      if (next.truncated) task.truncated = true;
    });

    const finalize = (exitCode: number | null) => {
      if (task.status !== "running") return;
      if (task.timeoutTimer) {
        clearTimeout(task.timeoutTimer);
        task.timeoutTimer = null;
      }
      task.exitCode = exitCode;
      task.durationMs = Math.round(performance.now() - task.startedPerf);
      task.finishedAt = new Date().toISOString();
      task.finishedEpochMs = Date.now();
      if (task.timedOut) {
        task.status = "timed_out";
      } else if (task.killed) {
        task.status = "stopped";
      } else if (exitCode === 0) {
        task.status = "completed";
      } else {
        task.status = "failed";
      }
      this.notifyWaiters(task);
    };

    task.timeoutTimer = setTimeout(() => {
      if (task.status !== "running") return;
      task.timedOut = true;
      task.killed = true;
      if (task.pid) {
        task.termination = terminateProcessTree(task.pid).finally(() => {
          try {
            task.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        });
      }
    }, timeoutMs);

    child.once("error", (err) => {
      const next = appendBounded(task.stderr, task.stderrOffset, `\n${err.message}`, this.maxOutputChars);
      task.stderr = next.text;
      task.stderrOffset = next.offset;
      finalize(1);
    });

    child.once("close", (code) => {
      void task.termination.finally(() => finalize(code));
    });

    await this.waitForExitOrTimeout(task, initialWaitMs, options.signal);
    return this.snapshot(task, 0, 0);
  }

  async poll(options: {
    userId: string;
    taskId: string;
    stdoutCursor?: number;
    stderrCursor?: number;
    waitMs?: number;
    signal?: AbortSignal;
  }): Promise<CommandTaskSnapshot | null> {
    this.pruneTerminalTasks();
    const task = this.tasks.get(options.taskId);
    if (!task || task.userId !== options.userId) return null;

    const stdoutCursor = Math.max(0, options.stdoutCursor ?? 0);
    const stderrCursor = Math.max(0, options.stderrCursor ?? 0);
    const waitMs = Math.max(0, Math.min(options.waitMs ?? DEFAULT_POLL_WAIT_MS, MAX_POLL_WAIT_MS));

    if (task.status === "running" && waitMs > 0) {
      await this.waitForExitOrTimeout(task, waitMs, options.signal);
    }

    return this.snapshot(task, stdoutCursor, stderrCursor);
  }

  async stop(options: {
    userId: string;
    taskId: string;
    stdoutCursor?: number;
    stderrCursor?: number;
  }): Promise<CommandTaskSnapshot | null> {
    const task = this.tasks.get(options.taskId);
    if (!task || task.userId !== options.userId) return null;

    if (task.status === "running") {
      task.killed = true;
      if (task.timeoutTimer) {
        clearTimeout(task.timeoutTimer);
        task.timeoutTimer = null;
      }
      if (task.pid) {
        task.termination = terminateProcessTree(task.pid).finally(() => {
          try {
            task.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        });
      } else {
        try {
          task.child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      await this.waitForExitOrTimeout(task, 5_000);
      await task.termination;
    }

    return this.snapshot(task, Math.max(0, options.stdoutCursor ?? 0), Math.max(0, options.stderrCursor ?? 0));
  }

  list(userId: string): CommandTaskSummary[] {
    this.pruneTerminalTasks();
    const items: CommandTaskSummary[] = [];
    for (const task of this.tasks.values()) {
      if (task.userId !== userId) continue;
      items.push({
        taskId: task.id,
        status: task.status,
        command: task.command,
        workdir: task.workdir,
        pid: task.pid,
        exitCode: task.exitCode,
        startedAt: task.startedAt,
        finishedAt: task.finishedAt,
        elapsedMs: task.durationMs ?? Math.round(performance.now() - task.startedPerf),
      });
    }
    return items.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async shutdownAll(): Promise<void> {
    const running = [...this.tasks.values()].filter((t) => t.status === "running");
    await Promise.all(
      running.map((t) =>
        this.stop({ userId: t.userId, taskId: t.id }),
      ),
    );
  }
}

export const backgroundCommandManager = new BackgroundCommandManager();

export function registerCommandTaskTool(server: McpServer): void {
  server.registerTool(
    "command_task",
    {
      description:
        "Poll, stop, or list background shell commands from execute_command(background=true). " +
        "action='poll' long-polls up to waitMs (default 20000, max 25000) and returns sanitized incremental stdout/stderr.",
      inputSchema: {
        action: z.enum(["poll", "stop", "list"]).describe("poll | stop | list"),
        taskId: z.string().uuid().optional().describe("Task ID (required for poll/stop)."),
        waitMs: z.number().int().min(0).max(MAX_POLL_WAIT_MS).optional().describe("Poll wait ms (default 20000, max 25000)."),
        stdoutCursor: z.number().int().min(0).optional().describe("Previous stdoutCursor."),
        stderrCursor: z.number().int().min(0).optional().describe("Previous stderrCursor."),
      },
    },
    async (args, ctx: ServerContext) => {
      const accessError = authorizeToolCall("command_task", args);
      if (accessError) return accessError;
      const userId = getRequestUserId() ?? "anonymous";

      return runTool(
        {
          name: "command_task",
          concurrency: "default",
          subject: { kind: "path", key: args.taskId ?? args.action, display: args.taskId ?? args.action },
        },
        async () => {
          if (args.action === "list") {
            return toolJson({ ok: true, tasks: backgroundCommandManager.list(userId) });
          }
          if (!args.taskId) {
            return toolError("INVALID_ARGUMENT", `taskId is required for command_task action='${args.action}'.`);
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
            return toolJson({ ok: true, ...snap });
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
          return toolJson({ ok: true, ...snap });
        },
      );
    },
  );
}
