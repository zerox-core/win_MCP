// WinMCP 接入面板
//
// 面向「想把 AI 客户端连上来」的人。
// 关键设计：不把内部机制（配对码、日志、密钥摘要）泄漏给用户。

const el = (id) => document.getElementById(id);
const stateBadge = el("status");

let lastState = null;
let clientKind = "chat";

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

let toastTimer = null;
function toast(message, kind = "ok") {
  const node = el("toast");
  node.textContent = message;
  node.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.className = "toast"; }, 3000);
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
    toast(ok ? label : "复制失败，请手动选中复制", ok ? "ok" : "error");
    return ok;
  }
}

function relativeTime(iso) {
  if (!iso) return "从未使用";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "未知";
  const min = Math.floor(Math.max(0, Date.now() - then) / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  return day < 30 ? `${day} 天前` : new Date(iso).toLocaleDateString();
}

async function getState() {
  const response = await fetch("/api/state", { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// ---------------------------------------------------------------------------
// 1. 服务状态
// ---------------------------------------------------------------------------

function renderOverview(data) {
  const host = el("overview");
  const mcp = data.services.find((s) => s.name === "MCP 服务");
  const running = Boolean(mcp?.reachable);

  if (!running) {
    host.innerHTML = `
      <div class="verdict bad">
        <span class="dot"></span>
        <div>
          <strong>服务没有运行</strong>
          <p>下面生成的配置暂时用不了。先双击桌面上的「启动 WinMCP」，再回来刷新。</p>
        </div>
      </div>`;
    return;
  }

  host.innerHTML = `
    <div class="verdict ok">
      <span class="dot"></span>
      <div>
        <strong>正在运行，可以接入</strong>
        <p>${data.connection.isPublic
          ? "任何地方的客户端都能连（需要钥匙）。"
          : "只有这台电脑上的客户端能连。"}</p>
      </div>
    </div>
    <div class="endpoint-row">
      <code>${escapeHtml(data.connection.endpoint)}</code>
      <button type="button" class="copy" data-copy-text="${escapeHtml(data.connection.endpoint)}">复制</button>
    </div>`;
}

// ---------------------------------------------------------------------------
// 2. 生成配置 —— 核心流程
//
// 两条出路，都在面板内完成，不需要用户理解配对码是什么：
//   A. 已有连接时：让已连的客户端授权（不断线）
//   B. 都不想动：重启服务直接拿（断线几秒）
// ---------------------------------------------------------------------------

/** 生成给用户的完整接入说明（对话式客户端）。 */
function buildChatPayload({ endpoint, key, headerName, identity }) {
  return `请按下面的信息接入 WinMCP 服务（客户端名称：${identity}）

连接方式：Streamable HTTP
服务器地址：${endpoint}

请求头：
  Authorization: Bearer ${key}
  ${headerName}: ${identity}

接入后请自检：调用 WinMCP 的 ping 工具，返回 pong 就说明连上了。
注意：上面的密钥是这台设备的专属凭据，请勿外传。`;
}

function buildConfigPayload({ endpoint, key, headerName, identity }) {
  return JSON.stringify(
    {
      mcpServers: {
        winmcp: {
          type: "streamable-http",
          url: endpoint,
          headers: {
            Authorization: `Bearer ${key}`,
            [headerName]: identity,
          },
        },
      },
    },
    null,
    2,
  );
}

function renderProvisionSuccess(payload) {
  const host = el("provision-result");
  host.hidden = false;

  const key = payload.clientKey;
  const identity = payload.client?.label ?? el("new-label")?.value?.trim() ?? "muse2";
  // 服务端回显的 mcpEndpoint 是按 MCP_PROTOCOL 推的，公网场景下会是 http://，
  // 但 Cloudflare 前面只能是 https。以面板自己算的 endpoint 为准（它知道
  // PUBLIC_HOST 存在就意味着走 TLS），否则用户复制到客户端会连不上。
  const endpoint = lastState?.connection?.endpoint || payload.mcpEndpoint || "";
  const headerName = lastState?.connection.authHeader || "x-aily-user";

  const isChat = clientKind === "chat";
  const text = isChat
    ? buildChatPayload({ endpoint, key, headerName, identity })
    : buildConfigPayload({ endpoint, key, headerName, identity });

  const whereToPaste = isChat
    ? "粘到哪里：打开这个客户端的「添加 MCP / 连接器」界面，把上面的内容填进对应栏目；支持整段导入的客户端，直接整段粘贴即可。"
    : "粘到哪里：打开这个客户端的 MCP 配置文件（如 claude_desktop_config.json，或在设置里找 MCP Servers），整段粘贴保存，然后重启客户端。";

  host.innerHTML = `
    <div class="provision-banner">
      <strong>已为「${escapeHtml(identity)}」生成配置</strong>
      <p>下面的钥匙只显示这一次，关掉页面就找不回来了。现在复制。</p>
    </div>

    <p class="paste-hint">${escapeHtml(whereToPaste)}</p>

    <div class="copy-hero">
      <button type="button" class="primary wide" data-copy-id="main-payload">
        一键复制完整接入信息
      </button>
      <pre id="main-payload" class="payload">${escapeHtml(text)}</pre>
    </div>

    <details class="secondary">
      <summary>需要逐项填写？展开单独复制</summary>
      <div class="field-copy-list">
        <div class="field-copy">
          <span>服务器地址</span>
          <code>${escapeHtml(endpoint)}</code>
          <button type="button" class="copy" data-copy-text="${escapeHtml(endpoint)}">复制</button>
        </div>
        <div class="field-copy">
          <span>Authorization</span>
          <code>Bearer ${escapeHtml(key)}</code>
          <button type="button" class="copy" data-copy-text="Bearer ${escapeHtml(key)}">复制</button>
        </div>
        <div class="field-copy">
          <span>${escapeHtml(headerName)}</span>
          <code>${escapeHtml(identity)}</code>
          <button type="button" class="copy" data-copy-text="${escapeHtml(identity)}">复制</button>
        </div>
      </div>
    </details>

    <div class="next-steps">
      <strong>接入后怎么确认成功</strong>
      <p>在客户端里让它调用 <code>ping</code>，返回 <code>pong</code> 就通了。如果报错，看下面「这台电脑允许 AI 做什么」里哪一项没开。</p>
    </div>`;
}

/**
 * 需要一次授权确认。
 *
 * 用户此时不知道「配对码」是什么，也不知道为什么还要去别的客户端说话——
 * 所以先解释原因（是安全机制，不是出错），再给两条都能走通的路。
 */
function renderProvisionNeedsAuth() {
  const host = el("provision-result");
  host.hidden = false;

  host.innerHTML = `
    <div class="provision-banner warn">
      <strong>需要一次本机授权确认</strong>
      <p>这台电脑上已经有客户端在用了。出于安全，新增客户端需要确认是你本人操作。选一种方式继续。</p>
    </div>

    <div class="path-option">
      <div class="path-head">
        <strong>方式一：让已连接的客户端授权</strong>
        <span class="path-tag">不断开现有连接</span>
      </div>
      <p>打开你现在正常使用的那个 AI 客户端，把下面这句话发给它：</p>
      <div class="quote-line">
        <code>请调用 WinMCP 的 manage_clients 工具，执行 issue_code，为我生成一个新客户端授权码。</code>
        <button type="button" class="copy"
          data-copy-text="请调用 WinMCP 的 manage_clients 工具，执行 issue_code，为我生成一个新客户端授权码。">复制这句话</button>
      </div>
      <p class="waiting" id="waiting-hint">发完这句话后，你不需要抄任何号码 —— 回到这一页，它会自动检测到并直接生成配置。</p>
      <div class="path-actions">
        <button type="button" id="poll-again">我发过了，检查一下</button>
        <details class="inline-fallback">
          <summary>一直没反应？手动输入授权码</summary>
          <div class="form-inline tight">
            <input id="manual-code" type="text" placeholder="例如 K7M3-PX9Q" maxlength="16" />
            <button type="button" id="submit-code">确认</button>
          </div>
        </details>
      </div>
    </div>

    <div class="path-option">
      <div class="path-head">
        <strong>方式二：重启服务，直接生成</strong>
        <span class="path-tag warn-tag">约 5 秒不可用</span>
      </div>
      <p>不用去别的客户端。重启会让正在连接的客户端断开几秒钟，正在跑的任务会暂停。</p>
      <div class="path-actions">
        <button type="button" class="primary" id="restart-generate">重启并生成</button>
      </div>
      <p class="fine" id="restart-status"></p>
    </div>`;
}

async function generate() {
  const label = (el("new-label")?.value ?? "").trim();

  if (!label) {
    toast("先给它起个名字", "error");
    el("new-label")?.focus();
    return;
  }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(label)) {
    toast("名字只能用字母、数字、点、下划线或连字符", "error");
    return;
  }

  const button = el("generate");
  button.disabled = true;
  button.textContent = "生成中…";

  try {
    const response = await fetch("/api/pair/redeem", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label }),
    });
    const result = await response.json();

    if (result.ok && result.clientKey) {
      renderProvisionSuccess(result);
      el("new-label").value = "";
      toast("配置已生成");
      await refresh();
    } else {
      // 任何失败都归到「需要一次授权」这一种用户可理解的状态
      renderProvisionNeedsAuth();
    }
  } catch {
    toast("生成失败，请确认服务在运行", "error");
  } finally {
    button.disabled = false;
    button.textContent = "生成配置";
  }
}

/** 方式一：轮询检测是否已出现可用授权码。 */
async function pollForCode(auto = true) {
  const tries = auto ? 20 : 1;
  for (let i = 0; i < tries; i += 1) {
    try {
      const status = await fetch("/api/pair/status").then((r) => r.json());
      const latest = status?.latestCode;
      const pending = status?.server?.pairingPending;
      if (latest && !latest.expired) {
        // 发现可用码，立即兑换
        return redeemNow();
      }
      if (!auto) {
        toast(pending ? "授权码还没准备好，稍等几秒" : "还没有检测到授权码", "error");
        return;
      }
      const hint = el("waiting-hint");
      if (hint) {
        hint.textContent = pending
          ? "检测到授权码正在生效，正在为你生成…"
          : `等待授权中…（${i + 1}/${tries}）`;
      }
    } catch {
      /* 忽略单次失败 */
    }
    if (auto) await new Promise((r) => setTimeout(r, 2000));
  }
  const hint = el("waiting-hint");
  if (hint) hint.textContent = "还没检测到。请确认已发给能正常使用的那个客户端，或改用下面方式二。";
}

async function redeemNow(code) {
  const label = (el("new-label")?.value ?? "").trim() || "muse2";
  try {
    const response = await fetch("/api/pair/redeem", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label, ...(code ? { code } : {}) }),
    });
    const result = await response.json();
    if (result.ok && result.clientKey) {
      renderProvisionSuccess(result);
      el("new-label").value = "";
      toast("配置已生成");
      await refresh();
      return true;
    }
    toast(result.error || "兑换失败", "error");
  } catch (e) {
    toast(`兑换失败：${e.message}`, "error");
  }
  return false;
}

/** 方式二：重启服务换取新码，然后自动兑换。 */
async function restartAndGenerate() {
  const label = (el("new-label")?.value ?? "").trim() || "muse2";
  const btn = el("restart-generate");
  const statusLine = el("restart-status");
  btn.disabled = true;
  btn.textContent = "重启中，请稍候…";
  if (statusLine) statusLine.textContent = "正在重启服务，并等待它准备好…";

  try {
    const response = await fetch("/api/pair/restart-and-issue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label }),
    });
    const result = await response.json();
    if (result.ok && result.clientKey) {
      renderProvisionSuccess(result);
      el("new-label").value = "";
      toast("已重启并生成配置");
      await refresh();
    } else {
      if (statusLine) statusLine.textContent = result.error || "重启后没能生成，请稍后再试。";
      toast(result.error || "生成失败", "error");
    }
  } catch (e) {
    if (statusLine) statusLine.textContent = `失败：${e.message}`;
    toast(`失败：${e.message}`, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "重启并生成";
  }
}

// ---------------------------------------------------------------------------
// 3. 已连接客户端
// ---------------------------------------------------------------------------

function renderClients(data) {
  const host = el("clients");
  if (!data.clients.length) {
    host.innerHTML = `<p class="empty">还没有客户端连上来。用上面的「生成配置」添加第一个。</p>`;
    return;
  }
  host.innerHTML = data.clients
    .map(
      (client) => `
      <div class="client-row">
        <div class="client-main">
          <strong>${escapeHtml(client.label || "(未命名)")}</strong>
          <span class="client-meta">最后使用：${escapeHtml(relativeTime(client.lastUsedAt))}</span>
        </div>
        <button type="button" class="copy ghost" data-copy-text="${escapeHtml(client.id)}">复制 ID</button>
        <button type="button" class="danger ghost" data-revoke-id="${escapeHtml(client.id)}"
          data-revoke-label="${escapeHtml(client.label || "未命名")}">删除</button>
      </div>`,
    )
    .join("");
}

/** 删除一个客户端：二次确认后走服务端的权威撤销接口。 */
async function revokeClient(id, label) {
  const confirmed = confirm(
    `确定要删除「${label}」吗？\n\n删除后这台设备上的配置会立刻失效，需要重新生成配置才能再连上来。\n其他客户端不受影响。`,
  );
  if (!confirmed) return;

  try {
    const response = await fetch("/api/clients/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const result = await response.json();
    if (result.ok) {
      toast(`已删除「${label}」`);
      await refresh();
    } else {
      toast(result.error || "删除失败", "error");
    }
  } catch (error) {
    toast(`删除失败：${error.message}`, "error");
  }
}

// ---------------------------------------------------------------------------
// 4. 能力（场景化，不用工具数量）
// ---------------------------------------------------------------------------

function renderCapabilities(data) {
  const caps = data.capabilities;
  const summaryHost = el("cap-summary");
  const listHost = el("capabilities");
  if (!caps || !caps.items) return;

  const s = caps.summary;
  summaryHost.innerHTML = `
    <span class="chip">${s.directories} 个可访问目录</span>
    <span class="chip">命令${escapeHtml(s.commandApproval)}</span>
    <span class="chip ${s.ownerBound ? "" : "off"}">${s.ownerBound ? "机主已绑定" : "未绑定机主"}</span>
    ${s.exemptCommands ? `<span class="chip">${s.exemptCommands} 条免审命令</span>` : ""}`;

  listHost.innerHTML = caps.items
    .map(
      (item) => `
      <div class="capability ${item.on ? "on" : "off"}">
        <span class="mark">${item.on ? "✓" : "✕"}</span>
        <div class="cap-body">
          <strong>${escapeHtml(item.title)}</strong>
          ${
            item.on
              ? `<p class="cap-can">${escapeHtml(item.can)}</p>
                 ${item.limits.length ? `<ul class="cap-limits">${item.limits.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>` : ""}`
              : `<p class="cap-blocked">${escapeHtml(item.blocked || "当前不可用")}</p>`
          }
        </div>
      </div>`,
    )
    .join("");
}

// ---------------------------------------------------------------------------
// 5. 高级设置
// ---------------------------------------------------------------------------

function renderConfig(data) {
  const host = el("config-groups");
  host.innerHTML = "";
  for (const group of data.groups) {
    const fields = data.fields.filter((field) => field.group === group);
    if (!fields.length) continue;

    const wrap = document.createElement("div");
    wrap.className = "config-group";
    wrap.innerHTML = `<h3>${escapeHtml(group)}</h3>`;

    for (const field of fields) {
      const row = document.createElement("div");
      row.className = "field-row";

      const labelWrap = document.createElement("label");
      labelWrap.className = "field-label";
      labelWrap.htmlFor = `field-${field.key}`;
      labelWrap.innerHTML = `${escapeHtml(field.label)}<span class="tip" tabindex="0" data-tip="${escapeHtml(field.help)}">?</span>`;

      let input;
      if (field.kind === "enum") {
        input = document.createElement("select");
        for (const option of field.enum) {
          const opt = document.createElement("option");
          opt.value = option;
          opt.textContent = option;
          if (option === field.value) opt.selected = true;
          input.appendChild(opt);
        }
      } else if (field.kind === "secret") {
        input = document.createElement("input");
        input.type = "password";
        input.autocomplete = "new-password";
        input.placeholder = field.isSet ? "已设置（留空表示不改）" : "未设置";
      } else {
        input = document.createElement("input");
        input.type = "text";
        input.value = field.value ?? "";
      }
      input.id = `field-${field.key}`;
      input.dataset.key = field.key;
      input.dataset.kind = field.kind;

      row.append(labelWrap, input);
      wrap.appendChild(row);
    }
    host.appendChild(wrap);
  }
}

async function save(event) {
  event.preventDefault();
  const status = el("save-status");
  const values = {};
  for (const input of document.querySelectorAll("#config-form [data-key]")) {
    if (input.dataset.kind === "secret" && input.value === "") continue;
    values[input.dataset.key] = input.value;
  }
  status.textContent = "保存中…";
  try {
    const response = await fetch("/api/save", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ values }),
    });
    const result = await response.json();
    if (!result.ok) {
      status.textContent = "";
      toast(`保存失败：${result.error}`, "error");
      return;
    }
    status.textContent = result.changed.length === 0 ? "没有变化" : `已保存，重启后生效`;
    toast(result.changed.length === 0 ? "没有变化" : "已保存");
    await refresh();
  } catch (error) {
    status.textContent = "";
    toast(`保存失败：${error.message}`, "error");
  }
}

async function restart() {
  if (!confirm("重启会让所有已连接的客户端断开几秒。确定继续？")) return;
  const status = el("save-status");
  status.textContent = "重启中…";
  try {
    const response = await fetch("/api/restart", { method: "POST" });
    const result = await response.json();
    status.textContent = result.ok ? "已重启" : "";
    toast(result.ok ? "服务已重启" : `重启失败：${result.error}`, result.ok ? "ok" : "error");
    setTimeout(refresh, 1800);
  } catch (error) {
    status.textContent = "";
    toast(`重启失败：${error.message}`, "error");
  }
}

// ---------------------------------------------------------------------------
// 事件绑定
// ---------------------------------------------------------------------------

// 客户端类型切换
document.addEventListener("click", (event) => {
  const choice = event.target.closest(".choice");
  if (choice) {
    document.querySelectorAll(".choice").forEach((c) => c.classList.remove("active"));
    choice.classList.add("active");
    clientKind = choice.dataset.kind;
  }
});

// 复制（事件委托）
document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-copy-text], [data-copy-id]");
  if (!button) return;
  const direct = button.dataset.copyText;
  if (direct !== undefined) {
    await copyText(direct);
    return;
  }
  const target = document.getElementById(button.dataset.copyId);
  if (target) await copyText(target.textContent);
});

// 生成流程内的事件（结果区是动态渲染的，用委托）
document.addEventListener("click", (event) => {
  if (event.target.closest("#poll-again")) pollForCode(false);
  else if (event.target.closest("#restart-generate")) restartAndGenerate();
  else if (event.target.closest("#submit-code")) {
    const code = (el("manual-code")?.value ?? "").trim().toUpperCase();
    if (!code) {
      toast("请先输入授权码", "error");
      return;
    }
    redeemNow(code);
  }
});

// 删除客户端
document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-revoke-id]");
  if (!button) return;
  revokeClient(button.dataset.revokeId, button.dataset.revokeLabel);
});

// ---------------------------------------------------------------------------
// 主循环
// ---------------------------------------------------------------------------

async function refresh() {
  try {
    const data = await getState();
    lastState = data;
    stateBadge.textContent = "已连接";
    stateBadge.className = "status ok";
    renderOverview(data);
    renderClients(data);
    renderCapabilities(data);
    renderConfig(data);
  } catch {
    stateBadge.textContent = "连不上面板";
    stateBadge.className = "status error";
  }
}

el("generate").addEventListener("click", generate);
el("new-label").addEventListener("keydown", (event) => {
  if (event.key === "Enter") generate();
});
el("config-form").addEventListener("submit", save);
el("restart").addEventListener("click", restart);

refresh();
setInterval(refresh, 6000);
