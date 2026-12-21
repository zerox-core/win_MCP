import type { WinMcpExtension } from "./contract.js";
import { transferPlan } from "./community/transferPlan.js";

/**
 * Community & experimental extension registry.
 *
 * Contributors may register non-core extensions here by importing modules from
 * `./community/<name>.js`. Every registered extension is automatically validated
 * by `src/extensions/loader.ts` and `test/extension-contract.test.mjs`, wrapped
 * in centralized auth + concurrency controls, and routed to `discover_tools` in
 * compact profile so core WinMCP tools remain uncluttered.
 */
export const COMMUNITY_EXTENSIONS: ReadonlyArray<WinMcpExtension> =
  process.env.WINMCP_TRANSFER_PLAN === "1" ? [transferPlan] : [];
