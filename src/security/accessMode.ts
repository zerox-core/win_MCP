import { WINMCP_ACCESS_MODE } from "../config.js";

export const accessMode = WINMCP_ACCESS_MODE;
const queries = new Set(["auth", "ping", "read_file", "get_file_info", "list_directory", "search_files"]);

export function allowsTool(name: string): boolean {
  return accessMode !== "readonly" || queries.has(name);
}
