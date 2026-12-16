// WinMCP 本地通道工作台（零外链，仅本机回环）

const el = (id) => document.getElementById(id);

const ui = {
  tab: "overview",
  hub: (() => {
    try { return localStorage.getItem("winmcp:hub") || "gemini"; } catch { return "gemini"; }
  })(),
  theme: "dark",
  // Two ways in, and only two: a connector that speaks MCP natively, or a model
  // that only has HTTP and must be handed the JSON-RPC protocol.
  mode: "connector", // connector | manual
  logFilter: "all",
  label: "cloud-agent-01",
  grantOwner: true,
  hostOverride: null,
  issuedKey: null,
  issuedLabel: null,
  wizStep: 0,
  wizTransport: "cloudflare", // cloudflare | ngrok | local
  lastState: null,
  configRenderedOnce: false,
  confirmAction: null,
  // Set while the operator is adding a Gemini account, so a half-typed form
  // survives the 4-second refresh instead of being wiped under their cursor.
  geminiDraft: null,
};

const mcpWave = Array.from({ length: 36 }, () => 2);
const tunWave = Array.from({ length: 36 }, () => 10);

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

let toastTimer = null;
function toast(message) {
  const node = el("toast");
  node.textContent = message;
  node.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.classList.remove("show"); }, 2300);
}

async function copyText(value, label = "已复制") {
  try {
    await navigator.clipboard.writeText(value);
    toast(label);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = value;
    area.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    area.remove();
    toast(ok ? label : "复制失败，请手动复制");
    return ok;
  }
}

function relativeTime(iso) {
  if (!iso) return "从未使用";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "未知";
  const sec = Math.floor(Math.max(0, Date.now() - then) / 1000);
  if (sec < 60) return sec < 5 ? "刚刚" : `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  return day < 30 ? `${day} 天前` : new Date(iso).toLocaleDateString();
}

function formatShortDateTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function openConfirm(title, desc, onConfirm) {
  el("modal-title").textContent = title;
  el("modal-desc").textContent = desc;
  ui.confirmAction = onConfirm;
  el("modal-bg").hidden = false;
}

function closeConfirm() {
  el("modal-bg").hidden = true;
  ui.confirmAction = null;
}

async function getState() {
  const response = await fetch("/api/state", { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function envVal(key, fallback = "") {
  const f = ui.lastState?.fields?.find((x) => x.key === key);
  return f?.value ?? fallback;
}

function currentHost() {
  if (ui.hostOverride !== null) return ui.hostOverride;
  return ui.lastState?.connection?.publicHost || "";
}

function currentEndpoint() {
  const h = currentHost().trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  if (h) return `https://${h}/mcp`;
  return ui.lastState?.endpoints?.local || "http://127.0.0.1:3000/mcp";
}

function parseDirList(raw) {
  return String(raw ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
}

/**
 * Union of the two directory settings, de-duplicated.
 *
 * ALLOWED_DIRS and OWNER_DEFAULT_DIRS are usually configured with the same
 * paths, so concatenating them printed every directory twice and made the list
 * look corrupted. Compare case-insensitively because Windows paths are.
 *
 * Whole-drive roots are dropped when a sub-path of that drive is also listed:
 * "F:\" already grants everything under it, so printing both suggests the list
 * is longer than the access actually is.
 */
function getAllowedDirsText() {
  const seen = new Set();
  const out = [];
  for (const dir of [...parseDirList(envVal("ALLOWED_DIRS")), ...parseDirList(envVal("OWNER_DEFAULT_DIRS"))]) {
    const key = dir.toLowerCase().replace(/[\\/]+$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out.length ? out.join(", ") : "（以当前 .env 配置为准）";
}

/**
 * Same list, but summarised for the overview card.
 *
 * When every mounted drive is allowed, the useful fact is "全盘" plus which
 * drives — not a comma string where "F:\" happens to appear between two deep
 * paths. Returns display text and a flag so the caller can style it.
 */
function getAllowedDirsSummary() {
  const text = getAllowedDirsText();
  const list = text.startsWith("（") ? [] : parseDirList(text);
  const drives = ui.lastState?.directories?.drives || [];

  // A root entry is "F:\" or "F:/" — three characters or fewer.
  const roots = list.filter((d) => /^[A-Za-z]:[\\/]?$/.test(d.trim()));
  const nonRoots = list.filter((d) => !/^[A-Za-z]:[\\/]?$/.test(d.trim()));
  const driveLetter = (p) => String(p).trim().slice(0, 2).toUpperCase();

  // Sub-paths sitting under a whole-drive grant are redundant; drop them from the
  // "also has" count so it reflects distinct access, not list length.
  const redundant = nonRoots.filter((p) => roots.some((r) => driveLetter(r) === driveLetter(p)));
  const extras = nonRoots.filter((p) => !roots.some((r) => driveLetter(r) === driveLetter(p)));

  const allDrivesGranted = drives.length > 0 && drives.every((drive) =>
    roots.some((r) => driveLetter(r) === driveLetter(drive)),
  );

  if (allDrivesGranted) {
    return { text: `全盘 ${drives.map((d) => d.replace(/[\\/]+$/, "")).join("、")}（全部本机磁盘）`, fullDrive: true, list };
  }
  if (roots.length) {
    const driveList = roots.map((r) => r.replace(/[\\/]+$/, "")).join("、");
    const extraText = extras.length
      ? ` · 另有 ${extras.map((p) => p.replace(/[\\/]+$/, "")).join("、")}`
      : "";
    return { text: `整盘 ${driveList}${extraText}`, fullDrive: true, list, redundant: redundant.length };
  }
  return { text, fullDrive: false, list };
}

// ---------------------------------------------------------------------------
// 1. 两种接入形态的内容构造
//
// 设计取舍：这里只有两条路，因为用户面对的真实分叉只有两条——
//   connector：面向即将接入的大模型，交给它一份自包含的判断与调用准则。
//   manual   ：无连接器时的纯变量清单 + 仓库教程路径 + JSON-RPC 示例。
// ---------------------------------------------------------------------------

function getConnectionContext() {
  const label = ui.issuedLabel || ui.label.trim() || "cloud-agent-01";
  const ownerUserId = ui.lastState?.connection?.ownerUserId || "owner";
  return {
    ep: currentEndpoint(),
    label,
    headerUser: ui.grantOwner ? ownerUserId : label,
    grantOwner: Boolean(ui.grantOwner),
    // The freshly minted key lives in this JS variable only, never in storage.
    // It has to be rendered to the operator so it can be copied once — that is
    // the whole point of the mint button — so its protection is the panel being
    // loopback-only and the value being cleared when the page is reloaded.
    key: ui.issuedKey || "<点击下方签发按钮后自动注入 64 位独立密钥>",
    headerName: ui.lastState?.connection?.authHeader || "x-aily-user",
    dirs: getAllowedDirsText(),
    gemini: ui.lastState?.gemini || null,
    minted: Boolean(ui.issuedKey),
  };
}

function buildManualExamples(label) {
  const initJson = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: label, version: "1.0.0" },
    },
  }, null, 2);
  const pingJson = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "ping", arguments: {} },
  }, null, 2);
  return { initJson, pingJson };
}

function buildConnectorPrompt() {
  const { ep, headerUser, key, headerName, dirs, gemini } = getConnectionContext();

  const lines = [
    "# 接入本机 WinMCP 通道",
    "",
    "你正在接入一台 Windows 主机暴露的 WinMCP（Streamable HTTP MCP 服务），用于读写受控目录、检索代码与执行开发工具链。以下参数由机主面板实时生成，请直接用于建立连接：",
    "",
    `- **MCP 端点**：\`${ep}\``,
    `- **Authorization**：\`Bearer ${key}\``,
    `- **身份请求头**：\`${headerName}: ${headerUser}\``,
    `- **已授权工作目录**：\`${dirs}\``,
    "",
    "## 怎么判断走哪条路",
    "",
    "根据你当前的运行环境与能力，**自行选择对应路径执行，不要反问用户**：",
    "",
    "1. **有 MCP 连接器（优先让客户端托管）**",
    "   适用场景：你所在的对话平台已通过连接器为你挂载了 WinMCP 工具，或客户端支持自定义 MCP 配置（Gemini 网页版、Aily、豆包、Claude Desktop、Cursor、Cline）。",
    "   - 若当前上下文里已经出现 WinMCP 工具，直接调用即可。",
    "   - 若尚未挂载但客户端提供连接器配置入口，将上方「MCP 端点」「Authorization」「身份请求头」填入客户端设置，由客户端自动完成握手、会话维持与工具发现。",
  ];

  if (gemini?.resourceUrl) {
    lines.push(
      `   - **Gemini 网页端补充**：OAuth 资源地址填 \`${gemini.resourceUrl}\`，客户端密钥留空（走机主预注册的公有客户端），授权页输入机主 PIN，多账号共用同一地址。`,
    );
  }

  lines.push(
    "",
    "2. **没有连接器，仅支持发 HTTP 请求（手调 JSON-RPC 2.0）**",
    "   适用场景：你是纯 API 模型、代码沙盒，或仅提供通用 HTTP 请求工具的编排平台。",
    `   - 向 \`POST ${ep}\` 发送 JSON-RPC 2.0 请求，请求头必须带齐 \`Authorization: Bearer ${key}\`、\`${headerName}: ${headerUser}\`、\`Content-Type: application/json\`、\`Accept: application/json, text/event-stream\`。`,
    "   - 严格按顺序初始化：",
    "     1. 发送 `initialize`（`protocolVersion: \"2025-03-26\"`）。若响应头返回 `Mcp-Session-Id`，后续所有请求必须原样回传该头，否则服务端会判会话丢失。",
    "     2. 发送 `tools/call` 调用 `ping` 验证链路。",
    "     3. 发送 `tools/list` 拉取完整工具定义与参数约束。",
    "   - 响应可能是 `application/json` 或 `text/event-stream`。遇到 SSE 流时，必须提取并拼接所有 `data: ` 行的 JSON 内容再解析 `result`，切忌只读第一行导致长响应截断。",
    "",
    "**核心禁令：绝对不要因为初始上下文里看不到工具列表就直接宣布接入失败或无权访问。只要你还能发起 HTTP 请求，或拿到了上述连接参数，就必须先按协议发起一次探测（握手、`ping`、`tools/list`），以真实返回结果作为判断依据。**",
    "",
    "## 常见边界与真实限制",
    "",
    "执行任务前先明确这套环境的真实约束，避免误判故障：",
    "",
    "- **部分客户端不声明 elicitation 能力**：部分宿主在握手时不声明 `elicitation` 能力，导致服务端无法向用户发起交互式审批。此时需要审批的操作会被服务端直接拒绝，客户端常表现为「工具不可用」或调用失败——这并非断网或服务端宕机，应如实向用户说明原因。",
    `- **越界目录与敏感操作走审批**：常规文件操作严格限定在 \`${dirs}\` 内（\`todo_write\`、\`todo_read\` 不受目录限制）。访问范围外路径或执行高风险命令时会触发审批拦截。`,
    "- **审批拦截红线**：一旦返回 `DIRECTORY_APPROVAL_REQUIRED` 或 `APPROVAL_REQUIRED`，**必须立即停手**，把待确认路径、命令原文及提示内容**原样转述给用户**等待放行。**严禁**私自换路径写法、拆小参数、换等效命令或换工具重试来绕过审批。",
    "- **长命令**：耗时构建建议使用 background=true，通过 command_task_status 查询进度。后台命令默认不限时，仍遵守面板或调用方指定的时限。",
    "",
    "## 调用准则",
    "",
    "1. **先探活，再干活**：连上后先调 `ping`，拿到 `pong` 再开始作业；若握手或 `ping` 失败，原样附带状态码与错误原文汇报，不要盲目猜测。",
    "2. **严格按 Schema 传参**：WinMCP 多数工具采用 `action` 枚举分发设计（如 `workspace_context`、`git_workflow`、`node_development`、`python_development`、`manage_text_transfer` 等），不同 `action` 对应不同必填字段。调用前必须读取 `tools/list` 返回的 `inputSchema`，按真实字段名与枚举值传参，严禁凭记忆编造参数名。",
    "3. **按优先级选用工具**：读代码与检索用 `workspace_context`、`read_file`、`search_content`；改代码用 `edit_file`、`apply_patch`（避免整文件覆写），超过 48 KiB 的大文本走 `manage_text_transfer` 分块校验；构建、测试与 Git 优先走 `node_development`、`python_development`、`git_workflow`，仅在结构化工具未覆盖时再用 `execute_command`。",
    "4. **严守凭证安全**：严禁在回复文本、代码注释、提交信息或日志中回显 `Bearer` 密钥原文。",
  );

  return lines.join("\n");
}

function buildManualSummary() {
  const { ep, label, headerUser, key, headerName, dirs } = getConnectionContext();
  const { initJson, pingJson } = buildManualExamples(label);
  return [
    "无连接器时按此配置，完整教程见：docs/connection-guide.md",
    "",
    `端点 URL: ${ep}`,
    `Authorization: Bearer ${key}`,
    `身份头: ${headerName}: ${headerUser}`,
    `授权目录: ${dirs}`,
    "内容类型: Content-Type: application/json",
    "接受类型: Accept: application/json, text/event-stream",
    "",
    "initialize 示例:",
    initJson,
    "",
    "ping 示例:",
    pingJson,
  ].join("\n");
}

function buildJsonConfig() {
  const { ep, headerUser, key, headerName } = getConnectionContext();
  return JSON.stringify({
    mcpServers: {
      winmcp: {
        type: "streamable-http",
        url: ep,
        headers: {
          Authorization: `Bearer ${key}`,
          [headerName]: headerUser,
        },
      },
    },
  }, null, 2);
}

function buildContent() {
  if (ui.mode === "manual") return buildManualSummary();
  return buildConnectorPrompt();
}

// ---------------------------------------------------------------------------
// 2. 波形图 & 总览渲染
// ---------------------------------------------------------------------------

function drawWave() {
  const canvas = el("wave-canvas");
  const ctx = canvas?.getContext?.("2d");
  if (!canvas || !ctx) return;
  const r = canvas.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(r.width * dpr);
  canvas.height = Math.floor(r.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, r.width, r.height);

  const plot = (arr, col, maxV) => {
    ctx.beginPath();
    arr.forEach((v, i) => {
      const x = (i / (arr.length - 1)) * r.width;
      const y = r.height - 8 - Math.min(1, v / maxV) * (r.height - 18);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.8;
    ctx.stroke();
  };
  const primaryCol = ui.theme === "dark" ? "#f4f4f6" : "#18181b";
  plot(tunWave, "#30d158", 40);
  plot(mcpWave, primaryCol, 40);
}

const SVC_DESCS = {
  "MCP 服务": "核心工具与 Streamable HTTP",
  "OAuth 授权服务": "PKCE S256 · AS_OWNER_PIN",
  "OAuth 桥接": "mcp:full 令牌内省代理",
  "公网隧道": "Cloudflare /ready 探活",
  "浏览器桥": "Chrome 扩展控制桥接",
};

function renderOverview(data) {
  const services = Array.isArray(data.services) ? data.services : [];
  const mcpSvc = services.find((s) => s.name === "MCP 服务");
  const tunSvc = services.find((s) => s.name === "公网隧道");

  if (mcpSvc) {
    mcpWave.push(mcpSvc.reachable ? (mcpSvc.latencyMs ?? 2) : 0);
    mcpWave.shift();
  }
  if (tunSvc) {
    tunWave.push(tunSvc.reachable ? (tunSvc.latencyMs ?? 10) : 0);
    tunWave.shift();
  }
  el("rtt-label").textContent = `MCP ${mcpSvc?.reachable ? (mcpSvc.latencyMs ?? 0) + "ms" : "离线"} · 隧道 ${tunSvc?.reachable ? (tunSvc.latencyMs ?? 0) + "ms" : "离线"}`;

  const ep = currentEndpoint();
  el("ep-display").textContent = ep;

  const coreServices = services.filter((s) => !s.optional);
  const optionalServices = services.filter((s) => s.optional);

  const coreNodes = coreServices.map((s) => ({
    name: s.name,
    desc: s.detail || SVC_DESCS[s.name] || "本地服务",
    port: `127.0.0.1:${s.port}`,
    up: Boolean(s.reachable),
    optional: false,
    ms: s.reachable ? (typeof s.latencyMs === "number" ? `${s.latencyMs}ms` : "OK") : "离线",
  }));
  coreNodes.push({
    name: data.connection?.isPublic ? "公网网关" : "本机入口",
    desc: currentHost() || "仅 127.0.0.1 访问",
    port: data.connection?.isPublic ? "HTTPS / TLS" : "LOOPBACK",
    up: Boolean(mcpSvc?.reachable) && (!data.connection?.isPublic || Boolean(tunSvc?.reachable)),
    optional: false,
    ms: data.connection?.isPublic ? "HTTPS" : "LOCAL",
  });
  const extNodes = optionalServices.map((s) => ({
    name: s.name,
    desc: s.detail || SVC_DESCS[s.name] || "可选拓展",
    port: `127.0.0.1:${s.port}`,
    up: Boolean(s.reachable),
    optional: true,
    ms: s.reachable ? (typeof s.latencyMs === "number" ? `${s.latencyMs}ms` : "OK") : "待机",
  }));
  const nodes = [...coreNodes, ...extNodes];

  const upCount = coreNodes.filter((n) => n.up).length;
  const chip = el("sys-chip");
  const txt = el("sys-text");
  if (upCount === coreNodes.length) {
    chip.className = "status-chip";
    const modeTag = data.toolProfile === "compact" ? "compact" : "full";
    const toolLabel = typeof mcpSvc?.toolCount === "number" ? `${mcpSvc.toolCount} 工具 (${modeTag})` : modeTag;
    txt.textContent = `${upCount}/${coreNodes.length} 在线 · ${toolLabel}`;
  } else if (mcpSvc?.reachable) {
    chip.className = "status-chip warn";
    txt.textContent = `${upCount}/${coreNodes.length} 部分离线`;
  } else {
    chip.className = "status-chip bad";
    txt.textContent = "MCP 核心离线";
  }

  el("service-grid").innerHTML = nodes.map((n) => {
    const cls = n.optional
      ? `svc-card optional${n.up ? "" : " standby"}`
      : `svc-card${n.up ? "" : " down"}`;
    const badge = n.optional ? '<span class="svc-ext-tag">拓展</span>' : "";
    return `
    <div class="${cls}">
      <div class="svc-top">
        <span class="svc-name">${escapeHtml(n.name)}${badge}</span>
        <span class="svc-ms">${escapeHtml(n.ms)}</span>
      </div>
      <div class="svc-desc" title="${escapeHtml(n.desc)}">${escapeHtml(n.desc)}</div>
      <div class="svc-port">${escapeHtml(n.port)}</div>
    </div>`;
  }).join("");

  const readMb = Math.round((Number(envVal("MAX_READ_BYTES", 10485760)) || 10485760) / 1024 / 1024);
  const timeoutS = Math.round((Number(envVal("COMMAND_TIMEOUT_MS", 30000)) || 30000) / 1000);
  const dirSummary = getAllowedDirsSummary();
  // The permission level is the single fact that explains every approval
  // question, so it leads with a badge instead of hiding in a variable name.
  const levelLabel = (data.permissions?.levels || []).find((l) => l.id === data.permissions?.active)?.label;
  el("kv-grid").innerHTML = `
    <div class="kv-item"><span class="kv-k">权限档位</span><span class="kv-v ${levelLabel ? "" : "muted"}">${escapeHtml(levelLabel || "自定义")}</span></div>
    <div class="kv-item"><span class="kv-k">工具模式</span><span class="kv-v">${envVal("MCP_TOOL_PROFILE", "full") === "compact" ? "compact（省额度）" : "full（全量）"}</span></div>
    <div class="kv-item"><span class="kv-k">认证模式</span><span class="kv-v">${escapeHtml(envVal("AUTH_MODE", "header"))}</span></div>
    <div class="kv-item"><span class="kv-k">命令策略</span><span class="kv-v">${envVal("OWNER_COMMAND_POLICY") === "direct" ? "机主免审" : "每次审批"}</span></div>
    <div class="kv-item"><span class="kv-k">读取上限 / 前台超时</span><span class="kv-v">${readMb}MB · ${timeoutS}s</span></div>
    <div class="kv-item kv-wide">
      <span class="kv-k">授权目录${dirSummary.fullDrive ? ' <span class="pill-tag ok">全盘</span>' : ""}</span>
      <span class="kv-v kv-wrap" title="${escapeHtml(getAllowedDirsText())}">${escapeHtml(dirSummary.text)}</span>
    </div>`;

  const clients = data.clients || [];
  el("cli-count").textContent = `${clients.length} 台`;
  el("cli-tbody").innerHTML = clients.length
    ? clients.map((c) => `
        <tr>
          <td><strong>${escapeHtml(clientNote("paired", c.id) || c.label || "(未命名)")}</strong>${c.isOwner ? ' <span class="pill-tag ok">Owner</span>' : ""}${c.clientName ? ` <span class="pill-tag">${escapeHtml(c.clientName)}${c.clientVersion ? ` ${escapeHtml(c.clientVersion)}` : ""}</span>` : ""}<div class="mono" style="color:var(--muted);">${escapeHtml(String(c.id).slice(0, 14))}…</div></td>
          <td class="mono" style="color:var(--sec);">${escapeHtml(relativeTime(c.lastUsedAt))}</td>
          <td class="r">
            <button type="button" class="btn-sm" data-owner-toggle-id="${escapeHtml(c.id)}" data-owner-next="${c.isOwner ? "false" : "true"}" data-owner-label="${escapeHtml(c.label || "未命名")}" style="height:24px;padding:0 8px;">${c.isOwner ? "取消 Owner" : "设为 Owner"}</button>
            <button type="button" class="btn-sm" data-copy-text="${escapeHtml(c.id)}" style="height:24px;padding:0 8px;">ID</button>
            <button type="button" class="btn-sm" data-paired-note="${escapeHtml(c.id)}">备注</button>
            <button type="button" class="btn-sm danger" data-revoke-id="${escapeHtml(c.id)}" data-revoke-label="${escapeHtml(c.label || "未命名")}" style="height:24px;padding:0 8px;">吊销</button>
          </td>
        </tr>`).join("")
    : `<tr><td colspan="3" style="text-align:center;color:var(--muted);padding:16px;">暂无已接入客户端</td></tr>`;

  const RESULT_META = {
    code_issued: { text: "已授权", ok: true },
    wrong_pin: { text: "PIN 错误", ok: false },
    denied: { text: "已拒绝", ok: false },
    rate_limited: { text: "429 限流", ok: false },
  };
  const events = data.monitor?.authorizeEvents ?? [];
  el("audit-tbody").innerHTML = events.length
    ? events.slice(0, 5).map((e) => {
        const m = RESULT_META[e.result] || { text: e.result, ok: false };
        return `
          <tr>
            <td><span class="pill-tag ${m.ok ? "ok" : "err"}">${escapeHtml(m.text)}</span></td>
            <td class="mono" style="max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(e.redirectHost || "-")}</td>
            <td class="r mono" style="color:var(--muted);">${escapeHtml(relativeTime(e.ts))}</td>
          </tr>`;
      }).join("")
    : `<tr><td colspan="3" style="text-align:center;color:var(--muted);padding:14px;">暂无近期 OAuth 授权记录</td></tr>`;

  const allLines = data.monitor?.daemonLogs?.lines || [];
  const filtered = allLines.filter((line) => {
    if (ui.logFilter === "all") return true;
    const low = line.toLowerCase();
    if (ui.logFilter === "tunnel") return low.includes("tunnel") || low.includes("cloudflared") || low.includes("ngrok") || low.includes("ready");
    if (ui.logFilter === "warn") return low.includes("error") || low.includes("warn") || low.includes("fail") || low.includes("401") || low.includes("429");
    return true;
  });
  el("log-term").textContent = filtered.length ? filtered.join("\n") : "暂无符合条件的日志";

  drawWave();
}

/**
 * Non-reversible fingerprint of a render's inputs.
 *
 * Used as "did anything change" marker on DOM elements. It must not be the
 * values themselves: `dataset` writes are visible in the DOM, and one of the
 * inputs is the freshly minted bearer key. A cheap hash gives the same
 * comparison without leaving the secret in an attribute.
 */
function fingerprint(parts) {
  const text = JSON.stringify(parts);
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + ":" + text.length;
}

function renderManualPanel(ctx) {
  const host = el("manual-panel");
  const sig = fingerprint([ctx.ep, ctx.label, ctx.headerUser, ctx.key, ctx.headerName, ctx.dirs, ctx.minted]);
  if (host.dataset.sig === sig) return;
  host.dataset.sig = sig;

  const { initJson, pingJson } = buildManualExamples(ctx.label);
  const rows = [
    { name: "端点 URL", value: ctx.ep, copy: ctx.ep },
    { name: "Authorization 值", value: `Bearer ${ctx.key}`, copy: `Bearer ${ctx.key}`, minted: ctx.minted },
    { name: "Token 原值", value: ctx.key, copy: ctx.key, minted: ctx.minted },
    { name: "身份头名称", value: ctx.headerName, copy: ctx.headerName },
    { name: "身份头值", value: ctx.headerUser, copy: ctx.headerUser },
    { name: "授权目录", value: ctx.dirs, copy: ctx.dirs },
    { name: "Content-Type 值", value: "application/json", copy: "application/json" },
    { name: "Accept 值", value: "application/json, text/event-stream", copy: "application/json, text/event-stream" },
  ];
  // Kept in memory for the copy buttons; never mirrored into the DOM.
  manualRowValues = rows.map((r) => r.copy);

  host.innerHTML = `
    <div class="manual-guide-banner">
      <div class="manual-guide-text">
        <span>无连接器时按此配置，完整教程见</span>
        <code class="manual-guide-path">docs/connection-guide.md</code>
      </div>
      <button type="button" class="btn-sm" data-copy-text="docs/connection-guide.md">复制教程路径</button>
    </div>
    <p class="card-note">支持整段配置的客户端可用「复制 JSON 配置」。若界面分「名称 / 值」，名称填 <code>Authorization</code>，值复制下方「Authorization 值」，不要带冒号。若界面已选择 <code>Bearer</code>，Token 栏只复制「Token 原值」，不要再加 <code>Bearer</code>。身份头同样按名称和值分开填。Gemini OAuth 不使用这些手动请求头。</p>
    <div class="manual-vars ${ctx.minted ? "minted" : ""}">
      ${rows.map((r, index) => `
        <div class="manual-var-row ${r.minted ? "minted" : ""}">
          <span class="manual-var-name">${escapeHtml(r.name)}</span>
          <code class="manual-var-val">${escapeHtml(r.value)}</code>
          <!-- Index, not value: putting the bearer key in a data-* attribute would
               leave a copy in the DOM that survives re-render and is readable by
               anything running in the page. The click handler reads from the
               in-memory array instead. -->
          <button type="button" class="btn-sm manual-copy-btn" data-copy-var="${index}">复制</button>
        </div>`).join("")}
    </div>
    <div class="manual-examples">
      <div class="manual-ex-card">
        <div class="manual-ex-head">
          <span class="manual-ex-title">POST · initialize</span>
          <button type="button" class="btn-sm" data-copy-text="${escapeHtml(initJson)}" style="height:24px;padding:0 9px;">复制</button>
        </div>
        <pre class="manual-ex-code">${escapeHtml(initJson)}</pre>
      </div>
      <div class="manual-ex-card">
        <div class="manual-ex-head">
          <span class="manual-ex-title">POST · ping</span>
          <button type="button" class="btn-sm" data-copy-text="${escapeHtml(pingJson)}" style="height:24px;padding:0 9px;">复制</button>
        </div>
        <pre class="manual-ex-code">${escapeHtml(pingJson)}</pre>
      </div>
    </div>`;
}

function renderPrompt() {
  document.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("active", b.dataset.mode === ui.mode));

  const ctx = getConnectionContext();
  const chips = el("var-chips");
  const box = el("code-box");
  const manualPanel = el("manual-panel");
  const copyPromptBtn = el("btn-copy-prompt");

  if (ui.mode === "manual") {
    chips.innerHTML = "";
    chips.dataset.sig = "";
    box.hidden = true;
    manualPanel.hidden = false;
    copyPromptBtn.hidden = true;
    renderManualPanel(ctx);
  } else {
    manualPanel.hidden = true;
    box.hidden = false;
    copyPromptBtn.hidden = false;

    const chipSig = fingerprint([ctx.ep, ctx.label, ctx.headerUser, ctx.key, ctx.headerName, ctx.minted]);
    if (chips.dataset.sig !== chipSig) {
      chips.dataset.sig = chipSig;
      const quickVars = [
        { title: "端点", display: ctx.ep, copy: ctx.ep },
        { title: "密钥", display: ctx.minted ? `Bearer ${ctx.key}` : "未签发（点击下方签发）", copy: `Bearer ${ctx.key}`, minted: ctx.minted },
        { title: "身份头", display: `${ctx.headerName}: ${ctx.headerUser}`, copy: `${ctx.headerName}: ${ctx.headerUser}` },
      ];
      // Same rule as the manual panel: the copy chip carries an index, and the
      // value (which may be the bearer key) stays in this array only.
      quickVarValues = quickVars.map((v) => v.copy);
      chips.innerHTML = quickVars.map((v, index) => `
        <button type="button" class="copy-chip ${v.minted ? "minted" : ""}" data-copy-var="${index}" title="点击复制${escapeHtml(v.title)}">
          <span>${escapeHtml(v.title)}</span>
          <code>${escapeHtml(v.display)}</code>
        </button>`).join("");
    }

    const nextText = buildConnectorPrompt();
    if (box.textContent !== nextText) box.textContent = nextText;
    box.classList.toggle("minted", ctx.minted);
  }

  el("prompt-meta").textContent = ctx.minted ? "已注入本次独立密钥（仅显示一次）" : "未签发独立密钥（占位预览）";
}

// ---------------------------------------------------------------------------
// 3. Gemini 账号管理（多账号共用同一条通道）
// ---------------------------------------------------------------------------

function clientNote(kind, id) {
  try { return localStorage.getItem(`winmcp:note:${kind}:${id}`) || ""; }
  catch { return ""; }
}

async function editClientNote(kind, id) {
  if (kind === "gemini") {
    const existing = ui.lastState?.gemini?.accounts?.find((a) => a.clientId === id);
    const current = (existing?.label || clientNote("gemini", id) || "").trim();
    const value = window.prompt("账号备注（如 主号 / 小号 / name@gmail.com，保存到本机配置，留空清除）", current);
    if (value === null) return;
    const note = value.trim().slice(0, 64);
    try {
      const res = await fetch("/api/gemini/accounts/note", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientId: id, label: note }),
      });
      const result = await res.json();
      if (!result.ok) { toast(result.error || "保存备注失败"); return; }
      try {
        const key = `winmcp:note:gemini:${id}`;
        if (note) localStorage.setItem(key, note);
        else localStorage.removeItem(key);
      } catch { /* ignore */ }
      toast(note ? "已保存账号备注" : "已清除账号备注");
      await refresh(true);
    } catch (e) {
      toast(`保存备注失败：${e.message}`);
    }
    return;
  }
  const value = window.prompt("备注（仅保存于此浏览器，留空清除）", clientNote(kind, id));
  if (value === null) return;
  try {
    const key = `winmcp:note:${kind}:${id}`;
    const note = value.trim().slice(0, 64);
    if (note) localStorage.setItem(key, note);
    else localStorage.removeItem(key);
    if (ui.lastState) {
      renderOverview(ui.lastState);
      renderGeminiAccounts(ui.lastState);
    }
  } catch { toast("无法保存备注"); }
}

function renderGeminiAccounts(data) {
  const g = data.gemini;
  const host = el("gem-accounts");
  if (host?.contains(document.activeElement) && document.activeElement.matches("input")) return;
  const opened = el("gem-register")?.open ?? !g?.accounts?.length;
  if (!host || !g) return;

  const issuerLine = g.resourceUrl
    ? `<div class="kv-item" style="grid-column:1/-1;">
         <span class="kv-k">所有账号共用的 MCP 地址（填进 Gemini 自定义连接器）</span>
         <span class="kv-v" style="display:flex;gap:8px;align-items:center;">
           ${escapeHtml(g.resourceUrl)}
           <button type="button" class="btn-sm" data-copy-text="${escapeHtml(g.resourceUrl)}" style="height:22px;padding:0 8px;flex:none;">复制</button>
         </span>
       </div>`
    : `<div class="warn-box">还没读到 AS_RESOURCE_URL，先在 .env 配置里确认 OAuth 授权服务已配置。</div>`;

  const rows = (g.accounts || []).length
    ? g.accounts.map((a) => {
        const label = (a.label || clientNote("gemini", a.clientId) || "").trim();
        const titleHtml = label
          ? `<strong>${escapeHtml(label)}</strong> <span class="mono" style="color:var(--muted);font-size:11px;margin-left:4px;">${escapeHtml(a.clientId.slice(0, 8))}…</span>`
          : `<strong>未命名账号</strong> <span class="mono" style="color:var(--muted);font-size:11px;margin-left:4px;">${escapeHtml(a.clientId.slice(0, 14))}…</span>`;
        const regText = a.createdAt ? ` · 登记 ${formatShortDateTime(a.createdAt)}` : "";
        const [statusClass, statusText] = dashboard.status(a);
        const activeMeta = a.lastActiveAt
          ? `最近签发 ${relativeTime(a.lastActiveAt)}（${formatShortDateTime(a.lastActiveAt)}）${a.authCount ? ` · ${a.authCount} 次签发` : ""}`
          : "尚未在 Gemini 完成 PIN 授权";
        return `
        <tr>
          <td>
            <div title="${escapeHtml(a.clientId)}">${titleHtml}</div>
            <div class="mono" style="color:var(--muted);font-size:11px;margin-top:3px;" title="${escapeHtml(a.createdAt || "")}">回调尾号 ${escapeHtml(a.redirectTail || "-")}${escapeHtml(regText)}</div>
          </td>
          <td>
            <div>
              <span class="pill-tag ${statusClass}">${statusText}</span>
              ${a.legacy ? '<span class="pill-tag warn">旧版单值</span>' : ""}
            </div>
            <div style="color:var(--muted);font-size:11px;margin-top:4px;" title="${escapeHtml(a.lastActiveAt || "")}">${escapeHtml(activeMeta)}</div>
          </td>
          <td class="r">
            <button type="button" class="btn-sm" data-gemini-note="${escapeHtml(a.clientId)}">${label ? "改备注" : "备注"}</button>
            <button type="button" class="btn-sm danger" data-gemini-remove="${escapeHtml(a.clientId)}" style="height:24px;padding:0 8px;">移除</button>
          </td>
        </tr>`;
      }).join("")
    : `<tr><td colspan="3" style="text-align:center;color:var(--muted);padding:14px;">还没有注册任何 Gemini 账号</td></tr>`;

  host.innerHTML = `
    <div class="kv-grid" style="margin-bottom:10px;">${issuerLine}</div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>账号与客户端 ID</th><th>授权状态与最近签发</th><th class="r">操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    ${(g.orphans || []).length ? `
      <div class="warn-box" style="margin-top:10px;">
        桥接里还有 ${g.orphans.length} 个授权服务未登记的 client_id，应该删掉，否则它们永远授权失败。
      </div>` : ""}
    <details class="fold" id="gem-register" ${opened?"open":""}><summary>${dashboard.icon("plus")}登记 Gemini 账号</summary>
    <div class="gem-form">
      <div class="field" style="margin-bottom:10px;">
        <label for="gem-note">账号备注（可选，保存到本机方便区分多账号）</label>
        <input id="gem-note" type="text" placeholder="如 主号 / 工作号 / name@gmail.com" maxlength="64" />
      </div>
      <div class="form-grid-2">
        <div class="field">
          <label for="gem-client-id">客户端 ID（client_id）</label>
          <input id="gem-client-id" type="text" placeholder="点击生成，或粘贴已有 ID" maxlength="128" />
          <div class="chip-row" style="margin-top:6px;">
            <button type="button" class="btn-sm" id="gem-id-generate">生成 ID</button>
            <button type="button" class="btn-sm" id="gem-id-copy">复制 ID</button>
          </div>
        </div>
        <div class="field">
          <label for="gem-redirect">redirect_uri（点 Gemini「复制重定向 URI」原样粘贴）</label>
          <input id="gem-redirect" type="text" placeholder="https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-…" maxlength="512" />
        </div>
      </div>
      <div class="wiz-foot">
        <span class="card-meta">保存后授权服务与桥接自动热更新生效，无需重启通道。</span>
        <button type="button" class="btn-primary" id="gem-add" style="height:32px;font-size:12px;">添加 / 更新账号</button>
      </div>
    </div></details>`;

  // Restore a draft that was being typed when the auto-refresh re-rendered.
  if (ui.geminiDraft) {
    const noteInput = el("gem-note");
    const idInput = el("gem-client-id");
    const rdInput = el("gem-redirect");
    if (noteInput) noteInput.value = ui.geminiDraft.label || "";
    if (idInput) idInput.value = ui.geminiDraft.clientId || "";
    if (rdInput) rdInput.value = ui.geminiDraft.redirectUri || "";
  }
  for (const [id, key] of [["gem-note", "label"], ["gem-client-id", "clientId"], ["gem-redirect", "redirectUri"]]) {
    el(id)?.addEventListener("input", (e) => {
      ui.geminiDraft = { ...(ui.geminiDraft || {}), [key]: e.target.value };
    });
  }
}

async function addGeminiAccount() {
  const label = (el("gem-note")?.value ?? "").trim().slice(0, 64);
  const clientId = (el("gem-client-id")?.value ?? "").trim();
  const redirectUri = (el("gem-redirect")?.value ?? "").trim();
  if (!clientId || !redirectUri) { toast("client_id 和 redirect_uri 都要填"); return; }

  const btn = el("gem-add");
  if (btn) { btn.disabled = true; btn.textContent = "保存中…"; }
  try {
    const res = await fetch("/api/gemini/accounts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId, redirectUri, label }),
    });
    const result = await res.json();
    if (!result.ok) { toast(result.error || "保存失败"); return; }
    ui.geminiDraft = null;
    toast("已保存并热更新生效，无需重启");
    await refresh(true);
  } catch (e) {
    toast(`保存失败：${e.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "添加 / 更新账号"; }
  }
}

function requestRemoveGemini(clientId) {
  openConfirm(
    "移除这个 Gemini 账号？",
    "移除后该账号的 Gemini 连接不再能授权；已经发出的令牌在重启后失效。\n至少需要保留一个账号。",
    async () => {
      try {
        const res = await fetch("/api/gemini/accounts/remove", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ clientId }),
        });
        const result = await res.json();
        if (!result.ok) { toast(result.error || "移除失败"); return; }
        toast("已移除并热更新生效，无需重启");
        await refresh(true);
      } catch (e) {
        toast(`移除失败：${e.message}`);
      }
    },
  );
}

function renderGeminiPinGuide(data) {
  const configured = data.gemini?.pinConfigured;
  const banner = el("gem-pin-banner");
  const form = el("gem-pin-form");
  const status = el("gem-pin-status");
  const submit = el("gem-pin-submit");
  const hint = el("gem-pin-hint");
  const hubBadge = el("hub-gem-badge");
  const input = el("gem-pin");

  if (configured === false) {
    if (banner) banner.hidden = false;
    if (form) { form.classList.add("pin-missing"); form.classList.remove("pin-ready"); }
    if (status) { status.className = "pill-tag warn"; status.textContent = "未设置 · 必配"; }
    if (submit) { submit.className = "btn-primary"; submit.style.height = "30px"; submit.style.fontSize = "12px"; submit.textContent = "立即保存 PIN"; }
    if (hint) hint.textContent = "当前尚未配置设备 PIN，Gemini 授权页将无法验证身份。请先输入 8 位以上字母/数字/下划线/连字符并保存。";
    if (input) input.placeholder = "必填：输入 8–128 位自定义设备 PIN";
    if (hubBadge) { hubBadge.className = "hub-pill warn"; hubBadge.textContent = "需设 PIN"; }
  } else if (configured === true) {
    if (banner) banner.hidden = true;
    if (form) { form.classList.remove("pin-missing"); form.classList.add("pin-ready"); }
    if (status) { status.className = "pill-tag ok"; status.textContent = "已设置 · 热更新"; }
    if (submit) { submit.className = "btn-sm"; submit.style.height = ""; submit.style.fontSize = ""; submit.textContent = "更新 PIN"; }
    if (hint) hint.textContent = "所有 Gemini 账号共用一个 PIN。仅在 WinMCP 授权弹窗输入，切勿填进 Gemini「客户端密钥」或发到聊天里。";
    if (input) input.placeholder = "如需更换，输入新 PIN（8–128 位）";
    if (hubBadge) { hubBadge.className = "hub-pill"; hubBadge.textContent = "推荐"; }
  } else {
    if (banner) banner.hidden = true;
    if (status) { status.className = "pill-tag"; status.textContent = "状态未知"; }
  }
}

function renderBrowserBridge(data) {
  const host = el("browser-bridge-body");
  const pill = el("bb-status-pill");
  const portMeta = el("bb-port-meta");
  if (!host) return;
  const bb = data.browserBridge || {};
  const port = bb.port || 9334;
  const profiles = Array.isArray(bb.profiles) ? bb.profiles : [];
  const extDir = bb.extensionDir || "";
  const tokenFile = bb.tokenFile || "";
  const reload = profiles.some(p => p.reloadRequired);
  const unknown = profiles.some(p => p.versionMatch == null);
  if (portMeta) portMeta.textContent = `127.0.0.1:${port} · ${bb.reachable?"中继运行中":"中继未连接"}`;
  const opened = el("bridge-setup")?.open ?? !profiles.length;
  if (pill) {
    if (bb.reachable && profiles.length > 0) {
      pill.className = "pill-tag ok";
      pill.textContent = `已连接 ${profiles.length} 个 Chrome 配置`;
    } else if (bb.reachable) {
      pill.className = "pill-tag warn";
      pill.textContent = "桥接在线 · 等待扩展连接";
    } else {
      pill.className = "pill-tag";
      pill.textContent = "桥接未连接";
    }
  }

  const profileHtml = profiles.length
    ? profiles.map((p) => {
        const label = p.email || p.profile || "Chrome Profile";
        const state = p.controlPaused ? "已暂停" : p.attachedTabId != null ? "控制中"
          : p.controlPaused === false ? "空闲" : "控制状态未知";
        const version = p.version ? "v" + p.version : "未上报版本";
        const sync = p.reloadRequired ? "版本不一致，请重新加载" : p.versionMatch ? "版本一致" : "版本待核对";
        return `<div class="profile-line">${dashboard.icon("panel-top")}<strong>${escapeHtml(label)}</strong>
          <span class="card-meta">Chrome · ${escapeHtml(version)}</span>
          <span class="pill-tag ${p.versionMatch ? "ok" : "warn"}">${sync}</span>
          <span class="state ${p.controlPaused ? "warn" : "ok"}">已连接 · ${state}</span></div>`;
      }).join("")
    : `<span class="card-meta">${bb.reachable ? "暂无已连接的配置，请在各 Chrome 配置中加载扩展。" : "桥接未连接，请检查 WinMCP 服务和日志。"}</span>`;
  const pairNote = bb.autoConfigReady ? "加载后通常会自动连接，无需重新配对。" : "如果未自动连接，请核对本机配对设置。";
  host.innerHTML = `
    <div class="bb-summary">
      <strong>运行包内置扩展 · ${bb.bundledVersion ? "v" + escapeHtml(bb.bundledVersion) : "未检测到"}</strong>
      <span class="card-meta">已连接 ${profiles.length} 个 Chrome 配置</span>
      <button type="button" id="bb-open-dir" class="btn-sm" ${bb.extensionReady ? "" : "disabled"}>打开插件目录</button>
    </div>
    ${reload || unknown ? '<p class="card-meta">' + (reload ? "版本不一致，请在对应配置的 chrome://extensions 重新加载扩展。" : "旧版扩展可能不报告版本，请在 chrome://extensions 核对并重新加载。") + '</p>' : ""}
    <div class="profiles">${profileHtml}</div>
    <div class="bridge-checks">${[["中继服务",bb.reachable],["扩展自动配置",bb.autoConfigReady],["本机配对令牌",bb.tokenExists]].map(([label,ready])=>`<div><span class="${ready?"ok":"warn"}">${dashboard.icon(ready?"circle-check":"clock-3")}</span>${label}<small>${ready?"已就绪":"待检查"}</small></div>`).join("")}</div>
    <details id="bridge-setup" class="fold" ${opened?"open":""}><summary>${dashboard.icon("plug")}安装与配对信息</summary>
    <div class="bb-steps-grid">
      <div class="bb-step">
        <div class="bb-step-head">
          <strong>1. 启动桥接中继</strong>
          <span class="pill-tag ${bb.reachable ? "ok" : ""}">${bb.reachable ? "已运行" : "待启动"}</span>
        </div>
        <p>通过 WinMCP 启动器运行，桥接服务随守护进程启动。运行包无需安装 Node.js。若未连接，请检查端口和守护进程日志。</p>
      </div>

      <div class="bb-step">
        <div class="bb-step-head">
          <strong>2. Chrome 加载扩展（每个 Profile 一次）</strong>
          <span class="card-meta">支持多账号同时控</span>
        </div>
        <p>打开 <code>chrome://extensions</code> → 右上角开启<strong>开发者模式</strong> → 点<strong>加载已解压的扩展程序</strong> → 选择下方扩展目录。</p>
        <div class="bb-code-row">
          <code class="mono">chrome://extensions</code>
          <button type="button" class="btn-sm" data-copy-text="chrome://extensions">复制网址</button>
        </div>
        <div class="bb-code-row" style="margin-top:6px;">
          <code class="mono">${escapeHtml(extDir)}</code>
          <button type="button" class="btn-sm" data-copy-text="${escapeHtml(extDir)}">复制目录</button>
        </div>
      </div>

      <div class="bb-step">
        <div class="bb-step-head">
          <strong>3. 配对令牌与权限</strong>
          <span class="pill-tag ${bb.autoConfigReady ? "ok" : ""}">${bb.autoConfigReady ? "已自动预配" : "需粘贴 Token"}</span>
        </div>
        <p>${pairNote} 若需手动配对，在扩展弹窗中填写本机 Bridge token 并保存，切勿外传。</p>
        ${tokenFile ? `
        <div class="bb-code-row">
          <code class="mono">${escapeHtml(tokenFile)}</code>
          <button type="button" class="btn-sm" data-copy-text="${escapeHtml(tokenFile)}">复制路径</button>
        </div>
        ` : ""}
        <p style="margin-top:6px;">只有开启了 <strong>Owner（机主）权限</strong> 的客户端才能调用 <code>browser_control</code>；多个 Chrome 窗口/账号共用同一 token。</p>
      </div>
      <div class="bb-step">
        <div class="bb-step-head"><strong>升级与回滚</strong></div>
        <p>先结束控制任务。在每个 Chrome 配置的 <code>chrome://extensions</code> 中重新加载扩展，确认版本一致。若此前加载的是其他目录，先停用旧副本，再按第 2 步加载这里的固定目录。以后无需重新选目录。</p>
      </div>
    </div></details>`;
  const open = el("bb-open-dir");
  if (open) open.onclick = async () => {
    try {
      const response = await fetch("/api/browser/open-extension", {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}"
      });
      if (!response.ok) throw new Error();
    } catch { toast("无法打开插件目录，请展开安装信息复制目录。"); }
  };
}

// ---------------------------------------------------------------------------
// 4. 动态四步引导向导
// ---------------------------------------------------------------------------

function renderWizard() {
  if (!el("advanced-guide").open || document.activeElement?.id==="wiz-host-inp") return;
  const hostVal = currentHost().trim();
  const gwOk = Boolean(hostVal);
  const services = ui.lastState?.services || [];
  const mcpUp = Boolean(services.find((s) => s.name === "MCP 服务")?.reachable);
  const tunUp = Boolean(services.find((s) => s.name === "公网隧道")?.reachable);
  const coreOk = mcpUp && tunUp;
  const keyOk = Boolean(ui.issuedKey) || (ui.lastState?.clients?.length ?? 0) > 0
    || (ui.lastState?.gemini?.accounts?.length ?? 0) > 0;

  const steps = [
    { id: 0, title: "1. 配置网关", done: gwOk },
    { id: 1, title: "2. 通道自检", done: coreOk },
    { id: 2, title: "3. 选接入方式", done: keyOk },
    { id: 3, title: "4. 验收连通", done: gwOk && coreOk && keyOk },
  ];

  el("wiz-progress").textContent = `步骤 ${ui.wizStep + 1} / 4`;
  el("wiz-steps").innerHTML = steps.map((st) => `
    <button type="button" class="wiz-step ${ui.wizStep === st.id ? "active" : ""} ${st.done ? "done" : ""}" data-wstep="${st.id}">
      <span class="wiz-num">${st.done ? "✓" : st.id + 1}</span>
      <span style="font-weight:600;font-size:12.5px;">${st.title}</span>
    </button>`).join("");

  const ep = currentEndpoint();
  const hostClean = hostVal || "mcp.your-domain.com";
  let leftHtml = "";
  let rightHtml = "";

  if (ui.wizStep === 0) {
    const envSnippet = ui.wizTransport === "ngrok"
      ? `NGROK_DOMAIN=${hostClean}\nNGROK_AUTHTOKEN=<your-ngrok-token>\nAUTH_MODE=header`
      : `PUBLIC_HOST=${hostClean}\nAUTH_MODE=header`;
    leftHtml = `
      <div class="wiz-panel">
        <h3>第一步：先确定你的网关条件</h3>
        <p>云端 AI 在公网发起请求，所以必须有公网入口。选定后，提示词与 JSON 会自动同步你的真实域名。</p>
        <div class="wiz-opts">
          <button type="button" class="wiz-opt ${ui.wizTransport !== "ngrok" ? "active" : ""}" data-wtrans="cloudflare"><strong>Cloudflare 隧道</strong><span>推荐 · 自有独立域名</span></button>
          <button type="button" class="wiz-opt ${ui.wizTransport === "ngrok" ? "active" : ""}" data-wtrans="ngrok"><strong>ngrok 隧道</strong><span>临时接入 · 无域名</span></button>
        </div>
        <div class="field">
          <label for="wiz-host-inp">${ui.wizTransport === "ngrok" ? "你的 ngrok 域名（NGROK_DOMAIN）" : "你的 Cloudflare 子域名（PUBLIC_HOST）"}</label>
          <input id="wiz-host-inp" type="text" value="${escapeHtml(hostVal)}" placeholder="例如 mcp.your-domain.com" />
        </div>
        <p class="wiz-hint">
          只想给自己这台电脑上的桌面客户端用（Claude Desktop / Cursor）？那不需要隧道，
          在「手动协议」里直接用 <code>http://127.0.0.1:3000/mcp</code> 即可。
        </p>
        <div class="wiz-foot">
          <button type="button" class="btn-sm" id="wiz-copy-env">复制 .env 片段</button>
          <button type="button" class="btn-primary" data-wstep="1" style="height:32px;font-size:12px;">下一步：通道自检 ›</button>
        </div>
      </div>`;
    rightHtml = `
      <div class="wiz-panel">
        <h3>实时生成的 .env 网关配置</h3>
        <pre class="wiz-cmd" id="wiz-env-code">${escapeHtml(envSnippet)}</pre>
        <p>目标端点：<span class="mono" style="color:var(--text);">${escapeHtml(ep)}</span></p>
      </div>`;
  } else if (ui.wizStep === 1) {
    const startCmd = ui.wizTransport === "cloudflare"
      ? "start-winmcp.bat\n.\\scripts\\start-cf-mcp.ps1"
      : ui.wizTransport === "ngrok"
        ? "start-winmcp.bat\n.\\scripts\\start-ngrok.ps1"
        : "start-winmcp.bat";
    leftHtml = `
      <div class="wiz-panel">
        <h3>第二步：核对本地与隧道节点</h3>
        <p>以下为实时探测的本地进程状态，若有离线请先运行右侧启动命令。</p>
        <div class="wiz-check-list">
          ${services.map((s) => `
            <div class="wiz-check">
              <span><strong>${escapeHtml(s.name)}</strong>${s.optional ? ' <span class="svc-ext-tag">拓展</span>' : ""} <span class="mono" style="color:var(--muted);">:${s.port}</span></span>
              <span class="pill-tag ${s.reachable ? "ok" : (s.optional ? "muted" : "err")}">${s.reachable ? (s.latencyMs ?? 0) + "ms 在线" : (s.optional ? "待机" : "离线")}</span>
            </div>`).join("")}
        </div>
        <div class="wiz-foot">
          <button type="button" class="btn-sm" data-wstep="0">‹ 上一步</button>
          <button type="button" class="btn-primary" data-wstep="2" style="height:32px;font-size:12px;">下一步：选接入方式 ›</button>
        </div>
      </div>`;
    rightHtml = `
      <div class="wiz-panel">
        <h3>对应启动命令</h3>
        <pre class="wiz-cmd" id="wiz-start-cmd">${escapeHtml(startCmd)}</pre>
        <button type="button" class="btn-sm" id="wiz-copy-start">复制启动命令</button>
      </div>`;
  } else if (ui.wizStep === 2) {
    leftHtml = `
      <div class="wiz-panel">
        <h3>第三步：你的客户端属于哪一类</h3>
        <p>只有两类。选错了不致命——提示词里也写了让模型自己判断的规则。</p>
        <div class="wiz-opts" style="grid-template-columns:1fr 1fr;">
          <button type="button" class="wiz-opt ${ui.mode === "connector" ? "active" : ""}" data-mode="connector"><strong>有 MCP 连接器</strong><span>Gemini / Aily / 豆包 / Claude / Cursor</span></button>
          <button type="button" class="wiz-opt ${ui.mode === "manual" ? "active" : ""}" data-mode="manual"><strong>只能发 HTTP</strong><span>纯 API 模型 · 无连接器</span></button>
        </div>
        <p style="font-size:12px;color:var(--muted);">Gemini 网页版走左边；先在「通道总览 → Gemini 账号」里登记它的 client_id 和回调地址。</p>
        <div class="wiz-foot">
          <button type="button" class="btn-sm" data-wstep="1">‹ 上一步</button>
          <button type="button" class="btn-primary" data-wstep="3" style="height:32px;font-size:12px;">下一步：连通验收 ›</button>
        </div>
      </div>`;
    rightHtml = `
      <div class="wiz-panel">
        <h3>将自动同步到接入内容</h3>
        <pre class="wiz-cmd">${escapeHtml(buildContent().slice(0, 420))}${buildContent().length > 420 ? "\n..." : ""}</pre>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn-primary" id="wiz-mint-now" style="height:32px;font-size:12px;">签发密钥并注入</button>
          <button type="button" class="btn-sm" id="wiz-copy-prompt">复制完整内容</button>
        </div>
      </div>`;
  } else {
    const healthUrl = `https://${hostClean}/health`;
    const verifyCmd = `curl -H "Authorization: Bearer ${ui.issuedKey || "<你的clientKey>"}" ${healthUrl}`;
    leftHtml = `
      <div class="wiz-panel">
        <h3>第四步：自检与验收</h3>
        <p>1. 用下方命令核对服务端鉴权：返回完整工具数说明密钥正确；只返回 4 个基础字段说明密钥不对。</p>
        <pre class="wiz-cmd" id="wiz-verify-cmd">${escapeHtml(verifyCmd)}</pre>
        <p>2. 在 AI 对话框让其调用 WinMCP 的 <span class="mono">ping</span>，返回 <span class="mono" style="color:var(--green);">pong</span> 即大功告成。</p>
        <div class="wiz-foot">
          <button type="button" class="btn-sm" data-wstep="2">‹ 上一步</button>
          <button type="button" class="btn-primary" id="wiz-done-btn" style="height:32px;font-size:12px;">完成并返回总览</button>
        </div>
      </div>`;
    rightHtml = `
      <div class="wiz-panel">
        <h3>当前配置摘要</h3>
        <div class="wiz-check-list">
          <div class="wiz-check"><span>网关模式</span><span class="mono">${escapeHtml(ui.wizTransport)}</span></div>
          <div class="wiz-check"><span>目标端点</span><span class="mono">${escapeHtml(ep)}</span></div>
          <div class="wiz-check"><span>接入方式</span><span class="mono">${ui.mode === "connector" ? "自动连接器" : "手动协议"}</span></div>
          <div class="wiz-check"><span>客户端密钥</span><span class="pill-tag ${keyOk ? "ok" : "warn"}">${keyOk ? "已有可用密钥" : "待签发"}</span></div>
        </div>
        <button type="button" class="btn-sm" id="wiz-copy-verify">复制自检命令</button>
      </div>`;
  }

  el("wiz-body").innerHTML = leftHtml + rightHtml;

  const wHost = el("wiz-host-inp");
  if (wHost) {
    wHost.addEventListener("input", (e) => {
      ui.hostOverride = e.target.value;
      el("inp-host").value = e.target.value;
      renderPrompt();
      const codeEl = el("wiz-env-code");
      if (codeEl) {
        const h = e.target.value.trim() || "mcp.your-domain.com";
        codeEl.textContent = ui.wizTransport === "cloudflare"
          ? `PUBLIC_HOST=${h}\nAUTH_MODE=header`
          : `NGROK_DOMAIN=${h}\nNGROK_AUTHTOKEN=<your-ngrok-token>\nAUTH_MODE=header`;
      }
    });
  }
}

// ---------------------------------------------------------------------------
// 5. 权限明细 & .env 配置
// ---------------------------------------------------------------------------

function renderCapabilities(data) {
  const caps = data.capabilities;
  if (!caps?.items) return;
  const s = caps.summary;
  el("cap-summary").innerHTML = `
    <span class="pill-tag ok">${s.fullDrive ? "配对后全盘访问" : s.directories + " 个可访问目录"}</span>
    <span class="pill-tag ${s.ownerBound ? "ok" : "warn"}">${s.ownerBound ? "机主已绑定" : s.ownerIdentityMissing ? "机主身份未配置" : "未绑定机主"}</span>
    <span class="pill-tag ok">命令${escapeHtml(s.commandApproval)}</span>`;

  el("cap-grid").innerHTML = caps.items.map((item) => `
    <div class="cap-item">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <h3>${escapeHtml(item.title)}</h3>
        <span class="pill-tag ${item.on ? "ok" : "err"}">${item.on ? "已启用" : "未开启"}</span>
      </div>
      ${item.on
        ? `<p>${escapeHtml(item.can)}</p>${item.limits.length ? `<ul class="cap-limits">${item.limits.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>` : ""}`
        : `<p style="color:var(--red);">${escapeHtml(item.blocked || "当前不可用")}</p>`}
    </div>`).join("");
}

function renderConfig(data, force = false) {
  if (ui.configRenderedOnce && !force) return;
  ui.configRenderedOnce = true;
  const host = el("cfg-grid");
  host.innerHTML = "";
  for (const group of data.groups) {
    const fields = data.fields.filter((f) => f.group === group);
    if (!fields.length) continue;
    const box = document.createElement("div");
    box.className = "cfg-group";
    box.innerHTML = `<h3>${escapeHtml(group)}</h3>`;
    for (const field of fields) {
      const row = document.createElement("div");
      row.className = "cfg-row";
      const lbl = document.createElement("label");
      lbl.className = "cfg-label";
      lbl.htmlFor = `field-${field.key}`;
      lbl.innerHTML = `${escapeHtml(field.label)}<span class="tip" tabindex="0" data-tip="${escapeHtml(field.help)}">?</span>`;
      row.appendChild(lbl);

      if (field.kind === "enum") {
        const hidden = document.createElement("input");
        hidden.type = "hidden";
        hidden.id = `field-${field.key}`;
        hidden.dataset.key = field.key;
        hidden.dataset.kind = field.kind;
        hidden.value = field.value ?? field.enum[0];
        const seg = document.createElement("div");
        seg.className = "preset-tabs";
        for (const opt of field.enum) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = `p-tab ${opt === hidden.value ? "active" : ""}`;
          // The button reads Chinese; the hidden input keeps the token the server
          // parses, so saving is unchanged by the display language.
          b.textContent = field.enumLabels?.[opt] ?? opt;
          b.dataset.value = opt;
          b.title = opt;
          b.addEventListener("click", () => {
            hidden.value = opt;
            seg.querySelectorAll(".p-tab").forEach((n) => n.classList.toggle("active", n === b));
          });
          seg.appendChild(b);
        }
        row.append(hidden, seg);
      } else {
        const input = document.createElement("input");
        input.id = `field-${field.key}`;
        input.dataset.key = field.key;
        input.dataset.kind = field.kind;
        input.style.maxWidth = "230px";
        if (field.kind === "secret") {
          input.type = "password";
          input.autocomplete = "new-password";
          input.placeholder = field.isSet
            ? "已设置（留空不改）"
            : (field.inactiveReason ? "此模式下不需要" : "未设置");
        } else {
          input.type = "text";
          input.value = field.value ?? "";
        }
        row.appendChild(input);
        // Say WHY a secret shows as unset. "未设置" alone reads as a fault when
        // the field is simply unused under the current mode.
        if (field.inactiveReason) {
          const note = document.createElement("span");
          note.className = "cfg-inactive";
          note.textContent = field.inactiveReason;
          row.appendChild(note);
        }
      }
      box.appendChild(row);
    }
    host.appendChild(box);
  }
}

// ---------------------------------------------------------------------------
// 5b. 权限档位 & 目录白名单
// ---------------------------------------------------------------------------

// Directories the operator has staged but not yet saved. Kept outside lastState
// so the 4-second refresh cannot wipe an edit in progress.
let dirDraft = null;

function renderPermissions(data) {
  const perms = data.permissions;
  if (!perms?.levels) return;

  el("perm-active").textContent = perms.active
    ? `当前：${perms.levels.find((l) => l.id === perms.active)?.label ?? perms.active}`
    : "当前：自定义（不匹配任何档位）";

  el("perm-grid").innerHTML = perms.levels.map((level) => `
    <button type="button" class="perm-card ${level.id === perms.active ? "active" : ""}" data-perm="${escapeHtml(level.id)}">
      <strong>${escapeHtml(level.label)}</strong>
      <span>${escapeHtml(level.desc)}</span>
    </button>`).join("");

  const override = el("perm-override");
  if ((perms.overridden || []).length) {
    override.hidden = false;
    override.textContent =
      "「全盘访问」已开启，因此 Git 命令策略与目录越界回退这两项的实际值被覆盖，单项设置不再生效。";
  } else {
    override.hidden = true;
  }
}

function renderDirectories(data) {
  const dirs = data.directories;
  if (!dirs) return;
  if (dirDraft === null) dirDraft = [...(dirs.allowed || [])];

  el("dir-count").textContent = `${dirDraft.length} 条`;
  el("dir-list").innerHTML = dirDraft.length
    ? dirDraft.map((dir, index) => `
        <div class="dir-row">
          <input type="text" class="dir-input" data-dir-index="${index}" value="${escapeHtml(dir)}" spellcheck="false" />
          <button type="button" class="btn-sm danger" data-dir-remove="${index}" style="height:30px;flex:none;">移除</button>
        </div>`).join("")
    : `<div class="dir-empty">还没有目录，AI 目前无法读写任何文件。</div>`;

  const fullChecked = Boolean(dirs.fullDrive);
  el("dir-full").checked = fullChecked;
  el("dir-drives").innerHTML = (dirs.drives || []).length
    ? `<span class="card-meta">本机盘符：${(dirs.drives || []).map((d) => escapeHtml(d)).join(" ")}</span>`
    : "";

  for (const input of document.querySelectorAll("#dir-list .dir-input")) {
    input.addEventListener("input", (e) => {
      const i = Number(e.target.dataset.dirIndex);
      if (Number.isInteger(i) && dirDraft[i] !== undefined) dirDraft[i] = e.target.value;
    });
  }
}

async function saveDirectories() {
  const cleaned = (dirDraft || []).map((d) => d.trim()).filter(Boolean);
  if (!cleaned.length) { toast("至少要保留一个目录"); return; }
  try {
    const res = await fetch("/api/directories", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allowed: cleaned }),
    });
    const result = await res.json();
    if (!result.ok) { toast(result.error || "保存失败"); return; }
    dirDraft = null;
    toast("目录已写入，重启通道后生效");
    await refresh(true);
  } catch (e) {
    toast(`保存失败：${e.message}`);
  }
}

async function setPermissionLevel(levelId) {
  const level = ui.lastState?.permissions?.levels?.find((l) => l.id === levelId);
  const desc = level ? level.desc : "";
  openConfirm(
    `切换到「${level?.label ?? levelId}」档？`,
    `${desc}\n\n会同时改写 6 个底层开关，重启通道后生效。`,
    async () => {
      try {
        const res = await fetch("/api/permissions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ level: levelId }),
        });
        const result = await res.json();
        toast(result.ok ? (result.note || "已切换") : `失败：${result.error}`);
        await refresh(true);
      } catch (e) {
        toast(`失败：${e.message}`);
      }
    },
  );
}

// Dir picker state: where we are browsing, and what we have drilled into.
const picker = { path: "", parent: "", isRoot: true, entries: [], loading: false, error: "" };

// Values behind the manual-mode copy buttons. Held in JS only so the bearer key
// is never written into a data-* attribute or any other DOM node.
let manualRowValues = [];
// Same for the connector-mode quick-copy chips.
let quickVarValues = [];

async function openDirPicker(startPath = "") {
  picker.path = startPath;
  picker.entries = [];
  picker.error = "";
  el("dir-picker").hidden = false;
  await loadPickerPath(startPath);
}

async function loadPickerPath(target) {
  picker.loading = true;
  picker.error = "";
  renderDirPicker();
  try {
    const res = await fetch(`/api/browse?path=${encodeURIComponent(target || "")}`, { cache: "no-store" });
    const data = await res.json();
    if (!data.ok) {
      picker.error = data.error || "无法读取";
      picker.loading = false;
      renderDirPicker();
      return;
    }
    picker.path = data.path;
    picker.parent = data.parent;
    picker.isRoot = data.isRoot;
    picker.entries = data.entries || [];
  } catch (e) {
    picker.error = e.message;
  } finally {
    picker.loading = false;
    renderDirPicker();
  }
}

function renderDirPicker() {
  const body = el("dir-picker-body");
  const crumb = el("dir-picker-path");
  if (!body) return;

  crumb.textContent = picker.path || "此电脑";

  if (picker.loading) {
    body.innerHTML = `<div class="picker-note">正在读取…</div>`;
  } else if (picker.error) {
    body.innerHTML = `<div class="picker-note err">${escapeHtml(picker.error)}</div>`;
  } else if (!picker.entries.length) {
    body.innerHTML = `<div class="picker-note">这个位置没有子目录，可以直接选它。</div>`;
  } else {
    body.innerHTML = picker.entries.map((entry) => `
      <button type="button" class="picker-row" data-picker-enter="${escapeHtml(entry.path)}">
        <span class="picker-icon">▸</span>
        <span class="picker-name">${escapeHtml(entry.name)}</span>
      </button>`).join("");
  }

  // "Pick this folder" is only meaningful at a real folder, not at the drive list.
  const chooseBtn = el("dir-picker-choose");
  if (chooseBtn) {
    chooseBtn.disabled = !picker.path;
    chooseBtn.textContent = picker.path ? `选中 ${picker.path}` : "请先进入一个目录";
  }
  const upBtn = el("dir-picker-up");
  if (upBtn) upBtn.disabled = !picker.path;
}

function closeDirPicker() {
  el("dir-picker").hidden = true;
}

// ---------------------------------------------------------------------------
// 6. 真实后端动作：签发 / 兑换 / 吊销 / 保存 / 重启
// ---------------------------------------------------------------------------

function renderProvisionNeedsAuth() {
  const host = el("provision-result");
  host.hidden = false;
  host.innerHTML = `
    <div class="warn-box">
      <strong>需要本机授权确认</strong>：已有客户端在线时，新增设备需由已连接客户端签发授权码，或重启服务换取新码。
    </div>
    <div class="path-box">
      <strong style="font-size:12px;">方式一：让已连接客户端签发（不断线）</strong>
      <div class="quote-line">
        <code>请调用 WinMCP 的 manage_clients 工具，执行 issue_code，为我生成一个新客户端授权码。</code>
        <button type="button" class="btn-sm" data-copy-text="请调用 WinMCP 的 manage_clients 工具，执行 issue_code，为我生成一个新客户端授权码。">复制</button>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <button type="button" class="btn-sm" id="poll-again">我发过了，自动兑换</button>
        <input id="manual-code" type="text" placeholder="或输入 K7M3-PX9Q" maxlength="16" style="width:150px;height:30px;" />
        <button type="button" class="btn-sm" id="submit-code">确认</button>
      </div>
    </div>
    <div class="path-box">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <strong style="font-size:12px;">方式二：重启服务直接生成（约 5 秒断线）</strong>
        <button type="button" class="btn-sm danger" id="restart-generate">重启并生成</button>
      </div>
      <span class="card-meta" id="restart-status"></span>
    </div>`;
}

async function handleMint() {
  const label = (el("inp-label")?.value ?? "").trim();
  if (!label) { toast("先输入客户端备注名"); el("inp-label")?.focus(); return; }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(label)) { toast("备注名仅支持字母、数字、点、下划线和连字符"); return; }

  const btn = el("btn-mint");
  btn.disabled = true;
  btn.textContent = "签发中…";
  try {
    const res = await fetch("/api/clients/mint", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label, grantOwner: ui.grantOwner }),
    });
    const result = await res.json();
    if (result.ok && result.clientKey) {
      ui.issuedKey = result.clientKey;
      ui.issuedLabel = result.client?.label || label;
      el("provision-result").hidden = true;
      renderPrompt();
      renderWizard();
      toast(result.ownerGranted ? "独立密钥已直签并授予 Owner 权限（免重启生效）" : "独立密钥已直签，请立即复制（仅显示这一次）");
      await refresh();
    } else {
      renderProvisionNeedsAuth();
    }
  } catch {
    toast("签发失败，请确认 MCP 服务在线");
  } finally {
    btn.disabled = false;
    btn.textContent = "签发独立密钥并注入";
  }
}

async function redeemNow(code) {
  const label = (el("inp-label")?.value ?? "").trim() || "client";
  try {
    const res = await fetch("/api/pair/redeem", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label, grantOwner: ui.grantOwner, ...(code ? { code } : {}) }),
    });
    const result = await res.json();
    if (result.ok && result.clientKey) {
      ui.issuedKey = result.clientKey;
      ui.issuedLabel = result.client?.label || label;
      el("provision-result").hidden = true;
      renderPrompt();
      renderWizard();
      toast(result.ownerGranted ? "兑换成功并已授予 Owner 权限（免重启生效）" : "兑换成功，已注入接入内容");
      await refresh();
      return true;
    }
    toast(result.error || "兑换失败");
  } catch (e) {
    toast(`兑换失败：${e.message}`);
  }
  return false;
}

async function pollForCode() {
  try {
    const status = await fetch("/api/pair/status").then((r) => r.json());
    if (status?.latestCode && !status.latestCode.expired) return redeemNow();
    toast(status?.server?.pairingPending ? "授权码尚未就绪，稍等几秒" : "暂未检测到新授权码");
  } catch {
    toast("检测失败");
  }
}

async function restartAndGenerate() {
  const label = (el("inp-label")?.value ?? "").trim() || "client";
  const btn = el("restart-generate");
  const st = el("restart-status");
  if (btn) btn.disabled = true;
  if (st) st.textContent = "正在重启服务并签发新码…";
  try {
    const res = await fetch("/api/pair/restart-and-issue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label, grantOwner: ui.grantOwner }),
    });
    const result = await res.json();
    if (result.ok && result.clientKey) {
      ui.issuedKey = result.clientKey;
      ui.issuedLabel = result.client?.label || label;
      el("provision-result").hidden = true;
      renderPrompt();
      renderWizard();
      toast(result.ownerGranted ? "重启签发成功并已授予 Owner 权限" : "重启并签发成功");
      await refresh();
    } else {
      if (st) st.textContent = result.error || "签发失败";
      toast(result.error || "签发失败");
    }
  } catch (e) {
    if (st) st.textContent = `失败：${e.message}`;
    toast(`失败：${e.message}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function toggleClientOwner(id, nextOwner, label) {
  try {
    const res = await fetch("/api/clients/owner", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, owner: nextOwner }),
    });
    const result = await res.json();
    if (result.ok) {
      if (result.restartRequired) {
        toast(`已从 .env 移除「${label}」的 Owner 绑定，重启服务后生效`);
      } else {
        toast(nextOwner ? `已授予「${label}」Owner 权限（免重启生效）` : `已取消「${label}」的 Owner 权限`);
      }
      await refresh();
    } else {
      toast(result.error || "更新 Owner 权限失败");
    }
  } catch (e) {
    toast(`更新 Owner 权限失败：${e.message}`);
  }
}

function requestRevoke(id, label) {
  openConfirm(
    `吊销「${label}」？`,
    "吊销后该设备的密钥将立即失效，需重新签发才能连接。\n其他客户端不受影响。",
    async () => {
      try {
        const res = await fetch("/api/clients/revoke", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id }),
        });
        const result = await res.json();
        if (result.ok) { toast(`已吊销「${label}」`); await refresh(); }
        else toast(result.error || "吊销失败");
      } catch (e) {
        toast(`吊销失败：${e.message}`);
      }
    },
  );
}

async function saveConfig(event) {
  event.preventDefault();
  const status = el("save-status");
  const values = {};
  for (const input of document.querySelectorAll("#config-form [data-key]")) {
    if (input.dataset.kind === "secret" && input.value === "") continue;
    values[input.dataset.key] = input.value;
  }
  status.textContent = "保存中…";
  try {
    const res = await fetch("/api/save", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ values }),
    });
    const result = await res.json();
    if (!result.ok) { status.textContent = result.error; toast(`保存失败：${result.error}`); return; }
    ui.hostOverride = null;
    status.textContent = result.changed.length === 0 ? "没有变化" : `已写入 ${result.changed.length} 项，重启通道后生效`;
    toast(result.changed.length === 0 ? "没有变化" : "配置已保存");
    await refresh(true);
  } catch (e) {
    status.textContent = "";
    toast(`保存失败：${e.message}`);
  }
}

function requestRestart() {
  openConfirm(
    "确认重启全部通道？",
    "短暂重启 MCP 和已配置的 OAuth 服务，公网隧道保持运行。",
    async () => {
      const status = el("restart-progress");
      const phase = el("restart-phase");
      const close = el("restart-close");
      const setStage = (stage, text) => {
        status.dataset.stage = stage;
        phase.textContent = text;
        for (const step of status.querySelectorAll("[data-step]")) {
          if (step.dataset.step === stage) step.setAttribute("aria-current", "step");
          else step.removeAttribute("aria-current");
        }
      };
      const stopCancel = (event) => event.preventDefault();
      const button = el("restart-btn");
      const configButton = el("cfg-restart");
      const names = new Set(["MCP 服务"]);
      if (ui.lastState?.gemini?.resourceUrl) {
        names.add("OAuth 授权服务");
        names.add("OAuth 桥接");
      }
      close.disabled = true;
      status.addEventListener("cancel", stopCancel);
      button.disabled = configButton.disabled = true;
      setStage("submit", "正在提交重启…");
      status.showModal();
      try {
        const res = await fetch("/api/restart", { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(5000) });
        const result = await res.json();
        if (!res.ok || !result.ok) throw new Error(result.error || "请求未被接受");
        const deadline = Date.now() + 60000;
        setStage("wait", "等待守护进程重启…");
        while (Date.now() < deadline) {
          const state = await fetch("/api/state", { cache: "no-store", signal: AbortSignal.timeout(4000) })
            .then((r) => r.ok ? r.json() : null).catch(() => null);
          if (state?.restartPending === false) {
            const ready = [...names].filter((name) => state.services?.some((s) => s.name === name && s.reachable));
            if (ready.length === names.size) {
              setStage("done", "重启完成，服务已在线");
              void refresh();
              return;
            }
            setStage("check", `检查服务恢复 ${ready.length}/${names.size}…`);
          }
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        setStage("error", "等待超时，尚未确认恢复");
      } catch (e) {
        setStage("error", `重启状态未确认：${e.message}`);
      } finally {
        status.removeEventListener("cancel", stopCancel);
        close.disabled = false;
        close.focus();
        button.disabled = configButton.disabled = false;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// 7. 主刷新 & 事件绑定
// ---------------------------------------------------------------------------

async function refresh(forceConfig = false) {
  try {
    const data = await getState();
    ui.lastState = data;
    if (ui.hostOverride === null) {
      el("inp-host").value = data.connection?.publicHost || "";
    }
    dashboard.render(data);
    renderOverview(data);
    renderPrompt();
    if(ui.tab==="clients") renderGeminiAccounts(data);
    renderGeminiPinGuide(data);
    if(ui.tab==="browser") renderBrowserBridge(data);
    renderCapabilities(data);
    renderConfig(data, forceConfig);
    renderPermissions(data);
    renderDirectories(data);
    renderWizard();
    el("gem-count").textContent = `${data.gemini?.accounts?.length ?? 0} 个账号`;
  } catch {
    el("offline").hidden = false;
    el("local-label").textContent = "面板离线";
    el("local-label").className = "err";
    el("sys-chip").className = "status-chip bad";
    el("sys-text").textContent = "面板离线";
  }
}

function switchTab(tabName) {
  dashboard.route(tabName);
}

function setHub(hub) {
  const valid = ["gemini", "clients", "devices"].includes(hub) ? hub : "gemini";
  ui.hub = valid;
  try { localStorage.setItem("winmcp:hub", valid); } catch {}
  document.querySelectorAll("[data-hub]").forEach((btn) => {
    const on = btn.dataset.hub === valid;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  });
  document.querySelectorAll("[data-hub-panel]").forEach((panel) => {
    panel.hidden = panel.dataset.hubPanel !== valid;
  });
}

document.addEventListener("click", async (e) => {
  const hubBtn = e.target.closest("[data-hub]");
  if (hubBtn) { setHub(hubBtn.dataset.hub); return; }

  const tab = e.target.closest("[data-tab]");
  if (tab) { switchTab(tab.dataset.tab); return; }

  const modeBtn = e.target.closest("[data-mode]");
  if (modeBtn) { ui.mode = modeBtn.dataset.mode; renderPrompt(); renderWizard(); return; }

  const permBtn = e.target.closest("[data-perm]");
  if (permBtn) { setPermissionLevel(permBtn.dataset.perm); return; }

  const dirRemove = e.target.closest("[data-dir-remove]");
  if (dirRemove && dirDraft) {
    dirDraft.splice(Number(dirRemove.dataset.dirRemove), 1);
    if (ui.lastState) renderDirectories(ui.lastState);
    return;
  }
  // Adding a directory opens a picker instead of an empty text row: typing a
  // Windows path by hand is where trailing slashes and wrong drive letters come
  // from, and a bad entry is only discovered when the AI gets denied later.
  if (e.target.closest("#dir-add") || e.target.closest("#dir-browse")) {
    openDirPicker(picker.path || "");
    return;
  }
  const pickerEnter = e.target.closest("[data-picker-enter]");
  if (pickerEnter) { loadPickerPath(pickerEnter.dataset.pickerEnter); return; }
  if (e.target.closest("#dir-picker-up")) { loadPickerPath(picker.parent); return; }
  if (e.target.closest("#dir-picker-cancel")) { closeDirPicker(); return; }
  if (e.target.closest("#dir-picker-choose")) {
    if (!picker.path) return;
    if (dirDraft && !dirDraft.some((d) => d.trim().toLowerCase() === picker.path.toLowerCase())) {
      dirDraft.push(picker.path);
    }
    closeDirPicker();
    if (ui.lastState) renderDirectories(ui.lastState);
    toast(`已加入：${picker.path}`);
    return;
  }
  if (e.target.closest("#dir-save")) { saveDirectories(); return; }
  if (e.target.closest("#dir-full")) {
    // "全盘" is a convenience for building the list, not a separate setting: it
    // adds every mounted drive root, which is exactly what the allowlist means.
    const drives = ui.lastState?.directories?.drives || [];
    const existing = new Set((dirDraft || []).map((d) => d.trim().toLowerCase().replace(/[\\/]+$/, "")));
    for (const drive of drives) {
      if (!existing.has(drive.toLowerCase().replace(/[\\/]+$/, ""))) dirDraft.push(drive);
    }
    if (ui.lastState) renderDirectories(ui.lastState);
    return;
  }

  const flt = e.target.closest("[data-filter]");
  if (flt) {
    ui.logFilter = flt.dataset.filter;
    document.querySelectorAll("[data-filter]").forEach((b) => b.classList.toggle("active", b.dataset.filter === ui.logFilter));
    if (ui.lastState) renderOverview(ui.lastState);
    return;
  }

  const copyBtn = e.target.closest("[data-copy-text]");
  if (copyBtn) { await copyText(copyBtn.dataset.copyText); return; }

  // Manual-mode copy buttons carry only an index; the value stays in memory.
  const varBtn = e.target.closest("[data-copy-var]");
  if (varBtn) {
    const index = Number(varBtn.dataset.copyVar);
    const values = varBtn.closest("#manual-panel") ? manualRowValues : quickVarValues;
    const value = values[index];
    if (value !== undefined) await copyText(value);
    return;
  }

  const presetBtn = e.target.closest("[data-label-preset]");
  if (presetBtn) {
    const prefix = presetBtn.dataset.labelPreset;
    const existing = (ui.lastState?.clients || []).map((c) => String(c.label || "").toLowerCase());
    let n = 1;
    while (existing.includes(`${prefix}-${String(n).padStart(2, "0")}`)) n += 1;
    const nextLabel = `${prefix}-${String(n).padStart(2, "0")}`;
    const input = el("inp-label");
    if (input) input.value = nextLabel;
    ui.label = nextLabel;
    ui.issuedKey = null;
    ui.issuedLabel = null;
    renderPrompt();
    return;
  }

  const ownerBtn = e.target.closest("[data-owner-toggle-id]");
  if (ownerBtn) {
    toggleClientOwner(ownerBtn.dataset.ownerToggleId, ownerBtn.dataset.ownerNext === "true", ownerBtn.dataset.ownerLabel);
    return;
  }

  const revBtn = e.target.closest("[data-revoke-id]");
  if (revBtn) { requestRevoke(revBtn.dataset.revokeId, revBtn.dataset.revokeLabel); return; }

  const note = e.target.closest('[data-gemini-note], [data-paired-note]');
  if (note) {
    if (note.dataset.geminiNote) editClientNote('gemini', note.dataset.geminiNote);
    else editClientNote('paired', note.dataset.pairedNote);
    return;
  }
  const gemRemove = e.target.closest("[data-gemini-remove]");
  if (gemRemove) { requestRemoveGemini(gemRemove.dataset.geminiRemove); return; }
  if (e.target.closest("#gem-id-generate")) {
    const input = el("gem-client-id");
    input.value = crypto.randomUUID();
    ui.geminiDraft = { ...(ui.geminiDraft || {}), clientId: input.value };
    toast("已生成客户端 ID");
    return;
  }
  if (e.target.closest("#gem-id-copy")) {
    const id = el("gem-client-id")?.value.trim();
    if (id) await copyText(id, "已复制客户端 ID");
    else toast("请先生成或填写客户端 ID");
    return;
  }
  if (e.target.closest("#gem-add")) { addGeminiAccount(); return; }

  const ws = e.target.closest("[data-wstep]");
  if (ws) { ui.wizStep = Number(ws.dataset.wstep); renderWizard(); return; }

  const wt = e.target.closest("[data-wtrans]");
  if (wt) {
    ui.wizTransport = wt.dataset.wtrans;
    if (!currentHost().trim()) {
      ui.hostOverride = "mcp.example.com";
      el("inp-host").value = ui.hostOverride;
    }
    renderPrompt();
    renderWizard();
    return;
  }

  if (e.target.closest("#wiz-copy-env")) { const n = el("wiz-env-code"); if (n) await copyText(n.textContent); return; }
  if (e.target.closest("#wiz-copy-start")) { const n = el("wiz-start-cmd"); if (n) await copyText(n.textContent); return; }
  if (e.target.closest("#wiz-verify-cmd") || e.target.closest("#wiz-copy-verify")) { const n = el("wiz-verify-cmd"); if (n) await copyText(n.textContent); return; }
  if (e.target.closest("#wiz-copy-prompt")) { await copyText(buildContent()); return; }
  if (e.target.closest("#wiz-mint-now")) { handleMint(); return; }
  if (e.target.closest("#wiz-done-btn")) { switchTab("overview"); toast("配置引导已完成"); return; }

  if (e.target.closest("#poll-again")) { pollForCode(); return; }
  if (e.target.closest("#restart-generate")) { restartAndGenerate(); return; }
  if (e.target.closest("#submit-code")) {
    const code = (el("manual-code")?.value ?? "").trim().toUpperCase();
    if (!code) { toast("请先输入授权码"); return; }
    redeemNow(code);
  }
});

el("inp-label").addEventListener("input", (e) => {
  ui.label = e.target.value;
  ui.issuedKey = null;
  ui.issuedLabel = null;
  renderPrompt();
});

const chkGrantOwner = el("chk-grant-owner");
if (chkGrantOwner) {
  chkGrantOwner.checked = ui.grantOwner;
  chkGrantOwner.addEventListener("change", (e) => {
    ui.grantOwner = Boolean(e.target.checked);
    renderPrompt();
  });
}
el("inp-host").addEventListener("input", (e) => {
  ui.hostOverride = e.target.value;
  if (ui.lastState) renderOverview(ui.lastState);
  renderPrompt();
  renderWizard();
});

el("btn-mint").addEventListener("click", handleMint);
el("btn-copy-prompt").addEventListener("click", () => copyText(buildContent(), "已复制接入内容"));
el("btn-copy-json").addEventListener("click", () => copyText(buildJsonConfig(), "已复制 mcpServers JSON"));
el("copy-ep").addEventListener("click", () => copyText(currentEndpoint(), "已复制公网端点"));
el("copy-logs").addEventListener("click", () => copyText(el("log-term").textContent, "已复制日志"));

el("theme-btn").addEventListener("click", () => {
  ui.theme = ui.theme === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", ui.theme);
  drawWave();
});

el("gem-pin-jump")?.addEventListener("click", () => {
  el("pin-disclosure").open = true;
  const input = el("gem-pin");
  if (!input) return;
  input.scrollIntoView({ behavior: "smooth", block: "center" });
  input.focus();
});

el("gem-pin-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = el("gem-pin");
  const button = event.currentTarget.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const response = await fetch("/api/gemini/pin", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pin: input.value }),
    });
    const result = await response.json();
    if (!result.ok) { toast(result.error || "保存失败"); return; }
    input.value = "";
    toast("OAuth PIN 已保存并热更新生效");
    await refresh();
  } catch {
    toast("保存 OAuth PIN 失败");
  } finally {
    button.disabled = false;
  }
});
el("config-form").addEventListener("submit", saveConfig);
el("cfg-restart").addEventListener("click", requestRestart);
el("restart-btn").addEventListener("click", requestRestart);

el("m-cancel").addEventListener("click", closeConfirm);
el("m-ok").addEventListener("click", async () => {
  const fn = ui.confirmAction;
  closeConfirm();
  if (fn) await fn();
});
el("modal-bg").addEventListener("click", (e) => { if (e.target === e.currentTarget) closeConfirm(); });
window.addEventListener("resize", drawWave);

dashboard.init();
refresh(true);
el("advanced-guide").addEventListener("toggle",()=>{if(ui.lastState)renderWizard();});
document.addEventListener("visibilitychange",()=>{if(!document.hidden)refresh(false);});
setInterval(() => { if (!document.hidden) refresh(false); }, 4000);
setHub(ui.hub);
