"use strict";

// The context store (extension/context-store.js): one key for each saved context behind one module, the move from
// contexts.v1, what a crash leaves at each step, and what one read or write costs.

const assert = require("node:assert/strict");
const {readdirSync} = require("node:fs");
const {join} = require("node:path");
const {test} = require("node:test");
const vm = require("node:vm");
const {
  createClock,
  createFirefox,
  loadBackground,
  savedContexts,
  contextsIn,
  source,
  tab,
} = require("./helpers/firefox");

const OLD = "contexts.v1";
const INDEX = "contextIndex.v1";
const BACKUP = "contextsBackup.v1";
const ARCHIVE = "archivedContexts.v1";
const USAGE = "contextUsage.v1";
const keyOf = id => `context.v1.${id}`;
const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 1);
const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const isStoreKey = key => [OLD, INDEX, BACKUP].includes(key) || key.startsWith(keyOf(""));
// A write of the saved contexts, or of what is stored together with them.
const isContextWrite = ({name, keys}) => name !== "get" && keys.some(key => isStoreKey(key) || key === ARCHIVE);

const context = (id, name = id, tabs = [tab(`${id}-1`, null, {active: true}), tab(`${id}-2`, `${id}-1`)]) => ({
  id,
  name,
  savedAt: "2026-11-30T12:00:00.000Z",
  tabs,
});
const three = () => ({
  alpha: context("alpha", "Alpha"),
  beta: context("beta", "Beta"),
  gamma: context("gamma", "Gamma"),
});

// Many parked contexts with `tabs` saved tabs between them.
function manyContexts(tabs, perContext = 50) {
  const items = {};
  for (let done = 0, n = 0; done < tabs; done += perContext, n++) {
    const id = `parked-${n}`;
    const count = Math.min(perContext, tabs - done);
    items[id] = context(
      id,
      `Parked ${n}`,
      Array.from({length: count}, (_, i) =>
        tab(`${id}-${i}`, i % 5 ? `${id}-${i - 1}` : null, {note: "x".repeat(200)}),
      ),
    );
  }
  return items;
}

// Records every call of storage.local, with the keys it names.
function watchStorage(firefox) {
  const calls = [];
  const {local} = firefox.browser.storage;
  for (const name of ["get", "set", "remove"]) {
    const call = local[name];
    local[name] = async argument => {
      const keys = name === "set" ? Object.keys(argument) : [argument].flat();
      const result = await call(argument);
      calls.push({name, keys, bytes: JSON.stringify(name === "set" ? argument : (result ?? null)).length});
      return result;
    };
  }
  return calls;
}

async function start({contexts = three(), ...options} = {}) {
  const firefox = createFirefox({contexts, clock: createClock(START), ...options});
  const h = loadBackground(firefox);
  await h.idle();
  return {firefox, storage: firefox.storage, ...h};
}

// A new background over what the last one stored, as after Firefox restarts.
async function restart({firefox}) {
  for (const group of Object.values(firefox.events)) for (const event of Object.values(group)) event.listeners = [];
  const h = loadBackground(firefox);
  await h.idle();
  return {firefox, storage: firefox.storage, ...h};
}

async function listed(h) {
  const reply = await h.request("context.list");
  assert.equal(reply.ok, true, reply.error);
  return reply.result.map(({id, name, tabs}) => [id, name, tabs]);
}
const ok = async (h, method, params) => {
  const reply = await h.request(method, params);
  assert.equal(reply.ok, true, `${method}: ${reply.error}`);
  return reply.result;
};

test("the first start moves contexts.v1 to one key for each context, with an index and a backup", async () => {
  const seed = three();
  const firefox = createFirefox({contexts: structuredClone(seed), clock: createClock(START)});
  const calls = watchStorage(firefox);
  const h = loadBackground(firefox);
  await h.idle();
  const {storage} = firefox;
  assert.deepEqual(storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma"], backupAt: START});
  for (const id of Object.keys(seed)) assert.deepEqual(storage[keyOf(id)], seed[id], id);
  assert.deepEqual(storage[BACKUP], {contexts: seed}, "the old value, as it was");
  assert.equal(OLD in storage, false, "the old key is gone");
  assert.deepEqual(
    Object.keys(storage).filter(isStoreKey).sort(),
    [BACKUP, INDEX, keyOf("alpha"), keyOf("beta"), keyOf("gamma")].sort(),
  );
  // One write stores all of the new layout, and the old key goes only after the new one was read back.
  const writes = calls.filter(({name}) => name !== "get");
  assert.deepEqual(
    writes.map(({name, keys}) => [name, [...keys].sort()]),
    [
      ["set", [BACKUP, INDEX, keyOf("alpha"), keyOf("beta"), keyOf("gamma")].sort()],
      ["remove", [OLD]],
    ],
  );
  const readBack = calls.findIndex(({name, keys}) => name === "get" && keys.includes(keyOf("alpha")));
  assert.ok(readBack > calls.indexOf(writes[0]) && readBack < calls.indexOf(writes[1]));
  assert.deepEqual(await listed(h), [
    ["alpha", "Alpha", 2],
    ["beta", "Beta", 2],
    ["gamma", "Gamma", 2],
  ]);
});

test("a request that comes before the move is done waits for it", async () => {
  const firefox = createFirefox({contexts: three(), clock: createClock(START)});
  const h = loadBackground(firefox);
  const reply = h.request("context.get", {contextId: "beta"});
  assert.equal(INDEX in firefox.storage, false, "nothing is moved yet");
  assert.equal((await reply).result.name, "Beta");
  assert.equal(OLD in firefox.storage, false);
});

test("a profile without contexts gets an index and no backup, and a new one stores nothing until a context is saved", async () => {
  const empty = await start({contexts: {}});
  assert.deepEqual(empty.storage[INDEX], {schema: 1, ids: []});
  assert.deepEqual(Object.keys(empty.storage).filter(isStoreKey), [INDEX]);
  assert.deepEqual(await listed(empty), []);

  const firefox = createFirefox({clock: createClock(START)});
  delete firefox.storage[OLD];
  const calls = watchStorage(firefox);
  const h = loadBackground(firefox);
  await h.idle();
  assert.deepEqual(Object.keys(firefox.storage).filter(isStoreKey), []);
  assert.deepEqual(
    calls.filter(({name}) => name !== "get"),
    [],
  );
  const {windowId} = firefox.openWindow([{url: "https://example.com/a", active: true}], {focused: true});
  calls.length = 0;
  const {id} = await ok(h, "context.bind", {windowId, name: "First"});
  const [write] = calls.filter(({name, keys}) => name === "set" && keys.some(isStoreKey));
  assert.deepEqual([...write.keys].sort(), [INDEX, keyOf(id)].sort(), "the context and the index, in one write");
  assert.deepEqual(firefox.storage[INDEX], {schema: 1, ids: [id]});
});

test("12,000 saved tabs in 240 contexts move whole and in their order", async () => {
  const seed = manyContexts(12000);
  const firefox = createFirefox({contexts: structuredClone(seed), clock: createClock(START)});
  const calls = watchStorage(firefox);
  const h = loadBackground(firefox);
  await h.idle();
  assert.equal(Object.keys(seed).length, 240);
  assert.deepEqual(firefox.storage[INDEX].ids, Object.keys(seed));
  assert.deepEqual(structuredClone(savedContexts(firefox.storage)), seed);
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed});
  assert.equal(calls.filter(({name}) => name === "set").length, 1, "one write");
  assert.equal((await listed(h)).length, 240);
});

test("the move repairs trees that an earlier version damaged, in the contexts and in the archive, and reads repair nothing", async () => {
  const looped = [tab("a", "c", {active: true}), tab("b", "a"), tab("c", "b"), tab("d")];
  const pinnedBelow = [tab("p", null, {active: true}), tab("q", "p", {pinned: true}), tab("r", "q", {pinned: true})];
  const seed = {
    loop: context("loop", "Loop", looped),
    pin: context("pin", "Pin", pinnedBelow),
    fine: context("fine", "Fine"),
  };
  const archive = {
    old: {...context("old", "Old", structuredClone(pinnedBelow)), archivedAt: 5},
    kept: {...context("kept", "Kept"), archivedAt: 6},
  };
  const h = await start({contexts: structuredClone(seed), storage: {[ARCHIVE]: structuredClone(archive)}});
  const settled = tabs => plain(h.call("settlePinned", tabs));
  const saved = structuredClone(savedContexts(h.storage));
  assert.deepEqual(saved.loop.tabs, settled(looped));
  assert.deepEqual(saved.pin.tabs, settled(pinnedBelow));
  assert.notDeepEqual(saved.loop.tabs, looped);
  assert.notDeepEqual(saved.pin.tabs, pinnedBelow);
  assert.deepEqual(
    saved.pin.tabs.map(({id, parentId, pinned}) => [id, parentId, pinned]),
    [
      ["q", null, true],
      ["r", "q", true],
      ["p", null, false],
    ],
  );
  assert.deepEqual(saved.fine, seed.fine, "a sound tree stays as it was");
  assert.deepEqual(h.storage[ARCHIVE].old.tabs, settled(pinnedBelow));
  assert.deepEqual(h.storage[ARCHIVE].kept, archive.kept);
  assert.deepEqual(h.storage[BACKUP], {contexts: seed, archived: archive}, "both as they were");

  // From now on nothing settles a tree when it is read.
  let settles = 0;
  const {settlePinned} = h.sandbox;
  h.sandbox.settlePinned = tabs => {
    settles++;
    return settlePinned(tabs);
  };
  await listed(h);
  await ok(h, "context.get", {contextId: "pin"});
  await ok(h, "archive.list");
  assert.equal(settles, 0);
  const again = await restart(h);
  again.sandbox.settlePinned = h.sandbox.settlePinned;
  await listed(again);
  assert.equal(settles, 0, "nor at the next start");
});

test("a context that is saved with a damaged tree is stored repaired", async () => {
  const h = await start();
  await h.changeSaved(saved => {
    saved.alpha.tabs = [tab("p", null, {active: true}), tab("q", "p", {pinned: true})];
  });
  assert.deepEqual(
    savedContexts(h.storage).alpha.tabs.map(({id, parentId}) => [id, parentId]),
    [
      ["q", null],
      ["p", null],
    ],
  );
});

test("a crash before the new layout is stored leaves the old one, and the next start moves it", async () => {
  const seed = three();
  const firefox = createFirefox({contexts: structuredClone(seed), clock: createClock(START)});
  firefox.fault.storageSet = values => INDEX in values;
  const crashed = loadBackground(firefox);
  const reply = await crashed.request("context.list");
  assert.equal(reply.ok, false);
  assert.match(reply.error, /Simulated storageSet failure/);
  assert.deepEqual(Object.keys(firefox.storage).filter(isStoreKey), [OLD], "all of it is as before");
  assert.deepEqual(firefox.storage[OLD], seed);

  firefox.fault.storageSet = null;
  const h = await restart({firefox});
  assert.deepEqual(structuredClone(savedContexts(firefox.storage)), seed);
  assert.equal(OLD in firefox.storage, false);
  assert.equal((await listed(h)).length, 3);
});

test("a crash before the old key is removed leaves both, whole, and the next start finishes without changing a context", async () => {
  const seed = three();
  const firefox = createFirefox({contexts: structuredClone(seed), clock: createClock(START)});
  firefox.fault.storageRemove = keys => keys.includes(OLD);
  const crashed = loadBackground(firefox);
  const reply = await crashed.request("context.list");
  assert.equal(reply.ok, false, "nothing works with half a move");
  assert.deepEqual(firefox.storage[OLD], seed, "the old layout is whole");
  assert.deepEqual(structuredClone(savedContexts(firefox.storage)), seed, "and so is the new one");
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed});
  const index = structuredClone(firefox.storage[INDEX]);

  firefox.fault.storageRemove = null;
  firefox.clock.advance(60000);
  const calls = watchStorage(firefox);
  const h = await restart({firefox});
  assert.equal(OLD in firefox.storage, false);
  assert.deepEqual(firefox.storage[INDEX], index, "the same index, with the time of the first try");
  assert.deepEqual(structuredClone(savedContexts(firefox.storage)), seed);
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed});
  assert.deepEqual(
    calls.filter(({name}) => name !== "get").map(({name, keys}) => [name, keys]),
    [["remove", [OLD]]],
    "nothing is stored a second time",
  );
  assert.deepEqual(await listed(h), [
    ["alpha", "Alpha", 2],
    ["beta", "Beta", 2],
    ["gamma", "Gamma", 2],
  ]);
});

test("a second start reads the contexts and writes nothing", async () => {
  const first = await start();
  await ok(first, "context.rename", {contextId: "beta", name: "Renamed"});
  const before = structuredClone(first.storage);
  const calls = watchStorage(first.firefox);
  const h = await restart(first);
  assert.deepEqual(
    calls.filter(({name}) => name !== "get"),
    [],
  );
  assert.deepEqual(structuredClone(h.storage), before);
  assert.deepEqual(
    calls.filter(({keys}) => keys.some(isStoreKey)).map(({name, keys}) => [name, keys]),
    [
      ["get", [INDEX, OLD]],
      ["get", ["alpha", "beta", "gamma"].map(keyOf)],
    ],
  );
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    ["Alpha", "Renamed", "Gamma"],
  );
});

test("the backup is removed at the first start 14 days after the move, and not before", async () => {
  const seed = three();
  let h = await start({contexts: structuredClone(seed)});
  h.firefox.clock.advance(14 * DAY - 1);
  h = await restart(h);
  assert.deepEqual(h.storage[BACKUP], {contexts: seed});
  assert.equal(h.storage[INDEX].backupAt, START);

  h.firefox.clock.advance(1);
  // The background that runs does nothing about it: only a start does.
  await listed(h);
  assert.ok(BACKUP in h.storage);
  h = await restart(h);
  assert.equal(BACKUP in h.storage, false);
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma"]});
  assert.deepEqual(structuredClone(savedContexts(h.storage)), seed);
  assert.equal((await listed(h)).length, 3);
});

test("a backup that could not be removed is removed at the next start", async () => {
  let h = await start();
  h.firefox.clock.advance(20 * DAY);
  h.firefox.fault.storageRemove = keys => keys.includes(BACKUP);
  h = await restart(h);
  assert.ok(BACKUP in h.storage);
  assert.equal((await listed(h)).length, 3, "the contexts are there all the same");
  h.firefox.fault.storageRemove = null;
  h = await restart(h);
  assert.equal(BACKUP in h.storage, false);
  assert.equal("backupAt" in h.storage[INDEX], false);
});

test("what an earlier version stored after the user went back to it is added when this version starts again", async () => {
  const seed = three();
  let h = await start({contexts: structuredClone(seed)});
  await ok(h, "context.rename", {contextId: "alpha", name: "Alpha now"});
  const before = structuredClone(savedContexts(h.storage));
  // The earlier version finds no contexts.v1, so it starts without contexts. The user names two windows there.
  const twin = context("twin-id", "Beta");
  const other = context("other-id", "Other");
  h.storage[OLD] = structuredClone({"twin-id": twin, "other-id": other, alpha: context("alpha", "Stale")});
  h.firefox.clock.advance(DAY);
  h = await restart(h);
  assert.equal(OLD in h.storage, false);
  assert.deepEqual(h.storage[INDEX].ids, ["alpha", "beta", "gamma", "twin-id", "other-id"]);
  const saved = structuredClone(savedContexts(h.storage));
  for (const id of Object.keys(seed)) assert.deepEqual(saved[id], before[id], `${id} is as this version left it`);
  assert.deepEqual(saved["twin-id"], {...twin, name: "Beta (2)"}, "under a name that is free");
  assert.deepEqual(saved["other-id"], other);
  assert.deepEqual(h.storage[BACKUP], {contexts: seed}, "the backup of the first move stays");
  assert.equal(h.storage[INDEX].backupAt, START);
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    ["Alpha now", "Beta", "Gamma", "Beta (2)", "Other"],
  );
});

test("a context removed just before a crash is gone, and the next start removes its key", async () => {
  let h = await start();
  await h.idle();
  h.firefox.fault.storageRemove = keys => keys.includes(keyOf("beta"));
  assert.deepEqual(await ok(h, "context.delete", {contextId: "beta", expectedTabs: 2}), {id: "beta"});
  assert.deepEqual(h.storage[INDEX].ids, ["alpha", "gamma"]);
  assert.deepEqual(h.storage[INDEX].removed, ["beta"]);
  assert.ok(keyOf("beta") in h.storage, "the crash came before its key was removed");
  assert.deepEqual(
    (await listed(h)).map(([id]) => id),
    ["alpha", "gamma"],
  );

  h.firefox.fault.storageRemove = null;
  h = await restart(h);
  assert.equal(keyOf("beta") in h.storage, false);
  assert.equal("removed" in h.storage[INDEX], false);
  assert.deepEqual(
    (await listed(h)).map(([id]) => id),
    ["alpha", "gamma"],
  );
});

test("a context that comes back under its ID is not removed by what was left of its removal", async () => {
  let h = await start();
  h.firefox.fault.storageRemove = keys => keys.includes(keyOf("beta"));
  await ok(h, "context.archive", {contextId: "beta"});
  assert.deepEqual(h.storage[INDEX].removed, ["beta"]);
  await ok(h, "archive.restore", {contextId: "beta"});
  assert.equal("removed" in h.storage[INDEX], false);
  h.firefox.fault.storageRemove = null;
  h = await restart(h);
  assert.deepEqual(
    (await listed(h)).map(([id]) => id),
    ["alpha", "gamma", "beta"],
  );
  assert.equal(savedContexts(h.storage).beta.tabs.length, 2);
});

test("saving a change to one context writes that context only, and tells the pages only about it", async () => {
  const h = await start({contexts: {...three(), ...manyContexts(2000)}});
  const calls = watchStorage(h.firefox);
  const changes = [];
  h.firefox.events.storage.onChanged.addListener(change => changes.push(structuredClone(change)));
  const before = structuredClone(savedContexts(h.storage).beta);

  await ok(h, "context.rename", {contextId: "beta", name: "Renamed"});
  await ok(h, "context.note.set", {contextId: "beta", note: "Mine"});
  await ok(h, "tab.note.set", {contextId: "beta", tabId: "beta-2", note: "Read"});
  const writes = calls.filter(isContextWrite);
  assert.deepEqual(
    writes.map(({name, keys}) => [name, keys]),
    [
      ["set", [keyOf("beta")]],
      ["set", [keyOf("beta")]],
      ["set", [keyOf("beta")]],
    ],
  );
  assert.ok(Math.max(...writes.map(({bytes}) => bytes)) < 2000, "a few hundred bytes, whatever else is saved");
  assert.deepEqual(
    changes.map(change => Object.keys(change)).filter(keys => keys.some(isStoreKey)),
    [[keyOf("beta")], [keyOf("beta")], [keyOf("beta")]],
  );
  const [change] = changes.filter(item => keyOf("beta") in item);
  assert.deepEqual(change[keyOf("beta")], {oldValue: before, newValue: {...before, name: "Renamed"}});
});

test("an auto-save stores the context of the window that changed, and no other", async () => {
  const firefox = createFirefox({contexts: {...three(), ...manyContexts(2000)}, live: ["alpha", "beta"]});
  const timers = [];
  const h = loadBackground(firefox, {globals: {setTimeout: run => timers.push(run), clearTimeout() {}}});
  const pass = async () => {
    for (let round = 0; round < 6; round++) {
      await h.idle();
      for (const run of timers.splice(0)) run();
    }
    await h.idle();
  };
  await pass();
  const calls = watchStorage(firefox);
  const windowId = [...firefox.windows.values()].find(win => win.contextId === "alpha").id;
  const created = await firefox.browser.tabs.create({windowId, url: "https://example.com/new", title: "New"});
  firefox.events.tabs.onCreated.fire(created);
  await pass();
  const stored = calls.filter(({name, keys}) => name === "set" && keys.some(isStoreKey));
  assert.ok(stored.length >= 1);
  for (const {keys} of stored) assert.deepEqual(keys, [keyOf("alpha")]);
  assert.ok(savedContexts(firefox.storage).alpha.tabs.some(node => node.url === "https://example.com/new"));
});

test("a refresh of the sidebar reads no saved tabs from storage, however many are saved", async () => {
  const bytesRead = {};
  for (const tabs of [150, 5100, 12100]) {
    const firefox = createFirefox({contexts: {...manyContexts(tabs), ...three()}, live: ["alpha"]});
    const h = loadBackground(firefox);
    await h.idle();
    const windowId = [...firefox.windows.keys()][0];
    const refresh = async () => {
      await ok(h, "tree.get", {windowId, appearance: true});
      await ok(h, "group.list", {windowId});
      return ok(h, "context.list", {windowId});
    };
    await refresh();
    const calls = watchStorage(firefox);
    const contexts = await refresh();
    assert.equal(
      contexts.reduce((sum, item) => sum + item.tabs, 0),
      tabs + 6,
      "it still counts every saved tab",
    );
    assert.deepEqual(
      calls.filter(({keys}) => keys.some(isStoreKey)),
      [],
      `${tabs} saved tabs`,
    );
    bytesRead[tabs] = calls.reduce((sum, {bytes}) => sum + bytes, 0);
  }
  assert.equal(bytesRead[5100], bytesRead[150]);
  assert.equal(bytesRead[12100], bytesRead[150]);
  assert.ok(bytesRead[150] < 2000, `${bytesRead[150]} bytes of other settings`);
});

test("writes that change several keys are one call: archive, restore, delete and a new context", async () => {
  const h = await start({storage: {[USAGE]: {alpha: 1, beta: 2, gamma: 3}}});
  const calls = watchStorage(h.firefox);
  const writes = () =>
    calls
      .splice(0)
      .filter(call => isContextWrite(call) || (call.name !== "get" && call.keys.includes(USAGE)))
      .map(({name, keys}) => [name, [...keys].sort()]);

  await ok(h, "context.archive", {contextId: "beta"});
  assert.deepEqual(writes(), [
    ["set", [ARCHIVE, INDEX, USAGE].sort()],
    ["remove", [keyOf("beta")]],
  ]);
  assert.deepEqual(Object.keys(h.storage[ARCHIVE]), ["beta"]);
  assert.deepEqual(h.storage[USAGE], {alpha: 1, gamma: 3});
  assert.equal(keyOf("beta") in h.storage, false);

  h.firefox.clock.advance(1000);
  await ok(h, "archive.restore", {contextId: "beta"});
  const [restore, ...use] = writes();
  assert.deepEqual(restore, ["set", [ARCHIVE, INDEX, keyOf("beta")].sort()]);
  assert.deepEqual(use, [["set", [USAGE]]], "then only when it was last used");
  assert.deepEqual(h.storage[ARCHIVE], {});
  assert.deepEqual(h.storage[INDEX].ids, ["alpha", "gamma", "beta"]);

  await ok(h, "context.delete", {contextId: "gamma", expectedTabs: 2});
  assert.deepEqual(writes().slice(0, 2), [
    ["set", [INDEX, USAGE].sort()],
    ["remove", [keyOf("gamma")]],
  ]);
  assert.equal(keyOf("gamma") in h.storage, false);
  assert.equal("gamma" in h.storage[USAGE], false);
});

test("a write that fails changes nothing, in storage or in memory, and the next one works", async () => {
  const h = await start({storage: {[USAGE]: {beta: 2}}});
  const before = structuredClone(h.storage);
  h.firefox.fault.storageSet = values => Object.keys(values).some(isStoreKey);
  for (const [method, params] of [
    ["context.rename", {contextId: "beta", name: "Renamed"}],
    ["context.archive", {contextId: "beta"}],
    ["context.delete", {contextId: "beta", expectedTabs: 2}],
  ]) {
    const reply = await h.request(method, params);
    assert.equal(reply.ok, false, method);
    assert.deepEqual(structuredClone(h.storage), before, method);
    assert.deepEqual(
      (await listed(h)).map(([, name]) => name),
      ["Alpha", "Beta", "Gamma"],
      method,
    );
  }
  h.firefox.fault.storageSet = null;
  await ok(h, "context.rename", {contextId: "beta", name: "Renamed"});
  assert.equal(savedContexts(h.storage).beta.name, "Renamed");
  assert.equal((await ok(h, "context.get", {contextId: "beta"})).name, "Renamed");
});

test("what the store returns is frozen: changing it in place throws instead of changing what is saved", async () => {
  const h = await start();
  const attempts = {
    "a context's field": "items.alpha.name = 'Changed'",
    "a new field": "items.alpha.later = true",
    "a context's tabs": "items.alpha.tabs = []",
    "a new tab": "items.alpha.tabs.push({id: 'new'})",
    "a tab's field": "items.alpha.tabs[0].note = 'Changed'",
    "the order of the tabs": "items.alpha.tabs.reverse()",
    "a new context": "items.delta = {id: 'delta', name: 'Delta', tabs: []}",
    "a removed context": "delete items.alpha",
  };
  for (const [what, code] of Object.entries(attempts)) {
    await assert.rejects(h.run(`"use strict"; contexts().then(items => { ${code}; })`), {name: "TypeError"}, what);
  }
  assert.deepEqual(structuredClone(savedContexts(h.storage)), three());
  assert.deepEqual(plain(await h.call("contexts")), three());
});

test("the store keeps a copy of what it is given, so the caller's context stays its own", async () => {
  const h = await start();
  const name = await h.run(`(async () => {
    const context = {...(await contexts()).alpha, name: "Mine", tabs: []};
    await saveContext(context);
    context.name = "Changed after the save";
    context.tabs.push({id: "late"});
    return (await contexts()).alpha.name;
  })()`);
  assert.equal(name, "Mine");
  assert.deepEqual(savedContexts(h.storage).alpha.tabs, []);
});

test("a read that starts after a write sees what it wrote", async () => {
  const h = await start();
  const names = await h.run(`(async () => {
    const write = saveContext({...(await contexts()).alpha, name: "Later"});
    const during = (await contexts()).alpha.name;
    await write;
    return [during, (await contexts()).alpha.name];
  })()`);
  assert.deepEqual(plain(names), ["Later", "Later"]);
});

test("the contexts keep the order they were saved in, also where the browser sorts stored keys", async () => {
  for (const sortsStoredKeys of [false, true]) {
    const contexts = {zulu: context("zulu", "Zulu"), mike: context("mike", "Mike"), alpha: context("alpha", "Alpha")};
    const firefox = createFirefox({sortsStoredKeys, clock: createClock(START)});
    await firefox.browser.storage.local.set({[OLD]: contexts});
    let h = await restart({firefox});
    // Chrome hands the old value back sorted, as it always did.
    const moved = sortsStoredKeys ? ["alpha", "mike", "zulu"] : ["zulu", "mike", "alpha"];
    assert.deepEqual(h.storage[INDEX].ids, moved);
    const {windowId} = h.firefox.openWindow([{url: "https://example.com/a", active: true}], {focused: true});
    const {id} = await ok(h, "context.bind", {windowId, name: "Beta"});
    h = await restart(h);
    assert.deepEqual(
      (await listed(h)).map(([key]) => key),
      [...moved, id],
    );
  }
});

test("only the context store names its storage keys, and the sidebar only to tell which context changed", () => {
  const files = readdirSync(join(__dirname, "..", "extension")).filter(file => file.endsWith(".js"));
  const names =
    /contexts\.v1|contextIndex\.v1|context\.v1\.|contextsBackup\.v1|CONTEXT_INDEX_KEY|CONTEXT_KEY_PREFIX|OLD_CONTEXTS_KEY|CONTEXTS_BACKUP_KEY/;
  const naming = files.filter(file => file !== "context-store.js" && names.test(source(file)));
  assert.deepEqual(naming, ["sidebar.js"]);
  const lines = source("sidebar.js")
    .split("\n")
    .filter(line => names.test(line) && !line.trim().startsWith("//"));
  assert.deepEqual(
    lines.map(line => line.trim()),
    ['const SAVED_CONTEXT_PREFIX = "context.v1.";', 'const CONTEXT_KEYS = ["contextIndex.v1", "contextUsage.v1"];'],
  );
  // It compares the change it is told about, and asks storage for neither.
  assert.doesNotMatch(
    source("sidebar.js"),
    /storage\.local\.(get|set|remove)\([^)]*(SAVED_CONTEXT_PREFIX|CONTEXT_KEYS)/,
  );
});

test("the simulated browser refuses another script that reads or writes the store's keys", async () => {
  const h = await start();
  const other = code => vm.runInContext(code, h.sandbox, {filename: "other.js"});
  for (const code of [
    `browser.storage.local.get("${INDEX}")`,
    `browser.storage.local.get(["${USAGE}", "${keyOf("alpha")}"])`,
    "browser.storage.local.get(null)",
    `browser.storage.local.set({"${keyOf("alpha")}": {}})`,
    `browser.storage.local.set({"${OLD}": {}})`,
    `browser.storage.local.remove("${BACKUP}")`,
  ]) {
    await assert.rejects(other(code), /only context-store\.js may/, code);
  }
  assert.deepEqual(plain(await other(`browser.storage.local.get("${USAGE}")`)), {});
  assert.deepEqual(structuredClone(savedContexts(h.storage)), three());
});

test("contextsIn tells which contexts one write stores", async () => {
  const h = await start();
  const stored = [];
  h.firefox.fault.storageSet = values => {
    stored.push(Object.keys(contextsIn(values)));
    return false;
  };
  await ok(h, "context.rename", {contextId: "gamma", name: "Renamed"});
  assert.deepEqual(
    stored.filter(ids => ids.length),
    [["gamma"]],
  );
});
