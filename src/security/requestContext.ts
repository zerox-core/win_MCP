/**
 * Per-request context — propagates transport credentials and request identity
 * to tool handlers via AsyncLocalStorage.
 *
 * Why this exists
 * ---------------
 * The previous design used a module-level `let currentToken` that the auth
 * middleware wrote and tool handlers read.  Under concurrent requests the
 * variable was a race: handler A's token would frequently be attributed to
 * handler B's tool call in the audit log, and the value never reset between
 * requests, so a later unauthenticated request could inherit the last
 * successful token.
 *
 * AsyncLocalStorage provides a real per-async-context store. The route in
 * `index.ts` wraps `handler.fetch()` in `runWithRequestContext()` so every
 * await downstream sees the correct token and identity, no matter how many
 * other requests are in flight.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Request } from "express";
import {
  ALL_PAIRED_CLIENTS_FULL_ACCESS,
  AUTH_EMAIL_HEADER,
  AUTH_USER_HEADER,
  AUTH_USER_QUERY_PARAM,
  GEMINI_ALL_DRIVES_CLIENT_ID,
  isOwnerClientId,
  OWNER_USER_ID,
} from "../config.js";
import { verifiedPairedClientId } from "./auth.js";
import type { CanonicalDirectoryRoot } from "./directoryRoots.js";

export interface RequestContext {
  /** Raw Bearer token from the Authorization header (already validated). */
  token: string;
  /** Request identity supplied by the configured trusted header/query source. */
  userId: string | null;
  /** Optional email supplied by the configured trusted header. */
  email: string | null;
  /**
   * Paired client id this request authenticated with, when it used a pairing
   * key rather than the shared token. Undefined for shared-token and anonymous
   * calls.
   *
   * Carried here because the verified id lives on the Express request in a
   * WeakMap, which a tool handler cannot reach. Authorisation that must
   * distinguish "which paired client" (rather than "which claimed user") reads
   * this, so it cannot be forged with a header.
   */
  clientId?: string;
  /** Current-call directory roots granted with allow_once. Never persisted. */
  authorizedDirectoryRoots?: CanonicalDirectoryRoot[];
}

const storage = new AsyncLocalStorage<RequestContext>();

function readIdentityValue(value: unknown): string | null {
  const firstValue = Array.isArray(value) ? value[0] : value;
  if (typeof firstValue !== "string") return null;
  const trimmed = firstValue.trim();
  return trimmed || null;
}

export function extractRequestContext(req: Request): RequestContext {
  const headerUserId = readIdentityValue(req.get(AUTH_USER_HEADER));
  const queryUserId = AUTH_USER_QUERY_PARAM
    ? readIdentityValue(req.query[AUTH_USER_QUERY_PARAM])
    : null;
  const claimedUserId = headerUserId ?? queryUserId;
  // The owner name is reserved: claiming it is only honoured from a client that
  // is actually configured as an owner. Any of the owner clients qualifies —
  // the same user reaching the machine from several agents keeps one identity.
  const ownerClaimDenied = Boolean(
    OWNER_USER_ID &&
      claimedUserId === OWNER_USER_ID &&
      !isOwnerClientId(verifiedPairedClientId(req)),
  );
  const clientId = verifiedPairedClientId(req);
  return {
    token: (req as Request & { authToken?: string }).authToken ?? "",
    userId: ownerClaimDenied ? null : claimedUserId,
    email: readIdentityValue(req.get(AUTH_EMAIL_HEADER)),
    ...(clientId ? { clientId } : {}),
  };
}

/**
 * Run `fn` inside a request context visible to all downstream tool handlers.
 */
export function runWithRequestContext<T>(
  context: RequestContext,
  fn: () => T | Promise<T>
): T | Promise<T> {
  return storage.run(context, fn);
}

/**
 * Read the current request's token.  Returns "" when called outside any
 * request context (e.g. from a startup hook or background interval).
 *
 * Intended callers: the audit logger, which records a sha256(token)[:12]
 * hash so log files never store raw credentials.
 */
export function getRequestToken(): string {
  const ctx = storage.getStore();
  return ctx?.token ?? "";
}

export function getRequestUserId(): string | null {
  return storage.getStore()?.userId ?? null;
}

/**
 * Paired client id this request authenticated with, or null when it used the
 * shared token / no credential.
 *
 * Unlike `getRequestUserId()`, this value cannot be influenced by a request
 * header: it comes from a successful constant-time match against a stored key
 * digest. Use it for any decision where "which client" matters.
 */
export function getRequestClientId(): string | null {
  return storage.getStore()?.clientId ?? null;
}

export function hasFullDriveAccess(userId = getRequestUserId()): boolean {
  const clientId = getRequestClientId();
  if (!clientId || userId !== getRequestUserId()) return false;
  return ALL_PAIRED_CLIENTS_FULL_ACCESS || Boolean(GEMINI_ALL_DRIVES_CLIENT_ID &&
    userId === OWNER_USER_ID && clientId.toLowerCase() === GEMINI_ALL_DRIVES_CLIENT_ID);
}

export function getRequestEmail(): string | null {
  return storage.getStore()?.email ?? null;
}

export function rememberRequestDirectoryRoots(roots: CanonicalDirectoryRoot[]): void {
  const context = storage.getStore();
  if (!context) return;
  context.authorizedDirectoryRoots = roots.map((root) => ({ ...root }));
}

export function getRequestDirectoryRoots(): CanonicalDirectoryRoot[] {
  return (storage.getStore()?.authorizedDirectoryRoots ?? []).map((root) => ({ ...root }));
}
