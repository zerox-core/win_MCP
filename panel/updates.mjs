import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import path from "node:path";

const run = promisify(execFile);
const repo = "https://github.com/zerox-core/win_MCP.git";
const ref = "refs/heads/main";
const options = { windowsHide: true, timeout: 12000, maxBuffer: 65536 };

// Honor enabled loopback proxies on Windows without changing Git's configuration.
async function systemProxy() {
  if (process.platform !== "win32" || process.env.HTTPS_PROXY || process.env.ALL_PROXY) return [];
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
  const query = async name => (await run("reg.exe", ["query", key, "/v", name], options)).stdout;
  try {
    if (!/REG_DWORD\s+0x1\s*$/i.test(await query("ProxyEnable"))) return [];
    const match = (await query("ProxyServer")).match(/REG_SZ\s+(?:http:\/\/)?(127\.0\.0\.1|localhost):(\d{1,5})\s*$/i);
    if (match && Number(match[2]) <= 65535) return ["-c", "http.proxy=http://127.0.0.1:" + match[2]];
  } catch { /* No system proxy available. */ }
  return [];
}

export async function compareHeads(git, local, upstream) {
  if (local === upstream) return { state: "current", ahead: 0, behind: 0 };
  // A new remote commit may not exist locally. Do not fetch objects or update refs.
  const known = await git("rev-parse", "--verify", "--quiet", upstream + "^{commit}")
    .catch(err => { if (err.code === 1) return ""; throw err; });
  if (!known) return { state: "unseen" };
  if (await git("rev-parse", "--is-shallow-repository") === "true") return { state: "incomplete" };
  const counts = await git("rev-list", "--left-right", "--count", local + "..." + upstream);
  if (!/^\d+\s+\d+$/.test(counts)) throw new Error("Invalid comparison");
  const [ahead, behind] = counts.split(/\s+/).map(Number);
  return { state: ahead && behind ? "diverged" : ahead ? "ahead" : "behind", ahead, behind };
}

export async function checkUpstream(root) {
  const git = async (...args) => (await run("git", args, {
    ...options, cwd: root,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_NO_LAZY_FETCH: "1" },
  })).stdout.trim();
  let local;
  if (existsSync(path.join(root, ".git"))) {
    try { local = await git("rev-parse", "--verify", "HEAD"); }
    catch (e) { return { ok: false, error: e.code === "ENOENT" ? "未找到 Git，请安装 Git 后重试。" : "无法读取本地 Git 提交。" }; }
  }
  let upstream;
  try {
    const proxy = await systemProxy();
    const remote = (...config) => git(...config, "-c", "credential.helper=", "ls-remote", "--exit-code", repo, ref);
    let output;
    try { output = await remote(...proxy); }
    catch (err) { if (!proxy.length) throw err; output = await remote(); }
    upstream = output.match(/^([0-9a-f]{40})\s+refs\/heads\/main$/)?.[1];
    if (!upstream) throw new Error("Missing main");
  } catch (err) {
    return { ok: false, error: err.code === "ENOENT" ? "未找到 Git，请安装 Git 后重试。" : "无法读取 GitHub 上游分支，请检查网络或代理后重试。" };
  }
  const result = { ok: true, local: local?.slice(0, 8) ?? null, upstream: upstream.slice(0, 8),
    checkedAt: new Date().toISOString() };
  if (!local) return { ...result, state: "archive" };
  try { return { ...result, ...await compareHeads(git, local, upstream) }; }
  catch { return { ...result, state: "incomplete" }; }
}
