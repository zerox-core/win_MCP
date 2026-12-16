import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CanonicalDirectoryRoot } from "../security/directoryRoots.js";
import { isInsideDirectory, resolveThroughExistingAncestor } from "../security/directoryRoots.js";
import { moveToTrash } from "../security/trash.js";
import { BinaryArtifactStore, ArtifactStoreError } from "./store.js";
import type { ArtifactId } from "./types.js";

export interface MaterializeResult {
  artifact: ArtifactId;
  target: string;
  replaced: boolean;
}

/**
 * Find the authorized root containing `target` and the anchor (the logical or
 * physical root spelling the caller used) from which the no-symlink walk in
 * `safeTarget` starts. The resolved target must always sit inside the physical
 * root; a symlinked root prefix (e.g. macOS /var -> /private/var) therefore
 * no longer makes every destination unreachable.
 */
function rootFor(
  target: string,
  roots: readonly CanonicalDirectoryRoot[],
): { root: CanonicalDirectoryRoot; anchor: string } | null {
  let physical: string;
  try {
    physical = resolveThroughExistingAncestor(target);
  } catch {
    return null;
  }
  for (const root of roots) {
    if (!isInsideDirectory(physical, root.physicalRoot)) continue;
    if (isInsideDirectory(target, root.logicalRoot)) return { root, anchor: root.logicalRoot };
    if (isInsideDirectory(target, root.physicalRoot)) return { root, anchor: root.physicalRoot };
  }
  return null;
}

function safeTarget(target: string, anchor: string): boolean {
  const parent = path.dirname(target);
  if (!fs.existsSync(parent) || !fs.lstatSync(parent).isDirectory()) return false;
  let cursor = anchor;
  for (const part of path.relative(anchor, parent).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    if (fs.lstatSync(cursor).isSymbolicLink()) return false;
  }
  try { return !fs.lstatSync(target).isSymbolicLink(); } catch { return true; }
}

export function materializeArtifact(request: {
  store: BinaryArtifactStore;
  artifact: ArtifactId;
  target: string;
  authorizedRoots: readonly CanonicalDirectoryRoot[];
  overwrite: "refuse" | "replace_with_backup";
}): MaterializeResult {
  const target = path.resolve(request.target);
  const match = rootFor(target, request.authorizedRoots);
  if (!match || !safeTarget(target, match.anchor)) throw new ArtifactStoreError("BINARY_ARTIFACT_STORE_FAILED", "Artifact destination is denied.");
  const exists = fs.existsSync(target);
  if (exists && request.overwrite === "refuse") throw new ArtifactStoreError("BINARY_ARTIFACT_STORE_FAILED", "Artifact destination exists.");
  const temp = `${target}.${process.pid}.${crypto.randomUUID()}.artifact.tmp`;
  try {
    const metadata = request.store.copyArtifactTo(request.artifact, temp);
    if (exists) {
      const backup = moveToTrash(target);
      if (!backup) throw new Error("Existing file could not be backed up.");
    }
    fs.renameSync(temp, target);
    return { artifact: metadata.artifact, target, replaced: exists };
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    if (error instanceof ArtifactStoreError) throw error;
    throw new ArtifactStoreError("BINARY_ARTIFACT_STORE_FAILED", "Artifact materialization failed.");
  }
}
