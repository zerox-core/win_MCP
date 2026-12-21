#!/usr/bin/env node
/**
 * WinMCP browser bridge — local relay between the agent and a Chrome profile.
 *
 * Why this exists
 * ---------------
 * Driving Chrome over `--remote-debugging-port` requires restarting the browser
 * and sets `navigator.webdriver`, and one Chrome process can only serve one
 * profile. A Chrome extension holding the `debugger` permission reaches the same
 * DevTools protocol from inside a running profile, per profile, without a restart
 * and without the automation flags that sites fingerprint.
 *
 * This process is the relay:
 *   agent (HTTP on loopback)  ->  this server  ->  WebSocket  ->  extension
 *                                                              -> chrome.debugger
 *
 * The extension dials in, so the bridge never needs an inbound port on the
 * browser side and never needs an extension id baked in at build time.
 *
 * Protocol: newline-free JSON messages, one object per WebSocket frame.
 *   extension -> server : { type: "hello", profile, tabId, url, title }
 *                         { type: "result", id, ok, data | error }
 *                         { type: "event", name, data }
 *   server -> extension : { type: "command", id, op, args }
 *
 * Security: binds 127.0.0.1 only, and every privileged HTTP call must present the token
 * from BRIDGE_TOKEN (generated on first run, stored under the data root at 0600).
 * A browser-control endpoint reachable by any local process would let anything
 * on the machine drive the user's logged-in sessions, so it is token-gated.
 */

import http from "node:http";
import { Worker } from "node:worker_threads";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.WINMCP_DATA_ROOT || path.join(HERE, "../.."));
const BRIDGE = path.join(ROOT, "browser-bridge");
const legacy = fs.existsSync(path.join(ROOT, ".git")) && path.resolve(HERE, "../..") !== ROOT;
const EXT = path.join(BRIDGE, legacy ? "installed-extension" : "extension");
const TOKEN_FILE = path.resolve(ROOT, process.env.BROWSER_BRIDGE_TOKEN_FILE || "browser-bridge/server/bridge-token.txt");
const AUTO_CONFIG_FILE = path.join(EXT, "auto-config.json");
const source = path.resolve(HERE, "../extension");
const files = ["manifest.json", "background.js", "control-session.mjs", "popup.js", "popup.html"];

// Copy only code; keep local pairing and all other user files untouched.
// Repeating this on every slot start also restores the prior extension on rollback.
function syncExtension() {
  if (source === EXT) return;
  const updates = files.map(name => {
    const dest = path.join(EXT, name);
    const next = fs.readFileSync(path.join(source, name));
    const prev = fs.existsSync(dest) ? fs.readFileSync(dest) : null;
    return {dest, next, prev};
  }).filter(({next, prev}) => !next.equals(prev ?? Buffer.alloc(0)));
  const done = [];
  try {
    for (const item of updates) {
      replaceFile(item.dest, item.next);
      done.push(item);
    }
  } catch (failure) {
    for (const {dest, prev} of done.reverse()) {
      if (prev === null) fs.unlinkSync(dest);
      else replaceFile(dest, prev);
    }
    throw failure;
  }
}
function replaceFile(dest, bytes) {
  const temp = dest + "." + crypto.randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, bytes, {flag:"wx", mode:0o600});
    fs.renameSync(temp, dest);
  } finally {
    fs.rmSync(temp, {force:true});
  }
}
for (const dir of [BRIDGE, EXT, path.dirname(TOKEN_FILE)]) {
  fs.mkdirSync(dir, {recursive:true});
  if (fs.lstatSync(dir).isSymbolicLink()) throw Error("Unexpected link in bridge data directory");
}
const PORT = Number(process.env.BRIDGE_PORT || 9334);
const HOST = "127.0.0.1";

// ---------------------------------------------------------------------------
// Token
// ---------------------------------------------------------------------------

function loadToken() {
  if (process.env.BROWSER_BRIDGE_TOKEN?.trim()) return process.env.BROWSER_BRIDGE_TOKEN.trim();
  if (process.env.BRIDGE_TOKEN) return process.env.BRIDGE_TOKEN;
  try {
    const existing = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (existing) return existing;
    throw Error("Existing bridge token file is empty; refusing to replace pairing.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(TOKEN_FILE, token, { flag: "wx", encoding: "utf8", mode: 0o600 });
  return token;
}

const TOKEN = loadToken();
function syncExtensionAutoConfig(token) {
  if (process.env.BRIDGE_SKIP_AUTO_CONFIG === "1") return;
  const existing = fs.existsSync(AUTO_CONFIG_FILE) ? JSON.parse(fs.readFileSync(AUTO_CONFIG_FILE,"utf8").replace(/^\uFEFF/,"")) : {};
  if (existing.port === PORT && existing.token === token) return;
  replaceFile(AUTO_CONFIG_FILE, JSON.stringify({ ...existing, port: PORT, token }, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// WebSocket (RFC 6455, no dependencies)
// ---------------------------------------------------------------------------

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function acceptKey(clientKey) {
  return crypto.createHash("sha1").update(clientKey + WS_GUID).digest("base64");
}

/** Parse one client frame. Returns { fin, opcode, payload, rest } or null if short. */
function readFrame(buffer) {
  if (buffer.length < 2) return null;
  const first = buffer[0];
  const second = buffer[1];
  const fin = (first & 0x80) !== 0;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let length = second & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const high = buffer.readUInt32BE(2);
    const low = buffer.readUInt32BE(6);
    length = high * 2 ** 32 + low;
    offset = 10;
  }
  const maskOffset = offset;
  if (masked) offset += 4;
  if (buffer.length < offset + length) return null;
  const payload = Buffer.alloc(length);
  buffer.copy(payload, 0, offset, offset + length);
  if (masked) {
    for (let i = 0; i < length; i += 1) payload[i] ^= buffer[maskOffset + (i % 4)];
  }
  return { fin, opcode, payload, rest: buffer.subarray(offset + length) };
}

/** Encode a server->client frame (never masked). */
function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const length = data.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(length, 6);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, data]);
}

// ---------------------------------------------------------------------------
// Extension connection registry
// ---------------------------------------------------------------------------

/** One entry per connected extension (i.e. per Chrome profile). */
const clients = new Map();
let sequence = 0;
const HELLO_TIMEOUT_MS = 10_000;
const STALE_CLIENT_MS = 90_000;
const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;

function send(ws, message) {
  if (ws.destroyed) return;
  try {
    ws.write(encodeFrame(0x1, JSON.stringify(message)));
  } catch {
    /* connection already gone */
  }
}

function activeClients() {
  const now = Date.now();
  const live = [];
  for (const [id, c] of clients.entries()) {
    if (c.ws.destroyed || now - c.lastSeenAt > STALE_CLIENT_MS) {
      evictClient(id, "stale or closed connection");
      continue;
    }
    if (!c.identified) continue;
    live.push(c);
  }
  return live;
}

function evictClient(clientId, reason = "extension disconnected") {
  const record = clients.get(clientId);
  if (!record) return;
  clients.delete(clientId);
  if (record.helloTimer) {
    clearTimeout(record.helloTimer);
    record.helloTimer = null;
  }
  for (const [, pending] of record.pending) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason));
  }
  record.pending.clear();
  if (!record.ws.destroyed) {
    try {
      record.ws.destroy();
    } catch {
      /* ignore */
    }
  }
  log(`extension removed (${clientId}, profile=${record.profile}): ${reason}`);
}

function describeClients() {
  return activeClients().map((c) => ({
    profile: c.profile,
    version: c.version ?? null,
    attachedTabId: c.attachedTabId ?? null,
    controlPaused: c.controlPaused ?? null,
    releaseAt: c.releaseAt ?? null,
    ...(c.email ? { email: c.email } : {}),
    ...(c.instanceId ? { instanceId: c.instanceId } : {}),
    url: c.url,
    title: c.title,
    tabId: c.tabId,
    connectedAt: c.connectedAt,
    pending: c.pending.size + (c.resizing ?? 0),
    captureProtocol: c.captureProtocol ?? 0,
  }));
}

/**
 * Pick the extension to drive. With one profile connected this is trivial; with
 * several, a caller must say which, because silently picking one would act on
 * the wrong account.
 */
function pickClient(requested) {
  const all = activeClients();
  if (all.length === 0) {
    throw Object.assign(new Error("no browser profile is connected"), { status: 503 });
  }
  if (requested) {
    const match = all.find((c) => c.profile === requested);
    if (!match) {
      throw Object.assign(
        new Error(`profile ${requested} is not connected (have: ${all.map((c) => c.profile).join(", ")})`),
        { status: 404 },
      );
    }
    return match;
  }
  if (all.length > 1) {
    throw Object.assign(
      new Error(`multiple profiles connected (${all.map((c) => c.profile).join(", ")}); specify profile`),
      { status: 409 },
    );
  }
  return all[0];
}

function callExtension(client, op, args, timeoutMs = 30_000) {
  const id = `c${++sequence}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.pending.delete(id);
      reject(Object.assign(new Error(`extension timed out after ${timeoutMs}ms on ${op}`), { status: 504 }));
    }, timeoutMs);
    client.pending.set(id, { resolve, reject, timer });
    send(client.ws, { type: "command", id, op, args: args ?? {} });
  });
}

// ---------------------------------------------------------------------------
// HTTP API (loopback + token)
// ---------------------------------------------------------------------------

function authorized(req) {
  const header = req.headers.authorization || "";
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function invalidCapture(reason) {
  throw Object.assign(new Error(reason), { status: 400 });
}

function pngSize(base64) {
  if (typeof base64 !== "string") throw new Error("No PNG returned");
  const head = Buffer.from(base64.slice(0, 32), "base64");
  if (head.length < 24 || head.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
      head.toString("ascii", 12, 16) !== "IHDR") throw new Error("Invalid PNG header");
  const width = head.readUInt32BE(16), height = head.readUInt32BE(20);
  if (!width || !height) throw new Error("Invalid PNG dimensions");
  return { width, height };
}

// A legacy, zoomed or changing viewport can return a native screenshot.
// Decoding/resampling must not block the bridge heartbeat or other profiles.
// Only encoded PNGs wait here. Never queue or replay extension commands.
const resizeWaiters = [];
let queuedChars = 0;
let resizing = 0;

function acquireResize(chars) {
  if (resizing < 2) {
    resizing++;
    return Promise.resolve();
  }
  const busy = () => Object.assign(new Error("Screenshot resizer busy"), { status: 503 });
  if (resizeWaiters.length >= 4 || queuedChars + chars > 32 * 1024 * 1024) throw busy();
  return new Promise((resolve, reject) => {
    queuedChars += chars;
    const grant = () => {
      clearTimeout(timer);
      queuedChars -= chars;
      resolve();
    };
    const timer = setTimeout(() => {
      const index = resizeWaiters.indexOf(grant);
      if (index < 0) return;
      resizeWaiters.splice(index, 1);
      queuedChars -= chars;
      reject(busy());
    }, 3000);
    resizeWaiters.push(grant);
  });
}

async function fitPng(client, data, width, height) {
  if (width * height > 34_000_000 || width > 16384 || height > 16384)
    throw new Error("Screenshot exceeds safe resize limits");
  let acquired = false;
  client.resizing = (client.resizing ?? 0) + 1;
  try {
    await acquireResize(data.length);
    acquired = true;
    if (clients.get(client.id) !== client) throw new Error("Browser disconnected before resize");
    return await new Promise((resolve, reject) => {
      const worker = new Worker(new URL("../../dist/tools/browserPngWorker.js", import.meta.url),
        { workerData: { base64: data, width, height }, resourceLimits: { maxOldGenerationSizeMb: 160 } });
      const timer = setTimeout(() => { void worker.terminate(); reject(new Error("Resize timed out")); }, 12000);
      worker.once("message", image => { clearTimeout(timer); resolve(image); });
      worker.once("error", err => { clearTimeout(timer); reject(err); });
      worker.once("exit", () => { clearTimeout(timer); reject(new Error("Resize ended without an image")); });
    });
  } finally {
    if (acquired) {
      const next = resizeWaiters.shift();
      if (next) next();
      else resizing--;
    }
    client.resizing--;
  }
}

async function capture(client, op, args, timeout) {
  const { tabId, resolution } = args;
  if (op === "wake") {
    if (!Number.isSafeInteger(tabId) || tabId <= 0 || Object.keys(args).some(k => k !== "tabId"))
      invalidCapture("wake accepts only a positive tabId");
    if (client.captureProtocol !== 1) {
      throw Object.assign(new Error("Reload the extension to enable wake; no full screenshot was taken"), { status: 409 });
    }
    const r = await callExtension(client, "wake", { tabId }, timeout);
    if (r?.tabId !== tabId || r.discarded !== true || r.captured !== true)
      throw new Error("Wake capture was not confirmed");
    return { ok: true, tabId, captured: true, discarded: true, mode: "wake", imageReturned: false };
  }
  if (resolution !== undefined && !["1080p", "original"].includes(resolution))
    invalidCapture("resolution must be 1080p or original");
  const data = await callExtension(client, "screenshot", args, timeout);
  // Do not reinterpret opaque, non-PNG responses from legacy workers.
  if (typeof data?.base64 !== "string" || !data.base64.startsWith("iVBORw0KGgo")) return data;
  const original = pngSize(data?.base64);
  const fallback = resolution !== "original" && (original.width > 1920 || original.height > 1080);
  if (fallback) data.base64 = await fitPng(client, data.base64, original.width, original.height);
  const { width, height } = pngSize(data.base64);
  data.dimensions = { width, height, viewportWidth: data.viewportWidth, viewportHeight: data.viewportHeight,
    mode: fallback ? "bridge-fit" : (resolution === "original" ? "original" : "fit") };
  return data;
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 8 * 1024 * 1024) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(chunk);
  }
  if (total === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  if (url.pathname === "/health") {
    return json(res, 200, { ok: true, service: "winmcp-browser-bridge", profiles: describeClients().map(
      ({profile,version,attachedTabId,controlPaused,releaseAt,captureProtocol}) => ({profile,version,attachedTabId,controlPaused,releaseAt,captureProtocol})
    ) });
  }

  if (!authorized(req)) {
    return json(res, 401, { ok: false, error: "unauthorized: send Authorization: Bearer <bridge token>" });
  }

  try {
    if (url.pathname === "/profiles") {
      return json(res, 200, { ok: true, profiles: describeClients() });
    }

    if (url.pathname === "/exec" && req.method === "POST") {
      const body = await readBody(req);
      const client = pickClient(body.profile);
      const data = body.op === "wake" || body.op === "screenshot"
        ? await capture(client, body.op, body.args ?? {}, body.timeoutMs)
        : await callExtension(client, body.op, body.args, body.timeoutMs);
      return json(res, 200, { ok: true, profile: client.profile, data });
    }

    return json(res, 404, { ok: false, error: "unknown path" });
  } catch (error) {
    return json(res, error.status || 500, { ok: false, error: error.message });
  }
});

// WebSocket upgrade for the extension dial-in.
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  // The extension is a browser context, so it cannot set an Authorization
  // header on the WebSocket. It proves itself with the token in the query
  // string instead; the listener is loopback-only.
  const provided = new URL(req.url, `http://${HOST}`).searchParams.get("token") || "";
  if (provided !== TOKEN) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }

  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  );

  const ws = socket;
  const clientId = `ext${++sequence}`;
  const record = {
    id: clientId,
    ws,
    profile: "unknown",
    instanceId: null,
    email: null,
    identified: false,
    url: null,
    title: null,
    tabId: null,
    connectedAt: new Date().toISOString(),
    lastSeenAt: Date.now(),
    helloTimer: null,
    pending: new Map(),
  };
  record.helloTimer = setTimeout(() => {
    if (!record.identified) {
      evictClient(clientId, "hello handshake timed out");
    }
  }, HELLO_TIMEOUT_MS);
  record.helloTimer.unref?.();
  clients.set(clientId, record);
  log(`extension connected (${clientId})`);

  let buffer = Buffer.alloc(0);
  let fragmentedChunks = null;
  let fragmentedBytes = 0;

  ws.on("data", (chunk) => {
    record.lastSeenAt = Date.now();
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const frame = readFrame(buffer);
      if (!frame) break;
      buffer = frame.rest;
      if (frame.opcode === 0x8) {
        ws.end();
        return;
      }
      if (frame.opcode === 0x9) {
        ws.write(encodeFrame(0xa, frame.payload));
        continue;
      }
      if (frame.opcode === 0xa) {
        continue;
      }

      let fullPayload = null;
      if (frame.opcode === 0x1) {
        if (frame.fin) {
          fragmentedChunks = null;
          fragmentedBytes = 0;
          fullPayload = frame.payload;
        } else {
          fragmentedChunks = [frame.payload];
          fragmentedBytes = frame.payload.length;
        }
      } else if (frame.opcode === 0x0 && fragmentedChunks) {
        fragmentedBytes += frame.payload.length;
        if (fragmentedBytes > MAX_WS_MESSAGE_BYTES) {
          fragmentedChunks = null;
          fragmentedBytes = 0;
          evictClient(clientId, "websocket message exceeded size limit");
          return;
        }
        fragmentedChunks.push(frame.payload);
        if (frame.fin) {
          fullPayload = Buffer.concat(fragmentedChunks);
          fragmentedChunks = null;
          fragmentedBytes = 0;
        }
      } else {
        continue;
      }

      if (!fullPayload) continue;
      let message;
      try {
        message = JSON.parse(fullPayload.toString("utf8"));
      } catch {
        continue;
      }
      handleExtensionMessage(record, message);
    }
  });

  ws.on("close", () => {
    evictClient(clientId, "extension disconnected");
  });
  ws.on("error", () => {
    evictClient(clientId, "extension socket error");
  });
});

function handleExtensionMessage(record, message) {
  record.lastSeenAt = Date.now();
  // Heartbeat from the extension. Its purpose is to keep the MV3 service worker
  // alive from the extension side; replying keeps the socket warm in both
  // directions. Nothing else depends on it.
  if (message.type === "hello" || (message.type === "control" && record.identified)) {
    if (message.type === "hello") record.version = typeof message.version === "string" ? message.version.slice(0, 32) : null;
    record.attachedTabId = Number.isInteger(message.attachedTabId) ? message.attachedTabId : null;
    record.controlPaused = typeof message.controlPaused === "boolean" ? message.controlPaused : null;
    record.releaseAt = Number.isFinite(message.releaseAt) ? message.releaseAt : null;
  }
  if (message.type === "ping") {
    send(record.ws, { type: "pong", at: Date.now() });
    return;
  }
  if (message.type === "hello") {
    const rawProfile = typeof message.profile === "string" && message.profile.trim()
      ? message.profile.trim()
      : null;
    if (!rawProfile) return;
    record.captureProtocol = message.captureProtocol === 1 ? 1 : 0;
    const instanceId = typeof message.instanceId === "string" && message.instanceId.trim()
      ? message.instanceId.trim()
      : null;
    const email = typeof message.email === "string" && message.email.trim()
      ? message.email.trim()
      : null;

    // Evict previous socket only when it is the SAME Chrome profile instance
    // (fallback to profile name only if neither socket sent instanceId).
    for (const [otherId, other] of clients.entries()) {
      if (otherId === record.id) continue;
      if (instanceId && other.instanceId) {
        if (other.instanceId === instanceId) {
          evictClient(otherId, `replaced by newer connection (${record.id})`);
        }
      } else if (!instanceId && !other.instanceId && other.profile === rawProfile) {
        evictClient(otherId, `replaced by newer connection (${record.id})`);
      }
    }

    // Disambiguate if two distinct Chrome profiles happen to share the same display label.
    let finalProfile = rawProfile;
    const collision = [...clients.values()].some(
      (other) => other.id !== record.id && other.identified && other.profile === finalProfile,
    );
    if (collision && instanceId) {
      finalProfile = `${rawProfile}#${instanceId.slice(0, 4)}`;
    }

    record.profile = finalProfile;
    record.instanceId = instanceId;
    record.email = email;
    record.identified = true;
    if (record.helloTimer) {
      clearTimeout(record.helloTimer);
      record.helloTimer = null;
    }
    record.url = message.url ?? null;
    record.title = message.title ?? null;
    record.tabId = message.tabId ?? null;
    log(`hello from profile "${record.profile}"${email ? ` <${email}>` : ""} (${record.url ?? "no tab"})`);
    return;
  }
  if (message.type === "result") {
    const pending = record.pending.get(message.id);
    if (!pending) return;
    record.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message.data);
    else pending.reject(new Error(message.error || "extension reported failure"));
    return;
  }
  if (message.type === "event") {
    if (message.name === "tab") {
      record.url = message.data?.url ?? record.url;
      record.title = message.data?.title ?? record.title;
      record.tabId = message.data?.tabId ?? record.tabId;
    }
  }
}

setInterval(() => {
  activeClients();
}, 15_000).unref?.();

function log(line) {
  process.stdout.write(`[${new Date().toISOString()}] ${line}\n`);
}

server.listen(PORT, HOST, () => {
  log(`winmcp browser bridge listening on http://${HOST}:${PORT}`);
  log(`token file: ${TOKEN_FILE}`);
  syncExtension();
  syncExtensionAutoConfig(TOKEN);
  log("waiting for the Chrome extension to connect...");
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    log("shutting down");
    server.close();
    process.exit(0);
  });
}
