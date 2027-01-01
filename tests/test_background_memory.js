"use strict";

// The background page lives as long as Firefox does, so what it notes about closed tabs must not add up (#471).

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {backgroundScripts, createFirefox, loadBackground, settle, source, tab} = require("./helpers/firefox");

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

// Known, and not fixed: what was under way when a window closed can note something about the window afterwards, which makes
// a record for it again, or an entry in one of the other collections. Nothing drops these, as Firefox reports a window
// that closes only once.

test("nothing is noted about a window that closes while an auto-save stores its context", {
  todo: "the save goes on to read the window's lists of moved and closed tabs",
}, async () => {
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

test("nothing is noted about a window that closes while an auto-save reads another window's context", {
  todo: "the save still looks at the window, which marks it as new and decides whether it is the current one",
}, async () => {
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

test("a window that closes while the window of another empty context is saved does not go on waiting for its tabs", {
  todo: "the pass over the windows comes to the closed one and starts its wait, which nothing ends",
}, async () => {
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
