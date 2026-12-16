const profileLabelInput = document.getElementById("profileLabel");
const tokenInput = document.getElementById("token");
const portInput = document.getElementById("port");
const statusBox = document.getElementById("status");
const control = document.getElementById("control");
const state = document.getElementById("state");

function render(text, cls) {
  statusBox.textContent = text;
  statusBox.className = cls || "";
}

async function load() {
  const stored = await chrome.storage.local.get(["token", "port", "profileLabel"]);
  if (stored.profileLabel) profileLabelInput.value = stored.profileLabel;
  if (stored.token) tokenInput.value = stored.token;
  if (stored.port) portInput.value = stored.port;
  refresh();
}

async function refresh() {
  try {
    const response = await chrome.runtime.sendMessage({ type: "status" });
    if (!response?.ok) {
      render(`status error: ${response?.error || "unknown"}`, "off");
      return;
    }
    const s = response.status;
    if (!Object.hasOwn(s, "controlPaused")) {
      state.textContent = "扩展更新待生效";
      control.hidden = false;
      control.textContent = "重新加载扩展";
      control.dataset.reload = "true";
      return;
    }
    delete control.dataset.reload;
    const seconds = Math.max(0, Math.ceil((s.releaseAt - Date.now()) / 1000));
    state.textContent = s.controlPaused ? "控制已暂停"
      : s.attachedTabId == null ? "当前无控制任务"
      : s.releaseAt ? `空闲中 · ${seconds} 秒后释放` : "正在控制";
    control.hidden = !s.controlPaused && s.attachedTabId == null;
    control.classList.toggle("resume", s.controlPaused);
    control.textContent = s.controlPaused ? "恢复控制" : "停止控制";
    const lines = [
      `connected: ${s.connected ? "YES" : "NO"}`,
      `profile:   ${s.profile}`,
      ...(s.email ? [`email:     ${s.email}`] : []),
      ...(s.instanceId ? [`instance:  ${s.instanceId}`] : []),
      `tab:       ${s.activeTab ? s.activeTab.url : "(none)"}`,
      `attached:  ${s.attachedTabId ?? "no"}`,
    ];
    if (s.lastError) lines.push(`error:     ${s.lastError}`);
    render(lines.join("\n"), s.connected ? "on" : "off");
  } catch (error) {
    render(`cannot reach service worker: ${error}`, "off");
  }
}

document.getElementById("save").addEventListener("click", async () => {
  render("connecting…");
  const response = await chrome.runtime.sendMessage({
    type: "saveSettings",
    profileLabel: profileLabelInput.value.trim(),
    token: tokenInput.value.trim(),
    port: Number(portInput.value) || 9334,
  });
  if (!response?.ok) {
    render(`save failed: ${response?.error || "unknown"}`, "off");
    return;
  }
  setTimeout(refresh, 600);
});

document.getElementById("refresh").addEventListener("click", refresh);

control.addEventListener("click", async () => {
  if (control.dataset.reload) return chrome.runtime.reload();
  control.disabled = true;
  try {
    const type = control.classList.contains("resume") ? "resumeControl" : "pauseControl";
    await chrome.runtime.sendMessage({type});
    await refresh();
  } finally {
    control.disabled = false;
  }
});
setInterval(refresh, 1000);
load();
