const geminiOrigin = "https://gemini.google.com";
const frameUrl = chrome.runtime.getURL("approval.html");
const endpoint = "http://127.0.0.1:3020/_winmcp/browser-approval";

async function postApproval(message) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(message),
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(4000),
  });
  if (response.status === 409) return { expired: true };
  if (!response.ok) throw new Error("WinMCP approval request failed");
  return response.json();
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.tab?.url?.startsWith(geminiOrigin + "/")) return;
  if (sender.frameId === 0 && sender.origin === geminiOrigin && message?.action === "poll") {
    postApproval({ action: "pending" }).then(
      ({ approval }) => reply({ pending: Boolean(approval) }),
      () => reply({ pending: false }),
    );
    return true;
  }
  if (sender.frameId > 0 && sender.url === frameUrl && ["pending", "decide"].includes(message?.action)) {
    postApproval(message).then(reply, () => reply({ unavailable: true }));
    return true;
  }
});
