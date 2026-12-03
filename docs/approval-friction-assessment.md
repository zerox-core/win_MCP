# WinMCP 审批精简评估

**状态：已实现本机 `OWNER_CLIENT_ID` 绑定；按配方复用授权仍是提案。默认命令审批不变。**

## 现状

- [传输鉴权](../src/security/auth.ts)从有效配对密钥解析客户端 ID，[请求上下文](../src/security/requestContext.ts)只允许本机绑定的客户端声明 owner 身份。共享令牌和单独的请求头都不具备 owner 权限。
- [客户端登记册](../src/security/clientPairing.ts#L236)已经有稳定 ID 和可单独吊销的键信息。放宽权限应绑定这个 ID，而不是可重复的标签或任意客户端请求头。
- [目录兼容回退](../src/security/directoryAuthorization.ts#L156)仍需显式确认，且目录授权与命令审批是两回事。[完整命令审批](../src/tools/command.ts#L40)绑定命令与工作目录；可执行程序名不适合作为信任范围。

## 方案 A：绑定客户端身份

1. 在[登记册](../src/security/clientPairing.ts)新增只供本机管理员配置的权限描述，默认无额外权限。有效配对密钥验证后返回最小 principal（稳定客户端 ID、保守的权限集合），不向工具传递原始凭据。经过吊销的客户端下次请求立即拒绝，不缓存授权。
2. 在[鉴权中间件](../src/security/auth.ts)验证 principal 后注入[请求上下文](../src/security/requestContext.ts)，供新策略使用；不把头或查询参数识别为新策略的身份来源。共享根密钥、文档共用密钥、旧记录和兼容回退不得因填写 `owner` 头取得新权限。保留现有默认行为；按客户端能力逐步迁移，限制变更只能在本机进行。
3. 在[审批存储和校验](../src/security/approval.ts)中将新授权键绑定 principal、工具、动作和具体对象与版本；需审批的状态、审批重放及审计保持可区分客户端。刷新或重新配对不自动继承旧授权。

验收：两把有效密钥带相同 `owner` 头，只有预先绑定的 ID 可使用新权限；伪造头或查询参数无效；无权限密钥、吊销密钥、共享密钥都不能使用该路径；原有连接未迁移时仍使用旧默认审批。回滚：关掉新的 opt-in 策略、撤销授权记录，保留已登记客户端。

## 方案 B：固定工作区配方

- 复用[工作区目录文件](../config/local-workspaces.example.json)的 `workspaces[].recipes[]`（`id`、`label`、`packageManager`、`steps`）。真实配置放 `APPROVAL_DATA_DIR/local-workspaces.json` 或该受保护目录内配置的 `LOCAL_WORKSPACE_CATALOG_PATH`，[不能由 MCP 调用方编辑](../src/config.ts#L243)。当前[内置步骤](../src/development/workspaces/types.ts#L14)只有 PNPM 的类型检查、lint、选择测试和构建，`run_local_workflow` 目前仍要求[每次确认](../src/tools/localWorkflows.ts#L141)。
- 首批试点固定一个已授权工作区的类型检查或明确列举的本地测试，不能接受调用方自定义命令、可执行文件、环境、工作目录或任意参数。Git 只读查询可先复用 `git_status`、`git_diff` 或固定结构化工具；服务启动优先复用 [local_dev_server](../src/tools/localDevServer.ts)，限定为回环、指定服务和端口范围。不要为 `codex`、`node`、`npm`、`npx`、任意 `git` 命令开放通配预批准，也不将提交、推送、依赖安装或云端部署纳入首批配方。
- 若决定追加短期复用授权，单独实现本机批准记录，将其绑定到 `clientId + workspaceId + canonicalRoot + recipeId + recipeDigest + approvedInputDigest + expiry`。配方应保留精确目录检查、队列、超时、取消和审计。低风险操作才能默认复用；目录失权、客户端吊销、超范围参数、配方变更或授权到期都回到显式审批或拒绝。
- 配方名称固定不代表执行内容固定。包管理器脚本和测试都会执行仓库代码。若远端有写权限，同一个客户端可能改变即将执行的内容。因此自动复用只应针对可信工作树：在验收时锁定可执行工具、脚本、锁文件和相关代码的版本或经过审核的只读快照；检测漂移后要求重新批准。日常可写工作树在此之前保持单次审批。

验收：固定配方正常、重复调用只在授权范围内有效；改变入口脚本、测试选择、目录或配方即不能复用；默认权限下越界、重放、修改配方和执行未登记命令均失败。回滚：删除 opt-in 授权或禁用对应配方，保持现有工作区登记和审批设置。

## 落地顺序

复用工作区选择、结构化 Git 和现有配方，先减少每条命令都走通用 shell 的情况。若仍需减少弹窗，可在已绑定身份的基础上，用一个低风险配方试点短期授权；通过身份隔离、版本变化和撤销测试后再启用。当前测试 OAuth 入口只开放 `ping`，不承载任何上述生产权限。
