#!/usr/bin/env node
/**
 * winmcp-daemon.mjs — single-owner supervisor for the whole WinMCP stack.
 *
 * Why this exists
 * ---------------
 * `desktop-tunnel.ps1` was a single-shot wrapper: it spawned one server and one
 * connector, then threw (and, with -PauseOnError, parked on Read-Host) the moment
 * either child exited. A dead server then looked like a live window, the
 * connector was orphaned, and nothing ever restarted anything. Every outage
 * needed a human to notice and click a shortcut.
 *
 * This daemon owns four children and keeps them healthy:
 *
 *   win-mcp   :3000  node dist/index.js            (env = .env)
 *   auth      :3012  oauth-prod/auth-server-prod.mjs
 *   bridge    :3020  oauth-prod/bridge-prod.mjs
 *   tunnel           cloudflared tunnel --config <config.yml> run
 *
 * Behaviour:
 *   - Single instance: a lock file with a live pid wins; a stale lock is stolen.
 *   - Startup takeover: leftovers from an earlier manual session are killed, but
 *     only processes that provably belong to this install (see OWNERSHIP).
 *   - Liveness: /health polled every HEALTH_INTERVAL_MS; 3 consecutive misses
 *     restarts that child with capped backoff.
 *   - Children get WINMCP_NONINTERACTIVE=1 so no prompt can ever stall startup.
 *   - Logs: logs/daemon.log (own), logs/daemon-<child>.log (child stdio), rolled
 *     at LOG_MAX_BYTES.
 *
 * Deliberate non-goals: no scheduled task, no service registration, no
 * autostart. The operator opted out of those; see docs/handoff-current.md.
 */

import { spawn, execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { selection, slot } from '../panel/releases.mjs';
const HOME = resolve(import.meta.dirname, '..');
const ROOT = process.argv[2] === '--data-root' && process.argv[3] ? resolve(process.argv[3]) : HOME;
const LOG_DIR = join(ROOT, 'logs');
const LOCK = join(LOG_DIR, 'winmcp-daemon.lock');
const RELOAD_REQUEST = join(LOG_DIR, 'panel-reload.request');
const HEALTH_INTERVAL_MS = 10_000;
const HEALTH_TIMEOUT_MS = 4_000;
const FAIL_THRESHOLD = 3;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];
const CF_CONFIG =
  process.env.CLOUDFLARE_CONFIG_PATH ||
  join(process.env.USERPROFILE || '', '.cloudflared', 'config.yml');

mkdirSync(LOG_DIR, { recursive: true });

const LOG = join(LOG_DIR, 'daemon.log');
function say(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    if (existsSync(LOG) && statSync(LOG).size > LOG_MAX_BYTES) {
      const rotated = LOG.replace(/\.log$/, '.1.log');
      try {
        if (existsSync(rotated)) unlinkSync(rotated);
      } catch {}
      renameSync(LOG, rotated);
    }
    appendFileSync(LOG, line);
  } catch {}
  process.stdout.write(line);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---------------------------------------------------------------------------
// .env parsing (same semantics as prod-supervisor: quotes, trailing comments)
// ---------------------------------------------------------------------------

function parseEnvFile(file) {
  const out = {};
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[key] = value;
  }
  return out;
}

/** Base OS variables a Node/cloudflared child needs on Windows. */
function baseEnv() {
  const keep = [
    'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'windir', 'ComSpec',
    'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES',
    'COMMONPROGRAMFILES(X86)', 'COMPUTERNAME', 'USERNAME', 'USERDOMAIN',
    'NUMBER_OF_PROCESSORS', 'OS', 'PROCESSOR_ARCHITECTURE', 'HOMEDRIVE',
    'HOMEPATH', 'NODE_OPTIONS',
  ];
  const env = {};
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key];
  // A prompt must never be able to stall a supervised start.
  env.WINMCP_NONINTERACTIVE = '1';
  return env;
}

// ---------------------------------------------------------------------------
// Child definitions
// ---------------------------------------------------------------------------

function serverEnv() {
  const env = { ...baseEnv(), ...parseEnvFile(join(ROOT, '.env')) };
  delete env.WINMCP_MANAGED_LAUNCH;
  return env;
}

const browserPort = () => Number(parseEnvFile(join(ROOT, '.env')).BROWSER_BRIDGE_PORT || process.env.BROWSER_BRIDGE_PORT || 9334);
const hasBrowser = () => existsSync(join(slot(HOME, selection(HOME).current), 'browser-bridge', 'server', 'bridge-server.mjs'));

const CHILDREN = [
  {
    name: 'win-mcp',
    label: 'win-mcp server',
    port: Number(parseEnvFile(join(ROOT,'.env')).PORT || 3000),
    required: true,
    command: process.execPath,
    args: ['--env-file=.env', 'dist/index.js'],
    cwd: ROOT,
    env: serverEnv,
    ownership: /[\\/]win_MCP[\\/]dist[\\/]index\.js|dist[\\/]index\.js$/i,
  },
  {
    name: 'auth',
    label: 'OAuth authorization server',
    port: 3012,
    required: existsSync(join(ROOT, 'oauth-prod', '.env.oauth-as-prod')),
    command: process.execPath,
    args: ['--env-file=.env.oauth-as-prod', 'auth-server-prod.mjs'],
    cwd: join(ROOT, 'oauth-prod'),
    env: () => baseEnv(),
    ownership: /auth-server-prod\.mjs/i,
  },
  {
    name: 'bridge',
    label: 'OAuth MCP bridge',
    port: 3020,
    required: existsSync(join(ROOT, 'oauth-prod', '.env.oauth-bridge-prod')),
    command: process.execPath,
    args: ['--env-file=.env.oauth-bridge-prod', 'bridge-prod.mjs'],
    cwd: join(ROOT, 'oauth-prod'),
    env: () => baseEnv(),
    ownership: /bridge-prod\.mjs/i,
  },
  {
    // The control panel. Supervised rather than launched ad hoc by the shortcut
    // so that it survives a crashed worker and is always present at the same
    // address after a restart: "double-click to start, then open the panel" only
    // works if the panel is up whenever the server is.
    //
    // `optional: true` — a panel bug must never take the MCP server down, and
    // health failures here only restart the panel itself.
    name: 'panel',
    label: 'control panel',
    port: Number(process.env.PANEL_PORT || 3101),
    required: existsSync(join(HOME, 'panel', 'server.mjs')),
    command: process.execPath,
    args: ['panel/server.mjs'],
    cwd: ROOT,
    env: () => ({ ...baseEnv(), ...parseEnvFile(join(ROOT, '.env')) }),
    ownership: /[\\/]panel[\\/]server\.mjs/i,
  },
  {
    // Optional browser-control relay (127.0.0.1:9334). Supervised automatically
    // when local `browser-bridge/server/bridge-server.mjs` exists, and skipped
    // cleanly on installs that do not include the optional browser extension.
    name: 'browser-bridge',
    label: 'browser control bridge',
    get port() { return browserPort(); },
    get required() { return hasBrowser(); },
    command: process.execPath,
    args: ['browser-bridge/server/bridge-server.mjs'],
    cwd: ROOT,
    env: () => {
      const dotEnv = parseEnvFile(join(ROOT, '.env'));
      const env = { ...baseEnv(), WINMCP_DATA_ROOT: ROOT, BRIDGE_PORT: String(browserPort()) };
      for (const key of ['BROWSER_BRIDGE_TOKEN', 'BROWSER_BRIDGE_TOKEN_FILE']) {
        const value = dotEnv[key] || process.env[key];
        if (value) env[key] = value;
      }
      return env;
    },
    ownership: /browser-bridge[\\/]server[\\/]bridge-server\.mjs/i,
  },
];

// ---------------------------------------------------------------------------
// Single-instance lock
// ---------------------------------------------------------------------------

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readLock() {
  try {
    const raw = JSON.parse(readFileSync(LOCK, 'utf8'));
    return Number.isInteger(raw.pid) && raw.pid > 0 ? raw : null;
  } catch {
    return null;
  }
}

function acquireLock() {
  const existing = readLock();
  if (existing && existing.pid !== process.pid && processAlive(existing.pid)) {
    say(`another daemon is already running (pid ${existing.pid}); exiting`);
    return false;
  }
  if (existing) say(`stealing stale lock from pid ${existing.pid}`);
  writeFileSync(LOCK, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  return true;
}

function releaseLock() {
  const existing = readLock();
  if (existing && existing.pid === process.pid) {
    try {
      unlinkSync(LOCK);
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// Process helpers (Windows: find + kill by command line)
// ---------------------------------------------------------------------------

function listProcesses() {
  try {
    const script =
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('node.exe','cloudflared.exe') } | " +
      'ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; cmd = [string]$_.CommandLine } } | ConvertTo-Json -Compress';
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    }).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (error) {
    say(`WARN process scan failed: ${error.message}`);
    return [];
  }
}

function killPid(pid) {
  try {
    execFileSync('taskkill.exe', ['/F', '/PID', String(pid)], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function pidOnPort(port) {
  try {
    const script =
      `Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | ` +
      'Select-Object -First 1 -ExpandProperty OwningProcess';
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    }).trim();
    const pid = Number(out);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Kill leftovers this install owns but did not spawn in this run.
 *
 * The discriminator is the port the child is defined to own, not a loose
 * command-line match: any `dist/index.js` in any project would otherwise match
 * `node --env-file=.env dist/index.js`. A squatter on our port is verified
 * against the child's ownership pattern before it is killed.
 */
async function takeover() {
  for (const child of CHILDREN) {
    if (!child.required || !child.port) continue;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const pid = pidOnPort(child.port);
      if (!pid || pid === process.pid) break;
      const owner = listProcesses().find((proc) => Number(proc.pid) === pid);
      const cmd = owner ? owner.cmd || '' : '';
      if (!child.ownership.test(cmd)) {
        say(`port ${child.port} held by pid ${pid} (not ours: ${cmd.slice(0, 120)}); leaving it alone`);
        break;
      }
      say(`takeover: killing stale ${child.name} pid ${pid} on :${child.port}`);
      killPid(pid);
      await sleep(600);
    }
  }
  const processes = listProcesses();
  for (const proc of processes) {
    const cmd = proc.cmd || '';
    if (!/cloudflared/i.test(cmd)) continue;
    if (!cmd.includes(CF_CONFIG)) continue;
    say(`takeover: killing stale tunnel pid ${proc.pid}`);
    killPid(proc.pid);
  }
  await sleep(500);
}

// ---------------------------------------------------------------------------
// Supervision
// ---------------------------------------------------------------------------

const state = new Map();
let shuttingDown = false;

function openLog(name) {
  return openSync(join(LOG_DIR, `daemon-${name}.log`), 'a');
}

function spawnChild(child) {
  const fd = openLog(child.name);
  const managed = ['win-mcp','panel','auth','bridge','browser-bridge'].includes(child.name);
  const code = managed ? slot(HOME, selection(HOME).current) : ROOT;
  const args = [...child.args];
  const env = child.env();
  if (managed) {
    const dir = ['auth','bridge'].includes(child.name) ? join(code,'oauth-prod') : code;
    args[args.length-1] = join(dir,args.at(-1));
    if (child.name === 'panel' || child.name === 'win-mcp') {
      env.WINMCP_DATA_ROOT = ROOT;
      env.BROWSER_BRIDGE_PORT = String(browserPort());
      if (hasBrowser()) env.BROWSER_BRIDGE_AUTO_START = '0';
    }
    if (child.name === 'panel') {
      env.WINMCP_RUNTIME_HOME = HOME;
      env.WINMCP_DATA_ROOT = ROOT;
      env.PANEL_MCP_PORT = String(CHILDREN[0].port);
      env.PANEL_PORT = String(child.port);
    }
    if (child.name === 'win-mcp' && !env.DEV_ENV_CATALOG_PATH)
      env.DEV_ENV_CATALOG_PATH = join(code,'config','development-package-catalog.json');
  }
  const proc = spawn(managed && existsSync(join(code,'node.exe')) ? join(code,'node.exe') : child.command, args, {
    cwd: child.cwd,
    env,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  const entry = { ...child, proc, failures: 0, backoff: 0, restarting: false };
  state.set(child.name, entry);
  say(`${child.name} spawned pid=${proc.pid}`);
  proc.on('error', (error) => say(`${child.name} spawn error: ${error.message}`));
  proc.on('exit', (code, signal) => {
    say(`${child.name} exited code=${code} signal=${signal}`);
    const current = state.get(child.name);
    if (!current || current.proc !== proc) return;
    current.proc = null;
    if (shuttingDown) return;
    scheduleRestart(child.name, 'exit');
  });
  return entry;
}

function scheduleRestart(name, reason) {
  const entry = state.get(name);
  if (!entry || entry.restarting || shuttingDown) return;
  entry.restarting = true;
  const wait = BACKOFF_MS[Math.min(entry.backoff++, BACKOFF_MS.length - 1)];
  say(`${name} restart in ${wait}ms (${reason})`);
  setTimeout(() => {
    const current = state.get(name);
    if (current !== entry) return;
    current.restarting = false;
    if (shuttingDown) return;
    stopChild(name).then(() => spawnChild(CHILDREN.find((c) => c.name === name)));
  }, wait);
}

async function stopChild(name) {
  const entry = state.get(name);
  if (!entry || !entry.proc) return;
  const { proc } = entry;
  entry.proc = null;
  try {
    proc.kill();
  } catch {}
  for (let i = 0; i < 20; i += 1) {
    if (proc.exitCode !== null || proc.killed) break;
    await sleep(150);
  }
  if (proc.exitCode === null) {
    killPid(proc.pid);
    await sleep(300);
  }
}

async function probe(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

let healthRunning = false;
async function healthTick() {
  if (shuttingDown || healthRunning) return;
  healthRunning = true;
  try {
    if (existsSync(RELOAD_REQUEST)) {
      say('Panel requested service reload');
      try {
        const panelRequest = join(LOG_DIR, 'runtime-panel.request');
        const reloadPanel = existsSync(panelRequest);
        if (reloadPanel) unlinkSync(panelRequest);
        for (const child of CHILDREN) {
          if (child.name === 'browser-bridge' && !child.required) {
            await stopChild(child.name);
            state.delete(child.name);
            continue;
          }
          if (!child.required || (child.name === 'panel' && !reloadPanel) || child.name === 'tunnel') continue;
          await stopChild(child.name);
          if (!shuttingDown) spawnChild(child);
        }
      } finally {
        unlinkSync(RELOAD_REQUEST);
      }
    }
    for (const child of CHILDREN) {
      if (!child.required) continue;
      const entry = state.get(child.name);
      if (!entry || entry.restarting) continue;
      if (!entry.proc) {
        // Not running and no restart pending: bring it back.
        scheduleRestart(child.name, 'missing');
        continue;
      }
      if (await probe(child.port)) {
        if (entry.failures > 0) say(`${child.name} healthy again`);
        entry.failures = 0;
        entry.backoff = 0;
        continue;
      }
      entry.failures += 1;
      say(`${child.name} health fail ${entry.failures}/${FAIL_THRESHOLD}`);
      if (entry.failures >= FAIL_THRESHOLD) {
        entry.failures = 0;
        say(`${child.name} unhealthy, restarting`);
        await stopChild(child.name);
        scheduleRestart(child.name, 'health');
      }
    }
    ensureTunnel();
  } finally {
    healthRunning = false;
  }
}

let tunnel = null;
let tunnelPending = false;
let tunnelBackoff = 0;

function ensureTunnel() {
  if (shuttingDown || tunnelPending) return;
  if (tunnel && tunnel.exitCode === null) return;
  if (!existsSync(CF_CONFIG)) {
    say(`tunnel: config not found (${CF_CONFIG}); skipping`);
    return;
  }
  tunnelPending = true;
  const wait = tunnel ? BACKOFF_MS[Math.min(tunnelBackoff++, BACKOFF_MS.length - 1)] : 0;
  setTimeout(() => {
    tunnelPending = false;
    if (shuttingDown) return;
    const fd = openLog('tunnel');
    const proc = spawn('cloudflared', ['tunnel', '--config', CF_CONFIG, 'run'], {
      cwd: ROOT,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      env: baseEnv(),
    });
    tunnel = proc;
    say(`tunnel spawned pid=${proc.pid}`);
    proc.on('error', (error) => say(`tunnel spawn error: ${error.message}`));
    proc.on('exit', (code) => {
      say(`tunnel exited code=${code}`);
      if (shuttingDown) return;
      setTimeout(() => ensureTunnel(), Math.max(wait, 3_000));
    });
  }, wait);
}

async function main() {
  if (!acquireLock()) {
    process.exit(0);
  }
  say('=== winmcp daemon start ===');
  if (ROOT === HOME) await takeover();
  for (const child of CHILDREN) {
    if (!child.required) {
      say(`${child.name}: env file missing, not managed`);
      continue;
    }
    spawnChild(child);
  }
  ensureTunnel();
  // Give cold starts room before the first health verdict.
  await sleep(8_000);
  await healthTick();
  setInterval(() => {
    healthTick().catch((error) => say(`health tick error: ${error.message}`));
  }, HEALTH_INTERVAL_MS);
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  say(`shutdown requested (${signal})`);
  for (const name of state.keys()) await stopChild(name);
  if (tunnel) {
    try {
      tunnel.kill();
    } catch {}
  }
  releaseLock();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
if (process.connected) process.once('disconnect', () => void shutdown('parent disconnected'));
process.on('exit', () => releaseLock());

main().catch((error) => {
  say(`FATAL ${error && error.stack ? error.stack : error}`);
  process.exit(2);
});
