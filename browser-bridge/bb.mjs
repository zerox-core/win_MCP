#!/usr/bin/env node
/**
 * Small CLI over the browser bridge, so a shell or an agent can drive Chrome
 * without hand-building HTTP requests.
 *
 * Usage:
 *   node bb.mjs status
 *   node bb.mjs profiles
 *   node bb.mjs snapshot
 *   node bb.mjs navigate https://example.com
 *   node bb.mjs click --index 3
 *   node bb.mjs click --selector "#submit"
 *   node bb.mjs type --index 1 --text "hello" --submit
 *   node bb.mjs press Enter
 *   node bb.mjs eval "document.title"
 *   node bb.mjs screenshot --out shot.png
 *   node bb.mjs screenshot --tab 42 --resolution original --out native.png
 *   node bb.mjs wake --tab 42
 *   node bb.mjs detach
 *
 * Options shared by every command:
 *   --profile <name>   target a specific connected profile when several are up
 *   --port <n>         bridge port (default 9334)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_FILE = path.resolve(process.env.WINMCP_DATA_ROOT || path.dirname(HERE), process.env.BROWSER_BRIDGE_TOKEN_FILE || "browser-bridge/server/bridge-token.txt");

function readToken() {
  if (process.env.BROWSER_BRIDGE_TOKEN) return process.env.BROWSER_BRIDGE_TOKEN;
  if (process.env.BRIDGE_TOKEN) return process.env.BRIDGE_TOKEN;
  try {
    return fs.readFileSync(TOKEN_FILE, "utf8").trim();
  } catch {
    console.error(`no token: start the bridge once so it writes ${TOKEN_FILE}`);
    process.exit(2);
  }
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

const [command, ...rest] = process.argv.slice(2);
if (!command) {
  console.error("usage: node bb.mjs <status|profiles|snapshot|navigate|click|type|press|scroll|eval|screenshot|wake|detach>");
  process.exit(2);
}

const { positional, flags } = parseArgs(rest);
const port = Number(flags.port || process.env.BROWSER_BRIDGE_PORT || process.env.BRIDGE_PORT) || 9334;
const base = `http://127.0.0.1:${port}`;
const token = readToken();
const auth = { Authorization: `Bearer ${token}` };

async function exec(op, args) {
  // A tab id is honoured by every tab-scoped operation. Without one the
  // extension acts on whichever tab is active at that moment, which is fragile:
  // the user switching tabs mid-task silently retargets the work (observed:
  // reading X returned a Gemini page). Pass --tab whenever more than one tab
  // matters, or take the id from `bb.mjs tabs`.
  const withTab = flags.tab !== undefined ? { ...args, tabId: Number(flags.tab) } : args;
  const response = await fetch(`${base}/exec`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ op, args: withTab, profile: flags.profile }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload.data;
}

function print(value) {
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

try {
  switch (command) {
    case "profiles": {
      const response = await fetch(`${base}/profiles`, { headers: auth });
      print(await response.json());
      break;
    }
    case "status":
      print(await exec("status"));
      break;
    case "tabs":
      print(await exec("tabs", { allWindows: Boolean(flags.all) }));
      break;
    case "snapshot": {
      const data = await exec("snapshot", {
        maxText: flags.maxText ? Number(flags.maxText) : undefined,
        maxNodes: flags.maxNodes ? Number(flags.maxNodes) : undefined,
      });
      console.log(`URL:   ${data.url}`);
      console.log(`TITLE: ${data.title}`);
      console.log("\n--- text ---");
      console.log(data.text);
      console.log("\n--- interactive ---");
      for (const node of data.nodes) {
        const bits = [`[${node.i}]`, node.tag];
        if (node.type) bits.push(`type=${node.type}`);
        if (node.label) bits.push(`"${node.label}"`);
        if (node.href) bits.push(`-> ${node.href}`);
        console.log(bits.join(" "));
      }
      break;
    }
    case "navigate":
      print(await exec("navigate", { url: positional[0] }));
      break;
    case "click":
      print(
        await exec("click", {
          index: flags.index !== undefined ? Number(flags.index) : undefined,
          selector: flags.selector,
        }),
      );
      break;
    case "type":
      print(
        await exec("type", {
          index: flags.index !== undefined ? Number(flags.index) : undefined,
          selector: flags.selector,
          text: flags.text ?? positional[0] ?? "",
          replace: flags.replace === undefined ? true : Boolean(flags.replace),
          submit: Boolean(flags.submit),
        }),
      );
      break;
    case "press":
      print(await exec("press", { key: positional[0] }));
      break;
    case "scroll":
      print(await exec("scroll", { y: flags.y ? Number(flags.y) : 600 }));
      break;
    case "eval":
      print(await exec("evaluate", { expression: positional[0], awaitPromise: Boolean(flags.await) }));
      break;
    case "wake":
      if (typeof flags.tab !== "string" || !/^[1-9]\d*$/.test(flags.tab) ||
          flags.out !== undefined || flags.resolution !== undefined)
        throw new Error("wake requires --tab <id> and takes no --out or --resolution");
      print(await exec("wake", {}));
      break;
    case "screenshot": {
      const data = await exec("screenshot", { resolution: flags.resolution ?? "1080p" });
      const out = flags.out || `screenshot-${Date.now()}.png`;
      fs.writeFileSync(out, Buffer.from(data.base64, "base64"));
      console.log(`saved ${out} (${Math.round(Buffer.from(data.base64, "base64").length / 1024)} KB)`);
      break;
    }
    case "detach":
      print(await exec("detach"));
      break;
    default:
      console.error(`unknown command: ${command}`);
      process.exit(2);
  }
} catch (error) {
  console.error(`error: ${error.message}`);
  process.exit(1);
}
