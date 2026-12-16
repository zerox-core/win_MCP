import fs from "node:fs";
import path from "node:path";
import {execFileSync,fork} from "node:child_process";
import {once} from "node:events";
import net from "node:net";
import assert from "node:assert/strict";
import {setTimeout as sleep} from "node:timers/promises";
import {createHash,randomUUID} from "node:crypto";
const out=path.resolve("release-out");
const version=JSON.parse(fs.readFileSync("package.json","utf8")).version;
const file=path.join(out,"WinMCP-v"+version+"-win-x64.zip");
assert.equal(createHash("sha256").update(fs.readFileSync(file)).digest("hex"),fs.readFileSync(file+".sha256","utf8").split(" ")[0]);
const base=fs.mkdtempSync(path.join(out,"smoke-"));
const data=path.join(base,"data");
let daemon;
async function port(){
  const s=net.createServer().listen(0,"127.0.0.1");
  await once(s,"listening");
  const p=s.address().port;
  await new Promise(resolve=>s.close(resolve));
  return p;
}
try {
  execFileSync("tar.exe",["-xf",file,"-C",base],{windowsHide:true});
  for(const p of [".git",".env","logs","oauth-prod/data","oauth-prod/.env.oauth-as-prod","src","node_modules/typescript"]) assert(!fs.existsSync(path.join(base,p)),p);
  fs.mkdirSync(data);
  const mcp=await port(),panel=await port();
  const env={ SystemRoot:process.env.SystemRoot,PATH:base,TEMP:data,TMP:data,LOCALAPPDATA:data,APPROVAL_DATA_DIR:path.join(data,"state"),
    WINMCP_DATA_ROOT:data,WINMCP_RUNTIME_HOME:base,WINMCP_NONINTERACTIVE:"1",AUTH_MODE:"none",PORT:String(mcp),HOST:"127.0.0.1",
    PANEL_PORT:String(panel),PANEL_MCP_PORT:String(mcp),PANEL_AUTH_PORT:"0",PANEL_BRIDGE_PORT:"0",PANEL_TUNNEL_METRICS_PORT:"0",
    DEV_ENV_CATALOG_PATH:path.join(base,"config","development-package-catalog.json")};
  const config="PORT="+mcp+"\nHOST=127.0.0.1\nAUTH_MODE=none\nAPPROVAL_DATA_DIR="+path.join(data,"state")+"\n";
  fs.writeFileSync(path.join(data,".env"),config);
  const name="v"+version+"-"+randomUUID();
  const slot=path.join(base,"versions",name);
  fs.mkdirSync(slot,{recursive:true});
  execFileSync("tar.exe",["-xf",file,"-C",slot],{windowsHide:true});
  const pointer=path.join(base,"versions","active.json");
  fs.writeFileSync(pointer,JSON.stringify({current:name,previous:"base",previousVersion:"v"+version}));
  daemon=fork(path.join(base,"scripts/winmcp-daemon.mjs"),["--data-root",data],{
    execPath:path.join(base,"node.exe"),cwd:base,env:{...env,CLOUDFLARE_CONFIG_PATH:path.join(data,"none.yml")},
    execArgv:[],stdio:["ignore","ignore","inherit","ipc"]});
  const get=(port,url,body)=>fetch("http://127.0.0.1:"+port+url,{
    signal:AbortSignal.timeout(2000),...(body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{})
  }).then(r=>r.json());
  async function waitFor(check){
    for(let i=0;i<150 && daemon.exitCode===null;i++){
      const result=await check().catch(()=>null);
      if(result)return result;
      await sleep(300);
    }
    throw Error("Timed out waiting for packaged services");
  }
  const before=await waitFor(()=>get(panel,"/health"));
  assert.equal(before.version,version);
  assert.equal((await waitFor(()=>get(mcp,"/health"))).version,version);
  const changes=await get(panel,"/api/updates/preview",{channel:"stable",rollback:true});
  assert.ok(changes.ok,changes.error);
  const start=await get(panel,"/api/updates/apply",{id:changes.plan.id,confirmed:true});
  assert.ok(start.ok,start.error);
  const job=await waitFor(async()=>{
    const {job}=await get(panel,"/api/updates/status");
    return job && !job.running && job;
  });
  assert.equal(job.phase,"done",job.message);
  assert.equal(JSON.parse(fs.readFileSync(pointer,"utf8")).current,"base");
  assert.notEqual((await get(panel,"/health")).pid,before.pid);
  assert.equal((await get(mcp,"/health")).version,version);
  assert.equal(fs.readFileSync(path.join(data,".env"),"utf8"),config);
  console.log("Passed package startup, service restart and panel rollback",version);
} finally {
  if(daemon?.connected){const done=once(daemon,"exit");daemon.disconnect();await done;}
  fs.rmSync(base,{recursive:true,force:true,maxRetries:5});
}
