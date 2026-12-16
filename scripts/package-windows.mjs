import fs from "node:fs";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";

if (process.platform!=="win32" || process.arch!=="x64") throw Error("Windows x64 build required");
const root=path.resolve(import.meta.dirname,"..");
const tag="v"+JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8")).version;
if(process.env.RELEASE_TAG && process.env.RELEASE_TAG!==tag) throw Error("Tag/version mismatch");
const out=path.join(root,"release-out");
fs.mkdirSync(out,{recursive:true});
const dest=fs.mkdtempSync(path.join(out,"stage-"));
const copy=(src,rel=src)=>fs.cpSync(path.resolve(root,src),path.join(dest,rel),{recursive:true,dereference:true});
for (const p of ["package.json","package-lock.json","README.md",".env.example","dist",
  "scripts/winmcp-daemon.mjs","scripts/portable.mjs","config/development-package-catalog.json",
  "config/local-clis.json","panel/public","oauth-prod/approve.mjs","oauth-prod/auth-server-prod.mjs",
  "oauth-prod/bridge-prod.mjs","oauth-prod/local-approval.mjs","oauth-prod/oauth-ui.mjs"]) copy(p);
for(const f of fs.readdirSync(path.join(root,"panel"))) if(f.endsWith(".mjs")) copy("panel/"+f);
copy(process.execPath,"node.exe");
const license=path.join(path.dirname(process.execPath),"LICENSE");
if(fs.existsSync(license)) copy(license,"NODE-LICENSE.txt");
else execFileSync("curl.exe",["--fail","--location","--max-time","60","--output",path.join(dest,"NODE-LICENSE.txt"),
  "https://raw.githubusercontent.com/nodejs/node/"+process.version+"/LICENSE"],{windowsHide:true});
execFileSync(process.execPath,[process.env.npm_execpath,"ci","--omit=dev","--ignore-scripts","--no-audit","--no-fund"],{cwd:dest,stdio:"inherit"});
fs.writeFileSync(path.join(dest,"runtime.json"),JSON.stringify({format:1,platform:"win-x64",tag}));
fs.writeFileSync(path.join(dest,"WinMCP.cmd"),'@echo off\r\ncd /d "%~dp0"\r\n"%~dp0node.exe" scripts\\portable.mjs "%~1"\r\nif errorlevel 1 pause\r\n');
const file="WinMCP-"+tag+"-win-x64.zip";
const zip=path.join(out,file);
execFileSync("tar.exe",["-a","-cf",zip,"-C",dest,"."],{windowsHide:true});
const digest=createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
fs.writeFileSync(zip+".sha256",digest+"  "+file+"\n");
console.log(file,digest);
