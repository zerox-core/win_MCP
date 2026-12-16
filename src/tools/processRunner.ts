import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

export interface ProcessOptions {
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  windowsVerbatimArguments?: boolean;
}

export function runShellCommand(command: string, options: ProcessOptions): Promise<ProcessResult> {
  if (process.platform === "win32") {
    // cmd /s strips one outer quote pair. Keep the inner command as written
    // rather than letting Node escape it using the native argv quoting rules.
    return runProcess(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${command}"`], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return runProcess("/bin/sh", ["-c", command], options);
}

export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  killed: boolean;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

async function terminateTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      const timer = setTimeout(() => {
        killer.kill();
        resolve();
      }, 1500);
      const done = () => { clearTimeout(timer); resolve(); };
      killer.once("error", done);
      killer.once("exit", done);
    });
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
}

export function runProcess(
  executable: string,
  args: string[],
  options: ProcessOptions,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      windowsVerbatimArguments: options.windowsVerbatimArguments,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let captured = 0;
    let truncated = false;
    let timedOut = false;
    let killed = false;
    let settled = false;
    let cleanupTimer: NodeJS.Timeout | undefined;

    const capture = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const remaining = Math.max(0, options.maxOutputBytes - captured);
      const kept = chunk.subarray(0, remaining);
      if (kept.length < chunk.length) truncated = true;
      captured += kept.length;
      if (stream === "stdout") stdout = Buffer.concat([stdout, kept]);
      else stderr = Buffer.concat([stderr, kept]);
    };
    child.stdout.on("data", (chunk: Buffer) => capture("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => capture("stderr", chunk));

    const stop = () => {
      if (!child.pid || cleanupTimer || settled) return;
      // Windows descendants can retain inherited pipes after cmd.exe exits.
      // Bound the drain even if the process tree is no longer reachable.
      cleanupTimer = setTimeout(() => {
        truncated = true;
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(child.exitCode);
      }, 2000);
      if (process.platform === "win32" && (child.exitCode !== null || child.signalCode !== null)) {
        truncated = true;
        child.stdout.destroy();
        child.stderr.destroy();
        return;
      }
      killed = true;
      const killRoot = () => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGKILL"); } catch {}
        }
      };
      void terminateTree(child.pid).then(killRoot, killRoot);
    };
    const timeout = setTimeout(() => { timedOut = true; stop(); }, options.timeoutMs);
    const onAbort = () => stop();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(cleanupTimer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(cleanupTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
          stdout: stdout.toString("utf8"),
          stderr: stderr.toString("utf8"),
          exitCode,
          killed,
          timedOut,
          truncated,
          durationMs: Math.round(performance.now() - started),
        });
    };
    child.once("close", finish);
    if (options.signal?.aborted) stop();
  });
}
