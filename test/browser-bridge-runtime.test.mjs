import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

const files = ["background.js", "manifest.json", "popup.html", "popup.js", "control-session.mjs"];
for (const legacy of [false,true]) test("real isolated bridge syncs and restores extension; legacy Git data=" + legacy, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "winmcp-slot-"));
  t.after(() => fs.rmSync(home, {recursive:true,force:true,maxRetries:5}));
  const data = path.join(home,"data"), base = path.join(data,"browser-bridge");
  const stable = path.join(base,legacy ? "installed-extension" : "extension");
  fs.mkdirSync(stable,{recursive:true});
  if (legacy) {
    fs.mkdirSync(path.join(data,".git"));
    fs.mkdirSync(path.join(base,"extension"));
    fs.writeFileSync(path.join(base,"extension","popup.js"),"user edits");
  }
  const config = path.join(stable, "auto-config.json");
  fs.writeFileSync(config, JSON.stringify({userOption:"keep"}));
  const token = randomUUID();
  const tokenPath = path.join(base,"server","bridge-token.txt");
  fs.mkdirSync(path.dirname(tokenPath));
  fs.writeFileSync(tokenPath,token);
  const listener = net.createServer().listen(0,"127.0.0.1");
  await once(listener,"listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));

  for (const revision of ["base","updated","base"]) {
    const code = path.join(home,revision,"browser-bridge");
    const server = path.join(code,"server","bridge-server.mjs");
    if (!fs.existsSync(server)) {
      fs.mkdirSync(path.dirname(server), {recursive:true});
      fs.mkdirSync(path.join(code,"extension"));
      fs.copyFileSync("browser-bridge/server/bridge-server.mjs",server);
      for (const name of files) fs.copyFileSync(path.join("browser-bridge","extension",name),path.join(code,"extension",name));
      fs.appendFileSync(path.join(code,"extension","popup.js"),"\n// " + revision);
    }
    const child = spawn(process.execPath,[server],{
      cwd:code,env:{WINMCP_DATA_ROOT:data, BRIDGE_PORT:String(port)},stdio:"ignore"
    });
    const exit = once(child,"close");
    try {
      let health;
      for(let n=0;n<80 && child.exitCode===null;n++){
        health = await fetch("http://127.0.0.1:"+port+"/health",{signal:AbortSignal.timeout(500)}).then(r=>r.json()).catch(()=>null);
        if(health)break;
        await wait(50);
      }
      assert.equal(health?.service,"winmcp-browser-bridge");
      assert.deepEqual(health.profiles,[]);
      assert.equal(fs.readFileSync(tokenPath,"utf8"),token);
      const options=JSON.parse(fs.readFileSync(config,"utf8"));
      assert.equal(options.userOption,"keep");
      assert.equal(options.token,token);
      assert.equal(options.port,port);
      for(const name of files) assert.ok(fs.readFileSync(path.join(stable,name)).equals(fs.readFileSync(path.join(code,"extension",name))),name);
      if(legacy)assert.equal(fs.readFileSync(path.join(base,"extension","popup.js"),"utf8"),"user edits");
      assert.equal(fs.existsSync(path.join(code,"extension","auto-config.json")),false);
      assert.equal(fs.existsSync(path.join(code,"server","bridge-token.txt")),false);
    } finally {
      child.kill();
      await exit;
    }
  }
});
