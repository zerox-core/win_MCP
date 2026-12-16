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
