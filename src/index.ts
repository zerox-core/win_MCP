/**
 * win_mcp — Main entry point
 *
 * Streamable HTTP MCP server that exposes local filesystem to Feishu Aily.
 * Uses ngrok for public tunneling (replaces Cloudflare Tunnel).
 *
 * Refactor notes (2026-07):
 *   - Per-request token now flows through AsyncLocalStorage (security/requestContext)
 *     instead of a module-level `currentToken` variable, which previously raced
 *     across concurrent requests and stuck the last value forever.
 *   - Server identity (name / version) is sourced from config.ts — one place
 *     to change.
 */

import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import type { Express, Request, Response } from "express";
import { z } from "zod";

import {
  ALL_PAIRED_CLIENTS_FULL_ACCESS,
  ALLOWED_DIRS,
  APPROVAL_DATA_DIR,
  APPROVAL_TIMEOUT_MS,
  AUTH_ENABLED,
  AUTH_MODE,
  MCP_JSON_LIMIT_BYTES,
  DEV_MAX_BUILDS,
  DEV_MAX_TASKS,
  DEV_TASK_DATA_DIR,
  DEV_TASK_QUEUE_TIMEOUT_MS,
  DIRECTORY_APPROVAL_FALLBACK,
  GIT_COMMAND_POLICY,
  OWNER_CLIENT_IDS,
  OWNER_COMMAND_POLICY,
  setDynamicOwnerClientChecker,
  HOST,
  MCP_ENDPOINT,
  PUBLIC_HOST,
  OWNER_DEFAULT_DIRS,
  PORT,
  SERVER_NAME,
  SERVER_VERSION,
  TEXT_TRANSFER_CHUNK_BYTES,
  TEXT_TRANSFER_DATA_DIR,
  TEXT_TRANSFER_MAX_BYTES,
  TEXT_TRANSFER_MAX_SESSIONS,
  TEXT_TRANSFER_TTL_MS,
  WORKSPACE_CONTEXT_STORE_PATH,
} from "./config.js";
import { registerAuthTool } from "./auth/authTool.js";
import { summary as authSummary } from "./auth/pinAuth.js";
import { authMiddleware, corsPreflight, extractToken, isAuthorizedToken, setClientKeyVerifier } from "./security/auth.js";
import { logger } from "./security/logger.js";
import {
  extractRequestContext,
  hasFullDriveAccess,
  runWithRequestContext,
} from "./security/requestContext.js";
import {
  authorizeToolCall,
  toolAuthorizationMiddleware,
} from "./security/toolAccess.js";
import { approvalStore } from "./security/approvalStore.js";
import { ClientRegistry, PairingCodeRegistry } from "./security/clientPairing.js";
import { registerPairingRoutes } from "./security/pairingRoutes.js";
import { loadOrCreateLocalAdminSecret } from "./security/localAdmin.js";
import { guidePublicHost, isInteractive } from "./security/publicHostGuide.js";
import { approvalStateCodec } from "./security/approvalState.js";
import { cleanupTrash } from "./security/trash.js";
import { directoryGrantStore } from "./security/directoryGrantStore.js";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { DevelopmentTaskCoordinator } from "./development/tasks/coordinator.js";
import { DevelopmentTaskScheduler } from "./development/tasks/scheduler.js";
import { DevelopmentTaskStore } from "./development/tasks/store.js";
import { developmentOwnerKey } from "./development/tasks/ownerKey.js";
import { registerAskUserTool } from "./tools/askUser.js";
import { registerClientAdminTool } from "./tools/clientAdmin.js";
import { registerCommandTool } from "./tools/command.js";
import { backgroundCommandManager, registerCommandTaskTool } from "./tools/commandTasks.js";
import { registerBrowserControlTool } from "./tools/browserControl.js";
import { concurrencySummary } from "./tools/concurrency.js";
import { registerContentSearchTool } from "./tools/contentSearch.js";
import { registerDevelopmentTaskTools } from "./tools/developmentTasks.js";
import {
  createDevelopmentEnvironmentSubsystem,
  registerDevelopmentEnvironmentTools,
} from "./tools/developmentEnvironment.js";
import { registerAndroidDevelopmentTool } from "./tools/androidDevelopment.js";
import { registerNodeDevelopmentTool } from "./tools/nodeDevelopment.js";
import { registerPythonDevelopmentTool } from "./tools/pythonDevelopment.js";
import { registerWindowsDevelopmentTool } from "./tools/windowsDevelopment.js";
import { registerDevelopmentProjectTool } from "./tools/developmentProjects.js";
import { registerLocalWorkflowTools } from "./tools/localWorkflows.js";
import { registerLocalDevServerTool } from "./tools/localDevServer.js";
import { registerStagingAndroidVerifyTool } from "./tools/stagingAndroidVerify.js";
import { registerWorkspaceContextTool } from "./tools/workspaceContext.js";
import { registerRestartTool } from "./tools/restart.js";
import { WorkspaceContextStore } from "./development/workspaces/context.js";
import { ProfileRegistry } from "./android-workflow/profileRegistry.js";
import { exampleappProfile } from "./android-workflow/profiles/exampleapp.js";
import { AndroidProjectProvider } from "./development/android/projectProvider.js";
import { installReviewedGradleWrapper } from "./development/android/wrapperAssets.js";
import { DotnetProjectProvider } from "./development/windows/dotnetProjectProvider.js";
import { NativeProjectProvider } from "./development/windows/nativeProjectProvider.js";
import { ElectronProjectProvider } from "./development/windows/electronProjectProvider.js";
import { ProjectRegistry } from "./development/projects/registry.js";
import { LocalCredentialStore } from "./development/credentials/dpapiStore.js";
import { registerDiffTool } from "./tools/diff.js";
import { registerFilesystemTools } from "./tools/filesystem.js";
import { registerFileArchiveTool } from "./tools/fileArchive.js";
import { registerGitTools } from "./tools/git.js";
import { registerGitWorkflowTool } from "./tools/gitWorkflow.js";
import { registerJavaDevelopmentTool } from "./tools/javaDevelopment.js";
import { registerPatchTool } from "./tools/patch.js";
import { runTool } from "./tools/registry.js";
import { registerTodoTools } from "./tools/todo.js";
import { registerWebFetchTool } from "./tools/webFetch.js";
import { transferHint, registerBinaryArtifactTool } from "./tools/binaryArtifacts.js";
import { BinaryArtifactStore } from "./artifacts/store.js";
import { ArtifactUploadService } from "./artifacts/uploads.js";
import { TextTransferService } from "./textTransfers/service.js";
import { registerTextTransferTool } from "./tools/textTransfer.js";
import { createProfiledRegistrar, resolveToolProfileMode } from "./tools/toolProfile.js";
import { getPreviewMedia } from "./tools/mediaPreview.js";
import { formatLocalCliHint, loadLocalCliRegistry } from "./config/localClis.js";
import { registerExtensions } from "./extensions/loader.js";
import { COMMUNITY_EXTENSIONS } from "./extensions/registry.js";

const BASE_TOOL_NAMES = [
  "ping", "read_file", "write_file", "edit_file", "create_directory",
  "list_directory", "move_file", "search_files", "get_file_info", "file_archive",
  "list_allowed_directories", "auth", "execute_command", "search_content",
  "git_status", "git_diff", "compare_files", "apply_patch", "web_fetch",
  "git_workflow", "java_development",
  "todo_write", "todo_read", "ask_user",
  "get_development_task", "read_development_task_logs", "cancel_development_task",
  "inspect_development_environment", "plan_environment_changes", "apply_environment_plan",
  "android_development",
  "windows_development",
  "node_development",
  "python_development",
  "manage_development_project",
  "transfer_capabilities", "manage_binary_artifact",
  "manage_text_transfer",
  "list_local_workspaces",
  "run_local_workflow",
  "list_development_tasks",
  "staging_android_verify",
  "workspace_context",
  "local_dev_server",
  "manage_clients",
  "command_task",
  "command_task_status",
  "browser_control",
] as const;

// Managed-launch marker: only the isolation launcher (start-test-mcp.mjs) injects it.
// restart_service registers and advertises only on managed instances.
const MANAGED_LAUNCH = process.env["WINMCP_MANAGED_LAUNCH"] === "1";
const TOOL_NAMES = [
  ...BASE_TOOL_NAMES,
  ...(MANAGED_LAUNCH ? ["restart_service"] : []),
  ...COMMUNITY_EXTENSIONS.flatMap(extension => extension.tools.map(tool => tool.name)),
];

const SERVER_INSTRUCTIONS =
  "Local Windows dev MCP. Prefer dedicated tools over execute_command (list_directory/read_file/search_content for files; apply_patch for targeted/multi-file edits; git_status/git_diff for Git; file_archive for recoverable deletes). " +
  "Do not bypass pending/denied approvals via shell. " +
  "For long-running commands or local CLIs/agents, use execute_command(background=true); if status is running, continue polling with command_task_status(action='poll') using the same taskId and latest stdoutCursor/stderrCursor (do not restart a running command; list tasks first if taskId is lost). " +
  "Use node_development for Node checks. For run_local_workflow (one registered recipe) or local_dev_server tasks, use read_development_task_logs. " +
  "Use browser_control (owner-only) for live Chrome control via port 9334. " +
  "On DIRECTORY_APPROVAL_REQUIRED: show directories and 4 choices, wait for owner choice, call auth.directoryApproval, then retry identical tool call. Never suggest editing ALLOWED_DIRS or restarting. " +
  "On GIT_CONFIRMATION_REQUIRED: show request, wait for owner confirmation, then retry with confirmationToken (never reuse/alter/log it). " +
  "When OWNER_COMMAND_POLICY=direct, owner build/test commands run inside authorized roots without a second approval.";

const SOFT_APPROVAL_INSTRUCTIONS =
  "Conversational approval: Always read the current state again before destructive/irreversible actions. Show exact op/args/effects, wait for fresh owner reply, and prefer file_archive for local deletes.";

function buildServerInstructions(): string {
  const mode = resolveToolProfileMode();
  const cliHint = formatLocalCliHint(loadLocalCliRegistry());
  const compactHint =
    mode === "compact"
      ? " Specialized tools (Android/Windows/Python/Java/Node dev, workspaces, workflows, dev servers, text transfers, git_workflow, web_fetch, todo) are available via discover_tools + invoke_tool."
      : "";
  const base = hasFullDriveAccess()
    ? `${SERVER_INSTRUCTIONS} ${SOFT_APPROVAL_INSTRUCTIONS}`
    : SERVER_INSTRUCTIONS;
  return `${base}${transferHint}${cliHint}${compactHint}`;
}

// ---------------------------------------------------------------------------
// Development task subsystem — one coordinator per process
// ---------------------------------------------------------------------------

const developmentTaskCoordinator = new DevelopmentTaskCoordinator(
  new DevelopmentTaskStore(DEV_TASK_DATA_DIR),
  new DevelopmentTaskScheduler({
    total: DEV_MAX_TASKS,
    builds: DEV_MAX_BUILDS,
    queueTimeoutMs: DEV_TASK_QUEUE_TIMEOUT_MS,
  }),
  { approvalDataDir: APPROVAL_DATA_DIR },
);

// ---------------------------------------------------------------------------
// Development environment subsystem — trusted toolchain provisioning
// ---------------------------------------------------------------------------

const developmentEnvironment = createDevelopmentEnvironmentSubsystem();
const binaryArtifactStore = new BinaryArtifactStore();
const binaryArtifactUploads = new ArtifactUploadService(binaryArtifactStore);
const textTransferService = new TextTransferService({
  dataDir: TEXT_TRANSFER_DATA_DIR,
  chunkBytes: TEXT_TRANSFER_CHUNK_BYTES,
  ttlMs: TEXT_TRANSFER_TTL_MS,
  maxBytes: TEXT_TRANSFER_MAX_BYTES,
  maxSessions: TEXT_TRANSFER_MAX_SESSIONS,
});

// ---------------------------------------------------------------------------
// Android development subsystem — project provider + credential store
// ---------------------------------------------------------------------------

const projectRegistry = new ProjectRegistry();
const generateReviewedGradleWrapper = (stagingDir: string, gradleVersion: string) =>
  installReviewedGradleWrapper(stagingDir, gradleVersion, developmentEnvironment.catalog);
projectRegistry.register(
  new AndroidProjectProvider({
    generateWrapper: generateReviewedGradleWrapper,
  }),
);
const androidCredentialStore = new LocalCredentialStore(APPROVAL_DATA_DIR);

// ---------------------------------------------------------------------------
// Workspace context subsystem — owner-scoped selections with deterministic routes
// ---------------------------------------------------------------------------

const workspaceContextStore = new WorkspaceContextStore(WORKSPACE_CONTEXT_STORE_PATH);

// ---------------------------------------------------------------------------
// Windows development subsystem — project providers + shared credential store
// ---------------------------------------------------------------------------

projectRegistry.register(new DotnetProjectProvider({
  runDotnet: (args) => {
    const r = spawnSync("dotnet", args, { encoding: "utf8", shell: false, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
    return { stdout: r.stdout ?? "", exitCode: r.status };
  },
}));
projectRegistry.register(new NativeProjectProvider({}));
projectRegistry.register(new ElectronProjectProvider({}));
const windowsCredentialStore = new LocalCredentialStore(APPROVAL_DATA_DIR);

// ---------------------------------------------------------------------------
// Android workflow — Profile registry (composition root)
// ---------------------------------------------------------------------------

const androidWorkflowRegistry = new ProfileRegistry();
androidWorkflowRegistry.register(exampleappProfile);

/**
 * FMCP-ANDROID-20260908-001: hot-reload the ExampleApp Profile definition
 * before each staging_android_verify run.
 *
 * Uses a cache-busting query string so the ESM loader re-reads the built
 * module from disk instead of returning the startup-time cached export.
 * replace() re-validates the new definition; on failure the previously
 * registered Profile stays in place, so a broken edit cannot wedge the
 * workflow — the run surfaces a clear INTERNAL_ERROR instead.
 */
let profileReloadCounter = 0;
async function reloadAndroidWorkflowProfiles(): Promise<void> {
  const counter = ++profileReloadCounter;
  const mod = (await import(
    `./android-workflow/profiles/exampleapp.js?reload=${counter}`
  )) as typeof import("./android-workflow/profiles/exampleapp.js");
  androidWorkflowRegistry.replace(mod.exampleappProfile);
}

// ---------------------------------------------------------------------------
// MCP server factory — one fresh instance per request
// ---------------------------------------------------------------------------

function createMcpServer(): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions: buildServerInstructions(),
      inputRequired: {
        maxRounds: 4,
        roundTimeoutMs: APPROVAL_TIMEOUT_MS,
        legacyShim: true,
      },
      requestState: { verify: approvalStateCodec.verify },
    },
  );

  const { registrar, finalize } = createProfiledRegistrar(server);

  // --- Health verification tool ---
  registrar.registerTool(
    "ping",
    {
      description:
        "Health check tool — returns 'pong' and optionally echoes a message. " +
        "Use this to verify the MCP server is reachable and responding.",
      inputSchema: {
        message: z
          .string()
          .optional()
          .describe("Optional message to echo back in the response"),
      },
    },
    async (args) => {
      const accessError = authorizeToolCall("ping", args);
      if (accessError) return accessError;
      return runTool(
        {
          name: "ping",
          concurrency: "default",
          subject: { kind: "path", key: "service", display: "service" },
        },
        async () => ({
          content: [
            {
              type: "text" as const,
              text: `pong${args.message ? `: ${args.message}` : ""}`,
            },
          ],
        }),
      );
    }
  );

  // --- Filesystem tools (9 tools, token read from AsyncLocalStorage) ---
  registerFilesystemTools(registrar);
  registerFileArchiveTool(registrar);
  registerAuthTool(registrar);
  registerCommandTool(registrar);
  registerCommandTaskTool(registrar);
  registerBrowserControlTool(registrar);
  registerContentSearchTool(registrar);
  registerGitTools(registrar);
  registerGitWorkflowTool(registrar);
  registerJavaDevelopmentTool(registrar);
  registerDiffTool(registrar);
  registerPatchTool(registrar);
  registerWebFetchTool(registrar);
  registerBinaryArtifactTool(registrar, { store: binaryArtifactStore, uploads: binaryArtifactUploads });
  registerTextTransferTool(registrar, textTransferService);
  registerTodoTools(registrar);
  registerAskUserTool(registrar);
  registerClientAdminTool(registrar, {
    clients: clientRegistry,
    pairingStatus: () => pairingRegistry.status(),
    issueCode: () => pairingRegistry.issue(),
    publicBaseUrl,
  });
  registerDevelopmentTaskTools(registrar, developmentTaskCoordinator);
  registerDevelopmentEnvironmentTools(registrar, developmentEnvironment);
  registerAndroidDevelopmentTool(registrar, {
    coordinator: developmentTaskCoordinator,
    inspector: developmentEnvironment.inspector,
    projectProvider: projectRegistry.get("android"),
    credentialStore: androidCredentialStore,
    generateWrapper: generateReviewedGradleWrapper,
  });
  registerWindowsDevelopmentTool(registrar, {
    coordinator: developmentTaskCoordinator,
    inspector: developmentEnvironment.inspector,
    dotnetProvider: projectRegistry.get("dotnet"),
    nativeProvider: projectRegistry.get("native"),
    electronProvider: projectRegistry.get("electron"),
    credentialStore: windowsCredentialStore,
  });
  registerNodeDevelopmentTool(registrar);
  registerPythonDevelopmentTool(registrar);
  registerDevelopmentProjectTool(registrar, { registry: projectRegistry });
  registerLocalWorkflowTools(registrar, developmentTaskCoordinator);
  registerLocalDevServerTool(registrar, developmentTaskCoordinator);
registerStagingAndroidVerifyTool(registrar, {
    registry: androidWorkflowRegistry,
    stateStoreDir: APPROVAL_DATA_DIR,
    evidenceDir: path.join(APPROVAL_DATA_DIR, "staging-evidence"),
    reloadProfiles: reloadAndroidWorkflowProfiles,
  });
  if (MANAGED_LAUNCH) {
    registerRestartTool(registrar);
  }
  registerWorkspaceContextTool(registrar, {
    store: workspaceContextStore,
    ownerKey: developmentOwnerKey,
    hasAccess: (userId, workspaceRoot) =>
      directoryGrantStore.hasAccess(userId, workspaceRoot),
  });


  registerExtensions(registrar, COMMUNITY_EXTENSIONS);

  finalize();
  return server;
}

// ---------------------------------------------------------------------------
// Create MCP HTTP handler
// ---------------------------------------------------------------------------

const handler = createMcpHandler(createMcpServer);

// ---------------------------------------------------------------------------
// Client pairing (persistent key + one-time codes)
// ---------------------------------------------------------------------------
// The client key is generated once per install and never rotates, so an
// operator configures a client exactly once. The one-time code exists only so
// that key never has to be typed or copied by hand.
const clientRegistry = new ClientRegistry(APPROVAL_DATA_DIR);
const pairingRegistry = new PairingCodeRegistry();
setClientKeyVerifier(
  (candidate) => clientRegistry.matchClientId(candidate),
  () => clientRegistry.count() > 0,
);
setDynamicOwnerClientChecker((clientId) => clientRegistry.isOwner(clientId));

const mcpProtocol = process.env.MCP_PROTOCOL?.trim() || "http";
const portIsHttps = process.env.MCP_PROTOCOL?.trim() === "https";
const defaultPublicBase = PUBLIC_HOST
  ? `${portIsHttps ? "https" : "http"}://${PUBLIC_HOST}`
  : `${mcpProtocol}://127.0.0.1:${PORT}`;
const publicBaseUrl = (): string => defaultPublicBase;

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------

const allowedRequestHosts = [
  "localhost",
  "127.0.0.1",
  "[::1]",
  HOST,
  PUBLIC_HOST,
].filter((value, index, values) => value && values.indexOf(value) === index);

const app: Express = createMcpExpressApp({
  host: HOST,
  jsonLimit: String(MCP_JSON_LIMIT_BYTES),
  allowedHosts: allowedRequestHosts,
  allowedOrigins: allowedRequestHosts,
});

app.all(MCP_ENDPOINT, corsPreflight);

// Pairing endpoints must be reachable before a client holds any credential.
// The local admin secret lets the loopback control panel manage clients without
// holding an owner key; it is generated on first start next to the other
// protected state.
const localAdminSecret = loadOrCreateLocalAdminSecret(APPROVAL_DATA_DIR);
registerPairingRoutes({
  app,
  registry: pairingRegistry,
  clients: clientRegistry,
  publicBaseUrl,
  localAdminSecret,
});

// --- Auth + rate-limit middleware (Phase 3) ------------------------------
// Applied only to the MCP endpoint; /health remains open for monitoring.
// The middleware stashes the validated token on the request object, and the
// route handler below wraps the MCP fetch call in runWithRequestContext() so
// every tool handler sees the right transport credential and identity.
app.all(MCP_ENDPOINT, authMiddleware);
app.all(MCP_ENDPOINT, toolAuthorizationMiddleware);

// --- MCP route handler ---------------------------------------------------

app.all(MCP_ENDPOINT, async (req: Request, res: Response) => {
  const context = extractRequestContext(req);
  if (context.clientId && req.method === "POST" && req.body && typeof req.body === "object") {
    const rpc = req.body as {
      method?: unknown;
      params?: { clientInfo?: { name?: unknown; version?: unknown } };
    };
    if (rpc.method === "initialize" && typeof rpc.params?.clientInfo?.name === "string") {
      clientRegistry.recordClientInfo(
        context.clientId,
        rpc.params.clientInfo.name,
        typeof rpc.params.clientInfo.version === "string" ? rpc.params.clientInfo.version : undefined,
      );
    }
  }

  try {
    const protocol = req.protocol;
    const host = req.headers.host || `${HOST}:${PORT}`;
    const url = new URL(req.originalUrl || req.url, `${protocol}://${host}`);

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) {
        for (const v of value) headers.append(key, v);
      } else if (value !== undefined) {
        headers.set(key, value);
      }
    }

    const hasBody = !["GET", "DELETE", "HEAD"].includes(req.method.toUpperCase());
    const request = new Request(url, {
      method: req.method,
      headers,
      body: hasBody && req.body !== undefined ? JSON.stringify(req.body) : undefined,
    });

    // Keep transport credentials and identity scoped to this handler call.
    const response = await runWithRequestContext(context, () =>
      handler.fetch(request, {
        parsedBody: hasBody ? req.body : undefined,
      })
    );

    res.status(response.status);
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() !== "transfer-encoding") {
        res.setHeader(key, value);
      }
    });

    if (response.body) {
      if (response.headers.get("content-type")?.includes("text/event-stream")) {
        res.flushHeaders();
      }

      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
      } catch {
        // client disconnected
      }
      res.end();
    } else {
      res.end();
    }
  } catch (error) {
    logger.error("mcp_handler_error", {
      error,
      userId: context.userId,
      email: context.email,
    });
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal error" },
        id: null,
      });
    } else {
      res.end();
    }
  }
});

// ---------------------------------------------------------------------------
// Health check endpoint
// ---------------------------------------------------------------------------
// Unauthenticated callers get liveness only: an open port handed out with the
// full tool inventory, auth mode, and policy names tells a scanner exactly what
// this host can do. Callers presenting a valid Bearer credential get the full
// diagnostics, so monitoring and troubleshooting both keep working.

app.get("/media/:token.png", (req: Request, res: Response) => {
  const token = String(req.params.token ?? "");
  const entry = getPreviewMedia(token);
  if (!entry) {
    res.status(404).json({ error: "not_found_or_expired" });
    return;
  }
  res.setHeader("Content-Type", entry.mimeType);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.status(200).send(entry.bytes);
});

app.get("/health", (req: Request, res: Response) => {
  const token = extractToken(req.headers.authorization);
  const authorized = Boolean(token && isAuthorizedToken(token));

  const minimal = {
    status: "ok",
    service: SERVER_NAME,
    version: SERVER_VERSION,
    timestamp: new Date().toISOString(),
  };

  if (!authorized) {
    res.json(minimal);
    return;
  }

  res.json({
    ...minimal,
    mcpEndpoint: MCP_ENDPOINT,
    authEnabled: AUTH_ENABLED,
    authMode: AUTH_MODE,
    toolCount: TOOL_NAMES.length,
    tools: TOOL_NAMES,
    auth: authSummary(),
    clientPairing: {
      pairedClients: clientRegistry.count(),
      ...pairingRegistry.status(),
    },
    approval: {
      mode: "feishu_input_required",
      choices: ["allow_once", "allow_session", "allow_permanent", "deny"],
      stored: approvalStore.summary(),
      unsupportedClientPolicy: "deny",
      gitCommandPolicy: GIT_COMMAND_POLICY,
      ownerCommandPolicy: OWNER_COMMAND_POLICY,
      allPairedClientsFullAccess: ALL_PAIRED_CLIENTS_FULL_ACCESS,
    },
    directoryAuthorization: {
      enabled: true,
      ownerDefaults: OWNER_DEFAULT_DIRS.length,
      ...directoryGrantStore.summary(),
      unsupportedClientPolicy: "deny",
      fallback: DIRECTORY_APPROVAL_FALLBACK,
    },
    concurrency: concurrencySummary(),
    developmentTasks: developmentTaskCoordinator.healthSummary(),
    developmentEnvironment: {
      catalogVersion: developmentEnvironment.catalog.version,
      brokerState: developmentEnvironment.brokerState,
      plans: developmentEnvironment.planStore.summary(),
    },
    binaryArtifacts: binaryArtifactStore.healthSummary(),
  });
});

// ---------------------------------------------------------------------------
// Trash cleanup — runs every hour
// ---------------------------------------------------------------------------

setInterval(() => {
  const purged = cleanupTrash();
  if (purged > 0) {
    logger.info("trash_cleanup_completed", { purged });
  }
}, 60 * 60 * 1000); // 1 hour

// Initial cleanup on startup
setTimeout(() => cleanupTrash(), 5000);

// ---------------------------------------------------------------------------
// Development task retention — initial pass after recovery, then hourly
// ---------------------------------------------------------------------------

const purgeDevelopmentTasks = (): void => {
  try {
    backgroundCommandManager.cleanup();
  } catch {
    logger.warn("background_command_cleanup_failed", {});
  }
  const result = developmentTaskCoordinator.cleanup();
  if (result.removed > 0) {
    logger.info("development_task_cleanup_completed", { ...result });
  }
};

purgeDevelopmentTasks();
setInterval(purgeDevelopmentTasks, 60 * 60 * 1000); // 1 hour

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------

app.listen(PORT, HOST, () => {
  // Run the setup guide before announcing readiness: an operator who is
  // configuring a tunnel needs to answer the prompt, and a server that prints
  // "ready" first makes it easy to miss.
  void runStartupGuidance().then(() => announceStartup());
});

/**
 * Interactive first-run guidance.
 *
 * Deliberately runs after `listen` so the port is already accepting local
 * requests, but before the banner, so the pairing code and any hostname prompt
 * appear together. Non-interactive runs print instructions and move on.
 */
async function runStartupGuidance(): Promise<void> {
  if (!isInteractive()) return;
  try {
    const result = await guidePublicHost({
      currentHost: PUBLIC_HOST,
      envPath: path.resolve(process.cwd(), ".env"),
    });
    if (result.persisted) {
      process.stdout.write(
        "\nPUBLIC_HOST saved. Restart the server to apply it to the host allowlist.\n",
      );
    }
  } catch (error) {
    // Guidance must never prevent the server from serving.
    process.stderr.write(`public host guidance skipped: ${(error as Error).message}\n`);
  }
}

function announceStartup(): void {
  const lines = [
    `${SERVER_NAME} v${SERVER_VERSION}`,
    `Server: http://${HOST}:${PORT}`,
    `MCP endpoint: http://${HOST}:${PORT}${MCP_ENDPOINT}`,
    `Health check: http://${HOST}:${PORT}/health`,
    `Configured static directory roots: ${ALLOWED_DIRS.length}`,
    `Bearer transport auth: ${AUTH_ENABLED ? "enabled" : "disabled"}`,
    `Tool auth mode: ${AUTH_MODE}`,
    "Approval: Feishu input_required (unsupported clients denied)",
    `Permanent approvals: ${approvalStore.summary().permanent}`,
    `Directory authorization: Feishu input_required (owner defaults ${OWNER_DEFAULT_DIRS.length}, permanent ${directoryGrantStore.summary().permanent})`,
    `Directory fallback: ${DIRECTORY_APPROVAL_FALLBACK}`,
    `Concurrency: ${JSON.stringify(concurrencySummary())}`,
    `Tools: ${TOOL_NAMES.length}`,
  ];
  if (AUTH_MODE === "pin") lines.push("PIN: configured via AUTH_PIN (value hidden)");
  const pairedIds = new Set(clientRegistry.list().map(({ id }) => id));
  const missingOwners = OWNER_CLIENT_IDS.filter((id) => !pairedIds.has(id));
  if (OWNER_CLIENT_IDS.length === 0 || missingOwners.length === OWNER_CLIENT_IDS.length) {
    lines.push("Owner access is disabled. Pair a dedicated client and set OWNER_USER_ID and OWNER_CLIENT_IDS locally.");
  } else if (missingOwners.length > 0) {
    lines.push(
      `Owner clients not currently paired (ignored until paired): ${missingOwners.join(", ")}`,
    );
  }
  process.stderr.write(`${lines.join("\n")}\n`);

  // Pairing banner. The code is short-lived and single use; each redemption
  // mints a separate revocable client.
  const issued = pairingRegistry.issue();
  const pairedNow = clientRegistry.count();
  process.stdout.write(
    [
      "",
      "============================================================",
      " Client pairing",
      "============================================================",
      ` One-time code:  ${issued.display}`,
      ` Expires:        ${issued.expiresAt}`,
      "",
      " Enter this code once in your MCP client to bind it.",
      `   POST http://127.0.0.1:${PORT}/pair   {"code":"${issued.display}"}`,
      "",
      " Each redemption creates a separate client that can be",
      " revoked on its own. Restarting issues a new code; already",
      " paired clients keep working.",
      pairedNow === 1
        ? " Paired clients: 1"
        : ` Paired clients: ${pairedNow} (manage with GET /clients)`,
      "============================================================",
      "",
    ].join("\n"),
  );
}
