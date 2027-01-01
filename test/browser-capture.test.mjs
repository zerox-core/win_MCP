import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { PNG } from "pngjs";
import { createControlSession } from "../browser-bridge/extension/control-session.mjs";

const source = fs.readFileSync(new URL("../browser-bridge/extension/background.js", import.meta.url), "utf8")
  .replace('import { createControlSession } from "./control-session.mjs";', "");

function fixture({ width = 1920, height = 1080, dpr = 2, zoom = 1, moving = false, hidden = false, fail = "", slow = false, stall = "", minimized = false } = {}) {
  const shots = [], commands = [], expressions = [];
  const listener = { addListener() {} };
  const store = { async get() { return {}; }, async set() {} };
  const chrome = {
    storage: { session: store, local: store },
    debugger: {
      onDetach: listener, async detach() {},
      async attach() {
        if (stall === "attach") { stall = ""; await new Promise(() => {}); }
      },
      sendCommand({ tabId }, method, args, done) {
        assert.equal(tabId, 42);
        commands.push(method);
        if (method === "Runtime.evaluate") expressions.push(args.expression);
        if (method === "Runtime.evaluate" && args.expression === "document.hidden") return done({ result: { value: minimized } });
        if (stall === method) { stall = ""; return; }
        if (method === fail && method !== "Page.captureScreenshot") throw new Error("test failure " + method);
        if (method === "Page.startScreencast") {
          assert.equal(args.maxWidth, 1);
          assert.equal(args.maxHeight, 1);
          return done({});
        }
        if (method === "Page.stopScreencast") return done({});
        if (method === "Page.getLayoutMetrics") return done({ cssVisualViewport: {
          scale: 1, zoom, pageX: 99, pageY: moving && shots.length ? 100 : 50, clientWidth: width, clientHeight: height,
        } });
        if (method === "Runtime.evaluate") return done({ result: {
          value: args.expression === "window.devicePixelRatio" ? dpr : [width, height, dpr],
        } });
        assert.equal(method, "Page.captureScreenshot");
        shots.push(JSON.parse(JSON.stringify(args)));
        const finish = () => {
          if (fail === method) chrome.runtime.lastError = { message: "test failure" };
          done({ data: "fixture" });
          delete chrome.runtime.lastError;
        };
        if (slow) setTimeout(finish, 160);
        else finish();
      },
    },
    tabs: { async get(id) { return { id, active: !hidden, status: "complete" }; } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    runtime: { id: "test", onInstalled: listener, onStartup: listener, onMessage: listener },
    alarms: { create() {}, onAlarm: listener },
  };
  const ctx = vm.createContext({ chrome, crypto, createControlSession, WebSocket: { OPEN: 1 },
    setInterval() {}, setTimeout: (fn, ms) => setTimeout(fn, ms >= 8000 ? 500 : ms), clearTimeout });
  vm.runInContext(source + "\n;globalThis.api={execute,control};", ctx);
  return { ...ctx.api, shots, commands, expressions };
}

test("a slow capture on a visible tab needs no screencast", async () => {
  const { execute, control, commands } = fixture({ slow: true });
  try {
    await execute("screenshot", { tabId: 42 });
    assert.equal(commands.filter(c => c === "Page.captureScreenshot").length, 1);
    assert.ok(!commands.some(c => c.includes("Screencast")));
  } finally { await control.end(); }
});

test("an active tab in a minimized window can need a compositor update", async () => {
  const { execute, control, commands } = fixture({ slow: true, minimized: true });
  try {
    await execute("wake", { tabId: 42 });
    assert.deepEqual(commands.slice(-4), ["Page.captureScreenshot", "Runtime.evaluate", "Page.startScreencast", "Page.stopScreencast"]);
  } finally { await control.end(); }
});

test("a hung capture or evaluation drops stale work and releases the session", { timeout: 6000 }, async () => {
  for (const stall of ["attach", "Page.captureScreenshot", "Page.startScreencast", "Page.stopScreencast", "Runtime.evaluate"]) {
    const { execute, control, expressions } = fixture({ slow: true, minimized: true, stall });
    try {
      const op = stall === "Runtime.evaluate" ? "evaluate" : "wake";
      const first = execute(op, { tabId: 42, expression: "void 0" });
      const queued = execute("evaluate", { tabId: 42, expression: "mustNotRun()" });
      const results = await Promise.allSettled([first, queued]);
      assert.match(results[0].reason.message, /timed out/);
      assert.match(results[1].reason.message, /ended|expired/);
      assert.ok(!expressions.includes("mustNotRun()"));
      assert.equal((await control.status()).attachedTabId, null);
      assert.deepEqual(await execute("evaluate", { tabId: 42, expression: "readOnly()" }), [1920, 1080, 2]);
    } finally { await control.end(); }
  }
});

test("wake requires a target, captures a tiny JPEG and discards it", async () => {
  const { execute, control, shots } = fixture();
  try {
    await assert.rejects(execute("wake", {}), /tabId/);
    assert.equal(shots.length, 0);
    const result = await execute("wake", { tabId: 42 });
    assert.equal(result.discarded, true);
    assert.equal(result.captured, true);
    assert.equal("base64" in result, false);
    assert.deepEqual(shots, [{ format: "jpeg", quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale: 0.5 } }]);
  } finally { await control.end(); }
});

test("scale the entire scrolled viewport, preserve original, fall back on uncertain edges", async () => {
  for (const [options, scale] of [
    [{}, 0.5], [{ width: 3840, height: 1600, dpr: 1 }, 0.5],
    [{ zoom: 1.25 }, null], [{ width: 1440, height: 2560, dpr: 1 }, null],
    [{ width: 1280, height: 720, dpr: 1 }, null], [{ moving: true }, null],
  ]) {
    const { execute, control, shots } = fixture(options);
    try {
      await execute("screenshot", { tabId: 42 });
      if (scale) assert.deepEqual(shots.at(-1).clip, {
        x: 99, y: 50, width: options.width ?? 1920, height: options.height ?? 1080, scale,
      });
      else assert.deepEqual(shots.at(-1), { format: "png" });
      assert.equal(shots.length, options.moving ? 2 : 1);
      await execute("screenshot", { tabId: 42, resolution: "original" });
      assert.deepEqual(shots.at(-1), { format: "png" });
    } finally { await control.end(); }
  }
});

test("worker resizes all four corners of an odd-sized native image", async () => {
  const width = 3841, height = 19;
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    png.data.set([x < 5 ? 255 : 0, x >= width - 5 ? 255 : 0, y < 5 ? 255 : 0, 255], i);
  }
  const worker = new Worker(new URL("../dist/tools/browserPngWorker.js", import.meta.url), {
    workerData: { width, height, base64: PNG.sync.write(png).toString("base64") },
  });
  const [image] = await once(worker, "message");
  const out = PNG.sync.read(Buffer.from(image, "base64"));
  assert.deepEqual([out.width, out.height], [1920, 9]);
  const pixel = i => Array.from(out.data.subarray(i * 4, i * 4 + 4));
  assert.deepEqual(pixel(0), [255, 0, 255, 255]);
  assert.deepEqual(pixel(1919), [0, 255, 255, 255]);
  assert.deepEqual(pixel(1920 * 8), [255, 0, 0, 255]);
  assert.deepEqual(pixel(1920 * 9 - 1), [0, 255, 0, 255]);
});

test("hidden captures isolate compositor updates and release them even on error", async () => {
  for (const op of ["wake", "screenshot"]) {
    for (const fail of ["", "Page.captureScreenshot", "Page.startScreencast", "Page.stopScreencast"]) {
      const { execute, control, commands } = fixture({ hidden: true, fail, slow: true });
      try {
        const task = execute(op, { tabId: 42 });
        if (fail) await assert.rejects(task, /test failure/);
        else await task;
        assert.deepEqual(commands.filter(c => /Screencast|captureScreenshot/.test(c)),
          fail === "Page.startScreencast" ? ["Page.captureScreenshot", "Page.startScreencast"] :
            ["Page.captureScreenshot", "Page.startScreencast", "Page.stopScreencast"]);
      } finally { await control.end(); }
    }
    const { execute, control, commands } = fixture({ hidden: true });
    try {
      await execute(op, { tabId: 42 });
      assert.ok(!commands.some(c => c.includes("Screencast")));
    } finally { await control.end(); }
  }
});
