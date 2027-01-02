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

const NOT_MOVED = "start: read the saved contexts: Error: Simulated storageSet failure";
const OLD_NOT_REMOVED = "start: read the saved contexts: Error: Simulated storageRemove failure";
const NOT_STORED = "start: read the saved contexts: Error: The browser stored no value for 1 of the moved contexts.";
const KEYS_LEFT = "storeContexts: remove the keys of removed contexts: Error: Simulated storageRemove failure";

// What the background has reported so far (errors.js) is exactly this, each as "where: error".
function assertReported(h, lines, what) {
  h.expectReports(...lines);
  const reported = JSON.parse(h.run("JSON.stringify(reportedErrors.map(({where, error}) => where + ': ' + error))"));
  assert.deepEqual(reported, lines, what);
}

// What a page gets when the saved contexts can't be read: the same words whatever failed, and a code for its language.
function assertNotRead(reply, what) {
  assert.equal(reply.ok, false, what);
  assert.equal(reply.code, "contextsNotRead", what);
  assert.match(reply.error, /^Your saved contexts could not be read just now\. They are still stored/, what);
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
      // The index without the digest of the old value, which is only for a start that finds the old key again.
      ["set", [INDEX]],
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
  const sets = calls.filter(({name}) => name === "set");
  assert.deepEqual(
    sets.map(({keys}) => keys.length),
    [242, 1],
    "one write for the contexts, the index and the backup, and the index once more",
  );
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
  assertNotRead(await crashed.request("context.list"));
  assertReported(crashed, [NOT_MOVED]);
  assert.deepEqual(Object.keys(firefox.storage).filter(isStoreKey), [OLD], "all of it is as before");
  assert.deepEqual(firefox.storage[OLD], seed);

  firefox.fault.storageSet = null;
  const h = await restart({firefox});
  assert.deepEqual(structuredClone(savedContexts(firefox.storage)), seed);
  assert.equal(OLD in firefox.storage, false);
  assert.equal((await listed(h)).length, 3);
});

test("the store's start and the removal of what protocol 2 stored don't wait for each other, and neither stops the other", async () => {
  const old = {"bridge.v1": {enabled: false}, "reviewAccess.v1": {grant: {digest: "d"}}};
  const failed = createFirefox({contexts: three(), storage: structuredClone(old), clock: createClock(START)});
  failed.fault.storageSet = values => INDEX in values;
  const without = loadBackground(failed);
  assertNotRead(await without.request("context.list"));
  await without.run("pending");
  assert.equal("reviewAccess.v1" in failed.storage, false, "the removal went on without the contexts");
  assertReported(without, [NOT_MOVED]);

  const firefox = createFirefox({contexts: three(), storage: structuredClone(old), clock: createClock(START)});
  firefox.fault.storageRemove = keys => keys.includes("reviewAccess.v1");
  const h = loadBackground(firefox);
  h.expectReports("start: recover actions and the bridge: Error: Simulated storageRemove failure");
  assert.equal((await listed(h)).length, 3, "the contexts are there without the removal");
  await h.run("pending");
  assert.deepEqual(firefox.storage["reviewAccess.v1"], old["reviewAccess.v1"]);
  assert.deepEqual(Object.keys(savedContexts(firefox.storage)), Object.keys(three()));
});

test("a crash before the old key is removed leaves both, whole, and the next start finishes without changing a context", async () => {
  const seed = three();
  const firefox = createFirefox({contexts: structuredClone(seed), clock: createClock(START)});
  firefox.fault.storageRemove = keys => keys.includes(OLD);
  const crashed = loadBackground(firefox);
  assertNotRead(await crashed.request("context.list"), "nothing works with half a move");
  assertReported(crashed, [OLD_NOT_REMOVED]);
  assert.deepEqual(firefox.storage[OLD], seed, "the old layout is whole");
  assert.deepEqual(structuredClone(savedContexts(firefox.storage)), seed, "and so is the new one");
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed});
  const index = structuredClone(firefox.storage[INDEX]);

  firefox.fault.storageRemove = null;
  firefox.clock.advance(60000);
  const calls = watchStorage(firefox);
  const h = await restart({firefox});
  assert.equal(OLD in firefox.storage, false);
  assert.equal(typeof index.moved, "string", "the index knew which old value it had moved");
  const {moved: _, ...moved} = index;
  assert.deepEqual(firefox.storage[INDEX], moved, "the same index, with the time of the first try");
  assert.deepEqual(structuredClone(savedContexts(firefox.storage)), seed);
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed});
  assert.deepEqual(
    calls.filter(({name}) => name !== "get").map(({name, keys}) => [name, keys]),
    [
      ["remove", [OLD]],
      ["set", [INDEX]],
    ],
    "no context is stored a second time",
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
  // A read costs nothing for it: a start or a write removes it.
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
  assertReported(h, ["start: tidy the index of the saved contexts: Error: Simulated storageRemove failure"]);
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
  h.storage[OLD] = structuredClone({"twin-id": twin, "other-id": other});
  h.firefox.clock.advance(DAY);
  h = await restart(h);
  assert.equal(OLD in h.storage, false);
  assert.deepEqual(h.storage[INDEX].ids, ["alpha", "beta", "gamma", "twin-id", "other-id"]);
  assert.equal("moved" in h.storage[INDEX], false);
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

// The state that the two tests below start from: the move stored the new layout, and the old key is still there, because
// it could not be removed or Firefox crashed before. The store refuses to work, so the user goes back to the version
// before, which works from contexts.v1 at once. `change` is what the user does there.
async function wentBack(seed, change, options = {}) {
  const firefox = createFirefox({contexts: structuredClone(seed), clock: createClock(START), ...options});
  firefox.fault.storageRemove = keys => keys.includes(OLD);
  const refused = loadBackground(firefox);
  assertNotRead(await refused.request("context.list"));
  assertReported(refused, [OLD_NOT_REMOVED]);
  const moved = structuredClone(savedContexts(firefox.storage));
  const old = structuredClone(firefox.storage[OLD]);
  change(old);
  firefox.storage[OLD] = old;
  firefox.clock.advance(DAY);
  return {firefox, moved, old};
}
const copiesOf = (storage, ids) => Object.values(savedContexts(storage)).filter(({id}) => !ids.includes(id));
// What the user wrote in a context: its name, note and saved time, and of each tab its place, address, name and note.
// Not the IDs, which a copy gets anew.
function written({name, note, savedAt, tabs}) {
  const place = new Map(tabs.map((node, index) => [node.id, index]));
  return {
    name,
    note,
    savedAt,
    tabs: tabs.map(node => [
      place.get(node.parentId) ?? null,
      node.url,
      node.title,
      node.label,
      node.note,
      node.pinned,
    ]),
  };
}

test("a context that the version before changed while contexts.v1 was still there is kept, as a copy with new IDs", async () => {
  const seed = {...three(), delta: context("delta", "Delta")};
  seed.alpha.window = {name: "a-window", savedAt: seed.alpha.savedAt};
  const {firefox, moved, old} = await wentBack(seed, items => {
    // A context note, a tab's note and one more tab, a new name, and one context left as it was.
    Object.assign(items.alpha, {note: "Call Ana", savedAt: "2026-12-05T10:00:00.000Z"});
    items.beta.tabs[1].note = "Read this";
    items.beta.tabs.push(tab("beta-3", "beta-2", {label: "Mine"}));
    items.gamma.name = "Gamma, renamed";
  });
  const ids = Object.keys(seed);
  const calls = watchStorage(firefox);
  firefox.fault.storageRemove = null;
  const h = await restart({firefox});

  assert.equal(OLD in firefox.storage, false);
  const saved = structuredClone(savedContexts(firefox.storage));
  for (const id of ids) assert.deepEqual(saved[id], moved[id], `${id} stays as it was in the new layout, under its ID`);
  const copies = copiesOf(firefox.storage, ids);
  assert.deepEqual(
    copies.map(({name}) => name),
    ["Alpha (2)", "Beta (2)", "Gamma, renamed"],
    "one copy of each that differs, under a free name, and none of the one that is the same",
  );
  assert.deepEqual(firefox.storage[INDEX].ids, [...ids, ...copies.map(({id}) => id)]);
  const [alpha, beta, gamma] = copies;
  assert.deepEqual(written(alpha), written({...old.alpha, name: "Alpha (2)"}));
  assert.deepEqual(written(beta), written({...old.beta, name: "Beta (2)"}));
  assert.deepEqual(written(gamma), written(old.gamma));
  assert.equal(alpha.note, "Call Ana");
  assert.deepEqual(
    beta.tabs.map(node => [node.note, node.label]),
    [
      ["", null],
      ["Read this", null],
      ["", "Mine"],
    ],
  );
  // Nothing takes a copy for the context it is a copy of: not its ID, not its tabs, not its window.
  const used = new Set(Object.values(moved).flatMap(item => [item.id, ...item.tabs.map(node => node.id)]));
  for (const copy of copies) {
    for (const id of [copy.id, ...copy.tabs.map(node => node.id)]) assert.equal(used.has(id), false, id);
    assert.equal("window" in copy, false);
  }
  assert.deepEqual(saved.alpha.window, seed.alpha.window, "the context of the new layout keeps its window");
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed}, "the backup of the first move stays");
  // The copies, the index and nothing else, in one write.
  const [write] = calls.filter(({name}) => name === "set");
  assert.deepEqual([...write.keys].sort(), [INDEX, ...copies.map(({id}) => keyOf(id))].sort());
  assert.deepEqual(
    (await listed(h)).map(([, name, tabs]) => [name, tabs]),
    [
      ["Alpha", 2],
      ["Beta", 2],
      ["Gamma", 2],
      ["Delta", 2],
      ["Alpha (2)", 2],
      ["Beta (2)", 3],
      ["Gamma, renamed", 2],
    ],
  );
});

test("a start that finds the same old value again adds no copy a second time", async () => {
  const seed = three();
  const {firefox} = await wentBack(seed, items => {
    items.alpha.note = "Call Ana";
    items.fresh = context("fresh", "Beta");
  });
  // The old key still can't be removed: each start, and each request after a while, tries the move again.
  for (let round = 0; round < 3; round++) {
    const again = await restart({firefox});
    assertNotRead(await again.request("context.list"));
    firefox.clock.advance(60000);
    assertNotRead(await again.request("context.get", {contextId: "alpha"}));
    assertReported(again, [OLD_NOT_REMOVED], "the second try failed in the same way, which is reported once");
    assert.deepEqual(
      Object.values(savedContexts(firefox.storage)).map(({name}) => name),
      ["Alpha", "Beta", "Gamma", "Alpha (2)", "Beta (2)"],
      `start ${round + 1}`,
    );
  }
  firefox.fault.storageRemove = null;
  const h = await restart({firefox});
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    ["Alpha", "Beta", "Gamma", "Alpha (2)", "Beta (2)"],
  );
  assert.equal(savedContexts(firefox.storage).fresh.name, "Beta (2)", "a new context keeps its ID");
  assert.equal(OLD in firefox.storage, false);
  assert.equal("moved" in firefox.storage[INDEX], false);
});

// What the version before does between two starts of this one, while contexts.v1 is still there: it works from that key
// and stores it whole after each change.
function changedThere(firefox, change) {
  const old = structuredClone(firefox.storage[OLD]);
  change(old);
  firefox.storage[OLD] = old;
  firefox.clock.advance(DAY);
}
// A start of this version that can't remove the old key either.
async function stuckStart(firefox) {
  const h = await restart({firefox});
  assertNotRead(await h.request("context.list"));
  assertReported(h, [OLD_NOT_REMOVED]);
  return h;
}
const savedNames = storage => Object.values(savedContexts(storage)).map(({name}) => name);
const savedNotes = storage => Object.values(savedContexts(storage)).map(({name, note}) => [name, note ?? ""]);
// The old contexts that the index remembers as kept, although the store has another one under their ID.
const keptIds = storage => Object.keys(storage[INDEX].kept?.digests ?? {});

test("a context that was copied is not copied again when the old value changes elsewhere", async () => {
  const seed = {...three(), delta: context("delta", "Delta")};
  const {firefox} = await wentBack(seed, items => {
    items.alpha.note = "Call Ana";
  });
  await stuckStart(firefox);
  assert.deepEqual(savedNames(firefox.storage), ["Alpha", "Beta", "Gamma", "Delta", "Alpha (2)"]);
  // Three more starts that can't remove the old key, with one other context changed before each.
  changedThere(firefox, items => {
    items.beta.note = "Book a room";
  });
  await stuckStart(firefox);
  assert.deepEqual(savedNames(firefox.storage), ["Alpha", "Beta", "Gamma", "Delta", "Alpha (2)", "Beta (2)"]);
  changedThere(firefox, items => {
    items.gamma.tabs[0].note = "Read this";
  });
  await stuckStart(firefox);
  changedThere(firefox, items => {
    items.delta.name = "Delta, renamed";
  });
  await stuckStart(firefox);
  const names = ["Alpha", "Beta", "Gamma", "Delta", "Alpha (2)", "Beta (2)", "Gamma (2)", "Delta, renamed"];
  assert.deepEqual(savedNames(firefox.storage), names, "one copy of each, and one of Alpha, not four");
  assert.deepEqual(keptIds(firefox.storage), ["alpha", "beta", "gamma", "delta"]);

  firefox.fault.storageRemove = null;
  const h = await restart({firefox});
  assert.equal(OLD in firefox.storage, false);
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    names,
  );
  const saved = Object.values(savedContexts(firefox.storage));
  assert.deepEqual(
    saved.map(({note, tabs}) => [note ?? "", tabs[0].note]),
    [
      ["", ""],
      ["", ""],
      ["", ""],
      ["", ""],
      ["Call Ana", ""],
      ["Book a room", ""],
      ["", "Read this"],
      ["", ""],
    ],
    "each copy has what was written there",
  );
  assert.deepEqual(
    firefox.storage[INDEX],
    {schema: 1, ids: saved.map(({id}) => id), backupAt: START},
    "the index remembers the old contexts no longer than the old key is there",
  );
});

test("a new context that got a free name is not copied when the old value changes elsewhere", async () => {
  const {firefox} = await wentBack(three(), items => {
    items.fresh = context("fresh", "Beta");
  });
  await stuckStart(firefox);
  assert.deepEqual(savedNames(firefox.storage), ["Alpha", "Beta", "Gamma", "Beta (2)"]);
  changedThere(firefox, items => {
    items.alpha.note = "Call Ana";
  });
  await stuckStart(firefox);
  changedThere(firefox, items => {
    items.gamma.note = "Pack";
  });
  await stuckStart(firefox);
  assert.deepEqual(
    savedNames(firefox.storage),
    ["Alpha", "Beta", "Gamma", "Beta (2)", "Alpha (2)", "Gamma (2)"],
    "and no Beta (3)",
  );
  firefox.fault.storageRemove = null;
  const h = await restart({firefox});
  assert.deepEqual(
    (await listed(h)).map(([id, name]) => [["alpha", "beta", "gamma", "fresh"].includes(id) ? id : "copy", name]),
    [
      ["alpha", "Alpha"],
      ["beta", "Beta"],
      ["gamma", "Gamma"],
      ["fresh", "Beta (2)"],
      ["copy", "Alpha (2)"],
      ["copy", "Gamma (2)"],
    ],
  );
  assert.equal("kept" in firefox.storage[INDEX], false);
});

test("a context that the version before changed again after it was copied is kept once more", async () => {
  const {firefox} = await wentBack(three(), items => {
    items.alpha.note = "Call Ana";
    items.fresh = context("fresh", "Beta");
  });
  await stuckStart(firefox);
  changedThere(firefox, items => {
    items.alpha.note = "Call Ana at five";
    items.fresh.note = "Written later";
  });
  await stuckStart(firefox);
  const notes = [
    ["Alpha", ""],
    ["Beta", ""],
    ["Gamma", ""],
    ["Alpha (2)", "Call Ana"],
    ["Beta (2)", ""],
    ["Alpha (3)", "Call Ana at five"],
    ["Beta (3)", "Written later"],
  ];
  assert.deepEqual(savedNotes(firefox.storage), notes, "both of what was written there, each time");
  assert.equal(savedContexts(firefox.storage).fresh.name, "Beta (2)", "the new context keeps its ID, as it first came");
  // The same value once more, and then a change elsewhere: nothing of the two is kept a third time.
  await stuckStart(firefox);
  changedThere(firefox, items => {
    items.gamma.note = "Pack";
  });
  await stuckStart(firefox);
  assert.deepEqual(savedNotes(firefox.storage), [...notes, ["Gamma (2)", "Pack"]]);
  firefox.fault.storageRemove = null;
  const h = await restart({firefox});
  assert.equal((await listed(h)).length, 8);
  assert.equal(OLD in firefox.storage, false);
});

test("a context that was copied is not copied again when only the order of its keys changes with the old value", async () => {
  for (const sortsStoredKeys of [false, true]) {
    const options = {sortsStoredKeys};
    const {firefox} = await wentBack(three(), items => void Object.assign(items.alpha, {note: "Call Ana"}), options);
    await stuckStart(firefox);
    changedThere(firefox, items => {
      items.alpha = reordered(items.alpha);
      items.beta.note = "Book a room";
    });
    await stuckStart(firefox);
    const names = ["Alpha", "Beta", "Gamma", "Alpha (2)", "Beta (2)"];
    assert.deepEqual(savedNames(firefox.storage), names, `sorted: ${sortsStoredKeys}`);
  }
});

test("whatever the version before changes between starts that can't remove the old key, each state is saved once", async () => {
  // Which context it was, and what was written in it: a copy has other IDs and another name, and these two as they were.
  const stateOf = item => `${item.tabs[0].url} ${item.note ?? ""}`;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    let random = seed;
    // The same choices in every run.
    const pick = count => {
      random = (random * 48271) % 2147483647;
      return random % count;
    };
    const first = {...three(), delta: context("delta", "Delta"), epsilon: context("epsilon", "Epsilon")};
    const {firefox} = await wentBack(first, () => {});
    const met = new Set(Object.values(first).map(stateOf));
    let changes = 0;
    let moved = {};
    for (let round = 0; round < 40; round++) {
      changedThere(firefox, items => {
        for (let count = pick(4); count > 0; count--) {
          const ids = Object.keys(items);
          const id = ids[pick(ids.length)];
          const change = pick(10);
          // Mostly a note. Else a new context, also under a name that is taken, one context less, or one as it first was.
          if (change < 6) items[id].note = `Note ${++changes}`;
          else if (change < 8) items[`new-${++changes}`] = context(`new-${changes}`, items[id].name);
          else if (change < 9 && ids.length > 1) delete items[id];
          else if (first[id]) items[id] = structuredClone(first[id]);
        }
      });
      for (const item of Object.values(firefox.storage[OLD])) met.add(stateOf(item));
      await stuckStart(firefox);
      const saved = Object.values(savedContexts(firefox.storage)).map(stateOf);
      assert.deepEqual([...saved].sort(), [...met].sort(), `choices ${seed}, start ${round + 1}`);
      const names = savedNames(firefox.storage);
      assert.equal(new Set(names).size, names.length, "each under a name of its own");
      // The index remembers contexts of the old value that it moved last, and no others.
      if (firefox.storage[INDEX].moved !== moved.digest) {
        moved = {digest: firefox.storage[INDEX].moved, ids: Object.keys(firefox.storage[OLD])};
      }
      assert.deepEqual(
        keptIds(firefox.storage).filter(id => !moved.ids.includes(id)),
        [],
      );
    }
    assert.ok(met.size > 40, `${met.size} states`);
    firefox.fault.storageRemove = null;
    const h = await restart({firefox});
    assert.equal((await listed(h)).length, met.size);
    assert.deepEqual(
      Object.keys(firefox.storage[INDEX]).sort(),
      ["ids", "schema"],
      "40 days on, without the backup too",
    );
  }
});

test("the index remembers only the old contexts that differ, however often the old value changes", async () => {
  const seed = Object.fromEntries(Array.from({length: 30}, (_, i) => [`c${i}`, context(`c${i}`, `C${i}`)]));
  const {firefox} = await wentBack(seed, items => {
    items.c0.note = "Round 0";
  });
  await stuckStart(firefox);
  const first = JSON.stringify(firefox.storage[INDEX].kept).length;
  for (let round = 1; round <= 12; round++) {
    changedThere(firefox, items => {
      items.c0.note = `Round ${round}`;
    });
    await stuckStart(firefox);
    assert.deepEqual(keptIds(firefox.storage), ["c0"], `round ${round}`);
  }
  assert.equal(JSON.stringify(firefox.storage[INDEX].kept).length, first, "as large as after the first change");
  const {of, digests} = firefox.storage[INDEX].kept;
  assert.equal(of, firefox.storage[INDEX].moved);
  assert.match(digests.c0, /^[0-9a-f]{64}$/);
  assert.equal(copiesOf(firefox.storage, Object.keys(seed)).length, 13, "each state of it was kept");
  // A context that is the same again, or that the version before no longer has, is no longer remembered.
  changedThere(firefox, items => {
    items.c1.note = "Written";
    items.c2.note = "Written too";
  });
  await stuckStart(firefox);
  assert.deepEqual(keptIds(firefox.storage), ["c0", "c1", "c2"]);
  changedThere(firefox, items => {
    Object.assign(items, {c0: structuredClone(seed.c0), c3: {...items.c3, note: "And here"}});
    delete items.c1;
  });
  await stuckStart(firefox);
  assert.deepEqual(keptIds(firefox.storage), ["c2", "c3"]);
  assert.equal(copiesOf(firefox.storage, Object.keys(seed)).length, 16);
});

test("an index that the first version with the store wrote is read as before, and remembers from the next move on", async () => {
  // That version's index: one digest of the whole old value, as `moved`, and nothing for each context.
  const released = async () => {
    const {firefox} = await wentBack(three(), items => {
      items.alpha.note = "Call Ana";
    });
    await stuckStart(firefox);
    const {kept, ...index} = firefox.storage[INDEX];
    assert.deepEqual(Object.keys(index).sort(), ["backupAt", "ids", "moved", "schema"]);
    assert.deepEqual(Object.keys(kept.digests), ["alpha"]);
    firefox.storage[INDEX] = index;
    return firefox;
  };

  // The same old value: no copy.
  let firefox = await released();
  await stuckStart(firefox);
  assert.deepEqual(savedNames(firefox.storage), ["Alpha", "Beta", "Gamma", "Alpha (2)"]);
  assert.equal("kept" in firefox.storage[INDEX], false, "and nothing is written for it");

  // Another old value: that index does not say which context was copied, so each that differs is copied, once more.
  firefox = await released();
  changedThere(firefox, items => {
    items.beta.note = "Book a room";
  });
  await stuckStart(firefox);
  const once = [
    ["Alpha", ""],
    ["Beta", ""],
    ["Gamma", ""],
    ["Alpha (2)", "Call Ana"],
    ["Alpha (3)", "Call Ana"],
    ["Beta (2)", "Book a room"],
  ];
  assert.deepEqual(savedNotes(firefox.storage), once);
  assert.deepEqual(keptIds(firefox.storage), ["alpha", "beta"]);
  // From here on the index knows them.
  changedThere(firefox, items => {
    items.gamma.note = "Pack";
  });
  await stuckStart(firefox);
  assert.deepEqual(savedNotes(firefox.storage), [...once, ["Gamma (2)", "Pack"]]);

  // An index without a digest, as after a move that was finished: the same, from the first start.
  const h = await start();
  firefox = h.firefox;
  assert.deepEqual(Object.keys(firefox.storage[INDEX]).sort(), ["backupAt", "ids", "schema"]);
  firefox.storage[OLD] = {...three(), alpha: {...context("alpha", "Alpha"), note: "Call Ana"}};
  firefox.fault.storageRemove = keys => keys.includes(OLD);
  await stuckStart(firefox);
  changedThere(firefox, items => {
    items.beta.note = "Book a room";
  });
  await stuckStart(firefox);
  assert.deepEqual(savedNotes(firefox.storage), [
    ["Alpha", ""],
    ["Beta", ""],
    ["Gamma", ""],
    ["Alpha (2)", "Call Ana"],
    ["Beta (2)", "Book a room"],
  ]);
});

test("what the index remembers of another old value than the one it moved last does not count", async () => {
  const {firefox} = await wentBack(three(), items => {
    items.alpha.note = "Call Ana";
  });
  await stuckStart(firefox);
  assert.deepEqual(keptIds(firefox.storage), ["alpha"]);
  // The first version with the store moves another old value: it stores its digest, and leaves what it does not know.
  firefox.storage[INDEX] = {...firefox.storage[INDEX], moved: "0".repeat(64)};
  changedThere(firefox, items => {
    items.beta.note = "Book a room";
  });
  await stuckStart(firefox);
  assert.deepEqual(
    savedNotes(firefox.storage),
    [
      ["Alpha", ""],
      ["Beta", ""],
      ["Gamma", ""],
      ["Alpha (2)", "Call Ana"],
      ["Alpha (3)", "Call Ana"],
      ["Beta (2)", "Book a room"],
    ],
    "a copy too many, and none too few",
  );
  assert.equal(firefox.storage[INDEX].kept.of, firefox.storage[INDEX].moved);

  // Left in an index without a digest, it goes at the next start.
  const h = await start();
  h.storage[INDEX] = {...h.storage[INDEX], kept: {of: "0".repeat(64), digests: {alpha: "1".repeat(64)}}};
  const again = await restart(h);
  assert.deepEqual(again.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma"], backupAt: START});
});

test("what the index remembers of the old contexts does not count for a copy that the browser did not store", async () => {
  const {firefox} = await wentBack(three(), items => {
    items.alpha.note = "Call Ana";
    items.beta.note = "Book a room";
  });
  const {local} = firefox.browser.storage;
  const {set} = local;
  // A browser that answers the write of the two copies, and has not stored the first.
  local.set = async values => {
    await set(values);
    const [lost] = Object.keys(values).filter(key => values[key]?.name === "Alpha (2)");
    delete firefox.storage[lost];
  };
  const lossy = await restart({firefox});
  assertNotRead(await lossy.request("context.list"));
  assertReported(lossy, [NOT_STORED]);
  assert.deepEqual(keptIds(firefox.storage), ["alpha", "beta"], "the index says that both were kept");
  assert.equal(firefox.storage[INDEX].ids.length, 5);

  local.set = set;
  // Also when the old value has changed elsewhere since.
  changedThere(firefox, items => {
    items.gamma.note = "Pack";
  });
  await stuckStart(firefox);
  // The index can't tell whose copy is lost, so each that differs is copied again: one too many of Beta, none lost.
  assert.deepEqual(savedNotes(firefox.storage), [
    ["Alpha", ""],
    ["Beta", ""],
    ["Gamma", ""],
    ["Beta (2)", "Book a room"],
    ["Alpha (2)", "Call Ana"],
    ["Beta (3)", "Book a room"],
    ["Gamma (2)", "Pack"],
  ]);
  changedThere(firefox, items => {
    items.gamma.note = "Pack light";
  });
  firefox.fault.storageRemove = null;
  const h = await restart({firefox});
  assert.equal((await listed(h)).length, 8, "and then they count again");
  assert.equal(OLD in firefox.storage, false);
});

test("an old context with the ID __proto__ that differs from the stored one is kept as a copy", async () => {
  const seed = three();
  Object.defineProperty(seed, "__proto__", {
    value: context("__proto__", "Proto"),
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const {firefox} = await wentBack(seed, items => {
    Object.getOwnPropertyDescriptor(items, "__proto__").value.note = "Written there";
  });
  await stuckStart(firefox);
  assert.deepEqual(savedNotes(firefox.storage).at(-1), ["Proto (2)", "Written there"]);
});

test("the same old value and a start that writes keeps what the index remembers", async () => {
  const {firefox} = await wentBack(three(), items => {
    items.alpha.note = "Call Ana";
  });
  await stuckStart(firefox);
  const kept = structuredClone(firefox.storage[INDEX].kept);
  // The archive has a tree to repair, so the start writes although the old value is the same.
  const damaged = [tab("a1"), tab("a2", "a1", {pinned: true})];
  firefox.storage[ARCHIVE] = {arch: {...context("arch", "Arch", damaged), archivedAt: START}};
  await stuckStart(firefox);
  assert.equal(firefox.storage[ARCHIVE].arch.tabs[0].id, "a2", "the start wrote the repaired tree");
  assert.deepEqual(firefox.storage[INDEX].kept, kept);
  changedThere(firefox, items => {
    items.beta.note = "Book a room";
  });
  await stuckStart(firefox);
  assert.deepEqual(savedNames(firefox.storage), ["Alpha", "Beta", "Gamma", "Alpha (2)", "Beta (2)"]);
});

test("a start that writes and finds nothing that differs leaves nothing remembered of another old value", async () => {
  const {firefox} = await wentBack(three(), items => {
    items.alpha.note = "Call Ana";
  });
  await stuckStart(firefox);
  // As a version that does not know `kept` leaves the index when it moves another old value.
  firefox.storage[INDEX] = {...firefox.storage[INDEX], moved: "0".repeat(64)};
  changedThere(firefox, items => {
    delete items.alpha.note;
    items.fresh = context("fresh", "Fresh");
  });
  await stuckStart(firefox);
  assert.deepEqual(savedNames(firefox.storage), ["Alpha", "Beta", "Gamma", "Alpha (2)", "Fresh"]);
  assert.equal("kept" in firefox.storage[INDEX], false);
});

// An object with this key as a key of its own, also for a name that every object has. Storage gives such a key back.
const withKey = (items, id, value) =>
  Object.defineProperty(items, id, {value, enumerable: true, writable: true, configurable: true});
const ODD_IDS = ["__proto__", "constructor", "toString", "hasOwnProperty"];

test("a context whose ID is a name that every object has is moved, saved and read like any other", async () => {
  for (const id of ODD_IDS) {
    const seed = withKey(three(), id, context(id, "Odd"));
    let h = await start({contexts: structuredClone(seed)});
    const ids = ["alpha", "beta", "gamma", id];
    assert.deepEqual(h.storage[INDEX].ids, ids, id);
    assert.deepEqual(h.storage[keyOf(id)], context(id, "Odd"), id);
    assert.ok(Object.hasOwn(h.storage[BACKUP].contexts, id), id);
    assert.equal((await ok(h, "context.get", {contextId: id})).name, "Odd", id);
    // A save of it, and of another context next to it.
    await ok(h, "context.rename", {contextId: id, name: "Odd now"});
    await ok(h, "context.note.set", {contextId: id, note: "Mine"});
    await ok(h, "context.rename", {contextId: "beta", name: "Beta now"});
    assert.deepEqual(h.storage[INDEX].ids, ids, id);
    assert.deepEqual([h.storage[keyOf(id)].name, h.storage[keyOf(id)].note], ["Odd now", "Mine"], id);
    h = await restart(h);
    const names = ["Alpha", "Beta now", "Gamma", "Odd now"];
    assert.deepEqual(
      (await listed(h)).map(([, name]) => name),
      names,
      id,
    );
    // What the older version stores when it finds no contexts.v1: the context is in no archive, so it keeps its ID.
    h.storage[OLD] = {fresh: context("fresh", "Fresh")};
    h = await restart(h);
    assert.deepEqual(h.storage[INDEX], {schema: 1, ids: [...ids, "fresh"], backupAt: START}, id);
    // Removed, and saved as a new one, as a restore from the archive does.
    h.sandbox.oddId = id;
    await h.run("storeContexts({removed: [oddId]})");
    assert.deepEqual(h.storage[INDEX].ids, ["alpha", "beta", "gamma", "fresh"], id);
    assert.equal(keyOf(id) in h.storage, false, id);
    await h.run(`storeContexts({saved: [{id: oddId, name: "Back", tabs: []}]})`);
    assert.deepEqual(h.storage[INDEX].ids, ["alpha", "beta", "gamma", "fresh", id], id);
    assert.equal(h.storage[keyOf(id)].name, "Back", id);
    assert.deepEqual(plain(await h.run("contexts().then(items => [Object.keys(items).length, items[oddId].name])")), [
      5,
      "Back",
    ]);
    h = await restart(h);
    assert.deepEqual(
      (await listed(h)).map(([, name]) => name),
      ["Alpha", "Beta now", "Gamma", "Fresh", "Back"],
      id,
    );
  }
});

test("a context whose ID is a name that every object has is kept when the version before changed or added it", async () => {
  for (const id of ODD_IDS) {
    const seed = withKey(three(), id, context(id, "Odd"));
    const {firefox} = await wentBack(seed, items => {
      Object.getOwnPropertyDescriptor(items, id).value.note = "Written there";
    });
    await stuckStart(firefox);
    const notes = [
      ["Alpha", ""],
      ["Beta", ""],
      ["Gamma", ""],
      ["Odd", ""],
      ["Odd (2)", "Written there"],
    ];
    assert.deepEqual(savedNotes(firefox.storage), notes, id);
    assert.deepEqual(keptIds(firefox.storage), [id]);
    assert.ok(Object.hasOwn(firefox.storage[INDEX].kept.digests, id), id);
    // Once, also when the old value changes elsewhere.
    changedThere(firefox, items => {
      items.beta.note = "Book a room";
    });
    await stuckStart(firefox);
    assert.deepEqual(savedNotes(firefox.storage), [...notes, ["Beta (2)", "Book a room"]], id);
    assert.deepEqual(keptIds(firefox.storage), ["beta", id]);

    // A new one, under a name that is taken.
    const h = await start();
    h.storage[OLD] = withKey({}, id, context(id, "Beta"));
    const again = await restart(h);
    assert.deepEqual(again.storage[INDEX].ids, ["alpha", "beta", "gamma", id], id);
    assert.equal(again.storage[keyOf(id)].name, "Beta (2)", id);
    assert.equal((await listed(again)).length, 4, id);
  }
});

// What contexts.v1 can hold under an ID that is no context. The store lists none of it.
const noContexts = () => ({
  n: null,
  s: "text",
  k: 7,
  list: [1],
  empty: {},
  named: {name: "Named"},
  tabless: {id: "tabless", name: "Tabless", note: "Mine", tabs: "none"},
});
// All of it but nothing at all, as the backup keeps it.
const keptLater = () =>
  Object.entries(noContexts())
    .filter(([, value]) => value !== null)
    .map(([id, value]) => ({[id]: value}));
// What fails for good when the store lists a value that is no context.
async function assertContextsWork(h, names) {
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    names,
  );
  const file = JSON.parse((await ok(h, "contexts-file.create")).text);
  assert.deepEqual(file.contexts.map(({name}) => name).sort(), [...names].sort());
  await ok(h, "context.rename", {contextId: "alpha", name: "Alpha now"});
  const {id} = await ok(h, "context.create", {name: "Created"});
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name).sort(),
    [...names.filter(name => name !== "Alpha"), "Alpha now", "Created"].sort(),
  );
  await ok(h, "context.rename", {contextId: "alpha", name: "Alpha"});
  assert.equal(savedContexts(h.storage)[id].name, "Created");
}

test("a value of contexts.v1 that is no context is moved as none, and stays in the backup", async () => {
  const seed = {...three(), ...noContexts()};
  const h = await start({contexts: structuredClone(seed)});
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma"], backupAt: START});
  assert.deepEqual(
    Object.keys(h.storage).filter(isStoreKey).sort(),
    [BACKUP, INDEX, keyOf("alpha"), keyOf("beta"), keyOf("gamma")].sort(),
  );
  assert.deepEqual(h.storage[BACKUP], {contexts: seed}, "the old value, with all of it");
  await assertContextsWork(h, ["Alpha", "Beta", "Gamma"]);
  assert.equal((await listed(await restart(h))).length, 4);

  // The same when the old key can't be removed and the old value changes: nothing of it is kept a second time.
  const {firefox} = await wentBack(seed, items => {
    items.alpha.note = "Call Ana";
  });
  await stuckStart(firefox);
  changedThere(firefox, items => {
    items.s = "other text";
  });
  await stuckStart(firefox);
  assert.deepEqual(savedNames(firefox.storage), ["Alpha", "Beta", "Gamma", "Alpha (2)"]);
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed, later: [{s: "other text"}]});
});

test("a value that is no context in a contexts.v1 next to the store is kept in the backup, and not stored as a context", async () => {
  const seed = three();
  let h = await start({contexts: structuredClone(seed)});
  h.storage[OLD] = {...three(), ...noContexts()};
  h = await restart(h);
  assert.equal(OLD in h.storage, false);
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma"], backupAt: START});
  assert.deepEqual(h.storage[BACKUP], {contexts: seed, later: keptLater()});
  for (const id of Object.keys(noContexts())) assert.equal(keyOf(id) in h.storage, false, id);
  await assertContextsWork(h, ["Alpha", "Beta", "Gamma"]);

  // An object without a list of tabs under the ID of a stored context is no copy of it either.
  h.storage[OLD] = {beta: {id: "beta", name: "Beta", note: "No tabs"}};
  h = await restart(h);
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    ["Alpha", "Beta", "Gamma", "Created"],
  );
  assert.deepEqual(h.storage[BACKUP].later.at(-1), {beta: {id: "beta", name: "Beta", note: "No tabs"}});

  // While the old key can't be removed: once, whatever else changes.
  const {firefox} = await wentBack(seed, items => void Object.assign(items, noContexts()));
  await stuckStart(firefox);
  assert.deepEqual(firefox.storage[INDEX].ids, ["alpha", "beta", "gamma"]);
  changedThere(firefox, items => {
    items.alpha.note = "Call Ana";
  });
  await stuckStart(firefox);
  firefox.fault.storageRemove = null;
  const after = await restart({firefox});
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed, later: keptLater()});
  await assertContextsWork(after, ["Alpha", "Beta", "Gamma", "Alpha (2)"]);
});

// The report of a start that took these IDs out of the index.
const TAKEN_OUT = ids => `start: read the saved contexts: Error: The index listed values that are no context: ${ids}`;
const TIDY_KEYS_LEFT = "start: tidy the index of the saved contexts: Error: Simulated storageRemove failure";

test("a value that is no context and that an earlier version of the store listed is taken out at the next start", async () => {
  const values = noContexts();
  // What that version left: each value under a key of a context, and its ID in the index.
  const listedThere = h => {
    const index = h.storage[INDEX];
    h.storage[INDEX] = {...index, ids: [...index.ids, ...Object.keys(values)]};
    for (const [id, value] of Object.entries(values)) h.storage[keyOf(id)] = structuredClone(value);
  };
  const seed = three();
  let h = await start({contexts: structuredClone(seed)});
  listedThere(h);
  h.firefox.clock.advance(DAY);
  h = await restart(h);
  assertReported(h, [TAKEN_OUT(Object.keys(values))], "it says so, once");
  // The backup's 14 days count from this start.
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma"], backupAt: START + DAY});
  for (const id of Object.keys(values)) assert.equal(keyOf(id) in h.storage, false, `the key of ${id} is gone`);
  assert.deepEqual(h.storage[BACKUP], {contexts: seed, later: keptLater()});
  await assertContextsWork(h, ["Alpha", "Beta", "Gamma"]);
  const calls = watchStorage(h.firefox);
  h = await restart(h);
  assert.deepEqual(
    calls.filter(({name}) => name !== "get"),
    [],
    "and the start after it writes nothing",
  );
  assertReported(h, [], "and reports nothing");

  // Without a backup, as 14 days after it was last added to: it gets one, for 14 days.
  h.firefox.clock.advance(20 * DAY);
  h = await restart(h);
  assert.equal(BACKUP in h.storage, false);
  listedThere(h);
  h = await restart(h);
  assertReported(h, [TAKEN_OUT(Object.keys(values))]);
  const now = START + 21 * DAY;
  assert.deepEqual(h.storage[BACKUP], {later: keptLater()});
  assert.equal(h.storage[INDEX].backupAt, now);
  assert.equal((await listed(h)).length, 4);
  h.firefox.clock.advance(14 * DAY);
  h = await restart(h);
  assert.equal(BACKUP in h.storage, false);

  // Nothing at all is not worth a backup.
  h.storage[INDEX] = {...h.storage[INDEX], ids: [...h.storage[INDEX].ids, "n"]};
  h.storage[keyOf("n")] = null;
  h = await restart(h);
  assertReported(h, [TAKEN_OUT("n")]);
  assert.equal(BACKUP in h.storage, false);
  assert.equal(keyOf("n") in h.storage, false);
  assert.equal("backupAt" in h.storage[INDEX] || "removed" in h.storage[INDEX], false);
  assert.equal((await listed(h)).length, 4);

  // Listed without a value, as after a write that the browser did not store, and no context in the old value either,
  // also not an object: the start does not wait for a value that will not come.
  for (const value of ["text", {id: "lost", name: "No tabs"}]) {
    h.firefox.clock.advance(15 * DAY);
    h = await restart(h);
    assert.equal(BACKUP in h.storage, false);
    h.storage[INDEX] = {...h.storage[INDEX], ids: [...h.storage[INDEX].ids, "lost"]};
    h.storage[OLD] = {lost: value};
    h = await restart(h);
    assert.equal(OLD in h.storage, false);
    assert.equal(h.storage[INDEX].ids.includes("lost"), false);
    assert.deepEqual(h.storage[BACKUP], {contexts: {lost: value}});
    assert.equal((await listed(h)).length, 4);
  }
});

test("an ID that the index lists without a value is not taken out of it", async () => {
  const firefox = createFirefox({clock: createClock(START)});
  delete firefox.storage[OLD];
  const index = {schema: 1, ids: ["alpha", "lost"]};
  Object.assign(firefox.storage, {[INDEX]: structuredClone(index), [keyOf("alpha")]: context("alpha", "Alpha")});
  const calls = watchStorage(firefox);
  const h = loadBackground(firefox);
  assert.equal((await listed(h)).length, 1);
  assertReported(h, ["start: read the saved contexts: Error: The index lists contexts without a value: lost"]);
  assert.deepEqual(firefox.storage[INDEX], index);
  assert.deepEqual(
    calls.filter(({name}) => name !== "get"),
    [],
  );
});

test("a value that is taken out of the index leaves the keys of removed contexts listed, each once, until they are gone", async () => {
  const seed = three();
  let h = await start({contexts: structuredClone(seed)});
  // A crash left the key of a removed context. "s" was removed too, and came back under its ID as what is no context.
  h.storage[INDEX] = {...h.storage[INDEX], ids: [...h.storage[INDEX].ids, "s"], removed: ["gone", "s"]};
  h.storage[keyOf("gone")] = context("gone", "Gone");
  h.storage[keyOf("s")] = "text";
  // The tidying that follows can't remove the keys.
  h.firefox.fault.storageRemove = keys => keys.includes(keyOf("s"));
  h = await restart(h);
  assertReported(h, [TAKEN_OUT("s"), TIDY_KEYS_LEFT]);
  assert.deepEqual(
    h.storage[INDEX],
    {schema: 1, ids: ["alpha", "beta", "gamma"], removed: ["gone", "s"], backupAt: START},
    "the write that took it out has the index too",
  );
  assert.deepEqual(h.storage[BACKUP], {contexts: seed, later: [{s: "text"}]});
  assert.ok(keyOf("gone") in h.storage && keyOf("s") in h.storage);
  assert.equal((await listed(h)).length, 3, "the contexts are there all the same");

  h.firefox.fault.storageRemove = null;
  h = await restart(h);
  assertReported(h, []);
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma"], backupAt: START});
  assert.equal(keyOf("gone") in h.storage || keyOf("s") in h.storage, false);
  assert.deepEqual(h.storage[BACKUP], {contexts: seed, later: [{s: "text"}]});
});

test("a value that an earlier version of the store listed stays listed while the old key can't be removed, and is kept once", async () => {
  const seed = three();
  // The store of that version moved an old value with "s" in it, and listed it.
  const listedThere = async archive => {
    const stuck = await wentBack(seed, () => {});
    const index = stuck.firefox.storage[INDEX];
    stuck.firefox.storage[INDEX] = {...index, ids: [...index.ids, "s"]};
    stuck.firefox.storage[keyOf("s")] = {name: "No tabs"};
    stuck.firefox.storage[OLD] = {...stuck.old, s: {name: "No tabs"}, k: 7};
    if (archive) stuck.firefox.storage[ARCHIVE] = archive;
    return stuck.firefox;
  };
  let firefox = await listedThere();
  for (let round = 0; round < 2; round++) {
    const h = await stuckStart(firefox);
    assert.deepEqual(firefox.storage[INDEX].ids, ["alpha", "beta", "gamma", "s"], "not before the move is done");
    assert.deepEqual(firefox.storage[BACKUP], {contexts: seed, later: [{k: 7}]});
    assertReported(h, [OLD_NOT_REMOVED]);
  }
  firefox.fault.storageRemove = null;
  let h = await restart({firefox});
  assertReported(h, [TAKEN_OUT("s")]);
  assert.deepEqual(firefox.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma"], backupAt: START + DAY});
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed, later: [{k: 7}, {s: {name: "No tabs"}}]});
  assert.equal(keyOf("s") in firefox.storage, false);
  assert.equal((await listed(h)).length, 3);

  // The older version archived a context under that ID since, and no longer has "s" in the old value.
  const archive = {s: {...context("s", "Archived there"), archivedAt: START}};
  firefox = await listedThere(archive);
  firefox.storage[OLD] = {...three(), k: 7};
  firefox.fault.storageRemove = null;
  h = await restart({firefox});
  assertReported(h, [TAKEN_OUT("s")]);
  // One day after the move, which is when the values went into the backup.
  assert.deepEqual(firefox.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma"], backupAt: START + DAY});
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed, later: [{k: 7}, {s: {name: "No tabs"}}]});
  assert.equal(keyOf("s") in firefox.storage, false);
  assert.deepEqual(firefox.storage[ARCHIVE], archive);
  assert.equal((await listed(h)).length, 3);
});

test("when the write that takes such a value out of the index fails, the start fails, and the next one takes it out", async () => {
  const seed = three();
  const h = await start({contexts: structuredClone(seed)});
  h.storage[INDEX] = {...h.storage[INDEX], ids: [...h.storage[INDEX].ids, "s"]};
  h.storage[keyOf("s")] = "text";
  const before = structuredClone(h.storage);
  h.firefox.fault.storageSet = values => BACKUP in values;
  const failed = await restart(h);
  assertNotRead(await failed.request("context.list"));
  assertReported(failed, [NOT_MOVED]);
  assert.deepEqual(structuredClone(h.storage), before, "all of it is as before");

  h.firefox.fault.storageSet = null;
  const again = await restart(h);
  assertReported(again, [TAKEN_OUT("s")]);
  assert.deepEqual(again.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma"], backupAt: START});
  assert.deepEqual(again.storage[BACKUP], {contexts: seed, later: [{s: "text"}]});
  assert.equal(keyOf("s") in again.storage, false);
  assert.equal((await listed(again)).length, 3);
});

test("a value that goes into the backup is kept for 14 days from then, also when the backup is due at that start", async () => {
  const odd = {id: "odd", name: "Named", note: "Written by the user"};
  const holders = storage =>
    Object.keys(storage).filter(key => JSON.stringify(storage[key]).includes("Written by the user"));
  // How a value gets there: listed by an earlier version of the store, or in a later contexts.v1, under a new ID and
  // under the ID of a stored context.
  const ways = {
    listed: h => {
      h.storage[INDEX] = {...h.storage[INDEX], ids: [...h.storage[INDEX].ids, "odd"]};
      h.storage[keyOf("odd")] = structuredClone(odd);
    },
    "in a later contexts.v1": h => {
      h.storage[OLD] = {odd: structuredClone(odd)};
    },
    "under a stored ID": h => {
      h.storage[OLD] = {alpha: structuredClone(odd)};
    },
  };
  for (const [way, put] of Object.entries(ways)) {
    const id = way === "under a stored ID" ? "alpha" : "odd";
    // The age of the backup at the start that puts the value into it; without one, 20 days after the move.
    for (const days of [0, 13, 14, 20]) {
      const what = `${way}, ${days} days`;
      let h = await start({contexts: {alpha: context("alpha", "Alpha")}});
      if (days === 20) {
        h.firefox.clock.advance(20 * DAY);
        h = await restart(h);
        assert.equal(BACKUP in h.storage, false, what);
      }
      put(h);
      if (days < 20) h.firefox.clock.advance(days * DAY);
      h = await restart(h);
      assertReported(h, way === "listed" ? [TAKEN_OUT("odd")] : [], what);
      const at = START + days * DAY;
      assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha"], backupAt: at}, what);
      assert.deepEqual(holders(h.storage), [BACKUP], what);
      // A backup that a later contexts.v1 makes is that value whole.
      const made = way === "listed" ? {later: [{odd}]} : {contexts: {[id]: odd}};
      const kept = days === 20 ? made : {contexts: {alpha: context("alpha", "Alpha")}, later: [{[id]: odd}]};
      assert.deepEqual(h.storage[BACKUP], kept, what);
      assert.equal((await listed(h)).length, 1, what);
      // 14 days from then, and not a day less.
      h.firefox.clock.advance(14 * DAY - 1);
      h = await restart(h);
      await ok(h, "context.rename", {contextId: "alpha", name: "Saved"});
      assert.deepEqual(holders(h.storage), [BACKUP], what);
      h.firefox.clock.advance(1);
      h = await restart(h);
      assert.deepEqual(holders(h.storage), [], what);
      assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha"]}, what);
    }
  }
});

test("a value from the backup's later that is given a list of tabs and put back under contexts.v1 is a context again", async () => {
  let h = await start({contexts: {alpha: context("alpha", "Alpha")}});
  h.storage[OLD] = {odd: {name: "Alpha", note: "Written by the user"}};
  h = await restart(h);
  const [entry] = h.storage[BACKUP].later;
  assert.deepEqual(entry, {odd: {name: "Alpha", note: "Written by the user"}});
  // What CONTRIBUTING.md tells a maintainer to do, and the restart after it.
  const [[id, value]] = Object.entries(entry);
  h.storage[OLD] = {[id]: {...value, id, tabs: []}};
  h = await restart(h);
  assert.deepEqual(savedContexts(h.storage).odd, {name: "Alpha (2)", note: "Written by the user", id: "odd", tabs: []});
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    ["Alpha", "Alpha (2)"],
  );
});

test("the store refuses to save what is no context", async () => {
  const h = await start();
  const before = structuredClone(h.storage);
  for (const value of [
    `{id: "made", name: "Made here", note: "Mine"}`,
    `{id: "made", name: "Made here", tabs: "none"}`,
  ]) {
    await assert.rejects(h.run(`storeContexts({saved: [${value}]})`), {
      name: "TypeError",
      message: "A saved context needs a list of tabs.",
    });
    await assert.rejects(h.run(`saveContext(${value})`), {message: "A saved context needs a list of tabs."});
  }
  assert.deepEqual(structuredClone(h.storage), before);
  // An entry of the archive without tabs is not restored as a context, and stays in the archive.
  const archive = {made: {id: "made", name: "Made here", note: "Mine", archivedAt: START}};
  h.storage[ARCHIVE] = structuredClone(archive);
  h.expectReports("request archive.restore: TypeError: A saved context needs a list of tabs.");
  const reply = await h.request("archive.restore", {contextId: "made"});
  assert.deepEqual([reply.ok, reply.error], [false, "A saved context needs a list of tabs."]);
  assert.deepEqual(h.storage[ARCHIVE], archive);
  assert.deepEqual(h.storage[INDEX], before[INDEX]);
  assert.equal((await listed(await restart(h))).length, 3);
});

test("what is no context under the ID of a stored one is kept in the backup once, whatever else changes", async () => {
  const seed = three();
  const {firefox} = await wentBack(seed, items => {
    items.alpha = "nothing a context could be";
  });
  await stuckStart(firefox);
  changedThere(firefox, items => {
    items.beta.note = "Book a room";
  });
  await stuckStart(firefox);
  changedThere(firefox, items => {
    items.gamma = 7;
  });
  firefox.fault.storageRemove = null;
  await restart({firefox});
  assert.deepEqual(firefox.storage[BACKUP], {
    contexts: seed,
    later: [{alpha: "nothing a context could be"}, {gamma: 7}],
  });
  assert.deepEqual(savedNames(firefox.storage), ["Alpha", "Beta", "Gamma", "Beta (2)"]);
});

test("what the index remembers of the old contexts does not outlive the first write, also when the start could not take it out", async () => {
  const {firefox} = await wentBack(three(), items => {
    items.alpha.note = "Call Ana";
  });
  await stuckStart(firefox);
  const old = structuredClone(firefox.storage[OLD]);
  firefox.fault.storageRemove = null;
  // The index without the digests, which the start stores last.
  firefox.fault.storageSet = values => Object.keys(values).join() === INDEX && !("moved" in values[INDEX]);
  let h = await restart({firefox});
  assertReported(h, ["start: tidy the index of the saved contexts: Error: Simulated storageSet failure"]);
  assert.equal(OLD in firefox.storage, false);
  assert.deepEqual(keptIds(firefox.storage), ["alpha"], "it is still stored");
  firefox.fault.storageSet = null;
  await ok(h, "context.rename", {contextId: "beta", name: "Renamed"});
  assert.deepEqual(Object.keys(firefox.storage[INDEX]).sort(), ["backupAt", "ids", "schema"]);
  // So the old value put back by hand, in the same session, still gives the context a copy of how it was there.
  firefox.storage[OLD] = old;
  h = await restart({firefox});
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    ["Alpha", "Renamed", "Gamma", "Alpha (2)", "Alpha (3)", "Beta"],
  );
});

test("a context that the version before archived while contexts.v1 was still there is in one place only", async () => {
  // What the version before does when the user archives Beta there: out of contexts.v1, into the archive under its ID.
  const archivedThere = (firefox, old, change = () => {}) => {
    const {beta, ...rest} = old;
    change(beta);
    firefox.storage[OLD] = rest;
    firefox.storage[ARCHIVE] = {beta: {...beta, archivedAt: START + DAY}};
    return beta;
  };
  const holders = (storage, text) => Object.keys(storage).filter(key => JSON.stringify(storage[key]).includes(text));

  // The user wrote in it first: the archived one keeps the ID, and the one of the new layout stays as a copy.
  const {firefox, moved, old} = await wentBack(three(), () => {});
  const written = archivedThere(firefox, old, beta => {
    beta.note = "Book by Friday";
    beta.tabs[1].note = "Seat 12A";
  });
  // Also when the old key still can't be removed at the next start.
  const stuck = await restart({firefox});
  assertNotRead(await stuck.request("context.list"));
  assertReported(stuck, [OLD_NOT_REMOVED]);
  firefox.fault.storageRemove = null;
  let h = await restart({firefox});
  assert.equal(OLD in firefox.storage, false);
  assert.equal(keyOf("beta") in firefox.storage, false, "the ID is the archived one's now");
  assert.deepEqual(firefox.storage[ARCHIVE], {beta: {...written, archivedAt: START + DAY}}, "as it was archived");
  const [copy] = copiesOf(firefox.storage, ["alpha", "beta", "gamma"]);
  assert.deepEqual(firefox.storage[INDEX].ids, ["alpha", copy.id, "gamma"]);
  assert.equal("removed" in firefox.storage[INDEX], false);
  assert.equal(copy.name, "Beta (2)");
  assert.deepEqual(
    [copy.note, copy.tabs.map(node => node.note), copy.tabs.map(node => node.url)],
    [undefined, ["", ""], moved.beta.tabs.map(node => node.url)],
    "what the new layout had, without what was written since",
  );
  assert.ok(!copy.tabs.some(node => moved.beta.tabs.some(other => other.id === node.id)), "under new IDs");
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    ["Alpha", "Beta (2)", "Gamma"],
  );
  // Archiving what is back, as a user who sees it again does, replaces nothing.
  await ok(h, "context.archive", {contextId: copy.id});
  assert.deepEqual(Object.keys(firefox.storage[ARCHIVE]).sort(), ["beta", copy.id].sort());
  assert.deepEqual(holders(firefox.storage, "Book by Friday"), [ARCHIVE]);
  assert.deepEqual(holders(firefox.storage, "Seat 12A"), [ARCHIVE]);
  const restored = await ok(h, "archive.restore", {contextId: "beta"});
  assert.deepEqual(restored, {id: "beta", name: "Beta"});
  assert.equal(savedContexts(firefox.storage).beta.note, "Book by Friday");

  // The user only archived it there: the two are the same, so it is in the archive and nowhere else.
  const same = await wentBack(three(), () => {});
  archivedThere(same.firefox, same.old);
  same.firefox.fault.storageRemove = null;
  h = await restart(same);
  assert.deepEqual(Object.keys(same.firefox.storage[ARCHIVE]), ["beta"]);
  assert.deepEqual(same.firefox.storage[INDEX].ids, ["alpha", "gamma"]);
  assert.equal(keyOf("beta") in same.firefox.storage, false);
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    ["Alpha", "Gamma"],
  );
  assert.deepEqual(
    (await ok(h, "archive.list")).map(({id, name}) => [id, name]),
    [["beta", "Beta"]],
  );
});

test("archiving never replaces another context that the archive has under the same ID, and restoring none that is saved", async () => {
  // An ID in both places, however it came about.
  const both = async change => {
    const h = await start();
    const archived = structuredClone(savedContexts(h.storage).beta);
    change(archived);
    h.storage[ARCHIVE] = {beta: {...archived, archivedAt: START - DAY}};
    return {h, archived, saved: structuredClone(savedContexts(h.storage).beta)};
  };
  const differs = item => {
    item.note = "Only in the archive";
    item.tabs[0].note = "Its tab";
  };

  // Archive: the one that is archived already stays, under new IDs.
  let {h, archived, saved} = await both(differs);
  h.firefox.clock.advance(1000);
  assert.deepEqual(await ok(h, "context.archive", {contextId: "beta"}), {id: "beta", name: "Beta", tabs: 2});
  let archive = h.storage[ARCHIVE];
  assert.deepEqual(archive.beta, {...saved, archivedAt: START + 1000});
  const [otherId] = Object.keys(archive).filter(id => id !== "beta");
  assert.equal(Object.keys(archive).length, 2);
  assert.deepEqual(
    [archive[otherId].name, archive[otherId].note, archive[otherId].archivedAt, archive[otherId].tabs[0].note],
    ["Beta", "Only in the archive", START - DAY, "Its tab"],
  );
  assert.deepEqual(written(archive[otherId]), written(archived));
  assert.ok(!archive[otherId].tabs.some(node => saved.tabs.some(other => other.id === node.id)), "its tabs too");
  assert.equal("beta" in savedContexts(h.storage), false);

  // Archive, the two being the same: one entry, as when the ID was only in the store.
  ({h, saved} = await both(() => {}));
  h.firefox.clock.advance(1000);
  await ok(h, "context.archive", {contextId: "beta"});
  assert.deepEqual(h.storage[ARCHIVE], {beta: {...saved, archivedAt: START + 1000}});

  // Restore: the saved one stays as it is, and the archived one comes back under new IDs and a free name.
  ({h, archived, saved} = await both(differs));
  const {windowId} = h.firefox.openWindow([{url: "https://example.com/open", active: true}], {contextId: "beta"});
  const restored = await ok(h, "archive.restore", {contextId: "beta"});
  assert.equal(h.firefox.windows.get(windowId).contextId, "beta", "and keeps its window");
  assert.notEqual(restored.id, "beta");
  assert.equal(restored.name, "Beta (2)");
  assert.deepEqual(h.storage[ARCHIVE], {});
  const after = structuredClone(savedContexts(h.storage));
  assert.deepEqual(after.beta, saved, "untouched");
  assert.deepEqual(Object.keys(after), ["alpha", "beta", "gamma", restored.id]);
  assert.deepEqual(written(after[restored.id]), written({...archived, name: "Beta (2)"}));
  assert.equal("archivedAt" in after[restored.id], false);
  assert.ok(!after[restored.id].tabs.some(node => saved.tabs.some(other => other.id === node.id)));

  // Restore, the two being the same: it only leaves the archive.
  ({h, saved} = await both(() => {}));
  assert.deepEqual(await ok(h, "archive.restore", {contextId: "beta"}), {id: "beta", name: "Beta"});
  assert.deepEqual(h.storage[ARCHIVE], {});
  assert.deepEqual(structuredClone(savedContexts(h.storage)), three());
});

test("a copy that the browser did not store is made again at the next start", async () => {
  const {firefox} = await wentBack(three(), items => {
    items.alpha.note = "Call Ana";
  });
  firefox.fault.storageRemove = null;
  const {local} = firefox.browser.storage;
  const {set} = local;
  // A browser that answers the write of the copy, and has not stored it.
  local.set = async values => {
    await set(values);
    for (const key of Object.keys(values)) {
      if (key.startsWith(keyOf("")) && !["alpha", "beta", "gamma"].map(keyOf).includes(key))
        delete firefox.storage[key];
    }
  };
  const lossy = await restart({firefox});
  assertNotRead(await lossy.request("context.list"));
  assertReported(lossy, [NOT_STORED]);
  assert.ok(OLD in firefox.storage);
  assert.equal(firefox.storage[INDEX].ids.length, 4, "the index lists a copy that has no value");

  local.set = set;
  const h = await restart({firefox});
  assert.equal(OLD in firefox.storage, false);
  const saved = Object.values(savedContexts(firefox.storage));
  assert.deepEqual(
    saved.map(({name, note}) => [name, note]),
    [
      ["Alpha", undefined],
      ["Beta", undefined],
      ["Gamma", undefined],
      ["Alpha (2)", "Call Ana"],
    ],
  );
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    ["Alpha", "Beta", "Gamma", "Alpha (2)"],
  );
  assert.equal((await listed(await restart({firefox}))).length, 4, "and the start after it reads the same");
});

test("the digest of the old value does not outlive the first write, also when the start could not take it out", async () => {
  const seed = three();
  const firefox = createFirefox({contexts: structuredClone(seed), clock: createClock(START)});
  // The index without the digest, which the start stores last.
  firefox.fault.storageSet = values => Object.keys(values).join() === INDEX && !("moved" in values[INDEX]);
  let h = await restart({firefox});
  assertReported(h, ["start: tidy the index of the saved contexts: Error: Simulated storageSet failure"]);
  assert.equal(typeof firefox.storage[INDEX].moved, "string", "it is still stored");
  firefox.fault.storageSet = null;
  await ok(h, "context.rename", {contextId: "alpha", name: "Renamed"});
  assert.equal("moved" in firefox.storage[INDEX], false);
  // So the backup put back by hand, in the same session, still gives the changed context a copy of how it was.
  firefox.storage[OLD] = structuredClone(firefox.storage[BACKUP].contexts);
  h = await restart({firefox});
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    ["Renamed", "Beta", "Gamma", "Alpha"],
  );
});

test("what is no context under the ID of a stored one is kept in the backup", async () => {
  const seed = three();
  const {firefox, moved} = await wentBack(seed, items => {
    items.alpha = "nothing a context could be";
    items.gamma = 7;
  });
  firefox.fault.storageRemove = null;
  await restart({firefox});
  assert.equal(OLD in firefox.storage, false);
  assert.deepEqual(firefox.storage[BACKUP], {
    contexts: seed,
    later: [{alpha: "nothing a context could be"}, {gamma: 7}],
  });
  assert.deepEqual(structuredClone(savedContexts(firefox.storage)), moved, "the stored contexts stay");
});

// A context with every field that this version saves for a context, a group and a tab.
const rich = () => ({
  id: "alpha",
  name: "Alpha",
  note: "A note",
  savedAt: "2026-11-30T12:00:00.000Z",
  window: {name: "a-window", earlier: ["b-window"], savedAt: "2026-11-30T12:00:00.000Z", timesSince: 5},
  groups: [
    {id: 11, title: "Travel", color: "red", collapsed: false, note: "Book early", titledAt: 3},
    {id: 12, title: "Food", color: "blue", collapsed: true, note: ""},
  ],
  tabs: [
    tab("a1", null, {pinned: true, pageTitle: "A1"}),
    tab("a2", null, {
      active: true,
      folded: true,
      label: "Mine",
      note: "Read",
      openedAt: 1,
      lastUsedAt: 2,
      editedAt: {note: 3, label: 4},
      pageTitle: "A2",
      cookieStoreId: "firefox-container-1",
      autoSaved: true,
      pageFrom: "7 1700000000000",
      reopenedAt: 5,
      elsewhere: true,
      failed: true,
      splitId: 9,
    }),
    tab("a3", "a2", {splitId: 9}),
    tab("a4", null, {groupId: 11}),
    tab("a5", "a4", {groupId: 11}),
    tab("a6", null, {groupId: 12}),
  ],
});
const second = context => context.tabs[1];
// One difference at a time, as [the field it is in, what differs, the change].
const DIFFERENCES = [
  ["context.name", "the name", item => (item.name = "Other")],
  ["context.note", "the note", item => (item.note = "Another note")],
  ["context.note", "no note", item => delete item.note],
  ["context.savedAt", "the time it was saved", item => (item.savedAt = "2026-11-30T12:00:01.000Z")],
  ["context.savedAt", "no time", item => delete item.savedAt],
  ["window.name", "the window's name", item => (item.window.name = "c-window")],
  ["window.earlier", "the window's earlier names", item => item.window.earlier.push("d-window")],
  ["window.savedAt", "the window's time", item => (item.window.savedAt = "2026-11-30T12:00:01.000Z")],
  ["window.timesSince", "since when the window has times", item => (item.window.timesSince = 6)],
  ["context.window", "no window", item => delete item.window],
  ["group.title", "a group's title", item => (item.groups[0].title = "Trips")],
  ["group.color", "a group's color", item => (item.groups[0].color = "green")],
  ["group.collapsed", "a group that is collapsed", item => (item.groups[0].collapsed = true)],
  ["group.note", "a group's note", item => (item.groups[0].note = "Book late")],
  ["group.titledAt", "when a group was named", item => (item.groups[0].titledAt = 4)],
  ["group.id", "a group's ID", item => (item.groups[1].id = 13)],
  ["context.groups", "the order of the groups", item => item.groups.reverse()],
  ["context.groups", "a group less", item => item.groups.pop()],
  ["context.groups", "no groups", item => delete item.groups],
  ["tab.id", "a tab's ID", item => (item.tabs[5].id = "a7")],
  ["tab.parentId", "a tab's parent", item => (item.tabs[2].parentId = null)],
  ["tab.folded", "a tab that is collapsed", item => (second(item).folded = false)],
  ["tab.label", "a tab's name", item => (second(item).label = "Yours")],
  ["tab.label", "no name of a tab", item => (second(item).label = null)],
  ["tab.note", "a tab's note", item => (second(item).note = "Read this")],
  ["tab.note", "no note of a tab", item => (second(item).note = "")],
  ["tab.openedAt", "when a tab was opened", item => (second(item).openedAt = 6)],
  ["tab.lastUsedAt", "when a tab was last used", item => (second(item).lastUsedAt = 7)],
  ["tab.editedAt", "when a tab's note was written", item => (second(item).editedAt.note = 8)],
  ["tab.editedAt", "no edit times of a tab", item => delete second(item).editedAt],
  ["tab.title", "a tab's title", item => (second(item).title = "Other title")],
  ["tab.pageTitle", "a tab's page title", item => (second(item).pageTitle = "Other page")],
  ["tab.url", "a tab's address", item => (second(item).url = "https://example.com/other")],
  ["tab.pinned", "a tab that is pinned", item => (second(item).pinned = true)],
  [
    "tab.active",
    "the active tab",
    item => {
      second(item).active = false;
      item.tabs[2].active = true;
    },
  ],
  ["tab.cookieStoreId", "a tab's container", item => (second(item).cookieStoreId = "firefox-default")],
  ["tab.groupId", "a tab's group", item => delete item.tabs[4].groupId],
  ["tab.groupId", "a tab in another group", item => (item.tabs[5].groupId = 11)],
  [
    "tab.splitId",
    "a tab's split view",
    item => {
      delete second(item).splitId;
      delete item.tabs[2].splitId;
    },
  ],
  ["tab.elsewhere", "a tab of another add-on", item => delete second(item).elsewhere],
  ["tab.failed", "a tab that failed", item => delete second(item).failed],
  ["tab.autoSaved", "a tab that the user saved", item => delete second(item).autoSaved],
  ["tab.pageFrom", "where a tab's page is from", item => (second(item).pageFrom = "8 1700000000000")],
  ["tab.reopenedAt", "when a tab was reopened", item => (second(item).reopenedAt = 6)],
  [
    "context.tabs",
    "the order of the tabs",
    item => item.tabs.push(item.tabs.splice(5, 1)[0], ...item.tabs.splice(3, 2)),
  ],
  ["context.tabs", "a tab less", item => item.tabs.pop()],
  ["context.tabs", "a tab more", item => item.tabs.push(tab("a7"))],
];

test("the differences cover every field that the scripts save for a context, a window, a group and a tab", () => {
  const covered = new Set(DIFFERENCES.map(([field]) => field));
  const fieldsOf = text => [...text.matchAll(/(?:^\s*|[{,]\s*)(\w+)(?=\s*[:,}]|$)/gm)].map(([, name]) => name);
  // A tab: its node (tab-node-store.js), what a row of the tree adds without what only the sidebar asks for
  // (readWindowTree in background.js), and what saving adds.
  const node = /function tabMetadata\(\{([^}]*)\}\)/.exec(source("tab-node-store.js"))[1];
  const row = /return \{\n\s+\.\.\.nodes\[index\],([\s\S]*?)\n {4}\};/
    .exec(source("background.js"))[1]
    .replace(/\.\.\.\(appearance && \{[\s\S]*?\n {6}\}\),/, "");
  const tabFields = new Set([...fieldsOf(node), ...fieldsOf(row)]);
  tabFields.delete("tabId");
  for (const field of ["autoSaved", "reopenedAt", "pageFrom", "failed"]) {
    const script = {pageFrom: "newer-pages.js", failed: "background.js"}[field] ?? "auto-save.js";
    assert.match(source(script), new RegExp(`\\b${field}\\b`), `${script} knows ${field}`);
    tabFields.add(field);
  }
  assert.ok(tabFields.size >= 21, [...tabFields].join());
  for (const field of tabFields) assert.ok(covered.has(`tab.${field}`), `a tab's ${field} has no difference`);
  // A group (groupRecord and withGroupTimes in tab-groups.js).
  const group = /function groupRecord\([^)]*\) \{\s*return \{([^}]*)\}/.exec(source("tab-groups.js"))[1];
  for (const field of [...fieldsOf(group), "titledAt"]) assert.ok(covered.has(`group.${field}`), `a group's ${field}`);
  // The window of a context (withWindow in auto-save.js).
  const window = /return \{\.\.\.context, window: \{(.*)\}\};/.exec(source("auto-save.js"))[1];
  const windowFields = fieldsOf(window.replace(/\.\.\.\(earlier\.length && \{earlier\}\)/, "earlier"));
  assert.deepEqual(windowFields.sort(), ["earlier", "name", "savedAt", "timesSince"]);
  for (const field of windowFields) assert.ok(covered.has(`window.${field}`), `the window's ${field}`);
  for (const field of ["name", "note", "savedAt", "window", "groups", "tabs"])
    assert.ok(covered.has(`context.${field}`), field);
  // And the test context has each of them, so that a difference is one.
  const example = rich();
  for (const field of tabFields)
    assert.ok(
      example.tabs.some(item => field in item),
      `the example lacks a tab's ${field}`,
    );
});

test("an old context that differs from the stored one in any one field is kept as a copy", async () => {
  for (const [, what, change] of DIFFERENCES) {
    const seed = {alpha: rich(), beta: context("beta", "Beta")};
    const {firefox, moved, old} = await wentBack(seed, items => void change(items.alpha));
    assert.notDeepEqual(old.alpha, seed.alpha, what);
    firefox.fault.storageRemove = null;
    const h = await restart({firefox});
    const saved = structuredClone(savedContexts(firefox.storage));
    assert.equal(Object.keys(saved).length, 3, `${what}: one copy`);
    assert.deepEqual([saved.alpha, saved.beta], [moved.alpha, moved.beta], `${what}: the stored ones stay`);
    const [copy] = copiesOf(firefox.storage, ["alpha", "beta"]);
    const expected = plain(h.call("settlePinned", old.alpha.tabs));
    assert.deepEqual(
      copy.tabs.map(({id, parentId, groupId, ...item}) => item),
      expected.map(({id, parentId, groupId, ...item}) => item),
      `${what}: the copy has the old tabs, field for field`,
    );
    const {id, name, tabs, groups, ...rest} = copy;
    const {id: oldId, name: oldName, tabs: oldTabs, groups: oldGroups, window, ...oldRest} = old.alpha;
    assert.deepEqual(rest, oldRest, `${what}: and the old context's own fields, without the window`);
    assert.deepEqual(
      groups?.map(({id: groupId, ...group}) => group),
      oldGroups?.map(({id: groupId, ...group}) => group),
      what,
    );
  }
});

test("a copy has new IDs for itself, its tabs and its groups, and every parent and group follows", async () => {
  const seed = {alpha: rich()};
  const {firefox, old} = await wentBack(seed, items => {
    items.alpha.note = "Written there";
  });
  firefox.fault.storageRemove = null;
  await restart({firefox});
  const [copy] = copiesOf(firefox.storage, ["alpha"]);
  const before = old.alpha;
  const taken = new Set([before.id, ...before.tabs.map(node => node.id), ...before.groups.map(group => group.id)]);
  const given = [copy.id, ...copy.tabs.map(node => node.id), ...copy.groups.map(group => group.id)];
  assert.equal(given.length, 9);
  assert.equal(new Set(given).size, 9, "each ID once");
  for (const id of given) assert.equal(taken.has(id), false, `${id} is new`);
  // The same tree and the same groups, by place.
  const places = list => new Map(list.map((item, index) => [item.id, index]));
  const shape = item => {
    const [tabPlace, groupPlace] = [places(item.tabs), places(item.groups)];
    return item.tabs.map(node => [tabPlace.get(node.parentId) ?? null, groupPlace.get(node.groupId) ?? null]);
  };
  assert.deepEqual(shape(copy), shape(before));
  assert.deepEqual(shape(copy), [
    [null, null],
    [null, null],
    [1, null],
    [null, 0],
    [3, 0],
    [null, 1],
  ]);
  for (const group of copy.groups) assert.equal(typeof group.id, "number");
});

// The same value with the keys of every object in the opposite order.
function reordered(value) {
  if (Array.isArray(value)) return value.map(reordered);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .reverse()
      .map(key => [key, reordered(value[key])]),
  );
}

test("an old context that differs only in the order of its keys is the same, also where the browser sorts them", async () => {
  for (const sortsStoredKeys of [false, true]) {
    const seed = three();
    seed.beta.window = {name: "b-window", savedAt: seed.beta.savedAt, timesSince: 5};
    seed.beta.tabs[0].editedAt = {note: 3, label: 2};
    const {firefox, moved, old} = await wentBack(seed, () => {}, {sortsStoredKeys});
    firefox.storage[OLD] = reordered(old);
    assert.notEqual(JSON.stringify(firefox.storage[OLD]), JSON.stringify(old));
    firefox.fault.storageRemove = null;
    await restart({firefox});
    assert.equal(OLD in firefox.storage, false);
    assert.deepEqual(structuredClone(savedContexts(firefox.storage)), moved, `sorted: ${sortsStoredKeys}`);
    assert.deepEqual(firefox.storage[INDEX].ids, ["alpha", "beta", "gamma"]);
  }
});

test("many contexts that differ are all kept, each under a name of its own", async () => {
  const seed = Object.fromEntries(
    Array.from({length: 40}, (_, i) => [`c${i}`, context(`c${i}`, i % 2 ? "Twin" : `C${i}`)]),
  );
  const {firefox, moved, old} = await wentBack(seed, items => {
    for (const [index, item] of Object.values(items).entries()) item.note = `Note ${index}`;
  });
  firefox.fault.storageRemove = null;
  await restart({firefox});
  const saved = structuredClone(savedContexts(firefox.storage));
  for (const id of Object.keys(seed)) assert.deepEqual(saved[id], moved[id]);
  const copies = copiesOf(firefox.storage, Object.keys(seed));
  assert.equal(copies.length, 40);
  assert.deepEqual(
    copies.map(({note}) => note),
    Object.values(old).map(({note}) => note),
  );
  const names = Object.values(saved).map(({name}) => name);
  assert.equal(new Set(names.filter(name => name !== "Twin")).size, names.length - 20, "no name twice among the new");
  assert.equal(new Set(Object.keys(saved)).size, 80);
});

test("the backup put back under contexts.v1 by hand brings back what was deleted, and what changed as a copy", async () => {
  const seed = three();
  let h = await start({contexts: structuredClone(seed)});
  await ok(h, "context.delete", {contextId: "beta", expectedTabs: 2});
  await ok(h, "context.note.set", {contextId: "gamma", note: "Written since"});
  assert.equal("moved" in h.storage[INDEX], false);
  // What CONTRIBUTING.md tells a maintainer to do, and the restart after it.
  h.storage[OLD] = structuredClone(h.storage[BACKUP].contexts);
  h = await restart(h);
  assert.equal(OLD in h.storage, false);
  const saved = Object.values(structuredClone(savedContexts(h.storage)));
  assert.deepEqual(
    saved.map(({id, name, note}) => [["alpha", "beta", "gamma"].includes(id) ? id : "new", name, note ?? ""]),
    [
      ["alpha", "Alpha", ""],
      ["gamma", "Gamma", "Written since"],
      ["beta", "Beta", ""],
      ["new", "Gamma (2)", ""],
    ],
  );
  assert.deepEqual(saved[2], seed.beta, "the deleted context, under its ID");
  assert.deepEqual(written(saved[3]), written({...seed.gamma, name: "Gamma (2)"}), "the changed one as it was before");
  assert.deepEqual(h.storage[BACKUP], {contexts: seed});
});

test("an old value that holds no contexts is kept in the backup before its key is removed", async () => {
  for (const value of ["not contexts", 7, ["a"], true]) {
    const firefox = createFirefox({clock: createClock(START)});
    firefox.storage[OLD] = structuredClone(value);
    const h = await restart({firefox});
    assert.deepEqual(firefox.storage[BACKUP], {contexts: value});
    assert.deepEqual(firefox.storage[INDEX], {schema: 1, ids: [], backupAt: START});
    assert.equal(OLD in firefox.storage, false);
    assert.deepEqual(await listed(h), []);
  }
  for (const nothing of [null, {}]) {
    const firefox = createFirefox({clock: createClock(START)});
    firefox.storage[OLD] = nothing;
    await restart({firefox});
    assert.equal(BACKUP in firefox.storage, false);
    assert.equal(OLD in firefox.storage, false);
  }
  // Next to a backup that is there already, which stays.
  const seed = three();
  const h = await start({contexts: structuredClone(seed)});
  for (const value of ["later", 8]) {
    h.storage[OLD] = value;
    await restart(h);
  }
  assert.deepEqual(h.storage[BACKUP], {contexts: seed, later: ["later", 8]});
  assert.equal(OLD in h.storage, false);
  assert.deepEqual(structuredClone(savedContexts(h.storage)), seed);
});

test("when the browser stores the move without one of its contexts, the old key stays and the next start completes", async () => {
  const seed = three();
  const firefox = createFirefox({contexts: structuredClone(seed), clock: createClock(START)});
  const {local} = firefox.browser.storage;
  const {set} = local;
  // A browser that answers the write, and has not stored one of its keys.
  local.set = async values => {
    await set(values);
    delete firefox.storage[keyOf("beta")];
  };
  const lossy = loadBackground(firefox);
  assertNotRead(await lossy.request("context.list"));
  assertReported(lossy, [NOT_STORED]);
  assert.deepEqual(firefox.storage[OLD], seed, "the old key is whole");

  local.set = set;
  const h = await restart({firefox});
  assert.equal(OLD in firefox.storage, false);
  assert.deepEqual(structuredClone(savedContexts(firefox.storage)), seed);
  assert.deepEqual(firefox.storage[INDEX].ids, ["alpha", "beta", "gamma"]);
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed});
  assert.equal((await listed(h)).length, 3);
});

test("while the saved contexts can't be read, a request tries again only after ten seconds, and then works", async () => {
  const seed = three();
  const firefox = createFirefox({contexts: structuredClone(seed), clock: createClock(START)});
  let tries = 0;
  firefox.fault.storageSet = values => INDEX in values && ++tries > 0;
  const h = loadBackground(firefox);
  for (const [method, params] of [
    ["context.list", {}],
    ["window.list", {}],
    ["context.get", {contextId: "alpha"}],
    ["archive.list", {}],
    ["context.rename", {contextId: "alpha", name: "Other"}],
  ]) {
    assertNotRead(await h.request(method, params), method);
  }
  assert.equal(tries, 1, "five requests, one try to move");
  firefox.clock.advance(9999);
  assertNotRead(await h.request("context.list"));
  assert.equal(tries, 1);
  firefox.clock.advance(1);
  assertNotRead(await h.request("context.list"));
  assert.equal(tries, 2);
  assert.deepEqual(firefox.storage[OLD], seed);
  assertReported(h, [NOT_MOVED], "the browser's error once, not for each request or each try");

  // Another failure is another report.
  firefox.fault.storageSet = null;
  firefox.fault.storageRemove = keys => keys.includes(OLD);
  firefox.clock.advance(10000);
  assertNotRead(await h.request("context.list"));
  assertReported(h, [NOT_MOVED, OLD_NOT_REMOVED]);

  // The disk has room again: the same background goes on, without a restart.
  firefox.fault.storageRemove = null;
  firefox.clock.advance(10000);
  assert.equal((await listed(h)).length, 3);
  await ok(h, "context.rename", {contextId: "alpha", name: "Other"});
  assert.equal(savedContexts(firefox.storage).alpha.name, "Other");
});

test("a minute without the saved contexts, with three sidebars open, is one report of the browser's error", async () => {
  const firefox = createFirefox({contexts: three(), live: ["alpha", "beta", "gamma"], clock: createClock(START)});
  let tries = 0;
  firefox.fault.storageRemove = keys => keys.includes(OLD) && ++tries > 0;
  const h = loadBackground(firefox);
  const windowIds = [...firefox.windows.keys()];
  assert.equal(windowIds.length, 3);
  let refused = 0;
  for (let second = 0; second < 60; second++) {
    // What each sidebar asks for when it refreshes.
    for (const windowId of windowIds) {
      for (const method of ["tree.get", "context.list", "group.list"]) {
        if ((await h.request(method, {windowId})).code === "contextsNotRead") refused++;
      }
    }
    // What goes on without a page: a new tab, a tab that the user goes to, and the save that follows.
    const [first] = firefox.windowTabs(windowIds[second % 3]);
    await firefox.browser.tabs.create({windowId: windowIds[second % 3], url: `https://example.com/${second}`});
    await firefox.browser.tabs.update(first.id, {active: true});
    await h.run("serialize(() => saveChangedWindows(Infinity))");
    await h.run("pending");
    firefox.clock.advance(1000);
  }
  assert.ok(refused >= 180, `${refused} requests got the words for the user`);
  assert.equal(tries, 6, "a try every ten seconds");
  assertReported(h, [OLD_NOT_REMOVED], "and nothing for a request, a try or a job that needs the contexts");
  // Not even when something asks for a report of it.
  h.run(`reportFailure("anything", contextTreeError("contextsNotRead"))`);
  assertReported(h, [OLD_NOT_REMOVED]);
});

test("while the saved contexts can't be read, a window's tabs are still read, also with a page that failed to load", async () => {
  const firefox = createFirefox({contexts: three(), live: ["alpha"], clock: createClock(START)});
  firefox.fault.storageRemove = keys => keys.includes(OLD);
  const calls = watchStorage(firefox);
  const h = loadBackground(firefox);
  const [windowId] = [...firefox.windows.keys()];
  const change = (item, changes) => {
    Object.assign(item, changes);
    firefox.events.tabs.onUpdated.fire(item.id, changes, structuredClone(item));
  };
  // After a restart only the saved context has the title of a page that fails to load.
  const failed = [...firefox.tabs.values()].find(item => item.url.endsWith("/alpha-1"));
  change(failed, {title: failed.url.replace(/^https?:\/\//, "")});
  change(failed, {status: "complete"});
  change(failed, {title: "Problem loading page"});
  change(failed, {favIconUrl: "chrome://global/skin/icons/info.svg"});

  const tree = await ok(h, "tree.get", {windowId, appearance: true});
  assert.deepEqual(
    tree.map(({id, parentId, failed}) => [id, parentId, failed === true]),
    [
      ["alpha-1", null, true],
      ["alpha-2", "alpha-1", false],
    ],
  );
  assert.equal(tree[0].title, failed.url, "its title is not known without the saved context");
  assert.deepEqual(await ok(h, "group.list", {windowId}), []);
  assert.equal((await ok(h, "tab.overview")).length, 2, "Your tabs lists them too");
  // What needs the saved contexts, or would write them, is refused as before: also the palette's whole list of tabs,
  // which has those of the parked contexts (tests/test_contexts_refused.js has what works).
  for (const [method, params] of [
    ["context.list", {windowId}],
    ["palette.tabs", {windowId, all: true}],
    ["context.bind", {windowId, name: "Other"}],
    ["context.save", {windowId}],
    ["context.park", {windowId}],
  ]) {
    assertNotRead(await h.request(method, params), method);
  }
  assert.deepEqual(calls.filter(isContextWrite).filter(({name}) => name === "set").length, 1, "only the move wrote");
  assertReported(h, [OLD_NOT_REMOVED]);

  // Once they are read, the failed page gets its title from its context.
  firefox.fault.storageRemove = null;
  firefox.clock.advance(10000);
  const after = await ok(h, "tree.get", {windowId, appearance: true});
  assert.deepEqual([after[0].title, after[0].failed], ["alpha-1", true]);
  assert.equal((await listed(h)).length, 3);
});

test("a context that the index lists without a value is reported, and the others are there", async () => {
  const firefox = createFirefox({clock: createClock(START)});
  delete firefox.storage[OLD];
  Object.assign(firefox.storage, {
    [INDEX]: {schema: 1, ids: ["alpha", "lost"]},
    [keyOf("alpha")]: context("alpha", "Alpha"),
  });
  const h = loadBackground(firefox);
  assert.deepEqual(
    (await listed(h)).map(([id]) => id),
    ["alpha"],
  );
  assertReported(h, ["start: read the saved contexts: Error: The index lists contexts without a value: lost"]);
  await ok(h, "context.rename", {contextId: "alpha", name: "One"});
  assert.deepEqual(firefox.storage[INDEX].ids, ["alpha"], "the next write lists what is there");
});

test("contexts stored by a newer version are refused, and nothing is written", async () => {
  for (const schema of [2, 0, "1", undefined]) {
    const firefox = createFirefox({clock: createClock(START)});
    delete firefox.storage[OLD];
    Object.assign(firefox.storage, {
      [INDEX]: {schema, ids: ["alpha"], removed: ["gone"], backupAt: START - 30 * DAY},
      [keyOf("alpha")]: context("alpha", "Alpha"),
      [keyOf("gone")]: context("gone", "Gone"),
      [BACKUP]: {contexts: {}},
      [ARCHIVE]: {old: {...context("old", "Old"), archivedAt: 5}},
    });
    const before = structuredClone(firefox.storage);
    const calls = watchStorage(firefox);
    const h = loadBackground(firefox);
    const {windowId} = firefox.openWindow([{url: "https://example.com/a", active: true}], {focused: true});
    for (const [method, params] of [
      ["context.list", {}],
      ["context.get", {contextId: "alpha"}],
      ["context.rename", {contextId: "alpha", name: "Mine"}],
      ["context.bind", {windowId, name: "New"}],
      ["context.delete", {contextId: "alpha", expectedTabs: 2}],
      ["archive.list", {}],
      ["archive.restore", {contextId: "old"}],
    ]) {
      const reply = await h.request(method, params);
      assert.deepEqual(
        [reply.ok, reply.code, reply.error],
        [
          false,
          "contextsNewer",
          "Your saved contexts were stored by a newer version of Context Tree. They are still stored. Update Context Tree to use them.",
        ],
        `schema ${schema}, ${method}`,
      );
    }
    firefox.clock.advance(60000);
    assert.equal((await h.request("context.list")).code, "contextsNewer");
    assert.deepEqual(
      calls.filter(({name, keys}) => name !== "get" && keys.some(key => isStoreKey(key) || key === ARCHIVE)),
      [],
      `schema ${schema}`,
    );
    for (const key of Object.keys(before)) assert.deepEqual(firefox.storage[key], before[key], key);
    assertReported(h, [], "it is no failure of the browser");
  }
  // Also with a contexts.v1 next to it: this version moves nothing into a layout it does not know.
  const firefox = createFirefox({contexts: three(), clock: createClock(START)});
  firefox.storage[INDEX] = {schema: 2, ids: []};
  const before = structuredClone(firefox.storage);
  const h = loadBackground(firefox);
  assert.equal((await h.request("context.list")).code, "contextsNewer");
  assert.deepEqual(structuredClone(firefox.storage), before);
});

test("a background that goes on running removes the backup with the first write after 14 days, without reading storage", async () => {
  const seed = three();
  const h = await start({contexts: structuredClone(seed)});
  h.firefox.clock.advance(14 * DAY - 1);
  await ok(h, "context.rename", {contextId: "alpha", name: "Early"});
  assert.deepEqual(h.storage[BACKUP], {contexts: seed}, "not before");
  assert.equal(h.storage[INDEX].backupAt, START);

  h.firefox.clock.advance(60 * DAY);
  await listed(h);
  assert.ok(BACKUP in h.storage, "a read does nothing about it");
  const calls = watchStorage(h.firefox);
  await ok(h, "context.rename", {contextId: "alpha", name: "Late"});
  assert.deepEqual(
    calls
      // No read of what the store has stored comes with it.
      .filter(call => (call.name === "get" ? call.keys.some(isStoreKey) : isContextWrite(call)))
      .map(({name, keys}) => [name, [...keys].sort()]),
    [
      ["remove", [BACKUP]],
      ["set", [keyOf("alpha"), INDEX].sort()],
    ],
  );
  assert.equal(BACKUP in h.storage, false);
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma"]});
  calls.length = 0;
  await ok(h, "context.rename", {contextId: "alpha", name: "Later"});
  assert.deepEqual(
    calls.filter(isContextWrite).map(({name, keys}) => [name, keys]),
    [["set", [keyOf("alpha")]]],
  );
});

test("a backup that a write could not remove stays listed, and the next write removes it", async () => {
  const h = await start();
  h.firefox.clock.advance(15 * DAY);
  h.firefox.fault.storageRemove = keys => keys.includes(BACKUP);
  await ok(h, "context.rename", {contextId: "alpha", name: "One"});
  assertReported(h, ["storeContexts: remove the old backup: Error: Simulated storageRemove failure"]);
  assert.ok(BACKUP in h.storage);
  assert.equal(h.storage[INDEX].backupAt, START);
  assert.equal(savedContexts(h.storage).alpha.name, "One", "the write itself went on");
  h.firefox.fault.storageRemove = null;
  await ok(h, "context.rename", {contextId: "alpha", name: "Two"});
  assert.equal(BACKUP in h.storage, false);
  assert.equal("backupAt" in h.storage[INDEX], false);
});

test("a backup made while the clock was ahead counts its 14 days from when the clock is right again", async () => {
  // At a start.
  const seed = three();
  let h = await start({contexts: structuredClone(seed)});
  assert.equal(h.storage[INDEX].backupAt, START);
  h.firefox.clock.set(START - 30 * DAY);
  h = await restart(h);
  assert.equal(h.storage[INDEX].backupAt, START - 30 * DAY, "from now, and stored so");
  h.firefox.clock.advance(14 * DAY - 1);
  h = await restart(h);
  assert.deepEqual(h.storage[BACKUP], {contexts: seed});
  h.firefox.clock.advance(1);
  h = await restart(h);
  assert.equal(BACKUP in h.storage, false);

  // With a write of a background that goes on running.
  const running = await start({contexts: structuredClone(seed)});
  running.firefox.clock.set(START - 30 * DAY);
  await ok(running, "context.rename", {contextId: "alpha", name: "One"});
  assert.equal(running.storage[INDEX].backupAt, START - 30 * DAY);
  running.firefox.clock.advance(14 * DAY);
  await ok(running, "context.rename", {contextId: "alpha", name: "Two"});
  assert.equal(BACKUP in running.storage, false);
});

test("writes that start together are stored one after the other, so each keeps what the other added", async () => {
  const h = await start();
  await h.run(`Promise.all([
    storeContexts({saved: [{id: "one", name: "One", tabs: []}]}),
    storeContexts({saved: [{id: "two", name: "Two", tabs: []}]}),
    storeContexts({removed: ["beta"]}),
    storeContexts({saved: [{id: "three", name: "Three", tabs: []}]}),
  ])`);
  assert.deepEqual(h.storage[INDEX].ids, ["alpha", "gamma", "one", "two", "three"]);
  assert.deepEqual(Object.keys(plain(await h.call("contexts"))), ["alpha", "gamma", "one", "two", "three"]);
  const again = await restart(h);
  assert.deepEqual(
    (await listed(again)).map(([id]) => id),
    ["alpha", "gamma", "one", "two", "three"],
  );
});

test("a request that changes the archive while the move stores it waits, so neither undoes the other", async () => {
  const damaged = [tab("p", null, {active: true}), tab("q", "p", {pinned: true})];
  const archive = {
    old: {...context("old", "Old", structuredClone(damaged)), archivedAt: 5},
    gone: {...context("gone", "Gone"), archivedAt: 6},
  };
  const firefox = createFirefox({
    contexts: three(),
    storage: {[ARCHIVE]: structuredClone(archive)},
    clock: createClock(START),
  });
  const {local} = firefox.browser.storage;
  const {set} = local;
  let deleted;
  // The request comes when the move has read the archive and is about to store the repaired one.
  local.set = async values => {
    if (INDEX in values && !deleted) {
      deleted = h.request("archive.delete", {contextId: "gone"});
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return set(values);
  };
  const h = loadBackground(firefox);
  await h.idle();
  assert.equal((await deleted).ok, true);
  const settled = plain(h.call("settlePinned", damaged));
  assert.notDeepEqual(settled, damaged);
  assert.deepEqual(Object.keys(firefox.storage[ARCHIVE]), ["old"], "what the request deleted is not back");
  assert.deepEqual(firefox.storage[ARCHIVE].old.tabs, settled, "and the tree is the repaired one");
});

test("a context saved after the start is frozen as deep as one that the start read", async () => {
  const h = await start();
  const {windowId} = h.firefox.openWindow(
    [{url: "https://example.com/a", active: true}, {url: "https://example.com/b"}],
    {focused: true},
  );
  const {id} = await ok(h, "context.bind", {windowId, name: "Bound"});
  await ok(h, "context.note.set", {contextId: "alpha", note: "Saved since"});
  h.sandbox.boundId = id;
  for (const [what, code] of Object.entries({
    "a field of a context saved by a request": "items.alpha.note = 'Changed'",
    "its tabs": "items.alpha.tabs.push({id: 'new'})",
    "a field of its tab": "items.alpha.tabs[0].note = 'Changed'",
    "a tab of a new context": "items[boundId].tabs[0].title = 'Changed'",
    "the window record of a new context": "items[boundId].window.name = 'Changed'",
    "the tabs of a new context": "items[boundId].tabs.reverse()",
  })) {
    await assert.rejects(h.run(`"use strict"; contexts().then(items => { ${code}; })`), {name: "TypeError"}, what);
  }
  assert.equal(savedContexts(h.storage).alpha.note, "Saved since");
  assert.equal(plain(await h.call("contexts")).alpha.tabs.length, 2);
});

test("a context removed just before a crash is gone, and the next start removes its key", async () => {
  let h = await start();
  await h.idle();
  h.firefox.fault.storageRemove = keys => keys.includes(keyOf("beta"));
  assert.deepEqual(await ok(h, "context.delete", {contextId: "beta", expectedTabs: 2}), {id: "beta"});
  assertReported(h, [KEYS_LEFT]);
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
  assertReported(h, [KEYS_LEFT]);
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

// Counts how many saved tabs of each context the background goes through, ID -> number. The tabs that the store reads
// are given to it behind a counter, which it keeps as it keeps them. A context that is saved again is counted no more.
function countTabReads(firefox) {
  const reads = {};
  const {local} = firefox.browser.storage;
  const get = local.get;
  local.get = async keys => {
    const values = await get(keys);
    for (const [key, value] of Object.entries(values)) {
      if (!key.startsWith(keyOf("")) || !Array.isArray(value?.tabs)) continue;
      value.tabs = new Proxy(value.tabs, {
        get(tabs, index, receiver) {
          if (typeof index === "string" && /^\d+$/.test(index)) reads[value.id] = (reads[value.id] ?? 0) + 1;
          return Reflect.get(tabs, index, receiver);
        },
      });
    }
    return values;
  };
  return reads;
}

// Notes what the background asks about a window or a context: whether the window is older, what parking or archiving it
// would lose, and which tabs it has. Each as [what, the window or the context].
function watchQuestions(h, firefox) {
  const asked = [];
  h.sandbox.noteQuestion = (...question) => asked.push(question);
  h.run(`for (const name of ["isOlderWindow", "tabsParkingDrops", "newerPages", "parkingLoss", "archivePlan"]) {
    const ask = globalThis[name];
    globalThis[name] = (...args) => {
      noteQuestion(name, name === "archivePlan" ? args[1].id : args[0]);
      return ask(...args);
    };
  }`);
  const {tabs} = firefox.browser;
  const query = tabs.query;
  tabs.query = filter => {
    asked.push(["tabs.query", filter.windowId ?? "every window"]);
    return query(filter);
  };
  return asked;
}

// The parked contexts here were never used as a whole, so the list says when one of their tabs was used last.
test("a refresh of the sidebar goes through no saved tab of another context and asks nothing of another window but its tabs, however many are saved", async () => {
  const work = {};
  for (const tabs of [150, 5100, 12100]) {
    const firefox = createFirefox({contexts: {...manyContexts(tabs), ...three()}, live: ["alpha", "beta"]});
    const reads = countTabReads(firefox);
    const h = loadBackground(firefox);
    await h.idle();
    assert.ok(reads["parked-0"] > 0, "the start went through them, and was counted");
    const [windowId, other] = [...firefox.windows.keys()];
    const asked = watchQuestions(h, firefox);
    const refresh = async () => {
      await ok(h, "tree.get", {windowId, appearance: true});
      await ok(h, "group.list", {windowId});
      return ok(h, "context.list", {windowId, others: "brief"});
    };
    await refresh();
    for (const id of Object.keys(reads)) delete reads[id];
    asked.length = 0;
    const contexts = await refresh();
    assert.deepEqual(
      Object.keys(reads).filter(id => id !== "alpha"),
      [],
      `${tabs} saved tabs: only the saved tabs of the window's own context are looked at`,
    );
    assert.deepEqual(
      asked.filter(([, about]) => about !== windowId && about !== "alpha"),
      [["tabs.query", other]],
      "the other open context is only asked for its tabs, to count them",
    );
    assert.equal(
      contexts.reduce((sum, item) => sum + (item.tabs ?? 0), 0),
      tabs + 4,
      "it still counts every tab of the other contexts",
    );
    assert.equal(contexts.length, Object.keys(savedContexts(firefox.storage)).length);
    work[tabs] = asked;
  }
  assert.deepEqual(work[5100], work[150]);
  assert.deepEqual(work[12100], work[150]);
});

test("the whole list of contexts goes through no saved tab of a parked context, however many are saved", async () => {
  for (const tabs of [150, 5100, 12100]) {
    const firefox = createFirefox({contexts: {...manyContexts(tabs), ...three()}, live: ["alpha", "beta"]});
    const reads = countTabReads(firefox);
    const h = loadBackground(firefox);
    await h.idle();
    assert.ok(reads["parked-0"] > 0, "the start went through them, and was counted");
    const [windowId] = [...firefox.windows.keys()];
    await ok(h, "context.list", {windowId});
    for (const id of Object.keys(reads)) delete reads[id];
    const contexts = await ok(h, "context.list", {windowId});
    assert.deepEqual(
      Object.keys(reads).filter(id => !["alpha", "beta"].includes(id)),
      [],
      `${tabs} saved tabs: only the saved tabs of the open contexts are looked at`,
    );
    assert.equal(
      contexts.reduce((sum, item) => sum + item.tabs, 0),
      tabs + 6,
    );
  }
});

// What the palette asks for: the tabs of every window with their notes, and those of the parked contexts apart.
const PALETTE = {all: true, includeNotes: true, includeUnnamed: true};

test("the palette's tabs without the parked ones go through no saved tab of a parked context, and one context's through no other, however many are saved", async () => {
  for (const tabs of [150, 5100, 12100]) {
    const firefox = createFirefox({contexts: {...manyContexts(tabs), ...three()}, live: ["alpha", "beta"]});
    const reads = countTabReads(firefox);
    const h = loadBackground(firefox);
    await h.idle();
    assert.ok(reads["parked-0"] > 0, "the start went through them, and was counted");
    const [windowId] = [...firefox.windows.keys()];
    const forget = () => {
      for (const id of Object.keys(reads)) delete reads[id];
    };
    await ok(h, "palette.tabs", {windowId, ...PALETTE, parked: false});
    forget();
    const open = await ok(h, "palette.tabs", {windowId, ...PALETTE, parked: false});
    assert.deepEqual(
      Object.keys(reads).filter(id => !["alpha", "beta"].includes(id)),
      [],
      `${tabs} saved tabs: only the saved tabs of the open contexts are looked at`,
    );
    assert.deepEqual(
      open.map(row => row.tabId),
      ["alpha-1", "alpha-2", "beta-1", "beta-2"],
    );

    forget();
    const one = await ok(h, "palette.tabs", {windowId, contextId: "parked-1", includeNotes: true});
    assert.deepEqual(Object.keys(reads), ["parked-1"], `${tabs} saved tabs: one context's tabs are its own`);
    assert.equal(one.length, 50);

    const parked = await ok(h, "palette.tabs", {windowId, ...PALETTE, parked: "only"});
    assert.equal(parked.length, tabs + 2);
    const whole = await ok(h, "palette.tabs", {windowId, ...PALETTE});
    assert.deepEqual([...open, ...parked], whole, "the two answers are the one of before, in its order");
    assert.deepEqual(
      one,
      whole.filter(row => row.contextId === "parked-1"),
      "and a context's rows are the same in each",
    );
  }
});

test("palette.tabs answers for one context with its window's tabs or its saved ones, and the parts of the list keep their rules", async () => {
  const uses = {alpha: [300, 100], beta: [null, 200], gamma: [400, null]};
  const contexts = Object.fromEntries(
    Object.entries(uses).map(([id, times]) => [
      id,
      context(
        id,
        id,
        times.map((lastUsedAt, index) => tab(`${id}-${index + 1}`, null, {active: index === 0, lastUsedAt})),
      ),
    ]),
  );
  const h = await start({contexts, live: ["alpha", "beta"]});
  const [windowId, other] = [...h.firefox.windows.keys()];
  const ids = rows => rows.map(row => [row.tabId, row.windowId, row.contextName]);

  assert.deepEqual(ids(await ok(h, "palette.tabs", {windowId, contextId: "gamma"})), [
    ["gamma-1", null, "gamma"],
    ["gamma-2", null, "gamma"],
  ]);
  assert.deepEqual(
    ids(await ok(h, "palette.tabs", {windowId, contextId: "beta", all: true, parked: "only"})),
    [
      ["beta-1", other, "beta"],
      ["beta-2", other, "beta"],
    ],
    "an open context's tabs are those of its window, whatever else is asked",
  );
  assert.equal((await h.request("palette.tabs", {windowId, contextId: "gone"})).code, "contextNotFound");
  assert.equal((await h.request("palette.tabs", {windowId: 999, contextId: "gamma"})).code, "windowNotFound");

  // Without `all`, the window's own tabs, as before.
  assert.deepEqual(
    (await ok(h, "palette.tabs", {windowId, parked: "only"})).map(row => row.tabId),
    ["alpha-1", "alpha-2"],
  );
  const viewed = async params =>
    (await ok(h, "palette.tabs", {windowId, recent: true, ...params})).map(row => row.tabId);
  const whole = await viewed({});
  assert.equal(whole.includes("gamma-1"), true);
  assert.deepEqual(
    await viewed({parked: false}),
    whole.filter(id => !id.startsWith("gamma")),
  );
  assert.deepEqual(await viewed({parked: "only"}), ["gamma-1"]);
});

test("while the saved contexts can't be read, the parts of the palette's tabs that have parked ones are refused as the whole list is", async () => {
  const firefox = createFirefox({contexts: three(), live: ["alpha"], clock: createClock(START)});
  firefox.fault.storageRemove = keys => keys.includes(OLD);
  const h = loadBackground(firefox);
  const [windowId] = [...firefox.windows.keys()];
  for (const params of [PALETTE, {...PALETTE, parked: "only"}, {contextId: "gamma"}]) {
    assertNotRead(await h.request("palette.tabs", {windowId, ...params}), JSON.stringify(params));
  }
  // The open tabs need no saved context (#583). Their window is not known to have no name.
  const open = await ok(h, "palette.tabs", {windowId, ...PALETTE, parked: false});
  assert.deepEqual(
    open.map(row => [row.tabId, row.contextId, row.contextName, row.contextUnknown]),
    [
      ["alpha-1", null, null, true],
      ["alpha-2", null, null, true],
    ],
  );
  assertReported(h, [OLD_NOT_REMOVED]);
});

// When a context was last used, as the list says it for one that was never used as a whole: the latest use of a saved tab.
const usesListed = async h =>
  Object.fromEntries((await ok(h, "context.list")).map(({id, lastUsedAt}) => [id, lastUsedAt]));
const usesSaved = storage =>
  Object.fromEntries(
    Object.entries(savedContexts(storage)).map(([id, {tabs}]) => [
      id,
      Math.max(0, ...tabs.map(node => node.lastUsedAt ?? 0)),
    ]),
  );
const used = (id, name, ...times) =>
  context(
    id,
    name,
    times.map((lastUsedAt, index) => tab(`${id}-${index + 1}`, null, {active: index === 0, lastUsedAt})),
  );

test("the list says when a tab of each context was last used, as it is saved, after every kind of write and after a start", async () => {
  const seed = {
    alpha: used("alpha", "Alpha", 300, 100),
    beta: used("beta", "Beta", null, 200),
    gamma: used("gamma", "Gamma"),
  };
  let h = await start({contexts: structuredClone(seed)});
  const same = async what => {
    assert.deepEqual(await usesListed(h), usesSaved(h.storage), what);
    const isKept = "contexts().then(items => Object.values(items).every(item => latestTabUses.has(item)))";
    assert.equal(
      await h.run(isKept),
      true,
      `${what}: the store knows it of every context without going through its tabs`,
    );
    return usesSaved(h.storage);
  };
  assert.deepEqual(await same("after the move from contexts.v1"), {alpha: 300, beta: 200, gamma: 0});

  await h.changeSaved(saved => {
    saved.alpha.tabs[1].lastUsedAt = 900;
    saved.gamma.tabs.push(tab("gamma-1", null, {lastUsedAt: 50}));
  });
  assert.deepEqual(await same("after a save of tabs that were used"), {alpha: 900, beta: 200, gamma: 50});
  await h.changeSaved(saved => {
    saved.alpha.tabs.pop();
  });
  assert.deepEqual(await same("after a save without the tab that was used last"), {alpha: 300, beta: 200, gamma: 50});
  await ok(h, "context.note.set", {contextId: "beta", note: "A note"});
  await same("after a save that leaves the tabs as they are");
  await h.changeSaved(saved => {
    saved.delta = used("delta", "Delta", 700);
    delete saved.gamma;
  });
  assert.deepEqual(await same("after a new context and a removed one"), {alpha: 300, beta: 200, delta: 700});
  await ok(h, "context.delete", {contextId: "beta", expectedTabs: 2});
  assert.deepEqual(await same("after a context was deleted"), {alpha: 300, delta: 700});

  // A background that starts again has nothing but what is stored: Chrome stops its worker after 30 seconds without work.
  h = await restart(h);
  assert.deepEqual(await same("after a start"), {alpha: 300, delta: 700});

  // An earlier version stored its contexts again: one that differs is kept as a copy, and a new one is added.
  h.storage[OLD] = {alpha: used("alpha", "Alpha", 300, 1200), epsilon: used("epsilon", "Epsilon", 40)};
  h = await restart(h);
  const copied = await same("after a start that copies contexts");
  assert.deepEqual(Object.values(copied), [300, 700, 1200, 40]);

  // What an earlier version of the store listed that is no context is taken out of the list.
  h.storage[INDEX] = {...h.storage[INDEX], ids: [...h.storage[INDEX].ids, "odd"]};
  h.storage[keyOf("odd")] = "text";
  h = await restart(h);
  h.expectReports(TAKEN_OUT(["odd"]));
  assert.deepEqual(Object.values(await same("after a start that takes a value out")), [300, 700, 1200, 40]);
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
    h.expectReports(`request ${method}: Error: Simulated storageSet failure`);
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

// ---- Shapes that no release stores (#581): an ID that is a name of what every object has, a context without a name,
// and a tab that is no tab.

// All that every object has: "constructor", "toString", "__proto__" and nine more.
const INHERITED = Object.getOwnPropertyNames(Object.prototype);
const NOT_SOUND = ids =>
  `start: read the saved contexts: Error: Contexts were stored without what is no tab, or under a name for lack of one: ${ids}`;
const holdersOf = (storage, text) => Object.keys(storage).filter(key => JSON.stringify(storage[key]).includes(text));
// A profile as an earlier build of the store left it: each of `values` under a key of a context, and listed.
function listedBefore(h, values) {
  h.storage[INDEX] = {...h.storage[INDEX], ids: [...h.storage[INDEX].ids, ...Object.keys(values)]};
  for (const id of Object.keys(values)) h.storage[keyOf(id)] = structuredClone(values[id]);
}

test("a read by ID finds only a context that is stored, whatever the ID is called", async () => {
  const bare = `items => [Object.getPrototypeOf(items) === null, Object.isFrozen(items)]`;
  // Before anything is saved, after a start that read contexts, after a write, and after a removal.
  const empty = await start({contexts: {}});
  assert.deepEqual(plain(await empty.run(`contexts().then(${bare})`)), [true, true]);
  let h = await start();
  assert.deepEqual(plain(await h.run(`contexts().then(${bare})`)), [true, true]);
  await ok(h, "context.rename", {contextId: "alpha", name: "Alpha now"});
  assert.deepEqual(plain(await h.run(`contexts().then(${bare})`)), [true, true]);
  await ok(h, "context.delete", {contextId: "alpha", expectedTabs: 2});
  assert.deepEqual(plain(await h.run(`contexts().then(${bare})`)), [true, true]);
  assert.deepEqual(plain(await h.run(`contextsIfRead().then(({items}) => (${bare})(items))`)), [true, true]);
  h.storage[ARCHIVE] = {beta: {...context("beta", "Archived"), archivedAt: START}};
  h = await restart(h);
  assert.deepEqual(plain(await h.run(`archivedContexts().then(items => Object.getPrototypeOf(items) === null)`)), true);
  assert.deepEqual(
    plain(await h.run(`usageFor(CONTEXT_USAGE_KEY).then(items => Object.getPrototypeOf(items) === null)`)),
    true,
  );
  const before = structuredClone(h.storage);
  for (const id of INHERITED) {
    h.sandbox.oddId = id;
    assert.deepEqual(
      plain(await h.run(`contexts().then(items => [oddId in items, items[oddId] === undefined, "beta" in items])`)),
      [false, true, true],
      id,
    );
    assert.deepEqual(
      plain(
        await h.run(`archivedContexts().then(items => [oddId in items, items[oddId] === undefined, "beta" in items])`),
      ),
      [false, true, true],
      id,
    );
    // A copy of them, as a save of the open windows makes one.
    assert.equal(await h.run(`contexts().then(items => ownById(items)[oddId] === undefined)`), true, id);
    for (const [method, params] of [
      ["context.get", {contextId: id}],
      ["context.rename", {contextId: id, name: "Other"}],
      ["context.note.set", {contextId: id, note: "Mine"}],
      ["context.open", {contextId: id}],
      ["context.delete", {contextId: id, expectedTabs: 0}],
      ["context.archive", {contextId: id}],
    ]) {
      const reply = await h.request(method, params);
      assert.deepEqual([reply.ok, reply.code], [false, "contextNotFound"], `${method} ${id}`);
    }
    for (const method of ["archive.restore", "archive.delete", "archive.tab.open"]) {
      const reply = await h.request(method, {contextId: id, tabId: "beta-1"});
      assert.deepEqual([reply.ok, reply.code], [false, "archivedContextNotFound"], `${method} ${id}`);
    }
  }
  assert.deepEqual(structuredClone(h.storage), before, "and none of it stored anything");
});

test("a context whose ID is a name that every object has is listed, used, archived and restored like any other", async () => {
  for (const id of INHERITED) {
    // At a first move, and in a profile in which an earlier build of the store stored it.
    for (const way of ["moved", "listed"]) {
      const what = `${id}, ${way}`;
      const odd = context(id, "Odd");
      let h = await start({contexts: way === "moved" ? withKey(three(), id, odd) : three()});
      if (way === "listed") {
        listedBefore(h, withKey({}, id, odd));
        h = await restart(h);
      }
      assertReported(h, [], what);
      assert.deepEqual(h.storage[INDEX].ids, ["alpha", "beta", "gamma", id], what);
      const rows = await ok(h, "context.list");
      assert.deepEqual(
        rows.map(row => [row.id, row.name, row.lastUsedAt]),
        [
          ["alpha", "Alpha", 0],
          ["beta", "Beta", 0],
          ["gamma", "Gamma", 0],
          [id, "Odd", 0],
        ],
        what,
      );
      // Its window is saved, and the time of its use is remembered under its ID.
      const {windowId} = await ok(h, "context.open", {contextId: id});
      h.firefox.finishLoading();
      await h.idle();
      assert.deepEqual(
        (await ok(h, "window.list")).map(win => win.contextId),
        [id],
        what,
      );
      const [first] = await ok(h, "tree.get", {windowId});
      await ok(h, "tab.note.set", {windowId, tabId: first.id, note: "Written here"});
      await ok(h, "context.save", {windowId});
      assert.equal(h.storage[keyOf(id)].tabs[0].note, "Written here", what);
      h.firefox.clock.advance(1000);
      h.firefox.events.windows.onFocusChanged.fire(windowId);
      await h.idle();
      await ok(h, "context.park", {windowId});
      assert.deepEqual(Object.keys(h.storage[USAGE]), [id], what);
      assert.ok(Object.hasOwn(h.storage[USAGE], id), what);
      assert.deepEqual(
        [(await ok(h, "context.list")).at(-1).lastUsedAt, h.storage[USAGE][id]],
        [START + 1000, START + 1000],
        what,
      );
      // Archived with a note: one entry, with its tabs, under an ID that the archive can hold in every browser.
      const archived = await ok(h, "context.archive", {contextId: id, note: "Put away"});
      assert.deepEqual([archived.name, archived.tabs], ["Odd", 2], what);
      assert.equal(id in Object.prototype, true);
      assert.equal(archived.id in Object.prototype, false, what);
      assert.deepEqual(Object.keys(h.storage[ARCHIVE]), [archived.id], what);
      assert.deepEqual(
        h.storage[ARCHIVE][archived.id],
        {...h.storage[ARCHIVE][archived.id], id: archived.id, name: "Odd", note: "Put away", archivedAt: START + 1000},
        what,
      );
      assert.equal(h.storage[ARCHIVE][archived.id].tabs[0].note, "Written here", what);
      assert.equal(keyOf(id) in h.storage, false, what);
      assert.equal(Object.hasOwn(h.storage[USAGE], id), false, what);
      assert.deepEqual(h.storage[INDEX].ids, ["alpha", "beta", "gamma"], what);
      assert.deepEqual(
        (await ok(h, "archive.list")).map(row => [row.id, row.name, row.note, row.tabs.length]),
        [[archived.id, "Odd", "Put away", 2]],
        what,
      );
      assert.deepEqual(await ok(h, "archive.restore", {contextId: archived.id}), {id: archived.id, name: "Odd"}, what);
      assert.deepEqual(h.storage[ARCHIVE], {}, what);
      assert.deepEqual(
        (await listed(await restart(h))).map(([, name, tabs]) => [name, tabs]),
        [
          ["Alpha", 2],
          ["Beta", 2],
          ["Gamma", 2],
          ["Odd", 2],
        ],
        what,
      );
    }
  }
});

test("the archive of a browser that keeps such an ID as a key is read by ID like any other", async () => {
  for (const id of INHERITED) {
    // What an earlier version archived there, under the ID of the context.
    const archive = withKey({other: {...context("other", "Other"), archivedAt: START - 2}}, id, {
      ...context(id, "Odd"),
      archivedAt: START - 1,
    });
    let h = await start({storage: {[ARCHIVE]: structuredClone(archive)}});
    assert.deepEqual(
      (await ok(h, "archive.list")).map(row => [row.id, row.name]),
      [
        [id, "Odd"],
        ["other", "Other"],
      ],
      id,
    );
    // Archiving another context neither takes the entry for one under that context's ID, nor loses it.
    await ok(h, "context.archive", {contextId: "beta"});
    assert.deepEqual(Object.keys(h.storage[ARCHIVE]).sort(), ["beta", "other", id].sort(), id);
    assert.ok(Object.hasOwn(h.storage[ARCHIVE], id), id);
    await ok(h, "archive.tab.open", {contextId: id, tabId: `${id}-2`, windowId: h.firefox.openWindow([{}]).windowId});
    assert.deepEqual(await ok(h, "archive.restore", {contextId: id}), {id, name: "Odd"}, id);
    assert.deepEqual(Object.keys(h.storage[ARCHIVE]).sort(), ["beta", "other"], id);
    assert.deepEqual(h.storage[INDEX].ids, ["alpha", "gamma", id], id);
    assert.deepEqual(h.storage[keyOf(id)], context(id, "Odd"), id);
    // And archived again, it is not taken for the entry that every object seems to have under its ID.
    const again = await ok(h, "context.archive", {contextId: id});
    assert.deepEqual(Object.keys(h.storage[ARCHIVE]).sort(), ["beta", "other", again.id].sort(), id);
    assert.deepEqual(await ok(h, "archive.delete", {contextId: again.id}), {id: again.id}, id);
    h = await restart(h);
    assert.deepEqual(
      (await ok(h, "archive.list")).map(row => row.id),
      ["beta", "other"],
      id,
    );
  }
});

const NO_NAME = "Without a name";
const row = (id, parentId, title) => ({
  id,
  parentId,
  title,
  url: `https://example.com/${title}`,
  active: id === "1",
  pinned: false,
  folded: false,
  containerId: null,
});
// What failed for good next to a context without a name, and what a user does with such a context.
async function assertNamesWork(h, id, name) {
  const names = (await listed(h)).map(([, listedName]) => listedName);
  for (const one of names) assert.ok(typeof one === "string" && one.trim(), `a name to show: ${JSON.stringify(one)}`);
  assert.ok(names.includes(name), `${name} in ${names}`);
  await ok(h, "context.rename", {contextId: "alpha", name: "Alpha now"});
  const {windowId} = h.firefox.openWindow([{url: "https://example.com/open", active: true}], {focused: true});
  const bound = await ok(h, "context.bind", {windowId, name: "Bound"});
  const imported = await ok(h, "context.import", {
    name: "Imported",
    tabs: [row("1", null, "One"), row("2", "1", "Two")],
  });
  const created = await ok(h, "context.create", {name: "Created"});
  const file = JSON.parse((await ok(h, "contexts-file.create")).text);
  assert.ok(file.contexts.some(item => item.name === name));
  // The name is taken like any other, and the context is renamed like any other.
  const taken = await h.request("context.rename", {contextId: "beta", name});
  assert.deepEqual([taken.ok, taken.code], [false, "nameInUse"]);
  assert.deepEqual(await ok(h, "context.rename", {contextId: id, name: "Named now"}), {id, name: "Named now"});
  assert.equal(savedContexts(h.storage)[id].name, "Named now");
  for (const other of [bound.id, imported.id, created.id]) assert.ok(Object.hasOwn(savedContexts(h.storage), other));
}

test("a context without a name gets one at the move, and every request next to it works", async () => {
  const seed = {
    ...three(),
    nameless: {id: "nameless", savedAt: "2026-11-30T12:00:00.000Z", tabs: [tab("n-1", null, {active: true})]},
    nulled: {...context("nulled"), name: null},
    numbered: {...context("numbered"), name: 7},
    taken: context("taken", NO_NAME),
  };
  const firefox = createFirefox({contexts: structuredClone(seed), clock: createClock(START)});
  const calls = watchStorage(firefox);
  let h = loadBackground(firefox);
  await h.idle();
  h = {firefox, storage: firefox.storage, ...h};
  assertReported(h, [NOT_SOUND(["nameless", "nulled", "numbered"])], "it says so, once");
  const ids = ["alpha", "beta", "gamma", "nameless", "nulled", "numbered", "taken"];
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids, backupAt: START});
  const saved = structuredClone(savedContexts(h.storage));
  // Under a name that no context of the old value has. Nothing else of them changes, and no other context does.
  assert.deepEqual(saved.nameless, {...seed.nameless, name: `${NO_NAME} (2)`});
  assert.deepEqual(saved.nulled, {...seed.nulled, name: `${NO_NAME} (3)`});
  assert.deepEqual(saved.numbered, {...seed.numbered, name: `${NO_NAME} (4)`});
  for (const id of ["alpha", "beta", "gamma", "taken"]) assert.deepEqual(saved[id], seed[id], id);
  assert.deepEqual(h.storage[BACKUP], {contexts: seed}, "the old value, with the name that was no text");
  assert.equal(calls.filter(({name}) => name === "set").length, 2, "the move and the index, as for any other value");
  await assertNamesWork(h, "nameless", `${NO_NAME} (3)`);

  // The start after it writes and reports nothing.
  const again = createFirefox({contexts: structuredClone(seed), clock: createClock(START)});
  const first = loadBackground(again);
  first.expectReports(NOT_SOUND(["nameless", "nulled", "numbered"]));
  await first.idle();
  const later = watchStorage(again);
  const next = await restart({firefox: again});
  assertReported(next, []);
  assert.deepEqual(
    later.filter(({name}) => name !== "get"),
    [],
  );
  assert.equal((await listed(next)).length, 7);

  // The name is in the browser's language, and English where the browser has no text for it.
  for (const [text, name] of [
    ["Bez nazwy", "Bez nazwy"],
    ["", NO_NAME],
  ]) {
    const polish = createFirefox({contexts: {nameless: structuredClone(seed.nameless)}, clock: createClock(START)});
    const {getMessage} = polish.browser.i18n;
    polish.browser.i18n.getMessage = (key, ...rest) => (key === "fileUnnamed" ? text : getMessage(key, ...rest));
    const background = loadBackground(polish);
    background.expectReports(NOT_SOUND("nameless"));
    await background.idle();
    assert.equal(savedContexts(polish.storage).nameless.name, name);
  }
});

test("a context without a name that an earlier build of the store stored gets one at the next start", async () => {
  // One of the stored contexts has the name that the others get.
  const seed = {...three(), taken: context("taken", NO_NAME)};
  const values = {
    nameless: {id: "nameless", tabs: []},
    numbered: {...context("numbered"), name: 7},
  };
  let h = await start({contexts: structuredClone(seed)});
  listedBefore(h, values);
  const before = structuredClone(h.storage);
  // The write fails: the start fails, all is as it was, and the next start does it.
  h.firefox.fault.storageSet = storedValues => keyOf("nameless") in storedValues;
  const failed = await restart(h);
  assertNotRead(await failed.request("context.list"));
  assertReported(failed, [NOT_MOVED]);
  assert.deepEqual(structuredClone(h.storage), before);
  h.firefox.fault.storageSet = null;
  h.firefox.clock.advance(DAY);
  const calls = watchStorage(h.firefox);
  h = await restart(h);
  assertReported(h, [NOT_SOUND(["nameless", "numbered"])]);
  assert.deepEqual(
    calls.filter(({name}) => name !== "get").map(({name, keys}) => [name, [...keys].sort()]),
    [["set", [BACKUP, INDEX, keyOf("nameless"), keyOf("numbered")].sort()]],
    "one write",
  );
  assert.deepEqual(h.storage[keyOf("nameless")], {...values.nameless, name: `${NO_NAME} (2)`}, "a name that is free");
  assert.deepEqual(h.storage[keyOf("numbered")], {...values.numbered, name: `${NO_NAME} (3)`});
  for (const id of Object.keys(seed)) assert.deepEqual(h.storage[keyOf(id)], seed[id], id);
  // A name that was no text is kept with its context as it was, for 14 days from now. Nothing at all is not.
  assert.deepEqual(h.storage[BACKUP], {contexts: seed, later: [{numbered: values.numbered}]});
  assert.deepEqual(h.storage[INDEX], {
    schema: 1,
    ids: ["alpha", "beta", "gamma", "taken", "nameless", "numbered"],
    backupAt: START + DAY,
  });
  await assertNamesWork(h, "nameless", `${NO_NAME} (2)`);
  calls.length = 0;
  h = await restart(h);
  assertReported(h, []);
  assert.deepEqual(
    calls.filter(({name}) => name !== "get"),
    [],
    "and the start after it writes nothing",
  );

  // Only a name that is nothing at all: the context is stored again, and nothing else.
  h = await start({contexts: three()});
  listedBefore(h, {nameless: values.nameless});
  h.firefox.clock.advance(20 * DAY);
  const only = watchStorage(h.firefox);
  h = await restart(h);
  assertReported(h, [NOT_SOUND("nameless")]);
  assert.deepEqual(
    only.filter(({name}) => name === "set").map(({keys}) => keys),
    [[keyOf("nameless")], [INDEX]],
    "its key, and the index without the backup that is 14 days old",
  );
  assert.equal(BACKUP in h.storage, false);
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma", "nameless"]});
  assert.equal(h.storage[keyOf("nameless")].name, NO_NAME);
});

test("a context without a name in a contexts.v1 next to the store is stored under one, once", async () => {
  const seed = three();
  const {firefox} = await wentBack(seed, items => {
    items.nameless = {id: "nameless", tabs: [tab("n-1")]};
    items.numbered = {...context("numbered"), name: 7};
  });
  let h = await restart({firefox});
  assertNotRead(await h.request("context.list"));
  assertReported(h, [NOT_SOUND(["nameless", "numbered"]), OLD_NOT_REMOVED]);
  const names = ["Alpha", "Beta", "Gamma", NO_NAME, `${NO_NAME} (2)`];
  assert.deepEqual(savedNames(firefox.storage), names);
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed, later: [{numbered: {...context("numbered"), name: 7}}]});
  assert.equal(firefox.storage[INDEX].backupAt, START + DAY);
  // The same old value, and one that changed elsewhere: neither is stored or kept again.
  await stuckStart(firefox);
  changedThere(firefox, items => {
    items.beta.note = "Book a room";
  });
  await stuckStart(firefox);
  assert.deepEqual(savedNames(firefox.storage), [...names, "Beta (2)"]);
  assert.equal(firefox.storage[BACKUP].later.length, 1);
  // A name that is no text and changed is kept again, with a copy of its context.
  changedThere(firefox, items => {
    items.numbered.name = 8;
  });
  firefox.fault.storageRemove = null;
  h = await restart({firefox});
  assertReported(h, [NOT_SOUND("numbered")]);
  assert.deepEqual(savedNames(firefox.storage), [...names, "Beta (2)", `${NO_NAME} (3)`]);
  assert.deepEqual(
    firefox.storage[BACKUP].later.map(one => one.numbered.name),
    [7, 8],
  );
  await assertNamesWork(h, "nameless", NO_NAME);

  // The backup put back by hand has the context without its name. The stored one has a name, whichever: they are the
  // same, and no copy is made.
  const nameless = {id: "nameless", savedAt: "2026-11-30T12:00:00.000Z", tabs: [tab("n-1", null, {active: true})]};
  h = await start({contexts: {...three(), nameless: structuredClone(nameless)}});
  h.expectReports(NOT_SOUND("nameless"));
  for (const name of [NO_NAME, "Mine now"]) {
    if (name !== NO_NAME) await ok(h, "context.rename", {contextId: "nameless", name});
    h.storage[OLD] = structuredClone(h.storage[BACKUP].contexts);
    const calls = watchStorage(h.firefox);
    h = await restart(h);
    assertReported(h, [], name);
    assert.deepEqual(savedNames(h.storage), ["Alpha", "Beta", "Gamma", name], name);
    assert.deepEqual(
      calls.filter(({name: call}) => call === "set"),
      [],
      "nothing is stored",
    );
  }
  // What the store has under the ID can be no context at all, and nothing at all, as an earlier build listed it: the
  // old context is kept, and that value is taken out.
  for (const value of [null, "text"]) {
    let odd = await start();
    listedBefore(odd, {nameless: value});
    odd.storage[OLD] = {nameless: structuredClone(nameless)};
    odd = await restart(odd);
    assertReported(odd, [NOT_SOUND("nameless"), TAKEN_OUT("nameless")], JSON.stringify(value));
    assert.deepEqual(savedNames(odd.storage), ["Alpha", "Beta", "Gamma", NO_NAME]);
    assert.equal((await listed(odd)).length, 4);
  }
  // One that differs in more than its missing name gets a copy, under a name.
  h.storage[OLD] = {nameless: {...nameless, note: "Written there"}};
  h = await restart(h);
  assertReported(h, [NOT_SOUND("nameless")]);
  assert.deepEqual(savedNotes(h.storage), [
    ["Alpha", ""],
    ["Beta", ""],
    ["Gamma", ""],
    ["Mine now", ""],
    [NO_NAME, "Written there"],
  ]);
});

// What can be in a list of tabs that is no tab. A tab is an object: all of these have no ID, so no tab is under them.
const noTabs = () => [null, undefined, "text", 7, true, [tab("inner")]];
// Those of them that are worth keeping: all but nothing at all.
const isWorthKeeping = value => value !== null && value !== undefined;
// A context with three tabs in a branch, and with what is no tab before, between and after them.
const holed = (id = "holed", name = "Holed") => {
  const [a, b, c] = [tab(`${id}-1`, null, {active: true}), tab(`${id}-2`, `${id}-1`), tab(`${id}-3`, `${id}-2`)];
  const [nothing, missing, text, number, flag, list] = noTabs();
  return {
    whole: context(id, name, [a, b, c]),
    damaged: context(id, name, [nothing, a, text, number, b, missing, flag, c, list]),
  };
};

test("a tab that is no tab is left out at the move, and the context keeps its other tabs", async () => {
  const {whole, damaged} = holed();
  const seed = {
    ...three(),
    holed: damaged,
    emptied: context("emptied", "Emptied", [null]),
    // A parent that is no tab of the context stays what the tab names, as in any saved tree.
    orphan: context("orphan", "Orphan", [tab("o-1", "gone", {active: true}), "text"]),
  };
  const h = await start({contexts: structuredClone(seed)});
  assertReported(h, [NOT_SOUND(["holed", "emptied", "orphan"])], "it says so, once");
  const ids = ["alpha", "beta", "gamma", "holed", "emptied", "orphan"];
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids, backupAt: START});
  const saved = structuredClone(savedContexts(h.storage));
  assert.deepEqual(saved.holed, whole, "its tabs, in their order and under their parents");
  assert.deepEqual(saved.emptied, context("emptied", "Emptied", []));
  assert.deepEqual(saved.orphan, context("orphan", "Orphan", [tab("o-1", "gone", {active: true})]));
  for (const id of ["alpha", "beta", "gamma"]) assert.deepEqual(saved[id], seed[id], id);
  assert.deepEqual(h.storage[BACKUP], {contexts: seed}, "the old value, with all that was in the lists");
  assert.deepEqual(
    (await listed(h)).map(([, name, tabs]) => [name, tabs]),
    [
      ["Alpha", 2],
      ["Beta", 2],
      ["Gamma", 2],
      ["Holed", 3],
      ["Emptied", 0],
      ["Orphan", 1],
    ],
  );
  await assertContextsWork(h, ["Alpha", "Beta", "Gamma", "Holed", "Emptied", "Orphan"]);
  // The context opens with its tabs, in their branch.
  const {windowId} = await ok(h, "context.open", {contextId: "holed"});
  h.firefox.finishLoading();
  await h.idle();
  assert.deepEqual(
    (await ok(h, "tree.get", {windowId})).map(node => [node.id, node.parentId]),
    [
      ["holed-1", null],
      ["holed-2", "holed-1"],
      ["holed-3", "holed-2"],
    ],
  );
  const calls = watchStorage(h.firefox);
  const next = await restart(h);
  assertReported(next, []);
  assert.deepEqual(calls.filter(isContextWrite), [], "and the start after it stores no context");

  // Each of them alone, with and without a tab next to it: the store starts, and the other contexts are there.
  for (const value of noTabs()) {
    for (const tabs of [[value], [tab("t-1", null, {active: true}), value, tab("t-2", "t-1")]]) {
      const one = await start({contexts: {...three(), bad: context("bad", "Bad", tabs)}});
      const what = JSON.stringify(tabs);
      assertReported(one, [NOT_SOUND("bad")], what);
      assert.deepEqual(
        one.storage[keyOf("bad")].tabs,
        tabs.filter(item => item?.url),
        what,
      );
      assert.equal((await listed(one)).length, 4, what);
    }
  }
});

test("a tab that is no tab in a context that an earlier build of the store stored is taken out at the next start", async () => {
  const seed = three();
  const {whole, damaged} = holed();
  const emptied = context("emptied", "Emptied", [null, undefined]);
  let h = await start({contexts: structuredClone(seed)});
  listedBefore(h, {holed: damaged, emptied});
  const before = structuredClone(h.storage);
  // The write fails: the start fails, all is as it was, and the next start does it.
  h.firefox.fault.storageSet = values => keyOf("holed") in values;
  const failed = await restart(h);
  assertNotRead(await failed.request("context.list"));
  assertReported(failed, [NOT_MOVED]);
  assert.deepEqual(structuredClone(h.storage), before);
  h.firefox.fault.storageSet = null;
  h.firefox.clock.advance(DAY);
  const calls = watchStorage(h.firefox);
  h = await restart(h);
  assertReported(h, [NOT_SOUND(["holed", "emptied"])], "it says so, once");
  assert.deepEqual(
    calls.filter(({name}) => name !== "get").map(({name, keys}) => [name, [...keys].sort()]),
    [["set", [BACKUP, INDEX, keyOf("emptied"), keyOf("holed")].sort()]],
    "one write",
  );
  assert.deepEqual(h.storage[keyOf("holed")], whole);
  assert.deepEqual(h.storage[keyOf("emptied")], context("emptied", "Emptied", []));
  for (const id of Object.keys(seed)) assert.deepEqual(h.storage[keyOf(id)], seed[id], id);
  // The context as it was is in the backup, for 14 days from now. One that only lost nothing at all is not.
  assert.deepEqual(h.storage[BACKUP], {contexts: seed, later: [{holed: damaged}]});
  assert.deepEqual(h.storage[INDEX], {
    schema: 1,
    ids: ["alpha", "beta", "gamma", "holed", "emptied"],
    backupAt: START + DAY,
  });
  await assertContextsWork(h, ["Alpha", "Beta", "Gamma", "Holed", "Emptied"]);
  calls.length = 0;
  h = await restart(h);
  assertReported(h, []);
  assert.deepEqual(
    calls.filter(({name}) => name !== "get"),
    [],
    "and the start after it writes nothing",
  );

  // Next to a value that is no context: the backup gets both, the one that is taken out first.
  h = await start({contexts: structuredClone(seed)});
  listedBefore(h, {junk: "text", holed: damaged});
  h = await restart(h);
  assertReported(h, [TAKEN_OUT("junk"), NOT_SOUND("holed")]);
  assert.deepEqual(h.storage[BACKUP], {contexts: seed, later: [{junk: "text"}, {holed: damaged}]});
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma", "holed"], backupAt: START});

  // Each value alone, by the age of the backup at the start that takes it out: without one, 20 days after the move.
  for (const value of noTabs()) {
    for (const days of [0, 14, 20]) {
      const what = `${JSON.stringify(value)}, ${days} days`;
      const bad = context("bad", "Bad", [tab("t-1", null, {active: true}), value]);
      let one = await start({contexts: {alpha: context("alpha", "Alpha")}});
      if (days === 20) {
        one.firefox.clock.advance(20 * DAY);
        one = await restart(one);
        assert.equal(BACKUP in one.storage, false, what);
      }
      listedBefore(one, {bad});
      if (days < 20) one.firefox.clock.advance(days * DAY);
      one = await restart(one);
      assertReported(one, [NOT_SOUND("bad")], what);
      assert.deepEqual(one.storage[keyOf("bad")], context("bad", "Bad", [tab("t-1", null, {active: true})]), what);
      const first = {contexts: {alpha: context("alpha", "Alpha")}};
      if (!isWorthKeeping(value)) {
        // Nothing goes into the backup, whose 14 days are not counted again.
        assert.deepEqual(one.storage[BACKUP], days === 0 ? first : undefined, what);
        assert.deepEqual(
          one.storage[INDEX],
          {schema: 1, ids: ["alpha", "bad"], ...(days === 0 && {backupAt: START})},
          what,
        );
        continue;
      }
      assert.deepEqual(one.storage[BACKUP], {...(days < 20 && first), later: [{bad}]}, what);
      assert.deepEqual(one.storage[INDEX], {schema: 1, ids: ["alpha", "bad"], backupAt: START + days * DAY}, what);
      // 14 days from then, and not a day less.
      one.firefox.clock.advance(14 * DAY - 1);
      one = await restart(one);
      assert.deepEqual(one.storage[BACKUP].later, [{bad}], what);
      one.firefox.clock.advance(1);
      one = await restart(one);
      assert.equal(BACKUP in one.storage, false, what);
      assert.equal((await listed(one)).length, 2, what);
    }
  }
});

test("a tab that is no tab in a contexts.v1 next to the store is left out and kept in the backup, once", async () => {
  const seed = three();
  const {whole, damaged} = holed("fresh", "Beta");
  const {firefox, old} = await wentBack(seed, items => {
    // Under a new ID and a name that is taken, and under the ID of a stored context.
    items.fresh = damaged;
    items.alpha.tabs.push("text");
    items.gamma.tabs.push(null);
  });
  // Under a new ID and a name that is free: it is stored as it is named, and remembered all the same.
  const free = await wentBack(seed, items => {
    items.delta = holed("delta", "Delta").damaged;
  });
  for (let round = 0; round < 2; round++) {
    const stuck = await restart(free);
    assertNotRead(await stuck.request("context.list"));
    assertReported(stuck, round ? [OLD_NOT_REMOVED] : [NOT_SOUND("delta"), OLD_NOT_REMOVED]);
    assert.deepEqual(savedNames(free.firefox.storage), ["Alpha", "Beta", "Gamma", "Delta"], `start ${round + 1}`);
    assert.deepEqual(free.firefox.storage[BACKUP].later, [{delta: holed("delta", "Delta").damaged}]);
  }
  let h = await restart({firefox});
  assertNotRead(await h.request("context.list"));
  assertReported(h, [NOT_SOUND(["alpha", "fresh"]), OLD_NOT_REMOVED]);
  const saved = structuredClone(savedContexts(firefox.storage));
  assert.deepEqual(saved.fresh, {...whole, name: "Beta (2)"});
  // The one that differs only by nothing at all in its list is the same as the stored one.
  const copies = copiesOf(firefox.storage, ["alpha", "beta", "gamma", "fresh"]);
  assert.equal(copies.length, 1);
  assert.deepEqual(written(copies[0]), written({...seed.alpha, name: "Alpha (2)"}), "a copy without what is no tab");
  assert.deepEqual(saved.alpha, seed.alpha, "and the stored context as it is");
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed, later: [{alpha: old.alpha}, {fresh: damaged}]});
  assert.equal(firefox.storage[INDEX].backupAt, START + DAY);
  assert.deepEqual(keptIds(firefox.storage).sort(), ["alpha", "fresh"]);
  const names = ["Alpha", "Beta", "Gamma", "Alpha (2)", "Beta (2)"];
  assert.deepEqual(savedNames(firefox.storage), names);
  // The same old value, and one that changed elsewhere: nothing of them is stored or kept again.
  await stuckStart(firefox);
  changedThere(firefox, items => {
    items.beta.note = "Book a room";
  });
  await stuckStart(firefox);
  assert.deepEqual(savedNames(firefox.storage), [...names, "Beta (3)"]);
  assert.equal(firefox.storage[BACKUP].later.length, 2);
  // Another value that is no tab in the same place: the context is kept once more, as it is now.
  changedThere(firefox, items => {
    items.fresh.tabs[2] = "other text";
  });
  firefox.fault.storageRemove = null;
  h = await restart({firefox});
  assertReported(h, [NOT_SOUND("fresh")]);
  assert.deepEqual(savedNames(firefox.storage), [...names, "Beta (3)", "Beta (4)"]);
  assert.deepEqual(
    firefox.storage[BACKUP].later.map(one => Object.keys(one)[0]),
    ["alpha", "fresh", "fresh"],
  );
  assert.equal(firefox.storage[BACKUP].later[2].fresh.tabs[2], "other text");
  assert.deepEqual(holdersOf(firefox.storage, "other text"), [BACKUP]);
  assert.equal((await listed(h)).length, 7);
  assert.deepEqual(Object.keys(firefox.storage[INDEX]).sort(), ["backupAt", "ids", "schema"]);
});

test("the store refuses to save a context without a name, or with a tab that is no tab", async () => {
  const h = await start();
  const before = structuredClone(h.storage);
  for (const [value, message] of [
    [`{id: "made", tabs: []}`, "A saved context needs a name."],
    [`{id: "made", name: null, tabs: []}`, "A saved context needs a name."],
    [`{id: "made", name: 7, tabs: []}`, "A saved context needs a name."],
    [`{id: "made", name: "Made", tabs: [null]}`, "A saved tab is an object."],
    [`{id: "made", name: "Made", tabs: [{id: "t", url: "https://example.com/"}, "text"]}`, "A saved tab is an object."],
    [`{id: "made", name: "Made", tabs: [[{id: "t"}]]}`, "A saved tab is an object."],
    [`{id: "alpha", name: "Alpha", tabs: [undefined]}`, "A saved tab is an object."],
  ]) {
    await assert.rejects(h.run(`storeContexts({saved: [${value}]})`), {name: "TypeError", message}, value);
    await assert.rejects(h.run(`saveContext(${value})`), {message}, value);
  }
  assert.deepEqual(structuredClone(h.storage), before);
  // An empty name is text, and a tab is any object: both are stored as they are.
  await h.run(`storeContexts({saved: [{id: "made", name: "", tabs: [{}]}]})`);
  assert.deepEqual(h.storage[keyOf("made")], {id: "made", name: "", tabs: [{}]});
  const next = await restart(h);
  assertReported(next, []);
  assert.equal((await listed(next)).length, 4);
});

test("an archived context without a name or with a tab that is no tab does not stop the start, and is listed", async () => {
  const {whole, damaged} = holed("held", "Held");
  const archive = {
    held: {...damaged, archivedAt: START - 1},
    nulled: {...context("nulled", "Nulled", [null, tab("n-1", null, {active: true})]), archivedAt: START - 2},
    nameless: {id: "nameless", tabs: [tab("a-1", null, {active: true})], archivedAt: START - 3},
    // What archiving a context under an ID such as "constructor" left in the archive before.
    "no-context": {id: "no-context"},
    fine: {...context("fine", "Fine"), archivedAt: START - 4},
  };
  const h = await start({storage: {[ARCHIVE]: structuredClone(archive)}});
  assertReported(h, []);
  assert.deepEqual(h.storage[ARCHIVE], archive, "the move leaves them as they are");
  assert.deepEqual(h.storage[BACKUP], {contexts: three()});
  assert.equal((await listed(h)).length, 3);
  assert.deepEqual(
    (await ok(h, "archive.list")).map(item => [item.id, item.name, item.tabs.map(node => node.id)]),
    [
      ["held", "Held", ["held-1", "held-2", "held-3"]],
      ["nulled", "Nulled", ["n-1"]],
      ["nameless", NO_NAME, ["a-1"]],
      ["fine", "Fine", ["fine-1", "fine-2"]],
    ],
  );
  const {windowId} = h.firefox.openWindow([{}]);
  await ok(h, "archive.tab.open", {contextId: "held", tabId: "held-2", windowId});
  await ok(h, "archive.tab.open", {contextId: "nulled", tabId: "n-1", windowId});
  // Restored as the store keeps a context, if that loses nothing worth keeping.
  assert.deepEqual(await ok(h, "archive.restore", {contextId: "nameless"}), {id: "nameless", name: NO_NAME});
  assert.deepEqual(await ok(h, "archive.restore", {contextId: "nulled"}), {id: "nulled", name: "Nulled"});
  assert.deepEqual(h.storage[keyOf("nulled")].tabs, [tab("n-1", null, {active: true})]);
  assert.deepEqual(h.storage[keyOf("nameless")], {id: "nameless", name: NO_NAME, tabs: archive.nameless.tabs});
  // One that would lose something is refused, like an entry that is no context, and stays archived.
  h.expectReports(
    "request archive.restore: TypeError: A saved tab is an object.",
    "request archive.restore: TypeError: A saved context needs a list of tabs.",
  );
  for (const [contextId, error] of [
    ["held", "A saved tab is an object."],
    ["no-context", "A saved context needs a list of tabs."],
  ]) {
    const reply = await h.request("archive.restore", {contextId});
    assert.deepEqual([reply.ok, reply.error], [false, error], contextId);
  }
  assert.deepEqual(h.storage[ARCHIVE], {held: archive.held, "no-context": archive["no-context"], fine: archive.fine});
  assert.deepEqual(h.storage[INDEX].ids, ["alpha", "beta", "gamma", "nameless", "nulled"]);
  assert.deepEqual(await ok(h, "archive.delete", {contextId: "held"}), {id: "held"});
  assert.equal((await listed(await restart(h))).length, 5);

  // A saved context is archived next to another one that the archive has under its ID, with what is no tab in it: that
  // one stays, under new IDs for itself and its tabs, and with the rest in its place.
  const both = await start({storage: {[ARCHIVE]: {beta: {...holed("beta", "Beta").damaged, archivedAt: START - 1}}}});
  await ok(both, "context.archive", {contextId: "beta"});
  const [otherId] = Object.keys(both.storage[ARCHIVE]).filter(id => id !== "beta");
  assert.deepEqual(both.storage[ARCHIVE].beta, {...three().beta, archivedAt: START});
  const other = both.storage[ARCHIVE][otherId];
  assert.deepEqual(
    other.tabs.map(value => (value && !Array.isArray(value) && typeof value === "object" ? "tab" : value)),
    holed().damaged.tabs.map(value => (value && !Array.isArray(value) && typeof value === "object" ? "tab" : value)),
  );
  const renewed = other.tabs.filter(value => value?.url);
  assert.deepEqual(
    renewed.map(node => [node.url, renewed.findIndex(parent => parent.id === node.parentId)]),
    whole.tabs.map((node, index) => [node.url.replace("held", "beta"), index - 1]),
  );
  assert.ok(!renewed.some(node => ["beta-1", "beta-2", "beta-3"].includes(node.id)));
  assert.deepEqual(
    (await ok(both, "archive.list")).map(item => [item.id, item.tabs.length]),
    [
      ["beta", 2],
      [otherId, 3],
    ],
  );
});

test("a stored context that is not as the store keeps one, which the version before archived, stays stored and is repaired", async () => {
  const seed = three();
  const damaged = {
    beta: context("beta", "Beta", [tab("beta-1", null, {active: true}), "text", tab("beta-2", "beta-1")]),
    gamma: {...seed.gamma, name: ["Gamma"]},
  };
  let h = await start({contexts: structuredClone(seed)});
  // An earlier build of the store stored them so. The version before then archived both as it had them.
  for (const id of Object.keys(damaged)) h.storage[keyOf(id)] = structuredClone(damaged[id]);
  h.storage[OLD] = {alpha: seed.alpha};
  const archive = {
    beta: {...seed.beta, note: "Archived there", archivedAt: START},
    gamma: {...seed.gamma, note: "Archived there", archivedAt: START},
  };
  h.storage[ARCHIVE] = structuredClone(archive);
  h.firefox.clock.advance(DAY);
  h = await restart(h);
  assertReported(h, [NOT_SOUND(["beta", "gamma"])]);
  assert.equal(OLD in h.storage, false);
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "beta", "gamma"], backupAt: START + DAY});
  assert.deepEqual(h.storage[keyOf("beta")], seed.beta, "under its ID, without what is no tab");
  assert.deepEqual(h.storage[keyOf("gamma")], {...seed.gamma, name: NO_NAME}, "under its ID, and a name");
  // What a copy would have left out is in the backup.
  assert.deepEqual(h.storage[BACKUP], {contexts: seed, later: [{beta: damaged.beta}, {gamma: damaged.gamma}]});
  assert.deepEqual(h.storage[ARCHIVE], archive);
  assert.equal((await listed(h)).length, 3);
});

// ---- A copy that the browser did not store, of a context whose key the index lists as removed (#580).

const RELISTED = ids => `start: read the saved contexts: Error: Contexts that were removed are listed again: ${ids}`;
const NO_VALUE = ids => `start: read the saved contexts: Error: The index lists contexts without a value: ${ids}`;
// A browser that answers the write of a context under a new ID, and has not stored it. Returns what ends that.
function losesNewContexts(firefox) {
  const {local} = firefox.browser.storage;
  const {set} = local;
  local.set = async values => {
    await set(values);
    for (const key of Object.keys(values)) {
      if (key.startsWith(keyOf("")) && !["alpha", "beta", "gamma"].map(keyOf).includes(key))
        delete firefox.storage[key];
    }
  };
  return () => {
    local.set = set;
  };
}
// The move is done, and "Beta" gets a note in this version. Then the backup is put back under contexts.v1 by hand, and
// the version before archives "Beta". The next start makes a copy of the stored "Beta", which differs from the archived
// one, and lists "beta" as removed. The browser does not store the copy, so the start refuses.
async function archivedThereAndLost() {
  const h = await start();
  await ok(h, "context.note.set", {contextId: "beta", note: "Book by Friday"});
  const {beta, ...rest} = structuredClone(h.storage[BACKUP].contexts);
  h.storage[OLD] = rest;
  h.storage[ARCHIVE] = {beta: {...beta, archivedAt: START + DAY}};
  const stores = losesNewContexts(h.firefox);
  const lossy = await restart(h);
  assertNotRead(await lossy.request("context.list"));
  assertReported(lossy, [NOT_STORED]);
  const [, lost] = h.storage[INDEX].ids;
  assert.deepEqual(h.storage[INDEX].ids, ["alpha", lost, "gamma"], "the index lists a copy");
  assert.equal(keyOf(lost) in h.storage, false, "that has no value");
  assert.deepEqual(h.storage[INDEX].removed, ["beta"]);
  assert.deepEqual(holdersOf(h.storage, "Book by Friday"), [keyOf("beta")], "all that is left of the note");
  return {h, lost, stores, archived: structuredClone(h.storage[ARCHIVE])};
}

test("the copy of a context that the version before archived is made again when the browser did not store it", async () => {
  const {h, stores, archived} = await archivedThereAndLost();
  // The browser loses the copy once more: the start refuses again, and the key is still there.
  const again = await restart(h);
  assertNotRead(await again.request("context.list"));
  assertReported(again, [RELISTED("beta"), NOT_STORED]);
  assert.ok(OLD in h.storage);
  assert.deepEqual(holdersOf(h.storage, "Book by Friday"), [keyOf("beta")]);
  stores();
  const after = await restart(h);
  assertReported(after, [RELISTED("beta")]);
  assert.equal(OLD in h.storage, false);
  assert.deepEqual(savedNotes(h.storage), [
    ["Alpha", ""],
    ["Gamma", ""],
    ["Beta (2)", "Book by Friday"],
  ]);
  const [copy] = copiesOf(h.storage, ["alpha", "beta", "gamma"]);
  assert.deepEqual(holdersOf(h.storage, "Book by Friday"), [keyOf(copy.id)], "the note is kept, in a copy");
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "gamma", copy.id], backupAt: START});
  assert.equal(keyOf("beta") in h.storage, false, "the ID is the archived one's");
  assert.deepEqual(h.storage[ARCHIVE], archived, "which is as the version before archived it");
  assert.deepEqual(
    Object.keys(h.storage)
      .filter(key => key.startsWith(keyOf("")))
      .sort(),
    ["alpha", "gamma", copy.id].map(keyOf).sort(),
  );
  assert.deepEqual(
    (await listed(after)).map(([, name]) => name),
    ["Alpha", "Gamma", "Beta (2)"],
  );
  const calls = watchStorage(h.firefox);
  const next = await restart(h);
  assertReported(next, []);
  assert.deepEqual(
    calls.filter(({name}) => name !== "get"),
    [],
    "and the start after it writes nothing",
  );
});

test("a context whose copy the browser did not store is kept when the version before has it again, or contexts.v1 is gone", async () => {
  // The user restores "Beta" from the archive in the version before: contexts.v1 has it again, without the note.
  let {h, stores, lost} = await archivedThereAndLost();
  stores();
  h.storage[OLD] = structuredClone(h.storage[BACKUP].contexts);
  h.storage[ARCHIVE] = {};
  let after = await restart(h);
  assertReported(after, [RELISTED("beta")]);
  assert.equal(OLD in h.storage, false);
  // The stored one keeps its ID and the note, and the one of the version before is a copy.
  assert.deepEqual(savedNotes(h.storage), [
    ["Alpha", ""],
    ["Gamma", ""],
    ["Beta", "Book by Friday"],
    ["Beta (2)", ""],
  ]);
  assert.equal(h.storage[keyOf("beta")].note, "Book by Friday");
  assert.equal("removed" in h.storage[INDEX], false);

  // contexts.v1 is removed by hand: no move makes the copy again. The context is back under its ID, next to the
  // archived one, which restoring brings back under new IDs.
  ({h, stores, lost} = await archivedThereAndLost());
  stores();
  delete h.storage[OLD];
  after = await restart(h);
  assertReported(after, [RELISTED("beta"), NO_VALUE(lost)]);
  // The digest of the old value goes with the tidying, as the old key is gone.
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", lost, "gamma", "beta"], backupAt: START});
  assert.equal(h.storage[keyOf("beta")].note, "Book by Friday");
  assert.deepEqual(
    (await listed(after)).map(([, name]) => name),
    ["Alpha", "Gamma", "Beta"],
  );
  assert.equal((await ok(after, "archive.restore", {contextId: "beta"})).name, "Beta (2)");
  assert.deepEqual(savedNotes(h.storage).slice(-2), [
    ["Beta", "Book by Friday"],
    ["Beta (2)", ""],
  ]);
});

test("a key of a removed context is listed again only when an ID has no value, and only for a context that is nowhere else", async () => {
  // A context that the user removed, whose key a crash left, and an ID that lost its value since.
  const left = async change => {
    const h = await start();
    h.firefox.fault.storageRemove = keys => keys.includes(keyOf("beta"));
    h.expectReports(KEYS_LEFT);
    await change(h);
    h.firefox.fault.storageRemove = null;
    assert.deepEqual(h.storage[INDEX].removed, ["beta"]);
    assert.ok(keyOf("beta") in h.storage);
    return h;
  };
  const loses = h => {
    h.storage[INDEX] = {...h.storage[INDEX], ids: [...h.storage[INDEX].ids, "lost"]};
  };
  const deleted = h => h.run(`storeContexts({removed: ["beta"]})`);

  // Every ID has its value: the key goes, as after any crash.
  let h = await restart(await left(deleted));
  assertReported(h, []);
  assert.equal(keyOf("beta") in h.storage, false);
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "gamma"], backupAt: START});

  // One has none: what the key holds can be what the missing value was made from, so the context is back.
  h = await left(deleted);
  loses(h);
  h = await restart(h);
  assertReported(h, [RELISTED("beta"), NO_VALUE("lost")]);
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "gamma", "lost", "beta"], backupAt: START});
  assert.deepEqual(h.storage[keyOf("beta")], three().beta);
  assert.deepEqual(
    (await listed(h)).map(([, name]) => name),
    ["Alpha", "Gamma", "Beta"],
  );

  // The index lists the context again already, as when it came back under its ID: it is listed once.
  h = await left(deleted);
  h.storage[INDEX] = {...h.storage[INDEX], ids: [...h.storage[INDEX].ids, "beta", "lost"]};
  const calls = watchStorage(h.firefox);
  h = await restart(h);
  assertReported(h, [NO_VALUE("lost")]);
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "gamma", "beta", "lost"], backupAt: START});
  assert.deepEqual(
    calls.filter(({name}) => name !== "get").map(({name, keys}) => [name, keys]),
    [["set", [INDEX]]],
    "only the index without what it listed as removed",
  );

  // The archive has the same context under the ID, as after archiving it here: it is archived, and the key goes.
  h = await left(one => ok(one, "context.archive", {contextId: "beta"}));
  loses(h);
  const archive = structuredClone(h.storage[ARCHIVE]);
  h = await restart(h);
  assertReported(h, [NO_VALUE("lost")]);
  assert.equal(keyOf("beta") in h.storage, false);
  assert.deepEqual(h.storage[INDEX], {schema: 1, ids: ["alpha", "gamma", "lost"], backupAt: START});
  assert.deepEqual(h.storage[ARCHIVE], archive);

  // The key holds what is no context, which the backup has: it goes too. The key of another removed one stays listed.
  h = await left(deleted);
  loses(h);
  h.storage[keyOf("beta")] = "text";
  h.storage[INDEX] = {...h.storage[INDEX], removed: ["beta", "gone"]};
  h.storage[keyOf("gone")] = context("gone", "Gone");
  h.firefox.fault.storageRemove = keys => keys.includes(keyOf("beta"));
  h = await restart(h);
  assertReported(h, [RELISTED("gone"), NO_VALUE("lost"), TIDY_KEYS_LEFT]);
  assert.deepEqual(h.storage[INDEX], {
    schema: 1,
    ids: ["alpha", "gamma", "lost", "gone"],
    removed: ["beta"],
    backupAt: START,
  });
  assert.equal(h.storage[keyOf("beta")], "text");
});

test("an auto-save stores the window of a context whose ID is a name that every object has, and of one next to it", async () => {
  for (const id of INHERITED) {
    const firefox = createFirefox({contexts: withKey(three(), id, context(id, "Odd")), live: [id, "alpha"]});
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
    // Tabs that left the window of a context which is gone since, under another such ID: the save looks for the
    // context in its own copy of the contexts.
    const gone = INHERITED.find(other => other !== id);
    h.sandbox.goneId = gone;
    h.run(`tabsLeftBehind.set(goneId, new Map([["left", Promise.resolve([])]]))`);
    const calls = watchStorage(firefox);
    for (const contextId of [id, "alpha"]) {
      const windowId = [...firefox.windows.values()].find(win => win.contextId === contextId).id;
      const url = `https://example.com/new-in-${contextId}`;
      firefox.events.tabs.onCreated.fire(await firefox.browser.tabs.create({windowId, url, title: "New"}));
      await pass();
      assert.ok(
        firefox.storage[keyOf(contextId)].tabs.some(node => node.url === url),
        `${id}: the new tab is saved in ${contextId}`,
      );
    }
    const stored = calls.filter(({name, keys}) => name === "set" && keys.some(isStoreKey));
    assert.deepEqual([...new Set(stored.flatMap(({keys}) => keys))].sort(), [keyOf(id), keyOf("alpha")].sort(), id);
    assert.deepEqual(firefox.storage[INDEX].ids, ["alpha", "beta", "gamma", id], id);
    assert.equal(h.run(`tabsLeftBehind.has(goneId)`), false, id);
  }
});

test("what an earlier build remembered of a context with a tab that is no tab does not count: it is kept here", async () => {
  const digestOf = value => require("node:crypto").createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const sorted = value =>
    Array.isArray(value)
      ? value.map(sorted)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map(key => [key, sorted(value[key])]),
          )
        : value;
  const seed = three();
  const {firefox, old} = await wentBack(seed, items => {
    items.alpha.tabs.push("text");
    items.beta.note = "Book a room";
  });
  // That build stored a copy of each as it was, with the text as if it was a tab, and remembered both by the digest
  // of the whole context.
  const moved = digestOf(old);
  const digests = {alpha: digestOf(sorted(old.alpha)), beta: digestOf(sorted(old.beta))};
  firefox.storage[INDEX] = {...firefox.storage[INDEX], moved, kept: {of: moved, digests}};
  firefox.fault.storageRemove = null;
  const h = await restart({firefox});
  assertReported(h, [NOT_SOUND("alpha")]);
  // The one that it could keep whole is kept, so no second copy of it. The other is kept as this store keeps it.
  assert.deepEqual(savedNotes(firefox.storage), [
    ["Alpha", ""],
    ["Beta", ""],
    ["Gamma", ""],
    ["Alpha (2)", ""],
  ]);
  assert.deepEqual(firefox.storage[BACKUP], {contexts: seed, later: [{alpha: old.alpha}]});
  assert.deepEqual(copiesOf(firefox.storage, ["alpha", "beta", "gamma"])[0].tabs.length, 2);
});

test("what is stored next to the contexts is handed to the browser as plain objects", async () => {
  // The archive and the times of use are read into objects without a prototype (ownById). No browser is asked to store
  // such an object.
  const h = await start({storage: {[ARCHIVE]: {old: {...context("old", "Old"), archivedAt: START - 1}}}});
  const {local} = h.firefox.browser.storage;
  const {set} = local;
  const bare = [];
  local.set = async values => {
    for (const [key, value] of Object.entries(values)) {
      if (value && typeof value === "object" && Object.getPrototypeOf(value) === null) bare.push(key);
    }
    return set(values);
  };
  const {windowId} = h.firefox.openWindow([{url: "https://example.com/open", active: true}], {focused: true});
  await ok(h, "context.bind", {windowId, name: "Bound"});
  h.firefox.events.windows.onFocusChanged.fire(windowId);
  await h.idle();
  assert.ok(h.storage[USAGE], "a time of use is stored");
  await ok(h, "context.archive", {contextId: "alpha"});
  await ok(h, "archive.restore", {contextId: "old"});
  await ok(h, "archive.delete", {contextId: "alpha"});
  await ok(h, "context.delete", {contextId: "beta", expectedTabs: 2});
  const file = await ok(h, "contexts-file.create");
  const loaded = await ok(h, "contexts-file.load", {text: file.text, contexts: [0], archive: []});
  await ok(h, "contexts-file.undo", loaded.undo);
  assert.deepEqual(bare, []);
});
