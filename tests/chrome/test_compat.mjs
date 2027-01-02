import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import vm from "node:vm";
import {chromeErrors, shimErrors} from "../../chrome/build.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const COMPAT = readFileSync(join(ROOT, "chrome", "compat.js"), "utf8");

const ENGLISH = JSON.parse(readFileSync(join(ROOT, "extension/_locales/en/messages.json"), "utf8"));
// errors.js as the Chrome build has it.
const ERRORS = chromeErrors(readFileSync(join(ROOT, "extension", "errors.js"), "utf8"), ENGLISH);
// What Chrome answers every call with once it is quitting.
const QUITTING = "The browser is shutting down.";

const event = () => ({addListener() {}, removeListener() {}, hasListener: () => false});

function loadCompat(chrome, globals = {}) {
  const context = vm.createContext({chrome, ...globals});
  vm.runInContext(COMPAT, context);
  return vm.runInContext("browser", context);
}

// Loads compat.js and then errors.js, as the service worker does. `reports()` has what the worker reported as an error
// that it did not expect, as error.list answers it: "where: error".
function loadWorker(chrome, globals = {}) {
  class ServiceWorkerGlobalScope {}
  const context = vm.createContext({
    chrome,
    ServiceWorkerGlobalScope,
    console: {error() {}, warn() {}},
    setTimeout,
    clearTimeout,
    ...globals,
  });
  context.self = Object.create(ServiceWorkerGlobalScope.prototype);
  vm.runInContext(COMPAT, context);
  vm.runInContext(ERRORS, context);
  return {
    context,
    browser: vm.runInContext("browser", context),
    reports: () => [...vm.runInContext("reportedErrors.map(({where, error}) => where + ': ' + error)", context)],
  };
}

// Runs `work` and returns the messages of the promises that rejected during it without a catch.
async function unhandledDuring(work) {
  const unhandled = [];
  const note = reason => unhandled.push(reason?.message ?? String(reason));
  process.on("unhandledRejection", note);
  try {
    await work();
    await new Promise(done => setImmediate(done));
    await new Promise(done => setImmediate(done));
  } finally {
    process.off("unhandledRejection", note);
  }
  return unhandled;
}

function fakeChrome(overrides = {}) {
  return {
    runtime: {onMessage: event(), getManifest: () => ({action: {default_popup: "contexts.html"}})},
    windows: {getCurrent: async () => ({id: 1}), getAll: async () => [], onRemoved: event()},
    tabs: {onCreated: event(), onUpdated: event(), onRemoved: event(), onReplaced: event()},
    storage: {onChanged: event(), session: {get: async () => ({}), set: async () => {}}},
    sessions: {},
    commands: {getAll: async () => []},
    ...overrides,
  };
}

test("recently closed tabs and windows report when they closed in milliseconds, as Firefox does", async () => {
  const closedAt = 1_765_000_000;
  const browser = loadCompat(
    fakeChrome({
      sessions: {
        getRecentlyClosed: async () => [
          {lastModified: closedAt, tab: {sessionId: "t1", title: "Tab", lastAccessed: 0}},
          {lastModified: closedAt - 5, window: {sessionId: "w1", tabs: []}},
        ],
      },
    }),
  );
  const closed = await browser.sessions.getRecentlyClosed();
  assert.deepEqual(
    closed.map(entry => entry.lastModified),
    [closedAt * 1000, (closedAt - 5) * 1000],
  );
  assert.equal(closed[0].tab.sessionId, "t1");
  assert.equal(closed[0].tab.lastAccessed, undefined, "Chrome's 0 means that it does not know");
  assert.equal(closed[1].window.sessionId, "w1");
  assert.ok(!("tab" in closed[1]));
});

test("a blank tab is not a closed tab, as the extension closes those it opened a context with", async () => {
  const entry = (sessionId, url) => ({lastModified: 1, tab: {sessionId, url, windowId: 0}});
  const listed = [entry("2", "about:blank"), entry("1", "https://example.com/"), {lastModified: 1, window: {tabs: []}}];
  const browser = loadCompat(fakeChrome({sessions: {getRecentlyClosed: async () => listed}}));
  const closed = await browser.sessions.getRecentlyClosed();
  assert.deepEqual(
    closed.map(({tab}) => tab?.sessionId),
    ["1", undefined],
  );
});

test("the worker knows whether the window of a closed tab is gone, also after Chrome stopped it", async () => {
  const stored = {};
  const list = [];
  let open = [1, 2, 3];
  let removed;
  let created;
  let updated;
  const start = () => {
    [removed, created, updated] = [[], [], []];
    const on = {addListener: listener => removed.push(listener)};
    const chrome = fakeChrome({
      commands: {getAll: async () => [], onCommand: event()},
      sessions: {getRecentlyClosed: async () => list.map(id => ({lastModified: 1, tab: {sessionId: id, windowId: 0}}))},
      windows: {onRemoved: event(), getAll: async () => open.map(id => ({id}))},
      storage: {
        onChanged: event(),
        session: {
          get: async key => ({[key]: structuredClone(stored[key])}),
          set: async values => void Object.assign(stored, plain(values)),
        },
      },
    });
    chrome.tabs.onRemoved = on;
    chrome.tabs.onCreated = {addListener: listener => created.push(listener)};
    chrome.tabs.onUpdated = {addListener: listener => updated.push(listener)};
    class ServiceWorkerGlobalScope {}
    const context = vm.createContext({chrome, ServiceWorkerGlobalScope});
    context.self = Object.create(ServiceWorkerGlobalScope.prototype);
    vm.runInContext(COMPAT, context);
    return vm.runInContext("browser", context);
  };
  const close = (id, windowId) => {
    for (const listener of removed) listener(id, {windowId});
  };
  const remove = (...windowIds) => {
    for (const windowId of windowIds) close(1, windowId);
  };
  const seen = async browser =>
    Object.fromEntries(
      (await browser.sessions.getRecentlyClosed()).map(({tab}) => [
        tab.sessionId,
        tab.windowIsGone ? "gone" : tab.windowId,
      ]),
    );

  list.push("10");
  let browser = start();
  assert.deepEqual(await seen(browser), {10: "gone"}, "closed before Chrome started");

  // Two tabs of one window at once: the first event finds both listed.
  list.unshift("12", "11");
  remove(1);
  await settled();
  remove(1);
  assert.deepEqual(await seen(browser), {10: "gone", 11: 1, 12: 1});

  // Tabs of two windows at once: Chrome numbers them in the order they closed.
  list.unshift("14", "13");
  remove(2, 3);
  // A tab while another window closes with its two tabs, which Chrome lists as a window.
  await settled();
  list.unshift("15");
  remove(3, 2, 3);
  assert.deepEqual(await seen(browser), {10: "gone", 11: 1, 12: 1, 13: 2, 14: 3, 15: -1});
  browser = start();
  open = [2];
  assert.deepEqual(await seen(browser), {10: "gone", 11: "gone", 12: "gone", 13: 2, 14: "gone", 15: -1});
  open = [4];
  assert.equal((await seen(browser))[15], "gone", "whichever window it was, it is gone");

  // Chrome lists no closed new-tab page, so the tab that closes with it is the other window's, also after a stop.
  open = [5, 6];
  for (const id of [50, 51]) for (const listener of created) listener({id, url: "", pendingUrl: "chrome://newtab/"});
  for (const listener of updated) listener(51, {url: "https://example.com/"});
  await seen(browser);
  browser = start();
  list.unshift("16");
  close(50, 5);
  close(60, 6);
  await settled();
  list.unshift("17");
  close(51, 5);
  const last = await seen(browser);
  assert.deepEqual([last[16], last[17]], [6, 5]);
});

// A window 1 that asks, and a window 2 in which Chrome reopens the tab of a window that is gone.
// `fails`: Chrome refuses to move the tab. `closeFails`, `showFails`: the message with which it then refuses to close
// the tab again, or to show the tab that window 2 showed before.
function strayingChrome({fails = false, closeFails = null, showFails = null} = {}) {
  const tabs = [
    {id: 11, windowId: 1, active: true},
    {id: 21, windowId: 2, active: true},
  ];
  const closed = [{lastModified: 1, tab: {sessionId: "5", windowId: 0, url: "https://example.com/"}}];
  const stored = {};
  const removed = [];
  let restored = 0;
  const show = tab => {
    for (const other of tabs) if (other.windowId === tab.windowId) other.active = other === tab;
    return {...tab};
  };
  const chrome = fakeChrome({
    commands: {getAll: async () => [], onCommand: event()},
    windows: {
      onRemoved: event(),
      get: async id => ({id, type: id === 3 ? "popup" : "normal"}),
      getAll: async () => [{id: 1}, {id: 2}, {id: 3}],
    },
    storage: {
      onChanged: event(),
      session: {
        get: async key => ({[key]: structuredClone(stored[key])}),
        set: async values => void Object.assign(stored, plain(values)),
      },
    },
    sessions: {
      getRecentlyClosed: async () => structuredClone(closed),
      restore: async () => {
        restored += 1;
        closed.shift();
        const tab = {id: 100, windowId: 2};
        tabs.push(tab);
        return {tab: show(tab)};
      },
    },
    tabs: {
      onCreated: event(),
      onUpdated: event(),
      onRemoved: {addListener: listener => removed.push(listener)},
      onReplaced: event(),
      query: async () => tabs.filter(tab => tab.active).map(tab => ({...tab})),
      move: async (id, {windowId}) => {
        if (fails) throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
        Object.assign(
          tabs.find(tab => tab.id === id),
          {windowId},
        );
      },
      update: async id => {
        if (showFails && id === 21) throw new Error(showFails);
        return show(tabs.find(tab => tab.id === id));
      },
      remove: async id => {
        if (closeFails) throw new Error(closeFails);
        const [{windowId}] = tabs.splice(
          tabs.findIndex(tab => tab.id === id),
          1,
        );
        closed.unshift({lastModified: 2, tab: {sessionId: "6", windowId: 0, url: "https://example.com/"}});
        for (const listener of removed) listener(id, {windowId, isWindowClosing: false});
      },
    },
  });
  const {browser, reports} = loadWorker(chrome);
  return {browser, reports, tabs, restored: () => restored};
}

test("a tab that Chrome reopens in another window is brought to the one that asked", async () => {
  const {browser, tabs} = strayingChrome();
  await browser.sessions.getRecentlyClosed();
  const {tab} = await browser.sessions.restore("5", 1);
  assert.deepEqual([tab.id, tab.windowId, tab.active], [100, 1, true]);
  const active = tabs.filter(({active}) => active).map(({id}) => id);
  assert.deepEqual(active, [21, 100], "the other window shows the tab it showed before");
});

test("a tab that can't be brought is closed again, and stays one whose window is gone", async () => {
  const {browser, tabs} = strayingChrome({fails: true});
  await browser.sessions.getRecentlyClosed();
  await assert.rejects(browser.sessions.restore("5", 1), /cannot be edited/);
  assert.deepEqual(
    tabs.map(({id}) => id),
    [11, 21],
  );
  const [{tab}] = await browser.sessions.getRecentlyClosed();
  assert.deepEqual([tab.sessionId, tab.windowId, tab.windowIsGone], ["6", 0, true], "not a tab of window 2");
});

test("a reopened tab that can be neither brought nor closed again is reported, unless it is gone", async () => {
  const cannot = "Tabs cannot be edited right now (user may be dragging a tab).";
  const other = "Chrome failed in another way";
  for (const [closeFails, reported] of [
    ["No tab with id: 100.", []],
    [QUITTING, []],
    [other, [`compat.js: close a tab reopened in another window: Error: ${other}`]],
  ]) {
    const {browser, reports, tabs} = strayingChrome({fails: true, closeFails});
    await browser.sessions.getRecentlyClosed();
    const unhandled = await unhandledDuring(() =>
      assert.rejects(browser.sessions.restore("5", 1), {message: cannot}, "the caller gets the first failure"),
    );
    assert.deepEqual([reports(), unhandled], [reported, []], closeFails);
    assert.equal(tabs.length, 3, "the tab is still open");
  }
});

test("the tab that the other window showed is shown again, and a failure of that alone is reported", async () => {
  for (const [showFails, reported] of [
    ["No tab with id: 21.", []],
    [
      "Chrome failed in another way",
      ["compat.js: show the tab that the other window showed: Error: Chrome failed in another way"],
    ],
  ]) {
    const {browser, reports} = strayingChrome({showFails});
    await browser.sessions.getRecentlyClosed();
    const {tab} = await browser.sessions.restore("5", 1);
    assert.deepEqual([tab.id, tab.windowId], [100, 1], "the tab is back all the same");
    assert.deepEqual(reports(), reported, showFails);
  }
});

test("a window that takes no tabs reopens none", async () => {
  const {browser, restored} = strayingChrome();
  await assert.rejects(browser.sessions.restore("5", 3), /only in a normal window/);
  assert.equal(restored(), 0);
});

test("what the shim refuses on purpose is a refusal for the worker, with a code for the pages", async () => {
  const thrown = call =>
    call().then(
      () => assert.fail("it went through"),
      error => error,
    );
  const refused = [
    await thrown(() => strayingChrome().browser.sessions.restore("5", 3)),
    await thrown(() => loadCompat(fakeChrome()).contextualIdentities.create({name: "Work"})),
  ];
  const source = readFileSync(join(ROOT, "extension", "errors.js"), "utf8");
  const english = JSON.parse(readFileSync(join(ROOT, "extension/_locales/en/messages.json"), "utf8"));
  const errorsOf = text => vm.runInNewContext(`${text}; ({isRefusal, errorReply})`);
  const [firefox, chrome] = [errorsOf(source), errorsOf(chromeErrors(source, english))];
  assert.deepEqual(
    refused.map(({code}) => code),
    Object.keys(shimErrors()),
    "each code is one that the shim refuses with",
  );
  for (const error of refused) {
    assert.equal(error.message, shimErrors()[error.code]);
    assert.ok(chrome.isRefusal(error), error.code);
    assert.deepEqual(structuredClone(chrome.errorReply(error)), {
      ok: false,
      error: error.message,
      code: error.code,
      params: [],
    });
    assert.ok(!firefox.isRefusal(error), "Firefox's errors.js has none of them");
  }
});

// The places where the Chrome build's own worker scripts still go on after any error at all, each with the reason, as
// tests/test_background_errors.js has them for the background's scripts.
const SWALLOWS = {
  "session-copy.js": [
    ["queue = result.catch(() => {});", "the queue goes on; whoever queued the task gets its failure"],
  ],
};

test("the worker's own scripts go on after any error only where the list above says why, and leave no promise without a catch", () => {
  const found = [];
  const floating = [];
  for (const file of ["compat.js", "session-copy.js", "replaced-tabs.js"]) {
    const lines = readFileSync(join(ROOT, "chrome", file), "utf8").split("\n");
    lines.forEach((line, index) => {
      // A promise that nobody waits for is started with `void`, and ends with its catch on the same line.
      if (/(^|[\s(])void /.test(line) && !/^\s*\/\//.test(line) && !/\.catch\(\w/.test(line)) {
        floating.push(`${file}: ${line.trim()}`);
      }
      const isNameless = /\bcatch\s*\{/.test(line);
      if (!isNameless && !/\.catch\(\s*\(\)\s*=>/.test(line)) return;
      found.push(`${file}: ${(isNameless ? lines[index + 1] : line).trim()}`);
    });
  }
  const allowed = Object.entries(SWALLOWS).flatMap(([file, entries]) => entries.map(([text]) => `${file}: ${text}`));
  assert.deepEqual(found, allowed, "Catch with unlessGone(where), or add the place to SWALLOWS with its reason.");
  assert.deepEqual(floating, [], "Give the promise a catch with unlessGone(where).");
});

// A new one is either a refusal, which gets a code, or a failure of Chrome's, which is passed on as it is.
test("the shim makes no other error of its own than Firefox's message for the same thing", () => {
  const made = [...COMPAT.matchAll(/new \w*Error\((.*?)\)[;,)]/g)].map(([, text]) => text);
  assert.deepEqual(made, [
    "REFUSALS[code]",
    // What the listener on the other side rejected with.
    "reply[ERROR_MARKER]",
    // Firefox's message in the place of Chrome's for the same thing (asFirefox).
    "firefoxText",
  ]);
  const replaced = [...COMPAT.matchAll(/asFirefox\(`(.*?)`, `(.*?)`\)/g)].map(([, ...texts]) =>
    texts.map(text => text.replace(/\$\{id\}/, "N")),
  );
  assert.deepEqual(replaced, [
    ["No window with id: N.", "Invalid window ID: N"],
    ["No tab with id: N.", "Invalid tab ID: N"],
  ]);
  // GONE_ERRORS in errors.js has all four.
  const {context} = loadWorker(
    fakeChrome({sessions: {getRecentlyClosed: async () => []}, commands: {onCommand: event()}}),
  );
  context.messages = replaced.flat().map(text => text.replace(/N(\.?)$/, "12$1"));
  assert.deepEqual([...vm.runInContext("messages.filter(message => !isGoneError({message}))", context)], []);
});

test("a value of a window or tab that is gone fails with Firefox's message, and any other failure stays Chrome's", async () => {
  for (const [kind, call] of [
    ["window", browser => browser.sessions.getWindowValue(7, "context")],
    ["window", browser => browser.sessions.setWindowValue(7, "context", "one")],
    ["window", browser => browser.sessions.removeWindowValue(7, "context")],
    ["tab", browser => browser.sessions.getTabValue(7, "node")],
    ["tab", browser => browser.sessions.setTabValue(7, "node", {})],
    ["tab", browser => browser.sessions.removeTabValue(7, "node")],
  ]) {
    const answers = async message => {
      const get = async () => {
        throw new Error(message);
      };
      const chrome = fakeChrome();
      Object.assign(kind === "window" ? chrome.windows : chrome.tabs, {get});
      return call(loadCompat(chrome)).then(
        () => assert.fail("it went through"),
        error => error.message,
      );
    };
    const [gone, firefox] =
      kind === "window"
        ? ["No window with id: 7.", "Invalid window ID: 7"]
        : ["No tab with id: 7.", "Invalid tab ID: 7"];
    assert.equal(await answers(gone), firefox);
    assert.equal(await answers(QUITTING), QUITTING);
    assert.equal(await answers("No window with id: 8."), "No window with id: 8.", "another one than was asked for");
    assert.equal(await answers("Chrome failed in another way"), "Chrome failed in another way");
  }
});

// A worker whose windows and tabs close while Chrome answers every call about storage and closed tabs with `message`.
async function closesWhile(message) {
  const removed = [];
  const fails = async () => {
    throw new Error(message);
  };
  const onRemoved = {addListener: listener => removed.push(listener)};
  const chrome = fakeChrome({
    commands: {getAll: async () => [], onCommand: event()},
    windows: {onRemoved, getAll: fails},
    sessions: {getRecentlyClosed: fails},
    storage: {onChanged: event(), session: {get: fails, set: fails, remove: fails}},
  });
  chrome.tabs.onRemoved = onRemoved;
  let worker;
  const unhandled = await unhandledDuring(async () => {
    worker = loadWorker(chrome);
    // The tab and then its window: both kinds of listener get both events here, each with the ID as its first argument.
    for (const listener of removed) listener(5, {windowId: 1, isWindowClosing: true});
    await settled();
  });
  return {reports: [...new Set(worker.reports())].sort(), unhandled};
}

test("as Chrome quits, its closing windows and tabs leave no rejection without a catch, and no report (#571)", async () => {
  assert.deepEqual(await closesWhile(QUITTING), {reports: [], unhandled: []});
  // The same places when Chrome fails in another way: each is reported, and none is left without a catch.
  assert.deepEqual(await closesWhile("QUOTA_BYTES quota exceeded"), {
    reports: [
      "compat.js: forget the values of a closed tab: Error: QUOTA_BYTES quota exceeded",
      "compat.js: forget the values of a closed window: Error: QUOTA_BYTES quota exceeded",
      "compat.js: note closed tabs: Error: QUOTA_BYTES quota exceeded",
    ],
    unhandled: [],
  });
});

test("recently closed asks Chrome for at most its own limit of entries", async () => {
  const asked = [];
  const browser = loadCompat(
    fakeChrome({
      sessions: {
        getRecentlyClosed: async filter => {
          asked.push(filter.maxResults);
          return [];
        },
      },
    }),
  );
  await browser.sessions.getRecentlyClosed({maxResults: 100});
  await browser.sessions.getRecentlyClosed();
  assert.deepEqual(asked, [25, 25]);
});

test("a tab update leaves out Firefox's loadReplace, which Chrome refuses", async () => {
  const updates = [];
  const tabs = {...fakeChrome().tabs, update: async (...args) => updates.push(args)};
  await loadCompat(fakeChrome({tabs})).tabs.update(7, {url: "group.html#Trip", loadReplace: true});
  assert.deepEqual(structuredClone(updates), [[7, {url: "group.html#Trip"}]]);
});

// A window of tabs in which Chrome duplicates, as Chromium does: right after the source, pinned like it, and shown.
function fakeTabs(...list) {
  const strip = list.map((tab, index) => ({id: index + 1, windowId: 1, pinned: false, active: false, ...tab}));
  const read = tab => ({...tab, index: strip.indexOf(tab)});
  const find = id => strip.find(tab => tab.id === id);
  const show = shown => {
    for (const tab of strip) tab.active = tab === shown;
  };
  return {
    strip,
    api: {
      ...fakeChrome().tabs,
      get: async id => read(find(id)),
      query: async ({active}) => strip.filter(tab => tab.active === active).map(read),
      duplicate: async (id, ...options) => {
        if (options.length) throw new Error("No matching signature.");
        const copy = {...find(id), id: strip.length + 1, copy: true};
        strip.splice(strip.indexOf(find(id)) + 1, 0, copy);
        show(copy);
        return read(copy);
      },
      update: async (id, {active, ...rest}) => {
        if (active) show(find(id));
        return read(Object.assign(find(id), rest));
      },
      move: async (id, {index}) => {
        const tab = find(id);
        strip.splice(strip.indexOf(tab), 1);
        strip.splice(index, 0, tab);
        return read(tab);
      },
      remove: async id => void strip.splice(strip.indexOf(find(id)), 1),
    },
  };
}

test("a duplicated tab goes where asked, unpinned, and is shown only when asked", async () => {
  const tabs = fakeTabs({name: "a", pinned: true}, {name: "b"}, {name: "c", active: true});
  const browser = loadCompat(fakeChrome({tabs: tabs.api}));
  const names = () => tabs.strip.map(tab => `${tab.name}${tab.copy ? "'" : ""}${tab.active ? "*" : ""}`).join(" ");

  const hidden = await browser.tabs.duplicate(1, {active: false, index: 2});
  assert.equal(names(), "a b a' c*");
  assert.deepEqual([hidden.index, hidden.pinned, hidden.active], [2, false, false]);
  const shown = await browser.tabs.duplicate(2, {active: true, index: 4});
  assert.equal(names(), "a b a' c b'*");
  assert.deepEqual([shown.index, shown.active], [4, true]);
});

test("tabs that move together end up right behind each other, wherever they come from", async () => {
  const strip = () => fakeTabs(...["a", "b", "c", "d", "e", "f"].map(name => ({name})));
  for (const [ids, index, expected] of [
    [[1, 2, 3], 3, "d a b c e f"],
    [[4, 5], 0, "d e a b c f"],
    [[1, 6, 2], 3, "c d a f b e"],
  ]) {
    const tabs = strip();
    const browser = loadCompat(fakeChrome({tabs: tabs.api}));
    const moved = await browser.tabs.move(ids, {index});
    assert.equal(tabs.strip.map(tab => tab.name).join(" "), expected);
    assert.equal(moved.map(tab => tab.id).join(), ids.join());
  }
});

test("a copy that Chrome does not move is closed again", async () => {
  const tabs = fakeTabs({name: "a", active: true}, {name: "b"});
  tabs.api.move = async () => {
    throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
  };
  const browser = loadCompat(fakeChrome({tabs: tabs.api}));
  await assert.rejects(browser.tabs.duplicate(1, {active: true, index: 2}), /cannot be edited/);
  assert.equal(tabs.strip.length, 2);
});

test("a copy that can be neither moved nor closed again is reported, unless it is gone", async () => {
  for (const [closeFails, reported] of [
    ["No tab with id: 3.", []],
    [
      "Chrome failed in another way",
      ["compat.js: close a copy that could not be placed: Error: Chrome failed in another way"],
    ],
  ]) {
    const tabs = fakeTabs({name: "a", active: true}, {name: "b"});
    tabs.api.move = async () => {
      throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
    };
    tabs.api.remove = async () => {
      throw new Error(closeFails);
    };
    const chrome = fakeChrome({
      tabs: tabs.api,
      commands: {onCommand: event()},
      sessions: {getRecentlyClosed: async () => []},
    });
    const {browser, reports} = loadWorker(chrome);
    await assert.rejects(browser.tabs.duplicate(1, {active: true, index: 2}), /cannot be edited/);
    assert.deepEqual(reports(), reported, closeFails);
  }
});

test("a tab that Chrome does not unload is left out as in Firefox, and only another failure is reported", async () => {
  const asked = [];
  const answers = {
    2: "Cannot discard tab with id: 2.",
    3: "No tab with id: 3.",
    4: "Chrome failed in another way",
    // The message of another tab than the one that was asked for is no answer about this one.
    5: "Cannot discard tab with id: 2.",
  };
  const chrome = fakeChrome({commands: {onCommand: event()}, sessions: {getRecentlyClosed: async () => []}});
  chrome.tabs.discard = async id => {
    asked.push(id);
    if (answers[id]) throw new Error(answers[id]);
    return {id, discarded: true};
  };
  const {browser, reports} = loadWorker(chrome);
  await browser.tabs.discard([1, 2, 3, 4, 5, 6]);
  assert.deepEqual(asked, [1, 2, 3, 4, 5, 6], "a tab that fails does not keep the others from being unloaded");
  assert.deepEqual(reports(), [
    "compat.js: tabs.discard: Error: Chrome failed in another way",
    "compat.js: tabs.discard: Error: Cannot discard tab with id: 2.",
  ]);
  await browser.tabs.discard(2);
  assert.equal(reports().length, 2);
});

test("a page that can't learn its window says so in its console, with no rejection left without a catch", async () => {
  const lines = [];
  const chrome = fakeChrome();
  chrome.windows.getCurrent = async () => {
    throw new Error(QUITTING);
  };
  const unhandled = await unhandledDuring(async () => {
    loadCompat(chrome, {console: {error: (...args) => lines.push(args.map(String).join(" "))}});
  });
  assert.deepEqual(unhandled, []);
  // A page has no errors.js, so nothing there tells Chrome's answers apart.
  assert.deepEqual(lines, [`Context Tree: compat.js: the page's window: Error: ${QUITTING}`]);
});

test("a new-tab page has no opener, also after the user goes to a page there; a link's tab keeps its own", async () => {
  let created;
  let list = [];
  const browser = loadCompat(
    fakeChrome({
      tabs: {
        ...fakeChrome().tabs,
        onCreated: {addListener: listener => (created = listener)},
        get: async id => list.find(tab => tab.id === id),
        query: async () => list,
      },
    }),
  );
  const seen = [];
  browser.tabs.onCreated.addListener(tab => seen.push(tab));
  const open = tab => {
    list = [...list.filter(({id}) => id !== tab.id), tab];
    created(tab);
  };
  open({id: 2, openerTabId: 1, url: "", pendingUrl: "chrome://newtab/"});
  open({id: 3, openerTabId: 1, url: "", pendingUrl: "https://example.com/"});
  open({id: 4, openerTabId: 1, url: ""});
  assert.deepEqual(
    seen.map(tab => [tab.id, tab.openerTabId, tab.url]),
    [
      [2, undefined, "about:newtab"],
      [3, 1, ""],
      [4, 1, ""],
    ],
  );
  assert.equal(seen[0].previousTabId, 1, "the opener of a new tab is the tab viewed before it");

  list = list.map(tab => (tab.id === 2 ? {id: 2, openerTabId: 1, url: "https://example.org/"} : tab));
  const openers = Object.fromEntries((await browser.tabs.query({})).map(tab => [tab.id, tab.openerTabId]));
  assert.deepEqual(openers, {2: undefined, 3: 1, 4: 1});
  const typed = await browser.tabs.get(2);
  assert.deepEqual([typed.openerTabId, typed.url], [undefined, "https://example.org/"]);
});

test("split tabs are ordinary tabs, because Chrome does not move them as one", async () => {
  const chrome = fakeChrome({tabs: {query: async () => [{id: 1, url: "https://example.com/", splitViewId: 5}]}});
  const [tab] = await loadCompat(chrome).tabs.query({});
  assert.equal(tab.id, 1);
  assert.equal("splitViewId" in tab, false);
});

test("commands keep the Firefox names the pages look up", async () => {
  const browser = loadCompat(
    fakeChrome({
      commands: {
        getAll: async () => [
          {name: "_execute_action", shortcut: "Ctrl+Shift+."},
          {name: "toggle-sidebar", shortcut: "Ctrl+Shift+S"},
          {name: "open-command-palette", shortcut: "Ctrl+Shift+,"},
        ],
      },
    }),
  );
  const names = (await browser.commands.getAll()).map(command => command.name);
  assert.deepEqual(names, ["_execute_browser_action", "_execute_sidebar_action", "open-command-palette"]);
});

// Loads compat.js and errors.js as the service worker does and returns the Toggle sidebar command listener, the record
// it keeps, what it reports and the warnings it logs.
function loadWorkerCompat(sidePanelOpen) {
  let onCommand;
  const warnings = [];
  const chrome = fakeChrome({
    commands: {getAll: async () => [], onCommand: {addListener: listener => (onCommand = listener)}},
    sessions: {getRecentlyClosed: async () => []},
    sidePanel: {open: sidePanelOpen},
  });
  const {context, reports} = loadWorker(chrome, {console: {error() {}, warn: message => warnings.push(message)}});
  return {
    press: (command, tab) => onCommand(command, tab),
    pressed: context.contextTreeSidebarCommands,
    reports,
    warnings,
  };
}

const settled = () => new Promise(done => setImmediate(done));
// Values made inside the vm context have its prototypes; a copy compares by structure.
const plain = value => JSON.parse(JSON.stringify(value));

test("the Toggle sidebar shortcut opens the side panel in the tab's window and records it", async () => {
  const opened = [];
  const worker = loadWorkerCompat(async options => opened.push(options));
  worker.press("toggle-sidebar", {id: 5, windowId: 7});
  // Chrome counts the shortcut as the user's action only while its event runs.
  assert.equal(opened.length, 1, "the side panel opens inside the command event");
  worker.press("open-command-palette", {id: 5, windowId: 7});
  await settled();
  assert.deepEqual(plain(opened), [{windowId: 7}]);
  assert.deepEqual(plain(worker.pressed.map(({windowId, result}) => ({windowId, result}))), [
    {windowId: 7, result: "opened"},
  ]);
  assert.deepEqual(worker.reports(), []);
});

test("a Toggle sidebar shortcut that opens no side panel says why", async () => {
  const worker = loadWorkerCompat(async () => {
    throw new Error("`sidePanel.open()` may only be called in response to a user gesture.");
  });
  worker.press("toggle-sidebar", {id: 5, windowId: 7});
  worker.press("toggle-sidebar", undefined);
  await settled();
  assert.deepEqual(plain(worker.pressed.map(entry => entry.result)), [
    "failed: `sidePanel.open()` may only be called in response to a user gesture.",
    "no tab",
  ]);
  // A failed open is a fault, which the worker reports; a focused window without a tab, such as DevTools, is only a note.
  assert.deepEqual(worker.reports(), [
    "compat.js: Toggle sidebar: the side panel did not open: Error: `sidePanel.open()` may only be called in response to a user gesture.",
  ]);
  assert.equal(worker.warnings.length, 1);
  assert.match(worker.warnings[0], /has no tab/);
});

test("a Toggle sidebar shortcut for a window that has just closed is recorded, and not reported", async () => {
  const worker = loadWorkerCompat(async () => {
    throw new Error("No window with id: 7.");
  });
  worker.press("toggle-sidebar", {id: 5, windowId: 7});
  await settled();
  assert.deepEqual(plain(worker.pressed.map(entry => entry.result)), ["failed: No window with id: 7."]);
  assert.deepEqual(worker.reports(), []);
});

test("the record of Toggle sidebar presses keeps only the last few", () => {
  const worker = loadWorkerCompat(async () => {});
  for (let i = 0; i < 15; i += 1) worker.press("toggle-sidebar", {id: i, windowId: i});
  assert.deepEqual(plain(worker.pressed.map(entry => entry.windowId)), [5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
});

test("a native host Chrome cannot start fails with Firefox's one message for it; other errors stay as they are", () => {
  const firefox = "No such native application context_tree";
  for (const [chromeMessage, expected] of [
    ["Specified native messaging host not found.", firefox],
    ["Access to the specified native messaging host is forbidden.", firefox],
    ["Native host has exited.", "Native host has exited."],
  ]) {
    let disconnect;
    const chrome = fakeChrome();
    chrome.runtime.connectNative = () => ({onDisconnect: {addListener: listener => (disconnect = listener)}});
    const port = loadCompat(chrome).runtime.connectNative("context_tree");
    let error;
    port.onDisconnect.addListener(closed => (error = closed.error?.message));
    chrome.runtime.lastError = {message: chromeMessage};
    disconnect();
    assert.equal(error, expected);
    assert.equal(port.error.message, expected, "the port the extension holds has it too");
  }
});

test("a tab that goes from the new-tab page to a site has no address until the site answers", async () => {
  const newTab = "chrome://newtab/";
  const list = [
    {id: 1, url: newTab, pendingUrl: "https://example.com/slow"},
    {id: 2, url: newTab},
    {id: 3, url: newTab, pendingUrl: newTab},
    {id: 4, url: "https://example.com/", pendingUrl: "https://example.com/next"},
  ];
  const tabs = await loadCompat(fakeChrome({tabs: {query: async () => list}})).tabs.query({});
  assert.deepEqual(
    tabs.map(({url}) => url),
    ["", newTab, newTab, "https://example.com/"],
  );
  assert.equal(tabs[0].pendingUrl, "https://example.com/slow");
});

// Chrome with one window, 7, that it closes when `close()` is called, as after the user chose to leave its page.
function closingChrome({answers = async () => {}} = {}) {
  const listeners = new Set();
  const open = new Set([7, 8]);
  const chrome = fakeChrome();
  chrome.windows = {
    ...chrome.windows,
    onRemoved: {
      addListener: listener => listeners.add(listener),
      removeListener: listener => listeners.delete(listener),
    },
    get: async id => (open.has(id) ? {id} : Promise.reject(new Error(`No window with id: ${id}.`))),
    remove: answers,
  };
  const close = (id, tells = true) => {
    open.delete(id);
    if (tells) for (const listener of [...listeners]) listener(id);
  };
  return {chrome, close, listeners};
}

const turn = () => new Promise(resolve => setImmediate(resolve));

test("closing a window is answered when the window is gone, as in Firefox, and not while its page still asks", async () => {
  const {chrome, close, listeners} = closingChrome();
  const browser = loadCompat(chrome);
  let answered = false;
  const removed = browser.windows.remove(7).then(() => {
    answered = true;
  });
  await turn();
  assert.equal(answered, false, "Chrome has answered, and the window is still open");
  close(8);
  await turn();
  assert.equal(answered, false, "another window closed");
  close(7);
  await removed;
  assert.equal(listeners.size, 0, "nothing is left to listen");
  assert.equal(
    await browser.windows.get(8).catch(error => error.message),
    "No window with id: 8.",
    "the rest is Chrome's",
  );
});

test("a window that is gone when Chrome has answered is closed, and one that Chrome refuses to close is refused", async () => {
  const gone = closingChrome();
  gone.chrome.windows.remove = async id => gone.close(id, false);
  await loadCompat(gone.chrome).windows.remove(7);
  assert.equal(gone.listeners.size, 0);

  const refused = closingChrome({answers: async id => Promise.reject(new Error(`No window with id: ${id}.`))});
  await assert.rejects(loadCompat(refused.chrome).windows.remove(9), /No window with id: 9\./);
  assert.equal(refused.listeners.size, 0);
});

test("closing tabs is answered when they are gone, or after a while if a page keeps one open", async () => {
  const timers = [];
  const globals = {
    setTimeout: (run, ms) => timers.push({run, ms}),
    clearTimeout: id => {
      timers[id - 1].cleared = true;
    },
  };
  let close;
  const chrome = fakeChrome();
  chrome.tabs.remove = ids =>
    new Promise((resolve, reject) => {
      close = error => (error ? reject(error) : resolve(ids));
    });
  const browser = loadCompat(chrome, globals);

  // The tabs close: the answer is empty, as Firefox's.
  const closed = browser.tabs.remove([1, 2]);
  close();
  assert.equal(await closed, undefined);
  assert.deepEqual([timers[0].ms, timers[0].cleared], [5000, true]);

  // A page asks, and its user does not answer, or stays: the wait ends, and the answer has Chrome's own, for later.
  let answer;
  const kept = browser.tabs.remove(3).then(value => {
    answer = value;
  });
  await turn();
  assert.equal(answer, undefined);
  timers[1].run();
  await kept;
  let gone = false;
  void answer.closed.then(() => {
    gone = true;
  });
  await turn();
  assert.equal(gone, false, "the tab is still open");
  close();
  await turn();
  assert.equal(gone, true, "the user left the page after all");

  // Chrome refuses.
  const refused = browser.tabs.remove(4);
  close(new Error("No tab with id: 4."));
  await assert.rejects(refused, /No tab with id: 4\./);
  assert.equal(timers[2].cleared, true);
});
