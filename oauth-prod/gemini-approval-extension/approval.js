const LABELS = {
  allow_once: ["仅本次", "只授权这一次操作。"],
  allow_session: ["本次会话", "WinMCP 服务重启前有效。"],
  allow_permanent: ["永久", "许可在本机撤销前持续有效。"],
};
const ACCESS = {
  read: "读取目录",
  write: "写入目录",
  search: "搜索目录",
  command: "在目录中运行命令",
  git: "在目录中执行 Git 操作",
  patch: "修改目录中的文件",
};
const status = document.querySelector("#status");
const scope = document.querySelector("#scope");
const note = document.querySelector("#scope-note");
const allow = document.querySelector("#allow");
const deny = document.querySelector("#deny");
const target = document.querySelector("#target");

const notifyParent = message => window.parent.postMessage(message, "https://gemini.google.com");
const close = () => notifyParent("winmcp-approval-complete");
const main = document.querySelector("main");
new ResizeObserver(() => {
  notifyParent({ type: "winmcp-approval-resize", height: Math.ceil(main.getBoundingClientRect().height) });
}).observe(main);

function showDetails(approval) {
  const isDirectory = approval.form === "directory_approval";
  const lines = approval.message.split("\n");
  const paths = lines.flatMap(line => {
    const match = /^Directory \d+: (.+)$/.exec(line);
    return match ? [match[1]] : [];
  });
  const access = /^Access type: (\w+)$/m.exec(approval.message)?.[1];
  document.querySelector("#title").textContent = isDirectory ? "目录访问审批" : "操作审批";
  document.querySelector("#tool").textContent = approval.tool;
  document.querySelector("#details-label").textContent = isDirectory ? ACCESS[access] ?? "目标目录" : "操作详情";
  if (isDirectory && paths.length) {
    for (const path of paths) {
      const code = document.createElement("code");
      code.textContent = path;
      target.append(code);
    }
  } else {
    target.textContent = approval.message;
  }
  document.querySelector("#details").hidden = false;
}

async function choose(event, approval, decision) {
  if (!event.isTrusted || !document.hasFocus() || !approval.choices.includes(decision)) return;
  allow.disabled = deny.disabled = scope.disabled = true;
  status.textContent = "正在提交…";
  try {
    const result = await chrome.runtime.sendMessage({ action: "decide", id: approval.id, decision });
    if (result?.accepted || result?.expired) {
      status.textContent = result.accepted ? "已提交审批。" : "此审批已失效。";
      setTimeout(close, 500);
      return;
    }
    status.textContent = "无法送达 WinMCP，请重试。";
  } catch {
    status.textContent = "无法送达 WinMCP，请重试。";
  }
  allow.disabled = deny.disabled = false;
  scope.disabled = scope.options.length < 2;
}

async function start() {
  const { approval } = await chrome.runtime.sendMessage({ action: "pending" }) ?? {};
  if (!approval) return close();
  showDetails(approval);
  status.textContent = "";
  for (const [decision, [label]] of Object.entries(LABELS)) {
    if (approval.choices.includes(decision)) scope.add(new Option(label, decision));
  }
  if (scope.options.length) {
    scope.disabled = scope.options.length < 2;
    scope.addEventListener("change", () => { note.textContent = LABELS[scope.value][1]; });
    note.textContent = LABELS[scope.value][1];
    document.querySelector("#scope-field").hidden = false;
    allow.addEventListener("click", event => choose(event, approval, scope.value));
  } else {
    allow.hidden = true;
  }
  deny.addEventListener("click", event => choose(event, approval, "deny"));
  document.querySelector("#actions").hidden = false;
  deny.focus({ preventScroll: true });
  setTimeout(close, Math.max(0, approval.expiresAt - Date.now()));
}

start().catch(() => {
  status.textContent = "无法读取 WinMCP 的审批请求。";
  setTimeout(close, 1500);
});
