import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { authorizeOwnerToolCall } from "../security/toolAccess.js";
import { runTool } from "./registry.js";
import { toolError, toolJson } from "./results.js";
import { resolvePathsGuardAndAuthorize } from "./helpers.js";
import { buildPreviewUrl, storePreviewMedia } from "./mediaPreview.js";

export interface BrowserBridgeSettings {
  port: number;
  tokenFile: string;
  tokenEnv?: string;
  timeoutMs: number;
  autoStart?: boolean;
  bridgeScriptPath?: string;
}

const DEFAULT_BRIDGE_PORT = 9334;
const DEFAULT_BRIDGE_TIMEOUT_MS = 45_000;

export function resolveBrowserBridgeSettings(env: NodeJS.ProcessEnv = process.env): BrowserBridgeSettings {
  const rawPort = Number(env.BROWSER_BRIDGE_PORT ?? DEFAULT_BRIDGE_PORT);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65_536 ? rawPort : DEFAULT_BRIDGE_PORT;

  const rawTimeout = Number(env.BROWSER_BRIDGE_TIMEOUT_MS ?? DEFAULT_BRIDGE_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_BRIDGE_TIMEOUT_MS;

  const dataRoot = env.WINMCP_DATA_ROOT || process.cwd();
  const tokenFile = path.resolve(dataRoot, env.BROWSER_BRIDGE_TOKEN_FILE?.trim() || "browser-bridge/server/bridge-token.txt");
  const scriptCandidate = path.resolve(process.cwd(), "browser-bridge", "server", "bridge-server.mjs");
  return {
    port,
    tokenFile,
    tokenEnv: env.BROWSER_BRIDGE_TOKEN?.trim() || undefined,
    timeoutMs,
    autoStart: env.BROWSER_BRIDGE_AUTO_START !== "0",
    bridgeScriptPath: fs.existsSync(scriptCandidate) ? scriptCandidate : undefined,
  };
}

async function tryAutoStartBridge(settings: BrowserBridgeSettings): Promise<boolean> {
  if (settings.autoStart === false || !settings.bridgeScriptPath || !fs.existsSync(settings.bridgeScriptPath)) {
    return false;
  }
  try {
    const child = spawn(process.execPath, [settings.bridgeScriptPath], {
      cwd: path.dirname(settings.bridgeScriptPath),
      env: { ...process.env, BRIDGE_PORT: String(settings.port), BROWSER_BRIDGE_TOKEN_FILE: settings.tokenFile },
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    child.unref();
  } catch {
    return false;
  }
  for (let i = 0; i < 10; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const res = await fetch(`http://127.0.0.1:${settings.port}/health`);
      if (res.ok) return true;
    } catch {
      // waiting for server listen
    }
  }
  return false;
}

function readBridgeToken(settings: BrowserBridgeSettings): string {
  if (settings.tokenEnv) return settings.tokenEnv;
  try {
    const token = fs.readFileSync(settings.tokenFile, "utf8").trim();
    if (!token) throw new Error("token file is empty");
    return token;
  } catch (error) {
    throw new Error(
      `Cannot read browser bridge token at ${settings.tokenFile}: ${(error as Error).message}. ` +
        "Start the browser bridge server once so it generates bridge-token.txt, and connect the Chrome extension.",
    );
  }
}

export async function callBrowserBridge(
  settings: BrowserBridgeSettings,
  request: { kind: "profiles" } | { kind: "exec"; op: string; args?: Record<string, unknown>; profile?: string },
  signal?: AbortSignal,
  allowAutoStart = true,
): Promise<unknown> {
  const token = readBridgeToken(settings);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), settings.timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  const baseUrl = `http://127.0.0.1:${settings.port}`;
  try {
    const response =
      request.kind === "profiles"
        ? await fetch(`${baseUrl}/profiles`, {
            method: "GET",
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          })
        : await fetch(`${baseUrl}/exec`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              op: request.op,
              args: request.args ?? {},
              ...(request.profile ? { profile: request.profile } : {}),
            }),
            signal: controller.signal,
          });

    const payload = (await response.json().catch(() => ({}))) as { error?: string; data?: unknown };
    if (!response.ok) {
      throw new Error(payload.error || `Browser bridge returned HTTP ${response.status}`);
    }
    return request.kind === "profiles" ? payload : payload.data;
  } catch (error) {
    const err = error as Error & { cause?: { code?: string } };
    if (err.name === "AbortError") {
      throw new Error(`Browser bridge did not respond within ${settings.timeoutMs}ms.`);
    }
    if (err.cause?.code === "ECONNREFUSED" || /fetch failed/i.test(err.message)) {
      if (allowAutoStart && (await tryAutoStartBridge(settings))) {
        return callBrowserBridge(settings, request, signal, false);
      }
      throw new Error(
        `Browser bridge is not reachable on 127.0.0.1:${settings.port}. ` +
          "Start it with: powershell -File browser-bridge\\bridge.ps1 -Action Start (and make sure the Chrome extension shows ON).",
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

const BROWSER_ACTIONS = [
  "profiles",
  "status",
  "tabs",
  "activate_tab",
  "navigate",
  "group_tab",
  "ungroup_tab",
  "snapshot",
  "click",
  "type",
  "press",
  "scroll",
  "evaluate",
  "screenshot",
  "wake",
  "detach",
] as const;

const TAB_GROUP_COLORS = [
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
] as const;

export type BrowserControlAction = (typeof BROWSER_ACTIONS)[number];

export interface BrowserControlArgs {
  action: BrowserControlAction;
  profile?: string;
  tabId?: number;
  allWindows?: boolean;
  url?: string;
  newTab?: boolean;
  background?: boolean;
  group?: boolean;
  groupTitle?: string;
  groupColor?: (typeof TAB_GROUP_COLORS)[number];
  collapsed?: boolean;
  maxText?: number;
  maxNodes?: number;
  index?: number;
  selector?: string;
  x?: number;
  y?: number;
  text?: string;
  replace?: boolean;
  submit?: boolean;
  key?: string;
  expression?: string;
  awaitPromise?: boolean;
  savePath?: string;
  resolution?: "1080p" | "original";
}

export async function executeBrowserControl(
  args: BrowserControlArgs,
  ctx: ServerContext,
  settingsOverride?: BrowserBridgeSettings,
) {
  const settings = settingsOverride ?? resolveBrowserBridgeSettings();

  if (args.action === "navigate") {
    if (!args.url || !/^https?:\/\//i.test(args.url)) {
      return toolError("INVALID_ARGUMENT", "navigate requires an absolute http(s) url.");
    }
  }
  if (args.action === "activate_tab" && args.tabId === undefined) {
    return toolError("INVALID_ARGUMENT", "activate_tab requires tabId.");
  }
  if (args.action === "type" && args.text === undefined) {
    return toolError("INVALID_ARGUMENT", "type requires text.");
  }
  if (args.action === "press" && !args.key) {
    return toolError("INVALID_ARGUMENT", "press requires key.");
  }
  if (args.action === "evaluate" && !args.expression) {
    return toolError("INVALID_ARGUMENT", "evaluate requires expression.");
  }

  if (args.action === "wake" && (!Number.isSafeInteger(args.tabId) || (args.tabId ?? 0) <= 0 ||
      args.savePath !== undefined || args.resolution !== undefined)) {
    return toolError("INVALID_ARGUMENT", "wake requires a positive tabId and takes no savePath or resolution.");
  }
  let validatedSavePath: string | undefined;
  if (args.action === "screenshot" && args.savePath) {
    const guard = await resolvePathsGuardAndAuthorize(
      "browser_control",
      [{ argName: "savePath", inputPath: args.savePath, operation: "write", scope: "file", access: "write" }],
      args,
      ctx,
    );
    if (!guard.ok) {
      return guard.result ?? toolError("OUTSIDE_ALLOWED_DIRS", guard.error ?? "Invalid savePath.");
    }
    validatedSavePath = guard.paths[0].resolvedPath;
  }

  return runTool(
    {
      name: "browser_control",
      concurrency: "default",
      subject: { kind: "path", key: args.action, display: `browser:${args.action}` },
    },
    async () => {
      try {
        if (args.action === "profiles") {
          const data = await callBrowserBridge(settings, { kind: "profiles" }, ctx.mcpReq.signal);
          return toolJson({ ok: true, action: "profiles", data });
        }

        const withTab = (extra: Record<string, unknown> = {}) => ({
          ...extra,
          ...(args.tabId !== undefined ? { tabId: args.tabId } : {}),
        });

        let op: string = args.action;
        let opArgs: Record<string, unknown> = {};

        switch (args.action) {
          case "status":
            opArgs = {};
            break;
          case "tabs":
            opArgs = { allWindows: Boolean(args.allWindows) };
            break;
          case "activate_tab":
            op = "activateTab";
            opArgs = { tabId: args.tabId };
            break;
          case "navigate":
            opArgs = withTab({
              url: args.url,
              ...(args.newTab !== undefined ? { newTab: Boolean(args.newTab) } : {}),
              ...(args.background !== undefined ? { background: Boolean(args.background) } : {}),
              ...(args.group !== undefined ? { group: Boolean(args.group) } : {}),
              ...(args.groupTitle ? { groupTitle: args.groupTitle } : {}),
              ...(args.groupColor ? { groupColor: args.groupColor } : {}),
            });
            break;
          case "group_tab":
            op = "groupTab";
            opArgs = withTab({
              ...(args.groupTitle ? { title: args.groupTitle } : {}),
              ...(args.groupColor ? { color: args.groupColor } : {}),
              ...(args.collapsed !== undefined ? { collapsed: Boolean(args.collapsed) } : {}),
            });
            break;
          case "ungroup_tab":
            op = "ungroupTab";
            opArgs = withTab({});
            break;
          case "snapshot":
            opArgs = withTab({
              ...(args.maxText !== undefined ? { maxText: args.maxText } : {}),
              ...(args.maxNodes !== undefined ? { maxNodes: args.maxNodes } : {}),
            });
            break;
          case "click":
            opArgs = withTab({
              ...(args.index !== undefined ? { index: args.index } : {}),
              ...(args.selector !== undefined ? { selector: args.selector } : {}),
              ...(args.x !== undefined ? { x: args.x } : {}),
              ...(args.y !== undefined ? { y: args.y } : {}),
            });
            break;
          case "type":
            opArgs = withTab({
              text: args.text ?? "",
              ...(args.index !== undefined ? { index: args.index } : {}),
              ...(args.selector !== undefined ? { selector: args.selector } : {}),
              replace: args.replace === undefined ? true : Boolean(args.replace),
              submit: Boolean(args.submit),
            });
            break;
          case "press":
            opArgs = withTab({ key: args.key });
            break;
          case "scroll":
            opArgs = withTab({
              y: args.y ?? 600,
              x: args.x ?? 0,
            });
            break;
          case "evaluate":
            opArgs = withTab({
              expression: args.expression,
              awaitPromise: Boolean(args.awaitPromise),
            });
            break;
          case "wake":
            opArgs = withTab({});
            break;
          case "screenshot":
            opArgs = withTab({ resolution: args.resolution ?? "1080p" });
            break;
          case "detach":
            opArgs = withTab({});
            break;
        }

        const data = await callBrowserBridge(
          settings,
          { kind: "exec", op, args: opArgs, profile: args.profile },
          ctx.mcpReq.signal,
        );

        if (args.action === "screenshot" && data && typeof data === "object" && "base64" in data) {
          const shot = data as { base64: string; url?: string; tabId?: number; dimensions?: unknown };
          const bytes = Buffer.from(shot.base64, "base64");
          const preview = storePreviewMedia(bytes, "image/png");
          const previewUrl = buildPreviewUrl(preview.path);
          if (validatedSavePath) {
            fs.mkdirSync(path.dirname(validatedSavePath), { recursive: true });
            fs.writeFileSync(validatedSavePath, bytes);
            return toolJson({
              ok: true,
              action: "screenshot",
              savedPath: validatedSavePath,
              dimensions: shot.dimensions,
              previewUrl,
              previewExpiresInSec: preview.expiresInSec,
              bytes: bytes.length,
              url: shot.url,
              tabId: shot.tabId,
            });
          }
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  ok: true,
                  action: "screenshot",
                  dimensions: shot.dimensions,
                  previewUrl,
                  previewExpiresInSec: preview.expiresInSec,
                  bytes: bytes.length,
                  url: shot.url,
                  tabId: shot.tabId,
                }),
              },
              {
                type: "image" as const,
                data: shot.base64,
                mimeType: "image/png",
              },
            ],
          };
        }

        return toolJson({ ok: true, action: args.action, data });
      } catch (error) {
        return toolError("BROWSER_BRIDGE_ERROR", (error as Error).message);
      }
    },
  );
}

export function registerBrowserControlTool(server: McpServer): void {
  server.registerTool(
    "browser_control",
    {
      description:
        "Owner-only live Chrome control via WinMCP Browser Bridge (127.0.0.1:9334). " +
        "Call 'profiles'/'tabs' first, then pass tabId (and profile if multiple). " +
        "Control stays attached across steps. Call detach on the same profile when the task finishes or before handing control back. If the user cancels, stop. " +
        "navigate without tabId always opens a new background tab in the 'WinMCP' group (never overwrites the current tab); pass tabId to reuse a tab, or background=false to focus it. " +
        "wake requires tabId: request one tiny compositor frame, no image, no proof of connectivity. " +
        "screenshot fits the entire visible viewport within 1920x1080; resolution=original for native pixels. Click coordinates are viewport CSS pixels. " +
        "screenshot returns a 5-min previewUrl you can include as a clickable link in chat.",
      inputSchema: {
        action: z.enum(BROWSER_ACTIONS),
        profile: z.string().min(1).max(128).optional().describe("Profile label from 'profiles'."),
        tabId: z.number().int().optional().describe("Target tab ID from 'tabs'."),
        allWindows: z.boolean().optional().describe("tabs: all windows."),
        url: z.string().max(4096).optional().describe("navigate: http(s) URL."),
        newTab: z.boolean().optional().describe("navigate: open a new tab."),
        background: z.boolean().optional().describe("navigate(newTab): keep tab in background."),
        group: z.boolean().optional().describe("navigate: auto-add to WinMCP tab group (default true)."),
        groupTitle: z.string().min(1).max(64).optional().describe("Tab group title (default 'WinMCP')."),
        groupColor: z.enum(TAB_GROUP_COLORS).optional().describe("Tab group color (default 'cyan')."),
        collapsed: z.boolean().optional().describe("group_tab: collapse/expand group."),
        maxText: z.number().int().positive().max(100_000).optional().describe("snapshot: max text chars."),
        maxNodes: z.number().int().positive().max(1_000).optional().describe("snapshot: max nodes."),
        index: z.number().int().min(0).optional().describe("click/type: snapshot element index."),
        selector: z.string().max(1024).optional().describe("click/type: CSS selector."),
        x: z.number().optional().describe("click x or scroll deltaX."),
        y: z.number().optional().describe("click y or scroll deltaY (default 600)."),
        text: z.string().max(32_768).optional().describe("type: text."),
        replace: z.boolean().optional().describe("type: clear first (default true)."),
        submit: z.boolean().optional().describe("type: press Enter."),
        key: z.string().min(1).max(64).optional().describe("press: key name."),
        expression: z.string().max(32_768).optional().describe("evaluate: JS expression."),
        awaitPromise: z.boolean().optional().describe("evaluate: await Promise."),
        resolution: z.enum(["1080p", "original"]).optional().describe("screenshot: fit within 1920x1080 without cropping or upscaling (default), or original."),
        savePath: z.string().max(4096).optional().describe("screenshot: optional PNG output path."),
      },
    },
    async (args, ctx) => {
      const accessError = authorizeOwnerToolCall("browser_control", args);
      if (accessError) return accessError;
      return executeBrowserControl(args, ctx);
    },
  );
}
