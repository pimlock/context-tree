"use strict";

// Windows and blank tabs that Context Tree opens for itself, and closes again: whatever the user does in them meanwhile
// stays, and no tab is lost when the user closes such a window (#477, #478). Each test does it before every single call
// to the browser.

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {createFirefox, loadBackground, settle, tab} = require("./helpers/firefox");
const {connectHost} = require("./helpers/native");

const MINE = "https://example.com/mine";
const TABS = ["w1", "w2", "t1"];

async function browserWith({live = ["work"], tool = false} = {}) {
  const context = (id, name, ids) => ({id, name, tabs: ids.map((key, at) => tab(key, null, {active: at === 0}))});
  const firefox = createFirefox({
    live,
    contexts: {
      work: context("work", "Work", ["w1", "w2"]),
      trip: context("trip", "Trip", ["t1"]),
      empty: context("empty", "Empty", []),
    },
  });
  // A tab without an address shows the new tab page, as in Firefox.
  const {create} = firefox.browser.tabs;
  firefox.browser.tabs.create = options => create({url: "about:newtab", ...options});
  // The waits between two looks at a tab are shorter, as there are so many moments.
  const quickly = (run, ms) => {
    const timer = setTimeout(run, {50: 2, 500: 5}[ms] ?? ms);
    return ms >= 10000 ? timer.unref() : timer;
  };
  const background = loadBackground(firefox, {globals: {setTimeout: quickly}});
  await background.idle();
  await settle();
  const h = {firefox, background, openTab: create};
  h.windowOf = id => [...firefox.windows.values()].find(win => win.contextId === id)?.id;
  h.nativeIn = id => firefox.windowTabs(h.windowOf(id));
  h.request = (method, params) => background.request(method, params);
  if (tool) {
    const host = await connectHost(firefox, background);
    const client = host.client("Agent", {write: true});
    await client.pair();
    const settings = (name, params = {}) => background.message("options.html", {apiSettings: name, ...params});
    const [{id: clientId}] = (await settings("status")).result.clients;
    const scopes = {allContexts: true, contextIds: [], notes: true, parked: true, write: true};
    await settings("approve-pairing", {clientId, scopes, autoApprove: []});
    h.propose = async operations => {
      const reply = await client.call("action.submit", {operations, idempotencyKey: "1".repeat(32)});
      assert.equal(reply.ok, true, JSON.stringify(reply));
      h.run = () => settings("approve-action", {actionId: reply.result.actionId});
    };
  }
  return h;
}

// What the user does in a window that was not there before. Returns false while there is none.
const newWindow = ({firefox, before}) => [...firefox.windows.values()].find(({id}) => !before.has(id))?.id;
const blankIn = ({firefox}, windowId) => firefox.windowTabs(windowId).find(({url}) => /^about:/.test(url));
const opensPage = {
  what: "opens a page there",
  act: async h => {
    const windowId = newWindow(h);
    if (!windowId) return false;
    await h.raw.tabs.create({windowId, url: MINE, active: true});
  },
  // A context's window closes as a whole, right after its tabs were looked at.
  skips: ["windows.remove"],
};
const goesToPage = {
  what: "goes to a page in its blank tab",
  act: async h => {
    const windowId = newWindow(h);
    const blank = windowId && blankIn(h, windowId);
    if (!blank) return false;
    Object.assign(h.firefox.tabs.get(blank.id), {url: MINE, title: "Mine"});
  },
  // Between the last look at a tab and its removal, nothing can help.
  skips: ["tabs.remove", "windows.remove"],
};
const pinsBlank = {
  what: "pins its blank tab",
  act: async h => {
    const windowId = newWindow(h);
    const blank = windowId && blankIn(h, windowId);
    if (!blank) return false;
    h.pinned = blank.id;
    Object.assign(h.firefox.tabs.get(blank.id), {pinned: true});
  },
  skips: ["tabs.remove", "windows.remove"],
};
const closesWindow = {
  what: "closes it",
  act: async h => {
    const windowId = newWindow(h);
    if (!windowId) return false;
    await h.raw.tabs.remove(h.firefox.windowTabs(windowId).map(({id}) => id));
  },
};

const WATCHED = {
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

// Lets `act` happen before the browser's call number `moment`. Returns whether it did, and how many calls there were.
function watch(h, moment, {act, skips = []}) {
  const area = name => (name === "storage" ? h.firefox.browser.storage.local : h.firefox.browser[name]);
  const state = {calls: 0, done: false};
  h.raw = {};
  for (const [name, methods] of Object.entries(WATCHED)) {
    h.raw[name] = {...area(name)};
    for (const method of methods) {
      const call = area(name)[method];
      if (!call) continue;
      area(name)[method] = async (...args) => {
        const isDue = !state.done && state.calls++ >= moment && !skips.includes(`${name}.${method}`);
        if (isDue && !state.isActing) {
          state.isActing = true;
          const call = state.calls;
          state.done = (await act(h)) !== false;
          if (state.done) state.doneAt = call;
          state.isActing = false;
        }
        return call.apply(area(name), args);
      };
    }
  }
  return state;
}

function places({firefox}) {
  const saved = Object.values(firefox.storage["contexts.v1"]).flatMap(({tabs}) => tabs);
  const archived = Object.values(firefox.storage["archivedContexts.v1"] ?? {}).flatMap(({tabs}) => tabs);
  const stored = [...saved, ...archived];
  const open = [...firefox.tabs.values()];
  return {
    ids: new Set([...stored.map(({id}) => id), ...open.map(({metadata}) => metadata?.id)]),
    savedIds: new Set(stored.map(({id}) => id)),
    urls: new Set([...stored, ...open].map(({url}) => url)),
    open: new Set(open.map(({id}) => id)),
    hasPinned: stored.some(({url, pinned}) => pinned && /^about:/.test(url)),
  };
}

// The request that meets it reports it, in the moments in which it gets that far. The saves after a storage that fails
// fail too, and an auto-save reports that.
const failsAt = (h, object, method, matches) => {
  const error = "Disk full";
  h.background.allowReports(/^(request [\w.-]+|saveChangedWindows): Error: Disk full$/);
  const call = object[method];
  object[method] = async (...args) => {
    if (matches(...args)) throw new Error(error);
    return call.apply(object, args);
  };
};

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async check => {
  for (let round = 0; round < 1000 && !check(); round++) await wait(5);
};

const SCENARIOS = {
  "parking the last window fails": async () => {
    const h = await browserWith();
    const windowId = h.windowOf("work");
    failsAt(h, h.firefox.browser.windows, "remove", id => id === windowId);
    h.run = () => h.request("context.park", {windowId});
    return h;
  },
  "archiving the last window fails": async () => {
    const h = await browserWith();
    const windowId = h.windowOf("work");
    failsAt(h, h.firefox.browser.windows, "remove", id => id === windowId);
    h.run = () => h.request("context.archive", {contextId: "work", windowId});
    return h;
  },
  "a context opens": async () => {
    const h = await browserWith();
    h.run = () => h.request("context.open", {contextId: "trip"});
    return h;
  },
  "opening a context fails before its tabs are there": async () => {
    const h = await browserWith();
    failsAt(h, h.firefox.browser.tabs, "create", ({url}) => /^https/.test(url) && url !== MINE);
    h.run = () => h.request("context.open", {contextId: "trip"});
    return h;
  },
  "opening a context fails at the end": async () => {
    const h = await browserWith();
    failsAt(h, h.firefox.browser.sessions, "setWindowValue", (_, key, value) => key === "context" && value === "trip");
    h.run = () => h.request("context.open", {contextId: "trip"});
    return h;
  },
  "creating a context fails": async () => {
    const h = await browserWith();
    failsAt(h, h.firefox.browser.storage.local, "set", values => values["contexts.v1"]);
    h.run = () => h.request("context.create", {name: "New"});
    return h;
  },
  "moving a tab to a new context": async () => {
    const h = await browserWith();
    const params = {windowId: h.windowOf("work"), newContextName: "New", tabIds: ["w2"]};
    h.run = () => h.request("tab.move", params);
    return h;
  },
  "moving all tabs to an empty context": async () => {
    const h = await browserWith();
    const params = {windowId: h.windowOf("work"), contextId: "empty", tabIds: ["w1", "w2"]};
    h.run = () => h.request("tab.move", params);
    return h;
  },
  "a move to a new context fails": async () => {
    const h = await browserWith();
    failsAt(h, h.firefox.browser.storage.local, "set", values => values["contexts.v1"]);
    const params = {windowId: h.windowOf("work"), newContextName: "New", tabIds: ["w2"]};
    h.run = () => h.request("tab.move", params);
    return h;
  },
  "a window for a move can't be named": async () => {
    const h = await browserWith();
    failsAt(h, h.firefox.browser.sessions, "setWindowValue", (_, key, value) => key === "context" && value === "empty");
    const params = {windowId: h.windowOf("work"), contextId: "empty", tabIds: ["w2"]};
    h.run = () => h.request("tab.move", params);
    return h;
  },
  "a tool moves a tab into an empty context": async () => {
    const h = await browserWith({tool: true});
    await h.propose([{type: "move", source: "Work", destination: "Empty", tabIds: ["w2"]}]);
    return h;
  },
  "a tool moves all tabs into an empty context": async () => {
    const h = await browserWith({tool: true});
    await h.propose([{type: "move", source: "Work", destination: "Empty", tabIds: ["w1", "w2"]}]);
    return h;
  },
  "a tool moves a tab out of a parked context": async () => {
    const h = await browserWith({tool: true});
    await h.propose([{type: "move", source: "Trip", destination: "Work", tabIds: ["t1"]}]);
    return h;
  },
  "a tool's move into an empty context fails": async () => {
    const h = await browserWith({tool: true});
    await h.propose([{type: "move", source: "Work", destination: "Empty", tabIds: ["w2"]}]);
    failsAt(h, h.firefox.browser.tabs, "move", (_, {windowId}) => windowId !== h.windowOf("work"));
    return h;
  },
  "a window for a tool's move can't be named": async () => {
    const h = await browserWith({tool: true});
    await h.propose([{type: "move", source: "Work", destination: "Empty", tabIds: ["w2"]}]);
    failsAt(h, h.firefox.browser.sessions, "setWindowValue", (_, key, value) => key === "context" && value === "empty");
    return h;
  },
  // In these, the window with the blank tab is there from the start.
  "opening a context closes the blank window that parking left": async () => {
    const h = await browserWith();
    h.before = new Set();
    assert.equal((await h.request("context.park", {windowId: h.windowOf("work")})).ok, true);
    h.run = () => h.request("context.open", {contextId: "work"});
    return h;
  },
  "a move into the open window of an empty context": async () => {
    const h = await browserWith();
    h.before = new Set(h.firefox.windows.keys());
    assert.equal((await h.request("context.open", {contextId: "empty"})).ok, true);
    const params = {windowId: h.windowOf("work"), contextId: "empty", tabIds: ["w2"]};
    h.run = () => h.request("tab.move", params);
    return h;
  },
  "undoing the close of a whole window": async () => {
    const h = await browserWith({live: ["work", "trip"]});
    const windowId = h.windowOf("work");
    const {result} = await h.request("tab.close", {windowId, tabIds: ["w1", "w2"], record: true});
    h.before = new Set(h.firefox.windows.keys());
    assert.equal((await h.request("context.open", {contextId: "work"})).ok, true);
    h.run = () => h.request("branch.undo", {record: result.record});
    return h;
  },
  "undoing the close of a whole window fails": async () => {
    const h = await browserWith({live: ["work", "trip"]});
    const windowId = h.windowOf("work");
    const ids = h.nativeIn("work").map(({metadata}) => metadata.id);
    const {result} = await h.request("tab.close", {windowId, tabIds: ids, record: true});
    failsAt(h, h.firefox.browser.windows, "update", (_, {focused}) => focused);
    h.run = () => h.request("branch.undo", {record: result.record});
    return h;
  },
};

for (const [name, make] of Object.entries(SCENARIOS)) {
  for (const user of [opensPage, goesToPage, pinsBlank, closesWindow]) {
    test(`${name}, and the user ${user.what}: nothing is lost, whatever the moment`, async () => {
      const wrong = [];
      let happened = 0;
      let next;
      for (let moment = 0; ; moment = next) {
        const h = await make();
        h.before ??= new Set(h.firefox.windows.keys());
        const state = watch(h, moment, user);
        await h.run();
        await h.background.idle();
        await settle();
        if (state.done) happened++;
        const {ids, savedIds, urls, open, hasPinned} = places(h);
        const lost = TABS.filter(id => !ids.has(id));
        if (lost.length) wrong.push(`${moment}: ${lost} lost`);
        if (state.done && [opensPage, goesToPage].includes(user) && !urls.has(MINE)) wrong.push(`${moment}: page lost`);
        if (state.done && user === pinsBlank && !open.has(h.pinned) && !hasPinned)
          wrong.push(`${moment}: pinned tab lost`);
        if (user === closesWindow) {
          const unsaved = TABS.filter(id => !savedIds.has(id));
          if (unsaved.length) wrong.push(`${moment}: ${unsaved} not saved`);
        }
        if (!state.done) break;
        // Until it could happen, every moment is the same one.
        next = Math.max(moment + 1, state.doneAt);
        assert.ok(moment < 2000);
      }
      assert.deepEqual(wrong, []);
      if (user === opensPage) assert.ok(happened > 0, "it could happen");
    });
  }
}

// Firefox with browser.tabs.closeWindowWithLastTab off: when a window's last tab closes, a new tab comes in its place, which
// shows the new tab page a moment later.
const OTHER = "moz-extension://other";
function keepsEmptiedWindows(h, newTab, isSlow = false) {
  const {tabs} = h.firefox.browser;
  const pageOf = typeof newTab === "function" ? newTab : () => newTab;
  const {create, remove} = tabs;
  const openNewTab = async options => {
    const made = await h.openTab({...options, url: "about:blank"});
    Object.assign(h.firefox.tabs.get(made.id), {url: "about:blank", status: "loading"});
    setTimeout(() => {
      const item = h.firefox.tabs.get(made.id);
      if (item?.url !== "about:blank") return;
      const url = pageOf();
      Object.assign(item, {url, status: isSlow && !h.isLoaded ? "loading" : "complete"});
    }, 5);
    return made;
  };
  tabs.create = options => (options.url ? create(options) : openNewTab(options));
  tabs.remove = async ids => {
    const closing = new Set([ids].flat());
    for (const windowId of new Set([...closing].map(id => h.firefox.tabs.get(id)?.windowId))) {
      if (windowId && h.firefox.windowTabs(windowId).every(({id}) => closing.has(id))) {
        await openNewTab({windowId, active: true});
      }
    }
    return remove(ids);
  };
}

let random = 0;
const NEW_TAB_PAGES = {
  "Firefox's own page": "about:newtab",
  "an extension's page": `${OTHER}/newtab.html`,
  "a page that goes on to a site": "https://home.example/start",
  "a page with another address each time": () => `${OTHER}/newtab.html#${++random}`,
};
for (const [kind, newTab] of Object.entries(NEW_TAB_PAGES)) {
  test(`no window of ours stays when Firefox keeps emptied windows, with ${kind} (#477)`, async () => {
    for (const [name, make] of Object.entries(SCENARIOS)) {
      const windowsAfter = async keeps => {
        const h = await make();
        if (keeps) keepsEmptiedWindows(h, newTab);
        await h.run();
        await h.background.idle();
        await new Promise(resolve => setTimeout(resolve, 60));
        assert.deepEqual(
          h.firefox.recentlyClosed.filter(({window}) => window?.tabs.some(({url}) => /other|home\.example/.test(url))),
          [],
          `${name}: Firefox's list of closed windows has no new tab page`,
        );
        const {windows, windowTabs} = h.firefox;
        const nameOf = id => (id ? h.firefox.storage["contexts.v1"][id]?.name : null);
        const shown = [...windows.values()].map(win => [nameOf(win.contextId), windowTabs(win.id).map(({url}) => url)]);
        const saved = Object.values(h.firefox.storage["contexts.v1"]).map(context => [
          context.name,
          context.tabs.map(({url}) => url),
        ]);
        return {shown, saved};
      };
      assert.deepEqual(await windowsAfter(true), await windowsAfter(false), name);
    }
  });
}

test("Firefox's full list of closed windows keeps the user's when ours closes (#477)", async () => {
  for (const newTab of Object.values(NEW_TAB_PAGES)) {
    const h = await SCENARIOS["opening a context closes the blank window that parking left"]();
    keepsEmptiedWindows(h, newTab);
    const {firefox} = h;
    const mine = ["one", "two", "three"].map(id => ({window: {sessionId: id, tabs: [{url: MINE}]}}));
    firefox.recentlyClosed.splice(0, Number.POSITIVE_INFINITY, ...mine);
    // Firefox lists a window with a page in it first, and drops the oldest one.
    const {remove} = firefox.browser.windows;
    firefox.browser.windows.remove = async id => {
      const pages = firefox.windowTabs(id).filter(({url}) => url !== "about:blank" && url !== "about:newtab");
      const windows = () => firefox.recentlyClosed.filter(({window}) => window);
      if (pages.length) firefox.recentlyClosed.unshift({window: {sessionId: `closed ${id}`, tabs: pages}});
      if (windows().length > 3) firefox.recentlyClosed.splice(firefox.recentlyClosed.indexOf(windows().at(-1)), 1);
      await remove(id);
    };
    await h.run();
    await h.background.idle();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(firefox.windows.size, 1);
    const left = firefox.recentlyClosed.flatMap(({window}) => (window ? [window.sessionId] : []));
    assert.deepEqual(left, ["one", "two", "three"]);
  }
});

test("a page of the extension that has the new tab page stays, and so does a new tab page that was used (#477)", async () => {
  const scenario = SCENARIOS["opening a context closes the blank window that parking left"];
  const uses = {
    "a page of the extension": item => Object.assign(item, {url: `${OTHER}/options.html`, status: "complete"}),
    "a page": item => Object.assign(item, {url: MINE, status: "complete"}),
    "a page behind the # of the same address": item =>
      Object.assign(item, {url: `${OTHER}/newtab.html#/options`, status: "complete"}),
    "a page of an extension with changing addresses": item =>
      Object.assign(item, {url: `${OTHER}/newtab.html#/options`, status: "complete"}),
    "another page of the site": item => Object.assign(item, {url: "https://home.example/other", status: "complete"}),
    // It still shows the page before it.
    "an address typed on the site": item => Object.assign(item, {url: "https://home.example/start", status: "loading"}),
    "a pin": item => Object.assign(item, {url: `${OTHER}/newtab.html`, status: "complete", pinned: true}),
    "a note": item => {
      const metadata = {id: "noted", parentId: null, note: "Later"};
      Object.assign(item, {url: `${OTHER}/newtab.html`, status: "complete", metadata});
    },
  };
  // The page for new tabs, where it isn't `newtab.html`.
  const pages = {
    "a page of an extension with changing addresses": NEW_TAB_PAGES["a page with another address each time"],
    "another page of the site": NEW_TAB_PAGES["a page that goes on to a site"],
    "an address typed on the site": NEW_TAB_PAGES["a page that goes on to a site"],
  };
  for (const [what, use] of Object.entries(uses)) {
    const h = await scenario();
    const [spare] = h.firefox.windows.keys();
    const [blank] = h.firefox.windowTabs(spare);
    keepsEmptiedWindows(h, pages[what] ?? `${OTHER}/newtab.html`);
    const {tabs} = h.firefox.browser;
    const {remove} = tabs;
    let used;
    tabs.remove = async ids => {
      await remove(ids);
      const [item] = h.firefox.windowTabs(spare);
      if (used || !item || item.id === blank.id) return;
      used = item;
      use(h.firefox.tabs.get(item.id));
    };
    await h.run();
    await h.background.idle();
    // It waits longest for a page that loads.
    await until(() => h.firefox.windowTabs(spare).length < 2);
    assert.deepEqual(
      h.firefox.windowTabs(spare).map(({id}) => id),
      [used.id],
      `${what}: it stays, alone`,
    );
  }
});

const MOMENTS = [opensPage, goesToPage, closesWindow].flatMap(user =>
  ["an extension's page", "a page that goes on to a site"].map(kind => [user, kind]),
);
for (const [user, kind] of MOMENTS) {
  test(`new tabs show ${kind}, and the user ${user.what}: nothing is lost, whatever the moment (#477)`, async () => {
    let next;
    for (let moment = 0; ; moment = next) {
      const h = await SCENARIOS["opening a context closes the blank window that parking left"]();
      const newTab = NEW_TAB_PAGES[kind];
      keepsEmptiedWindows(h, newTab);
      const act = async () => {
        const [spare] = h.firefox.windowTabs([...h.firefox.windows.keys()][0]);
        // The user goes on from the page that came in place of the blank tab.
        if (user !== goesToPage || spare?.url !== newTab) return user.act(h);
        Object.assign(h.firefox.tabs.get(spare.id), {url: MINE, title: "Mine"});
      };
      const state = watch(h, moment, {...user, act});
      await h.run();
      await h.background.idle();
      await settle();
      if (!state.done) break;
      const {ids, urls} = places(h);
      assert.deepEqual(
        TABS.filter(id => !ids.has(id)),
        [],
        `${moment}`,
      );
      if (user !== closesWindow) assert.ok(urls.has(MINE), `${moment}: the page is there`);
      next = Math.max(moment + 1, state.doneAt);
    }
  });
}

// The pages load until `finish`.
const slowSpare = async () => {
  const h = await SCENARIOS["opening a context closes the blank window that parking left"]();
  keepsEmptiedWindows(h, NEW_TAB_PAGES["a page that goes on to a site"], true);
  const [spare] = h.firefox.windows.keys();
  const finish = () => {
    h.isLoaded = true;
    for (const tab of h.firefox.tabs.values()) tab.status = "complete";
  };
  return {h, spare, finish};
};

test("a spare window whose new tab goes to a slow site closes once the page has loaded (#482)", async () => {
  const {h, spare, finish} = await slowSpare();
  assert.equal((await h.run()).ok, true);
  assert.equal(h.firefox.windows.has(spare), true, "nothing else waits for it");
  // Another request meanwhile.
  assert.equal((await h.request("context.open", {contextId: "trip"})).ok, true);
  finish();
  await until(() => !h.firefox.windows.has(spare));
  assert.equal(h.firefox.windows.has(spare), false);
  assert.equal(h.firefox.windows.size, 2);
});

test("a spare window that was used while its page loaded stays, without the tabs opened to compare (#482)", async () => {
  const uses = {
    "the user goes there": (h, spare) => {
      for (const win of h.firefox.windows.values()) win.focused = win.id === spare;
    },
    "a pin": (_h, _spare, tab) => {
      tab.pinned = true;
    },
    "another page": (_h, _spare, tab) => {
      tab.url = MINE;
    },
    "a page that loads for ever": () => {},
  };
  for (const [what, use] of Object.entries(uses)) {
    const {h, spare, finish} = await slowSpare();
    await h.run();
    const [{id}] = h.firefox.windowTabs(spare);
    use(h, spare, h.firefox.tabs.get(id));
    if (what !== "a page that loads for ever") finish();
    const left = () => h.firefox.windowTabs(spare).map(tab => tab.id);
    await until(() => left().length < 2);
    await wait(20);
    assert.deepEqual(left(), [id], what);
  }
});

for (const user of [opensPage, goesToPage]) {
  test(`new tabs go to a slow site, and the user ${user.what}: nothing is lost, whatever the moment (#482)`, async () => {
    let next;
    for (let moment = 0; ; moment = next) {
      const {h, spare, finish} = await slowSpare();
      const act = async () => {
        const [first] = h.firefox.windowTabs(spare);
        if (user !== goesToPage || !first?.url.startsWith("https://home")) return user.act(h);
        Object.assign(h.firefox.tabs.get(first.id), {url: MINE, title: "Mine", status: "complete"});
      };
      const state = watch(h, moment, {...user, act});
      await h.run();
      finish();
      await until(() => h.firefox.windowTabs(spare).length < 2 || state.done);
      await wait(10);
      await h.background.idle();
      if (!state.done) break;
      assert.ok(places(h).urls.has(MINE), `${moment}: the page is there`);
      next = Math.max(moment + 1, state.doneAt);
    }
  });
}

test("a palette in a tab that closes when its window is about to does not stop parking (#477)", async () => {
  const h = await browserWith();
  const {browser} = h.firefox;
  const windowId = h.windowOf("work");
  const palette = await browser.tabs.create({windowId, url: "moz-extension://test/contexts.html", active: false});
  browser.runtime.sendMessage = async message => {
    if (message.windowClosing !== windowId) return;
    await browser.tabs.remove(palette.id);
    // Firefox shows the next tab, which was unloaded.
    Object.assign(h.firefox.tabs.get(h.nativeIn("work")[0].id), {url: "about:blank", status: "loading"});
  };
  assert.equal((await h.request("context.park", {windowId})).ok, true);
  assert.equal(h.windowOf("work"), undefined);
});
