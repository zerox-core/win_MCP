import { test } from "node:test";
import assert from "node:assert/strict";
import { tokenStats, parseExecutions, summarize } from "../panel/monitor.mjs";

const now = 1800000000;
const entry = (id, offset, fields={}) => ({client_id:id,exp:now+offset,...fields});

test("an idle account with a refresh grant has no active access token", () => {
  const stats = tokenStats({
    access:[entry("idle",-1),entry("busy",100),entry("idle",700,{revoked:true})],
    refresh:[entry("idle",86400),entry("busy",86400,{revoked:true})],
  }, now);
  assert.equal(stats.get("idle").activeToken,false);
  assert.equal(stats.get("idle").refreshValid,true);
  assert.equal(stats.get("busy").activeToken,true);
  assert.equal(stats.get("busy").refreshValid,false);
  assert.equal(stats.get("idle").issuedAt.length,2);
});

test("grace expiry, rotation and client boundaries are respected", () => {
  const stats=tokenStats({
    access:[entry("a",900,{graceExp:now}),entry("b",100,{graceExp:now+30})],
    refresh:[entry("a",200,{revoked:true}),entry("b",0)]
  },now);
  assert.equal(stats.get("a").activeToken,false);
  assert.equal(stats.get("a").refreshValid,false);
  assert.equal(stats.get("b").activeToken,true);
  assert.equal(stats.get("b").refreshValid,false);
  assert.equal(stats.get("b").accessExpiresAt,new Date((now+30)*1000).toISOString());
});

const line = (offset, outcome) => new Date(now*1000+offset).toISOString() +
  " INFO tool_execution_" + (outcome?"end":"start") + " " +
  JSON.stringify({name:"read_file",concurrency:"default",outcome,subject:"private"});
test("only unambiguous calls get elapsed times and no subject leaves the monitor", () => {
  const rows=parseExecutions([line(0),line(12,"success"),line(14),line(22),line(25,"error"),
    line(39,"success"),line(42,"input_required"),line(51),"Tools: 46",line(60,"success"),"truncated"].join("\n"));
  assert.deepEqual(rows.map(r=>r.ms),[12,null,null,null,null]);
  assert.ok(!JSON.stringify(rows).includes("private"));
});

test("today starts at local midnight, chart covers exactly 24h and pending input is separate", () => {
  const t = new Date(2026,11,13,0,1).getTime();
  const rows=[-86400000,-63000,-4000,-1000,0,1000].map((d,i)=>({
    at:t+d,ms:i===2?null:30,outcome:i===2?"error":i===3?"input_required":"success"
  }));
  const result=summarize(rows,t);
  assert.equal(result.total,3);
  assert.equal(result.errors,1);
  assert.equal(result.success,1);
  assert.equal(result.mean,30);
  assert.equal(result.bins.reduce((a,b)=>a+b),4);
  assert.equal(result.recent[0].at,t);
});
