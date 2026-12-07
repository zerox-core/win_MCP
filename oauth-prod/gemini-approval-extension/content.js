const frameUrl = chrome.runtime.getURL("approval.html");
const extensionOrigin = frameUrl.slice(0, frameUrl.lastIndexOf("/"));
let dialog;
let frame;
let pollTimer;
let polling = false;

function closeApproval() {
  dialog?.remove();
  dialog = undefined;
  frame = undefined;
}

function showApproval() {
  dialog = document.createElement("dialog");
  dialog.id = "winmcp-gemini-approval";
  dialog.setAttribute("aria-label", "WinMCP 操作审批");
  frame = document.createElement("iframe");
  frame.title = "WinMCP 操作审批";
  frame.src = frameUrl;
  const colors = getComputedStyle(document.body).backgroundColor.match(/^rgb\((\d+), (\d+), (\d+)\)$/)?.slice(1);
  if (colors) {
    const [red, green, blue] = colors.map(Number);
    dialog.style.colorScheme = red * .2126 + green * .7152 + blue * .0722 < 128 ? "dark" : "light";
  }
  dialog.append(frame);
  dialog.addEventListener("cancel", event => event.preventDefault());
  document.body.append(dialog);
  dialog.showModal();
}

window.addEventListener("message", event => {
  if (event.origin !== extensionOrigin || event.source !== frame?.contentWindow) return;
  if (event.data === "winmcp-approval-complete") {
    closeApproval();
    schedulePoll(0);
  } else if (event.data?.type === "winmcp-approval-resize" && Number.isSafeInteger(event.data.height)) {
    dialog.style.setProperty("--winmcp-frame-height", `${Math.max(80, Math.min(680, event.data.height))}px`);
  }
});

function schedulePoll(delay) {
  clearTimeout(pollTimer);
  if (!document.hidden) pollTimer = setTimeout(poll, delay);
}

async function poll() {
  if (polling || document.hidden) return;
  polling = true;
  try {
    const status = await chrome.runtime.sendMessage({ action: "poll" });
    if (status?.pending && !dialog && !document.hidden) showApproval();
  } catch {
    closeApproval();
  } finally {
    polling = false;
    schedulePoll(1250);
  }
}

document.addEventListener("visibilitychange", () => schedulePoll(0));
window.addEventListener("focus", () => schedulePoll(0));
schedulePoll(0);
