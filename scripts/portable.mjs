import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import {spawn} from "node:child_process";
import {setTimeout as sleep} from "node:timers/promises";

const home=path.resolve(import.meta.dirname,"..");
const choice=path.join(home,"data-root.json");
const input=process.argv[2];
const root=input ? path.resolve(input) : fs.existsSync(choice) ?
  JSON.parse(fs.readFileSync(choice,"utf8")).root : path.join(home,"data");
const env=path.join(root,".env");
if(input && !fs.existsSync(env)) throw Error("请选择已有 WinMCP 的 .env 所在目录。");
const base="http://127.0.0.1:3101";
async function busy(port) {
  return new Promise(resolve=>{
    const s=net.connect(port,"127.0.0.1");
    s.once("connect",()=>{s.destroy(); resolve(true);});
    s.once("error",()=>resolve(false));
  });
}
for(const port of [3000,3101,3012,3020]) {
  if(await busy(port)) throw Error("端口 "+port+" 已被占用。请先正常退出旧服务，或直接打开 "+base);
}
if(!fs.existsSync(env)){
  fs.mkdirSync(root,{recursive:true});
  fs.copyFileSync(path.join(home,".env.example"),env,fs.constants.COPYFILE_EXCL);
}
fs.mkdirSync(path.join(root,"oauth-prod"),{recursive:true});
if(input || !fs.existsSync(choice)) fs.writeFileSync(choice,JSON.stringify({root}));
const child=spawn(process.execPath,[path.join(home,"scripts","winmcp-daemon.mjs"),"--data-root",root],{
  cwd:home,windowsHide:true,detached:true,stdio:"ignore"
});
child.unref();
for(let i=0;i<40;i++){
  await sleep(500);
  try {
    const r=await fetch(base+"/health",{signal:AbortSignal.timeout(800)});
    if((await r.json()).service==="winmcp-panel"){
      console.log(base);
      spawn("explorer.exe",[base],{stdio:"ignore",windowsHide:true}).unref();
      process.exit(0);
    }
  } catch {}
}
throw Error("启动未完成，请查看 "+path.join(root,"logs","daemon.log"));
