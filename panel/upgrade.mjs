import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { checkUpstream, compareHeads, fetchOfficial } from "./updates.mjs";

const run = promisify(execFile);
const okHash = s => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
export class UpgradeError extends Error {}
function requireState(value, message) {
  if (!value) throw new UpgradeError(message);
}

export const updateDir = root => path.join(root, process.env.WINMCP_RUNTIME_HOME && process.env.WINMCP_RUNTIME_HOME !== root ||
  !fs.lstatSync(path.join(root,".git"),{throwIfNoEntry:false})?.isDirectory() ? "logs" : ".git", "winmcp-updates");
const statusFile = root => path.join(updateDir(root), "status.json");
export function readStatus(root) {
  try {
    const status = JSON.parse(fs.readFileSync(statusFile(root), "utf8"));
    if (status.running) {
      try { process.kill(status.pid, 0); }
      catch (e) {
        if (e.code === "ESRCH") return { ...status, running:false, phase:"interrupted", message:"更新进程已中断，请检查工作区和备份。" };
      }
    }
    return status;
  } catch { return null; }
}

export function saveStatus(root, data) {
  const file = statusFile(root);
  fs.writeFileSync(file+".tmp", JSON.stringify({...data, updatedAt:new Date().toISOString()}));
  fs.renameSync(file+".tmp",file);
}

export function gitAt(root, extra={}) {
  return async (...args) => (await run("git",args,{
    cwd:root, windowsHide:true, timeout:90000, maxBuffer:4*1024*1024,
    env:{...process.env,GIT_TERMINAL_PROMPT:"0",GCM_INTERACTIVE:"never",GIT_NO_LAZY_FETCH:"1",...extra}
  })).stdout.trim();
}

export function supervised(root, parent) {
  try {
    const lock=JSON.parse(fs.readFileSync(path.join(root,"logs","winmcp-daemon.lock"),"utf8"));
    if (!Number.isInteger(parent) || parent<=0 || lock.pid!==parent) return false;
    process.kill(parent,0);
    return true;
  } catch { return false; }
}

export async function preflight(root, local, target) {
  requireState(okHash(local) && okHash(target) && local!==target, "请重新检查更新。");
  const git=gitAt(root);
  const folder=path.join(root,".git");
  requireState(fs.lstatSync(folder).isDirectory(),"仅支持独立 Git 克隆目录。");
  requireState(await git("symbolic-ref","-q","HEAD").catch(()=>"")==="refs/heads/main","仅支持在 main 分支更新。");
  requireState(await git("rev-parse","HEAD")===local,"本地版本已变化，请重新检查。");
  requireState(!["MERGE_HEAD","CHERRY_PICK_HEAD","REVERT_HEAD","rebase-merge","rebase-apply","sequencer","index.lock"].some(f=>fs.existsSync(path.join(folder,f))),"请先完成正在进行的 Git 操作。");
  requireState(!(await git("status","--porcelain","--untracked-files=no")),"已跟踪文件有本地改动，请先提交或暂存到 stash。");
  const comparison=await compareHeads(git,local,target);
  requireState(comparison.state==="behind","无法快进到目标版本，请先处理分叉或补全 Git 历史。");
  const files=(await git("diff","--name-only","--no-renames","-z",local,target)).split("\0").filter(Boolean);
  const privateFile=/(^|\/)\.env(?!\.example$|\.test\.example$)|^(logs|dist|node_modules|oauth-prod\/data|oauth-as\/data|browser-bridge)(\/|$)/i;
  requireState(!files.some(f=>privateFile.test(f)),"更新涉及本地配置或运行目录，已停止。");
  const additions=(await git("diff","--name-only","--no-renames","--diff-filter=A","-z",local,target)).split("\0").filter(Boolean);
  for(const file of additions) {
    const full=path.join(root,file);
    requireState(!fs.lstatSync(full,{throwIfNoEntry:false}),"新增文件与本机文件同名，已保留本地内容。");
  }
  await git("read-tree","--dry-run","-m","-u",local,target).catch(()=>{
    throw new UpgradeError("工作区存在冲突，请先处理本地改动。");
  });
  return {...comparison, files:files.length};
}

export async function preview(root) {
  const result=await checkUpstream(root);
  requireState(result.ok,result.error);
  requireState(["behind","unseen"].includes(result.state),"当前版本无法直接升级，请重新检查。");
  const {localCommit:local,upstreamCommit:target}=result;
  if(result.state==="unseen") await fetchOfficial(gitAt(root));
  const {files,behind}=await preflight(root,local,target);
  const messages=await gitAt(root)("log","--no-decorate","--format=%h %s","-12",local+".."+target);
  return {local,target,files,behind,commits:messages.split("\n").map(s=>s.slice(0,180))};
}

async function checkoutCandidate(root, stage, target) {
  const git=gitAt(root,{GIT_INDEX_FILE:path.join(path.dirname(stage),"candidate.index")});
  fs.mkdirSync(stage);
  await git("read-tree",target);
  await git("checkout-index","--all","--prefix="+stage.replaceAll("\\","/")+"/");
}

export async function buildCandidate(stage, report) {
  const npm=path.join(path.dirname(process.execPath),"node_modules","npm","bin","npm-cli.js");
  const cmd=process.platform==="win32"?process.execPath:"npm";
  const prefix=process.platform==="win32"?[npm]:[];
  const env={};
  for(const key of ["PATH","SystemRoot","COMSPEC","TEMP","TMP","USERPROFILE","LOCALAPPDATA","APPDATA","HOME","PATHEXT","HTTPS_PROXY","HTTP_PROXY","NO_PROXY","NODE_EXTRA_CA_CERTS"]) {
    if(process.env[key]) env[key]=process.env[key];
  }
  const execute=(...args)=>run(cmd,[...prefix,...args],{cwd:stage,windowsHide:true,env,timeout:300000,maxBuffer:4*1024*1024});
  report("install","正在安装锁定的依赖");
  await execute("ci","--include=dev","--ignore-scripts","--no-audit","--no-fund");
  report("build","正在构建并检查新版面板");
  await execute("run","build","--ignore-scripts");
  for(const file of ["dist/index.js","panel/server.mjs","panel/upgrade.mjs","panel/upgrade-worker.mjs"]) {
    await run(process.execPath,["--check",path.join(stage,file)],{cwd:stage,env,windowsHide:true,timeout:15000});
  }
}

// Compare-and-swap the branch. A two-tree checkout refuses overlapping local edits.
async function switchCommit(git, from, to) {
  requireState(await git("symbolic-ref","HEAD")==="refs/heads/main" && await git("rev-parse","HEAD")===from,"分支已变化，已停止切换。");
  await git("read-tree","-m","-u",from,to);
  try { await git("update-ref","-m","WinMCP panel update","refs/heads/main",to,from); }
  catch (err) {
    await git("read-tree","-m","-u",to,from);
    throw err;
  }
}

async function retainBackup(root, id) {
  const base=updateDir(root);
  const marker=path.join(base,"previous-build");
  const previous=fs.existsSync(marker)?fs.readFileSync(marker,"utf8"):"";
  fs.writeFileSync(marker,id);
  if(previous===id || !/^[a-f0-9-]{36}$/.test(previous)) return;
  const dir=path.join(base,previous);
  if (!fs.lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) return;
  for(const name of ["node_modules","dist"]) {
    await fs.promises.rm(path.join(dir,name),{force:true,recursive:true,maxRetries:3});
  }
}

export async function install(root, plan, {report,build=buildCandidate,restart,guard}) {
  const {local,target,id}=plan;
  requireState(/^[a-f0-9-]{36}$/.test(id),"更新编号无效。");
  const git=gitAt(root);
  const dir=path.join(updateDir(root),id);
  const stage=path.join(dir,"candidate");
  const backup="refs/winmcp/backups/"+id;
  const moves=[];
  let changed=false, attemptedRestart=false, manual=false;
  try {
    report("prepare","正在检查工作区并创建恢复点");
    await preflight(root,local,target);
    fs.mkdirSync(dir,{recursive:true});
    await git("update-ref",backup,local);
    await checkoutCandidate(root,stage,target);
    await build(stage,report);
    await guard();
    await preflight(root,local,target);
    report("switch","正在切换版本并保留旧构建");
    const move=(from,to)=>{
      fs.renameSync(from,to);
      moves.push([to,from]);
    };
    await switchCommit(git,local,target);
    changed=true;
    for(const name of ["node_modules","dist"]) {
      const live=path.join(root,name);
      if(fs.existsSync(live)) move(live,path.join(dir,name));
      move(path.join(stage,name),live);
    }
    attemptedRestart=true;
    await restart(false);
    await retainBackup(root,id).catch(()=>{});
    return {phase:"done",message:"更新完成，服务检查通过。",backup};
  } catch(err) {
    if(!changed) throw err;
    report("rollback","正在恢复上一版本");
    try {
      await switchCommit(git,target,local);
      for(const [from,to] of moves.reverse()) fs.renameSync(from,to);
      if(attemptedRestart) await restart(true);
      return {phase:"rolledBack",message:"新版切换或健康检查失败，已恢复上一版本。",backup};
    } catch {
      manual=true;
      return {phase:"manual",message:"自动恢复未完成，请检查 Git 工作区与备份目录。",backup};
    }
  } finally {
    if(!manual) {
      await fs.promises.rm(stage,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
      await fs.promises.rm(path.join(dir,"candidate.index"),{force:true}).catch(()=>{});
    }
  }
}

export async function healthy(port, timeout=1800) {
  try {
    const res=await fetch("http://127.0.0.1:"+port+"/health",{signal:AbortSignal.timeout(timeout),redirect:"error"});
    return res.ok;
  } catch { return false; }
}

export async function reloadServices(root,ports,report) {
  const request=path.join(root,"logs","panel-reload.request");
  report("restart","正在重启本机服务");
  fs.writeFileSync(request,"",{flag:"wx"});
  const deadline=Date.now()+55000;
  let successes=0;
  while(Date.now()<deadline) {
    await sleep(900);
    if(fs.existsSync(request)) continue;
    report("health","正在检查本机服务");
    if((await Promise.all(ports.map(port=>healthy(port)))).every(Boolean)) {
      if(++successes>=2) return;
    } else successes=0;
  }
  throw new UpgradeError("服务重启超时。");
}
