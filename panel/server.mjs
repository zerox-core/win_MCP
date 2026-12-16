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
import { tokenStats, executionSummary, localRecords } from "./monitor.mjs";
import { checkUpstream } from "./updates.mjs";
import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { preview, readStatus, saveStatus, supervised, updateDir, UpgradeError } from "./upgrade.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
import { info, latest, packagePlan } from "./releases.mjs";
const HOME = process.env.WINMCP_RUNTIME_HOME || path.resolve(HERE, "..");
const ROOT = process.env.WINMCP_DATA_ROOT || path.resolve(HERE, "..");
const ENV_FILE = path.join(ROOT, ".env");
const PUBLIC_DIR = path.join(HERE, "public");
const PORT = Number(process.env.PANEL_PORT || 3101);
const HOST = "127.0.0.1";

const MCP_PORT = Number(process.env.PANEL_MCP_PORT || 3000);
const AUTH_PORT = Number(process.env.PANEL_AUTH_PORT || 3012);
const BRIDGE_PORT = Number(process.env.PANEL_BRIDGE_PORT || 3020);
const TUNNEL_METRICS_PORT = Number(process.env.PANEL_TUNNEL_METRICS_PORT || 20241);

// The two OAuth processes keep their settings in their own env files, separate
// from the root .env: AS_* in one, BRIDGE_* in the other. The panel edits both
// because a Gemini account must be registered on each side to work at all.
const OAUTH_DIR = path.join(ROOT, "oauth-prod");
const AS_ENV_FILE = path.join(OAUTH_DIR, ".env.oauth-as-prod");
const BRIDGE_ENV_FILE = path.join(OAUTH_DIR, ".env.oauth-bridge-prod");
const OAUTH_TOKENS_FILE = path.join(OAUTH_DIR, "data", "tokens.json");
const GEMINI_META_FILE = path.join(OAUTH_DIR, "data", "gemini-meta.json");

// ---------------------------------------------------------------------------
// Editable schema
//
// Every key the page may change lives here with its type and its validation.
// A key absent from this map is not editable at all — the list is the whole
// write surface, deliberately.
// ---------------------------------------------------------------------------

/**
 * Display labels for enum values.
 *
 * The stored value must stay the English token the server parses; only the
 * label the operator reads is Chinese. Keyed by value so the same word can read
 * differently per field — "allow" means "放行" for a path but "允许读取" for a
 * file whose disclosure cannot be undone.
 */
const ENUM_LABELS = {
  MCP_TOOL_PROFILE: {
    label: "工具注入模式",
    kind: "enum",
    enum: ["compact", "full"],
    group: "身份与访问",
    help: "compact：仅常驻高频核心工具，其余经 discover_tools/invoke_tool 按需展开（省约 77% 额度）；full：全量直接暴露。",
  },
  AUTH_MODE: { header: "请求头身份", pin: "PIN 会话", none: "不校验（仅本机）" },
  OWNER_COMMAND_POLICY: { approval: "每次审批", direct: "机主免审" },
  GIT_COMMAND_POLICY: { approval: "每次审批", soft_owner: "机主只读免审" },
  DIRECTORY_APPROVAL_FALLBACK: { deny: "直接拒绝", owner: "交给机主" },
  CONSENT_ABSOLUTE_PATH: { allow: "放行", confirm: "需确认", deny: "拒绝" },
  CONSENT_SENSITIVE_FILE: { allow: "允许读取", confirm: "每次确认", deny: "禁止读取" },
};

/**
 * Permission presets.
 *
 * The .env carries six independent switches whose real effect depends on each
 * other: ALL_PAIRED_CLIENTS_FULL_ACCESS short-circuits both the Git policy and
 * the directory fallback, so "GIT_COMMAND_POLICY=approval" can be entirely dead
 * config while the operator believes approvals are on. Rather than ask anyone to
 * reason about that, the panel exposes four named levels and derives the six
 * variables from the chosen one. The raw variables stay editable for compatibility.
 *
 * Fresh installs use the open preset in .env.example. Missing keys in older
 * installations still follow the runtime defaults below.
 */
const PERMISSION_LEVELS = [
  {
    id: "strict",
    label: "严格",
    desc: "只读白名单目录，命令与 Git 每次都要审批，敏感文件禁止读取。适合借给别人用的客户端。",
    values: {
      ALL_PAIRED_CLIENTS_FULL_ACCESS: "false",
      OWNER_COMMAND_POLICY: "approval",
      GIT_COMMAND_POLICY: "approval",
      DIRECTORY_APPROVAL_FALLBACK: "deny",
      CONSENT_ABSOLUTE_PATH: "confirm",
      CONSENT_SENSITIVE_FILE: "deny",
    },
  },
  {
    id: "standard",
    label: "标准",
    desc: "白名单目录内免审，越界拒绝，命令与 Git 每次审批，敏感文件需要确认。",
    values: {
      ALL_PAIRED_CLIENTS_FULL_ACCESS: "false",
      OWNER_COMMAND_POLICY: "approval",
      GIT_COMMAND_POLICY: "approval",
      DIRECTORY_APPROVAL_FALLBACK: "deny",
      CONSENT_ABSOLUTE_PATH: "allow",
      CONSENT_SENSITIVE_FILE: "confirm",
    },
  },
  {
    id: "trusted",
    label: "信任",
    desc: "全盘目录免审，命令与 Git 直接执行，越界交给机主。仍是敏感文件需要确认。适合你自己的 Gemini / Aily。",
    values: {
      ALL_PAIRED_CLIENTS_FULL_ACCESS: "true",
      OWNER_COMMAND_POLICY: "direct",
      GIT_COMMAND_POLICY: "soft_owner",
      DIRECTORY_APPROVAL_FALLBACK: "owner",
      CONSENT_ABSOLUTE_PATH: "allow",
      CONSENT_SENSITIVE_FILE: "confirm",
    },
  },
  {
    id: "open",
    label: "全开放",
    desc: "新安装默认。所有配对客户端均可访问挂载盘、读取密钥和 .env，并直接执行命令。仅限可信客户端。",
    values: {
      ALL_PAIRED_CLIENTS_FULL_ACCESS: "true",
      OWNER_COMMAND_POLICY: "direct",
      GIT_COMMAND_POLICY: "soft_owner",
      DIRECTORY_APPROVAL_FALLBACK: "owner",
      CONSENT_ABSOLUTE_PATH: "allow",
      CONSENT_SENSITIVE_FILE: "allow",
    },
  },
];

/**
 * The value the server actually runs with when the key is absent.
 *
 * Must mirror src/config.ts. Treating a blank variable as "matches any preset"
 * was unsafe: an unset CONSENT_SENSITIVE_FILE defaults to `confirm`, so a
 * deployment could be labelled 严格 (which promises `deny`) while sensitive files
 * were in fact still readable with one confirmation.
 */
const PERMISSION_DEFAULTS = {
  ALL_PAIRED_CLIENTS_FULL_ACCESS: "false",
  OWNER_COMMAND_POLICY: "approval",
  GIT_COMMAND_POLICY: "approval",
  DIRECTORY_APPROVAL_FALLBACK: "deny",
  CONSENT_ABSOLUTE_PATH: "confirm",
  CONSENT_SENSITIVE_FILE: "confirm",
};

/** Which preset the current .env matches, or null when it matches none. */
function detectPermissionLevel(values) {
  const keys = Object.keys(PERMISSION_LEVELS[0].values);
  // When full-drive access is on, the Git policy and the directory fallback are
  // short-circuited upstream and never consulted, so their stored values are dead
  // config. Comparing them literally would report "custom" for a deployment that
  // behaves exactly like a preset — which is precisely the confusion this panel
  // is supposed to remove.
  const fullDrive = (values.ALL_PAIRED_CLIENTS_FULL_ACCESS ?? "").trim() === "true";
  const ignored = fullDrive ? new Set(["GIT_COMMAND_POLICY", "DIRECTORY_APPROVAL_FALLBACK"]) : new Set();

  /** Effective value: what the server would use, not what is literally written. */
  const effective = (key) => {
    const stored = (values[key] ?? "").trim();
    return stored === "" ? PERMISSION_DEFAULTS[key] : stored;
  };

  for (const level of PERMISSION_LEVELS) {
    const matches = keys.every((key) => {
      if (ignored.has(key)) return true;
      return effective(key) === level.values[key];
    });
    if (matches) return level.id;
  }
  return null;
}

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
    label: "前台命令默认超时（毫秒）",
    kind: "int",
    min: 1000,
    max: 3600000,
    group: "目录与限额",
    help: "仅适用于前台命令。",
  },
  BG_COMMAND_TIMEOUT_MINUTES: {
    label: "后台命令时限（分钟）",
    kind: "int", min: 0, max: 525600, defaultValue: "0",
    group: "目录与限额",
    help: "0 表示不限时。仅影响新任务，调用方可指定更短的时限。",
  },
  BG_COMMAND_RETENTION_DAYS: {
    label: "后台命令记录保留（天）",
    kind: "int", min: 1, max: 365, defaultValue: "30",
    group: "目录与限额",
    help: "从命令结束起计算，任务记录和输出一同清理。运行中的任务不受影响。",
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
function readEnvFile(file = ENV_FILE) {
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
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
function writeEnvChanges(changes, file = ENV_FILE) {
  const { lines } = readEnvFile(file);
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
  const temporary = `${file}.panel-tmp`;
  fs.writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, file);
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
    const startedAt = Date.now();
    const request = http.get({ host: "127.0.0.1", port, path: pathname, timeout: timeoutMs }, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
        if (body.length > 256 * 1024) request.destroy();
      });
      res.on("end", () => resolve({ ok: res.statusCode === 200, status: res.statusCode, latencyMs: Date.now() - startedAt, body }));
    });
    request.on("timeout", () => {
      request.destroy();
      resolve({ ok: false, status: 0, body: "" });
    });
    request.on("error", () => resolve({ ok: false, status: 0, body: "" }));
  });
}

/** Ask the running MCP server for its full diagnostic /health (needs a key). */
function readAuthorizeEvents(limit = 16) {
  const candidates = [
    path.join(ROOT, "oauth-prod", "data", "authorize.log"),
    path.join(approvalDataDir(), "oauth-prod", "authorize.log"),
  ];
  for (const file of candidates) {
    try {
      const raw = fs.readFileSync(file, "utf8").trim();
      if (!raw) continue;
      const lines = raw.split(/\r?\n/).slice(-limit);
      const events = [];
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          events.push({
            ts: String(parsed.ts ?? ""),
            result: String(parsed.result ?? "unknown"),
            redirectHost: String(parsed.redirect_host ?? ""),
          });
        } catch {
          /* skip malformed line */
        }
      }
      return events.reverse();
    } catch {
      continue;
    }
  }
  return [];
}

/**
 * Strip anything credential-shaped from a log line before it reaches the browser.
 *
 * Pattern-based redaction cannot prove absence — a novel secret format would slip
 * through — so this stays deliberately broad: any long opaque token, any
 * key=value whose key looks secret, and any JWT-shaped string is masked. The
 * panel shows logs for diagnosis; it does not need the actual values.
 */
function redactLogLine(line) {
  return String(line)
    // Authorization headers and bare Bearer tokens.
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, "$1[REDACTED]")
    // One-time pairing codes.
    .replace(/(One-time code:\s*)[A-Z0-9-]{4,}/gi, "$1[REDACTED]")
    // key=value / key: value where the key names a credential.
    .replace(
      /\b([A-Z0-9_]*(?:TOKEN|SECRET|PIN|KEY|PASSWORD|CREDENTIAL)[A-Z0-9_]*)\s*[=:]\s*\S+/gi,
      "$1=[REDACTED]",
    )
    // JWTs (three base64url segments) before the generic hex rule.
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[JWT_REDACTED]")
    // Long hex (client keys) and long opaque base64url tokens.
    .replace(/\b[a-f0-9]{40,}\b/gi, "[HEX_REDACTED]")
    .replace(/\b[A-Za-z0-9_-]{48,}\b/g, "[TOKEN_REDACTED]");
}

function readDaemonLogs(limit = 28) {
  const candidates = [
    path.join(ROOT, "logs", "daemon.log"),
    path.join(ROOT, "logs", "daemon-win-mcp.log"),
    path.join(ROOT, "logs", "desktop-mcp.out.log"),
  ];
  for (const file of candidates) {
    try {
      const stat = fs.statSync(file);
      const start = Math.max(0, stat.size - 32 * 1024);
      const fd = fs.openSync(file, "r");
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      const lines = buf
        .toString("utf8")
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean)
        .slice(-limit)
        .map(redactLogLine);
      if (lines.length > 0) return { source: path.basename(file), lines };
    } catch {
      continue;
    }
  }
  return { source: null, lines: [] };
}

const BROWSER_BRIDGE_PORT = Number(process.env.BROWSER_BRIDGE_PORT || 9334);
const BROWSER_CODE = path.resolve(HERE, "..", "browser-bridge");
const BROWSER_EXTENSION = path.join(ROOT, "browser-bridge",
  path.relative(ROOT, path.resolve(HERE, "..")) && fs.existsSync(path.join(ROOT, ".git"))
    ? "installed-extension" : "extension");
const BROWSER_TOKEN_PATH = process.env.BROWSER_BRIDGE_TOKEN_FILE
  ? path.resolve(ROOT, process.env.BROWSER_BRIDGE_TOKEN_FILE)
  : path.join(ROOT, "browser-bridge", "server", "bridge-token.txt");

function extensionVersion(dir) {
  try {
    const { version } = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    return typeof version === "string" ? version : null;
  } catch { return null; }
}

async function probeBrowserBridge() {
  const result = await probe(BROWSER_BRIDGE_PORT, "/health");
  const bundledVersion = extensionVersion(path.join(BROWSER_CODE, "extension"));
  let health;
  try { if (result.ok) health = JSON.parse(result.body); } catch {}
  const reachable = health?.service === "winmcp-browser-bridge" && health.ok === true;
  const profiles = (reachable && Array.isArray(health.profiles) ? health.profiles : [])
    .filter(p => p && typeof p === "object")
    .map(p => {
      const version = typeof p.version === "string" && p.version ? p.version : null;
      const versionMatch = version && bundledVersion ? version === bundledVersion : null;
      return {
        profile: typeof p.profile === "string" ? p.profile : "",
        email: typeof p.email === "string" ? p.email : "",
        version, versionMatch, reloadRequired: versionMatch === false,
        attachedTabId: Number.isInteger(p.attachedTabId) ? p.attachedTabId : null,
        controlPaused: typeof p.controlPaused === "boolean" ? p.controlPaused : null,
        releaseAt: Number.isFinite(p.releaseAt) ? p.releaseAt : null,
      };
    });
  const detail = !reachable ? "浏览器桥未连接" : profiles.length
    ? `已连接 ${profiles.length} 个 Chrome 配置` : "桥接在线，等待 Chrome 扩展连接";
  return { reachable, latencyMs: result.latencyMs, profiles, detail, bundledVersion,
    connectedCount: profiles.length, reloadRequired: profiles.some(p => p.reloadRequired) };
}

async function openExtensionDirectory() {
  if (!extensionVersion(BROWSER_EXTENSION)) return false;
  const command = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe")
    : process.platform === "darwin" ? "/usr/bin/open" : "xdg-open";
  // Fixed local path only. Never accept a path or command from the page.
  return new Promise(resolve => {
    const child = spawn(command, [BROWSER_EXTENSION], { stdio: "ignore", windowsHide: true });
    child.once("error", () => resolve(false));
    child.once("spawn", () => { child.unref(); resolve(true); });
  });
}

async function probeMcpHealth() {
  // The unauthenticated /health is liveness only by design. The full picture
  // needs a credential, and the panel would rather report "connected, no detail"
  // than hold a key of its own.
  const result = await probe(MCP_PORT, "/health");
  if (!result.body) return { reachable: false, latencyMs: result.latencyMs };
  let parsed = null;
  try {
    parsed = JSON.parse(result.body);
  } catch {
    return { reachable: result.ok, unparsed: true };
  }
  return {
    reachable: result.ok,
    latencyMs: result.latencyMs,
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

function parseEnvOwnerIds(env) {
  return new Set(
    `${env?.OWNER_CLIENT_ID ?? ""},${env?.OWNER_CLIENT_IDS ?? ""}`
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** Which paired clients exist, read from the registry file (digests only). */
function readPairedClients(envOwners) {
  const file = path.join(approvalDataDir(), "clients.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const clients = Array.isArray(parsed.clients) ? parsed.clients : [];
    return clients.map((client) => {
      const ownerFromEnv = envOwners.has(String(client.id || "").toLowerCase());
      const owner = client.owner === true;
      return {
        id: client.id,
        label: client.label,
        createdAt: client.createdAt ?? null,
        lastUsedAt: client.lastUsedAt ?? null,
        owner,
        ownerFromEnv,
        isOwner: owner || ownerFromEnv,
        clientName: client.clientName ?? null,
        clientVersion: client.clientVersion ?? null,
      };
    });
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Gemini OAuth accounts
//
// Each Google account that connects to Gemini web creates its own custom
// connector, and Gemini issues a distinct redirect URI per connector. Supporting
// a second account therefore means registering one more (client_id,
// redirect_uri) pair — on BOTH processes, because the authorization server
// decides who may authorize and the bridge decides whose tokens it will accept.
//
// The panel owns this list instead of asking the operator to hand-edit two env
// files: a typo in either file produces a 400 with no useful hint, and the two
// lists must stay in sync or the second account authorizes and then gets 401.
// ---------------------------------------------------------------------------

const GEMINI_CLIENT_ID_KEY = "AS_GEMINI_CLIENTS";
const BRIDGE_CLIENT_IDS_KEY = "BRIDGE_GEMINI_CLIENT_IDS";

/** Parse `client_id|redirect_uri,...` into pairs, tolerating stray whitespace. */
function parseGeminiClientPairs(raw) {
  const pairs = [];
  for (const piece of String(raw ?? "").split(",")) {
    const entry = piece.trim();
    if (!entry) continue;
    const separator = entry.indexOf("|");
    if (separator <= 0) continue;
    const clientId = entry.slice(0, separator).trim();
    const redirectUri = entry.slice(separator + 1).trim();
    if (clientId && redirectUri) pairs.push({ clientId, redirectUri });
  }
  return pairs;
}

/**
 * Current registrations, merged from both files.
 *
 * The AS file is the source of truth for redirect URIs; the bridge file only
 * carries client ids. A client present in one file but not the other is reported
 * as `outOfSync` so the page can offer a one-click repair instead of silently
 * connecting an account that will fail at the first tool call.
 */
function readGeminiMeta() {
  try {
    const parsed = JSON.parse(fs.readFileSync(GEMINI_META_FILE, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeGeminiMeta(meta) {
  fs.mkdirSync(path.dirname(GEMINI_META_FILE), { recursive: true });
  const tmp = `${GEMINI_META_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, GEMINI_META_FILE);
}

function readGeminiTokenStats() {
  try { return tokenStats(JSON.parse(fs.readFileSync(OAUTH_TOKENS_FILE, "utf8"))); }
  catch (err) { return err.code === "ENOENT" ? new Map() : null; }
}

function readGeminiAccounts() {
  const asValues = readEnvFile(AS_ENV_FILE).values;
  const bridgeValues = readEnvFile(BRIDGE_ENV_FILE).values;
  const meta = readGeminiMeta();
  const tokenStats = readGeminiTokenStats();

  const pairs = parseGeminiClientPairs(asValues[GEMINI_CLIENT_ID_KEY]);
  // Fold in the legacy single-value pair so an install that never used the list
  // still shows its one working account.
  const legacyId = (asValues.AS_GEMINI_CLIENT_ID ?? "").trim();
  const legacyUri = (asValues.AS_GEMINI_REDIRECT_URI ?? "").trim();
  // Compare the full pair, not just the id: the same client may legitimately be
  // registered with more than one callback, and dropping the legacy one would
  // silently stop that connector from authorizing.
  if (
    legacyId &&
    legacyUri &&
    !pairs.some((p) => p.clientId === legacyId && p.redirectUri === legacyUri)
  ) {
    pairs.push({ clientId: legacyId, redirectUri: legacyUri, legacy: true });
  }

  const bridgeIds = new Set(
    String(bridgeValues[BRIDGE_CLIENT_IDS_KEY] ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
  const legacyBridgeId = (bridgeValues.BRIDGE_GEMINI_CLIENT_ID ?? "").trim();
  if (legacyBridgeId) bridgeIds.add(legacyBridgeId);

  const accounts = pairs.map((pair) => {
    const m = meta[pair.clientId] ?? {};
    const st = tokenStats?.get(pair.clientId);
    const firstAuthAt = st && Number.isFinite(st.firstSec) ? new Date(st.firstSec * 1000).toISOString() : null;
    const lastActiveAt = st && st.lastSec > 0 ? new Date(st.lastSec * 1000).toISOString() : null;
    return {
      clientId: pair.clientId,
      redirectUri: pair.redirectUri,
      legacy: Boolean(pair.legacy),
      inBridge: bridgeIds.has(pair.clientId),
      // Only the tail of the Google-issued hash is shown: it is enough to tell two
      // connectors apart, and the full value is not a secret worth printing.
      redirectHost: safeHost(pair.redirectUri),
      redirectTail: String(pair.redirectUri).split("/").pop()?.slice(-12) ?? "",
      label: typeof m.label === "string" ? m.label.trim() : "",
      createdAt: typeof m.createdAt === "string" && m.createdAt ? m.createdAt : firstAuthAt,
      authorized: Boolean(st?.authorized),
      activeToken: Boolean(st?.activeToken),
      statsAvailable: tokenStats !== null,
      refreshValid: Boolean(st?.refreshValid),
      accessExpiresAt: st?.accessExpiresAt ?? null,
      refreshExpiresAt: st?.refreshExpiresAt ?? null,
      issuedAt: st?.issuedAt ?? [],
      firstAuthAt,
      lastActiveAt,
      authCount: st ? (st.accessCount || st.refreshCount || 0) : 0,
    };
  });

  return {
    accounts,
    // Registered on the bridge but not the AS (or vice versa) — a leftover that
    // can never work and should be cleaned up.
    orphans: [...bridgeIds].filter((id) => !pairs.some((p) => p.clientId === id)),
    asFile: AS_ENV_FILE,
    bridgeFile: BRIDGE_ENV_FILE,
    legacyInUse: Boolean(legacyId || legacyBridgeId),
  };
}

function safeHost(value) {
  try {
    return new URL(value).host;
  } catch {
    return "";
  }
}

/** Serialise pairs back into the env format. Empty list clears the key. */
function serializeGeminiPairs(pairs) {
  return pairs.map((pair) => `${pair.clientId}|${pair.redirectUri}`).join(",");
}

/**
 * Write the two OAuth env files as one unit.
 *
 * A Gemini account only works when it is registered in both: the authorization
 * server decides who may authorize, the bridge decides whose tokens it accepts.
 * If the second write failed on its own the operator would be left with an
 * account that logs in and then 401s on every call, which is far harder to
 * diagnose than a failed save. So the first file is backed up and restored when
 * the second write throws.
 */
function writeBothEnvFiles({ as, bridge }) {
  const asBefore = safeReadFile(AS_ENV_FILE);
  const bridgeBefore = safeReadFile(BRIDGE_ENV_FILE);
  try {
    writeEnvChanges(as, AS_ENV_FILE);
    writeEnvChanges(bridge, BRIDGE_ENV_FILE);
  } catch (error) {
    try {
      restoreFile(AS_ENV_FILE, asBefore);
      restoreFile(BRIDGE_ENV_FILE, bridgeBefore);
    } catch {
      // A failed rollback must not mask the original error.
    }
    throw error;
  }
}

/**
 * List subdirectories of one path for the directory picker.
 *
 * Directory-only and non-recursive: the panel needs "which folder do I grant",
 * not a general file browser. Entries that cannot be read (permissions, deleted
 * mid-listing, junctions pointing nowhere) are skipped rather than failing the
 * whole listing, because one broken folder should not block navigation.
 */
function browseDirectory(target) {
  const drives = listDrives();

  // No path means "show the drives": that is the only useful root on Windows.
  if (!target) {
    return {
      ok: true,
      path: "",
      parent: null,
      isRoot: true,
      entries: drives.map((drive) => ({ name: drive, path: drive })),
    };
  }

  // Validate the RAW input before path.resolve(), not after: resolve() silently
  // absolutises a relative path against the server's cwd, so checking the
  // resolved form let "..\..\Windows" through as a legitimate-looking drive path.
  // UNC (\\server\share) is rejected too — the allowlist can never accept one.
  if (!/^[A-Za-z]:(\\|$)/.test(target) && !/^[A-Za-z]:\\/.test(target)) {
    return { ok: false, error: "只支持带盘符的绝对路径" };
  }
  if (target.startsWith("\\\\") || target.startsWith("//")) {
    return { ok: false, error: "不支持网络共享路径" };
  }

  let resolved;
  try {
    resolved = path.resolve(target);
  } catch {
    return { ok: false, error: "路径无效" };
  }
  // After resolution it must still be drive-absolute and must not have climbed
  // above its drive root.
  if (!/^[A-Za-z]:\\/i.test(resolved)) {
    return { ok: false, error: "只支持带盘符的绝对路径" };
  }
  if (resolved.includes("..")) {
    return { ok: false, error: "路径不能包含 .." };
  }
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: "目录不存在" };
  }

  // Compare against the canonical target as well, so a junction cannot be used to
  // list a location that the path string alone does not name. A drive letter is
  // the bound: the picker exists to CHOOSE a root to grant, so anything on a
  // local drive is fair game, but a reparse point that lands on a network share
  // is not.
  try {
    const real = fs.realpathSync.native(resolved);
    if (/^\\\\/.test(real)) {
      return { ok: false, error: "该目录指向网络位置，不可用" };
    }
  } catch {
    // realpath fails on some permission states; the existsSync check above already
    // established usability, so continue rather than blocking the picker.
  }

  const entries = [];
  try {
    for (const item of fs.readdirSync(resolved, { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      // Dot-folders are noise here (and often junction traps).
      if (item.name.startsWith(".")) continue;
      entries.push({ name: item.name, path: path.join(resolved, item.name) });
    }
  } catch (error) {
    return { ok: false, error: `无法读取该目录：${error.code ?? error.message}` };
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));

  const parent = path.dirname(resolved);
  const isRoot = parent === resolved;
  return {
    ok: true,
    path: resolved,
    // A drive root has no parent folder to go up to; go back to the drive list.
    parent: isRoot ? "" : parent,
    isRoot,
    entries,
  };
}

/** Split a comma list, trimming and dropping empties. */
function parseDirList(raw) {
  return String(raw ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

/** Mounted drive roots as "F:\" — the form ALLOWED_DIRS expects. */
function listDrives() {
  const drives = [];
  for (let code = 65; code <= 90; code += 1) {
    const letter = String.fromCharCode(code);
    const root = `${letter}:\\`;
    try {
      if (fs.existsSync(root)) drives.push(root);
    } catch {
      // An unreadable drive is not a drive we may write into.
    }
  }
  return drives;
}

function safeReadFile(file) {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function restoreFile(file, contents) {
  if (contents === null) return;
  const temporary = `${file}.panel-restore`;
  fs.writeFileSync(temporary, contents);
  fs.renameSync(temporary, file);
}

/** Validate one submitted account. Throws a user-facing message on refusal. */
function validateGeminiAccount(entry) {
  if (typeof entry?.clientId !== "string" || typeof entry?.redirectUri !== "string") {
    throw new Error("client_id 和 redirect_uri 都必须是文本");
  }
  const clientId = entry.clientId.trim();
  const redirectUri = entry.redirectUri.trim();
  if (!clientId) throw new Error("缺少 client_id");
  // Gemini issues UUIDs, but an operator may type anything; keep the check to
  // what the auth server actually requires plus a newline guard, since the value
  // is written into a line-oriented file.
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(clientId)) {
    throw new Error(`client_id 只能是字母、数字、点、下划线或连字符：${clientId}`);
  }
  if (!redirectUri) throw new Error("缺少 redirect_uri");
  if (redirectUri.length > 512) throw new Error("redirect_uri 过长");
  if (/[\r\n]/.test(redirectUri)) throw new Error("redirect_uri 不能包含换行");
  // The list is written comma-separated and each entry is `client_id|uri`, so a
  // comma in either half would silently split one account into two broken ones
  // (or make the authorization server refuse to start). A '|' in the URI would
  // likewise be misread as the separator on the next parse.
  if (redirectUri.includes(",") || redirectUri.includes("|")) {
    throw new Error("redirect_uri 不能包含逗号或竖线，会破坏注册列表");
  }
  // '#' starts a comment for the env parser: everything after it in the line
  // disappears, silently truncating the account list. Spaces would need quoting
  // and are never valid in a URL's authority anyway.
  if (redirectUri.includes("#")) {
    throw new Error("redirect_uri 不能包含 #，环境变量解析会把 # 之后当成注释");
  }
  if (/\s/.test(redirectUri)) {
    throw new Error("redirect_uri 不能包含空白字符");
  }
  let url;
  try {
    url = new URL(redirectUri);
  } catch {
    throw new Error("redirect_uri 必须是完整的 https 地址");
  }
  if (url.protocol !== "https:" || url.username || url.password || redirectUri.includes("*")) {
    throw new Error("redirect_uri 必须是 https 绝对地址，不能带通配符或账号密码");
  }
  return { clientId, redirectUri };
}

// ---------------------------------------------------------------------------
// Capability summary
//
// The point of the page: say plainly what this machine lets a client do, and why
// something is unavailable. Derived from the same values the server reads, so it
// cannot disagree with reality by more than a restart.
// ---------------------------------------------------------------------------

function buildCapabilities(env, hasOwnerGrant) {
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
  const fullDrive = env.ALL_PAIRED_CLIENTS_FULL_ACCESS === "true";
  const sensitive = env.CONSENT_SENSITIVE_FILE || "confirm";
  const ownerDirect = env.OWNER_COMMAND_POLICY === "direct";
  const allDirs = [...new Set([...dirs, ...ownerDirs])];
  const filesOn = fullDrive || allDirs.length > 0;

  // 每条能力都回答三个问题：能做什么、边界在哪、没开时是什么后果。
  // 不用「几个工具」这类数字——用户要的是能力，不是清单长度。
  const items = [];

  items.push({
    key: "files",
    title: "读写文件",
    on: filesOn,
    can: "浏览目录、按名字或内容搜索、读代码和文档、新建和修改文件、做局部补丁。",
    limits: filesOn
      ? [
          fullDrive ? "已配对客户端可访问本机挂载盘" : `授权目录：${allDirs.join("、")}`,
          `单个文件读取上限 ${readLimit}，写入上限 ${writeLimit}`,
          sensitive === "deny" ? "禁止读取敏感文件" :
            sensitive === "allow" ? "允许读取 .env 和密钥等敏感文件" : "读取敏感文件需要确认",
        ].filter(Boolean)
      : [],
    blocked: filesOn ? null : "还没指定允许访问的目录，AI 无法读写任何文件。",
  });

  items.push({
    key: "commands",
    title: "运行命令和 Git 操作",
    on: true,
    can: "在允许的目录里执行终端命令；查看 Git 状态、比对代码改动、走常用 Git 流程。",
    limits: [
      fullDrive ? "已配对客户端可直接执行命令，Gemini 等客户端仍可单独要求确认" :
        ownerDirect ? "机主客户端可直接执行，其他客户端仍需你确认" : "默认需要审批",
      allowlist.length && trusted.size
        ? `其中 ${allowlist.length} 条常用命令已放行，不需要每次确认`
        : null,
      `前台命令默认超时 ${cmdTimeout}`,
      Number(env.BG_COMMAND_TIMEOUT_MINUTES) > 0 ? `后台命令最长运行 ${Number(env.BG_COMMAND_TIMEOUT_MINUTES)} 分钟` : "后台命令默认不限时",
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

  const ownerOn = hasOwnerGrant && Boolean(env.OWNER_USER_ID?.trim());
  const missingIdentity = hasOwnerGrant && !ownerOn ? "已配置机主客户端，请先设置 OWNER_USER_ID。" : null;
  items.push({
    key: "build",
    title: "构建、调试和本地服务",
    on: ownerOn,
    can: "管理本地项目，触发构建和自动化测试（Windows 桌面、Android、Java、Python、Node.js），启停本地测试服务，查看后台任务日志。",
    limits: ownerOn ? ["这类高权限操作只对机主客户端开放"] : [],
    blocked: ownerOn ? null : missingIdentity ?? "还没绑定机主客户端，普通客户端即使连上也调不动这些功能。",
  });

  items.push({
    key: "admin",
    title: "改环境、传大文件、管客户端",
    on: ownerOn,
    can: "检查并调整本机开发工具链、传输安装包等大文件、查看和吊销其他已接入的 AI 客户端。",
    limits: ownerOn ? ["只对机主客户端开放"] : [],
    blocked: ownerOn ? null : missingIdentity ?? "尚未绑定机主客户端。",
  });

  return {
    // 一行总览，让用户三秒内知道这台机器的安全水位
    summary: {
      directories: allDirs.length,
      fullDrive,
      commandApproval: fullDrive ? "配对后免审" : ownerDirect ? "机主免审" : "需确认",
      ownerBound: ownerOn,
      ownerIdentityMissing: Boolean(missingIdentity),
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

/**
 * Reject a write that a different origin initiated.
 *
 * The Host check alone stops DNS rebinding, but a page served from elsewhere can
 * still POST to 127.0.0.1: browsers allow the request to be *sent* even though
 * they withhold the response. That is enough to write env files or restart
 * services, so writes additionally require either no Origin (curl, the page's own
 * same-origin fetches in older browsers) or an Origin that is this panel.
 */
function originAllowed(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const parsed = new URL(String(origin));
    return ALLOWED_HOSTS.has(`${parsed.host}`);
  } catch {
    return false;
  }
}

/** Require a JSON content type for writes, so a plain HTML form cannot post here. */
function jsonContentType(req) {
  return /^application\/json\b/i.test(String(req.headers["content-type"] ?? ""));
}

let pendingUpdateCheck;
let upgradePlan, planning = false;
async function handleUpgrade(req, res, pathname) {
  const reply = (status, body) => { sendJson(res, status, body); return true; };
  if (pathname === "/api/updates/status" && req.method === "GET") {
    return reply(200, {ok:true, job:readStatus(ROOT)});
  }
  if (req.method !== "POST" || !["/api/updates/preview","/api/updates/apply"].includes(pathname)) return false;
  if (!supervised(ROOT, process.ppid)) return reply(409, {ok:false,error:"请通过 WinMCP 守护进程启动面板后更新。"});
  if (planning || readStatus(ROOT)?.running) return reply(409, {ok:false,error:"更新任务正在运行。"});
  try {
    if (pathname.endsWith("/preview")) {
      planning = true;
      upgradePlan = null;
      const request = await readJsonBody(req,1024);
      const stable = request?.channel === "stable";
      if (stable && !process.env.WINMCP_RUNTIME_HOME) throw new UpgradeError("请先重启新版守护进程。");
      if (!stable && (HOME!==ROOT || info(HOME).active!=="base")) throw new UpgradeError("当前由运行包管理，请在独立的 Git 安装中更新开发版。");
      const plan = stable ? await packagePlan(HOME,request.rollback===true) : await preview(ROOT);
      upgradePlan = {...plan,id:randomUUID(),expires:Date.now()+600000};
      return reply(200,{ok:true,plan:upgradePlan});
    }
    const body = await readJsonBody(req,1024);
    if (!upgradePlan || upgradePlan.id !== body?.id || body?.confirmed !== true || Date.now() >= upgradePlan.expires) {
      return reply(409,{ok:false,error:"请先查看最新变更并确认更新。"});
    }
    const plan = upgradePlan;
    upgradePlan = null;
    const ports = [MCP_PORT];
    if (fs.existsSync(AS_ENV_FILE)) ports.push(AUTH_PORT);
    if (fs.existsSync(BRIDGE_ENV_FILE)) ports.push(BRIDGE_PORT);
    if (fs.existsSync(path.join(BROWSER_CODE, "server", "bridge-server.mjs"))) ports.push(BROWSER_BRIDGE_PORT);
    fs.mkdirSync(updateDir(ROOT),{recursive:true});
    const worker = fork(path.join(HERE,"upgrade-worker.mjs"),[],{
      cwd:ROOT,windowsHide:true,detached:true,stdio:["ignore","ignore","ignore","ipc"],execArgv:[]
    });
    const job={id:plan.id,local:plan.local,target:plan.target,pid:worker.pid,running:true,phase:"prepare",message:"正在准备更新"};
    worker.once("error",()=>saveStatus(ROOT,{...job,running:false,phase:"failed",message:"无法启动更新进程。"}));
    worker.on("message",msg=>{
      if(msg?.restart===plan.id && readStatus(ROOT)?.phase==="panel" && supervised(ROOT,process.ppid)) process.exit(0);
    });
    saveStatus(ROOT,job);
    worker.send({plan,ports,daemon:process.ppid,panel:process.pid,port:PORT});
    return reply(202,{ok:true,job});
  } catch (err) {
    return reply(409,{ok:false,error:err instanceof UpgradeError ? err.message : "无法准备更新，请检查网络、Git 和本地文件状态。"});
  } finally { if(pathname.endsWith("/preview")) planning=false; }
}
async function handleApi(req, res, pathname) {
  if (pathname.startsWith("/api/updates/") && pathname !== "/api/updates/check") return handleUpgrade(req,res,pathname);
  if (req.method==="POST" && readStatus(ROOT)?.running) {
    sendJson(res,409,{ok:false,error:"正在更新，暂时无法修改配置或重启。"});
    return true;
  }
  if (pathname === "/api/updates/check" && req.method === "POST") {
    const body = await readJsonBody(req,1024);
    if (body?.channel === "stable") {
      try { sendJson(res,200,await latest(HOME)); }
      catch { sendJson(res,503,{ok:false,...info(HOME),error:"无法获取 GitHub 正式版，请检查网络后重试。"}); }
      return true;
    }
    pendingUpdateCheck ??= checkUpstream(ROOT).finally(() => { pendingUpdateCheck = null; });
    const result = await pendingUpdateCheck;
    sendJson(res, result.ok ? 200 : 503, result);
    return true;
  }
  if (pathname === "/api/browser/open-extension" && req.method === "POST") {
    const opened = await openExtensionDirectory();
    sendJson(res, opened ? 200 : 409, { ok: opened });
    return true;
  }
  if (pathname === "/api/state") {
    const { values } = readEnvFile();
    // Keys that only matter under a particular AUTH_MODE. Showing "PIN 未设置" as
    // a bare fact made an operator think the PIN they type in the Gemini consent
    // page was missing: that is a different secret (AS_OWNER_PIN, in
    // oauth-prod/.env.oauth-as-prod), and AUTH_PIN is not even read while
    // AUTH_MODE=header. Report the reason instead of the raw absence.
    const authMode = values.AUTH_MODE || "header";
    const INACTIVE_REASON = {
      AUTH_PIN:
        authMode === "pin"
          ? null
          : `当前认证模式是 ${authMode}，此 PIN 不生效。只有 AUTH_MODE=pin 时才需要它。`,
      MCP_AUTH_TOKEN: null,
    };
    const fields = Object.entries(SCHEMA).map(([key, entry]) => {
      const raw = values[key] ?? entry.defaultValue ?? "";
      const isSecret = SECRET_KEYS.has(key);
      return {
        key,
        label: entry.label,
        kind: entry.kind,
        group: entry.group,
        help: entry.help,
        enum: entry.enum ?? null,
        // Chinese label per stored value; the value itself is what gets written.
        enumLabels: entry.enum ? (ENUM_LABELS[key] ?? {}) : null,
        isSet: raw.length > 0,
        inactiveReason: INACTIVE_REASON[key] ?? null,
        value: isSecret ? (raw.length > 0 ? MASK : "") : raw,
        masked: isSecret,
      };
    });
    const effectivePublicHost = (values.PUBLIC_HOST || values.NGROK_DOMAIN || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    const [mcp, auth, bridge, tunnel, browserBridge] = await Promise.all([
      probeMcpHealth(),
      probe(AUTH_PORT, "/health"),
      probe(BRIDGE_PORT, "/health"),
      probe(TUNNEL_METRICS_PORT, "/ready"),
      probeBrowserBridge(),
    ]);
    const envOwners = parseEnvOwnerIds(values);
    const clients = readPairedClients(envOwners);
    const hasOwnerGrant = envOwners.size > 0 || clients.some((client) => client.isOwner);
    sendJson(res, 200, {
      ok: true,
      envFile: ENV_FILE,
      groups: GROUP_ORDER,
      fields,
      services: [
        { name: "MCP 服务", port: MCP_PORT, ...mcp },
        { name: "OAuth 授权服务", port: AUTH_PORT, reachable: auth.ok, latencyMs: auth.latencyMs },
        { name: "OAuth 桥接", port: BRIDGE_PORT, reachable: bridge.ok, latencyMs: bridge.latencyMs },
        { name: "公网隧道", port: TUNNEL_METRICS_PORT, reachable: tunnel.ok, latencyMs: tunnel.latencyMs },
        { name: "浏览器桥", port: BROWSER_BRIDGE_PORT, optional: true, reachable: browserBridge.reachable, latencyMs: browserBridge.latencyMs, detail: browserBridge.detail },
      ],
      toolProfile: (values.MCP_TOOL_PROFILE || "full").trim().toLowerCase() === "compact" ? "compact" : "full",
      browserBridge: {
        ...browserBridge,
        port: BROWSER_BRIDGE_PORT,
        extensionDir: BROWSER_EXTENSION,
        extensionReady: !!extensionVersion(BROWSER_EXTENSION),
        serverDir: path.join(BROWSER_CODE, "server"),
        tokenFile: process.env.BROWSER_BRIDGE_TOKEN ? null : BROWSER_TOKEN_PATH,
        autoConfigReady: fs.existsSync(path.join(BROWSER_EXTENSION, "auto-config.json")),
        tokenExists: !!process.env.BROWSER_BRIDGE_TOKEN || fs.existsSync(BROWSER_TOKEN_PATH),
      },
      monitor: {
        executions: executionSummary(ROOT),
        records: localRecords(approvalDataDir()),
        checkedAt: new Date().toISOString(),
        tunnelPort: TUNNEL_METRICS_PORT,
        tunnelReachable: tunnel.ok,
        tunnelLatencyMs: tunnel.latencyMs,
        authorizeEvents: readAuthorizeEvents(16),
        daemonLogs: readDaemonLogs(28),
      },
      clients,
      restartPending: fs.existsSync(path.join(ROOT, "logs", "panel-reload.request")),
      capabilities: buildCapabilities(values, hasOwnerGrant),
      permissions: {
        levels: PERMISSION_LEVELS.map(({ id, label, desc }) => ({ id, label, desc })),
        active: detectPermissionLevel(values),
        // Report which raw switches the active level has made moot, so the page can
        // say "this setting is currently overridden" instead of showing a value
        // that looks like it is in force.
        overridden: values.ALL_PAIRED_CLIENTS_FULL_ACCESS === "true"
          ? ["GIT_COMMAND_POLICY", "DIRECTORY_APPROVAL_FALLBACK"]
          : [],
      },
      directories: {
        allowed: parseDirList(values.ALLOWED_DIRS),
        ownerDefault: parseDirList(values.OWNER_DEFAULT_DIRS),
        fullDrive: values.ALL_PAIRED_CLIENTS_FULL_ACCESS === "true",
        // Mounted drive letters, so "全盘" can be offered as a concrete checkbox
        // rather than asking someone to type "F:\" correctly.
        drives: listDrives(),
      },
      endpoints: {
        local: `http://127.0.0.1:${MCP_PORT}${values.MCP_ENDPOINT || "/mcp"}`,
        public: effectivePublicHost
          ? `https://${effectivePublicHost}${values.MCP_ENDPOINT || "/mcp"}`
          : null,
      },
      // Everything the page needs to render "paste this into your client".
      connection: {
        endpoint: effectivePublicHost
          ? `https://${effectivePublicHost}${values.MCP_ENDPOINT || "/mcp"}`
          : `http://127.0.0.1:${MCP_PORT}${values.MCP_ENDPOINT || "/mcp"}`,
        authHeader: values.AUTH_USER_HEADER || "x-aily-user",
        ownerUserId: values.OWNER_USER_ID || "",
        authMode: values.AUTH_MODE || "pin",
        publicHost: effectivePublicHost,
        isPublic: Boolean(effectivePublicHost),
      },
      // Report only whether a code is outstanding, never the code itself.
      // The code is a live credential (redeemable until it expires) and this
      // payload is re-fetched every few seconds by an auto-refreshing page, so
      // returning it here would spray a usable secret into the browser on a
      // timer. The explicit /api/pair/status call is where the operator asks
      // for it, and the redeem flow reads it from the server log itself.
      pairing: (() => {
        const latest = readLatestPairCode();
        return latest
          ? { pending: !latest.expired, expiresAt: latest.expiresAt, expired: latest.expired }
          : null;
      })(),
      gemini: {
        ...readGeminiAccounts(),
        // Shown on the page so the operator can paste the exact same resource URL
        // into every Gemini connector; all accounts share one issuer/resource.
        issuer: (readEnvFile(AS_ENV_FILE).values.AS_ISSUER ?? "").trim(),
        pinConfigured: (readEnvFile(AS_ENV_FILE).values.AS_OWNER_PIN ?? "").length >= 8,
        resourceUrl: (readEnvFile(AS_ENV_FILE).values.AS_RESOURCE_URL ?? "").trim(),
      },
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

  // Add or replace one Gemini account. Writes BOTH env files so the account is
  // registered for authorization and accepted by the bridge; a half-registered
  // account would authorize fine and then fail every tool call with 401.
  if (pathname === "/api/gemini/pin" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req, 2048);
    } catch {
      sendJson(res, 400, { ok: false, error: "无效的 PIN 请求" });
      return true;
    }
    if (typeof body?.pin !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(body.pin)) {
      sendJson(res, 400, { ok: false, error: "PIN 须为 8–128 位字母、数字、下划线或连字符" });
      return true;
    }
    try {
      fs.accessSync(AS_ENV_FILE, fs.constants.R_OK);
      writeEnvChanges({ AS_OWNER_PIN: body.pin }, AS_ENV_FILE);
      sendJson(res, 200, { ok: true, restartRequired: false });
    } catch {
      sendJson(res, 500, { ok: false, error: "无法保存 OAuth PIN，请检查授权服务配置文件" });
    }
    return true;
  }

  if (pathname === "/api/gemini/accounts" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message });
      return true;
    }
    let account;
    try {
      account = validateGeminiAccount(body);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message });
      return true;
    }

    const current = readGeminiAccounts();
    // Legacy single-value accounts are folded into the list rather than dropped:
    // filtering them out here would silently unregister the account that is
    // already working, because AS_GEMINI_CLIENT_ID is cleared in the same write.
    const pairs = current.accounts.map(({ clientId, redirectUri }) => ({ clientId, redirectUri }));
    // Key on the full pair, not the client id: one public client may legitimately
    // be registered with several callbacks, and replacing by id would drop the
    // other connectors that share it.
    const existing = pairs.findIndex(
      (pair) => pair.clientId === account.clientId && pair.redirectUri === account.redirectUri,
    );
    if (existing >= 0) pairs[existing] = account;
    else pairs.push(account);

    const bridgeIds = [
      ...new Set([
        ...pairs.map((pair) => pair.clientId),
        ...current.orphans,
      ]),
    ];

    try {
      writeBothEnvFiles({
        as: {
          [GEMINI_CLIENT_ID_KEY]: serializeGeminiPairs(pairs),
          // The legacy pair is folded into the list above; clearing it avoids the
          // same account being registered twice under two shapes.
          AS_GEMINI_CLIENT_ID: "",
          AS_GEMINI_REDIRECT_URI: "",
        },
        bridge: {
          [BRIDGE_CLIENT_IDS_KEY]: bridgeIds.join(","),
          BRIDGE_GEMINI_CLIENT_ID: "",
        },
      });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: `写入失败：${error.message}` });
      return true;
    }
    try {
      const meta = readGeminiMeta();
      const prev = meta[account.clientId] ?? {};
      const nowIso = new Date().toISOString();
      const nextLabel = typeof body?.label === "string"
        ? body.label.trim().slice(0, 64)
        : (typeof prev.label === "string" ? prev.label : "");
      meta[account.clientId] = {
        label: nextLabel,
        createdAt: prev.createdAt || nowIso,
        updatedAt: nowIso,
      };
      writeGeminiMeta(meta);
    } catch {
      // Metadata write is best-effort; env registration already succeeded.
    }
    sendJson(res, 200, {
      ok: true,
      restartRequired: false,
      note: "已写入两个 OAuth 环境文件，授权服务与桥接自动热更新生效，无需重启。",
      gemini: readGeminiAccounts(),
    });
    return true;
  }

  // Persist an account label / note for a registered Gemini OAuth client_id.
  if (pathname === "/api/gemini/accounts/note" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message });
      return true;
    }
    const clientId = String(body?.clientId ?? "").trim();
    if (!clientId) {
      sendJson(res, 400, { ok: false, error: "缺少 clientId" });
      return true;
    }
    const current = readGeminiAccounts();
    const matched = current.accounts.find((entry) => entry.clientId === clientId);
    if (!matched) {
      sendJson(res, 404, { ok: false, error: "没有找到这个 Gemini 账号" });
      return true;
    }
    const label = String(body?.label ?? "").trim().slice(0, 64);
    try {
      const meta = readGeminiMeta();
      const prev = meta[clientId] ?? {};
      const nowIso = new Date().toISOString();
      meta[clientId] = {
        label,
        createdAt: prev.createdAt || matched.createdAt || nowIso,
        updatedAt: nowIso,
      };
      writeGeminiMeta(meta);
    } catch (error) {
      sendJson(res, 500, { ok: false, error: `保存备注失败：${error.message}` });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      gemini: readGeminiAccounts(),
    });
    return true;
  }

  // Remove one Gemini account from both files.
  if (pathname === "/api/gemini/accounts/remove" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message });
      return true;
    }
    const clientId = String(body?.clientId ?? "").trim();
    if (!clientId) {
      sendJson(res, 400, { ok: false, error: "缺少 clientId" });
      return true;
    }

    const current = readGeminiAccounts();
    const remaining = current.accounts.filter((entry) => entry.clientId !== clientId);
    if (remaining.length === current.accounts.length) {
      sendJson(res, 404, { ok: false, error: "没有找到这个 Gemini 账号" });
      return true;
    }
    if (remaining.length === 0) {
      // An empty list would make the authorization server refuse to start, which
      // takes the whole Gemini channel down. Refuse rather than surprise them.
      sendJson(res, 409, {
        ok: false,
        error: "至少需要保留一个 Gemini 账号，否则授权服务会无法启动。请先添加新账号再删除旧的。",
      });
      return true;
    }

    // Keep every other id the bridge already knew about: an orphan is still a
    // registration someone may be about to fix, and dropping it here would make
    // removing one account quietly clean up unrelated state.
    const bridgeIds = [
      ...new Set([
        ...remaining.map((entry) => entry.clientId),
        ...current.orphans.filter((id) => id !== clientId),
      ]),
    ];

    try {
      writeBothEnvFiles({
        as: {
          [GEMINI_CLIENT_ID_KEY]: serializeGeminiPairs(
            remaining.map(({ clientId: id, redirectUri }) => ({ clientId: id, redirectUri })),
          ),
          AS_GEMINI_CLIENT_ID: "",
          AS_GEMINI_REDIRECT_URI: "",
        },
        bridge: {
          [BRIDGE_CLIENT_IDS_KEY]: bridgeIds.join(","),
          BRIDGE_GEMINI_CLIENT_ID: "",
        },
      });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: `写入失败：${error.message}` });
      return true;
    }
    try {
      const meta = readGeminiMeta();
      if (meta[clientId]) {
        delete meta[clientId];
        writeGeminiMeta(meta);
      }
    } catch {
      // Best-effort cleanup.
    }
    sendJson(res, 200, {
      ok: true,
      restartRequired: false,
      note: "已删除并自动热更新生效，无需重启。",
      gemini: readGeminiAccounts(),
    });
    return true;
  }

  if (pathname === "/api/clients/mint" && req.method === "POST") {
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
    const grantOwner = body?.grantOwner !== false;
    const result = await callLocalAdmin("POST", "/clients/local-mint", { label, owner: grantOwner });
    if (result.body?.ok) {
      result.body.ownerUserId = readEnvFile().values.OWNER_USER_ID || "owner";
    }
    sendJson(res, result.status || 502, result.body);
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
    const grantOwner = body?.grantOwner !== false;
    const result = await redeemPairCode(code, label);
    if (result.body?.ok && grantOwner && result.body?.client?.id) {
      const ownerRes = await callLocalAdmin("POST", "/clients/local-set-owner", {
        id: result.body.client.id,
        owner: true,
      });
      result.body.ownerGranted = Boolean(ownerRes.body?.ok);
      result.body.ownerUserId = readEnvFile().values.OWNER_USER_ID || "owner";
      if (!ownerRes.body?.ok) {
        result.body.ownerGrantWarning = ownerRes.body?.error || "未能自动授予 Owner 权限";
      }
    }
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

    queueServiceReload();

    // 重启后服务端会先写日志再开放端口；给它时间把新的配对码打出来。
    let fresh = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      const candidate = readLatestPairCode();
      if (candidate && candidate.code !== before && !candidate.expired && (await probePairingStatus())?.pairingPending === true) {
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

    const grantOwner = body?.grantOwner !== false;
    const result = await redeemPairCode(fresh.code, label);
    if (result.body?.ok && grantOwner && result.body?.client?.id) {
      const ownerRes = await callLocalAdmin("POST", "/clients/local-set-owner", {
        id: result.body.client.id,
        owner: true,
      });
      result.body.ownerGranted = Boolean(ownerRes.body?.ok);
      result.body.ownerUserId = readEnvFile().values.OWNER_USER_ID || "owner";
      if (!ownerRes.body?.ok) {
        result.body.ownerGrantWarning = ownerRes.body?.error || "未能自动授予 Owner 权限";
      }
    }
    sendJson(res, result.status || 502, result.body);
    return true;
  }

  if (pathname === "/api/clients/owner" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message });
      return true;
    }
    const identifier = typeof body?.id === "string" ? body.id.trim() : "";
    if (!identifier) {
      sendJson(res, 400, { ok: false, error: "缺少客户端 ID" });
      return true;
    }
    if (typeof body?.owner !== "boolean") {
      sendJson(res, 400, { ok: false, error: "缺少 owner 布尔值" });
      return true;
    }
    const result = await callLocalAdmin("POST", "/clients/local-set-owner", {
      id: identifier,
      owner: body.owner,
    });
    if (!result.body?.ok) {
      sendJson(res, result.status || 502, result.body);
      return true;
    }
    let restartRequired = false;
    if (!body.owner) {
      const { values } = readEnvFile();
      const lower = identifier.toLowerCase();
      const changes = {};
      if ((values.OWNER_CLIENT_ID || "").trim().toLowerCase() === lower) {
        changes.OWNER_CLIENT_ID = "";
      }
      const list = (values.OWNER_CLIENT_IDS || "")
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);
      const filtered = list.filter((v) => v.toLowerCase() !== lower);
      if (filtered.length !== list.length) {
        changes.OWNER_CLIENT_IDS = filtered.join(",");
      }
      if (Object.keys(changes).length > 0) {
        writeEnvChanges(changes);
        restartRequired = true;
      }
    }
    sendJson(res, 200, { ...result.body, restartRequired });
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

  // Browse the filesystem to pick a directory, instead of making the operator
  // type a Windows path from memory (and get the trailing slash and case wrong).
  // Read-only, directories only, and never follows a path outside a drive root.
  if (pathname === "/api/browse") {
    const target = (new URL(req.url ?? "/", `http://${HOST}`).searchParams.get("path") ?? "").trim();
    sendJson(res, 200, browseDirectory(target));
    return true;
  }

  // Switch permission level by writing the six underlying variables at once.
  if (pathname === "/api/permissions" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message });
      return true;
    }
    const level = PERMISSION_LEVELS.find((entry) => entry.id === body?.level);
    if (!level) {
      sendJson(res, 400, { ok: false, error: "未知的权限档位" });
      return true;
    }
    try {
      writeEnvChanges(level.values);
    } catch (error) {
      sendJson(res, 500, { ok: false, error: `写入失败：${error.message}` });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      level: level.id,
      changed: Object.keys(level.values),
      restartRequired: true,
      note: `已设为「${level.label}」。重启通道后生效。`,
    });
    return true;
  }

  // Replace the directory allowlist. Accepts the full list, so the page can add
  // and remove rows without the server having to understand incremental edits.
  if (pathname === "/api/directories" && req.method === "POST") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message });
      return true;
    }
    if (!Array.isArray(body?.allowed)) {
      sendJson(res, 400, { ok: false, error: "allowed 必须是数组" });
      return true;
    }
    const cleaned = [];
    for (const raw of body.allowed) {
      if (typeof raw !== "string") {
        sendJson(res, 400, { ok: false, error: "目录必须是文本" });
        return true;
      }
      const dir = raw.trim();
      if (!dir) continue;
      if (/[\r\n]/.test(dir)) {
        sendJson(res, 400, { ok: false, error: "目录不能包含换行" });
        return true;
      }
      // A relative entry would be resolved against the server's own cwd, which is
      // almost never what the operator meant and is hard to notice afterwards.
      if (!/^[A-Za-z]:[\\/]/.test(dir)) {
        sendJson(res, 400, { ok: false, error: `目录必须是绝对路径，例如 F:\\MyProjects：${dir}` });
        return true;
      }
      cleaned.push(dir.replace(/[\\/]+$/, (match) => (dir.length <= 3 ? match : "")) || dir);
    }
    if (cleaned.length === 0) {
      sendJson(res, 400, { ok: false, error: "至少需要一个目录" });
      return true;
    }
    const joined = cleaned.join(",");
    try {
      // Both keys are written the same way: they are merged at runtime, and
      // leaving OWNER_DEFAULT_DIRS stale would keep granting paths the operator
      // just removed.
      writeEnvChanges({ ALLOWED_DIRS: joined, OWNER_DEFAULT_DIRS: joined });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: `写入失败：${error.message}` });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      allowed: cleaned,
      restartRequired: true,
      note: "目录已更新。重启通道后生效。",
    });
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
    queueServiceReload();
    sendJson(res, 202, { ok: true });
    return true;
  }

  return false;
}

function queueServiceReload() {
  fs.writeFileSync(path.join(ROOT, "logs", "panel-reload.request"), "", { flag: "a" });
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
      sendJson(res, 200, { ok: true, service: "winmcp-panel", status: "ok", pid:process.pid,
        version:fs.existsSync(path.join(HERE,"../package.json")) ? JSON.parse(fs.readFileSync(path.join(HERE,"../package.json"),"utf8")).version : null });
      return;
    }
    // Origin is checked on EVERY /api request, not just writes. A cross-origin
    // page cannot read the response, but it can still trigger a GET whose side
    // effect is information disclosure in the server's own logs, and /api/browse
    // enumerates the filesystem. The Host check stops DNS rebinding; this stops a
    // page on another origin from driving the API through the operator's browser.
    if (url.pathname.startsWith("/api/") && !originAllowed(req)) {
      sendJson(res, 403, { ok: false, error: "拒绝来自其他站点的请求" });
      return;
    }
    // Writes additionally must be JSON, so a plain HTML form cannot post here.
    // Every write goes through both checks, not just the new Gemini routes: the
    // existing save/restart/revoke endpoints had the same exposure.
    if (url.pathname.startsWith("/api/") && req.method !== "GET" && req.method !== "HEAD") {
      if (!jsonContentType(req)) {
        sendJson(res, 415, { ok: false, error: "写入请求必须使用 application/json" });
        return;
      }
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
