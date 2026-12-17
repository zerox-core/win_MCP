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
  for (const rel of ["assets/winmcp.ico","scripts/create-shortcut.ps1","skills/personal-mcp-onboarding/SKILL.md"]) {
    assert.ok(fs.readFileSync(path.join(base,rel)).equals(fs.readFileSync(rel)),rel);
  }
  assert.ok(fs.existsSync(path.join(base,"Create-Shortcut.cmd")));
  const desktop=fs.mkdtempSync(path.join(base,"test desktop-"));
  const createShortcut=()=>execFileSync("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",
    path.join(base,"scripts/create-shortcut.ps1"),"-DesktopDir",desktop],{windowsHide:true});
  createShortcut();
  const link=path.join(desktop,`WinMCP ${version}.lnk`);
  assert.ok(fs.statSync(link).size>0);
  fs.writeFileSync(link,"existing shortcut");
  createShortcut();
  assert.equal(fs.readFileSync(link,"utf8"),"existing shortcut");
  for(const p of [".git",".env","logs","oauth-prod/data","oauth-prod/.env.oauth-as-prod","src","node_modules/typescript"]) assert(!fs.existsSync(path.join(base,p)),p);
  const bridgeFiles=["extension/manifest.json","extension/background.js","extension/control-session.mjs","extension/popup.html","extension/popup.js","server/bridge-server.mjs","bb.mjs","bridge.ps1","README.md"];
  const source=path.join(base,"browser-bridge");
  const inventory=fs.readdirSync(source,{recursive:true,withFileTypes:true}).filter(d=>!d.isDirectory()).map(d=>{
    assert.ok(d.isFile(),d.name);
    return path.relative(source,path.join(d.parentPath,d.name)).replaceAll("\\","/");
  });
  assert.deepEqual(inventory.sort(),bridgeFiles.sort());
  for(const rel of bridgeFiles){
    assert.ok(fs.readFileSync(path.join(source,rel)).equals(fs.readFileSync(path.resolve("browser-bridge",rel))),rel);
  }
  const bridgeVersion=JSON.parse(fs.readFileSync(path.join(source,"extension/manifest.json"),"utf8")).version;
  assert.equal(JSON.parse(fs.readFileSync(path.join(base,"runtime.json"),"utf8")).bridgeVersion,bridgeVersion);
  for(const rel of ["server/bridge-server.mjs","bb.mjs","extension/background.js","extension/control-session.mjs","extension/popup.js"])
    execFileSync(path.join(base,"node.exe"),["--check",path.join(source,rel)],{cwd:base,windowsHide:true});
  fs.mkdirSync(data);
  const mcp=await port(),panel=await port(),browser=await port();
  assert.equal(new Set([mcp,panel,browser]).size,3);
  const stable=path.join(data,"browser-bridge");
  const tokenFile=path.join(stable,"server","bridge-token.txt");
  const token=randomUUID().replaceAll("-","")+randomUUID().replaceAll("-","");
  fs.mkdirSync(path.dirname(tokenFile),{recursive:true});
  fs.writeFileSync(tokenFile,token);
  const extension=path.join(stable,"extension");
  const checkToken=()=>assert.ok(fs.readFileSync(tokenFile,"utf8").trim()===token,"Bridge pairing changed");
  const env={ SystemRoot:process.env.SystemRoot,PATH:base,TEMP:data,TMP:data,LOCALAPPDATA:data,APPROVAL_DATA_DIR:path.join(data,"state"),
    WINMCP_DATA_ROOT:data,WINMCP_RUNTIME_HOME:base,WINMCP_NONINTERACTIVE:"1",AUTH_MODE:"none",PORT:String(mcp),HOST:"127.0.0.1",
    BROWSER_BRIDGE_PORT:String(browser),PANEL_PORT:String(panel),PANEL_MCP_PORT:String(mcp),PANEL_AUTH_PORT:"0",PANEL_BRIDGE_PORT:"0",PANEL_TUNNEL_METRICS_PORT:"0",
    DEV_ENV_CATALOG_PATH:path.join(base,"config","development-package-catalog.json")};
  const config="BROWSER_BRIDGE_PORT="+browser+"\nPORT="+mcp+"\nHOST=127.0.0.1\nAUTH_MODE=none\nAPPROVAL_DATA_DIR="+path.join(data,"state")+"\n";
  fs.writeFileSync(path.join(data,".env"),config);
  const name="v"+version+"-"+randomUUID();
  const slot=path.join(base,"versions",name);
  fs.mkdirSync(slot,{recursive:true});
  execFileSync("tar.exe",["-xf",file,"-C",slot],{windowsHide:true});
  // Differentiate the selected slot from the base, without changing user data.
  const popup="browser-bridge/extension/popup.js";
  fs.appendFileSync(path.join(slot,popup),"\n// isolated slot "+name+"\n");
  const checkExtension=runtime=>{
    assert.ok(fs.readFileSync(path.join(data,popup)).equals(fs.readFileSync(path.join(runtime,popup))),"Unexpected extension revision");
    checkToken();
    assert.ok(!fs.existsSync(path.join(runtime,"browser-bridge/server/bridge-token.txt")));
    assert.ok(!fs.existsSync(path.join(runtime,"browser-bridge/extension/auto-config.json")));
  };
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
  const checkBridge=async runtime=>{
    await waitFor(()=>get(browser,"/health"));
    const state=await waitFor(async()=>{
      const {browserBridge}=await get(panel,"/api/state");
      return browserBridge?.reachable && browserBridge;
    });
    assert.equal(state.port,browser);
    assert.equal(path.resolve(state.extensionDir),extension);
    assert.equal(state.profiles.length,0);
    assert.equal(state.connectedCount,0);
    assert.equal(state.bundledVersion,bridgeVersion);
    assert.equal(state.tokenExists,true);
    assert.equal(state.autoConfigReady,true);
    checkExtension(runtime);
  };
  await checkBridge(slot);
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
  await checkBridge(base);
  console.log("Passed bridge inventory, isolated status, stable path, pairing preservation and extension rollback",bridgeVersion);
  console.log("Passed package startup, service restart and panel rollback",version);
} finally {
  if(daemon?.connected){const done=once(daemon,"exit");daemon.disconnect();await done;}
  fs.rmSync(base,{recursive:true,force:true,maxRetries:5});
}
