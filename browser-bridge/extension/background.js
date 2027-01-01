/**
 * WinMCP Browser Bridge — extension service worker.
 *
 * Holds a WebSocket to the local bridge and executes the operations the agent
 * asks for through the `chrome.debugger` API. This is the same mechanism the
 * Aily/Flyer browser extension uses: it reaches the DevTools protocol from
 * inside a running profile, so no `--remote-debugging-port` restart is needed
 * and `navigator.webdriver` stays false (sites do not see an automated browser).
 *
 * Design notes:
 *  - One target tab at a time is attached. Attaching to the active tab only
 *    keeps the blast radius small and matches how the user works.
 *  - `Runtime.evaluate` is used for reads and for dispatching trusted clicks
 *    through `Input.dispatchMouseEvent`, rather than DOM .click(), so handlers
 *    that require real user gestures still fire.
 *  - The extension never writes the token anywhere; it is pasted once by the
 *    operator and kept in chrome.storage.local.
 */

import { createControlSession } from "./control-session.mjs";

const DEFAULT_PORT = 9334;
const RECONNECT_MS = 3000;

let socket = null;
let reconnectTimer = null;
let lastError = null;
let connected = false;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function getSettings() {
  const stored = await chrome.storage.local.get(["token", "port"]);
  if (stored.token) return { token: stored.token, port: Number(stored.port) || DEFAULT_PORT };
  try {
    const res = await fetch(chrome.runtime.getURL("auto-config.json"));
    if (res.ok) {
      const cfg = await res.json();
      const autoToken = typeof cfg?.token === "string" ? cfg.token.trim() : "";
      const autoPort = Number(cfg?.port) || DEFAULT_PORT;
      if (autoToken) {
        await chrome.storage.local.set({ token: autoToken, port: autoPort });
        return { token: autoToken, port: autoPort };
      }
    }
  } catch { /* manual setup fallback */ }
  return { token: stored.token || "", port: Number(stored.port) || DEFAULT_PORT };
}

async function setSettings(token, port, profileLabel) {
  const patch = { token: token.trim(), port: Number(port) || DEFAULT_PORT };
  if (typeof profileLabel === "string") {
    const trimmed = profileLabel.trim();
    if (trimmed) patch.profileLabel = trimmed;
    else await chrome.storage.local.remove("profileLabel");
  }
  await chrome.storage.local.set(patch);
}

function badge(text, color) {
  chrome.action.setBadgeText({ text }).catch(() => {});
  if (color) chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

/**
 * Connect, replacing any existing socket.
 *
 * Reconnection is driven by exactly one timer. A naive version loops forever:
 * `connect()` closes the old socket, the old socket's `close` handler schedules
 * a reconnect, that timer calls `connect()` again, and the two race — the log
 * showed a disconnect/reconnect pair every 3 seconds. Two guards fix it:
 *   - `intentionalClose` marks sockets we are closing ourselves, so their
 *     `close` handler does not schedule another attempt
 *   - `scheduleReconnect` also clears any pending timer before arming, so only
 *     one reconnect can ever be queued
 */
let intentionalClose = false;

async function connect() {
  const { token, port } = await getSettings();
  if (!token) {
    badge("SET", "#b45309");
    return;
  }

  // Any pending reconnect is moot now that we are connecting explicitly.
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  closeSocket();

  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
  } catch (error) {
    lastError = String(error);
    scheduleReconnect();
    return;
  }
  socket = ws;

  ws.addEventListener("open", async () => {
    connected = true;
    lastError = null;
    badge("ON", "#15803d");
    const tab = await activeTab();
    const identity = await getProfileIdentity();
    ws.send(
      JSON.stringify({
        type: "hello",
        version: chrome.runtime.getManifest().version,
        captureProtocol: 1,
        ...await control.status(),
        profile: identity.profile,
        instanceId: identity.instanceId,
        email: identity.email,
        tabId: tab?.id ?? null,
        url: tab?.url ?? null,
        title: tab?.title ?? null,
      }),
    );
  });

  ws.addEventListener("message", async (event) => {
    if (socket !== ws) return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.type === "pong") return;
    if (message.type !== "command") return;
    try {
      const data = await execute(message.op, message.args || {});
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "result", id: message.id, ok: true, data }));
      }
    } catch (error) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: "result",
            id: message.id,
            ok: false,
            error: String(error?.message || error),
          }),
        );
      }
    }
  });

  ws.addEventListener("close", () => {
    // Ignore closes we caused ourselves; otherwise every deliberate reconnect
    // would queue another one.
    if (intentionalClose) return;
    if (socket !== ws) return;
    connected = false;
    socket = null;
    void control.end();
    badge("OFF", "#6b7280");
    scheduleReconnect();
  });

  ws.addEventListener("error", () => {
    lastError = "websocket error (is the bridge running?)";
    connected = false;
  });
}

function closeSocket() {
  void control.end();
  if (!socket) return;
  const dying = socket;
  socket = null;
  intentionalClose = true;
  try {
    dying.close();
  } catch {
    /* already closed */
  }
  // Reset on the next task so the close event of `dying` has been dispatched.
  setTimeout(() => {
    intentionalClose = false;
  }, 0);
}

function scheduleReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect().catch(() => {});
  }, RECONNECT_MS);
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab ?? null;
}

/** Human label for this profile, so a multi-profile setup stays unambiguous. */
async function getOrCreateInstanceId() {
  try {
    const stored = await chrome.storage.local.get("profileInstanceId");
    if (typeof stored.profileInstanceId === "string" && stored.profileInstanceId.trim()) {
      return stored.profileInstanceId.trim();
    }
    const id = (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") : Math.random().toString(36).slice(2)).slice(0, 8);
    await chrome.storage.local.set({ profileInstanceId: id });
    return id;
  } catch {
    return chrome.runtime.id.slice(0, 8);
  }
}

async function getProfileEmail() {
  if (!chrome.identity || typeof chrome.identity.getProfileUserInfo !== "function") return null;
  return new Promise((resolve) => {
    try {
      chrome.identity.getProfileUserInfo({ accountStatus: "ANY" }, (info) => {
        void chrome.runtime.lastError;
        const email = typeof info?.email === "string" ? info.email.trim() : "";
        resolve(email || null);
      });
    } catch {
      resolve(null);
    }
  });
}

async function getProfileIdentity() {
  const instanceId = await getOrCreateInstanceId();
  const email = await getProfileEmail();
  let customLabel = "";
  try {
    const info = await chrome.storage.local.get("profileLabel");
    if (typeof info.profileLabel === "string") customLabel = info.profileLabel.trim();
  } catch {
    /* ignore */
  }
  const profile = customLabel || email || `profile-${instanceId}`;
  return { profile, instanceId, email };
}

async function profileLabel() {
  return (await getProfileIdentity()).profile;
}

// ---------------------------------------------------------------------------
// Keep a debugger across the gaps between commands. Only an explicit detach,
// loss of the bridge, or actual inactivity should end a healthy task.
const control = createControlSession(chrome, 45_000, state => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type: "control", ...state}));
});

function withTab(tabIdHint, work, budgetMs = 0) {
  const deadline = Date.now() + budgetMs;
  async function dispatch(acquire, check) {
    const tab = tabIdHint ? await chrome.tabs.get(tabIdHint).catch(() => null) : await activeTab();
    if (!tab) throw new Error("no active tab to control");
    if (tab.url && /^(chrome|edge|about|devtools):/i.test(tab.url)) {
      throw new Error("cannot control a browser-internal page; open a normal http(s) tab first");
    }
    if (budgetMs && Date.now() >= deadline) throw new Error("Browser command expired in queue");
    await acquire(tab.id);
    check();
    if (budgetMs && Date.now() >= deadline) throw new Error("Browser command expired before dispatch");
    return work(tab.id, tab, check);
  }
  return control.run(async (acquire, check) => {
    if (!budgetMs) return dispatch(acquire, check);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Browser command expired before dispatch");
    // A CDP callback may never arrive. Invalidate this session's queued work
    // synchronously before allowing another task to acquire the debugger.
    let timer;
    try {
      return await Promise.race([
        dispatch(acquire, check),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            try {
              check();
              void control.end();
              reject(new Error("Browser command timed out; execution status unknown"));
            } catch (error) { reject(error); }
          }, remaining);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  });
}


function sendCommand(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params ?? {}, (result) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(`${method}: ${error.message}`));
      else resolve(result);
    });
  });
}

/** Evaluate in the page and return the value. */
async function evaluate(tabId, expression, awaitPromise = false) {
  const result = await sendCommand(tabId, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise,
    userGesture: true,
  });
  if (result?.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "evaluation failed");
  }
  return result?.result?.value;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

// The clip MUST be the entire visible rectangle in page coordinates. Only its
// scale changes. For zoom, overlays, uncertain metrics or viewport movement,
// ask Chrome for the unmodified viewport and let the bridge fit that PNG.
async function readViewport(id) {
  const { cssVisualViewport: v } = await sendCommand(id, "Page.getLayoutMetrics", {});
  if (!v || v.scale !== 1 || (v.zoom ?? 1) !== 1 || v.offsetX || v.offsetY) return null;
  const { result } = await sendCommand(id, "Runtime.evaluate", {
    expression: "[window.innerWidth,window.innerHeight,window.devicePixelRatio]",
    returnByValue: true, throwOnSideEffect: true, timeout: 1000,
  });
  const [w, h, dpr] = result?.value ?? [];
  if (![w, h, dpr, v.pageX, v.pageY].every(Number.isFinite) ||
      w !== v.clientWidth || h !== v.clientHeight || w < 1 || h < 1 ||
      v.pageX < 0 || v.pageY < 0 || dpr <= 0 || dpr > 16) return null;
  return { x: v.pageX, y: v.pageY, width: w, height: h, dpr };
}

// Hidden tabs can stop producing frames while CDP waits for a screenshot.
// Only nudge a pending capture. Starting before capture can miss the redraw.
// No frame listener, acknowledgement, forwarding, tab activation or retry.
async function captureFrame(id, tab, params, check) {
  check();
  const shot = sendCommand(id, "Page.captureScreenshot", params);
  // An active tab can be hidden when its window is minimized or occluded.
  let delay, visibilityTimer;
  const pending = Symbol();
  try {
    const first = await Promise.race([
      shot, new Promise(resolve => { delay = setTimeout(() => resolve(pending), 100); }),
    ]);
    if (first !== pending) return first;
    check();
    if (tab.active !== false) {
      const visible = await Promise.race([
        shot.then(() => true),
        sendCommand(id, "Runtime.evaluate", {
          expression: "document.hidden", returnByValue: true, throwOnSideEffect: true, timeout: 300,
        }).then(r => r.result?.value === false, () => false),
        new Promise(resolve => { visibilityTimer = setTimeout(() => resolve(false), 350); }),
      ]);
      if (visible) return shot;
      check();
    }
    await sendCommand(id, "Page.startScreencast", {
      format: "jpeg", quality: 1, maxWidth: 1, maxHeight: 1, everyNthFrame: 100,
    });
    try {
      return await shot;
    } finally {
      check();
      await sendCommand(id, "Page.stopScreencast");
    }
  } finally {
    clearTimeout(delay);
    clearTimeout(visibilityTimer);
  }
}

async function viewportPng(id, tab, resolution, check) {
  const capture = params => captureFrame(id, tab, { format: "png", ...params }, check);
  let v = await readViewport(id).catch(() => null);
  const scale = v && resolution !== "original"
    ? Math.min(1, 1920 / (v.width * v.dpr), 1080 / (v.height * v.dpr)) : 1;
  let shot;
  // Fractional output edges can blend with pixels outside the viewport.
  // In that case resize the native raster, including its last row/column.
  const integral = n => Math.abs(n - Math.round(n)) < 1e-6;
  if (v && scale < 1 && integral(v.width * v.dpr * scale) && integral(v.height * v.dpr * scale)) {
    const { x, y, width, height } = v;
    shot = await capture({ fromSurface: true, captureBeyondViewport: false,
      clip: { x, y, width, height, scale } });
    check();
    const after = await readViewport(id).catch(() => null);
    if (JSON.stringify(v) !== JSON.stringify(after)) {
      shot = undefined;
      v = null;
    }
  }
  const native = !shot;
  if (native) shot = await capture({});
  return { base64: shot.data, tabId: id, url: tab.url,
    ...(v ? { viewportWidth: v.width, viewportHeight: v.height } : {}) };
}

const DEFAULT_GROUP_TITLE = "WinMCP";
const DEFAULT_GROUP_COLOR = "cyan";

async function ensureAgentTabGroup(tabId, { title = DEFAULT_GROUP_TITLE, color = DEFAULT_GROUP_COLOR, force = false, collapsed } = {}) {
  if (!chrome.tabGroups || typeof chrome.tabs?.group !== "function") return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) return null;
    const noneId = chrome.tabGroups.TAB_GROUP_ID_NONE ?? -1;
    if (!force && typeof tab.groupId === "number" && tab.groupId !== noneId) {
      return tab.groupId;
    }
    const existingGroups = await chrome.tabGroups.query({ windowId: tab.windowId, title });
    let groupId;
    if (existingGroups.length > 0) {
      groupId = existingGroups[0].id;
      await chrome.tabs.group({ groupId, tabIds: tabId });
    } else {
      groupId = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId: tab.windowId } });
      await chrome.tabGroups.update(groupId, { title, color });
    }
    if (typeof collapsed === "boolean") {
      await chrome.tabGroups.update(groupId, { collapsed });
    }
    return groupId;
  } catch {
    return null;
  }
}

const operations = {
  async status() {
    const tab = await activeTab();
    const identity = await getProfileIdentity();
    return {
      connected,
      extensionVersion: chrome.runtime.getManifest().version,
      profile: identity.profile,
      instanceId: identity.instanceId,
      email: identity.email,
      ...await control.status(),
      lastError,
      activeTab: tab ? { id: tab.id, url: tab.url, title: tab.title } : null,
    };
  },

  async tabs(args) {
    const tabs = await chrome.tabs.query(args?.allWindows ? {} : { currentWindow: true });
    return tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active, windowId: t.windowId, groupId: t.groupId ?? -1 }));
  },

  async activateTab({ tabId }) {
    if (typeof tabId !== "number") throw new Error("activateTab requires tabId");
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
    return { id: tab.id, url: tab.url, title: tab.title };
  },

  async navigate({ url, tabId, newTab, background, group = true, groupTitle = DEFAULT_GROUP_TITLE, groupColor = DEFAULT_GROUP_COLOR }, acquire, check) {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      throw new Error("navigate requires an http(s) url");
    }
    // Never overwrite the user active tab when tabId is omitted: always create a new tab in the WinMCP group.
    const shouldCreate = newTab === true || !tabId;
    const openInBackground = background === undefined ? true : Boolean(background);
    let tab = null;
    if (shouldCreate) {
      tab = await chrome.tabs.create({ url, active: !openInBackground });
    } else {
      tab = await chrome.tabs.get(tabId).catch(() => null);
      check();
      if (!tab) tab = await chrome.tabs.create({ url, active: !openInBackground });
      else {
        await acquire(tab.id);
        await chrome.tabs.update(tab.id, { url });
      }
    }
    await acquire(tab.id);
    let groupId = tab.groupId ?? -1;
    if (group !== false) {
      const assigned = await ensureAgentTabGroup(tab.id, { title: groupTitle, color: groupColor, force: shouldCreate });
      if (assigned !== null) groupId = assigned;
    }
    await waitForLoad(tab.id, check);
    const after = await chrome.tabs.get(tab.id);
    return { id: after.id, url: after.url, title: after.title, groupId: after.groupId ?? groupId };
  },

  async groupTab({ tabId, title = DEFAULT_GROUP_TITLE, color = DEFAULT_GROUP_COLOR, collapsed } = {}) {
    const target = tabId ? await chrome.tabs.get(tabId).catch(() => null) : await activeTab();
    if (!target) throw new Error("no tab found to group");
    const groupId = await ensureAgentTabGroup(target.id, { title, color, force: true, collapsed });
    if (groupId === null) throw new Error("tabGroups API unavailable or failed");
    return { tabId: target.id, groupId, title, color, collapsed: collapsed ?? null };
  },

  async ungroupTab({ tabId } = {}) {
    const target = tabId ? await chrome.tabs.get(tabId).catch(() => null) : await activeTab();
    if (!target) throw new Error("no tab found to ungroup");
    await chrome.tabs.ungroup(target.id);
    return { tabId: target.id, ungrouped: true };
  },

  /** Read the page: url, title, visible text, and an inventory of interactive nodes. */
  async snapshot({ tabId, maxText = 4000, maxNodes = 150 } = {}) {
    return withTab(tabId, async (id, tab) => {
      const text = await evaluate(
        id,
        `(() => {
           const t = document.body ? document.body.innerText : "";
           return t.replace(/\\n{3,}/g, "\\n\\n").slice(0, ${Number(maxText) || 4000});
         })()`,
      );
      const nodes = await evaluate(
        id,
        `(() => {
           const sel = 'a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[contenteditable="true"],[onclick]';
           const out = [];
           let i = 0;
           for (const el of document.querySelectorAll(sel)) {
             if (i >= ${Number(maxNodes) || 150}) break;
             const r = el.getBoundingClientRect();
             const style = getComputedStyle(el);
             if (r.width === 0 || r.height === 0 || style.visibility === 'hidden' || style.display === 'none') continue;
             const label = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.title || '').trim().replace(/\\s+/g, ' ').slice(0, 120);
             out.push({
               i: i++,
               tag: el.tagName.toLowerCase(),
               type: el.type || null,
               role: el.getAttribute('role'),
               label,
               href: el.href || null,
               name: el.getAttribute('name'),
               id: el.id || null,
             });
           }
           return out;
         })()`,
      );
      return { tabId: id, url: tab.url, title: tab.title, text, nodes };
    });
  },

  /** Click by element index from the latest snapshot, by CSS selector, or by viewport coordinate. */
  async click({ index, selector, x, y, tabId } = {}) {
    // Coordinate clicks exist because some apps (Gemini's account menu, for one)
    // render their controls inside shadow roots and custom elements that the
    // selector scan cannot stitch back into a stable index. Clicking where the
    // element actually is sidesteps that entirely.
    if (typeof x === "number" && typeof y === "number") {
      return withTab(tabId, async (id) => {
        for (const type of ["mousePressed", "mouseReleased"]) {
          await sendCommand(id, "Input.dispatchMouseEvent", {
            type,
            x: Math.round(x),
            y: Math.round(y),
            button: "left",
            clickCount: 1,
          });
        }
        return { clicked: { x, y } };
      });
    }

    const target = buildTargetExpression(index, selector);
    return withTab(tabId, async (id) => {
      const box = await evaluate(
        id,
        `(() => {
           const el = ${target};
           if (!el) return null;
           el.scrollIntoView({ block: 'center', inline: 'center' });
           const r = el.getBoundingClientRect();
           return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
         })()`,
      );
      if (!box) throw new Error("click target not found");
      for (const type of ["mousePressed", "mouseReleased"]) {
        await sendCommand(id, "Input.dispatchMouseEvent", {
          type,
          x: Math.round(box.x),
          y: Math.round(box.y),
          button: "left",
          clickCount: 1,
        });
      }
      return { clicked: { index: index ?? null, selector: selector ?? null }, at: box };
    });
  },

  /** Type into an input by index or selector. `replace` clears first. */
  async type({ index, selector, text, replace = true, submit = false, tabId } = {}) {
    if (typeof text !== "string") throw new Error("type requires text");
    const target = buildTargetExpression(index, selector);
    return withTab(tabId, async (id) => {
      const ok = await evaluate(
        id,
        `(() => {
           const el = ${target};
           if (!el) return false;
           el.scrollIntoView({ block: 'center' });
           el.focus();
           return document.activeElement === el || el.contains(document.activeElement);
         })()`,
      );
      if (!ok) throw new Error("type target not found or not focusable");

      if (replace) {
        await sendCommand(id, "Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
        await sendCommand(id, "Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65 });
        await sendCommand(id, "Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
        await sendCommand(id, "Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
      }
      // `Input.insertText` pastes the whole string in one go. Frameworks that
      // bind to per-keystroke events (Angular's reactive forms among them) do
      // not see it, and their submit button stays disabled even though the field
      // shows the text. Sending real per-character key events, with the
      // `char` event carrying the text, drives the same path a person would.
      for (const ch of text) {
        await sendCommand(id, "Input.dispatchKeyEvent", {
          type: "keyDown",
          key: ch,
          code: keyToCode(ch),
          text: ch,
          unmodifiedText: ch,
        });
        await sendCommand(id, "Input.dispatchKeyEvent", {
          type: "keyUp",
          key: ch,
          code: keyToCode(ch),
        });
      }
      if (submit) {
        await sendCommand(id, "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
        await sendCommand(id, "Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      }
      return { typed: true, length: text.length, submit };
    });
  },

  async press({ key, tabId } = {}) {
    if (typeof key !== "string" || !key) throw new Error("press requires key");
    const code = keyToCode(key);
    return withTab(tabId, async (id) => {
      await sendCommand(id, "Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: codeToVk(key) });
      await sendCommand(id, "Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: codeToVk(key) });
      return { pressed: key };
    });
  },

  async scroll({ x = 0, y = 600, tabId } = {}) {
    return withTab(tabId, async (id) => {
      await sendCommand(id, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: 400,
        y: 400,
        deltaX: Number(x) || 0,
        deltaY: Number(y) || 0,
      });
      return { scrolled: { x, y } };
    });
  },

  async evaluate({ expression, awaitPromise = false, tabId } = {}) {
    if (typeof expression !== "string" || !expression.trim()) throw new Error("evaluate requires an expression");
    return withTab(tabId, (id) => evaluate(id, expression, Boolean(awaitPromise)), awaitPromise ? 29000 : 12000);
  },

  // A compositor hint only. Never activate, refresh, save or return the pixels.
  async wake({ tabId } = {}) {
    if (!Number.isSafeInteger(tabId) || tabId <= 0) throw new Error("wake requires an explicit tabId");
    return withTab(tabId, async (id, tab, check) => {
      // CDP clip sizes are CSS pixels. Compensate for high-DPI displays.
      const dpr = await sendCommand(id, "Runtime.evaluate", {
        expression: "window.devicePixelRatio", returnByValue: true, throwOnSideEffect: true, timeout: 500,
      }).then(r => r.result?.value).catch(() => null);
      const scale = Number.isFinite(dpr) && dpr >= 1 && dpr <= 16 ? 1 / dpr : 1;
      const shot = await captureFrame(id, tab, {
        format: "jpeg", quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale },
      }, check);
      if (!shot?.data) throw new Error("Empty wake capture");
      return { ok: true, tabId: id, captured: true, discarded: true, base64Chars: shot.data.length };
    }, 9000);
  },

  async screenshot({ tabId, resolution } = {}) {
    return withTab(tabId, (id, tab, check) => viewportPng(id, tab, resolution, check), 12000);
  },

  async detach() {
    return control.end();
  },
};

function buildTargetExpression(index, selector) {
  if (typeof selector === "string" && selector) {
    return `document.querySelector(${JSON.stringify(selector)})`;
  }
  if (typeof index === "number") {
    return `(() => {
      const sel = 'a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[contenteditable="true"],[onclick]';
      const list = [];
      for (const el of document.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        if (r.width === 0 || r.height === 0 || s.visibility === 'hidden' || s.display === 'none') continue;
        list.push(el);
      }
      return list[${Number(index)}] || null;
    })()`;
  }
  throw new Error("provide either index (from snapshot) or selector");
}

function keyToCode(key) {
  const map = { Enter: "Enter", Tab: "Tab", Escape: "Escape", Backspace: "Backspace", ArrowUp: "ArrowUp", ArrowDown: "ArrowDown", ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight", " ": "Space" };
  return map[key] || (key.length === 1 ? `Key${key.toUpperCase()}` : key);
}

function codeToVk(key) {
  const map = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, " ": 32 };
  return map[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
}

async function waitForLoad(tabId, check, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    check();
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error("tab disappeared while loading");
    if (tab.status === "complete") return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function execute(op, args) {
  const handler = operations[op];
  if (!Object.hasOwn(operations, op)) throw new Error(`unknown operation "${op}"`);
  if (["navigate", "activateTab", "groupTab", "ungroupTab"].includes(op)) {
    return control.run((acquire, check) => handler(args, acquire, check));
  }
  return handler(args);
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  connect().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  connect().catch(() => {});
});

// MV3 workers are evicted aggressively (30s of inactivity is enough). An alarm
// is the only timer that survives eviction, but Chrome clamps it to 30s, so a
// dead socket could go unnoticed for up to half a minute. The socket itself is
// therefore kept warm by a heartbeat: as long as the worker is alive it sends
// one frame every 20s, and the inbound traffic from the bridge keeps the worker
// from being collected. If the worker does get killed, the alarm reconnects.
const HEARTBEAT_MS = 20_000;
setInterval(() => {
  if (socket && socket.readyState === WebSocket.OPEN) {
    try {
      socket.send(JSON.stringify({ type: "ping", at: Date.now() }));
    } catch {
      /* close handler will reconnect */
    }
  }
}, HEARTBEAT_MS);

chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "keepalive" && (!socket || socket.readyState !== WebSocket.OPEN)) {
    connect().catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "pauseControl" || message?.type === "resumeControl") {
    const action = message.type === "pauseControl" ? control.pause() : control.resume();
    action.then(() => sendResponse({ok:true})).catch(error => sendResponse({ok:false,error:String(error)}));
    return true;
  }
  if (message?.type === "connect") {
    connect()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (message?.type === "disconnect") {
    closeSocket();
    badge("OFF", "#6b7280");
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === "saveSettings") {
    setSettings(message.token, message.port, message.profileLabel)
      .then(() => connect())
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (message?.type === "status") {
    operations
      .status()
      .then((s) => sendResponse({ ok: true, status: s }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  return false;
});

connect().catch(() => {});
