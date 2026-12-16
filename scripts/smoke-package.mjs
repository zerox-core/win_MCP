import fs from "node:fs";
import path from "node:path";
import {execFileSync,spawn} from "node:child_process";
import {once} from "node:events";
import net from "node:net";
import assert from "node:assert/strict";
import {setTimeout as sleep} from "node:timers/promises";
import {createHash} from "node:crypto";
const out=path.resolve("release-out");
const version=JSON.parse(fs.readFileSync("package.json","utf8")).version;
const file=path.join(out,"WinMCP-v"+version+"-win-x64.zip");
assert.equal(createHash("sha256").update(fs.readFileSync(file)).digest("hex"),fs.readFileSync(file+".sha256","utf8").split(" ")[0]);
const base=fs.mkdtempSync(path.join(out,"smoke-"));
const data=path.join(base,"data");
const procs=[];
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
  for(const [entry,p] of [["dist/index.js",mcp],["panel/server.mjs",panel]]){
    const child=spawn(path.join(base,"node.exe"),[path.join(base,entry)],{cwd:data,env,stdio:["ignore","ignore","inherit"],windowsHide:true});
    procs.push(child);
    let result;
    for(let i=0; i<100 && child.exitCode===null; i++){
      await sleep(150);
      result=await fetch("http://127.0.0.1:"+p+"/health").then(r=>r.json()).catch(()=>null);
      if(result) break;
    }
    assert.equal(result?.version,version,entry);
    console.log("Passed",entry,result.version);
  }
} finally {
  for(const child of procs) if(child.exitCode===null){const done=once(child,"exit");child.kill();await done;}
  fs.rmSync(base,{recursive:true,force:true,maxRetries:5});
}
