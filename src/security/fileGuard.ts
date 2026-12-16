/**
 * File-type and sensitive-file protection.
 *
 * Applies the configured file type policy. Sensitive files are classified here
 * and gated by configurable consent in `consent.ts`.
 */

import path from "node:path";
import { accessMode } from "./accessMode.js";
import { BLOCKED_EXTENSIONS, isOwnerClientId, OWNER_USER_ID, SENSITIVE_PATTERNS } from "../config.js";
import { getRequestClientId, getRequestUserId } from "./requestContext.js";

/**
 * Returns true if the file path has a blocked extension.
 */
export function isBlockedExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return BLOCKED_EXTENSIONS.has(ext);
}

/**
 * Returns true if the file path matches a sensitive file pattern.
 */
export function isSensitiveFile(filePath: string): boolean {
  const normalizedPath = filePath.replace(/\\/g, "/");
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(normalizedPath));
}

const scripts = new Set([".ps1", ".bat", ".cmd", ".vbs", ".sh"]);

export function checkFileAccess(
  filePath: string,
  operation: "read" | "write",
): string | null {
  if (accessMode === "readonly" && operation === "write") return "Read-only mode prohibits writes.";
  if (isBlockedExtension(filePath)) {
    const ext = path.extname(filePath).toLowerCase();
    // Only transport-verified owner credentials receive opt-in exceptions.
    // Missing or unbound callers use the original file type rules.
    const owner = Boolean(OWNER_USER_ID && getRequestUserId() === OWNER_USER_ID &&
      isOwnerClientId(getRequestClientId()));
    if (owner && (accessMode === "open" ||
        (accessMode !== "legacy" && scripts.has(ext) &&
          (operation === "read" || accessMode === "trusted")))) return null;
    return `File type "${ext}" is blocked for ${operation} operations.`;
  }

  return null;
}
