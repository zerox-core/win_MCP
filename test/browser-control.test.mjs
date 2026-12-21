import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AUTH_MODE = "pin";
process.env.AUTH_PIN = "test-pin-12345678";
process.env.APPROVAL_STATE_SECRET = "00112233445566778899aabbccddeeff";

const { executeBrowserControl } = await import("../dist/tools/browserControl.js");

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("browser_control talks to local browser-bridge HTTP endpoints and returns inline screenshot", async () => {
  const received = [];
  const token = "test-bridge-token-abcdef";
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    if (req.method === "GET" && req.url === "/profiles") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ profiles: ["profile-test"] }));
      return;
    }
    if (req.method === "POST" && req.url === "/exec") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      received.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body.op === "screenshot") {
        res.end(JSON.stringify({ data: { base64: TINY_PNG_B64, url: "https://example.com", tabId: 42 } }));
        return;
      }
      res.end(JSON.stringify({ data: { ok: true, echo: body } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const settings = { port, tokenFile: "", tokenEnv: token, timeoutMs: 5_000 };
  const fakeCtx = { mcpReq: { signal: new AbortController().signal } };

  try {
    const prof = await executeBrowserControl({ action: "profiles" }, fakeCtx, settings);
    const profJson = JSON.parse(prof.content[0].text);
    assert.equal(profJson.ok, true);
    assert.deepEqual(profJson.data.profiles, ["profile-test"]);

    const nav = await executeBrowserControl(
      { action: "navigate", url: "https://example.com", tabId: 42, profile: "profile-test" },
      fakeCtx,
      settings,
    );
    const navJson = JSON.parse(nav.content[0].text);
    assert.equal(navJson.ok, true);
    assert.equal(received[0].op, "navigate");
    assert.equal(received[0].args.tabId, 42);
    assert.equal(received[0].profile, "profile-test");

    const shot = await executeBrowserControl({ action: "screenshot", tabId: 42 }, fakeCtx, settings);
    assert.equal(shot.content.length, 2);
    assert.equal(shot.content[1].type, "image");
    assert.equal(shot.content[1].mimeType, "image/png");
    assert.equal(shot.content[1].data, TINY_PNG_B64);
    assert.deepEqual(received.at(-1).args, { tabId: 42, resolution: "1080p" });
    await executeBrowserControl({ action: "screenshot", tabId: 42, resolution: "original" }, fakeCtx, settings);
    assert.equal(received.at(-1).args.resolution, "original");
    const wake = await executeBrowserControl({ action: "wake", tabId: 42 }, fakeCtx, settings);
    assert.equal(received.at(-1).op, "wake");
    assert.deepEqual(received.at(-1).args, { tabId: 42 });
    assert.equal(wake.content.some(c => c.type === "image"), false);
    const count = received.length;
    for (const args of [{}, { tabId: 0 }, { tabId: 42, savePath: "invalid" }, { tabId: 42, resolution: "original" }]) {
      assert.equal((await executeBrowserControl({ action: "wake", ...args }, fakeCtx, settings)).isError, true);
    }
    assert.equal(received.length, count);

    // Invalid navigate URL rejected cleanly
    const badNav = await executeBrowserControl({ action: "navigate", url: "chrome://settings" }, fakeCtx, settings);
    assert.equal(badNav.isError, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("browser_control returns readable error when bridge is unreachable", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-test-"));
  const tokenFile = path.join(tmpDir, "bridge-token.txt");
  fs.writeFileSync(tokenFile, "dummy-token", "utf8");
  const fakeCtx = { mcpReq: { signal: new AbortController().signal } };

  try {
    const res = await executeBrowserControl(
      { action: "status" },
      fakeCtx,
      { port: 1, tokenFile, timeoutMs: 2_000 },
    );
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /BROWSER_BRIDGE_ERROR/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
