import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

export const LOCAL_APPROVAL_PATH = "/_winmcp/local-approval";
export const LOCAL_APPROVAL_HEADER = "x-winmcp-local-admin";
const TTL_MS = 2 * 60_000;
const MAX_PENDING = 64;
const MAX_CACHED_RESULT_BYTES = 256 * 1024;
const DECISIONS = new Set(["allow_once", "allow_session", "allow_permanent", "deny"]);
const REPO_ENV = new URL("../.env", import.meta.url);
const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

export function readLocalApprovalSecret() {
  try {
    let env = {};
    try { env = parseEnv(readFileSync(REPO_ENV, "utf8")); } catch (error) {
      if (error.code !== "ENOENT") return null;
    }
    const root = process.env.APPROVAL_DATA_DIR || env.APPROVAL_DATA_DIR ||
      (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "win-mcp"));
    if (!root) return null;
    const secret = readFileSync(join(resolve(REPO_ROOT, root), "local-admin.secret"), "utf8").trim();
    return secret.length >= 32 ? secret : null;
  } catch {
    return null;
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalJson(value[key])]));
}

export function approvalKey(token, tool, args) {
  return createHash("sha256").update(JSON.stringify([token, tool, canonicalJson(args)])).digest("hex");
}

export function readApproval(result) {
  if (result?.resultType !== "input_required" || typeof result.requestState !== "string") return null;
  const entries = Object.entries(result.inputRequests ?? {});
  if (entries.length !== 1) return null;
  const [[form, request]] = entries;
  const choices = request?.params?.requestedSchema?.properties?.decision?.enum;
  if (!["directory_approval", "approval"].includes(form) || request?.method !== "elicitation/create" ||
      typeof request.params.message !== "string" || !Array.isArray(choices) ||
      choices.length < 2 || !choices.includes("deny") || !choices.every(choice => DECISIONS.has(choice))) return null;
  return { form, choices, message: request.params.message, requestState: result.requestState };
}

export function approvalResult(id, code, message) {
  return {
    jsonrpc: "2.0", id,
    result: {
      isError: true,
      content: [{ type: "text", text: message }],
      structuredContent: { code, message },
    },
  };
}

export function createLocalApprovals({ now = Date.now, localSecret = readLocalApprovalSecret } = {}) {
  const entries = new Map();

  function prune() {
    for (const [key, entry] of entries) {
      if (entry.status !== "running" && entry.expiresAt <= now()) entries.delete(key);
    }
  }

  function describe(entry) {
    const { id, tool, form, message, choices, expiresAt } = entry;
    return { id, tool, form, message, choices, expiresAt };
  }

  function pending(approval) {
    return { ...approval, id: randomUUID(), expiresAt: now() + TTL_MS, status: "pending" };
  }

  return {
    get(key) {
      prune();
      return entries.get(key);
    },
    add(key, tool, approval, resume) {
      prune();
      const existing = entries.get(key);
      if (existing) return existing;
      if (entries.size >= MAX_PENDING) return null;
      const entry = { ...pending(approval), tool, resume };
      entries.set(key, entry);
      return entry;
    },
    async handle(req, res, path, sendJson, readBody) {
      if (path !== LOCAL_APPROVAL_PATH) return false;
      const port = req.socket.localPort;
      if (req.socket.remoteAddress !== "127.0.0.1" || req.headers.host !== `127.0.0.1:${port}` ||
          req.headers.origin || req.headers["cf-connecting-ip"] || req.headers.forwarded ||
          req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"]) {
        sendJson(res, 404, { error: "not_found" });
        return true;
      }
      res.setHeader("Cache-Control", "no-store");
      const presented = Buffer.from(req.headers[LOCAL_APPROVAL_HEADER] ?? "");
      const expected = Buffer.from(localSecret() ?? "");
      if (!expected.length || presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
        sendJson(res, 401, { error: "local_approval_authentication_required" });
        return true;
      }
      if (req.method !== "POST" || req.headers["content-type"]?.split(";")[0] !== "application/json") {
        sendJson(res, 415, { error: "expected_json" });
        return true;
      }
      let message;
      try {
        message = JSON.parse((await readBody(req, 1024)).toString("utf8"));
      } catch {
        sendJson(res, 400, { error: "invalid_request" });
        return true;
      }
      prune();
      if (message?.action === "pending") {
        sendJson(res, 200, { approvals: [...entries.values()].filter(entry => entry.status === "pending").map(describe) });
      } else if (message?.action === "decide") {
        const entry = [...entries.values()].find(item => item.id === message.id);
        if (!entry || entry.status !== "pending" || !entry.choices.includes(message.decision)) {
          sendJson(res, 409, { error: "approval_unavailable" });
        } else {
          entry.status = "running";
          let outcome;
          try {
            outcome = message.decision === "deny"
              ? { result: approvalResult(null, "APPROVAL_DENIED", "用户已拒绝此操作。").result }
              : await entry.resume({
                requestState: entry.requestState,
                inputResponses: { [entry.form]: { action: "accept", content: { decision: message.decision } } },
              });
          } catch {
            outcome = { result: approvalResult(null, "APPROVAL_EXECUTION_FAILED", "WinMCP 无法继续已批准的请求。").result };
          }
          const next = readApproval(outcome.result);
          if (next) {
            Object.assign(entry, pending(next));
            sendJson(res, 200, { status: "pending", approval: describe(entry) });
          } else {
            entry.status = "completed";
            entry.expiresAt = now() + TTL_MS;
            entry.outcome = Buffer.byteLength(JSON.stringify(outcome)) <= MAX_CACHED_RESULT_BYTES
              ? outcome
              : { result: { content: [{ type: "text", text: "此请求已执行，完整结果已返回本机命令。" }] } };
            delete entry.resume;
            delete entry.requestState;
            sendJson(res, 200, { status: "completed", ...outcome });
          }
        }
      } else {
        sendJson(res, 400, { error: "invalid_request" });
      }
      return true;
    },
  };
}
