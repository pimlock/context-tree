"use strict";

// The background page lives as long as Firefox does, so what it notes about closed tabs must not add up (#471).

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {createFirefox, loadBackground, settle, tab} = require("./helpers/firefox");

const LEAVING_CHECK_MS = 10000;

// The later checks run when the test says so.
async function browserWith({live = [], animatesCloses, saved = 2} = {}) {
  const tabs = [...Array(saved)].map((_, index) => tab(`w${index + 1}`, null, {active: index === 0}));
  const work = {id: "work", name: "Work", tabs};
  const firefox = createFirefox({live, contexts: {work}, animatesCloses});
  const later = [];
  const globals = {
    setTimeout: (run, ms) => (ms === LEAVING_CHECK_MS ? later.push(run) : setTimeout(run, ms).unref()),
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
