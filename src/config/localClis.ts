import fs from "node:fs";
import path from "node:path";

export interface LocalCliEntry {
  name: string;
  summary: string;
  example?: string;
  longRunning?: boolean;
}

export function loadLocalCliRegistry(configPath?: string): LocalCliEntry[] {
  const target =
    configPath ??
    process.env.LOCAL_CLI_REGISTRY_PATH ??
    path.resolve(process.cwd(), "config", "local-clis.json");
  try {
    if (!fs.existsSync(target)) return [];
    const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as { clis?: unknown[] };
    if (!Array.isArray(parsed?.clis)) return [];
    const entries: LocalCliEntry[] = [];
    for (const item of parsed.clis) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      const summary = typeof rec.summary === "string" ? rec.summary.trim() : "";
      if (!name || !summary) continue;
      entries.push({
        name,
        summary,
        example: typeof rec.example === "string" && rec.example.trim() ? rec.example.trim() : undefined,
        longRunning: Boolean(rec.longRunning),
      });
    }
    return entries;
  } catch {
    return [];
  }
}

export function formatLocalCliHint(entries: LocalCliEntry[]): string {
  if (entries.length === 0) return "";
  const items = entries.map((e) => {
    const parts = [e.name];
    if (e.example) parts.push(`(${e.example})`);
    return parts.join(" ");
  });
  return ` Local CLIs: ${items.join("; ")}.`;
}
