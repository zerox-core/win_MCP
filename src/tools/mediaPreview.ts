import crypto from "node:crypto";

export interface PreviewMediaEntry {
  bytes: Buffer;
  mimeType: string;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_ENTRIES = 24;
const TOKEN_RE = /^[a-f0-9]{64}$/;

const store = new Map<string, PreviewMediaEntry>();

function pruneExpired(now = Date.now()): void {
  for (const [token, entry] of store.entries()) {
    if (entry.expiresAt <= now) {
      store.delete(token);
    }
  }
}

setInterval(() => pruneExpired(), 60_000).unref?.();

export function storePreviewMedia(
  bytes: Buffer,
  mimeType = "image/png",
  ttlMs = DEFAULT_TTL_MS,
): { token: string; path: string; expiresAt: number; expiresInSec: number } {
  const now = Date.now();
  pruneExpired(now);
  while (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (!oldest) break;
    store.delete(oldest);
  }
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = now + ttlMs;
  store.set(token, { bytes, mimeType, expiresAt });
  return {
    token,
    path: `/media/${token}.png`,
    expiresAt,
    expiresInSec: Math.round(ttlMs / 1000),
  };
}

export function getPreviewMedia(token: string): PreviewMediaEntry | null {
  if (!TOKEN_RE.test(token)) return null;
  const entry = store.get(token);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    store.delete(token);
    return null;
  }
  return entry;
}

export function buildPreviewUrl(mediaPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicitBase = env.PUBLIC_BASE_URL?.trim();
  if (explicitBase && /^https?:\/\//i.test(explicitBase)) {
    return `${explicitBase.replace(/\/+$/, "")}${mediaPath}`;
  }
  const host = env.PUBLIC_HOST?.trim();
  if (host) {
    const base = /^https?:\/\//i.test(host) ? host : `https://${host}`;
    return `${base.replace(/\/+$/, "")}${mediaPath}`;
  }
  const port = env.PORT?.trim() || "3000";
  return `http://127.0.0.1:${port}${mediaPath}`;
}
