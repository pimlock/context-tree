"use strict";

// errors.js: the background goes on when a tab, window or group has just closed, and reports every other error that it
// did not expect, to the console and to a short list in memory that error.list returns.

const assert = require("node:assert/strict");
const {test} = require("node:test");
const vm = require("node:vm");
const {createFirefox, loadBackground, settle, source, backgroundScripts, tab} = require("./helpers/firefox");

// Every message that counts as "it is gone", with where the browser's code has it. Firefox: tag FIREFOX_163_0b2_RELEASE
// of github.com/mozilla-firefox/firefox, the build that the end-to-end checks run. Chromium: main at 27f0a221 of
// github.com/chromium/chromium.
const GONE = [
  // tabTracker.getTab and TabManager.get, browser/components/extensions/parent/ext-browser.js; also ext-tabs.js and
  // getTabParams in ext-sessions.js. chrome/compat.js gives Chrome's session values the same message (ensureTab).
  "Invalid tab ID: 12",
  // WindowTrackerBase.getWindow, toolkit/components/extensions/parent/ext-tabs-base.js; also ext-windows.js and
  // ext-tabs.js. chrome/compat.js: ensureWindow.
  "Invalid window ID: 7",
  // tabGroups.get, browser/components/extensions/parent/ext-tabGroups.js, and tabs.group in ext-tabs.js.
  "No group with id: 1797904000000012",
  // ERROR_NO_RECEIVERS, toolkit/components/extensions/ExtensionParent.sys.mjs: runtime.sendMessage when no page of the
  // extension listens. Chromium has the same text: kReceivingEndDoesntExistError,
  // extensions/browser/api/messaging/extension_message_port.cc.
  "Could not establish connection. Receiving end does not exist.",
  // sessions.restore, forgetClosedTab and forgetClosedWindow for an entry that Firefox no longer lists,
  // browser/components/extensions/parent/ext-sessions.js.
  "Could not restore object using sessionId 31.",
  "Could not find closed tab using sessionId 31.",
  "Could not find closed window using sessionId 31.",
  // contextualIdentities.remove for a container that the user removed,
  // toolkit/components/extensions/parent/ext-contextualIdentities.js.
  "Invalid contextual identity: firefox-container-12",
  // normalizeError, toolkit/components/extensions/ExtensionCommon.sys.mjs: what an extension gets when Firefox's own code
  // throws. Firefox 163.0b2 does for tabs.get in tabs.onDetached and tabs.onAttached while windows.create({tabId}) moves
  // the tab, and logs: can't access property "convert", tabManager.get(...) is undefined (ext-tabs.js:987).
  "An unexpected error occurred",
  // kTabNotFoundError, extensions/browser/api/constants.h.
  "No tab with id: 12.",
  // kWindowNotFoundError and kTabStripNotEditableError, chrome/browser/extensions/extension_tab_util.h.
  "No window with id: 7.",
  "Tabs cannot be edited right now (user may be dragging a tab).",
  // kGroupNotFoundError, chrome/browser/extensions/extension_tab_util.cc.
  "No group with id: 12.",
  // kInvalidSessionIdError, chrome/browser/extensions/api/sessions/sessions_api.cc: sessions.restore for an entry that
  // Chrome no longer lists (missing_entry in RestoreLocalSession).
  'Invalid session id: "31".',
];

const OTHER = [
  "Cannot read properties of undefined (reading 'windowId')",
  "An unexpected error occurred.",
  "QuotaExceededError",
  // A message that only looks like one of them is reported.
  "Invalid tab ID: undefined",
  "Invalid tab ID: 12 and more",
  "The tab said: Invalid tab ID: 12",
  "Invalid window ID: NaN",
  "No group with id: abc",
  "Could not establish connection.",
  "Session not found",
  "Invalid sessionId: abc.",
  "Tab no longer exists.",
  "",
];

function background() {
  const firefox = createFirefox({contexts: {one: {id: "one", name: "One", tabs: [tab("a")]}}, live: ["one"]});
  return {firefox, ...loadBackground(firefox)};
}

test("errors.js loads first, so every background script can report", () => {
  assert.equal(backgroundScripts()[0], "errors.js");
});

test("only the messages that Firefox and Chrome have for something that is gone count as gone", () => {
  const {call, run} = background();
  for (const message of GONE) assert.equal(call("isGoneError", {message}), true, message);
  for (const message of OTHER) assert.equal(call("isGoneError", {message}), false, message);
  assert.equal(run("isGoneError(new TypeError('Invalid tab ID: 12'))"), true, "the message decides, as for Firefox's");
  for (const value of ["undefined", "null", "'Invalid tab ID: 12'", "{}", "{message: 12}"]) {
    assert.equal(run(`isGoneError(${value})`), false, value);
  }
  // A new pattern in errors.js needs a message with its source in the list above.
  for (const pattern of run("GONE_ERRORS.map(pattern => pattern.source)")) {
    assert.ok(
      GONE.some(message => new RegExp(pattern).test(message)),
      `no message here for /${pattern}/`,
    );
  }
});

test("reportUnlessGone goes on with the given value, and reports only what is not about something gone", async () => {
  const {run, request, expectReports} = background();
  expectReports("after: TypeError: broken", "text: plain text", "object: from an object");
  const results = await run(`Promise.all([
    Promise.reject(new Error("Invalid tab ID: 12")).catch(reportUnlessGone("gone")),
    Promise.reject(new Error("Invalid window ID: 7")).catch(reportUnlessGone("gone", null)),
    Promise.reject(new TypeError("broken")).catch(reportUnlessGone("after")),
    Promise.reject(new TypeError("broken")).catch(reportUnlessGone("after", [])),
    Promise.reject("plain text").catch(reportUnlessGone("text", false)),
    Promise.reject({message: "from an object"}).catch(reportUnlessGone("object", 0)),
    Promise.resolve("kept").catch(reportUnlessGone("never", "replaced")),
  ])`);
  assert.deepEqual(structuredClone(results), [undefined, null, undefined, [], false, 0, "kept"]);
  const reply = await request("error.list");
  assert.equal(reply.ok, true);
  assert.equal(reply.result.total, 4);
  assert.deepEqual(
    reply.result.errors.map(({where, error}) => [where, error]),
    [
      ["after", "TypeError: broken"],
      ["after", "TypeError: broken"],
      ["text", "plain text"],
      ["object", "from an object"],
    ],
  );
  assert.match(reply.result.errors[0].stack, /TypeError: broken/);
  assert.equal(reply.result.errors[2].stack, null);
});

test("a report goes to the console with its place, and the list keeps only the newest 50", async () => {
  const lines = [];
  const firefox = createFirefox();
  const {run, request, expectReports} = loadBackground(firefox, {
    globals: {console: {...console, error: (...args) => lines.push(args)}},
  });
  expectReports(/^job \d+: Error: failed \d+$/);
  run(`for (let index = 1; index <= 60; index++) reportError("job " + index, new Error("failed " + index))`);
  assert.equal(lines.length, 60);
  assert.equal(lines[0][0], "Context Tree: job 1:");
  assert.equal(lines[0][1].message, "failed 1");
  const {result} = await request("error.list");
  assert.equal(result.total, 60);
  assert.deepEqual(
    result.errors.map(({where}) => where),
    Array.from({length: 50}, (_, index) => `job ${index + 11}`),
  );
});

test("nothing of a report is stored, and tools cannot ask for the list", async () => {
  const {firefox, run, request, expectReports} = background();
  expectReports("save: Error: https://example.com/secret");
  const before = JSON.stringify(firefox.storage);
  run(`reportError("save", new Error("https://example.com/secret"))`);
  assert.equal((await request("error.list")).result.total, 1);
  assert.equal(JSON.stringify(firefox.storage), before);
  assert.equal(JSON.stringify(firefox.storage).includes("secret"), false);
  assert.equal(run("Object.keys(API_SCHEMA.methods).some(method => /error/i.test(method))"), false);
  assert.doesNotMatch(source("review-access.js") + source("action-access.js") + source("api-v3.js"), /reportedErrors/);
});

test("the queue runs the next job after one that failed, and the failure goes to whoever queued it (serialize)", async () => {
  const {run, request} = background();
  const failed = run(`serialize(() => { throw new TypeError("job failed"); })`);
  const next = run(`serialize(() => "next ran")`);
  await assert.rejects(failed, /job failed/);
  assert.equal(await next, "next ran");
  assert.equal((await request("context.list")).ok, true);
  assert.equal((await request("error.list")).result.total, 0);
});

test("a tab that closes before its listener's job runs is not reported", async () => {
  const {firefox, request, idle} = background();
  const windowId = [...firefox.windows.keys()][0];
  const created = await firefox.browser.tabs.create({windowId, url: "https://example.com/new"});
  firefox.events.tabs.onCreated.fire(created);
  await firefox.browser.tabs.remove(created.id);
  await idle();
  await settle();
  assert.deepEqual((await request("error.list")).result, {total: 0, errors: []});
});

test("a failure in a listener's job that is not about a closed tab is reported (tabs.onCreated)", async () => {
  const {firefox, request, idle, expectReports} = background();
  expectReports("tabs.onCreated: TypeError: current is undefined");
  const windowId = [...firefox.windows.keys()][0];
  const created = await firefox.browser.tabs.create({windowId, url: "https://example.com/new"});
  // As a bug in the background's own code would fail.
  const {get} = firefox.browser.tabs;
  firefox.browser.tabs.get = async () => {
    firefox.browser.tabs.get = get;
    throw new TypeError("current is undefined");
  };
  firefox.events.tabs.onCreated.fire(created);
  await idle();
  await settle();
  const {result} = await request("error.list");
  assert.equal(result.total, 1);
  assert.deepEqual(
    result.errors.map(({where, error}) => [where, error]),
    [["tabs.onCreated", "TypeError: current is undefined"]],
  );
  // The queue went on, and so does the extension.
  assert.equal((await request("tree.get", {windowId})).ok, true);
});

test("Firefox can answer a script's first question before the scripts after it have loaded", async () => {
  const firefox = createFirefox({
    contexts: {one: {id: "one", name: "One", tabs: [tab("a", null, {active: true}), tab("b"), tab("c", "b")]}},
    live: ["one"],
  });
  const [windowId] = firefox.windows.keys();
  const [, second, third] = firefox.windowTabs(windowId);
  await firefox.browser.tabs.group({tabIds: [second.id, third.id]});
  // In Firefox each script of the background page loads by itself, and answers arrive in between.
  const [first, ...rest] = backgroundScripts();
  const background = loadBackground(firefox, {files: [first]});
  for (const file of rest) {
    await settle();
    vm.runInContext(source(file), background.sandbox, {filename: file});
    if (file !== "closed-places.js") continue;
    await settle();
    assert.equal(background.run(`closedPlaces.get(${windowId}).open.length`), 3, "the order of the tabs is noted");
  }
  await background.idle();
  await settle();
  assert.deepEqual((await background.request("error.list")).result, {total: 0, errors: []});
});
