import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_INITIAL_WAIT_MS, DEFAULT_POLL_WAIT_MS, MAX_ACTIVE_BG_TASKS, MAX_POLL_WAIT_MS, STOP_WAIT_MS,
  sliceFromCursor, type CommandTaskSnapshot, type CommandTaskSummary, type StartCommandTaskOptions,
} from "./commandRunner.js";
import { emptyOutput, readState, save, STALE_AFTER, type CommandRecord, type Output } from "./commandJournal.js";

const worker = fileURLToPath(new URL("./commandWorker.js", import.meta.url));
const taskName = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
interface Query {
  taskId: string;
  userId: string;
  stdoutCursor?: number;
  stderrCursor?: number;
  waitMs?: number;
  signal?: AbortSignal;
}

function summary(s: CommandRecord): CommandTaskSummary {
  const { taskId, status, command, workdir, pid, exitCode, startedAt, finishedAt } = s;
  const elapsedMs = finishedAt ? s.elapsedMs : Math.max(0, Date.now() - Date.parse(startedAt));
  return { taskId, status, command, workdir, pid, exitCode, startedAt, finishedAt, elapsedMs };
}

export class DurableCommandManager {
  private readonly root: string;
  private readonly retentionMs: number;
  private readonly records = new Map<string, CommandRecord>();
  private initialized = false;

  constructor(root: string, days = 30) {
    this.root = resolve(root);
    this.retentionMs = days * 86_400_000;
  }

  private init(): void {
    if (this.initialized) return;
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (lstatSync(this.root).isSymbolicLink()) throw new Error("Invalid command journal directory");
    for (const d of readdirSync(this.root, { withFileTypes: true })) {
      if (!d.isDirectory() || !taskName.test(d.name)) continue;
      try {
        const s = readState(join(this.root, d.name));
        if (s.taskId === d.name && typeof s.userId === "string" && Number.isFinite(s.heartbeat)) {
          this.records.set(d.name, s);
        }
      } catch { /* A damaged record must not prevent recovery of other commands. */ }
    }
    this.initialized = true;
  }

  private refresh(record: CommandRecord): CommandRecord {
    if (record.status !== "running") return record;
    const s = readState(join(this.root, record.taskId));
    if (s.userId !== record.userId || s.taskId !== record.taskId) throw new Error("Command journal mismatch");
    this.records.set(s.taskId, s);
    if (s.status !== "running" || Date.now() - s.heartbeat <= STALE_AFTER) return s;
    // A suspended machine can wake before its workers. Never signal a PID from disk.
    if (s.workerPid) {
      try { process.kill(s.workerPid, 0); return s; }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") return s; }
    }
    return { ...s, status: "interrupted", finishedAt: new Date(s.heartbeat).toISOString() };
  }

  private expired(s: CommandRecord): boolean {
    return s.finishedAt !== null && Date.now() - Date.parse(s.finishedAt) > this.retentionMs;
  }

  cleanup(): void {
    this.init();
    for (const record of this.records.values()) {
      const s = this.refresh(record);
      if (!this.expired(s)) continue;
      const dir = join(this.root, s.taskId);
      if (!lstatSync(dir).isDirectory()) continue;
      rmSync(dir, { recursive: true, force: true });
      this.records.delete(s.taskId);
    }
  }

  list(userId: string): CommandTaskSummary[] {
    this.init();
    const items: CommandTaskSummary[] = [];
    for (const record of this.records.values()) {
      if (record.userId !== userId) continue;
      const s = this.refresh(record);
      if (!this.expired(s)) items.push(summary(s));
    }
    return items.sort((a,b) => b.startedAt.localeCompare(a.startedAt));
  }

  async start(options: StartCommandTaskOptions): Promise<CommandTaskSnapshot> {
    this.init();
    let active = 0;
    for (const record of this.records.values()) {
      if (record.status === "running" && this.refresh(record).status === "running") active++;
    }
    if (active >= MAX_ACTIVE_BG_TASKS) throw new Error("Too many active background command tasks");
    const { userId, command, workdir, timeoutMs } = options;
    const taskId = randomUUID();
    const dir = join(this.root, taskId);
    mkdirSync(dir, { mode: 0o700 });
    const state: CommandRecord = {
      taskId, userId, command, workdir, timeoutMs, pid: null, workerPid: null, exitCode: null,
      status: "running", startedAt: new Date().toISOString(), heartbeat: Date.now(),
      finishedAt: null, elapsedMs: 0, timedOut: false, truncated: false, killed: false,
    };
    save(dir, "state", state);
    this.records.set(taskId, state);
    const child = fork(worker, [dir], {
      env: options.env, detached: true, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    try {
      await new Promise<void>((resolveStart, reject) => {
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Command worker exited before startup")));
        child.once("message", () => resolveStart());
        child.send(state, err => { if (err) reject(err); });
      });
    } catch (err) {
      state.status = "failed";
      state.finishedAt = new Date().toISOString();
      save(dir, "state", state);
      throw err;
    } finally {
      child.unref();
    }
    const result = await this.poll({
      userId, taskId, signal: options.signal,
      waitMs: options.initialWaitMs ?? DEFAULT_INITIAL_WAIT_MS,
    });
    if (!result) throw new Error("Command journal unavailable");
    return result;
  }

  private lookup(q: Query): CommandRecord | null {
    this.init();
    const record = this.records.get(q.taskId);
    if (!record || record.userId !== q.userId) return null;
    const s = this.refresh(record);
    return this.expired(s) ? null : s;
  }

  async poll(q: Query): Promise<CommandTaskSnapshot | null> {
    let s = this.lookup(q);
    if (!s) return null;
    const end = performance.now() + Math.min(MAX_POLL_WAIT_MS, q.waitMs ?? DEFAULT_POLL_WAIT_MS);
    while (s.status === "running" && !q.signal?.aborted && performance.now() < end) {
      await delay(Math.min(200, end - performance.now()), undefined, { signal: q.signal })
        .catch(err => { if (err.name !== "AbortError") throw err; });
      s = this.refresh(s);
    }
    const file = join(this.root, s.taskId, "output.json");
    const logs: Output = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : emptyOutput;
    const out = sliceFromCursor(logs.stdout, logs.stdoutOffset, q.stdoutCursor ?? 0);
    const err = sliceFromCursor(logs.stderr, logs.stderrOffset, q.stderrCursor ?? 0);
    return {
      ...summary(s), killed: s.killed, timedOut: s.timedOut, truncated: s.truncated,
      stdout: out.delta, stderr: err.delta, stdoutCursor: out.nextCursor, stderrCursor: err.nextCursor,
      totalStdoutChars: out.total, totalStderrChars: err.total,
    };
  }

  async stop(q: Query): Promise<CommandTaskSnapshot | null> {
    const s = this.lookup(q);
    if (!s) return null;
    if (s.status === "running") writeFileSync(join(this.root, q.taskId, "stop"), "", { mode: 0o600 });
    // Cover both worker pickup and the runner's own five-second termination wait.
    return this.poll({ ...q, waitMs: STOP_WAIT_MS });
  }
}
