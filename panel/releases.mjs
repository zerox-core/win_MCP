import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { UpgradeError } from "./upgrade.mjs";

const run = promisify(execFile);
const repo = "zerox-core/win_MCP";
const tag = /^v(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const maxBytes = 200 * 1024 * 1024;
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
function ensure(value, message) {
  if (!value) throw new UpgradeError(message);
}
export function compare(a,b) {
  ensure(tag.test(a) && tag.test(b), "版本号无效。");
  const x = a.slice(1).split(".").map(Number);
  const y = b.slice(1).split(".").map(Number);
  return x[0]-y[0] || x[1]-y[1] || x[2]-y[2];
}
export function version(dir) {
  const v = "v"+json(path.join(dir,"package.json")).version;
  ensure(tag.test(v), "运行版本无效。");
  return v;
}
const directory = home => path.join(home,"versions");
const pointer = home => path.join(directory(home),"active.json");
export function slot(home, name) {
  if (name === "base") return home;
  ensure(/^v\d+\.\d+\.\d+-[a-f0-9-]{36}$/.test(name), "版本目录无效。");
  const dir = path.join(directory(home),name);
  ensure(fs.lstatSync(dir).isDirectory() && name.startsWith(version(dir)+"-"),"本地版本不可用。");
  return dir;
}
export function selection(home) {
  if (!fs.existsSync(pointer(home))) return {current:"base",previous:null};
  return json(pointer(home));
}
function select(home, next) {
  fs.mkdirSync(directory(home),{recursive:true});
  const file = pointer(home);
  fs.writeFileSync(file+".tmp",JSON.stringify(next));
  fs.renameSync(file+".tmp",file);
}
export function info(home) {
  const s = selection(home);
  const local = version(slot(home,s.current));
  let previous = null;
  if (s.previous) {
    try {
      const v = version(slot(home,s.previous));
      if (v===s.previousVersion) previous=v;
    } catch { /* deleted fallback */ }
  }
  return {local,previous,active:s.current};
}

export function describe(data, installed) {
  const target = data.tag_name;
  ensure(!data.draft && !data.prerelease && tag.test(target),"未找到稳定版本。");
  const name = "WinMCP-"+target+"-win-x64.zip";
  const asset = data.assets?.find(a=>a.name===name && a.state==="uploaded");
  const behind = compare(target,installed.local);
  const url = "https://github.com/"+repo+"/releases/download/"+target+"/"+name;
  const ready = !!asset && asset.browser_download_url===url &&
    /^sha256:[0-9a-f]{64}$/.test(asset.digest) && asset.size>0 && asset.size<=maxBytes;
  return {ok:true,channel:"stable",...installed,target,
    state:behind<0?"ahead":!behind?"current":ready?"behind":"unavailable",
    digest:ready?asset.digest:null,bytes:ready?asset.size:0,url,
    notes:String(data.body||"").trim().slice(0,4000)};
}
export async function latest(home) {
  const response = await fetch("https://api.github.com/repos/"+repo+"/releases/latest",{
    headers:{"User-Agent":"WinMCP-release-check"},signal:AbortSignal.timeout(25000),redirect:"error"
  });
  ensure(response.ok,"GitHub 暂时无法返回正式版信息。");
  return describe(await response.json(),info(home));
}
export async function packagePlan(home, rollback) {
  const current = info(home);
  ensure(process.platform==="win32" && process.arch==="x64","运行包仅适用于 Windows x64。");
  if (rollback) {
    ensure(current.previous,"暂无可回滚版本。");
    return {channel:"stable",...current,target:current.previous,rollback:true,notes:"保留当前配置和任务数据，切换回上一个本地版本。"};
  }
  const plan=await latest(home);
  ensure(plan.state==="behind","暂无可安装的新正式版。");
  return plan;
}

export function verify(bytes,plan) {
  ensure(bytes.length===plan.bytes && "sha256:"+createHash("sha256").update(bytes).digest("hex")===plan.digest,
    "下载大小或 SHA-256 校验失败，已取消更新。");
}

const browserFiles = ["manifest.json","background.js","control-session.mjs","popup.html","popup.js"];

// Check actual slot contents, not the data directory or Chrome's cached copy.
export function verifyBrowserSlot(code, data, afterRestart=false) {
  const bridge = path.join(code,"browser-bridge");
  const extension = path.join(bridge,"extension");
  const legacy = path.resolve(code)!==path.resolve(data) && fs.existsSync(path.join(data,".git"));
  const stable = path.join(data,"browser-bridge",legacy ? "installed-extension" : "extension");
  const runtime = json(path.join(code,"runtime.json"));
  ensure(runtime.bridgeVersion && json(path.join(extension,"manifest.json")).version===runtime.bridgeVersion,
    "运行包内置浏览器插件版本不一致。");
  for (const rel of ["server/bridge-server.mjs","bb.mjs","bridge.ps1","README.md",...browserFiles.map(f=>"extension/"+f)]) {
    const stat=fs.lstatSync(path.join(bridge,rel));
    ensure(stat.isFile() && stat.size>0,"运行包浏览器桥文件不完整。");
  }
  if(afterRestart) {
    for (const file of browserFiles) {
      ensure(fs.readFileSync(path.join(extension,file)).equals(fs.readFileSync(path.join(stable,file))),
        "浏览器插件未同步到当前运行版本。");
    }
  }
}

async function stage(home,plan) {
  const fresh=await packagePlan(home,false);
  ensure(fresh.target===plan.target && fresh.digest===plan.digest && fresh.bytes===plan.bytes,"发布包已发生变化，请重新预览。");
  const response=await fetch(fresh.url,{signal:AbortSignal.timeout(180000)});
  ensure(response.ok && new URL(response.url).protocol==="https:","下载正式版失败。");
  const chunks=[];
  let total=0;
  for await (const chunk of response.body) {
    total+=chunk.byteLength;
    ensure(total<=plan.bytes,"下载大小超过预期。");
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks);
  verify(bytes,plan);
  fs.mkdirSync(directory(home),{recursive:true});
  const key=plan.target+"-"+randomUUID();
  const dest=path.join(directory(home),key);
  const zip=dest+".zip";
  const tar=path.join(process.env.SystemRoot,"System32","tar.exe");
  fs.writeFileSync(zip,bytes,{flag:"wx"});
  try {
    fs.mkdirSync(dest);
    await run(tar,["-xf",zip,"-C",dest],{windowsHide:true,timeout:120000});
    ensure(version(dest)===plan.target,"包内版本与发布标签不一致。");
    const manifest=json(path.join(dest,"runtime.json"));
    ensure(manifest.format===1 && manifest.platform==="win-x64" && manifest.tag===plan.target,"运行包不兼容。");
    verifyBrowserSlot(dest,home);
    for (const file of ["browser-bridge/server/bridge-server.mjs","browser-bridge/bb.mjs","dist/index.js","panel/server.mjs","oauth-prod/auth-server-prod.mjs","oauth-prod/bridge-prod.mjs"]) {
      await run(path.join(dest,"node.exe"),["--check",path.join(dest,file)],{windowsHide:true,timeout:15000});
    }
    return key;
  } finally { fs.unlinkSync(zip); }
}

export async function installPackage(home,plan,{guard,report,restart,download=stage,dataRoot}) {
  const old=selection(home);
  const current=info(home);
  ensure(current.active===plan.active && current.local===plan.local,"运行版本已变化，请重新检查。");
  if(dataRoot) {
    ensure(fs.realpathSync(home)!==fs.realpathSync(dataRoot),"请使用独立数据目录启动正式运行包，避免覆盖基础版本插件。");
  }
  await guard();
  report("install",plan.rollback?"正在核验上一版":"正在下载并校验 Windows 运行包");
  const name=plan.rollback?old.previous:await download(home,plan);
  ensure(name && version(slot(home,name))===plan.target,"目标版本已变化。");
  if(dataRoot) verifyBrowserSlot(slot(home,name),dataRoot);
  await guard();
  ensure(selection(home).current===old.current,"运行版本已变化。");
  report("switch","正在切换运行目录");
  select(home,{current:name,previous:old.current,previousVersion:current.local});
  try {
    await restart(false,plan.target);
    if(dataRoot) verifyBrowserSlot(slot(home,name),dataRoot,true);
    return {phase:"done",message:plan.rollback?"已回滚并通过健康检查":"正式版已更新并通过健康检查",backup:current.local};
  } catch {
    select(home,old);
    try {
      await restart(true,plan.local);
      if(dataRoot) verifyBrowserSlot(slot(home,old.current),dataRoot,true);
      return {phase:"rollback",message:"新版未通过健康检查，已恢复 "+plan.local};
    } catch {
      return {phase:"manual",message:"已恢复原版本指向，服务未通过健康检查，请重新启动守护进程。"};
    }
  }
}
