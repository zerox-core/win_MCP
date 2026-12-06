import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseEnv } from "node:util";
import { LOCAL_APPROVAL_HEADER, LOCAL_APPROVAL_PATH, readLocalApprovalSecret } from "./local-approval.mjs";

const DECISIONS = {
  once: ["allow_once", "仅本次"],
  session: ["allow_session", "本次会话"],
  permanent: ["allow_permanent", "永久"],
  deny: ["deny", "拒绝"],
};

async function main() {
  let [id, selection, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error("用法：node oauth-prod/approve.mjs [审批编号] [once|session|permanent|deny]");
  const secret = readLocalApprovalSecret();
  if (!secret) throw new Error("无法读取 WinMCP 本机管理密钥。");
  let config = {};
  try { config = parseEnv(readFileSync(new URL("./.env.oauth-bridge-prod", import.meta.url), "utf8")); } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const port = Number(process.env.BRIDGE_PORT || config.BRIDGE_PORT || 3020);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("WinMCP 桥接端口无效。");
  const url = `http://127.0.0.1:${port}${LOCAL_APPROVAL_PATH}`;

  async function post(payload) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", [LOCAL_APPROVAL_HEADER]: secret },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(135_000),
    });
    const body = await response.json();
    if (!response.ok) {
      if (response.status === 409) throw new Error("审批已处理或已到期。");
      throw new Error(`WinMCP 命令审批不可用（HTTP ${response.status}）。`);
    }
    return body;
  }

  const { approvals } = await post({ action: "pending" });
  if (!id) {
    if (!approvals.length) console.log("没有待审批的 Gemini 请求。");
    for (const approval of approvals) console.log(`${approval.id}  ${approval.tool}\n${approval.message}`);
    return;
  }

  let approval = approvals.find(entry => entry.id === id);
  if (!approval) throw new Error("未找到该待审批请求。");
  while (approval) {
    console.log(`${approval.tool}\n${approval.message}`);
    if (!selection) {
      if (!process.stdin.isTTY) throw new Error("请从本机终端选择，或传入明确的审批选项。");
      const choices = Object.entries(DECISIONS).filter(([, [value]]) => approval.choices.includes(value));
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        choices.forEach(([, [, label]], index) => console.log(`${index + 1}. ${label}`));
        const answer = (await rl.question("输入编号，直接回车取消：")).trim();
        if (!answer) return;
        selection = choices[Number(answer) - 1]?.[0];
      } finally {
        rl.close();
      }
    }
    const decision = Object.hasOwn(DECISIONS, selection) ? DECISIONS[selection][0] : null;
    if (!decision || !approval.choices.includes(decision)) throw new Error("该审批请求不支持这个选项。");
    const result = await post({ action: "decide", id: approval.id, decision });
    if (result.status === "pending") {
      approval = result.approval;
      selection = undefined;
      console.log(`此操作还需审批，编号 ${approval.id}。`);
      if (process.stdin.isTTY) continue;
      return;
    }
    if (result.error) {
      console.error(result.error.message);
      process.exitCode = 1;
      return;
    }
    const texts = result.result?.content?.filter(item => item.type === "text").map(item => item.text) ?? [];
    console.log(texts.length ? texts.join("\n") : result.result?.structuredContent ?? "请求已处理。");
    if (result.result?.isError && decision !== "deny") process.exitCode = 1;
    return;
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
