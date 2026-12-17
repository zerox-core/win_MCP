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
  "assets/winmcp.ico","scripts/create-shortcut.ps1","skills/personal-mcp-onboarding/SKILL.md",
  "docs/connection-guide.md","oauth-prod/README.md","SECURITY.md",
  "scripts/winmcp-daemon.mjs","scripts/portable.mjs","config/development-package-catalog.json",
  "config/local-clis.json","panel/public","oauth-prod/approve.mjs","oauth-prod/auth-server-prod.mjs",
  "oauth-prod/bridge-prod.mjs","oauth-prod/local-approval.mjs","oauth-prod/oauth-ui.mjs"]) copy(p);
for(const f of fs.readdirSync(path.join(root,"panel"))) if(f.endsWith(".mjs")) copy("panel/"+f);
// Never recursively copy a working bridge: it may contain a paired profile.
const bridgeFiles=[
  "extension/manifest.json",
  "extension/background.js",
  "extension/control-session.mjs",
  "extension/popup.html",
  "extension/popup.js",
  "server/bridge-server.mjs",
  "bb.mjs",
  "bridge.ps1",
  "README.md"
].map(file=>"browser-bridge/"+file);
for(const rel of bridgeFiles){
  const src=path.join(root,rel);
  if(!fs.lstatSync(src).isFile() || fs.realpathSync(src)!==path.join(fs.realpathSync(root),rel))
    throw Error("Expected regular bridge source: "+rel);
  copy(rel);
}
const bridgeVersion=JSON.parse(fs.readFileSync(path.join(dest,bridgeFiles[0]),"utf8")).version;
if(!/^\d+(?:\.\d+){1,3}$/.test(bridgeVersion)) throw Error("Invalid bridge manifest version");
copy(process.execPath,"node.exe");
const license=path.join(path.dirname(process.execPath),"LICENSE");
if(fs.existsSync(license)) copy(license,"NODE-LICENSE.txt");
else {
  const output=path.join(dest,"NODE-LICENSE.txt");
  // Request the exact version's raw official license through the GitHub API.
  // This works on networks where raw.githubusercontent.com is blocked.
  execFileSync("curl.exe",["--fail","--location","--max-time","60",
    "--header","Accept: application/vnd.github.raw+json","--output",output,
    "https://api.github.com/repos/nodejs/node/contents/LICENSE?ref="+process.version],{windowsHide:true});
  const licenseText=fs.readFileSync(output,"utf8");
  if(!/Node\.js is licensed/.test(licenseText.slice(0,1024))) throw Error("Expected exact-version Node.js LICENSE");
}
execFileSync(process.execPath,[process.env.npm_execpath,"ci","--omit=dev","--ignore-scripts","--no-audit","--no-fund"],{cwd:dest,stdio:"inherit"});
fs.writeFileSync(path.join(dest,"runtime.json"),JSON.stringify({format:1,platform:"win-x64",tag,bridgeVersion}));
fs.writeFileSync(path.join(dest,"WinMCP.cmd"),'@echo off\r\ncd /d "%~dp0"\r\n"%~dp0node.exe" scripts\\portable.mjs "%~1"\r\nif errorlevel 1 pause\r\n');
fs.writeFileSync(path.join(dest,"Create-Shortcut.cmd"),[
  "@echo off",
  'powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\\create-shortcut.ps1"',
  "if errorlevel 1 pause", ""
].join("\r\n"));
const file="WinMCP-"+tag+"-win-x64.zip";
const zip=path.join(out,file);
execFileSync("tar.exe",["-a","-cf",zip,"-C",dest,"."],{windowsHide:true});
// Audit the actual archive before issuing its checksum.
const members=execFileSync("tar.exe",["-tf",zip],{windowsHide:true,encoding:"utf8",maxBuffer:32*1024*1024})
  .split(/\r?\n/).map(p=>p.replaceAll("\\","/").replace(/^\.\//,"")).filter(p=>p&&!p.endsWith("/"));
const expected=new Set(bridgeFiles);
for(const p of members){
  if(/(^|\/)(?:\.git|logs|\.env|\.env\.oauth-as-prod|bridge-token\.txt|auto-config\.json|\.bridge\.pid|[^/]*\.(?:pem|crx|pfx|p12|key))($|\/)/i.test(p)
    || (/^browser-bridge\//i.test(p) && !expected.delete(p)))
    throw Error("Unexpected runtime archive entry: "+p);
}
if(expected.size) throw Error("Missing bridge files: "+[...expected].join(", "));
const digest=createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
fs.writeFileSync(zip+".sha256",digest+"  "+file+"\n");
console.log(file,digest);
