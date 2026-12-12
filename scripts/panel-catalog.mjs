// Run after building. Inspect only the schemas of temporary loopback instances.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

const root = path.resolve(import.meta.dirname, "..");
const target = path.join(root, "panel/public/catalog.json");

async function inventory(profile) {
  const dir = await mkdtemp(path.join(os.tmpdir(),"winmcp-catalog-"));
  const socket = net.createServer().listen(0,"127.0.0.1");
  await once(socket,"listening");
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const child = spawn(process.execPath,[path.join(root,"dist/index.js")],{
    cwd:dir,stdio:["ignore","ignore","inherit"],windowsHide:true,
    env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TEMP:dir,TMP:dir,LOCALAPPDATA:dir,
      DEV_ENV_CATALOG_PATH:path.join(root,"config/development-package-catalog.json"),
      PORT:String(port),HOST:"127.0.0.1",ALLOWED_DIRS:dir,APPROVAL_DATA_DIR:path.join(dir,"state"),
      WINMCP_MANAGED_LAUNCH:"1",WINMCP_NONINTERACTIVE:"1",AUTH_MODE:"none",MCP_TOOL_PROFILE:profile}
  });
  try {
    const base="http://127.0.0.1:"+port;
    for(let i=0;i<120;i++){
      if(child.exitCode!==null) throw Error("Catalog instance exited "+child.exitCode);
      if(await fetch(base+"/health").then(r=>r.ok).catch(()=>false)) break;
      await delay(80);
    }
    const res=await fetch(base+"/mcp",{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list",params:{}})});
    const body=await res.text();
    assert.equal(res.status,200);
    const tools=JSON.parse(body.split("\n").find(l=>l.startsWith("data:"))?.slice(5) || body).result.tools;
    return tools.map(({name,inputSchema,annotations})=>{
      const { $schema,...schema }=inputSchema;
      return {name,schema,readOnly:!!annotations?.readOnlyHint};
    });
  } finally {
    if(child.exitCode===null && !child.signalCode) {
      const done=once(child,"exit");
      child.kill();
      await done;
    }
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
}

const full=await inventory("full");
const compact=await inventory("compact");
const tools=[...new Map([...full,...compact].map(t=>[t.name,t])).values()].map(t=>({
  ...t,compact:compact.some(c=>c.name===t.name),full:full.some(c=>c.name===t.name)
}));
const json=JSON.stringify(tools,null,0)+"\n";
if(process.argv.includes("--check")) assert.equal((await readFile(target,"utf8")).replace(/\r\n/g,"\n"),json);
else await writeFile(target,json);
console.log({full:full.length,compact:compact.length,total:tools.length,bytes:Buffer.byteLength(json)});
