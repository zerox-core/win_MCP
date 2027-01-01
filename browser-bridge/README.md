# 浏览器桥（browser-bridge）

让 agent 直接操控你正在使用的 Chrome，**不重启浏览器、不装第三方插件、不触发 `navigator.webdriver`**。

## 为什么不用 `--remote-debugging-port`

| | 调试端口方案 | 本方案 |
|---|---|---|
| 需要重启 Chrome | 是 | **否** |
| 多账户（多 profile）同时可控 | 不能（一个进程一个 profile） | 每个 profile 装一次即可 |
| `navigator.webdriver` | `true`，站点可指纹识别 | **`false`**（扩展内 `chrome.debugger`） |
| 影响你日常使用 | 会 | 只在附加期间显示「此标签页正在被调试」 |

这跟飞书 `Aily AI Browser Operator` 扩展是同一原理：用扩展的 `debugger` 权限在**进程内部**访问 DevTools 协议。

## 架构

```
agent ──HTTP(loopback)──▶ bridge-server :9334 ──WebSocket──▶ 扩展(每个 profile 一份)
                                                                  └─chrome.debugger─▶ 当前标签页
```

扩展主动外连，所以不需要在浏览器侧开任何入站端口，也不用把扩展 ID 写死。

## 安装

### Windows 正式包（无需另装 Git 或 Node.js）

启动 WinMCP，在浏览器管理区打开插件目录。首次使用，在每个需要接入的 Chrome 配置中打开 `chrome://extensions`，开启开发者模式，选择「加载已解压的扩展程序」，选中刚打开的稳定目录（数据目录下的 `browser-bridge/extension`），按 Chrome 提示确认权限。无需另行启动服务。检查徽标 ON 和面板中的版本、连接数量。仅授权可信配置。

升级或回滚后，服务会从所选版本同步代码，不替换已有配对令牌。若版本不一致或未知，逐个配置点击扩展卡片上的「重新加载」，核对版本。若之前从临时目录安装，先停止并停用旧扩展，再从稳定目录加载一次；不要同时运行两份扩展。使用旧 Git 工程作为数据目录且运行包与之分离时，请改用面板打开的 `browser-bridge/installed-extension`，避免覆盖原工作区源码。旧安装选择原数据目录，保留原有 `browser-bridge/server/bridge-token.txt`。勿分享令牌或自动生成的 `auto-config.json`。如配置过自定义端口或配对信息，可在弹窗内核对。

### 源码开发

从项目根目录执行 `node browser-bridge/server/bridge-server.mjs`。仅在服务未运行时启动。使用独立数据目录时设置 `WINMCP_DATA_ROOT`，服务端口由 `BRIDGE_PORT` 指定。首次运行自动创建配对文件。

## 用法

```powershell
$tok = (Get-Content .\browser-bridge\server\bridge-token.txt -Raw).Trim()
$h = @{ Authorization = "Bearer $tok" }

# 看哪些 profile 连着
Invoke-RestMethod http://127.0.0.1:9334/profiles -Headers $h

# 读页面
Invoke-RestMethod http://127.0.0.1:9334/exec -Method Post -Headers $h -ContentType 'application/json' -Body (@{
  op = "snapshot"
} | ConvertTo-Json -Compress)
```

支持的 `op`：`status` `tabs` `activateTab` `navigate` `snapshot` `click` `type` `press` `scroll` `evaluate` `screenshot` `wake` `detach`

| op | 参数 | 说明 |
|---|---|---|
| `snapshot` | `maxText`, `maxNodes` | 返回 url / title / 可见文本 / 可交互元素清单（带 `i` 序号） |
| `click` | `index` 或 `selector` | `index` 来自上一步 snapshot |
| `type` | `index`/`selector`, `text`, `replace`, `submit` | 用 `Input.insertText`，走真实输入路径 |
| `navigate` | `url` | 仅 http(s) |
| `evaluate` | `expression`, `awaitPromise` | 在页面上下文执行 |
| `screenshot` | `resolution?` | 返回完整可见区域的 PNG。默认 `1080p` 等比缩至 1920×1080 以内，小图保持原尺寸。设为 `original` 保留原始像素 |
| `wake` | `tabId` | 请求一个微小画面并丢弃，只返回执行状态。不会主动切换、刷新标签或生成预览 |
| `detach` | 结束该浏览器配置当前的控制任务，立即释放调试连接 |

### 截图范围与唤醒

截图范围始终是标签页当前可见区域，不包括桌面、浏览器工具栏或滚动区域之外的内容。点击坐标仍用 CSS 像素。若结果含 `dimensions.viewportWidth` 和 `viewportHeight`，可分别按可见区域宽高与图片宽高的比例换算。旧扩展、缩放页面和非整数边界可能由桥服务在后台缩图，需要先执行 `npm run build`。后台最多同时缩放两张，每张原图不超过 3400 万像素，单边不超过 16384。

扩展 0.2.3 在截图等待超过 100 毫秒时，也会检查选中标签所在的页面是否因窗口最小化等原因不可见。对于后台标签或无法确认可见的页面，扩展会短暂请求 Chrome 更新画面，无需切换标签或将窗口置前，也不会转发录屏帧。

从扩展收到请求开始计时，排队时间计入限时。`wake` 限时 9 秒，`screenshot` 和普通 `evaluate` 限时 12 秒，等待 Promise 的 `evaluate` 限时 29 秒。排队时已过期的请求不会派发。执行中超时会结束当前控制会话，让同一会话的排队任务失效。已发出的操作可能已生效，请先核对页面状态再决定是否重试。

桥最多并行缩放两张 PNG，另外最多四张等待三秒，等待队列的 Base64 总长度上限为 32 Mi 个字符。超限或等待超时会返回 503。

在扩展管理页重新加载扩展后，查 `profiles` 确认目标的 `captureProtocol` 为 1。多配置时同时指定 `profile` 与 `tabId`。只在确有需要时调用一次 `wake`，随后检查实际页面状态。成功仅表示微型截图完成，无法保证页面恢复或网络连通。工具沿用原控制会话，完成后调用 `detach`。

### 任务期间的控制横幅

首次页面操作会连接调试器。后续操作复用连接，切换标签时先接入新标签再释放旧标签。查看配置、枚举标签和查询状态不会开启控制或延长空闲时间。

任务完成、出错退出或交给用户登录时，调用 `browser_control` 的 `detach`，或运行 `node bb.mjs detach --profile <配置名>`。没有收到结束信号时，最后一步完成后空闲 45 秒自动释放。桥接断开也会释放。

点击 Chrome 横幅的「取消」或扩展弹窗的「停止控制」会暂停该配置并取消排队操作。再次使用时在扩展弹窗点「恢复控制」。

### 后台自动化时，手动切换标签页卡顿怎么办？

多个窗口或配置可能共用一个 Chrome 界面线程。先区分点击后标签栏迟迟不响应，还是标签已选中、页面内容迟迟未绘制。前者可先减少桥请求，后者还需检查页面渲染和合成。

以下是现有 `browser_control` 的调用示例，每行是一次独立调用的参数。用实际返回的配置名和正整数标签 ID 替换示例值。

```jsonl
{"action":"profiles"}
{"action":"tabs","profile":"example","allWindows":true}
{"action":"snapshot","profile":"example","tabId":42,"maxText":512,"maxNodes":10}
```

- **固定目标。** 只需查找标签时用 `tabs`，无需激活或截图。操作前核对目标，失效后重新枚举，不要随用户切换改用当前页。
- **按完成时间轮询。** 同一任务的同一项检查只留一个未完成请求。可从完成后等 1 秒开始，连续无变化时逐步延至 2、4、8 秒，出现变化后恢复。多配置错开起始时间，按任务截止时间缩短等待或结束。不要补发错过的轮次。
- **按需截图。** `maxText` 和 `maxNodes` 限制快照输出，仍可能触发全页读取。需要视觉判断时再用 `screenshot`。连续操作复用连接，避免每一步都 `detach`。
- **给人工操作留出时间。** 手动切换标签时可在调用方暂停非必要检查。多个任务共用配置时协调交接，`detach` 结束的是该配置的控制会话。用户明确取消后停止发送操作。

#### 超时后先核对执行结果

直接调用 `/exec` 时，`timeoutMs` 和 `op` 同级。MCP 工具没有这个输入参数。外层等待要给传输和返回结果留出时间。调用方放弃等待或桥返回超时，都不能证明扩展已停止执行。尤其是点击、输入和提交，结果不明确时不要自动重放。

#### 如何验证

用独立测试配置和两个静态页，固定窗口大小和目标，分别测试空闲、定时快照、增加定时截图、按需截图和自适应轮询。每次只改变一项，同时记录手动切换延迟、任务耗时和重复操作次数。

通过 `profiles` 观察的 `pending` 仅表示桥仍在等待的响应数，不能据此推断扩展队列长度或 CPU 占用。反馈只附汇总数据，省略原始响应、页面内容、截图和配置标识。具体实验、改动建议和验收矩阵见源码仓库的 [浏览器响应性设计提案](https://github.com/zerox-core/win_MCP/blob/main/docs/specs/browser-responsiveness.md)。

## 安全边界

- 只监听 `127.0.0.1`，除健康状态外所有 HTTP 调用必须带 token
- 附加期间 Chrome 会显示「此标签页正在被调试」——**这是可见的，不是偷偷操作**
- 不碰 `chrome://`、`edge://`、`about:` 等浏览器内部页面
- 服务不会持久化任何页面内容；`screenshot` 只在响应里返回

## 卸载

`chrome://extensions` 移除扩展 → 停掉 bridge-server 进程。没有任何残留注册表项或后台服务。

## 已知限制

- 同一配置的控制操作串行执行，切换完成后只保留一个目标标签。连接期间其他调试工具可能需要等待释放。
- 页面跳转后需要重新 `snapshot`（元素序号会变）
- 若目标站点有自己的自动化检测（行为分析），仍可能识别出非人类节奏
