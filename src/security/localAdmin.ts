/**
 * Loopback-only administration for the local control panel.
 *
 * Why this exists
 * ---------------
 * The panel (`panel/server.mjs`) is a separate process from the MCP server. It
 * needs to list and revoke paired clients so the operator can drop a device
 * without opening an AI client and typing an owner-only command. It cannot use
 * the owner key — the panel deliberately holds no client credential.
 *
 * Editing `clients.json` behind the server's back would not work either: the
 * registry keeps the authoritative list in memory and rewrites the whole file
 * on every persist, so an out-of-band edit is silently reverted on the next
 * request that touches `lastUsedAt`.
 *
 * So the server exposes a narrow local-only surface, gated on two independent
 * conditions that a request arriving through the public tunnel cannot satisfy:
 *
 *   1. the TCP peer and the `Host` header must both be loopback, and
 *   2. the request must present the shared local admin secret.
 *
 * The secret is generated once, stored next to the other protected state
 * (mode 0600 in the approval data directory), and read by the panel from the
 * same place. `X-Forwarded-For` is deliberately ignored: behind cloudflared the
 * peer is the local connector, so trusting that header would turn a public
 * request into an "internal" one.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Request } from "express";
import { logger } from "./logger.js";

const ADMIN_SECRET_FILE = "local-admin.secret";
const SECRET_BYTES = 32;

/** Header the panel uses to present the shared secret. */
export const LOCAL_ADMIN_HEADER = "x-winmcp-local-admin";

let cachedSecret: string | null = null;

function secretPath(dataDir: string): string {
  return join(dataDir, ADMIN_SECRET_FILE);
}

/**
 * Read the local admin secret, creating it on first use.
 *
 * Reusing an existing file matters: the panel may start before or after the
 * server, and both must agree without a coordination protocol.
 */
export function loadOrCreateLocalAdminSecret(dataDir: string): string {
  if (cachedSecret) return cachedSecret;

  const file = secretPath(dataDir);
  try {
    if (existsSync(file)) {
      const existing = readFileSync(file, "utf8").trim();
      if (existing.length >= 32) {
        cachedSecret = existing;
        return existing;
      }
      // A truncated or unreadable secret is treated as absent and replaced;
      // keeping it would leave the panel unable to authenticate forever.
      logger.warn("local_admin_secret_unusable", { file });
    }
  } catch (error) {
    logger.warn("local_admin_secret_read_failed", {
      file,
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const secret = randomBytes(SECRET_BYTES).toString("hex");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${secret}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows ACLs are applied by the parent directory; best effort here.
  }
  cachedSecret = secret;
  return secret;
}

/** Drop the cached value (tests, or after the file is replaced). */
export function resetLocalAdminSecretCache(): void {
  cachedSecret = null;
}

function isLoopbackAddress(value: string | undefined): boolean {
  if (!value) return false;
  const address = value.replace(/^::ffff:/i, "");
  return address === "127.0.0.1" || address === "::1" || address === "localhost";
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.trim().toLowerCase();
  // Strip a port if present. `[::1]:3000` is valid here.
  const bare = host.startsWith("[")
    ? host.slice(0, host.indexOf("]") + 1)
    : host.split(":")[0];
  return bare === "127.0.0.1" || bare === "[::1]" || bare === "localhost";
}

export type LocalAdminResult = { ok: true } | { ok: false; status: number; error: string };

/**
 * Decide whether a request may use the local-only administration surface.
 *
 * Both conditions fail closed and are logged at warn level, because reaching
 * this route from a non-loopback peer is either a misconfiguration or an
 * attempt to escalate through the tunnel.
 */
export function authorizeLocalAdmin(req: Request, expectedSecret: string): LocalAdminResult {
  const peer = req.socket?.remoteAddress;
  if (!isLoopbackAddress(peer) || !isLoopbackHost(req.get("host"))) {
    logger.warn("local_admin_rejected_peer", {
      peer: peer ?? null,
      host: req.get("host") ?? null,
    });
    return { ok: false, status: 403, error: "loopback access only" };
  }

  const presented = req.get(LOCAL_ADMIN_HEADER) ?? "";
  if (!presented) {
    logger.warn("local_admin_rejected_missing_secret", { peer });
    return { ok: false, status: 401, error: "local admin secret required" };
  }

  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expectedSecret, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    logger.warn("local_admin_rejected_bad_secret", { peer });
    return { ok: false, status: 401, error: "local admin secret is not valid" };
  }

  return { ok: true };
}

/**
 * Assert loopback for callers that only need the peer/host check (no secret).
 *
 * Kept separate from `authorizeLocalAdmin` so the distinction between "on this
 * machine" and "proved it is the panel" stays explicit at each call site.
 */
export function assertLoopbackRequest(req: Request): boolean {
  return isLoopbackAddress(req.socket?.remoteAddress) && isLoopbackHost(req.get("host"));
}
