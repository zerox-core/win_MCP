import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import net from "node:net";
import crypto from "node:crypto";
import path from "node:path";

const SERVER_PATH = path.resolve("browser-bridge/server/bridge-server.mjs");

function makeMaskedFrame(fin, opcode, buf) {
  const mask = crypto.randomBytes(4);
  const len = buf.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.alloc(2);
    hdr[1] = 0x80 | len;
  } else if (len < 65536) {
    hdr = Buffer.alloc(4);
    hdr[1] = 0x80 | 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[1] = 0x80 | 127;
    hdr.writeUInt32BE(0, 2);
    hdr.writeUInt32BE(len, 6);
  }
  hdr[0] = (fin ? 0x80 : 0x00) | opcode;
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = buf[i] ^ mask[i % 4];
  return Buffer.concat([hdr, mask, masked]);
}

async function dialWs(port, token) {
  const sock = net.connect(port, "127.0.0.1");
  await new Promise((res, rej) => {
    sock.once("connect", res);
    sock.once("error", rej);
  });
  const key = crypto.randomBytes(16).toString("base64");
  sock.write(
    `GET /?token=${token} HTTP/1.1\r\n` +
      `Host: 127.0.0.1\r\n` +
      `Upgrade: websocket\r\n` +
      `Connection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\n` +
      `Sec-WebSocket-Version: 13\r\n\r\n`,
  );
  await new Promise((res) => sock.once("data", res));
  return sock;
}

test("bridge-server filters unidentified unknown sockets and reassembles fragmented screenshot frames", async () => {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const root = mkdtempSync(path.join(tmpdir(), "winmcp-bridge-"));
  const token = "test-frag-token-123456";
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      WINMCP_DATA_ROOT: root,
      BRIDGE_PORT: String(port),
      BRIDGE_TOKEN: token,
      BRIDGE_SKIP_AUTO_CONFIG: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    // Wait until /health responds
    let ready = false;
    for (let i = 0; i < 20; i += 1) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`);
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ready, true, "bridge-server should start and answer /health");

    // 1. Unidentified socket must NOT appear as "unknown"
    const ghost = await dialWs(port, token);
    await new Promise((r) => setTimeout(r, 150));
    const p1 = await (
      await fetch(`http://127.0.0.1:${port}/profiles`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    assert.equal(p1.profiles.length, 0, "unidentified socket must not pollute /profiles");

    // 2. Identified socket sending 300KB fragmented screenshot result across 4 frames
    const ext = await dialWs(port, token);
    ext.write(
      makeMaskedFrame(
        true,
        0x1,
        Buffer.from(
          JSON.stringify({
            type: "hello",
            profile: "profile-frag-test",
            tabId: 1,
            url: "https://example.com",
          }),
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 150));

    const legacy = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(legacy.profiles[0].version, null);
    assert.equal(legacy.profiles[0].controlPaused, null);
    assert.equal("url" in legacy.profiles[0], false);

    const bigPayload = "A".repeat(300_000);
    ext.on("data", (d) => {
      const lenByte = d[1] & 0x7f;
      const offset = lenByte < 126 ? 2 : lenByte === 126 ? 4 : 10;
      const msg = JSON.parse(d.subarray(offset).toString("utf8"));
      if (msg.type === "command") {
        const full = Buffer.from(
          JSON.stringify({
            type: "result",
            id: msg.id,
            ok: true,
            data: { base64: bigPayload, tabId: 1, url: "https://example.com" },
          }),
        );
        ext.write(makeMaskedFrame(false, 0x1, full.subarray(0, 80_000)));
        ext.write(makeMaskedFrame(false, 0x0, full.subarray(80_000, 160_000)));
        ext.write(makeMaskedFrame(false, 0x0, full.subarray(160_000, 240_000)));
        ext.write(makeMaskedFrame(true, 0x0, full.subarray(240_000)));
      }
    });

    const execRes = await (
      await fetch(`http://127.0.0.1:${port}/exec`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ op: "screenshot", args: {} }),
      })
    ).json();

    assert.equal(execRes.ok, true);
    assert.equal(execRes.profile, "profile-frag-test");
    assert.equal(execRes.data.base64.length, 300_000);

    // 3. Reconnecting same profile evicts old duplicate
    const ext2 = await dialWs(port, token);
    ext2.write(
      makeMaskedFrame(
        true,
        0x1,
        Buffer.from(
          JSON.stringify({
            type: "hello",
            profile: "profile-frag-test",
            version: "0.2.0", controlPaused: false, attachedTabId: 2,
            tabId: 2,
            url: "https://example.org",
          }),
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 150));
    const p2 = await (
      await fetch(`http://127.0.0.1:${port}/profiles`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    assert.equal(p2.profiles.length, 1);
    assert.equal(p2.profiles[0].tabId, 2);

    assert.equal(p2.profiles[0].version, "0.2.0");
    assert.equal(p2.profiles[0].attachedTabId, 2);
    ext2.write(makeMaskedFrame(true, 0x1, Buffer.from(JSON.stringify({type:"control", controlPaused:true}))));
    await new Promise(resolve => setTimeout(resolve, 150));
    const state = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(state.profiles[0].controlPaused, true);
    assert.equal(state.profiles[0].attachedTabId, null);

    ghost.destroy();
    ext.destroy();
    ext2.destroy();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
    rmSync(root, { recursive:true, force:true });
  }
});

test("six simultaneous PNG reductions finish without replaying browser operations", async () => {
  const { PNG } = await import("pngjs");
  const base64 = PNG.sync.write(new PNG({ width: 2560, height: 1440, fill: true })).toString("base64");
  const root = mkdtempSync(path.join(tmpdir(), "bridge-fit-"));
  const token = crypto.randomBytes(32).toString("hex");
  const listener = net.createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, WINMCP_DATA_ROOT: root, BRIDGE_PORT: String(port), BRIDGE_TOKEN: token, BRIDGE_SKIP_AUTO_CONFIG: "1" },
    stdio: "ignore", windowsHide: true,
  });
  const url = "http://127.0.0.1:" + port;
  const peers = [];
  const responses = [];
  try {
    for (let i = 0; i < 100; i++) {
      if (await fetch(url + "/health").then(r => r.ok).catch(() => false)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    for (let i = 0; i < 6; i++) {
      const ws = await dialWs(port, token);
      peers.push(ws);
      const send = value => ws.write(makeMaskedFrame(true, 1, Buffer.from(JSON.stringify(value))));
      let pending = Buffer.alloc(0);
      ws.on("data", chunk => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 2) {
          const marker = pending[1] & 127;
          const offset = marker < 126 ? 2 : marker === 126 ? 4 : 10;
          if (pending.length < offset) return;
          const size = marker < 126 ? marker : pending.readUIntBE(offset === 4 ? 2 : 6, offset === 4 ? 2 : 4);
          if (pending.length < offset + size) return;
          const frame = pending.subarray(0, offset + size);
          pending = pending.subarray(frame.length);
          if ((frame[0] & 15) !== 1) continue;
          const msg = JSON.parse(frame.subarray(offset).toString("utf8"));
          if (msg.type !== "command") continue;
          responses.push(() => send({ type: "result", id: msg.id, ok: true, data: { base64, tabId: i + 1 } }));
          if (responses.length === 6) responses.forEach(reply => reply());
        }
      });
      send({ type: "hello", profile: "fit-" + i, version: "0.2.2" });
    }
    const health = async () => (await (await fetch(url + "/profiles", { headers: { authorization: "Bearer " + token } })).json()).profiles;
    for (let i = 0; i < 100 && (await health()).length < 6; i++) await new Promise(resolve => setTimeout(resolve, 20));
    const replies = await Promise.all(peers.map(async (_, i) => (await fetch(url + "/exec", {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ profile: "fit-" + i, op: "screenshot", args: { tabId: i + 1 }, timeoutMs: 5000 }),
    })).json()));
    assert.equal(responses.length, 6);
    for (const [i, r] of replies.entries()) {
      assert.equal(r.ok, true, r.error);
      assert.equal(r.data.tabId, i + 1);
      assert.equal(r.data.dimensions.width, 1920);
      assert.equal(r.data.dimensions.height, 1080);
    }
    assert.ok((await health()).every(p => p.pending === 0));
  } finally {
    for (const peer of peers) peer.destroy();
    if (child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
