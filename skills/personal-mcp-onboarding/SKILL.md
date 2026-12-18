---
name: personal-mcp-onboarding
description: Interactive, step-by-step onboarding wizard that teaches an individual developer to install, configure, and connect this local MCP on their own Windows computer. Use whenever a user clones the repo and asks to be guided through setup, or asks about the local Command Panel (http://127.0.0.1:3101/), Cloudflare or ngrok gateway/DNS setup, connecting Gemini web via OAuth 2.1 + PKCE (oauth-prod), Aily or Doubao chat clients, desktop MCP clients (Claude Desktop, Cline, Cursor, Continue), the API bridge (DeepSeek/OpenAI/Anthropic/Ollama), MCP_TOOL_PROFILE (compact vs full), local CLI registration (config/local-clis.json), browser bridge (9334), separate-device security, or Android/Windows dev prerequisites. Inspect relevant local state first and advance strictly one step at a time; never create accounts, enter secrets, install software, or change machine configuration without a separate explicit request.
---

# Personal MCP Onboarding (Interactive Step-by-Step Wizard)

Guide one developer through setting up and connecting this repository on their own Windows computer. Match the user's language.

## Core Interaction Rule: One Step at a Time

**Never dump the entire setup manual in a single reply.** Treat this as a live, interactive 6-step wizard:

1. Show a short progress header such as `[步骤 1/6：确定客户端与网络模式]`.
2. Do **only** the detection, questions, or manual instructions needed for the **current step**.
3. End the turn with one clear verification check or question, and **wait for the user's confirmation/output** before advancing to the next step.
4. Only skip ahead if the user explicitly says they already finished earlier steps.

## Safety Boundary

- Never create a Cloudflare/ngrok account, enter a token, write `.env`, install software, alter environment variables, start a tunnel, or change client configuration unless the user explicitly asks you to perform that action.
- Never display, repeat, place in a document, or put in a command a real `MCP_AUTH_TOKEN`, client key, ngrok authtoken, `AS_OWNER_PIN`, `AS_JWT_SECRET`, bridge token, owner ID, personal endpoint, or private user directory.
- Treat every device as independent. Never reuse or share `.env`, tokens, tunnel credentials, allowed directories, or owner identities between computers.
- Source code may be shared through Git; credentials, `.env` files, approval data, local build output, and personal machine paths may not.

---

## 6-Step Interactive Walkthrough

Follow this exact order so the user configures their gateway/DNS **before** launching the local stack and Command Panel (avoiding confusion when the panel opens with an empty domain):

### Step 1/6 — Confirm Client, Network Mode & Target Stack

Ask only these quick questions first (do not infer from project names or screenshots):

1. **Client**: Which client(s) will call WinMCP?
   - **Cloud clients** (require public HTTPS tunnel): Gemini web (OAuth 2.1 + PKCE), Feishu Aily, Doubao mobile/cloud app
   - **Local desktop clients** (can connect directly to `127.0.0.1:3000/mcp` on the same PC, or via public tunnel): Claude Desktop, Cursor, Cline, Continue, local API bridge (DeepSeek / OpenAI / Anthropic / Ollama)
2. **Network mode**:
   - **Cloudflare Named Tunnel** (recommended for public access with your own dedicated subdomain like `mcp.<your-domain>`)
   - **ngrok** (quick public access when you don't have a dedicated domain, or as fallback)
   - **Local desktop direct only (`127.0.0.1`, no domain/tunnel)** — **ONLY** for desktop MCP clients or local API bridge installed on this same PC. **Never** works for Gemini web, Feishu Aily, or Doubao mobile/cloud (even when opened in a browser on this PC, because their cloud servers call your MCP over the internet).
3. **Installation**: Ask whether they use the Windows x64 release ZIP, a source checkout, or an existing installation. Preserve existing settings and pairings.
4. **Permissions**: Ask explicitly and wait for a choice before pairing, even when resuming directly at Step 5. Use the user's language. For example:

   > 新装默认「全开放」，所有已配对和以后新增的客户端都能访问挂载盘、读取密钥并直接执行命令。你希望保留「全开放」，还是选「信任」（敏感文件需确认）、「标准」（限授权目录，命令和 Git 需审批）或「严格」（另禁止读取敏感文件）？已有安装也可以保留当前设置。

   Do not treat silence as approval. `compact` changes tool visibility, not permissions. Record the choice for Step 4. Never reset an existing installation to the fresh default.
5. **Optional dev target**: Do you also want prerequisite checks for **Android** or **Windows C++ native** builds? (Skip if Node-only or general use.)

> **Anti-confusion rule**: If the user chooses **any cloud client** (Gemini web, Feishu Aily, or Doubao mobile/cloud), **immediately exclude the local-only option**—explain in one sentence that cloud services must reach your PC over public HTTPS even if you open them in a local browser, and only offer **Cloudflare vs ngrok**.

Wait for the user's answers before proceeding to Step 2.

### Step 2/6 — Read-Only Environment Check

Inspect only prerequisites relevant to the user's Step 1 answers (prefer the repo's environment-inspection capability or read-only commands). Present a compact status table marking each item **ready**, **missing**, **misconfigured**, or **not checked**:

- **Release ZIP**: Verify the Windows x64 asset checksum and extraction, `WinMCP.cmd` and bundled `node.exe`. No Git, npm or separate Node installation is required. **Source checkout**: check Node.js 20+, npm, Git, `node_modules` and `dist`.
- **Public transport (only if chosen)**: `cloudflared` binary (Cloudflare) or `ngrok` binary (ngrok).
- **Android (only if chosen)**: Android Studio, `ANDROID_HOME` / `ANDROID_SDK_ROOT`, compatible JDK, platform-tools (`adb`), Gradle wrapper.
- **Windows native (only if chosen)**: Visual Studio / Build Tools with "Desktop development with C++", MSVC, Windows SDK, CMake.

If anything is missing, give the official install method + one safe verification command (put machine-changing commands under **Optional manual action**), and wait until prerequisites are ready before Step 3.

### Step 3/6 — Configure Gateway/DNS & `.env` First

Guide the user to finish `.env` and gateway/DNS setup **before** starting the server so the Command Panel automatically shows their real domain on first open:

1. **Base `.env`**: For source installs use `setup-winmcp.bat`. For the ZIP use its `data` folder (first launch creates the template if missing). For an existing installation use the existing data directory. Do not recreate configuration or start a second instance. For a fresh setup, guide the user to review these values locally:
   - `ALLOWED_DIRS`: only the user's own project root(s) (never a whole drive).
   - `OWNER_USER_ID`: e.g., `owner`.
   - `MCP_TOOL_PROFILE=compact` exposes entry tools including `discover_tools` and `invoke_tool`. Use live discovery for the current tool list.
   - Never set `AUTH_MODE=none` on any internet-reachable deployment.
2. **Gateway & DNS (based on Step 1)**:
   - **Local desktop direct only** (only when no cloud client was chosen in Step 1): Leave `PUBLIC_HOST` and `NGROK_DOMAIN` blank; the local desktop client will connect to `http://127.0.0.1:3000/mcp`.
   - **Cloudflare (dedicated domain)**:
     1. `cloudflared tunnel login`
     2. `cloudflared tunnel create win-mcp`
     3. `cloudflared tunnel route dns win-mcp mcp.<your-domain>`
     4. Configure `%USERPROFILE%\.cloudflared\config.yml`:
        - For **Gemini web (OAuth 2.1)**: route `/mcp` and `/.well-known/oauth-protected-resource` to `http://127.0.0.1:3020`, and `/authorize`, `/token`, `/revoke`, `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration` to `http://127.0.0.1:3012`. **Never expose `/introspect` publicly.**
        - For **direct static-Bearer MCP clients only (Muse / Aily / Doubao / Desktop)**: route to `http://127.0.0.1:3000`.
        - **Critical (Mixed OAuth + static-Bearer setup)**: `127.0.0.1:3020` (OAuth Bridge) **only** accepts OAuth 2.1 access tokens and rejects static `clientKey`s with **`401 invalid_token`** (whereas port `3000` returns `Unauthorized: invalid or missing Bearer token`). If the user connects **both** Gemini web (OAuth) **and** static-Bearer clients (such as Muse, Aily, or Doubao), configure a **separate subdomain** in Cloudflare Tunnel pointing directly to `http://127.0.0.1:3000` for static-Bearer clients instead of reusing the `3020` OAuth hostname.
     5. Set `PUBLIC_HOST=mcp.<your-domain>` (bare hostname, no `https://` or `/mcp`) in `.env`.
     6. If using **Gemini web**, also create `oauth-prod/.env.oauth-as-prod` and `oauth-prod/.env.oauth-bridge-prod` per `oauth-prod/README.md`, and **set your own `AS_OWNER_PIN` (min 8 chars)** — clarify this PIN is chosen by the user at setup time, not a random one-time code.
   - **ngrok**: Add your personal ngrok authtoken locally and set `NGROK_DOMAIN` in `.env` (note free ngrok domains can change after restart).

Confirm configuration and any required DNS settings before Step 4. For a fresh ZIP with no `.env`, let the launcher initialize it in Step 4, then finish configuration in the panel before pairing. Do not ask the user to paste the file.

### Step 4/6 — Start Services & Verify Command Panel (`http://127.0.0.1:3101/`)

1. Check for an existing service or tunnel first. Reuse a running stack. Avoid duplicate connectors.
2. For a ZIP start `WinMCP.cmd` or, after stopping an old instance, `WinMCP.cmd "<existing data directory>"`. If provided, `Create-Shortcut.cmd` creates the blue W desktop launcher. For source use the installed 启动 WinMCP shortcut. Do not run both.
3. Open the loopback-only **WinMCP Command Panel** at `http://127.0.0.1:3101/` and verify:
   - **6-node topology**: `MCP 服务` / `OAuth 授权` / `OAuth 桥接` / `公网隧道` / `公网网关` (shows the real domain configured in Step 3) / `浏览器桥 (9334)` (optional, offline until Chrome extension connects).
   - **Live tool badge**: shows current exposed tool count and `compact` / `full` mode.
   - **Local health check**: `Invoke-RestMethod http://127.0.0.1:3000/health` returns `status: ok`.

4. Ask the user to verify **系统设置 → 权限档位** at `http://127.0.0.1:3101/#cfg` and the authorized directories against Step 1. After a change restart the channel and verify the active preset. Wait for confirmation before pairing.

### Step 5/6 — Pair & Connect the Chosen Client

Give **only** the section matching the user's Step 1 client (use placeholders only, never real secrets):

- Prefer the panel's **接入引导** tab (`http://127.0.0.1:3101/`), which automatically fills their real gateway URL into ready-to-copy Chat prompts, Desktop JSON, or Gemini OAuth account entries.
- If prompted, distinguish WinMCP approvals (review 系统设置 → 权限档位 in the local web panel) from browser site permissions (check pop-ups and redirects for the trusted site only). Never suggest broadening access just to remove prompts.
- For Gemini web, explain in the user's language: **Gemini 的工具确认弹窗有时显示不稳定。被 Gemini 判定为高风险的指令会强制弹窗，即使本机是「全开放」。请检查 Gemini 网页的工具权限和待确认提示，先查执行记录再重试。** Do not promise that local settings override Gemini confirmations.
- Verify connection:
  1. A healthy `/health` endpoint only proves reachability. Never ask for a key in chat.
  2. Ask the paired client to call `ping` through its configured endpoint (the public HTTPS endpoint for cloud clients), then verify tool discovery.
  3. Remind the user to disable any prior same-purpose MCP entry once the new one works (two active duplicate entries cause ambiguous tool routing).

Wait for client verification before Step 6.

### Step 6/6 — Optional Power-User Features & Wrap-Up

Briefly ask if they want to enable any optional features (skip any they don't need):

1. **Tool profile (`MCP_TOOL_PROFILE`)**: Choose `compact` (default) or `full` in system settings. Check the live tool list after restarting.
2. **Local CLI registration (`config/local-clis.json`)**: Register local CLIs (`codex`, `claude`, `agy`, etc.) to run long-running commands via `execute_command(background=true)` + `command_task` polling.
3. **Browser Bridge (`browser_control`, port `9334`)**: Follow `browser-bridge/README.md` to load the extension and check the panel's 浏览器桥 card. Keep local pairing files private.

Finish with a compact verification summary and remind them of device independence and secret hygiene.

---

## Client Connection Reference (Use Only the Matching Section in Step 5)

### CLI Pairing (if not using the Command Panel)

On first start, the server mints a permanent per-install client key and prints a one-time pairing code:

```text
POST http://127.0.0.1:3000/pair   {"code":"<the printed code>","label":"<device name>"}
```

Each pairing creates a separate revocable `clientKey` (stored as SHA-256 hash only). Never share one key across devices. To add another device without restarting, the owner can call `manage_clients` with `action: "issue_code"`.

### Gemini 网页版（OAuth 2.1 + PKCE）

- Open `http://127.0.0.1:3101/` → **Gemini 账号** card, enter `client_id` and Gemini's exact `redirect_uri`, save and restart the channel (the panel updates both `oauth-prod/.env.oauth-as-prod` and `oauth-prod/.env.oauth-bridge-prod` together).
- In Gemini web's custom MCP dialog, enter `https://<your-public-hostname>/mcp` and the registered `client_id` (public PKCE client — leave client secret blank).
- Approve in the WinMCP OAuth page using your own `AS_OWNER_PIN`.
- For multiple Google accounts, register one `client_id` + `redirect_uri` pair per account in the panel (they share the same `/mcp` URL and `AS_OWNER_PIN`).

### Muse（自定义连接器）与 `401 invalid_token` 排错

- **Endpoint & Auth matching**:
  - When connecting Muse via a custom static Bearer key (`clientKey`), point Muse to a tunnel hostname routed directly to **`http://127.0.0.1:3000`** (NOT the `127.0.0.1:3020` OAuth Bridge used by Gemini web).
  - If Muse reports **`401 invalid_token`**, that exact error comes from `127.0.0.1:3020` (OAuth Bridge) rejecting a static `clientKey` (or malformed header such as a duplicated `Bearer ` prefix / whitespace). Direct port `3000` returns `Unauthorized: invalid or missing Bearer token` instead.
  - To use **both** Gemini web (OAuth on `3020`) and Muse / Aily / Doubao (static `clientKey`), add a separate Cloudflare Tunnel subdomain routing directly to `http://127.0.0.1:3000`.
- **Cloudflare 403**: If Muse's custom Python client hits a Cloudflare 403 before reaching WinMCP, set an explicit standard `User-Agent` header.
- **Long downloads / commands**: Remind the client to pass `background: true` (omitting `timeout`) on `execute_command` for slow downloads or long tasks instead of foreground commands (which hit the default 30s `COMMAND_TIMEOUT_MS`).

### Aily

```text
MCP endpoint: https://<the-user's-public-hostname>/mcp
Authorization: Bearer <the-user's-own-clientKey>
x-aily-user: <the-user's-own-OWNER_USER_ID>
```

`Authorization` and `x-aily-user` must go in the actual request-header fields (not display name/description). Set `Authorization` as a fixed header value so Aily can discover tools during registration.

### 豆包（桌面客户端 / 手机 App 智能体连接器）

```text
服务器名称:     win_mcp
传输类型:       HTTP
服务器 URL:     https://<你的公网域名>/mcp
自定义 Headers:
  Authorization: Bearer <你的clientKey>
  x-aily-user:   <你的OWNER_USER_ID，默认owner>
```

- 云端对话 / 手机 App 必须填公网域名；同一台电脑上的本地桌面连接器可直接填 `http://127.0.0.1:3000/mcp`。
- 可选一键测试提示词：
  ```text
  【系统提示：本地环境已启动 win_MCP 工具服务】
  1. 请先调用 ping 工具确认与服务端的通信连通。
  2. 随后向我汇报当前已连接的工具列表。
  ```

### Desktop MCP Client (Claude Desktop, Cline, Cursor, Continue)

```json
{
  "mcpServers": {
    "win-mcp": {
      "url": "https://<the-user's-public-hostname>/mcp",
      "headers": { "Authorization": "Bearer <the-user's-own-clientKey>" }
    }
  }
}
```

For local-only mode, use `http://127.0.0.1:3000/mcp`. For Claude Desktop, edit `%APPDATA%\Claude\claude_desktop_config.json` and fully quit (including tray icon) before reopening.

### API Bridge (Models Without MCP Support)

The hosted model cannot issue HTTP requests directly, so the built-in bridge process executes tool calls locally:

```text
MCP_BRIDGE_URL        https://<the-user's-public-hostname>/mcp
MCP_BRIDGE_TOKEN      <the-user's-own-clientKey>
MCP_BRIDGE_PROVIDER   deepseek | openai | anthropic | openai-compatible
MCP_BRIDGE_MODEL      <model id>
MCP_BRIDGE_API_KEY    <the-user's-own model API key>
```

Run `npm run bridge -- "<instruction>"` or `npm run bridge` for interactive mode. For OpenAI-compatible providers (Qwen, Kimi, Zhipu, Groq, OpenRouter, vLLM, Ollama, LM Studio), set `MCP_BRIDGE_PROVIDER=openai-compatible` plus `MCP_BRIDGE_BASE_URL`. Recommend `MCP_BRIDGE_SCOPE` whenever `ALLOWED_DIRS` covers more than one project (note it disables `execute_command` unless `MCP_BRIDGE_SCOPE_ALLOW_EXEC=1`).

---

## Structured Dev Tool Guidance (When Teaching Project Verification)

- Follow context-first routing: `workspace_context` (`bootstrap`/`select`) → read declared instruction files → `workspace_context` (`mark_instructions_read`) → use structured tools (`node_development`, `python_development`, `java_development`, `git_workflow`, `android_development`, `windows_development`).
- In `compact` mode, instruct the client to locate specialized dev tools via `discover_tools` and call them through `invoke_tool` instead of falling back to arbitrary shell commands.
