import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
  const port = 19334;
  const token = "test-frag-token-123456";
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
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

    ghost.destroy();
    ext.destroy();
    ext2.destroy();
  } finally {
    child.kill();
  }
});
