import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { startMcpFixture } from "./helpers/mcp-http-fixture.mjs";

test("unknown access modes fail on startup and an unset mode remains legacy", () => {
  const module = ["--input-type=module","--eval",
    "import { accessMode } from './dist/security/accessMode.js'; console.log(accessMode);"];
  const env = {...process.env, AUTH_MODE:"none", AUTH_PIN:""};
  delete env.WINMCP_ACCESS_MODE;
  const baseline = spawnSync(process.execPath,module,{env,encoding:"utf8"});
  assert.equal(baseline.status,0,baseline.stderr);
  assert.equal(baseline.stdout.trim(),"legacy");
  const invalid = spawnSync(process.execPath,module,{env:{...env,WINMCP_ACCESS_MODE:"unknown"},encoding:"utf8"});
  assert.notEqual(invalid.status,0);
  assert.match(invalid.stderr,/Invalid WINMCP_ACCESS_MODE/);
});

for (const profile of ["compact","full"]) for (const mode of ["legacy","readonly","standard","trusted","open"]) {
  test("access mode " + mode + " for " + profile + " profile", async t => {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),"winmcp-mode-"));
    let fixture;
    t.after(async () => { if (fixture) await fixture.stop(); await fs.rm(root,{recursive:true,force:true}); });
    const dir=path.join(root,"work");
    await fs.mkdir(dir);
    fixture=await startMcpFixture({
      allowedDirs:dir,ownerDefaultDirs:dir,approvalDataDir:path.join(root,"state"),
      env:{WINMCP_ACCESS_MODE:mode,MCP_TOOL_PROFILE:profile,
        ALL_PAIRED_CLIENTS_FULL_ACCESS:"false",CONSENT_ABSOLUTE_PATH:"allow",CONSENT_SENSITIVE_FILE:"deny"}
    });
    const {callModern,callLegacy}=fixture;
    const readonly=mode==="readonly";
    for (const [call, modern] of [[callLegacy,false],[callModern,true]]) {
      const list=await fixture.rpc("tools/list",{},modern);
      assert.ok(list.tools.some(x=>x.name==="read_file"));
      if(readonly) {
        assert.ok(list.tools.every(x=>["ping","auth","read_file","list_directory","search_files","get_file_info"].includes(x.name)));
        for(const blocked of ["execute_command","invoke_tool","apply_patch","browser_control"]) {
          const result=await call(blocked,{});
          assert.equal(result.isError,true,blocked);
          assert.match(result.content[0].text,/Read-only/);
        }
      }
      for (const [ext, ownerRead, ownerWrite] of [
        ["txt",true,!readonly],
        ["PS1",mode!=="legacy",["trusted","open"].includes(mode)],
        ["exe",mode==="open",mode==="open"]
      ]) {
        const file=path.join(dir,"fixture."+ext);
        await fs.writeFile(file,"fixture, not executable");
        for (const identity of ["guest","owner"]) {
          const owner=identity==="owner";
          const allowsRead=owner?ownerRead:ext==="txt";
          const allowsWrite=owner?ownerWrite:ext==="txt"&&!readonly;
          assert.equal(!(await call("read_file",{path:file},identity)).isError,allowsRead,identity+" read "+ext);
          assert.equal(!(await call("write_file",{path:file,content:"updated"},identity)).isError,allowsWrite,identity+" write "+ext);
        }
      }
      const sensitive=path.join(dir,".env");
      await fs.writeFile(sensitive,"fixture only");
      assert.equal((await call("read_file",{path:sensitive},"owner")).isError,true);
      if(mode==="open") {
        const check=await fixture.rpc("tools/call",{
          name:"read_file",arguments:{path:path.join(dir,"fixture.exe")}
        },modern,"owner",fixture.guestKey);
        assert.equal(check.isError,true,"only the paired owner receives the file-type exception");
      }
    }
  });
}

test("open keeps the original outside-root approval gate",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"winmcp-mode-guard-"));
  let fixture;
  t.after(async()=>{if(fixture) await fixture.stop(); await fs.rm(root,{recursive:true,force:true});});
  const dir=path.join(root,"owner-default");
  await fs.mkdir(dir);
  const outside=path.join(root,"outside.exe");
  await fs.writeFile(outside,"outside fixture");
  fixture=await startMcpFixture({ownerDefaultDirs:dir,approvalDataDir:path.join(root,"state"),
    env:{WINMCP_ACCESS_MODE:"open",ALL_PAIRED_CLIENTS_FULL_ACCESS:"false"}});
  const result=await fixture.callModern("read_file",{path:outside});
  assert.equal(result.resultType,"input_required");
  assert.ok(result.inputRequests.directory_approval);
  assert.ok(!JSON.stringify(result).includes("outside fixture"));
});
