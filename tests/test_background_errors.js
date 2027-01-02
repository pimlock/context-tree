"use strict";

// errors.js: the background goes on when a tab, window or group has just closed, and reports every other error that it
// did not expect, to the console and to a short list in memory that error.list returns.

const assert = require("node:assert/strict");
const {test} = require("node:test");
const vm = require("node:vm");
const {createFirefox, loadBackground, settle, source, backgroundScripts, tab} = require("./helpers/firefox");
const {connectHost, fakePort, ticketId} = require("./helpers/native");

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
  // ExtensionFunction::PreRunValidation, extensions/browser/extension_function.cc: what Chrome answers every call of an
  // extension once it is quitting (ExtensionsBrowserClient::IsShuttingDown), instead of running the call.
  "The browser is shutting down.",
];

const OTHER = [
  "Cannot read properties of undefined (reading 'windowId')",
  // What Firefox answers when its own code fails: normalizeError in toolkit/components/extensions/ExtensionCommon.sys.mjs,
  // and normalizeStorageError in ExtensionStorageIDB.sys.mjs for a storage.local that is broken.
  "An unexpected error occurred",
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
  "The browser is shutting down",
  "Error: The browser is shutting down.",
  "The browser is shutting down. Try again later.",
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
  run(`for (let index = 1; index <= 60; index++) reportFailure("job " + index, new Error("failed " + index))`);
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
  const {firefox, run, request, expectReports, idle} = background();
  expectReports("save: Error: https://example.com/secret");
  // The start has stored the contexts under their own keys by then.
  await idle();
  const before = JSON.stringify(firefox.storage);
  run(`reportFailure("save", new Error("https://example.com/secret"))`);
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

// What the worker did at sessions.onChanged as Chromium 156 quit, and had in its console with Chrome's answer (#571).
const AT_QUIT = [
  "sessions.onChanged: the approval screen",
  "placeReopened: group arrived tabs",
  "placeReopened: regroup reopened tabs",
];

// Fires sessions.onChanged while the browser answers every call about windows, tabs, sessions and groups with `message`,
// as Chrome does with its own once it is quitting: its windows close one by one, and the worker still gets the events.
async function reportsAfterSessionsChanged(message, expect = () => {}) {
  const h = background();
  const {firefox} = h;
  // The record of a closed group, so that the check for reopened tabs asks for the open ones.
  firefox.storage["closedGroups.v1"] = [{group: {id: 12, title: "Read"}, tabIds: ["gone"], open: false}];
  await h.idle();
  await settle();
  expect(h);
  const restore = [];
  for (const name of ["windows", "tabs", "sessions", "tabGroups"]) {
    const area = firefox.browser[name];
    for (const [method, call] of Object.entries(area)) {
      if (typeof call !== "function") continue;
      restore.push(() => (area[method] = call));
      area[method] = async () => {
        throw new Error(message);
      };
    }
  }
  firefox.events.sessions.onChanged.fire();
  await h.idle();
  await settle();
  for (const put of restore) put();
  return [...h.run("reportedErrors.map(({where}) => where)")];
}

test("nothing is reported while Chrome quits, where the same calls are reported when they fail in another way", async () => {
  assert.deepEqual(await reportsAfterSessionsChanged("The browser is shutting down."), []);
  const other = "Chrome failed in another way";
  const reported = await reportsAfterSessionsChanged(other, ({expectReports, allowReports}) => {
    expectReports(...AT_QUIT.map(where => `${where}: Error: ${other}`));
    // Whatever else the same job does.
    allowReports(new RegExp(`: Error: ${other}$`));
  });
  for (const where of AT_QUIT) assert.ok(reported.includes(where), `${where} is not among ${reported.join(", ")}`);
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

// The simulated Firefox reports where a tab arrives, and the test where it left.
const moved = ({firefox, tabId}, from, to) => {
  firefox.events.tabs.onDetached.fire(tabId, {oldWindowId: from, oldPosition: 0});
  return firefox.browser.tabs.move(tabId, {windowId: to, index: -1});
};
const toOther = h => moved(h, h.windowId, h.otherId);
const withHost = async h => Object.assign(h, {host: await connectHost(h.firefox, h)});
// What a listener starts and does not wait for: the place, the function that it starts there, what makes it start, and
// what has to happen before. scripts/typecheck/floating.mjs finds such places, and each one that can reject ends in a
// catch that reports.
const STARTED = [
  ["tabs.onDetached: store the moved tabs", "storeMovedTabs", toOther],
  ["tabs.onDetached: note the tab as closed", "noteClosedByUser", toOther],
  [
    "tabs.onAttached: store the moved tabs",
    "storeMovedTabs",
    // The tab comes back to the window that it left. Only its arrival is reported here, so nothing else starts it.
    ({firefox, tabId, windowId}) => firefox.browser.tabs.move(tabId, {windowId, index: -1}),
    toOther,
  ],
  ["tabs.onAttached: finish the move", "finishTabNodeMove", toOther],
  [
    "tabs.onRemoved: note the tab as closed",
    "noteClosedByUser",
    ({firefox, tabId}) => firefox.browser.tabs.remove(tabId),
  ],
  [
    "connectBridge: try again later",
    "scheduleBridgeRetry",
    ({firefox, call}) => {
      firefox.browser.runtime.connectNative = () => {
        throw new Error("No such native application context_tree");
      };
      return call("connectBridge");
    },
  ],
  [
    "connectBridge: try again after a failure",
    "scheduleBridgeRetry",
    ({firefox, call}) => {
      const port = fakePort();
      firefox.browser.runtime.connectNative = () => port;
      const connection = call("connectBridge");
      port.onDisconnect.fire(port);
      return connection;
    },
  ],
  [
    "connectBridge: cancel for the lost host",
    "apiDisconnected",
    ({host}) => host.port.onDisconnect.fire(host.port),
    withHost,
  ],
  [
    "port.onMessage: cancel",
    "apiCancel",
    ({host}) => host.port.onMessage.fire({type: "cancel", ticket: ticketId()}),
    withHost,
  ],
];

for (const [where, started, start, before] of STARTED) {
  test(`a failure of what a listener starts without waiting for it is reported (${where})`, async () => {
    const firefox = createFirefox({
      contexts: {
        one: {id: "one", name: "One", tabs: [tab("a", null, {active: true}), tab("b")]},
        two: {id: "two", name: "Two", tabs: [tab("c", null, {active: true})]},
      },
      live: ["one", "two"],
    });
    const h = {firefox, ...loadBackground(firefox)};
    const {run, request, idle, expectReports} = h;
    expectReports(`${where}: TypeError: broken`);
    const quiet = async () => {
      await idle();
      await settle();
    };
    await quiet();
    [h.windowId, h.otherId] = firefox.windows.keys();
    h.tabId = firefox.windowTabs(h.windowId)[1].id;
    await before?.(h);
    await quiet();
    assert.deepEqual((await request("error.list")).result.errors, []);
    // As a bug in the background's own code would fail.
    run(`var working = ${started}; ${started} = async () => { throw new TypeError("broken"); }`);
    await start(h);
    run(`${started} = working`);
    await quiet();
    const {result} = await request("error.list");
    assert.deepEqual(
      result.errors.map(({where, error}) => [where, error]),
      [[where, "TypeError: broken"]],
    );
  });
}

test("a request that a shortcut starts and that rejects is reported (commands.onCommand)", async () => {
  const {firefox, run, request, idle, expectReports} = background();
  // A request answers an error as a reply. It has none for a rejection without an error, and rejects itself.
  const failure = "TypeError: Cannot read properties of undefined (reading 'message')";
  expectReports("request tab.previous: undefined", `commands.onCommand: previous tab: ${failure}`);
  await idle();
  const [windowId] = firefox.windows.keys();
  run("var working = showPreviousTab; showPreviousTab = async () => { throw undefined; }");
  firefox.events.commands.onCommand.fire("previous-tab", {windowId});
  await idle();
  await settle();
  run("showPreviousTab = working");
  const {result} = await request("error.list");
  assert.deepEqual(
    result.errors.map(({where, error}) => [where, error]),
    [
      ["request tab.previous", "undefined"],
      ["commands.onCommand: previous tab", failure],
    ],
  );
});

test("what the listener of the host's messages throws is reported (port.onMessage)", async () => {
  const h = background();
  const {firefox, request, idle, expectReports} = h;
  // What Firefox's postMessage throws for a port that is disconnected (Port in ExtensionChild.sys.mjs).
  const gone = "Attempt to postMessage on disconnected port";
  expectReports(`port.onMessage: Error: ${gone}`);
  await idle();
  const host = await connectHost(firefox, h);
  host.port.postMessage = () => {
    throw new Error(gone);
  };
  host.port.onMessage.fire({type: "request", ticket: ticketId(), request: {v: 3, id: "r1", method: "no.such"}});
  await idle();
  await settle();
  const {result} = await request("error.list");
  assert.deepEqual(
    result.errors.map(({where, error}) => [where, error]),
    [["port.onMessage", `Error: ${gone}`]],
  );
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

// As Firefox 163.0b2 answers tabs.get in tabs.onAttached while windows.create({tabId}) moves the tab. Its own console then
// has: can't access property "convert", tabManager.get(...) is undefined (ext-tabs.js:987).
function failsTabsGet(firefox, message) {
  const {get} = firefox.browser.tabs;
  firefox.browser.tabs.get = async () => {
    throw new Error(message);
  };
  return () => {
    firefox.browser.tabs.get = get;
  };
}

test("Firefox's own failure counts only where it is known: for a tab on its way to another window", async () => {
  const {firefox, request, idle, run, expectReports} = background();
  expectReports(
    "tabs.onAttached: Error: Another failure",
    "recordTabUse: Error: Another failure",
    "elsewhere: Error: An unexpected error occurred",
  );
  const [windowId] = firefox.windows.keys();
  const [{id: tabId}] = firefox.windowTabs(windowId);
  firefox.windows.get(windowId).focused = true;
  const attach = () => firefox.events.tabs.onAttached.fire(tabId, {newWindowId: windowId, newPosition: 0});
  const activate = () => firefox.events.tabs.onActivated.fire({windowId, tabId});
  const reports = async () => {
    await idle();
    await settle();
    return (await request("error.list")).result.errors.map(({where}) => where);
  };

  let restore = failsTabsGet(firefox, "An unexpected error occurred");
  const writes = firefox.writes();
  attach();
  activate();
  assert.deepEqual(await reports(), []);
  assert.equal(firefox.writes(), writes, "the use of a tab that Firefox can't tell is not recorded, as before");
  restore();

  restore = failsTabsGet(firefox, "Another failure");
  attach();
  activate();
  assert.deepEqual(await reports(), ["tabs.onAttached", "recordTabUse"]);
  restore();

  // The same message from any other call is reported: Firefox has it for a storage that is broken too.
  await run(`Promise.reject(new Error("An unexpected error occurred")).catch(reportUnlessGone("elsewhere"))`);
  assert.equal((await reports()).at(-1), "elsewhere");
});

test("our own word for a closed window counts as gone, and no other of our errors does", () => {
  const {run} = background();
  assert.equal(run(`isGoneError(contextTreeError("windowNotFound"))`), true);
  const others = run(`Object.keys(ERROR_MESSAGES).filter(code => isGoneError(contextTreeError(code, "1", "2", "3")))`);
  assert.deepEqual([...others], ["windowNotFound"]);
});

test("a rejection that is no object is reported like any other, also where one of our errors is expected", async () => {
  const {run, request, expectReports} = background();
  expectReports("batch: undefined", "batch: null", "bare: [object Object]", "bare: Error: has no text of its own");
  assert.equal(run(`unlessContextGone("batch")(undefined)`), null);
  assert.equal(run(`unlessContextGone("batch")(null)`), null);
  assert.equal(run(`unlessContextGone("batch")(contextTreeError("contextNotFound"))`), null);
  assert.deepEqual(
    [run("isRefusal(undefined)"), run("isRefusal(null)"), run("isRefusal({code: 12})")],
    [false, false, false],
  );
  assert.equal(run(`isRefusal(contextTreeError("nameInUse"))`), true);
  assert.equal(run(`isRefusal(Object.assign(new Error("Other"), {code: "ENOENT"}))`), false);
  // An object without a prototype can't be turned into a text.
  run(`reportFailure("bare", Object.create(null))`);
  run(`reportFailure("bare", Object.assign(Object.create(null), {message: "Error: has no text of its own"}))`);
  assert.equal((await request("error.list")).result.total, 4);
});

test("an error of a request that is not an answer is reported, and the page gets the same reply as before", async () => {
  const {firefox, request, expectReports} = background();
  expectReports("request tree.get: TypeError: tabs is not iterable");
  const [windowId] = firefox.windows.keys();
  // One of our errors is an answer, and so is the browser's for a window that is gone.
  assert.deepEqual(await request("context.open", {contextId: "none"}), {
    ok: false,
    error: "Context not found.",
    code: "contextNotFound",
    params: [],
  });
  assert.deepEqual(await request("tree.get", {windowId: 999}), {ok: false, error: "Invalid window ID: 999"});
  assert.deepEqual(await request("no.such.method"), {
    ok: false,
    error: "Unknown method.",
    code: "unknownMethod",
    params: [],
  });
  assert.equal((await request("error.list")).result.total, 0);

  const {query} = firefox.browser.tabs;
  firefox.browser.tabs.query = async () => {
    firefox.browser.tabs.query = query;
    throw new TypeError("tabs is not iterable");
  };
  assert.deepEqual(await request("tree.get", {windowId}), {ok: false, error: "tabs is not iterable"});
  const {result} = await request("error.list");
  assert.deepEqual(
    result.errors.map(({where, error}) => [where, error]),
    [["request tree.get", "TypeError: tabs is not iterable"]],
  );
});

// Closes a window before the browser's call number `moment` of a request. Returns the reply, or null when the request
// made fewer calls.
const ASKED = {
  windows: ["getAll", "get", "create", "remove", "update"],
  tabs: ["query", "get", "create", "remove", "update", "move", "group", "ungroup"],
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
async function closedAt(moment, method, params) {
  const firefox = createFirefox({
    contexts: {
      work: {id: "work", name: "Work", tabs: [tab("a", null, {active: true}), tab("b")]},
      trip: {id: "trip", name: "Trip", tabs: [tab("t", null, {active: true})]},
    },
    live: ["work", "trip"],
  });
  firefox.openWindow([{url: "https://example.com/else", active: true}]);
  const h = loadBackground(firefox);
  await h.idle();
  await settle();
  const windowOf = id => [...firefox.windows.values()].find(win => win.contextId === id).id;
  const windowId = windowOf("work");
  const {remove} = firefox.browser.tabs;
  let calls = 0;
  let isClosed = false;
  for (const [name, methods] of Object.entries(ASKED)) {
    const area = name === "storage" ? firefox.browser.storage.local : firefox.browser[name];
    for (const asked of methods) {
      const call = area[asked];
      area[asked] = async (...args) => {
        if (!isClosed && calls++ === moment) {
          isClosed = true;
          await remove(firefox.windowTabs(windowId).map(item => item.id));
        }
        return call.apply(area, args);
      };
    }
  }
  const reply = await h.request(method, params(windowOf));
  await h.idle();
  return isClosed ? {reply, reported: h.run("reportedErrors.map(({where, error}) => where + ': ' + error)")} : null;
}

for (const [method, params] of Object.entries({
  "context.park": windowOf => ({windowId: windowOf("work")}),
  "context.save": windowOf => ({windowId: windowOf("work")}),
  "context.archive": windowOf => ({contextId: "work", windowId: windowOf("work")}),
  "tab.move": windowOf => ({windowId: windowOf("work"), contextId: "trip", tabIds: ["b"]}),
})) {
  test(`${method} for a window that closes at any moment answers in our words or the browser's, never with a TypeError`, async () => {
    const answers = new Set();
    for (let moment = 0; ; moment++) {
      const closed = await closedAt(moment, method, params);
      if (!closed) break;
      const {reply, reported} = closed;
      assert.deepEqual([...reported], [], `at call ${moment}`);
      if (reply.ok) continue;
      answers.add(reply.code ?? reply.error.replace(/\d+/, "N"));
      assert.ok(reply.code || /^Invalid (window|tab) ID: \d+$/.test(reply.error), `at call ${moment}: ${reply.error}`);
      assert.ok(moment < 200);
    }
    // The moment in which the window was compared, or its tabs taken, when it closed.
    assert.ok(answers.has("windowNotFound"), [...answers].join());
  });
}

test("a new context whose window closes at once is no TypeError", async () => {
  const {firefox, request} = background();
  const before = new Set(firefox.windows.keys());
  // Firefox still answers for the window, and lists no tab of it a moment later.
  const {get} = firefox.browser.windows;
  firefox.browser.windows.get = async id => {
    const win = await get(id);
    if (before.has(id)) return win;
    firefox.browser.windows.get = get;
    await firefox.browser.tabs.remove(firefox.windowTabs(id).map(item => item.id));
    return win;
  };
  const reply = await request("context.create", {name: "New"});
  assert.equal(reply.ok, false);
  assert.match(reply.error, /^Invalid window ID: \d+$/);
  assert.deepEqual((await request("error.list")).result.errors, []);
});

// The places where a background script still goes on after any error at all, each with the reason: the line, or its
// start, and for a catch without a name for the error the line after it.
const SWALLOWS = {
  "background.js": [
    ["pending = work.catch(() => {});", "the queue goes on; whoever queued the job gets its failure"],
    ["return null;", "groupPageName reads a name that may not be encoded"],
    ["return false;", "canReopen reads an address that may not be one"],
    ["await bridgeSaved.catch(() => {});", "waits for a save whose failure goes to whoever asked for it"],
    [
      "openPalette(tab.windowId, scope).catch(() => {});",
      "Firefox refuses to open a popup in several cases; see there",
    ],
  ],
  "api-v3.js": [
    [".catch(() => removeUnusedContexts(current))", "tries once more, and the second failure is reported"],
    ["work.catch(() => {});", "marks the promise as handled; its result is awaited below"],
  ],
  "context-store.js": [
    ["contextWrites = work.catch(() => {});", "the next write goes on; whoever asked for the write gets its failure"],
    ["void contextsLoaded().catch(() => {});", "the start reports its own failure, and every read gets it"],
  ],
  "contexts-file.js": [
    ["const isOurs = text.slice(0, 1000).includes(", "the caller gets fileDamaged or fileNotContexts"],
  ],
  "contexts-file-store.js": [
    ["await removeContainers(created);", "the caller gets fileContainer"],
    ["await removeContainers(created);", "the caller gets fileNotStored"],
  ],
  // These run in the sidebar, the palette or Settings too, where errors.js is not loaded.
  "data-consent.js": [["return true;", "a browser without the question counts as a yes"]],
  "drafts.js": [
    ["browser.storage.session.set({[DRAFT_PREFIX + key]: item}).catch(() => {});", "a draft that is not kept"],
    ["if (this.items.delete(key)) browser.storage.session.remove(DRAFT_PREFIX + key).catch(() => {});", "the same"],
    ["Drafts.ready = Drafts.load().catch(() => {});", "the same"],
  ],
  "shortcuts.js": [
    [
      "const setPopup = popup => browser.browserAction.setPopup({windowId, popup}).catch(() => {});",
      "the window is gone",
    ],
  ],
  "review-access.js": [
    ["return null; // An imported context can hold an address that no open tab could have.", "reads an address"],
    ["return [part];", "reads text that may not be encoded"],
  ],
};

test("a background script goes on after any error only where the list above says why", () => {
  const found = [];
  for (const file of backgroundScripts()) {
    const lines = source(file).split("\n");
    lines.forEach((line, index) => {
      const isNameless = /\bcatch\s*\{/.test(line);
      if (!isNameless && !/\.catch\(\s*\(\)\s*=>/.test(line)) return;
      found.push([file, (isNameless ? lines[index + 1] : line).trim()]);
    });
  }
  const allowed = Object.entries(SWALLOWS).flatMap(([file, entries]) => entries.map(([text]) => `${file}: ${text}`));
  const extra = found
    .map(([file, text]) => `${file}: ${text}`)
    .filter(entry => {
      const index = allowed.findIndex(start => entry.startsWith(start));
      if (index >= 0) allowed.splice(index, 1);
      return index < 0;
    });
  assert.deepEqual(
    extra,
    [],
    "Catch with reportUnlessGone(where) from errors.js, or add the place to SWALLOWS with its reason.",
  );
});
