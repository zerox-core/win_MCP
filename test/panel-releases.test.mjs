import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {createHash,randomUUID} from "node:crypto";
import {describe,info,verify,installPackage,compare} from "../panel/releases.mjs";

const data=Buffer.from("package");
const name="WinMCP-v1.10.0-win-x64.zip";
const asset={name,state:"uploaded",digest:"sha256:"+createHash("sha256").update(data).digest("hex"),
  size:data.length,browser_download_url:"https://github.com/zerox-core/win_MCP/releases/download/v1.10.0/"+name};
const release={tag_name:"v1.10.0",assets:[asset]};
test("stable releases compare versions numerically and require a verified official package",()=>{
  const local={local:"v1.9.9"};
  const plan=describe(release,local);
  assert.equal(plan.state,"behind");
  assert.equal(describe({...release,assets:[]},local).state,"unavailable");
  assert.equal(describe({...release,assets:[{...asset,digest:null}]},local).state,"unavailable");
  assert.equal(describe(release,{local:"v2.0.0"}).state,"ahead");
  assert.throws(()=>compare("v1.0.0-rc.1","v1.0.0"));
  assert.throws(()=>describe({...release,prerelease:true},local));
  verify(data,plan);
  assert.throws(()=>verify(Buffer.from("corrupt"),plan));
});

for(const fail of [true,false]) test("package switch without Git, rollback after "+(fail?"failure":"success"),async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"winmcp-portable-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  fs.writeFileSync(path.join(home,"package.json"),JSON.stringify({version:"1.9.9"}));
  fs.writeFileSync(path.join(home,".env"),"PORT=3000");
  const plan=describe(release,info(home));
  const calls=[];
  const hooks={guard:async()=>{},report:()=>{},download:async()=>{
    const slot=plan.target+"-"+randomUUID();
    const dest=path.join(home,"versions",slot);
    fs.mkdirSync(dest,{recursive:true});
    fs.writeFileSync(path.join(dest,"package.json"),JSON.stringify({version:"1.10.0"}));
    return slot;
  },restart:async (rollback,target)=>{
    calls.push(target);
    assert.equal(info(home).local,target);
    if(fail && !rollback) throw Error("unhealthy");
  }};
  const result=await installPackage(home,plan,hooks);
  assert.equal(result.phase,fail?"rollback":"done");
  if(!fail){
    assert.equal(info(home).previous,plan.local);
    await assert.rejects(installPackage(home,plan,hooks));
    const back={...info(home),target:plan.local,rollback:true};
    assert.equal((await installPackage(home,back,hooks)).phase,"done");
  }
  assert.deepEqual(calls,[plan.target,plan.local]);
  assert.equal(info(home).local,plan.local);
  assert.equal(fs.readFileSync(path.join(home,".env"),"utf8"),"PORT=3000");
  assert(!fs.existsSync(path.join(home,".git")));
});

for (const legacy of [false,true]) test("browser slot validation restores mismatched extension and preserves user data, git="+legacy, async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"winmcp-browser-release-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const dataRoot=path.join(home,"data");
  const bridge=path.join(dataRoot,"browser-bridge");
  const stable=path.join(bridge,legacy?"installed-extension":"extension");
  const write=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,value);};
  if(legacy) {
    write(path.join(dataRoot,".git"),"gitdir: fixture");
    write(path.join(bridge,"extension","popup.js"),"personal edit");
  }
  const retained=[".env","oauth-prod/.env.oauth-as-prod","browser-bridge/server/bridge-token.txt",
    "browser-bridge/server/auto-config.json","state/tasks.json","state/permissions.json","state/clients.json"];
  for(const file of retained) write(path.join(dataRoot,file),"user fixture "+file);
  function makeSlot(dir,v,extensionVersion) {
    write(path.join(dir,"package.json"),JSON.stringify({version:v}));
    write(path.join(dir,"runtime.json"),JSON.stringify({bridgeVersion:extensionVersion}));
    const src=path.join(dir,"browser-bridge");
    for(const file of ["server/bridge-server.mjs","bb.mjs","bridge.ps1","README.md","extension/popup.html",
      "extension/popup.js","extension/control-session.mjs","extension/background.js"]) write(path.join(src,file),v);
    write(path.join(src,"extension/manifest.json"),JSON.stringify({version:extensionVersion}));
  }
  makeSlot(home,"1.9.9","0.2.0");
  const key="v1.10.0-"+randomUUID();
  const next=path.join(home,"versions",key);
  makeSlot(next,"1.10.0","0.3.0");
  const sync=dir=>fs.cpSync(path.join(dir,"browser-bridge","extension"),stable,{recursive:true});
  sync(home);
  const plan=describe(release,info(home));
  let breakSync=true;
  const hooks={dataRoot,guard:async()=>{},report:()=>{},download:async()=>key,restart:async()=>{
    sync(info(home).active==="base"?home:next);
    if(breakSync && info(home).active!== "base") write(path.join(stable,"popup.js"),"stale");
  }};
  assert.equal((await installPackage(home,plan,hooks)).phase,"rollback");
  assert.equal(info(home).active,"base");
  assert.equal(fs.readFileSync(path.join(stable,"popup.js"),"utf8"),"1.9.9");
  breakSync=false;
  assert.equal((await installPackage(home,plan,hooks)).phase,"done");
  assert.equal(fs.readFileSync(path.join(stable,"popup.js"),"utf8"),"1.10.0");
  const back={...info(home),target:plan.local,rollback:true};
  assert.equal((await installPackage(home,back,hooks)).phase,"done");
  assert.equal(fs.readFileSync(path.join(stable,"popup.js"),"utf8"),"1.9.9");
  if(legacy) assert.equal(fs.readFileSync(path.join(bridge,"extension","popup.js"),"utf8"),"personal edit");
  for(const file of retained) assert.equal(fs.readFileSync(path.join(dataRoot,file),"utf8"),"user fixture "+file);
  write(path.join(next,"runtime.json"),JSON.stringify({bridgeVersion:"0.0.0"}));
  await assert.rejects(installPackage(home,plan,hooks),/插件版本/);
  assert.equal(info(home).active,"base");
});
