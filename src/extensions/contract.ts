import type {
  CallToolResult,
  InputRequiredResult,
  ServerContext,
  ToolAnnotations,
} from "@modelcontextprotocol/server";
import type { z } from "zod";

export const EXTENSION_TOOL_PREFIX = "ext_";
export const EXTENSION_ID_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/;
export const EXTENSION_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
export const EXTENSION_TOOL_NAME_PATTERN = /^ext_[a-z][a-z0-9_]{2,63}$/;

export type ExtensionAccessLevel = "owner" | "authenticated";
export type ExtensionConcurrencyClass = "default" | "command" | "search" | "fetch" | "artifact";
export type ExtensionToolResult = CallToolResult | InputRequiredResult;

export interface ExtensionToolDefinition<TShape extends z.ZodRawShape = z.ZodRawShape> {
  /**
   * Tool name registered on the MCP server.
   * Must start with `ext_<normalizedExtensionId>_` (where hyphens in id become underscores).
   */
  name: string;
  description: string;
  inputSchema: TShape;
  /**
   * Authorization gate enforced centrally by the extension loader.
   * Defaults to `"owner"` so community extensions cannot expose privileged
   * host capabilities to non-owner clients by accident.
   */
  access?: ExtensionAccessLevel;
  /**
   * Concurrency class enforced via `runTool`. Extensions cannot request `"ungated"`.
   */
  concurrency?: ExtensionConcurrencyClass;
  /**
   * Mark true only for strictly read-only, non-destructive, idempotent tools.
   * Defaults to false (conservative open-world change annotations).
   */
  readOnly?: boolean;
  /**
   * Optional annotation overrides (cannot weaken destructive/openWorld defaults unless readOnly=true).
   */
  annotations?: Partial<ToolAnnotations>;
  handler: (
    args: z.infer<z.ZodObject<TShape>>,
    ctx: ServerContext,
  ) => Promise<ExtensionToolResult> | ExtensionToolResult;
}

export interface WinMcpExtension {
  /** Unique lowercase identifier, e.g. `desktop-notes` or `obs_helper`. */
  id: string;
  /** Strict SemVer `X.Y.Z`. */
  version: string;
  /** Short one-line summary of what this extension provides. */
  description: string;
  /** Maintainer GitHub handle, e.g. `@AresMyL`. */
  owner?: string;
  /** Tools exposed by this extension. All tools are deferred in compact profile. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tools: ReadonlyArray<ExtensionToolDefinition<any>>;
}

export function normalizeExtensionNamespace(id: string): string {
  return id.replace(/-/g, "_");
}

export function defineExtension(extension: WinMcpExtension): WinMcpExtension {
  return extension;
}
