#!/usr/bin/env node
/**
 * WinMCP local control panel.
 *
 * A single page the operator opens to answer three questions without reading a
 * log or a shell: what can this machine do right now, what is it configured to
 * allow, and what do I paste into my client to connect.
 *
 * Design constraints worth stating, because they shape everything:
 *
 *  - **Loopback only, no auth.** A panel that edits `.env` and restarts services
 *    must not be reachable off-box. It binds 127.0.0.1 and refuses any Host
 *    header it does not recognise, so a browser page on another origin cannot
 *    drive it through DNS rebinding.
 *  - **Only known keys are editable.** The write path never takes a key name
 *    from the request; it takes a key from a fixed schema and a value, validates
 *    the value against that schema's rules, and only then rewrites the one line.
 *    Otherwise this endpoint would be an arbitrary-file-write primitive.
 *  - **Secrets are masked on read.** The page needs to show "PIN is set", not the
 *    PIN. A masked value sent back unchanged means "leave it alone".
 *  - **It does not restart anything by itself.** Changing `.env` needs a service
 *    restart, and restarting is a deliberate button with a confirmation, because
 *    it drops every connected client for a few seconds.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const ENV_FILE = path.join(ROOT, ".env");
const PUBLIC_DIR = path.join(HERE, "public");
const PORT = Number(process.env.PANEL_PORT || 3101);
const HOST = "127.0.0.1";

const MCP_PORT = Number(process.env.PANEL_MCP_PORT || 3000);
const AUTH_PORT = Number(process.env.PANEL_AUTH_PORT || 3012);
const BRIDGE_PORT = Number(process.env.PANEL_BRIDGE_PORT || 3020);

// ---------------------------------------------------------------------------
// Editable schema
//
// Every key the page may change lives here with its type and its validation.
// A key absent from this map is not editable at all — the list is the whole
// write surface, deliberately.
// ---------------------------------------------------------------------------

/** @type {Record<string, {label: string, kind: 'bool'|'int'|'enum'|'list'|'text'|'secret', group: string, help: string, enum?: string[], mask?: boolean}>} */
const SCHEMA = {
  AUTH_MODE: {
    label: "认证模式",
    kind: "enum",
    enum: ["header", "pin", "none"],
    group: "身份与访问",
    help: "header：信任请求头里的身份（配合配对密钥）；pin：额外要求 PIN 会话；none：全部放行，仅限本机调试。",
  },
  OWNER_USER_ID: {
    label: "Owner 用户名",
    kind: "text",
    group: "身份与访问",
    help: "被认定为机主本人的用户名。留空表示不设 owner。",
  },
  OWNER_CLIENT_ID: {
    label: "Owner 客户端 ID",
    kind: "list",
    group: "身份与访问",
    help: "拥有完整权限的配对客户端 UUID。多个用逗号分隔，等价于 OWNER_CLIENT_IDS。",
  },
  OWNER_CLIENT_IDS: {
    label: "Owner 客户端 ID（列表）",
    kind: "list",
    group: "身份与访问",
    help: "与上一项合并生效。同一个用户的多个端侧都写这里。",
  },
  TRUSTED_COMMAND_CLIENTS: {
    label: "受信命令客户端",
    kind: "list",
    group: "身份与访问",
    help: "允许执行白名单命令、但不算 owner 的配对客户端。",
  },
  TRUSTED_COMMAND_ALLOWLIST: {
    label: "受信命令白名单",
    kind: "list",
    group: "身份与访问",
    help: "逐条精确匹配的命令，如 npm run build。不写通配符。",
  },
  OWNER_COMMAND_POLICY: {
    label: "Owner 命令策略",
    kind: "enum",
    enum: ["approval", "direct"],
    group: "审批策略",
    help: "approval：每次都要审批；direct：owner 直接执行（目录、超时、输出上限仍然生效）。",
  },
  GIT_COMMAND_POLICY: {
    label: "Git 命令策略",
    kind: "enum",
    enum: ["approval", "soft_owner"],
    group: "审批策略",
    help: "soft_owner：owner 的 Git 只读查询免二次确认。",
  },
  DIRECTORY_APPROVAL_FALLBACK: {
    label: "目录越界回退",
    kind: "enum",
    enum: ["deny", "owner"],
    group: "审批策略",
    help: "访问白名单外的目录时：deny 直接拒绝；owner 交给 owner 决定。",
  },
  CONSENT_ABSOLUTE_PATH: {
    label: "绝对路径确认",
    kind: "enum",
    enum: ["allow", "confirm", "deny"],
    group: "审批策略",
    help: "遇到绝对路径时是否需要确认。",
  },
  CONSENT_SENSITIVE_FILE: {
    label: "敏感文件确认",
    kind: "enum",
    enum: ["allow", "confirm", "deny"],
    group: "审批策略",
    help: ".env、密钥等敏感文件是否需要确认。",
  },
  ALLOWED_DIRS: {
    label: "允许的目录",
    kind: "list",
    group: "目录与限额",
    help: "所有客户端可访问的根目录，逗号分隔。开整盘请填 F:\\ 这样的形式。",
  },
  OWNER_DEFAULT_DIRS: {
    label: "Owner 默认目录",
    kind: "list",
    group: "目录与限额",
    help: "仅 owner 自动拥有的目录。",
  },
  MAX_READ_BYTES: {
    label: "单文件读取上限（字节）",
    kind: "int",
    min: 1024,
    max: 1024 * 1024 * 1024,
    group: "目录与限额",
    help: "默认 10485760（10 MB）。调大会让一次读取占用更多对话上下文。",
  },
  MAX_WRITE_BYTES: {
    label: "单文件写入上限（字节）",
    kind: "int",
    min: 1024,
    max: 1024 * 1024 * 1024,
    group: "目录与限额",
    help: "默认 5242880（5 MB）。",
  },
  RATE_LIMIT_PER_MIN: {
    label: "每分钟请求上限",
    kind: "int",
    min: 1,
    max: 100000,
    group: "目录与限额",
    help: "同一个 token 每分钟允许的请求数。连续排查时 60 容易被打满。",
  },
  COMMAND_TIMEOUT_MS: {
    label: "命令默认超时（毫秒）",
    kind: "int",
    min: 1000,
    max: 3600000,
    group: "目录与限额",
    help: "单条命令的默认超时。",
  },
  PUBLIC_HOST: {
    label: "公网域名",
    kind: "text",
    group: "隧道与对外",
    help: "隧道对外暴露的主机名，例如 mcp.example.com。影响 Host 白名单。",
  },
  AUTH_PIN: {
    label: "PIN",
    kind: "secret",
    group: "身份与访问",
    help: "AUTH_MODE=pin 时必填，至少 8 位。留空或保持掩码表示不修改。",
  },
  MCP_AUTH_TOKEN: {
    label: "共享访问令牌",
    kind: "secret",
    group: "身份与访问",
    help: "可选的共享 Bearer。留空表示只认配对密钥。掩码表示不修改。",
  },
};

/** Groups in display order. */
const GROUP_ORDER = ["身份与访问", "审批策略", "目录与限额", "隧道与对外"];

// ---------------------------------------------------------------------------
// .env read / write
// ---------------------------------------------------------------------------

/**
 * Parse `.env` preserving order and comments so a rewrite touches only the
 * lines whose keys changed. Losing the operator's comments on every save would
 * make this panel destructive.
 */
function readEnvFile() {
  let raw = "";
  try {
    raw = fs.readFileSync(ENV_FILE, "utf8");
  } catch {
    raw = "";
  }
  const lines = raw.split(/\r?\n/);
  const values = {};
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    const hash = value.indexOf(" #");
    if (hash >= 0) value = value.slice(0, hash).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return { lines, values };
}

/** Rewrite only the lines for `changes`, leaving everything else byte-identical. */
function writeEnvChanges(changes) {
  const { lines } = readEnvFile();
  const pending = new Map(Object.entries(changes));
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const eq = trimmed.indexOf("=");
    const key = !trimmed.startsWith("#") && eq > 0 ? trimmed.slice(0, eq).trim() : null;
    if (key && pending.has(key)) {
      out.push(`${key}=${pending.get(key)}`);
      pending.delete(key);
      continue;
    }
    out.push(line);
  }
  // Keys not present yet are appended; a missing key is not an error.
  if (pending.size > 0) {
    if (out.length > 0 && out[out.length - 1] !== "") out.push("");
    for (const [key, value] of pending) out.push(`${key}=${value}`);
  }
  const text = out.join("\r\n");
  const temporary = `${ENV_FILE}.panel-tmp`;
  fs.writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, ENV_FILE);
}

/** Validate one submitted value against the schema entry. Throws on refusal. */
function validateValue(key, entry, raw) {
  if (entry.kind === "bool") {
    if (raw !== "true" && raw !== "false") throw new Error(`${key} 必须是 true 或 false`);
    return raw;
  }
  if (entry.kind === "int") {
    if (!/^\d+$/.test(String(raw))) throw new Error(`${key} 必须是整数`);
    const n = Number(raw);
    if (entry.min !== undefined && n < entry.min) throw new Error(`${key} 不能小于 ${entry.min}`);
    if (entry.max !== undefined && n > entry.max) throw new Error(`${key} 不能大于 ${entry.max}`);
    return String(n);
  }
  if (entry.kind === "enum") {
    if (!entry.enum.includes(raw)) throw new Error(`${key} 只能是 ${entry.enum.join(" / ")}`);
    return raw;
  }
  if (entry.kind === "list") {
    if (typeof raw !== "string") throw new Error(`${key} 必须是字符串`);
    // Reject CR/LF outright: this value is written into a line-oriented file, so
    // a newline would let a submitted value inject additional keys.
    if (/[\r\n]/.test(raw)) throw new Error(`${key} 不能包含换行`);
    return raw
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .join(",");
  }
  if (entry.kind === "secret") {
    if (/[\r\n]/.test(String(raw))) throw new Error(`${key} 不能包含换行`);
    return String(raw).trim();
  }
  if (/[\r\n]/.test(String(raw))) throw new Error(`${key} 不能包含换行`);
  return String(raw).trim();
}

/** Values we never send to the browser. */
const SECRET_KEYS = new Set(
  Object.entries(SCHEMA)
    .filter(([, entry]) => entry.kind === "secret")
    .map(([key]) => key),
);

/**
 * Bring a stored value into the same shape `validateValue` produces, so the two
 * can be compared for equality.
 *
 * Stored lists may carry different spacing or stray empties than a freshly typed
 * one; comparing the raw strings would report a change where the meaning is
 * identical and rewrite the file for nothing.
 */
function normaliseForCompare(key, entry, stored) {
  if (entry.kind === "list") {
    return String(stored)
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .join(",");
  }
  if (entry.kind === "int") {
    return /^\d+$/.test(String(stored).trim()) ? String(Number(String(stored).trim())) : String(stored).trim();
  }
  return String(stored).trim();
}

const MASK = "••••••••";

// ---------------------------------------------------------------------------
// Probing the running services
// ---------------------------------------------------------------------------

function probe(port, pathname, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port, path: pathname, timeout: timeoutMs }, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
        if (body.length > 256 * 1024) request.destroy();
      });
      res.on("end", () => resolve({ ok: res.statusCode === 200, status: res.statusCode, body }));
    });
    request.on("timeout", () => {
      request.destroy();
      resolve({ ok: false, status: 0, body: "" });
    });
    request.on("error", () => resolve({ ok: false, status: 0, body: "" }));
  });
}

/** Ask the running MCP server for its full diagnostic /health (needs a key). */
async function probeMcpHealth() {
  // The unauthenticated /health is liveness only by design. The full picture
  // needs a credential, and the panel would rather report "connected, no detail"
  // than hold a key of its own.
  const result = await probe(MCP_PORT, "/health");
  if (!result.body) return { reachable: false };
  let parsed = null;
  try {
    parsed = JSON.parse(result.body);
  } catch {
    return { reachable: result.ok, unparsed: true };
  }
  return {
    reachable: result.ok,
    status: parsed.status ?? null,
    service: parsed.service ?? null,
    version: parsed.version ?? null,
    // Present only for authenticated callers.
    toolCount: typeof parsed.toolCount === "number" ? parsed.toolCount : null,
    authEnabled: parsed.authEnabled ?? null,
    authMode: parsed.authMode ?? null,
  };
}

/** Directory holding the server's protected state (keys, registry, secret). */
function approvalDataDir() {
  return (
    process.env.APPROVAL_DATA_DIR?.trim() ||
    path.join(process.env.LOCALAPPDATA || "", "win-mcp")
  );
}

/**
 * The shared secret the MCP server generates for loopback administration.
 *
 * Reading it from the same protected directory is what lets the panel revoke a
 * client without ever holding an owner key: the server verifies this value plus
 * the loopback peer, and nothing arriving through the tunnel can supply either.
 */
function readLocalAdminSecret() {
  try {
    const raw = fs.readFileSync(path.join(approvalDataDir(), "local-admin.secret"), "utf8").trim();
    return raw.length >= 32 ? raw : null;
  } catch {
    return null;
  }
}

/** Call a local-only admin route on the MCP server. */
function callLocalAdmin(method, pathname, body) {
  return new Promise((resolve) => {
    const secret = readLocalAdminSecret();
    if (!secret) {
      resolve({
        status: 0,
        body: {
          ok: false,
          error: "本机管理密钥不可用。请先重启一次 WinMCP 服务（面板需要它才能管理客户端）。",
        },
      });
      return;
    }
    const payload = body ? JSON.stringify(body) : "";
    const request = http.request(
      {
        host: "127.0.0.1",
        port: MCP_PORT,
        path: pathname,
        method,
        timeout: 8000,
        headers: {
          "x-winmcp-local-admin": secret,
          ...(payload
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode, body: { ok: false, error: "响应无法解析" } });
          }
        });
      },
    );
    request.on("timeout", () => {
      request.destroy();
      resolve({ status: 0, body: { ok: false, error: "连接 MCP 服务超时" } });
    });
    request.on("error", (error) =>
      resolve({ status: 0, body: { ok: false, error: `无法连接 MCP 服务：${error.message}` } }),
    );
    request.end(payload || undefined);
  });
}

/** Which paired clients exist, read from the registry file (digests only). */
function readPairedClients() {
  const file = path.join(approvalDataDir(), "clients.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const clients = Array.isArray(parsed.clients) ? parsed.clients : [];
    return clients.map((client) => ({
      id: client.id,
      label: client.label,
      createdAt: client.createdAt ?? null,
      lastUsedAt: client.lastUsedAt ?? null,
    }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Capability summary
//
// The point of the page: say plainly what this machine lets a client do, and why
// something is unavailable. Derived from the same values the server reads, so it
// cannot disagree with reality by more than a restart.
// ---------------------------------------------------------------------------

function buildCapabilities(env) {
  const owners = new Set(
    `${env.OWNER_CLIENT_ID ?? ""},${env.OWNER_CLIENT_IDS ?? ""}`
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
  const trusted = new Set(
    (env.TRUSTED_COMMAND_CLIENTS ?? "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
  const allowlist = (env.TRUSTED_COMMAND_ALLOWLIST ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  const dirs = (env.ALLOWED_DIRS ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  const ownerDirs = (env.OWNER_DEFAULT_DIRS ?? "").split(",").map((v) => v.trim()).filter(Boolean);

  const mb = (raw, fallback) => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? `${Math.round(n / 1024 / 1024)} MB` : fallback;
  };
  const seconds = (raw, fallback) => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? `${Math.round(n / 1000)} 秒` : fallback;
  };

  const readLimit = mb(env.MAX_READ_BYTES, "50 MB");
  const writeLimit = mb(env.MAX_WRITE_BYTES, "5 MB");
  const cmdTimeout = seconds(env.COMMAND_TIMEOUT_MS, "30 秒");
  const sensitive = env.CONSENT_SENSITIVE_FILE !== "allow";
  const ownerDirect = env.OWNER_COMMAND_POLICY === "direct";
  const allDirs = [...new Set([...dirs, ...ownerDirs])];

  // 每条能力都回答三个问题：能做什么、边界在哪、没开时是什么后果。
  // 不用「几个工具」这类数字——用户要的是能力，不是清单长度。
  const items = [];

  items.push({
    key: "files",
    title: "读写文件",
    on: allDirs.length > 0,
    can: "浏览目录、按名字或内容搜索、读代码和文档、新建和修改文件、做局部补丁。",
    limits: allDirs.length > 0
      ? [
          `只能碰这些目录：${allDirs.join("、")}`,
          `单个文件读取上限 ${readLimit}，写入上限 ${writeLimit}`,
          sensitive ? "读写密钥、.env 这类敏感文件时，每次都要你确认" : null,
        ].filter(Boolean)
      : [],
    blocked: allDirs.length > 0 ? null : "还没指定允许访问的目录，AI 无法读写任何文件。",
  });

  items.push({
    key: "commands",
    title: "运行命令和 Git 操作",
    on: true,
    can: "在允许的目录里执行终端命令；查看 Git 状态、比对代码改动、走常用 Git 流程。",
    limits: [
      ownerDirect ? "机主客户端可直接执行，其他客户端仍需你确认" : "任何客户端执行前都会先问你",
      allowlist.length && trusted.size
        ? `其中 ${allowlist.length} 条常用命令已放行，不需要每次确认`
        : null,
      `单条命令最长运行 ${cmdTimeout}`,
    ].filter(Boolean),
    blocked: null,
  });

  items.push({
    key: "web",
    title: "查网页和对话协作",
    on: true,
    can: "按你的要求抓取指定网页的正文来查资料；拿不准时先反问你；把任务拆成待办清单。",
    limits: ["只在你明确要求时访问你给的地址，不会自己乱跑或上传本地文件"],
    blocked: null,
  });

  const ownerOn = owners.size > 0;
  items.push({
    key: "build",
    title: "构建、调试和本地服务",
    on: ownerOn,
    can: "管理本地项目，触发构建和自动化测试（Windows 桌面、Android、Java、Python、Node.js），启停本地测试服务，查看后台任务日志。",
    limits: ownerOn ? ["这类高权限操作只对机主客户端开放"] : [],
    blocked: ownerOn ? null : "还没绑定机主客户端，普通客户端即使连上也调不动这些功能。",
  });

  items.push({
    key: "admin",
    title: "改环境、传大文件、管客户端",
    on: ownerOn,
    can: "检查并调整本机开发工具链、传输安装包等大文件、查看和吊销其他已接入的 AI 客户端。",
    limits: ownerOn ? ["只对机主客户端开放"] : [],
    blocked: ownerOn ? null : "尚未绑定机主客户端。",
  });

  return {
    // 一行总览，让用户三秒内知道这台机器的安全水位
    summary: {
      directories: allDirs.length,
      commandApproval: ownerDirect ? "机主免审" : "需确认",
      ownerBound: ownerOn,
      exemptCommands: allowlist.length,
    },
    items,
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const ALLOWED_HOSTS = new Set(
  [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`].map((h) => h.toLowerCase()),
);

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

// ---------------------------------------------------------------------------
// New-client provisioning
//
// The panel cannot mint pairing codes: only the running MCP server owns the
// PairingCodeRegistry, and `issue_code` is an owner-only MCP tool. What the
// panel *can* do is watch for the code the server already printed and redeem it
// on the operator's behalf, because `POST /pair` on the MCP server is
// deliberately unauthenticated — the code itself is the credential.
//
// So the flow is: the operator asks their existing owner client for a new code
// (one sentence), the server prints it to its log, and this panel picks it up
// here. The redemption happens over loopback, and the resulting key is returned
// once, never stored.
// ---------------------------------------------------------------------------

/** Where the MCP server's stdout lands, depending on how it was launched. */
const MCP_LOG_CANDIDATES = [
  path.join(ROOT, "logs", "daemon-win-mcp.log"),
  path.join(ROOT, "logs", "desktop-mcp.out.log"),
  path.join(ROOT, "logs", "server_out.log"),
];

/**
 * The most recent pairing code the server printed, if it has not expired.
 *
 * The server prints a block like:
 *   One-time code:  9TRT-50GW
 *   Expires:        2026-12-05T11:12:10.957Z
 * and re-prints on every restart, so scan backwards for the last pair.
 */
function readLatestPairCode() {
  let newest = null;
  for (const file of MCP_LOG_CANDIDATES) {
    let text;
    try {
      const stat = fs.statSync(file);
      // A very long log costs nothing to avoid: pairing blocks are at the tail.
      const start = Math.max(0, stat.size - 256 * 1024);
      const fd = fs.openSync(file, "r");
      const buffer = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      fs.closeSync(fd);
      text = buffer.toString("utf8");
    } catch {
      continue;
    }
    const pattern = /One-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})\s*\r?\n\s*Expires:\s*([0-9T:.\-]+Z)/g;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const issuedFor = { code: match[1], expiresAt: match[2] };
      if (!newest || new Date(issuedFor.expiresAt) > new Date(newest.expiresAt)) newest = issuedFor;
    }
  }
  if (!newest) return null;
  const expired = new Date(newest.expiresAt).getTime() <= Date.now();
  return { ...newest, expired };
}

/** Ask the MCP server whether a code is still outstanding, without a credential. */
function probePairingStatus() {
  return new Promise((resolve) => {
    const request = http.get(
      { host: "127.0.0.1", port: MCP_PORT, path: "/pair/status", timeout: 2000 },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve(null);
          }
        });
      },
    );
    request.on("timeout", () => {
      request.destroy();
      resolve(null);
    });
    request.on("error", () => resolve(null));
  });
}

/** Redeem a pairing code for a new client key. Never persisted. */
function redeemPairCode(code, label) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ code, ...(label ? { label } : {}) });
    const request = http.request(
      {
        host: "127.0.0.1",
        port: MCP_PORT,
        path: "/pair",
        method: "POST",
        timeout: 8000,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(body) });
          } catch {
            resolve({ status: res.statusCode, body: { ok: false, error: "响应无法解析" } });
          }
        });
      },
    );
    request.on("timeout", () => {
      request.destroy();
      resolve({ status: 0, body: { ok: false, error: "连接 MCP 服务超时" } });
    });
    request.on("error", (error) =>
      resolve({ status: 0, body: { ok: false, error: `无法连接 MCP 服务：${error.message}` } }),
    );
    request.end(payload);
  });
}

function readJsonBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

function serveStatic(res, urlPath) {
  const relative = urlPath === "/" ? "/index.html" : urlPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${relative}`);
  // Path traversal guard: the resolved file must stay inside public/.
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, "index.html")) {
    res.writeHead(403).end("forbidden");
    return;
  }
  let body;
  try {
    body = fs.readFileSync(resolved);
  } catch {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, {
    "content-type": CONTENT_TYPES[path.extname(resolved)] ?? "application/octet-stream",
    "cache-control": "no-store",
  });
  res.end(body);
}

/** Restrict to this machine and to the operator's own browser tab. */
function hostAllowed(req) {
  const host = String(req.headers.host ?? "").toLowerCase();
  return ALLOWED_HOSTS.has(host);
}

async function handleApi(req, res, pathname) {
  if (pathname === "/api/state") {
    const { values } = readEnvFile();
    const fields = Object.entries(SCHEMA).map(([key, entry]) => {
      const raw = values[key] ?? "";
      const isSecret = SECRET_KEYS.has(key);
      return {
        key,
        label: entry.label,
        kind: entry.kind,
        group: entry.group,
        help: entry.help,
        enum: entry.enum ?? null,
        isSet: raw.length > 0,
        value: isSecret ? (raw.length > 0 ? MASK : "") : raw,
        masked: isSecret,
      };
    });
    const [mcp, auth, bridge] = await Promise.all([
      probeMcpHealth(),
      probe(AUTH_PORT, "/health"),
      probe(BRIDGE_PORT, "/health"),
    ]);
    sendJson(res, 200, {
      ok: true,
      envFile: ENV_FILE,
      groups: GROUP_ORDER,
      fields,
      services: [
        { name: "MCP 服务", port: MCP_PORT, ...mcp },
        { name: "OAuth 授权服务", port: AUTH_PORT, reachable: auth.ok },
        { name: "OAuth 桥接", port: BRIDGE_PORT, reachable: bridge.ok },
      ],
      clients: readPairedClients(),
      capabilities: buildCapabilities(values),
      endpoints: {
        local: `http://127.0.0.1:${MCP_PORT}${values.MCP_ENDPOINT || "/mcp"}`,
        public: values.PUBLIC_HOST
          ? `https://${values.PUBLIC_HOST}${values.MCP_ENDPOINT || "/mcp"}`
          : null,
      },
      // Everything the page needs to render "paste this into your client".
      connection: {
        endpoint: values.PUBLIC_HOST
          ? `https://${values.PUBLIC_HOST}${values.MCP_ENDPOINT || "/mcp"}`
          : `http://127.0.0.1:${MCP_PORT}${values.MCP_ENDPOINT || "/mcp"}`,
        authHeader: values.AUTH_USER_HEADER || "x-aily-user",
        ownerUserId: values.OWNER_USER_ID || "",
        authMode: values.AUTH_MODE || "pin",
        publicHost: values.PUBLIC_HOST || "",
        isPublic: Boolean(values.PUBLIC_HOST),
      },
      pairing: readLatestPairCode(),
    });
    return true;
  }

  if (pathname === "/api/pair/status") {
    const [status, latest] = await Promise.all([probePairingStatus(), Promise.resolve(readLatestPairCode())]);
    sendJson(res, 200, {
      ok: true,
      server: status,
      latestCode: latest
        ? { code: latest.code, expiresAt: latest.expiresAt, expired: latest.expired }
        : null,
    });
    return true;
  }

  if (pathname === "/api/pair/redeem" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message });
      return true;
    }
    const label = typeof body?.label === "string" ? body.label.trim().slice(0, 64) : "";
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(label)) {
      sendJson(res, 400, { ok: false, error: "标签只能包含字母、数字、点、下划线或连字符（1–64 位）" });
      return true;
    }
    // Prefer the code the operator typed, else the freshest one from the log.
    let code = typeof body?.code === "string" ? body.code.trim().toUpperCase() : "";
    if (!code) {
      const latest = readLatestPairCode();
      if (!latest) {
        sendJson(res, 409, { ok: false, error: "没找到可用的配对码。请先让已连接的客户端签发一个。" });
        return true;
      }
      if (latest.expired) {
        sendJson(res, 409, { ok: false, error: "最近的配对码已过期，请重新签发一个。" });
        return true;
      }
      code = latest.code;
    }
    const result = await redeemPairCode(code, label);
    sendJson(res, result.status || 502, result.body);
    return true;
  }

  // 面板无法主动签发配对码（那是 owner-only 的 MCP 工具），但重启服务会让它
  // 在日志里打印一个新码。这条路径让用户「一步」拿到配置，代价是断开已有连接
  // 几秒钟——所以必须由用户明确点按钮触发，绝不做成副作用。
  if (pathname === "/api/pair/restart-and-issue" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message });
      return true;
    }
    const label = typeof body?.label === "string" ? body.label.trim().slice(0, 64) : "";
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(label)) {
      sendJson(res, 400, { ok: false, error: "标签只能包含字母、数字、点、下划线或连字符（1–64 位）" });
      return true;
    }

    const before = readLatestPairCode()?.code ?? null;

    const restarted = await new Promise((resolve) => {
      runRestart((error, output) => resolve({ error, output }));
    });
    if (restarted.error) {
      sendJson(res, 500, {
        ok: false,
        error: `重启服务失败：${restarted.error.message}`,
      });
      return true;
    }

    // 重启后服务端会先写日志再开放端口；给它时间把新的配对码打出来。
    let fresh = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      const candidate = readLatestPairCode();
      if (candidate && candidate.code !== before && !candidate.expired) {
        fresh = candidate;
        break;
      }
    }
    if (!fresh) {
      sendJson(res, 504, {
        ok: false,
        error: "服务已重启，但没有读到新的配对码。请稍后重试，或改用「通过已连接客户端授权」。",
      });
      return true;
    }

    const result = await redeemPairCode(fresh.code, label);
    sendJson(res, result.status || 502, result.body);
    return true;
  }

  if (pathname === "/api/clients/revoke" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message });
      return true;
    }
    const identifier = typeof body?.id === "string" ? body.id.trim() : "";
    if (!identifier) {
      sendJson(res, 400, { ok: false, error: "缺少要删除的客户端 ID" });
      return true;
    }
    // 走服务端的权威撤销接口，而不是直接改 clients.json：
    // 注册表把权威列表放在内存里，带外改文件会在下一次写入时被覆盖回去。
    const result = await callLocalAdmin("POST", "/clients/local-revoke", { id: identifier });
    sendJson(res, result.status || 502, result.body);
    return true;
  }

  if (pathname === "/api/save" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message });
      return true;
    }
    const submitted = body?.values;
    if (!submitted || typeof submitted !== "object") {
      sendJson(res, 400, { ok: false, error: "缺少 values 字段" });
      return true;
    }

    const { values } = readEnvFile();
    const changes = {};
    const errors = [];
    for (const [key, raw] of Object.entries(submitted)) {
      const entry = SCHEMA[key];
      // Unknown keys are ignored rather than written: the schema is the write
      // surface, so a typo or a hostile request cannot add an arbitrary var.
      if (!entry) continue;
      // A secret echoed back as the mask means "unchanged"; never write the mask.
      if (entry.kind === "secret" && (raw === MASK || raw === "")) continue;
      try {
        const normalised = validateValue(key, entry, raw);
        // Compare through the same normalisation on both sides: an operator
        // retyping an unchanged list with different spacing must not be reported
        // as a change, and must not rewrite the file.
        const current = normaliseForCompare(key, entry, values[key] ?? "");
        if (normalised !== current) changes[key] = normalised;
      } catch (error) {
        errors.push(error.message);
      }
    }

    if (errors.length > 0) {
      sendJson(res, 400, { ok: false, error: errors.join("；"), changed: [] });
      return true;
    }
    if (Object.keys(changes).length === 0) {
      sendJson(res, 200, { ok: true, changed: [], restartRequired: false });
      return true;
    }
    try {
      writeEnvChanges(changes);
    } catch (error) {
      sendJson(res, 500, { ok: false, error: `写入失败：${error.message}` });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      changed: Object.keys(changes),
      restartRequired: true,
      note: "已写入 .env。重启服务后生效。",
    });
    return true;
  }

  if (pathname === "/api/restart" && req.method === "POST") {
    // Deliberately explicit: this drops every connected client for a few
    // seconds, so it never happens as a side effect of saving.
    runRestart((error, output) => {
      if (error) {
        sendJson(res, 500, { ok: false, error: error.message, output });
      } else {
        sendJson(res, 200, { ok: true, output });
      }
    });
    return true;
  }

  return false;
}

/** Restart through the same wrapper the desktop shortcut uses. */
function runRestart(callback) {
  const script = path.join(ROOT, "scripts", "desktop-tunnel.ps1");
  execFile(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Action", "Stop"],
    { timeout: 60_000, windowsHide: true },
    (stopError, stopOut) => {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Action", "Start"],
        { timeout: 120_000, windowsHide: true },
        (startError, startOut) => {
          const output = `${stopOut ?? ""}${startOut ?? ""}`.trim();
          callback(stopError || startError || null, output);
        },
      );
    },
  );
}

const server = http.createServer(async (req, res) => {
  if (!hostAllowed(req)) {
    // DNS-rebinding guard: a page served from another origin resolving its own
    // hostname to 127.0.0.1 would otherwise reach this API.
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    res.end("forbidden host");
    return;
  }

  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  try {
    // Liveness lives outside /api on purpose: the supervisor polls /health on
    // every child it manages, so it must not sit behind the API prefix.
    if (url.pathname === "/health") {
      sendJson(res, 200, { ok: true, service: "winmcp-panel", status: "ok" });
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      const handled = await handleApi(req, res, url.pathname);
      if (!handled) sendJson(res, 404, { ok: false, error: "unknown endpoint" });
      return;
    }
    serveStatic(res, url.pathname);
  } catch (error) {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: error.message });
  }
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`WinMCP panel on http://${HOST}:${PORT}\n`);
});
