// WinMCP control panel — functional first pass.
//
// Deliberately plain markup and no framework: the visual design is being redone
// separately, so this file only has to be correct and complete, not pretty.

const state = document.getElementById("status");

function text(el, value) {
  el.textContent = value;
}

async function getState() {
  const response = await fetch("/api/state", { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function renderCapabilities(data) {
  const host = document.getElementById("capabilities");
  host.innerHTML = "";
  for (const item of data.capabilities) {
    const row = document.createElement("div");
    row.className = `capability ${item.available ? "on" : "off"}`;
    row.innerHTML = `
      <span class="mark">${item.available ? "✓" : "✕"}</span>
      <span class="area">${item.area}</span>
      <span class="detail">${item.detail ?? ""}</span>
      ${item.reason ? `<span class="reason">${item.reason}</span>` : ""}
    `;
    host.appendChild(row);
  }
}

function renderServices(data) {
  const host = document.getElementById("services");
  host.innerHTML = "";
  for (const service of data.services) {
    const row = document.createElement("div");
    row.className = `service ${service.reachable ? "on" : "off"}`;
    const bits = [`${service.name}`, `:${service.port}`];
    if (service.toolCount != null) bits.push(`${service.toolCount} 个工具`);
    if (service.version) bits.push(`v${service.version}`);
    row.innerHTML = `
      <span class="mark">${service.reachable ? "●" : "○"}</span>
      <span>${bits.join(" · ")}</span>
      ${service.reachable ? "" : '<span class="reason">未运行</span>'}
    `;
    host.appendChild(row);
  }
}

function renderEndpoints(data) {
  text(document.getElementById("endpoint-local"), data.endpoints.local ?? "—");
  text(document.getElementById("endpoint-public"), data.endpoints.public ?? "（未配置公网域名）");
}

function renderClients(data) {
  const tbody = document.querySelector("#clients tbody");
  tbody.innerHTML = "";
  if (data.clients.length === 0) {
    const row = document.createElement("tr");
    row.innerHTML = '<td colspan="4" class="hint">还没有配对任何客户端。</td>';
    tbody.appendChild(row);
    return;
  }
  for (const client of data.clients) {
    const row = document.createElement("tr");
    const lastUsed = client.lastUsedAt ? new Date(client.lastUsedAt).toLocaleString() : "从未";
    row.innerHTML = `
      <td>${client.label}</td>
      <td><code>${client.id}</code></td>
      <td>${lastUsed}</td>
      <td><button type="button" data-copy-value="${client.id}">复制 ID</button></td>
    `;
    tbody.appendChild(row);
  }
}

function renderConfig(data) {
  const host = document.getElementById("config-groups");
  host.innerHTML = "";
  for (const group of data.groups) {
    const fields = data.fields.filter((field) => field.group === group);
    if (fields.length === 0) continue;
    const section = document.createElement("fieldset");
    section.innerHTML = `<legend>${group}</legend>`;
    for (const field of fields) {
      const label = document.createElement("label");
      label.className = "field";
      const help = document.createElement("span");
      help.className = "help";
      help.textContent = field.help;

      const name = `field-${field.key}`;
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
        input.placeholder = field.isSet ? "已设置，留空表示不修改" : "未设置";
        input.autocomplete = "new-password";
      } else {
        input = document.createElement("input");
        input.type = "text";
        input.value = field.value ?? "";
      }
      input.id = name;
      input.dataset.key = field.key;
      input.dataset.kind = field.kind;

      label.append(document.createTextNode(field.label), input, help);
      section.appendChild(label);
    }
    host.appendChild(section);
  }
}

async function refresh() {
  try {
    const data = await getState();
    state.textContent = "已连接";
    state.className = "status ok";
    renderCapabilities(data);
    renderServices(data);
    renderEndpoints(data);
    renderClients(data);
    renderConfig(data);
  } catch (error) {
    state.textContent = `无法连接：${error.message}`;
    state.className = "status error";
  }
}

async function save(event) {
  event.preventDefault();
  const status = document.getElementById("save-status");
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
      status.textContent = `失败：${result.error}`;
      return;
    }
    status.textContent =
      result.changed.length === 0
        ? "没有变化"
        : `已保存 ${result.changed.join(", ")}。${result.note ?? ""}`;
    await refresh();
  } catch (error) {
    status.textContent = `失败：${error.message}`;
  }
}

async function restart() {
  if (!confirm("重启会断开所有已连接的客户端几秒钟。继续？")) return;
  const status = document.getElementById("save-status");
  status.textContent = "重启中…";
  try {
    const response = await fetch("/api/restart", { method: "POST" });
    const result = await response.json();
    status.textContent = result.ok ? "已重启" : `重启失败：${result.error}`;
    setTimeout(refresh, 1500);
  } catch (error) {
    status.textContent = `重启失败：${error.message}`;
  }
}

// Copy buttons work for both the fixed endpoints and the per-client ids.
document.addEventListener("click", async (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const fromId = button.dataset.copy;
  const inline = button.dataset.copyValue;
  const value = inline ?? (fromId ? document.getElementById(fromId)?.textContent ?? "" : "");
  if (!value || value === "—") return;
  try {
    await navigator.clipboard.writeText(value);
    const original = button.textContent;
    button.textContent = "已复制";
    setTimeout(() => (button.textContent = original), 1200);
  } catch {
    button.textContent = "复制失败";
  }
});

document.getElementById("config-form").addEventListener("submit", save);
document.getElementById("restart").addEventListener("click", restart);
refresh();
setInterval(refresh, 4000);
