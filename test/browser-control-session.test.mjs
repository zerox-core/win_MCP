import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { createControlSession } from "../browser-bridge/extension/control-session.mjs";

function profile(saved = {}, idleMs) {
  const events = [], updates = [];
  let canceled;
  const api = {
    storage: {session: {
      get: async () => ({...saved}),
      set: async patch => Object.assign(saved, patch)
    }},
    debugger: {
      attach: async ({tabId}) => events.push("+" + tabId),
      detach: async ({tabId}) => events.push("-" + tabId),
      onDetach: {addListener(fn) { canceled = fn; }}
    }
  };
  const session = createControlSession(api, idleMs, s => updates.push(s));
  return {session, events, updates, saved,
    cancel: tabId => canceled({tabId}, "canceled_by_user"),
    use: tabId => session.run(acquire => acquire(tabId))
  };
}

test("reuses one tab, acquires next before releasing previous, supports explicit detach", async t => {
  const a = profile();
  t.after(() => a.session.end());
  await a.use(1); await a.use(1); await a.use(2);
  assert.deepEqual(a.events, ["+1", "+2", "-1"]);
  const release = (await a.session.status()).releaseAt;
  assert.ok(release > Date.now() + 40000 && release <= Date.now() + 45000);
  await a.session.end();
  assert.equal(a.events.at(-1), "-2");
  assert.equal(a.updates.at(-1).releaseAt, null);
});

test("idle timeout and reload release prior leases", async () => {
  const a = profile({attachedTabLease:[2, 3]}, 10);
  await a.use(4);
  await wait(60);
  assert.deepEqual(a.events, ["-2", "-3", "+4", "-4"]);
  assert.equal(a.saved.attachedTabLease, null);
  assert.equal(a.updates.at(-1).attachedTabId, null);
});

test("cancel aborts queued work, pause persists and resume is profile-local", async t => {
  const a = profile(), b = profile();
  t.after(() => Promise.all([a.session.end(), b.session.end()]));
  await a.use(5); await b.use(7);
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const enter = new Promise(resolve => { started = resolve; });
  const pending = a.session.run(async () => { started(); await gate; });
  await enter;
  const queued = a.use(6);
  a.cancel(5); release();
  await Promise.all([pending, queued].map(p => assert.rejects(p, /canceled/)));
  assert.deepEqual(a.events, ["+5", "-5"]);
  assert.equal((await b.session.status()).attachedTabId, 7);
  assert.equal((await profile(a.saved).session.status()).controlPaused, true);
  await a.session.resume(); await a.use(8); await a.session.pause();
  await assert.rejects(a.use(9), /canceled/);
  assert.equal(a.updates.at(-1).controlPaused, true);
});
