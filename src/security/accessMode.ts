const raw = process.env.WINMCP_ACCESS_MODE?.trim() || "legacy";
if (!["legacy", "readonly", "standard", "trusted", "open"].includes(raw)) {
  throw new Error("Invalid WINMCP_ACCESS_MODE");
}
export const accessMode = raw;
const queries = new Set(["auth", "ping", "read_file", "get_file_info", "list_directory", "search_files"]);

export function allowsTool(name: string): boolean {
  return accessMode !== "readonly" || queries.has(name);
}
