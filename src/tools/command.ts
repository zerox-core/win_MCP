import fs from "node:fs";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import {
  COMMAND_MAX_OUTPUT_BYTES,
  COMMAND_MAX_TIMEOUT_MS,
  BG_COMMAND_TIMEOUT_MS,
  COMMAND_PREAPPROVED_EXECUTABLES,
  COMMAND_TIMEOUT_MS,
  GIT_COMMAND_POLICY,
  OWNER_COMMAND_POLICY,
  OWNER_USER_ID,
  TRUSTED_COMMAND_ALLOWLIST,
  TRUSTED_COMMAND_CLIENTS,
} from "../config.js";
import { getRequestClientId, getRequestUserId, hasFullDriveAccess } from "../security/requestContext.js";
import { logger } from "../security/logger.js";
import { directoryGrantStore } from "../security/directoryGrantStore.js";
import {
  containsInternalApprovalPath,
  isInternalApprovalPath,
} from "../security/approvalStore.js";
import { digestArguments, requestApproval } from "../security/approval.js";
import {
  consumeGitConfirmation,
  createGitConfirmation,
} from "../security/gitSoftApproval.js";
import { authorizeToolCall } from "../security/toolAccess.js";
import { classifyCommand } from "./commandPolicy.js";
import {
  backgroundCommandManager,
  DEFAULT_INITIAL_WAIT_MS,
  MAX_POLL_WAIT_MS,
} from "./commandTasks.js";
import { runShellCommand } from "./processRunner.js";
import { runTool } from "./registry.js";
import { toolError, toolJson } from "./results.js";
import { resolvePathsGuardAndAuthorize } from "./helpers.js";

export interface ExecuteCommandArgs {
  command: string;
  workdir?: string;
  timeout?: number;
  confirmationToken?: string;
  background?: boolean;
  initialWaitMs?: number;
}

function commandSubject(command: string, workdir: string): string {
  return createHash("sha256").update(`${workdir}\u0000${command}`).digest("hex");
}

export async function executeCommand(
  args: ExecuteCommandArgs,
  ctx: ServerContext,
) {
  const risk = classifyCommand(args.command);
  const requestedWorkdir = args.workdir ??
    directoryGrantStore.effectiveRoots(getRequestUserId())[0]?.logicalRoot;
  if (!requestedWorkdir) return toolError("OUTSIDE_ALLOWED_DIRS", "No allowed working directory is configured.");
  const workdirGuard = await resolvePathsGuardAndAuthorize(
    "execute_command",
    [{ argName: "workdir", inputPath: requestedWorkdir, operation: "read", scope: "directory", access: "command" }],
    args,
    ctx,
  );
  if (!workdirGuard.ok) {
    return workdirGuard.result ?? toolError("OUTSIDE_ALLOWED_DIRS", workdirGuard.error ?? "Invalid working directory.");
  }
  const workdir = workdirGuard.paths[0].resolvedPath;
  if (isInternalApprovalPath(workdir) || containsInternalApprovalPath(workdir)) {
    return toolError("OUTSIDE_ALLOWED_DIRS", "The internal approval directory cannot be used as a working directory.");
  }
  if (!fs.existsSync(workdir) || !fs.statSync(workdir).isDirectory()) {
    return toolError("INVALID_ARGUMENT", "The working directory does not exist or is not a directory.");
  }
  const isBackground = Boolean(args.background);
  const timeoutMs = isBackground
    ? (BG_COMMAND_TIMEOUT_MS ? Math.min(args.timeout ?? BG_COMMAND_TIMEOUT_MS, BG_COMMAND_TIMEOUT_MS) : args.timeout ?? 0)
    : Math.min(args.timeout ?? COMMAND_TIMEOUT_MS, COMMAND_MAX_TIMEOUT_MS);
  const commandPreapproved = risk.executable != null &&
    COMMAND_PREAPPROVED_EXECUTABLES.includes(risk.executable);
  const userId = getRequestUserId();
  const { confirmationToken: _confirmationToken, ...approvalArgs } = args;
  const softApproval = hasFullDriveAccess();
  const softGit = !softApproval && GIT_COMMAND_POLICY === "soft_owner" &&
    userId === OWNER_USER_ID && risk.gitCategory !== undefined;
  const ownerDirect = OWNER_COMMAND_POLICY === "direct" &&
    OWNER_USER_ID.length > 0 && userId === OWNER_USER_ID;
  // A trusted client may skip the approval card only for a command whose
  // normalized form is explicitly allowlisted. The client id is the verified
  // pairing id, not a header claim, so this cannot be spoofed the way user
  // identity can. Anything not listed falls through to the normal approval path.
  const clientId = getRequestClientId();
  const trustedAllowlisted = Boolean(
    clientId &&
      TRUSTED_COMMAND_CLIENTS.includes(clientId.toLowerCase()) &&
      TRUSTED_COMMAND_ALLOWLIST.includes(risk.normalized),
  );
  const direct = softApproval || ownerDirect || trustedAllowlisted;
  if (softGit && risk.gitCategory === "confirmation_required") {
    const confirmationRequest = {
      userId: OWNER_USER_ID,
      command: risk.normalized,
      workdir,
      timeoutMs,
    };
    if (!args.confirmationToken) return createGitConfirmation(ctx, confirmationRequest);
    if (!(await consumeGitConfirmation(ctx, args.confirmationToken, confirmationRequest))) {
      logger.info("git_soft_confirmation", {
        outcome: "confirmation_rejected",
        digest: commandSubject(risk.normalized, workdir),
      });
      return toolError(
        "APPROVAL_DENIED",
        "Git confirmation token is invalid, expired, changed, or already used.",
      );
    }
  } else if (softGit) {
    logger.info("git_soft_confirmation", {
      outcome: "authorized",
      digest: commandSubject(risk.normalized, workdir),
    });
  } else if (!softGit && risk.level === "approval_required" && !direct) {
    // Operator pre-approval (COMMAND_PREAPPROVED_EXE): the first executable token is
    // whitelisted and no shell metacharacters were detected (executable === null otherwise),
    // so the fixed single command runs without the interactive Feishu approval card.
    if (!commandPreapproved) {
      const approval = await requestApproval(ctx, {
        tool: "execute_command",
        userId,
        subject: {
          kind: "command",
          key: commandSubject(risk.normalized, workdir),
          display: `${risk.normalized}\nWorking directory: ${workdir}`,
        },
        argsDigest: digestArguments(approvalArgs),
        reasons: risk.reasons,
        authorizedDirectoryRootsDigest: workdirGuard.directoryProof?.rootsDigest,
      });
      if (approval !== true) return approval;
    }
  }
  const commandEnv = {
    ...process.env,
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_EXTERNAL_DIFF: "",
  };
  if (isBackground) {
    return runTool(
      {
        name: "execute_command",
        concurrency: "default",
        subject: { kind: "command", key: commandSubject(risk.normalized, workdir), display: risk.normalized },
      },
      async () => {
        try {
          const snap = await backgroundCommandManager.start({
            userId: userId ?? "anonymous",
            command: risk.normalized,
            workdir,
            timeoutMs,
            initialWaitMs: args.initialWaitMs ?? DEFAULT_INITIAL_WAIT_MS,
            env: commandEnv,
            signal: ctx.mcpReq.signal,
          });
          return toolJson({
            ok: true,
            mode: "background",
            risk: risk.level,
            commandPreapproved,
            ...snap,
            ...(snap.status === "running"
              ? {
                  hint: "Command is still running. Call command_task_status(action='poll', taskId, stdoutCursor, stderrCursor) to wait for completion or incremental output.",
                }
              : {}),
          });
        } catch (error) {
          return toolError("TASK_QUEUE_FULL", (error as Error).message);
        }
      },
    );
  }
  return runTool(
    {
      name: "execute_command",
      concurrency: "command",
      subject: { kind: "command", key: commandSubject(risk.normalized, workdir), display: risk.normalized },
    },
    async () => {
      const result = await runShellCommand(risk.normalized, {
        cwd: workdir,
        timeoutMs,
        maxOutputBytes: COMMAND_MAX_OUTPUT_BYTES,
        signal: ctx.mcpReq.signal,
        env: commandEnv,
      });
      return toolJson({ ok: true, risk: risk.level, commandPreapproved, ...result });
    },
  );
}

export function registerCommandTool(server: McpServer): void {
  server.registerTool(
    "execute_command",
    {
      description: "Execute a local command inside an allowed working directory (including local CLIs such as codex, claude, agy, cargo, npm, or PowerShell when requested by the owner). " +
        `For long-running commands, pass background=true (optional initialWaitMs, default ${DEFAULT_INITIAL_WAIT_MS}) to get a taskId instead of timing out, then poll with command_task_status(action='poll', taskId, stdoutCursor, stderrCursor). ` +
        "With soft approvals, before a destructive or irreversible command, re-read the live targets, " +
        "show the exact command and working directory to the user, and wait for a fresh reply in chat. " +
        "Use file_archive for recoverable local deletion. " +
        "When OWNER_COMMAND_POLICY=direct, the configured owner may run build verification commands " +
        "(npm install, npm run build, npx tsc --noEmit, and tests) without a second approval; " +
        "directory confinement, timeouts, output limits, cancellation, and Git confirmation remain active.",
      inputSchema: {
        command: z.string().min(1).max(32_768),
        workdir: z.string().optional(),
        timeout: z.number().int().positive().optional().describe("Milliseconds. Omit for unlimited background execution unless a panel limit applies. Polling does not extend deadlines."),
        confirmationToken: z.string().min(1).max(16_384).optional(),
        background: z.boolean().optional().describe("Run in background and return a taskId if it does not finish within initialWaitMs. Recommended for builds and CLI agents (codex, claude, agy, cargo)."),
        initialWaitMs: z.number().int().min(0).max(MAX_POLL_WAIT_MS).optional().describe(`When background=true, wait up to this many ms (default ${DEFAULT_INITIAL_WAIT_MS}, max ${MAX_POLL_WAIT_MS}) for fast completion before returning taskId.`),
      },
    },
    async (args, ctx) => {
      const accessError = authorizeToolCall("execute_command", args);
      if (accessError) return accessError;
      return executeCommand(args, ctx);
    },
  );
}
