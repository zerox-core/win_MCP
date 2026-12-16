const LEASE = "attachedTabLease";
const PAUSED = "controlPaused";
const RETRY_MS = [60, 120, 250, 400, 600];

export function createControlSession(api, idleMs = 45_000, changed = () => {}) {
  const storage = api.storage.session;
  const debuggerApi = api.debugger;
  let current = null;
  let paused = false;
  let generation = 0;
  let timer;
  let deadline = null;
  const notify = () => changed({attachedTabId: current, controlPaused: paused, releaseAt: deadline});
  const detach = id => debuggerApi.detach({tabId: id}).catch(() => {});
  const save = values => storage.set(values).catch(() => {});

  // An interrupted switch may have left both targets attached in the old worker.
  const ready = storage.get([LEASE, PAUSED]).then(async saved => {
    paused = paused || saved[PAUSED] === true;
    const leases = [saved[LEASE]].flat().filter(Number.isInteger);
    for (const id of leases) await detach(id);
    await save({[LEASE]: null});
  }).catch(() => {});
  let tail = ready;

  function disarm() {
    clearTimeout(timer);
    deadline = null;
  }

  async function end() {
    generation++;
    disarm();
    const id = current;
    current = null;
    notify();
    if (id !== null) {
      const closing = detach(id);
      await save({[LEASE]: null});
      await closing;
    }
    return {attached: false};
  }

  async function pause() {
    paused = true;
    await Promise.all([end(), save({[PAUSED]: true})]);
  }

  debuggerApi.onDetach.addListener(({tabId}, reason) => {
    if (reason === "canceled_by_user") {
      void pause();
    } else if (current === tabId) {
      current = null;
      generation++;
      disarm();
      notify();
      void save({[LEASE]: null});
    }
  });

  function check(epoch) {
    if (paused) throw new Error("Control canceled by user. Resume from the WinMCP extension popup.");
    if (epoch !== generation) throw new Error("Browser control task ended");
  }

  async function acquire(id, epoch) {
    check(epoch);
    if (id === current) return;
    const previous = current;
    for (let attempt = 0; ; attempt++) {
      check(epoch);
      try {
        await debuggerApi.attach({tabId: id}, "1.3");
        break;
      } catch (e) {
        if (!/another debugger|already attached/i.test(e.message)) throw e;
        if (attempt >= RETRY_MS.length) throw new Error("tab is busy: " + e.message);
        await new Promise(resolve => setTimeout(resolve, RETRY_MS[attempt]));
      }
    }
    if (epoch !== generation) {
      await detach(id);
      check(epoch);
    }
    current = id;
    notify();
    // Acquire first so Chrome keeps its native banner during tab handoff.
    if (previous !== null) {
      await save({[LEASE]: [previous, id]});
      await detach(previous);
      check(epoch);
    }
    await save({[LEASE]: id});
    check(epoch);
  }

  function run(work) {
    const epoch = generation;
    const result = tail.then(async () => {
      check(epoch);
      disarm();
      notify();
      try {
        const value = await work(id => acquire(id, epoch), () => check(epoch));
        check(epoch);
        return value;
      } finally {
        if (current !== null && epoch === generation) {
          deadline = Date.now() + idleMs;
          notify();
          timer = setTimeout(() => void end(), idleMs);
        }
      }
    });
    tail = result.catch(() => {});
    return result;
  }

  return {
    run, end, pause,
    async resume() {
      await ready;
      await save({[PAUSED]: false});
      paused = false;
      notify();
    },
    async status() {
      await ready;
      return {attachedTabId: current, controlPaused: paused, releaseAt: deadline};
    },
  };
}
