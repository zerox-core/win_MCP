import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { APPROVAL_DATA_DIR } from "../config.js";
import { digestArguments, requestApproval } from "../security/approval.js";
import { containsInternalApprovalPath } from "../security/approvalStore.js";
import { isInsideDirectory, isManualArchivePath, MANUAL_ARCHIVE_DIR, overlapsServiceRoot, pathKey } from "../security/directoryRoots.js";
import { inspectPathBoundary } from "../security/pathGuard.js";
import { getRequestUserId } from "../security/requestContext.js";
import { authorizeOwnerToolCall } from "../security/toolAccess.js";
import { resolvePathsGuardAndAuthorize } from "./helpers.js";
import { toolError, toolJson } from "./results.js";

const TOOL = "file_archive";
const DATA_DIR = path.join(APPROVAL_DATA_DIR, "file-archives");
const targetSchema = z.string().min(1).max(1024);
const archiveSchema = z.strictObject({
  owner: z.string().min(1),
  sources: z.array(targetSchema).min(1).max(32),
});
const inputSchema = z.strictObject({
  action: z.enum(["archive", "inspect", "restore", "purge"]),
  paths: z.array(targetSchema).min(1).max(32).optional(),
  archiveId: z.uuidv4().optional(),
});

function storagePath(source: string, archiveId: string, index: number): string {
  const root = path.parse(source).root;
  return path.join(root, MANUAL_ARCHIVE_DIR, archiveId, String(index));
}

function existingStat(candidate: string): fs.Stats | undefined {
  try { return fs.lstatSync(candidate); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function plainPath(candidate: string): void {
  const stat = fs.lstatSync(candidate);
  if (stat.isSymbolicLink() || pathKey(fs.realpathSync(candidate)) !== pathKey(candidate)) {
    throw new Error("Archive path resolves through a link: " + candidate);
  }
}

function ensureArchiveParent(staged: string): void {
  const parent = path.dirname(staged);
  const base = path.dirname(parent);
  if (!existingStat(base)) fs.mkdirSync(base, { mode: 0o700 });
  plainPath(base);
  if (!existingStat(parent)) fs.mkdirSync(parent, { mode: 0o700 });
  plainPath(parent);
}

function rejectSource(source: string): void {
  const root = path.parse(source).root;
  if (source === root || isManualArchivePath(source) || containsInternalApprovalPath(source) ||
      overlapsServiceRoot(source)) {
    throw new Error("Archive target is a protected path: " + source);
  }
}

function readEntries(sources: string[], archiveId: string) {
  return sources.map((source, index) => {
    rejectSource(source);
    const staged = storagePath(source, archiveId, index);
    const stat = existingStat(staged);
    if (stat) plainPath(staged);
    return { source, staged, stat };
  });
}

async function fileArchive(args: z.infer<typeof inputSchema>, ctx: ServerContext) {
  const denied = authorizeOwnerToolCall(TOOL, args);
  if (denied) return denied;
  const owner = getRequestUserId()!;
  if (args.action === "archive") {
    if (!args.paths || args.archiveId) return toolError("INVALID_ARGUMENT", "Provide paths for archive.");
    const guard = await resolvePathsGuardAndAuthorize(TOOL, args.paths.map(inputPath => ({
      argName: "path", inputPath, scope: "file", operation: "write", access: "write",
    })), args, ctx);
    if (!guard.ok) return guard.result ?? toolError("OUTSIDE_ALLOWED_DIRS", guard.error ?? "Invalid archive target.");
    const sources = guard.paths.map(entry => entry.resolvedPath);
    for (const [index, source] of sources.entries()) {
      rejectSource(source);
      const original = inspectPathBoundary(guard.paths[index].inputPath, owner);
      if (original.status !== "denied") plainPath(original.logicalPath);
      const stat = fs.lstatSync(source);
      if (!stat.isFile() && !stat.isDirectory()) return toolError("INVALID_ARGUMENT", "Archive accepts regular files and directories.");
      if (sources.some((other, otherIndex) => index !== otherIndex && isInsideDirectory(source, other))) {
        return toolError("INVALID_ARGUMENT", "Archive paths must be distinct and must not overlap.");
      }
    }
    const archiveId = randomUUID();
    const entries = readEntries(sources, archiveId);
    for (const { staged } of entries) ensureArchiveParent(staged);
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(DATA_DIR, archiveId + ".json"), JSON.stringify({ owner, sources }), { flag: "wx", mode: 0o600 });
    const results = entries.map(({ source, staged }) => {
      try {
        fs.renameSync(source, staged);
        return { path: source, status: "archived" };
      } catch {
        return { path: source, status: "archive_failed" };
      }
    });
    return toolJson({ archiveId, count: results.filter(item => item.status === "archived").length, entries: results });
  }

  const archiveId = args.archiveId;
  if (!archiveId || args.paths) return toolError("INVALID_ARGUMENT", "Provide an archiveId for this action.");
  const recordPath = path.join(DATA_DIR, archiveId + ".json");
  if (!existingStat(recordPath)) return toolError("INVALID_ARGUMENT", "Archive batch was not found.");
  const record = archiveSchema.parse(JSON.parse(fs.readFileSync(recordPath, "utf8")));
  if (record.owner !== owner) return toolError("OWNER_REQUIRED", "Archive belongs to another owner.");
  const entries = readEntries(record.sources, archiveId);
  const archived = entries.filter(entry => entry.stat);
  if (args.action === "inspect") {
    return toolJson({ archiveId, count: archived.length, paths: archived.map(entry => entry.source) });
  }
  if (args.action === "purge") {
    if (!archived.length) return toolJson({ archiveId, count: 0, entries: [] });
    const target = archived.map(({ source, stat }) => [source, stat!.ino, stat!.mtimeMs, stat!.size]);
    const approval = await requestApproval(ctx, {
      tool: TOOL,
      userId: owner,
      subject: { kind: "paths", key: digestArguments([archiveId, target]), display: archived.map(entry => entry.source).join("\n") },
      argsDigest: digestArguments(args),
      decisionMode: "single_use",
      reasons: ["Permanently delete " + archived.length + " archived targets. Re-read this batch and its exact paths before approving."],
    });
    if (approval !== true) return approval;
    const current = readEntries(record.sources, archiveId).filter(entry => entry.stat);
    if (digestArguments(current.map(({ source, stat }) => [source, stat!.ino, stat!.mtimeMs, stat!.size])) !== digestArguments(target)) {
      return toolError("APPROVAL_DENIED", "Archive changed after review. Inspect the batch and request fresh approval.");
    }
  }
  const results = archived.map(({ source, staged }) => {
    try {
      if (args.action === "restore") {
        if (existingStat(source)) return { path: source, status: "restore_conflict" };
        plainPath(path.dirname(source));
        fs.renameSync(staged, source);
        return { path: source, status: "restored" };
      }
      fs.rmSync(staged, { recursive: true });
      return { path: source, status: "purged" };
    } catch {
      return { path: source, status: args.action + "_failed" };
    }
  });
  return toolJson({ archiveId, count: results.filter(item => item.status === "restored" || item.status === "purged").length, entries: results });
}

export function registerFileArchiveTool(server: McpServer): void {
  server.registerTool(TOOL, {
    description: "Archive files or directories by exact path for recovery. Inspect or restore by archiveId. Before purge, inspect the current batch, show the paths and ask the user to confirm permanent deletion. Use this tool for recoverable deletions.",
    annotations: { destructiveHint: true },
    inputSchema,
  }, async (args, ctx) => {
    try { return await fileArchive(args, ctx); } catch (error) {
      return toolError("INVALID_ARGUMENT", error instanceof Error ? error.message : "File archive operation failed.");
    }
  });
}
