import test from "node:test";
import assert from "node:assert/strict";
import { compareHeads } from "../panel/updates.mjs";

const local = "a".repeat(40);
const remote = "b".repeat(40);

test("matching heads need no local traversal", async () => {
  assert.deepEqual(await compareHeads(assert.fail, local, local), {state:"current",ahead:0,behind:0});
});

test("missing remote objects never trigger a fetch", async () => {
  const missing = async (cmd) => {
    assert.equal(cmd, "rev-parse");
    throw Object.assign(new Error("unknown"), {code:1});
  };
  assert.deepEqual(await compareHeads(missing, local, remote), {state:"unseen"});
});

test("shallow checkouts do not report misleading counts", async () => {
  const shallow = async (cmd, arg) => arg === "--is-shallow-repository" ? "true" : remote;
  assert.deepEqual(await compareHeads(shallow, local, remote), {state:"incomplete"});
});

for (const [state,ahead,behind] of [["ahead",2,0],["behind",0,3],["diverged",2,3]]) {
  test("local and upstream counts: " + state, async () => {
    const git = async (cmd,...args) => {
      if (cmd === "rev-parse") return args[0] === "--is-shallow-repository" ? "false" : remote;
      assert.equal(cmd,"rev-list");
      assert.deepEqual(args,["--left-right","--count",local+"..."+remote]);
      return ahead+"\t"+behind;
    };
    assert.deepEqual(await compareHeads(git,local,remote), {state,ahead,behind});
  });
}
