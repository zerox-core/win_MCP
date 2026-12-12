# WinMCP 控制面板 · 接口文档

本地配置面板。MCP 服务启动后自动运行，用来回答三个问题：**这台机器现在能做什么、能改什么配置、客户端该填什么**。

- 地址：`http://127.0.0.1:3101/`
- 源码：`panel/`
- 启动：随 `scripts/winmcp-daemon.mjs` 一起托管，双击桌面「启动 WinMCP 穿透」后自动打开

### 手动检查上游更新

「系统设置 → 上游仓库」调用 `POST /api/updates/check`，使用 JSON 空对象 `{}`。接口固定查询 `zerox-core/win_MCP` 的 `main` 分支，与当前检出的 HEAD 比较。仅在点击时联网，不下载提交对象，不修改本地分支、工作区或 Git 配置。未提交的文件不参与比较。

成功时返回 `local`、`upstream` 短提交号、`checkedAt` 和 `state`。已同步、领先、落后、分叉分别为 `current`、`ahead`、`behind`、`diverged`，并提供两侧独有提交数。上游对象尚未获取为 `unseen`，无 Git 元数据为 `archive`，历史不完整为 `incomplete`。网络或 Git 不可用时返回 503 和简短错误信息。

工具目录按需读取 `panel/public/catalog.json`。工具注册或参数变化后，运行 `npm run build` 和 `node scripts/panel-catalog.mjs` 重新生成，使用 `node scripts/panel-catalog.mjs --check` 校验，同时更新 `panel/public/tools.js` 中的中文说明。

---

## 一、约束（前端设计时必须知道）

| 约束 | 说明 |
|---|---|
| **仅本机** | 只绑定 `127.0.0.1`，且校验 `Host` 头。只接受 `127.0.0.1:3101`、`localhost:3101`、`[::1]:3101`，其他一律 403（防 DNS rebinding） |
| **无鉴权** | 不需要 token。安全边界是"只有本机能访问" |
| **可写项有限** | 只有下表 schema 里的 20 个键能改。请求里出现未知键会被**静默忽略** |
| **密钥只读** | `AUTH_PIN`、`MCP_AUTH_TOKEN` 永远不会返回明文，只返回 `isSet` |
| **保存不改立即生效** | 写 `.env` 后需要重启服务，重启是独立按钮 |
| **无框架** | 当前是纯 HTML/JS/CSS，可直接替换 |

---

## 二、`GET /health`

存活探针。守护进程用这个判断面板是否需要重启，**前端不需要调用**。

```json
{ "ok": true, "service": "winmcp-panel", "status": "ok" }
```

---

## 三、`GET /api/state`

一次性返回页面需要的全部数据。前端轮询这个接口即可（当前实现每 4 秒一次）。

### 响应结构

```jsonc
{
  "ok": true,
  "envFile": "F:\\win_MCP\\.env",        // 配置文件位置，可展示
  "groups": ["身份与访问", "审批策略", "目录与限额", "隧道与对外"],

  "fields": [
    {
      "key": "AUTH_MODE",                 // 提交时的键名
      "label": "认证模式",                 // 展示用
      "kind": "enum",                     // bool | int | enum | list | text | secret
      "group": "身份与访问",               // 用 groups 里的值分组
      "help": "header：信任请求头里的身份…", // 说明文案
      "enum": ["header", "pin", "none"],  // 仅 kind=enum 时有
      "isSet": true,                      // 是否已配置（密钥类判断"是否设置过"）
      "value": "header",                  // 当前值；secret 类返回掩码或空串
      "masked": false                     // true 表示 value 是掩码不是真实值
    }
    // …共 20 项
  ],

  "services": [
    {
      "name": "MCP 服务",
      "port": 3000,
      "reachable": true,
      "status": "ok",                     // 来自服务自身 /health
      "service": "win-mcp",
      "version": "1.0.0",
      "toolCount": null,                  // 未带密钥时为 null（详见下方说明）
      "authEnabled": null,
      "authMode": null
    },
    { "name": "OAuth 授权服务", "port": 3012, "reachable": true },
    { "name": "OAuth 桥接", "port": 3020, "reachable": true }
  ],

  "clients": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "label": "muse-owner-dedicated",
      "createdAt": "2026-12-03T13:34:37.906Z",
      "lastUsedAt": "2026-12-05T10:08:36.231Z"   // 可能为 null（从未使用）
    }
  ],

  "capabilities": [
    {
      "area": "读写文件",
      "available": true,
      "detail": "3 个公共目录，3 个 owner 专属目录",
      "reason": null                      // available=false 时给出不可用原因
    },
    { "area": "执行命令", "available": true, "detail": "所有客户端都需要审批", "reason": null },
    { "area": "免审批命令", "available": true, "detail": "4 条命令，1 个受信客户端", "reason": null },
    { "area": "owner 专属工具", "available": true, "detail": "2 个 owner 客户端", "reason": null }
  ],

  "endpoints": {
    "local": "http://127.0.0.1:3000/mcp",
    "public": "https://mcp.example.com/mcp"  // 未配 PUBLIC_HOST 时为 null
  }
}
```

### 关于 `toolCount` 为 null

MCP 的 `/health` 设计如此：**不带密钥只返回存活状态，带密钥才返回完整诊断（含工具数、策略等）**。面板刻意不持有任何密钥，所以这两个字段恒为 `null`。

如果前端要显示工具数，两个选择：

1. 接受 `null`，只显示"服务在线"
2. 从 `capabilities` 推断（不精确）

**当前实现选 1。**

---

## 四、`POST /api/save`

保存配置。只写有变化的键。

### 请求

```jsonc
{
  "values": {
    "AUTH_MODE": "header",
    "MAX_READ_BYTES": "52428800",
    "OWNER_CLIENT_IDS": "22222222-2222-4222-8222-222222222222",
    "AUTH_PIN": ""          // 空串 = 不修改
  }
}
```

### 行为规则

| 情况 | 行为 |
|---|---|
| 键不在 schema 里 | **静默忽略**，不报错不写入 |
| `kind: "secret"` 且值为空串或掩码 | **不修改**（避免把掩码写进文件） |
| 值与当前值相同（归一化后） | 不写文件，不计入 `changed` |
| 校验失败 | 整体拒绝，**一个都不写**（原子性） |
| 值含换行符 | 拒绝（防注入额外配置项） |

归一化规则：`list` 类会去空格、去空项再比较；`int` 类转数字再比较。所以「重新输入一个只有空格差异的列表」不会被误报为变更。

### 响应（成功）

```jsonc
{
  "ok": true,
  "changed": ["RATE_LIMIT_PER_MIN"],   // 实际写入的键
  "restartRequired": true,
  "note": "已写入 .env。重启服务后生效。"
}
```

无变化时：

```jsonc
{ "ok": true, "changed": [], "restartRequired": false }
```

### 响应（失败）

```jsonc
{ "ok": false, "error": "RATE_LIMIT_PER_MIN 不能大于 100000", "changed": [] }
```

---

## 五、`POST /api/restart`

重启整个守护栈（MCP + OAuth 授权 + 桥接 + 隧道 + 面板自身）。

**会断开所有客户端几秒**，前端必须二次确认。

无请求体。

### 响应

```jsonc
{ "ok": true, "output": "WinMCP daemon stopped.\nWinMCP daemon starting. PID: 12345\n…" }
```

失败时 `ok: false` 并带 `error` / `output`。

> 面板自身也在被重启的范围内。请求会先返回，随后面板进程被替换——**前端收到响应后应重新拉取 `/api/state`，而不是假设连接一直有效**。

---

## 六、可配置项一览（20 项）

前端可以按 `group` 分组渲染。`kind` 决定控件类型。

### 身份与访问

| key | kind | 说明 |
|---|---|---|
| `AUTH_MODE` | enum: `header`/`pin`/`none` | 认证模式 |
| `OWNER_USER_ID` | text | owner 用户名 |
| `OWNER_CLIENT_ID` | list | owner 客户端 UUID（单个） |
| `OWNER_CLIENT_IDS` | list | owner 客户端 UUID（多个，与上项合并） |
| `TRUSTED_COMMAND_CLIENTS` | list | 受信命令客户端 |
| `TRUSTED_COMMAND_ALLOWLIST` | list | 免审批命令白名单 |
| `AUTH_PIN` | **secret** | PIN，永不回显 |
| `MCP_AUTH_TOKEN` | **secret** | 共享令牌，永不回显 |

### 审批策略

| key | kind | 说明 |
|---|---|---|
| `OWNER_COMMAND_POLICY` | enum: `approval`/`direct` | owner 命令策略 |
| `GIT_COMMAND_POLICY` | enum: `approval`/`soft_owner` | Git 命令策略 |
| `DIRECTORY_APPROVAL_FALLBACK` | enum: `deny`/`owner` | 目录越界回退 |
| `CONSENT_ABSOLUTE_PATH` | enum: `allow`/`confirm`/`deny` | 绝对路径确认 |
| `CONSENT_SENSITIVE_FILE` | enum: `allow`/`confirm`/`deny` | 敏感文件确认 |

### 目录与限额

| key | kind | 说明 |
|---|---|---|
| `ALLOWED_DIRS` | list | 公共可访问目录 |
| `OWNER_DEFAULT_DIRS` | list | owner 专属目录 |
| `MAX_READ_BYTES` | int (1KB–1GB) | 单文件读取上限 |
| `MAX_WRITE_BYTES` | int (1KB–1GB) | 单文件写入上限 |
| `RATE_LIMIT_PER_MIN` | int (1–100000) | 每分钟请求上限 |
| `COMMAND_TIMEOUT_MS` | int (1s–1h) | 命令默认超时 |

### 隧道与对外

| key | kind | 说明 |
|---|---|---|
| `PUBLIC_HOST` | text | 公网域名 |

---

## 七、`capabilities` 的语义

这不是静态列表，而是**从当前 `.env` 推导出的真实能力**。前端应该突出展示，因为这是"打开页面就知道自己能干什么"的核心。

四项固定：

| area | `available` 为真的条件 | `detail` 含义 |
|---|---|---|
| 读写文件 | 配了 `ALLOWED_DIRS` 或 `OWNER_DEFAULT_DIRS` | 各自目录数量 |
| 执行命令 | 恒为真（命令工具本身总存在） | 当前审批策略描述 |
| 免审批命令 | `TRUSTED_COMMAND_CLIENTS` 和 `TRUSTED_COMMAND_ALLOWLIST` 都非空 | 命令数与受信客户端数 |
| owner 专属工具 | `OWNER_CLIENT_ID` 或 `OWNER_CLIENT_IDS` 非空 | owner 客户端数 |

`available: false` 时 `reason` 会说明缺什么，前端应直接把 `reason` 显示给用户。

---

## 八、前端设计交接说明

当前实现（`public/`）是**功能验证版**，职责是把所有接口跑通并有基本可用性。设计重做时：

### 必须保留的行为

1. **保存后重新拉 `/api/state`**，不要本地假设成功
2. **`kind: "secret"` 的输入框留空表示不修改**，不要回填掩码
3. **重启前二次确认**（会断所有客户端）
4. **`capabilities` 的 `reason` 要显示出来**，这是用户排查"为什么不能用"的唯一途径
5. **复制按钮**：端点地址和客户端 ID 都要能一键复制

### 可以自由改的

- 布局、配色、字体、间距
- 是否用框架
- 分组折叠、搜索、字段排序
- 能力矩阵的展示形式（表格 / 卡片 / 图标）
- 轮询频率（当前 4 秒）

### 注意

- 页面无鉴权，**不要引入外部 CDN 或第三方脚本**（会引入不必要的信任面，且断网不可用）
- 所有字段的 `help` 文案已经写好，直接展示即可，不要重写（描述的是安全语义，改错会误导用户）

---

## 九、手动调试

```powershell
# 看当前状态
curl http://127.0.0.1:3101/api/state

# 改一个值
curl -X POST http://127.0.0.1:3101/api/save `
  -H "Content-Type: application/json" `
  -d '{"values":{"RATE_LIMIT_PER_MIN":"240"}}'

# 重启
curl -X POST http://127.0.0.1:3101/api/restart
```

---

## 十、故障排查

| 现象 | 原因 |
|---|---|
| 页面打不开 | 守护没在跑 → 双击「启动 WinMCP 穿透」 |
| 服务状态全是灰点 | MCP/OAuth 子进程没起来，看 `logs/daemon.log` |
| 保存提示"没有变化" | 提交的值与当前值归一化后相同 |
| 保存成功但行为没变 | 需要点「重启服务」才生效 |
| 改了 owner 但客户端仍 `OWNER_REQUIRED` | 客户端的 `userId` 请求头必须等于 `OWNER_USER_ID` |
