#!/usr/bin/env node
/**
 * Gemini OAuth 链路诊断 —— 逐段验证，定位到底卡在哪。
 *
 * 用法: node scripts/diagnose-gemini-oauth.mjs [--pin <PIN>]
 *
 * 不给 --pin 时只验证到「授权页出现」为止，不会真的授权。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const RESOURCE = "https://mcp-oauth.example.com/mcp";
const ISSUER = "https://mcp-oauth.example.com";

function readEnvFile(file) {
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i <= 0) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

const asEnv = readEnvFile(path.join(ROOT, "oauth-prod", ".env.oauth-as-prod"));
const CLIENT_ID = asEnv.AS_GEMINI_CLIENT_ID;
const REDIRECT = asEnv.AS_GEMINI_REDIRECT_URI;

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest();

const pinArgIndex = process.argv.indexOf("--pin");
const PIN = pinArgIndex > 0 ? process.argv[pinArgIndex + 1] : null;

function step(n, label) {
  console.log(`\n[${n}] ${label}`);
}
function ok(msg) {
  console.log(`    ✓ ${msg}`);
}
function bad(msg) {
  console.log(`    ✗ ${msg}`);
}

const results = [];

async function main() {
  step(1, "OAuth 元数据可达");
  const meta = await fetch(`${ISSUER}/.well-known/oauth-authorization-server`).then((r) => r.json());
  ok(`issuer=${meta.issuer}`);
  ok(`authorize=${meta.authorization_endpoint}`);
  ok(`token=${meta.token_endpoint}`);

  step(2, "受保护资源元数据可达");
  const prm = await fetch(`${ISSUER}/.well-known/oauth-protected-resource`).then((r) => r.json());
  ok(`resource=${prm.resource}`);
  if (prm.resource !== RESOURCE) bad(`resource 不匹配，期望 ${RESOURCE}`);
  results.push(["资源元数据", prm.resource === RESOURCE]);

  step(3, "bridge 拒绝无 token 的请求");
  const noAuth = await fetch("http://127.0.0.1:3020/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  if (noAuth.status === 401) ok("401，符合预期");
  else bad(`期望 401，实际 ${noAuth.status}`);

  step(4, "构造授权请求（带 resource）");
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = b64url(sha256(verifier));
  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "mcp:full",
    state: "diag",
    resource: RESOURCE,
  });
  const authUrl = `${meta.authorization_endpoint}?${params}`;
  ok(`client_id=${CLIENT_ID}`);
  ok(`redirect_uri=${REDIRECT.slice(0, 60)}...`);
  ok(`resource=${RESOURCE}`);

  step(5, "获取授权页");
  const page = await fetch(authUrl, { redirect: "manual" });
  const html = await page.text();
  if (page.status === 200 && html.includes("Authorize WinMCP")) {
    ok("返回授权确认页（需要 PIN）");
  } else if (page.status === 302) {
    const loc = page.headers.get("location") ?? "";
    bad(`被重定向并带错误：${loc.slice(0, 160)}`);
    results.push(["授权页", false]);
    return;
  } else {
    bad(`意外状态 ${page.status}`);
    results.push(["授权页", false]);
    return;
  }
  if (!html.includes('name="pin"')) bad("授权页缺少 PIN 输入框");
  results.push(["授权页", true]);

  if (!PIN) {
    console.log("\n未提供 --pin，到此为止。");
    console.log("带上 PIN 重跑可完成全链路验证：");
    console.log("  node scripts/diagnose-gemini-oauth.mjs --pin <AS_OWNER_PIN 的值>");
    printSummary();
    return;
  }

  step(6, "提交 PIN 批准");
  const form = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    scope: "mcp:full",
    state: "diag",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    pin: PIN,
    consent: "approve",
  });
  const approved = await fetch(`${meta.authorization_endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
    redirect: "manual",
  });
  const loc = approved.headers.get("location") ?? "";
  const code = loc ? new URL(loc).searchParams.get("code") : null;
  if (code) {
    ok(`拿到授权码 ${code.slice(0, 10)}...`);
    results.push(["PIN 批准", true]);
  } else {
    bad(`未拿到授权码：${loc.slice(0, 200)}`);
    results.push(["PIN 批准", false]);
    printSummary();
    return;
  }

  step(7, "换取 access token");
  const tokenBody = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    client_id: CLIENT_ID,
    code_verifier: verifier,
    resource: RESOURCE,
  });
  const tokenRes = await fetch(meta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: tokenBody,
  });
  const token = await tokenRes.json();
  if (!token.access_token) {
    bad(`换 token 失败：${JSON.stringify(token)}`);
    results.push(["换 token", false]);
    printSummary();
    return;
  }
  ok(`access_token 有效期 ${token.expires_in} 秒`);
  if (token.refresh_token) ok("同时拿到 refresh_token");
  results.push(["换 token", true]);

  step(8, "用 token 调用 bridge");
  const call = await fetch("http://127.0.0.1:3020/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token.access_token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "diag", version: "1" },
      },
    }),
  });
  const callText = await call.text();
  if (call.status === 200) {
    ok("bridge 接受 token，上游已响应");
    console.log(`    ${callText.slice(0, 120).replace(/\n/g, " ")}`);
    results.push(["bridge 调用", true]);
  } else {
    bad(`bridge 返回 ${call.status}：${callText.slice(0, 160)}`);
    results.push(["bridge 调用", false]);
  }

  printSummary();
}

function printSummary() {
  console.log("\n" + "=".repeat(52));
  console.log("诊断结果");
  console.log("=".repeat(52));
  for (const [name, pass] of results) {
    console.log(`  ${pass ? "✓" : "✗"}  ${name}`);
  }
  const failed = results.filter(([, p]) => !p);
  console.log(
    failed.length === 0
      ? "\n全部通过。Gemini 侧若仍失败，问题在 Google 端授权记录，需在 Gemini 设置里移除后重新添加。"
      : `\n有 ${failed.length} 项失败，见上。`,
  );
}

main().catch((error) => {
  console.error("\n诊断异常:", error.message);
  process.exitCode = 1;
});
