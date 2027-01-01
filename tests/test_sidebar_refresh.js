"use strict";

// Which events make a window's sidebar read its tree again. All sidebars share the background's queue, so a refresh in
// each window makes the one that the user works in wait for the others.

const assert = require("node:assert/strict");
const {test} = require("node:test");
const vm = require("node:vm");
const {FakeEvent, settle, source} = require("./helpers/firefox");
const {pageContext} = require("./helpers/i18n");

const OWN = 1;
const OTHER = 2;
// The context store's keys: the list of saved contexts, and one key for each.
const INDEX = "contextIndex.v1";
const keyOf = id => `context.v1.${id}`;
const index = (...ids) => ({schema: 1, ids});
const context = (id, name = id) => ({id, name, savedAt: "2026-12-01T00:00:00Z", tabs: [{id: `${id}-tab`}]});

function eventSource() {
  const events = {};
  return new Proxy(events, {
    get: (target, name) => {
      if (typeof name !== "string" || !name.startsWith("on")) return target[name];
      target[name] ??= new FakeEvent();
      return target[name];
    },
  });
}

async function sidebar({focused = false, contextId = "own"} = {}) {
  const element = () => ({
    dataset: {},
    classList: {toggle() {}},
    setAttribute() {},
    addEventListener() {},
    insertBefore() {},
  });
  const browser = {
    tabs: eventSource(),
    tabGroups: eventSource(),
    contextualIdentities: {query: async () => []},
    storage: Object.assign(eventSource(), {local: {get: async () => ({})}}),
    runtime: eventSource(),
    windows: Object.assign(eventSource(), {WINDOW_ID_NONE: -1, getCurrent: async () => ({id: OWN, focused})}),
  };
  const timers = [];
  const sandbox = pageContext({
    document: {getElementById: element, addEventListener() {}},
    browser,
    window: {addEventListener() {}},
    setInterval() {},
    setTimeout: run => timers.push(run),
    clearTimeout: timer => {
      if (timer) timers[timer - 1] = null;
    },
    BroadcastChannel: class {},
  });
  const run = code => vm.runInContext(code, sandbox);
  for (const file of [
    "shortcuts.js",
    "keep-keyboard.js",
    "status-line.js",
    "page-notice.js",
    "container-marks.js",
    "split-view.js",
    "appearance-preferences.js",
  ]) {
    run(source(file));
  }
  run(source("sidebar.js"));
  let rendered = 0;
  sandbox.countRender = () => rendered++;
  run("render = async () => { countRender(); }; showLostContainers = async () => {}; updateActiveRows = () => {};");
  run("renderTree = () => {}; showContainers = () => {};");
  await settle();
  sandbox.contextId = contextId;
  run("savedContextId = contextId");
  // Runs what waits, and returns how often the sidebar was refreshed since the last call.
  const refreshes = () => {
    for (const timer of timers.splice(0)) timer?.();
    const count = rendered;
    rendered = 0;
    return count;
  };
  assert.equal(refreshes(), 1, "the first tree");
  return {
    refreshes,
    tabs: browser.tabs,
    windows: browser.windows,
    store: changes => browser.storage.onChanged.fire(changes, "local"),
  };
}

const elsewhere = {
  "a tab closes": ({tabs}) => tabs.onRemoved.fire(20, {windowId: OTHER, isWindowClosing: false}),
  "a tab moves between two others": ({tabs}) => {
    tabs.onDetached.fire(20, {oldWindowId: OTHER, oldPosition: 0});
    tabs.onAttached.fire(20, {newWindowId: 3, newPosition: 0});
  },
  "a window closes": ({windows}) => windows.onRemoved.fire(OTHER),
  "the closed tabs' parents are stored": ({store}) => store({"closedTabParents.v1": {newValue: []}}),
  "a window gets the focus": ({store}) => store({"contextUsage.v1": {oldValue: {}, newValue: {other: 1}}}),
  "a branch closes": ({store}) => store({"branchUndo.v1": {newValue: {}}}),
  "a tab of a group closes": ({store}) => store({"closedGroups.v1": {newValue: []}}),
  "a context without pages is saved": ({store}) => store({"emptiedContexts.v1": {newValue: []}}),
  "another context is saved": ({store}) =>
    store({[keyOf("other")]: {oldValue: context("other"), newValue: context("other", "Renamed")}}),
  "another context is created": ({store}) =>
    store({
      [INDEX]: {oldValue: index("own"), newValue: index("own", "other")},
      [keyOf("other")]: {newValue: context("other")},
    }),
  "another context is deleted": ({store}) => {
    store({[INDEX]: {oldValue: index("own", "other"), newValue: {...index("own"), removed: ["other"]}}});
    store({[keyOf("other")]: {oldValue: context("other")}});
  },
};

for (const [name, happen] of Object.entries(elsewhere)) {
  test(`a window without the focus waits for it when ${name} in another window`, async () => {
    const page = await sidebar();
    happen(page);
    assert.equal(page.refreshes(), 0, "it would hold up the window that the user works in");
    page.windows.onFocusChanged.fire(OTHER);
    assert.equal(page.refreshes(), 0);
    page.windows.onFocusChanged.fire(OWN);
    assert.equal(page.refreshes(), 1, "it shows how many tabs the other contexts have");
    page.windows.onFocusChanged.fire(-1);
    page.windows.onFocusChanged.fire(OWN);
    assert.equal(page.refreshes(), 0, "nothing happened since");
  });

  test(`the window with the focus refreshes at once when ${name} in another window`, async () => {
    const page = await sidebar({focused: true});
    happen(page);
    assert.equal(page.refreshes(), 1);
  });
}

test("a window without the focus refreshes at once when its own tabs close, come or go", async () => {
  const page = await sidebar();
  page.tabs.onRemoved.fire(10, {windowId: OWN, isWindowClosing: false});
  assert.equal(page.refreshes(), 1);
  page.tabs.onAttached.fire(20, {newWindowId: OWN, newPosition: 0});
  assert.equal(page.refreshes(), 1);
  page.tabs.onDetached.fire(20, {oldWindowId: OWN, oldPosition: 0});
  assert.equal(page.refreshes(), 1);
});

test("a window without the focus refreshes at once when its own context or another setting changes", async () => {
  const page = await sidebar();
  const saved = own => ({[keyOf("own")]: {oldValue: context("own"), ...(own && {newValue: own})}});
  page.store(saved(context("own", "Renamed")));
  assert.equal(page.refreshes(), 1, "renamed");
  page.store(saved({...context("own"), window: {name: "of another window"}}));
  assert.equal(page.refreshes(), 1, "saved in another window, so that this one is older");
  page.store(saved(null));
  assert.equal(page.refreshes(), 1, "deleted");
  page.store(saved(context("own")));
  assert.equal(page.refreshes(), 0, "stored again as it was, which Firefox reports too");
  page.store({"tabGroupNotes.v1": {newValue: []}});
  assert.equal(page.refreshes(), 1, "a note of a group");
});

test("an unnamed window refreshes when contexts change, as one of them can be its own now", async () => {
  const page = await sidebar({contextId: null});
  page.store({[INDEX]: {oldValue: index(), newValue: index("other")}, [keyOf("other")]: {newValue: context("other")}});
  assert.equal(page.refreshes(), 1);
  page.store({[keyOf("other")]: {oldValue: context("other"), newValue: context("other", "Renamed")}});
  assert.equal(page.refreshes(), 1);
  page.store({"contextUsage.v1": {oldValue: {}, newValue: {other: 1}}});
  assert.equal(page.refreshes(), 1);
});

test("a refresh for the window's own tabs covers what happened in other windows", async () => {
  const page = await sidebar();
  page.tabs.onRemoved.fire(20, {windowId: OTHER, isWindowClosing: false});
  page.tabs.onRemoved.fire(10, {windowId: OWN, isWindowClosing: false});
  assert.equal(page.refreshes(), 1);
  page.windows.onFocusChanged.fire(OWN);
  assert.equal(page.refreshes(), 0);
});
