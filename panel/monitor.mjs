import fs from "node:fs";
import path from "node:path";

const DAY = 86400000;
const iso = s => s ? new Date(s * 1000).toISOString() : null;

export function tokenStats(tokens, now = Math.floor(Date.now() / 1000)) {
  const stats = new Map();
  for (const kind of ["access", "refresh"]) {
    for (const record of Object.values(tokens[kind] || {})) {
      const {client_id: id, exp, revoked, graceExp} = record || {};
      if (!id || !Number.isSafeInteger(exp) || exp <= 0 || exp > 1e11) continue;
      const stat = stats.get(id) || {authorized:true, activeToken:false, refreshValid:false,
        firstSec:Infinity, lastSec:0, accessCount:0, refreshCount:0, issued:[]};
      stats.set(id, stat);
      const access = kind === "access";
      const issued = exp - (access ? 900 : 30 * 86400);
      const end = access && Number.isFinite(graceExp) ? Math.min(exp, graceExp) : exp;
      stat[kind+"Count"]++;
      stat.firstSec = Math.min(stat.firstSec, issued);
      stat.lastSec = Math.max(stat.lastSec, issued);
      if (access) stat.issued.push(issued);
      if (revoked) continue;
      stat[kind+"End"] = Math.max(stat[kind+"End"] || 0, end);
      if (end > now) stat[access ? "activeToken" : "refreshValid"] = true;
    }
  }
  for (const stat of stats.values()) {
    stat.accessExpiresAt = iso(stat.accessEnd);
    stat.refreshExpiresAt = iso(stat.refreshEnd);
    stat.issuedAt = stat.issued.sort((a,b)=>b-a).slice(0,4).map(iso);
  }
  return stats;
}

// Old execution logs have no request ID. Never pair overlapping calls by guesswork.
export function parseExecutions(lines) {
  const inflight = new Map(), rows = [];
  for (const line of lines.split("\n")) {
    const match = /^(\S+) (?:INFO|WARN|ERROR) tool_execution_(start|end) (.+)/.exec(line);
    if (!match) {
      if (line.includes("WinMCP") || line.startsWith("Tools:")) inflight.clear();
      continue;
    }
    let event;
    try { event = JSON.parse(match[3]); } catch { continue; }
    const {name, outcome, concurrency} = event || {};
    const at = Date.parse(match[1]);
    if (!Number.isFinite(at) || typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(name)) continue;
    const key = name + "/" + concurrency;
    const pending = inflight.get(key);
    if (match[2] === "start") {
      inflight.set(key, pending ? {count:pending.count+1} : {count:1,at});
      continue;
    }
    if (pending && --pending.count === 0) inflight.delete(key);
    if (!["success","input_required","error"].includes(outcome)) continue;
    rows.push({at,name,outcome,ms:pending?.at <= at ? at-pending.at : null});
  }
  return rows;
}

export function summarize(rows, now = Date.now()) {
  const today = new Date(now).setHours(0,0,0,0);
  const bins = Array(144).fill(0);
  let total=0, success=0, errors=0, timed=0, elapsed=0;
  const recent = [];
  for (const row of rows) {
    if (row.at > now || row.at <= now-DAY) continue;
    bins[143-Math.floor((now-row.at)/600000)]++;
    recent.push(row);
    if (row.at < today) continue;
    total++;
    if (row.outcome === "success") success++;
    if (row.outcome === "error") errors++;
    if (row.ms != null) { timed++; elapsed+=row.ms; }
  }
  return {now,bins,total,success,errors,mean:timed?Math.round(elapsed/timed):null,
    recent:recent.slice(-200).reverse()};
}

let cache;
export function executionSummary(root) {
  const file = path.join(root,"logs","daemon-win-mcp.log");
  try {
    const {mtimeMs,size} = fs.statSync(file);
    if (cache?.mtimeMs !== mtimeMs || cache.size !== size || cache.file !== file) {
      const length = Math.min(size, 16*1024*1024);
      const bytes = Buffer.alloc(length);
      const fd = fs.openSync(file,"r");
      try { fs.readSync(fd,bytes,0,length,size-length); } finally { fs.closeSync(fd); }
      const rows = parseExecutions(bytes.toString("utf8"));
      cache = {file,mtimeMs,size,rows,partial:length<size};
    }
    return {...summarize(cache.rows),partial:cache.partial};
  } catch { return null; }
}

export function localRecords(dir) {
  const read = file => { try { return JSON.parse(fs.readFileSync(file,"utf8")); } catch { return null; } };
  const word = s => typeof s==="string" && /^[\w.-]{1,80}$/.test(s) ? s : null;
  const time = s => Number.isFinite(Date.parse(s)) ? Date.parse(s) : null;
  const approvals = read(path.join(dir,"approvals.json"))?.approvals;
  const grants = Array.isArray(approvals) ? approvals.filter(Boolean).map(a=>({
    tool:word(a.tool), kind:word(a.subjectKind), at:time(a.createdAt)
  })).sort((a,b)=>b.at-a.at) : [];
  const tasks = [];
  const folder = path.join(dir,"tasks");
  try {
    for (const entry of fs.readdirSync(folder,{withFileTypes:true}).filter(e=>e.isDirectory() && word(e.name)).slice(-500)) {
      const t = read(path.join(folder,entry.name,"metadata.json"));
      if (!t) continue;
      tasks.push({id:entry.name.slice(0,12),status:word(t.status),at:time(t.createdAt),
        code:Number.isInteger(t.exitCode)?t.exitCode:null});
    }
  } catch { /* no development task store yet */ }
  return {grants,tasks:tasks.sort((a,b)=>b.at-a.at)};
}
