"use strict";

// The table of the internal API (METHODS in background.js): only the names in it are methods, a request goes to what the
// name stands for when it arrives, and the page gets what that returns or throws. The methods themselves have their
// tests elsewhere; tests/typecheck/test_check.mjs holds the table to the declarations.
const assert = require("node:assert/strict");
const {test} = require("node:test");
const {createFirefox, loadBackground, settle, tab} = require("./helpers/firefox");

async function setup() {
  const firefox = createFirefox({live: ["a"], contexts: {a: {id: "a", name: "A", tabs: [tab("one")]}}});
  const background = loadBackground(firefox);
  await background.idle();
  await settle();
  const [windowId] = firefox.windows.keys();
  return {firefox, background, windowId};
}

const UNKNOWN = {ok: false, error: "Unknown method.", code: "unknownMethod", params: []};

test("only the names in the table are methods, not what every object has, and not a list with a name", async () => {
  const {firefox, background, windowId} = await setup();
  for (const method of ["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf", "", "tab", "tab.fold "]) {
    assert.deepEqual(await background.request(method, {windowId}), UNKNOWN, method);
  }
  const params = {windowId, tabId: "one", folded: true};
  for (const method of [["tab.fold"], {toString: () => "tab.fold"}, 1, null, true]) {
    background.sandbox.__request = {v: 1, method, params};
    const reply = await background.run("request(__request)");
    assert.deepEqual(JSON.parse(JSON.stringify(reply)), UNKNOWN, JSON.stringify(method));
  }
  const [{id}] = firefox.windowTabs(windowId);
  assert.notEqual(firefox.tabs.get(id).metadata?.folded, true);
  assert.deepEqual(await background.request("tab.fold", params), {ok: true, result: {}});
  assert.equal(firefox.tabs.get(id).metadata.folded, true);
});

test("the version is checked before the name", async () => {
  const {background} = await setup();
  for (const request of [{method: "tab.explode"}, {v: 2, method: "tab.explode"}, {v: "1", method: "window.list"}, {}]) {
    background.sandbox.__request = request;
    assert.equal((await background.run("request(__request)")).code, "apiVersion", JSON.stringify(request));
  }
});

test("a request goes to the function that has the name when it arrives", async () => {
  const {background, windowId} = await setup();
  // As the scenarios do that hold a reply back (tests/e2e/scenarios/palette-early-typing.mjs).
  background.run(`
    var calls = [];
    for (const name of ["paletteTabs", "takeLostContainers", "closeTabs"]) {
      const real = globalThis[name];
      globalThis[name] = (...args) => (calls.push(name), real(...args));
    }
  `);
  assert.equal((await background.request("palette.tabs", {windowId})).result.length, 1);
  assert.deepEqual(await background.request("container.lost", {windowId}), {ok: true, result: {tabs: 0}});
  assert.equal((await background.request("tab.close", {windowId, tabIds: []})).result.closed, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(background.run("calls"))), [
    "paletteTabs",
    "takeLostContainers",
    "closeTabs",
  ]);
});

test("without parameters a method gets none, and one that needs a window says which is wrong", async () => {
  const {background} = await setup();
  background.sandbox.__request = {v: 1, method: "window.list"};
  assert.equal((await background.run("request(__request)")).result.length, 1);
  background.sandbox.__request = {v: 1, method: "palette.usage"};
  assert.deepEqual(JSON.parse(JSON.stringify(await background.run("request(__request)"))), {ok: true, result: {}});
  background.sandbox.__request = {v: 1, method: "tab.note.get", params: {tabId: "one"}};
  assert.equal((await background.run("request(__request)")).code, "contextOrWindow");
  background.sandbox.__request = {v: 1, method: "tab.name.set", params: {tabId: "one", name: "x"}};
  assert.equal((await background.run("request(__request)")).code, "contextOrWindow");
});
