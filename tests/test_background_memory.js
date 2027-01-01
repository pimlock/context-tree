"use strict";

// The background page lives as long as Firefox does, so what it notes about closed tabs must not add up (#471).

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {
  backgroundScripts,
  createClock,
  createFirefox,
  loadBackground,
  savedContexts,
  settle,
  source,
  tab,
} = require("./helpers/firefox");

const LEAVING_CHECK_MS = 10000;

// The later checks run when the test says so. With `holdsTimers`, so does everything else that waits, such as an auto-save.
async function browserWith({live = [], animatesCloses, saved = 2, holdsTimers = false} = {}) {
  const tabs = [...Array(saved)].map((_, index) => tab(`w${index + 1}`, null, {active: index === 0}));
  const work = {id: "work", name: "Work", tabs};
  const firefox = createFirefox({live, contexts: {work}, animatesCloses});
  const later = [];
  const globals = {
    setTimeout: (run, ms) => (holdsTimers || ms === LEAVING_CHECK_MS ? later.push(run) : setTimeout(run, ms).unref()),
  };
  const background = loadBackground(firefox, {globals});
  await background.idle();
  await settle();
  const runLater = async () => {
    for (const run of later.splice(0)) await run();
  };
  return {firefox, background, later, runLater};
}

async function openWindow({firefox, background}, count) {
  const win = await firefox.browser.windows.create({url: "https://example.com/first"});
  const ids = [];
  for (let index = 0; index < count; index++) {
    const {id} = await firefox.browser.tabs.create({windowId: win.id, url: `https://example.com/${index}`});
    ids.push(id);
  }
  await background.request("tree.get", {windowId: win.id});
  await background.idle();
  return {windowId: win.id, ids};
}

test("closed tabs that have left the strip are forgotten, also when nothing moves afterwards", async () => {
  const h = await browserWith();
  const {ids} = await openWindow(h, 5);
  await h.firefox.browser.tabs.remove(ids);
  await settle();
  assert.equal(h.background.run("leavingTabs.size"), 5);
  assert.equal(h.later.length, 1, "one check for all of them");
  h.firefox.finishClosing();
  await h.runLater();
  assert.equal(h.background.run("leavingTabs.size"), 0);
  assert.equal(h.later.length, 0);
});

test("a closed tab that is still in the strip at the check stays known until it has left", async () => {
  const h = await browserWith({animatesCloses: true});
  const {ids} = await openWindow(h, 2);
  await h.firefox.closeAnimated([ids[0]]);
  await h.runLater();
  assert.equal(h.background.run("leavingTabs.size"), 1);
  assert.equal(h.later.length, 1, "checks again");
  h.firefox.finishClosing();
  await h.runLater();
  assert.equal(h.background.run("leavingTabs.size"), 0);
});

test("what closes with a window is noted only for the window that tabs are moving to", async () => {
  const h = await browserWith();
  const [from, to, other] = [await openWindow(h, 2), await openWindow(h, 2), await openWindow(h, 3)];
  const {move} = h.firefox.browser.tabs;
  let noted;
  h.firefox.browser.tabs.move = async (...args) => {
    const moved = await move(...args);
    if (!noted) {
      await h.firefox.browser.tabs.remove(h.firefox.windowTabs(other.windowId).map(item => item.id));
      noted = h.background.run("({windowId: closedDestination.windowId, closed: closedDestination.tabIds.size})");
    }
    return moved;
  };
  const {id} = (await h.background.request("tree.get", {windowId: from.windowId})).result.at(-1);
  const reply = await h.background.request("tab.move", {
    windowId: from.windowId,
    targetWindowId: to.windowId,
    tabIds: [id],
  });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual(structuredClone(noted), {windowId: to.windowId, closed: 0});
  assert.equal(h.background.run("closedDestination"), null);
});

test("a window without a context remembers only the tabs that closed last", async () => {
  const h = await browserWith();
  const limit = h.background.run("UNBOUND_CLOSED_LIMIT");
  const {windowId, ids} = await openWindow(h, limit + 50);
  const stable = await Promise.all(ids.map(async id => (await h.background.call("readTabNode", {id, windowId})).id));
  await h.firefox.browser.tabs.remove(ids);
  await settle();
  const closed = await h.background.run(`closedByUser(${windowId}).then(({times}) => [...times.keys()])`);
  assert.deepEqual([...closed], stable.slice(-limit));
});

test("a tab that closes again counts as closed last", async () => {
  const h = await browserWith();
  const limit = h.background.run("UNBOUND_CLOSED_LIMIT");
  const {windowId} = await openWindow(h, 1);
  const close = id => h.background.call("noteClosedByUser", windowId, id);
  await close("again");
  for (let index = 1; index < limit; index++) await close(`tab ${index}`);
  await close("again");
  await close("one more");
  const closed = await h.background.run(`closedByUser(${windowId}).then(({times}) => [...times.keys()])`);
  assert.equal(closed.length, limit);
  assert.deepEqual([...closed.slice(-2)], ["again", "one more"]);
});

test("a context's window remembers every saved tab that the user closed", async () => {
  const h = await browserWith({live: ["work"], saved: 260});
  assert.ok(h.background.run("UNBOUND_CLOSED_LIMIT") < 259);
  const [win] = [...h.firefox.windows.values()].filter(({contextId}) => contextId === "work");
  const [, ...others] = h.firefox.windowTabs(win.id);
  await h.firefox.browser.tabs.remove(others.map(item => item.id));
  await settle();
  const closed = structuredClone(h.firefox.windows.get(win.id).values.closedTabs);
  assert.deepEqual(closed.sort(), [...Array(259)].map((_, index) => `w${index + 2}`).sort());
});

test("a tab's cached metadata is kept once", async () => {
  const h = await browserWith();
  const {ids} = await openWindow(h, 1);
  assert.equal(h.background.run(`tabNodeCache.get(${ids[0]}).value === tabNodeCache.get(${ids[0]}).last`), true);
});

// What the background notes about a window is in the window's record (window-records.js), which goes when the window closes.

// Firefox reports each tab of a window that closes, and then the window.
async function closeWindow({firefox}, windowId) {
  await firefox.browser.tabs.remove(firefox.windowTabs(windowId).map(item => item.id));
  firefox.events.windows.onRemoved.fire(windowId);
  await settle();
}

const contextWindow = ({firefox}) => [...firefox.windows.values()].find(({contextId}) => contextId === "work").id;
const autoSave = ({background}, windowId) => background.run(`serialize(() => saveOpenContexts([${windowId}]))`);
// What is known by the window's ID: its record, and the collections that are not part of it.
const knownOf = ({background}, windowId) =>
  structuredClone(
    background.run(`({
      record: windowRecords.has(${windowId}),
      movedTabIds: movedTabIds.has(${windowId}),
      movedTabsRead: movedTabsRead.has(${windowId}),
      closedPlaces: closedPlaces.has(${windowId}),
      changedWindows: changedWindows.has(${windowId}),
      strays: strays.has(${windowId}),
      stillOpenNotices: stillOpenNotices.has(${windowId}),
      passedWindows: passedWindows.has(${windowId}),
      slowCloses: slowCloses.has(${windowId}),
      going: isGoing(${windowId}),
    })`),
  );
const NOTHING = {
  record: false,
  movedTabIds: false,
  movedTabsRead: false,
  closedPlaces: false,
  changedWindows: false,
  strays: false,
  stillOpenNotices: false,
  passedWindows: false,
  slowCloses: false,
  going: false,
};

test("what is noted about a window goes with its record when the window closes", async () => {
  const h = await browserWith({live: ["work"], saved: 3, holdsTimers: true});
  const windowId = contextWindow(h);
  const [, second, third] = h.firefox.windowTabs(windowId);
  await autoSave(h, windowId);
  await h.firefox.browser.tabs.group({tabIds: [second.id, third.id]});
  await autoSave(h, windowId);
  await h.firefox.browser.tabs.remove(third.id);
  await settle();
  await h.background.idle();
  const filled = h.background.run(
    `Object.entries(knownWindow(${windowId})).flatMap(([field, value]) => (value === undefined || value === false ? [] : [field]))`,
  );
  assert.deepEqual(
    [...filled].sort(),
    [
      "activeTabId",
      "closedInWindow",
      "droppableTabs",
      "groupTimes",
      "isGrouped",
      "isNew",
      "pageOrigin",
      "saved",
      "userClosedTabs",
    ],
    "the fields that the test fills",
  );
  await closeWindow(h, windowId);
  await h.background.idle();
  assert.deepEqual(knownOf(h, windowId), NOTHING);
  // The timers: the one that ends the time in which a window counts as new, and the auto-save.
  await h.runLater();
  await h.background.idle();
  assert.deepEqual(knownOf(h, windowId), NOTHING);
  assert.deepEqual([...h.background.run("[...windowRecords.keys()]")], [...h.firefox.windows.keys()]);
});

test("a record is made in one place and dropped in one place, by one listener", () => {
  const scripts = new Map(backgroundScripts().map(file => [file, source(file)]));
  const filesWith = pattern => [...scripts].flatMap(([file, text]) => (pattern.test(text) ? [file] : []));
  assert.deepEqual(filesWith(/windowRecords\.(set|delete|clear)\(/), ["window-records.js"]);
  assert.deepEqual(filesWith(/\bforgetWindow\(/), ["window-records.js", "auto-save.js"]);
  assert.equal(scripts.get("auto-save.js").match(/\bforgetWindow\(/g).length, 1);
  // A new listener that only forgets something about a closed window belongs in the record instead.
  const listeners = [...scripts].flatMap(([file, text]) =>
    Array(text.match(/windows\.onRemoved\.addListener\(/g)?.length ?? 0).fill(file),
  );
  assert.deepEqual(listeners, [
    // The closed tabs that Firefox may still have in the strip, by tab. The windows that had focus, latest first.
    "move.js",
    "move.js",
    // The places of the closed tabs, which windows are looked at in the order that they were noted in.
    "closed-places.js",
    // The record.
    "auto-save.js",
    // While the approval screen opens.
    "approval-screen.js",
    // The cached metadata of the window's tabs, by tab. The notice that a window stayed open, which a request takes.
    "background.js",
    "background.js",
  ]);
});

test("the order of the tabs is not noted for a window that closed before Firefox answered", async () => {
  const h = await browserWith({holdsTimers: true});
  const {windowId, ids} = await openWindow(h, 2);
  await closeWindow(h, windowId);
  assert.deepEqual(knownOf(h, windowId), NOTHING);
  // Firefox lists no tabs for a window that is gone.
  const {query} = h.firefox.browser.tabs;
  let asked = 0;
  h.firefox.browser.tabs.query = async (...args) => {
    if (args[0]?.windowId === windowId) asked++;
    return query(...args);
  };
  // What Firefox reported about the window before it closed, and the background gets to only now.
  h.firefox.events.tabs.onAttached.fire(ids[0], {newWindowId: windowId, newPosition: 0});
  await settle();
  await h.background.idle();
  assert.ok(asked > 0, "asked for the window's tabs");
  assert.deepEqual(knownOf(h, windowId), {...NOTHING, changedWindows: true});
  // The next auto-save takes the window out of those with a change.
  await h.runLater();
  await h.background.idle();
  assert.deepEqual(knownOf(h, windowId), NOTHING);
});

// What was under way when a window closed comes to the window again afterwards. It notes nothing then: Firefox reports a
// window that closes only once, so nothing would drop a record that is made after that, or an entry in one of the other
// collections (#579).

test("nothing is noted about a window that closes while an auto-save stores its context", async () => {
  const h = await browserWith({live: ["work"], saved: 3, holdsTimers: true});
  const windowId = contextWindow(h);
  await autoSave(h, windowId);
  await h.firefox.browser.tabs.create({windowId, url: "https://example.com/new"});
  const {local} = h.firefox.browser.storage;
  const {set} = local;
  let writes = 0;
  local.set = async values => {
    if (!writes++) await closeWindow(h, windowId);
    return set(values);
  };
  await autoSave(h, windowId);
  await h.background.idle();
  assert.equal(writes, 1, "the save stored the context");
  assert.deepEqual(knownOf(h, windowId), NOTHING);
});

test("nothing is noted about a window that closes while an auto-save reads another window's context", async () => {
  const h = await browserWith({live: ["work"], saved: 3, holdsTimers: true});
  const windowId = contextWindow(h);
  const options = {contextId: "work"};
  const {windowId: other} = h.firefox.openWindow([{url: "https://example.com/other", active: true}], options);
  const save = () => h.background.run(`serialize(() => saveOpenContexts([${windowId}, ${other}]))`);
  await save();
  const {sessions} = h.firefox.browser;
  const {getWindowValue} = sessions;
  let isClosed = false;
  sessions.getWindowValue = async (id, key) => {
    // The save has read the first window's context by now.
    if (!isClosed && id === other && key === "context") {
      isClosed = true;
      await closeWindow(h, windowId);
    }
    return getWindowValue(id, key);
  };
  await save();
  await h.background.idle();
  assert.ok(isClosed);
  // It is among the windows with a change until the next auto-save.
  assert.deepEqual({...knownOf(h, windowId), changedWindows: false}, NOTHING);
});

test("a window that closes while the window of another empty context is saved does not go on waiting for its tabs", async () => {
  const contexts = {first: {id: "first", name: "First", tabs: []}, second: {id: "second", name: "Second", tabs: []}};
  const firefox = createFirefox({contexts});
  const open = id => firefox.openWindow([{url: `https://example.com/${id}`, active: true}], {contextId: id}).windowId;
  const [first, second] = [open("first"), open("second")];
  const later = [];
  const background = loadBackground(firefox, {globals: {setTimeout: run => later.push(run)}});
  const h = {firefox, background};
  await background.idle();
  await settle();
  const {query} = firefox.browser.tabs;
  let isClosed = false;
  firefox.browser.tabs.query = async (...args) => {
    // The pass has listed both windows by now, and is reading the first one.
    if (!isClosed && args[0]?.windowId === first) {
      isClosed = true;
      await closeWindow(h, second);
    }
    return query(...args);
  };
  await background.run("serialize(() => saveReturnedContexts())");
  assert.ok(isClosed);
  // The wait of the first window ends, and its timers with it.
  for (let turn = 0; turn < 5; turn++) {
    for (const run of later.splice(0)) await run();
    await background.idle();
  }
  // While a window waits, every tab that closes has all the windows looked at again.
  assert.equal(background.run("hasReturningWindows()"), false);
  assert.deepEqual(knownOf(h, second), NOTHING);
});

// The fields of the window's record that something is noted in.
const notedIn = ({background}, windowId) => [
  ...background.run(
    `Object.entries(knownWindow(${windowId}) ?? {}).flatMap(([field, value]) => (value === undefined || value === false ? [] : [field]))`,
  ),
];

// The window closes at the next call to Firefox that `matches`, before Firefox answers it.
function closeAt(h, windowId, area, method, matches = () => true) {
  const target = h.firefox.browser[area];
  const call = target[method];
  const closing = {isClosed: false};
  target[method] = async (...args) => {
    if (!closing.isClosed && matches(...args)) {
      closing.isClosed = true;
      await closeWindow(h, windowId);
    }
    return call.apply(target, args);
  };
  return closing;
}

test("the tabs that an auto-save may drop are not noted for a window that closes while the save looks for a closed one", async () => {
  const h = await browserWith({live: ["work"], saved: 3, holdsTimers: true});
  const windowId = contextWindow(h);
  // A tab that only an auto-save has saved, and that the user closes.
  const added = await h.firefox.browser.tabs.create({windowId, url: "https://example.com/new"});
  await autoSave(h, windowId);
  await h.firefox.browser.tabs.remove(added.id);
  await settle();
  await h.background.idle();
  // The save asks for every open tab, as the closed one can be open in another window.
  const closing = closeAt(h, windowId, "tabs", "query", query => query.windowId === undefined);
  await autoSave(h, windowId);
  await h.background.idle();
  assert.ok(closing.isClosed);
  assert.deepEqual(notedIn(h, windowId), []);
  assert.deepEqual({...knownOf(h, windowId), changedWindows: false}, NOTHING);
});

test("the times of a window's groups are not read again for a window that closes while a save reads its groups", async () => {
  const h = await browserWith({live: ["work"], saved: 3, holdsTimers: true});
  const windowId = contextWindow(h);
  const [, second, third] = h.firefox.windowTabs(windowId);
  await autoSave(h, windowId);
  await h.firefox.browser.tabs.group({tabIds: [second.id, third.id]});
  await settle();
  await h.background.idle();
  const closing = closeAt(h, windowId, "tabGroups", "query", query => query.windowId === windowId);
  await autoSave(h, windowId);
  await h.background.idle();
  assert.ok(closing.isClosed);
  assert.deepEqual(notedIn(h, windowId), []);
  assert.deepEqual({...knownOf(h, windowId), changedWindows: false}, NOTHING);
});

test("a window that closes while another one is looked at for groups of a move that was cut off is not noted as looked at", async () => {
  const h = await browserWith({holdsTimers: true});
  const first = await openWindow(h, 1);
  const second = await openWindow(h, 1);
  assert.equal(h.background.run(`knownWindow(${first.windowId})?.isGrouped`), undefined, "not looked at yet");
  // The pass has listed both windows by now, and is reading the first one.
  const isFirst = (id, key) => id === first.windowId && key === "arrivingGroups";
  const closing = closeAt(h, second.windowId, "sessions", "getWindowValue", isFirst);
  await h.background.run("serialize(() => groupArrivedTabs())");
  assert.ok(closing.isClosed);
  assert.equal(h.background.run(`knownWindow(${first.windowId}).isGrouped`), true);
  assert.deepEqual(notedIn(h, second.windowId), []);
  assert.deepEqual(knownOf(h, second.windowId), NOTHING);
});

test("the notice that a window stayed open is not kept for a window that closes while its tabs are grouped again", async () => {
  const h = await browserWith({live: ["work"], saved: 3, holdsTimers: true});
  const windowId = contextWindow(h);
  const [, second, third] = h.firefox.windowTabs(windowId);
  await h.firefox.browser.tabs.group({tabIds: [second.id, third.id]});
  await settle();
  await h.background.idle();
  // A page asks whether to leave, and the user answers "Leave page" only after Context Tree has stopped waiting.
  h.firefox.browser.windows.remove = () => new Promise(() => {});
  const closing = closeAt(h, windowId, "tabs", "group");
  let reply;
  void h.background.request("context.park", {windowId}).then(parked => {
    reply = parked;
  });
  for (let turn = 0; !reply && turn < 50; turn++) {
    await settle();
    for (const run of h.later.splice(0)) await run();
  }
  assert.equal(reply?.code, "windowNotClosed");
  assert.ok(closing.isClosed);
  await h.background.idle();
  assert.deepEqual({...knownOf(h, windowId), changedWindows: false}, NOTHING);
});

test("the order of the tabs is not noted for a window that closes while its tree is read", async () => {
  const h = await browserWith({holdsTimers: true});
  const {windowId} = await openWindow(h, 2);
  // Firefox has answered for the window by now, and lists no tabs for it a moment later.
  const closing = closeAt(h, windowId, "tabs", "query", query => query.windowId === windowId);
  await h.background.request("tree.get", {windowId});
  await h.background.idle();
  assert.ok(closing.isClosed);
  assert.deepEqual(knownOf(h, windowId), NOTHING);
});

test("a tab that is reported to have left a window only after the window closed is not noted as moved from it", async () => {
  const h = await browserWith({holdsTimers: true});
  const {windowId} = await openWindow(h, 1);
  const {ids} = await openWindow(h, 1);
  await closeWindow(h, windowId);
  h.firefox.events.tabs.onDetached.fire(ids[0], {oldWindowId: windowId, oldPosition: 0});
  await settle();
  await h.background.idle();
  assert.deepEqual({...knownOf(h, windowId), changedWindows: false}, NOTHING);
});

test("the tabs that wait for a check of their place go with the check, also for a window that has closed", async () => {
  const h = await browserWith({holdsTimers: true});
  const {windowId, ids} = await openWindow(h, 3);
  // Something else is under way, so the check waits in the queue.
  void h.background.run("serialize(() => new Promise(resolve => { globalThis.goOn = resolve; }))");
  await h.firefox.browser.tabs.remove(ids[0]);
  assert.equal(h.background.run(`strays.has(${windowId})`), true, "a tab closed, so those below it wait");
  await closeWindow(h, windowId);
  h.background.run("goOn()");
  await h.background.idle();
  assert.deepEqual(knownOf(h, windowId), NOTHING);
  // A pinned tab whose parent is not pinned is found when the window has closed.
  h.background.run(`gatherStrays(${windowId}, {tabId: ${ids[1]}})`);
  assert.equal(h.background.run(`strays.has(${windowId})`), true);
  await h.background.idle();
  assert.deepEqual(knownOf(h, windowId), NOTHING);
});

test("only the windows that closed last are remembered as closed", async () => {
  const h = await browserWith({holdsTimers: true});
  const limit = h.background.run("CLOSED_WINDOW_LIMIT");
  const open = [...h.firefox.windows.keys()];
  const closed = [];
  for (let count = 0; count < limit + 50; count++) {
    const {windowId} = h.firefox.openWindow([{url: "https://example.com/", active: true}]);
    await h.firefox.browser.windows.remove(windowId);
    h.firefox.events.windows.onRemoved.fire(windowId);
    closed.push(windowId);
  }
  assert.deepEqual([...h.background.run("[...closedWindowIds]")], closed.slice(-limit));
  assert.equal(h.background.run(`hasClosed(${closed.at(-1)})`), true);
  assert.equal(h.background.run(`hasClosed(${closed[0]})`), false, "the first ones are forgotten");
  assert.deepEqual([...h.background.run("[...windowRecords.keys()]")], open);
  assert.equal(h.background.run(`windowRecord(${closed.at(-1)})`), undefined, "no record for a closed window");
  // A window that opens now gets one, like those that were open all along.
  const {windowId} = await openWindow(h, 1);
  assert.equal(h.background.run(`windowRecord(${windowId}) === knownWindow(${windowId})`), true);
  assert.equal(h.background.run(`Boolean(knownWindow(${windowId}))`), true);
});

// Every call to Firefox is a moment in which a window can close. What the background asks Firefox while it works:
const ASKED = {
  windows: ["getAll", "get", "create", "remove", "update"],
  tabs: ["query", "get", "create", "remove", "update", "move", "group", "ungroup"],
  tabGroups: ["query", "get", "update", "move"],
  sessions: [
    "getWindowValue",
    "setWindowValue",
    "removeWindowValue",
    "getTabValue",
    "setTabValue",
    "getRecentlyClosed",
  ],
  storage: ["get", "set"],
};
const SAVED = {
  work: {id: "work", name: "Work", tabs: [tab("a", null, {active: true}), tab("b"), tab("c")]},
  trip: {id: "trip", name: "Trip", tabs: [tab("t", null, {active: true}), tab("u")]},
  parked: {id: "parked", name: "Parked", tabs: [tab("p", null, {active: true})]},
};
const EMPTY = {work: {id: "work", name: "Work", tabs: []}, trip: {id: "trip", name: "Trip", tabs: []}};

// Does `act` while the window of the context "work" closes at call number `moment`: before Firefox answers it, or right
// `after` the answer, so that what follows meets the closed window first, as it does after a wait that is no call to
// Firefox. Returns what is left by the window's ID once the timers have run, and what is wrong with what is stored then
// and after the window came back. Null when `act` made fewer calls.
async function leftAfterClose(act, moment, after) {
  const contexts = structuredClone(act.isEmpty ? EMPTY : SAVED);
  // On a clock that the test moves, so that a save has another time than the one before it.
  const clock = createClock(Date.UTC(2026, 0, 1));
  const firefox = createFirefox({contexts, live: act.isEmpty ? [] : ["work", "trip"], clock});
  if (act.isEmpty) {
    for (const contextId of ["work", "trip"]) {
      firefox.openWindow([{url: `https://example.com/${contextId}`, active: true}], {contextId});
    }
  }
  firefox.openWindow([{url: "https://example.com/else", active: true}]);
  const later = [];
  const background = loadBackground(firefox, {globals: {setTimeout: run => later.push(run)}});
  const runLater = async () => {
    for (let turn = 0; turn < 6; turn++) {
      for (const run of later.splice(0)) await run();
      await background.idle();
      await settle();
    }
  };
  await background.idle();
  await settle();
  // The windows of empty contexts are saved by then, and no longer wait for their tabs.
  if (!act.isEmpty) await runLater();
  const windowOf = id => [...firefox.windows.values()].find(win => win.contextId === id).id;
  const h = {firefox, background, windowOf, windowId: windowOf("work")};
  const prepared = await act.prepare?.(h);
  await settle();
  await background.idle();
  let calls = 0;
  let at = null;
  let isActing = true;
  let isClosed = false;
  const close = async () => {
    isClosed = firefox.windows.has(h.windowId);
    await closeWindow(h, h.windowId);
  };
  for (const [name, methods] of Object.entries(ASKED)) {
    const area = name === "storage" ? firefox.browser.storage.local : firefox.browser[name];
    for (const asked of methods) {
      const call = area[asked];
      area[asked] = async (...args) => {
        const isNow = isActing && !at && calls++ === moment;
        if (isNow) at = `${name}.${asked}`;
        if (isNow && !after) await close();
        // The simulated browser reports no window that the background closes: a real one does.
        const closing = name === "windows" && asked === "remove" ? firefox.windowTabs(args[0]) : [];
        try {
          return await call.apply(area, args);
        } finally {
          for (const {id} of closing)
            firefox.events.tabs.onRemoved.fire(id, {windowId: args[0], isWindowClosing: true});
          if (closing.length) firefox.events.windows.onRemoved.fire(args[0]);
          if (isNow && after) await close();
        }
      };
    }
  }
  clock.advance(3600000);
  await act.run(h, prepared);
  await background.idle();
  isActing = false;
  if (!at) return null;
  // The auto-save that takes the window out of those with a change, and the waits of the windows of empty contexts.
  clock.advance(3600000);
  await runLater();
  const left = [
    ...notedIn(h, h.windowId).map(field => `record.${field}`),
    ...Object.entries(knownOf(h, h.windowId)).flatMap(([name, isKept]) => (isKept ? [name] : [])),
    ...(background.run("hasReturningWindows()") ? ["a window waits"] : []),
  ];
  // What is stored. A save gives a context the name of its current window with the time of that save, so that the name
  // counts. A save that went on without the window would keep the name with the time from before.
  const stale = () =>
    Object.values(savedContexts(firefox.storage)).flatMap(({id, savedAt, window}) =>
      window && window.savedAt !== savedAt ? [`${id} has a window name that no longer counts`] : [],
    );
  const stored = stale();
  // The window comes back, as with Reopen Closed Window, and everything is saved again. It is its context's current window
  // when the context has one of its names: the act was refused, or it saved the context with the window.
  if (isClosed) {
    clock.advance(3600000);
    await firefox.browser.sessions.restore(`closed-window-${h.windowId}`);
    await settle();
    await runLater();
    clock.advance(3600000);
    background.run(`for (const id of [${[...firefox.windows.keys()]}]) noteWindowChange(id)`);
    await background.run(`serialize(() => saveChangedWindows(Infinity)).catch(reportUnlessGone("the test"))`);
    await runLater();
    const back = [...firefox.windows.values()].at(-1);
    const {window} = savedContexts(firefox.storage)[back.contextId];
    const hasItsName = Boolean(window) && back.values.contextWindow?.includes(window.name) === true;
    const isCurrent = background.run(`savedWindow(${back.id})?.isCurrent`) === true;
    stored.push(...stale().map(problem => `${problem}, after the window came back`));
    if (hasItsName && !isCurrent) stored.push("the window came back as an older one, though its context has its name");
  }
  return {
    at,
    left,
    stored,
    reported: [...background.run("reportedErrors.map(({where, error}) => where + ': ' + error)")],
  };
}

// Where the background calls a function by itself, it goes on after a window that is gone, as here.
const CLOSINGS = {
  "an auto-save": {
    prepare: async h => {
      await h.firefox.browser.tabs.create({windowId: h.windowId, url: "https://example.com/new"});
      h.background.run(`for (const id of [${[...h.firefox.windows.keys()]}]) noteWindowChange(id)`);
    },
    run: h => h.background.run("serialize(() => saveChangedWindows(Infinity))"),
  },
  "a save of the windows of empty contexts": {
    isEmpty: true,
    run: h => h.background.run(`serialize(() => saveReturnedContexts()).catch(reportUnlessGone("the test"))`),
  },
  // For windows that have come back, one of them with such groups.
  "a look for the groups of a move that was cut off": {
    prepare: async h => {
      const arriving = {groups: [{id: "g", title: "Group", color: "blue"}], tabs: {a: "g"}, there: []};
      await h.firefox.browser.sessions.setWindowValue(h.windowId, "arrivingGroups", arriving);
      h.background.run("for (const record of windowRecords.values()) record.isGrouped = false");
    },
    run: h => h.background.run(`serialize(() => groupArrivedTabs()).catch(reportUnlessGone("the test"))`),
  },
  "a save by the user": {run: h => h.background.request("context.save", {windowId: h.windowId})},
  parking: {run: h => h.background.request("context.park", {windowId: h.windowId})},
  Switch: {run: h => h.background.request("context.switch", {windowId: h.windowId, contextId: "parked"})},
  "a move out of it": {
    run: h => h.background.request("tab.move", {windowId: h.windowId, contextId: "trip", tabIds: ["b"]}),
  },
  "a move of grouped tabs to it": {
    prepare: h => h.firefox.browser.tabs.group({tabIds: h.firefox.windowTabs(h.windowOf("trip")).map(item => item.id)}),
    run: h => h.background.request("tab.move", {windowId: h.windowOf("trip"), contextId: "work", tabIds: ["t", "u"]}),
  },
  "a save after its group got a name": {
    prepare: async h => {
      await h.background.run(`serialize(() => saveOpenContexts([${h.windowId}]))`);
      const [, ...others] = h.firefox.windowTabs(h.windowId);
      const groupId = await h.firefox.browser.tabs.group({tabIds: others.map(item => item.id)});
      await h.firefox.browser.tabGroups.update(groupId, {title: "Named"});
      h.background.run(`noteWindowChange(${h.windowId})`);
    },
    run: h => h.background.run("serialize(() => saveChangedWindows(Infinity))"),
  },
};
for (const [name, act] of Object.entries(CLOSINGS)) {
  test(`a window that closes at any moment of ${name} leaves nothing behind, no report, and no context whose window name no longer counts`, async () => {
    for (const after of [false, true]) {
      let moments = 0;
      for (let moment = 0; ; moment++) {
        const closed = await leftAfterClose(act, moment, after);
        if (!closed) break;
        moments++;
        const when = `${after ? "after" : "at"} call ${moment}, ${closed.at}`;
        assert.deepEqual(closed.left, [], when);
        assert.deepEqual(closed.reported, [], when);
        assert.deepEqual(closed.stored, [], when);
        assert.ok(moment < 300);
      }
      assert.ok(moments >= 3, `${moments} moments`);
    }
  });
}
