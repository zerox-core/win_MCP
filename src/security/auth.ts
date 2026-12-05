/**
 * Bearer Token authentication — Express middleware.
 *
 * Verifies a shared Bearer token or a per-client pairing key. Only a
 * verified pairing key can identify a client for owner binding.
 */

import type { Request, Response, NextFunction } from "express";
import crypto from "node:crypto";
import {
  AUTH_EMAIL_HEADER,
  AUTH_ENABLED,
  AUTH_USER_HEADER,
  MCP_AUTH_TOKEN,
  OWNER_CLIENT_ID,
  isOwnerClientId,
  RATE_LIMIT_PER_MIN,
} from "../config.js";
import { checkRateLimit } from "./rateLimit.js";
import { logger } from "./logger.js";

/**
 * Optional verifier for the persistent per-install client key minted by the
 * pairing flow. Injected rather than imported so the middleware stays testable
 * and so `AUTH_MODE` continues to work without a pairing store.
 */
let resolvePairedClientId: ((candidate: string) => string | undefined) | undefined;
let hasPairedClients: (() => boolean) | undefined;
const pairedClientIds = new WeakMap<Request, string>();

export function setClientKeyVerifier(
  resolveId: (candidate: string) => string | undefined,
  pairedClientsExist?: () => boolean,
): void {
  resolvePairedClientId = resolveId;
  hasPairedClients = pairedClientsExist;
}

export function verifiedPairedClientId(req: Request): string | undefined {
  return pairedClientIds.get(req);
}

const CORS_HEADERS = [
  "Content-Type",
  "Authorization",
  "MCP-Protocol-Version",
  "MCP-Method",
  "MCP-Name",
  "Mcp-Session-Id",
  AUTH_USER_HEADER,
  AUTH_EMAIL_HEADER,
].reduce<string[]>((headers, header) => {
  const trimmed = header.trim();
  if (trimmed && !headers.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) {
    headers.push(trimmed);
  }
  return headers;
}, []);

/**
 * Extract the Bearer token from the Authorization header.
 */
export function extractToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function tokenMatches(candidate: string, expected: string): boolean {
  const candidateBuffer = Buffer.from(candidate, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  return (
    candidateBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(candidateBuffer, expectedBuffer)
  );
}

/**
 * True when the candidate is a valid transport credential.
 *
 * Two credentials are accepted: the operator-configured shared token
 * (`MCP_AUTH_TOKEN`) and the per-client key issued through pairing. Both are
 * compared in constant time.
 *
 * A supplied-but-wrong token fails. The legacy local bootstrap allows an empty
 * token only while there is no shared token, owner binding, or paired client.
 */
function verifyCredential(token: string | null | undefined): { clientId?: string } | undefined {
  if (token) {
    if (MCP_AUTH_TOKEN && tokenMatches(token, MCP_AUTH_TOKEN)) return {};
    const clientId = resolvePairedClientId?.(token);
    return clientId ? { clientId } : undefined;
  }
  return !AUTH_ENABLED && !OWNER_CLIENT_ID && !hasPairedClients?.() ? {} : undefined;
}

export function isAuthorizedToken(token: string | null | undefined): boolean {
  return verifyCredential(token) !== undefined;
}

export function isBoundOwnerToken(token: string | null | undefined): boolean {
  // Any of the configured owner clients counts: ownership is a property of the
  // user, not of the one device they happened to pair first.
  return isOwnerClientId(verifyCredential(token)?.clientId);
}

export function corsPreflight(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  res.set("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") {
    res.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.set("Access-Control-Allow-Headers", CORS_HEADERS.join(", "));
    res.status(204).end();
    return;
  }
  next();
}

/**
 * Combined auth + rate-limit middleware for the MCP endpoint.
 *
 * 1. If auth is enabled, validates the Bearer token.
 * 2. Rate-limits requests per token (or per IP if no token).
 *
 * On success the validated token is forwarded to `next()` so the route
 * handler can include it in the AsyncLocalStorage request context.
 */
export function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const token = extractToken(req.headers.authorization);

  const credential = verifyCredential(token);
  if (!credential) {
    logger.warn("transport_authentication_failed", { ip: req.ip });
    res.status(401).json({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message: "Unauthorized: invalid or missing Bearer token",
      },
      id: null,
    });
    return;
  }

  // --- Rate limit check ---
  const rateLimitKey = token || req.ip || "unknown";
  const rateLimitResult = checkRateLimit(rateLimitKey);

  if (!rateLimitResult.allowed) {
    logger.warn("rate_limit_exceeded", {
      ip: req.ip,
      bearerAuthenticated: Boolean(token),
    });
    res.set("Retry-After", String(Math.ceil((rateLimitResult.resetAt - Date.now()) / 1000)));
    res.status(429).json({
      jsonrpc: "2.0",
      error: {
        code: -32002,
        message: "Rate limit exceeded. Too many requests.",
      },
      id: null,
    });
      return;
  }

  // Attach rate-limit headers (limit reflects the configured value, not a
  // hardcoded 60 — a previous version drifted from RATE_LIMIT_PER_MIN).
  res.set("X-RateLimit-Limit", String(RATE_LIMIT_PER_MIN));
  res.set("X-RateLimit-Remaining", String(rateLimitResult.remaining));

  // Stash the validated token on the request for the route handler to pick up
  // and propagate via AsyncLocalStorage (see security/requestContext.ts).
  (req as Request & { authToken?: string }).authToken = token || "";
  if (credential.clientId) pairedClientIds.set(req, credential.clientId);

  next();
}
