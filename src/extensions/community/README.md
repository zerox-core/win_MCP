# WinMCP 扩展开发指南（Community Extensions）

本目录用于存放非核心、独立演进的扩展工具。通过统一协议接口 `WinMcpExtension` 接入，避免直接修改核心代码（`src/index.ts`、`src/security/`、`src/tools/`）。

## 1. 约束规则（CI 自动强制校验）

1. **命名空间隔离**：
   - 扩展 `id` 需符合 `/^[a-z][a-z0-9_-]{1,31}$/`（例如 `my-helper`）。
   - 工具名必须以 `ext_<normalized_id>_` 开头（连字符 `-` 转为 `_`，例如 `ext_my_helper_ping`）。
2. **默认延迟发现**：
   - 扩展工具不会加入 `CORE_TOOL_NAMES`，在 `MCP_TOOL_PROFILE=compact` 下自动归入 `discover_tools` + `invoke_tool`，不占满客户端主工具栏。
3. **统一安全与并发托管**：
   - 加载器会自动套用 `authorizeOwnerToolCall`（默认仅 owner 可用；如确需所有已认证客户端调用，可显式声明 `access: "authenticated"`）与 `runTool` 并发/脱敏审计日志。
   - 扩展不可申请 `"ungated"` 并发槽，不可修改核心权限或目录白名单。

## 2. 最小示例

1. 在 `src/extensions/community/sampleHelper.ts` 创建扩展：

```ts
import { z } from "zod";
import { defineExtension } from "../contract.js";
import { toolJson } from "../../tools/results.js";

export const sampleHelperExtension = defineExtension({
  id: "sample-helper",
  version: "0.1.0",
  description: "Example community extension.",
  owner: "@your-github-handle",
  tools: [
    {
      name: "ext_sample_helper_echo",
      description: "Echo a short string.",
      readOnly: true,
      inputSchema: {
        text: z.string().min(1).max(200),
      },
      handler: async ({ text }) => toolJson({ ok: true, echo: text }),
    },
  ],
});
```

2. 在 `src/extensions/registry.ts` 中导出注册：

```ts
import { sampleHelperExtension } from "./community/sampleHelper.js";
export const COMMUNITY_EXTENSIONS = [sampleHelperExtension];
```

3. 在 `test/extensions/` 下补充对应单测，运行 `npm test` 验证通过后提 PR。
