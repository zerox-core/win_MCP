import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

test("panel distinguishes bundled, loaded and legacy profiles in an isolated slot", async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "winmcp-browser-panel-")));
  const slot = path.join(root, "slot");
  const data = path.join(root, "data");
  const extensionDir = path.join(data, "browser-bridge", "extension");
  const bundled = path.join(slot, "browser-bridge", "extension");
  const panel = path.join(slot, "panel");
  const profiles = [
    { profile: "A", version: "0.2.0", attachedTabId: 9, controlPaused: false, unrelated: "not-visible" },
    { profile: "B", version: "0.1.0", controlPaused: true },
    { profile: "<C>" },
  ];
  const bridge = http.createServer((req, res) => {
    assert.equal(req.url, "/health");
    assert.equal(req.headers.authorization, undefined);
    res.end(JSON.stringify({ ok: true, service: "winmcp-browser-bridge", profiles }));
  });
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    bridge.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await cp(path.join(import.meta.dirname, "../panel"), panel, { recursive: true });
  for (const dir of [extensionDir, bundled]) await mkdir(dir, { recursive: true });
  await writeFile(path.join(bundled, "manifest.json"), JSON.stringify({ version: "0.2.0" }));
  await writeFile(path.join(extensionDir, "manifest.json"), JSON.stringify({ version: "0.1.0" }));
  bridge.listen(0, "127.0.0.1");
  await once(bridge, "listening");
  const reserve = http.createServer().listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  child = spawn(process.execPath, [path.join(panel, "server.mjs")], {
    cwd: data, windowsHide: true, stdio: ["ignore", "pipe", "inherit"],
    env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: data, WINMCP_DATA_ROOT: data,
      BROWSER_BRIDGE_TOKEN: "not-visible", BROWSER_BRIDGE_PORT: String(bridge.address().port),
      PANEL_PORT: String(port), PANEL_MCP_PORT: "0", PANEL_AUTH_PORT: "0",
      PANEL_BRIDGE_PORT: "0", PANEL_TUNNEL_METRICS_PORT: "0" }
  });
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const base = "http://127.0.0.1:" + port;
  const state = await (await fetch(base + "/api/state")).json();
  const bb = state.browserBridge;
  assert.equal(bb.extensionDir, extensionDir);
  assert.equal(bb.serverDir, path.join(slot, "browser-bridge", "server"));
  assert.equal(bb.bundledVersion, "0.2.0");
  assert.equal(bb.connectedCount, 3);
  assert.equal(bb.reloadRequired, true);
  assert.deepEqual(bb.profiles.map(p => p.versionMatch), [true, false, null]);
  assert.doesNotMatch(JSON.stringify(bb), /not-visible/);
  assert.equal((await fetch(base + "/api/browser/open-extension")).status, 404);
  assert.equal((await fetch(base + "/api/browser/open-extension", {
    method: "POST", headers: { origin: "https://example.org", "content-type": "application/json" }, body: "{}"
  })).status, 403);

  const js = await readFile(path.join(panel, "public/app.js"), "utf8");
  const extract = name => {
    const start = js.indexOf("function " + name + "(");
    assert.ok(start >= 0);
    return js.slice(start, js.indexOf("\n}", start) + 2);
  };
  const host = {};
  const render = vm.runInNewContext(extract("escapeHtml") + "\n" + extract("renderBrowserBridge") + "\nrenderBrowserBridge", {
    el: id => id === "browser-bridge-body" ? host : null, dashboard: { icon: () => "" }
  });
  render(state);
  for (const label of ["版本一致", "版本不一致，请重新加载", "未上报版本", "已暂停", "控制中", "&lt;C&gt;", "打开插件目录"]) {
    assert.ok(host.innerHTML.includes(label), label);
  }
  assert.ok(!host.innerHTML.includes("<C>"));
});
