// chrome/replaced-tabs.js: Chrome gives a tab a new ID when it unloads it, and what is kept by the old ID goes to the new
// one: the tab's values in storage.session, and what the extension's scripts have in memory.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {join} from "node:path";
import {test} from "node:test";
import vm from "node:vm";
import {chromeErrors} from "../../chrome/build.mjs";

const require = createRequire(import.meta.url);
const {backgroundScripts, createFirefox, loadBackground, source} = require("../helpers/firefox.js");

const ROOT = join(import.meta.dirname, "..", "..");
const read = file => readFileSync(join(ROOT, file), "utf8");
const REPLACED = read("chrome/replaced-tabs.js");
const COMPAT = read("chrome/compat.js");
const ERRORS = chromeErrors(read("extension/errors.js"), JSON.parse(read("extension/_locales/en/messages.json")));
const PREFIX = "ct.session.";
const plain = value => structuredClone(value);
const turn = () => new Promise(done => setImmediate(done));

// The worker with replaced-tabs.js, compat.js and errors.js, and a Chrome whose tabs are `open`. `replace` is what Chrome
// does to a tab that it unloads. `reports()` has what the worker reported: "where: error".
function startWorker({open = [1, 2, 3], stored = {}} = {}) {
  const listeners = {replaced: [], removed: [], created: []};
  const on = list => ({addListener: listener => list.push(listener), removeListener() {}, hasListener: () => false});
  const quiet = on([]);
  const live = new Set(open);
  const calls = [];
  const fails = {};
  const session = {
    get: async keys => {
      if (fails.get) throw new Error(fails.get);
      if (keys === null) return plain(stored);
      return plain(Object.fromEntries([keys].flat().flatMap(key => (key in stored ? [[key, stored[key]]] : []))));
    },
    set: async values => {
      calls.push(["set", ...Object.keys(values)]);
      Object.assign(stored, plain(values));
    },
    remove: async keys => {
      calls.push(["remove", ...[keys].flat()]);
      for (const key of [keys].flat()) delete stored[key];
    },
  };
  const chrome = {
    runtime: {onMessage: quiet, getManifest: () => ({})},
    windows: {getAll: async () => [], onRemoved: quiet},
    tabs: {
      onCreated: on(listeners.created),
      onUpdated: quiet,
      onRemoved: on(listeners.removed),
      onReplaced: on(listeners.replaced),
      get: async id => {
        if (!live.has(id)) throw new Error(`No tab with id: ${id}.`);
        return {id, windowId: 1, ...chrome.tabs.details?.[id]};
      },
    },
    storage: {onChanged: quiet, session},
    sessions: {getRecentlyClosed: async () => []},
    commands: {getAll: async () => [], onCommand: quiet},
  };
  class ServiceWorkerGlobalScope {}
  const context = vm.createContext({
    chrome,
    ServiceWorkerGlobalScope,
    console: {error() {}, warn() {}},
    setTimeout,
    clearTimeout,
  });
  context.self = Object.create(ServiceWorkerGlobalScope.prototype);
  for (const script of [REPLACED, COMPAT, ERRORS]) vm.runInContext(script, context);
  const swap = (added, removed) => {
    live.delete(removed);
    live.add(added);
  };
  return {
    chrome,
    browser: vm.runInContext("browser", context),
    stored,
    calls,
    fails,
    listeners,
    swap,
    replace(added, removed) {
      swap(added, removed);
      for (const listener of listeners.replaced) listener(added, removed);
    },
    reports: () => [...vm.runInContext("reportedErrors.map(({where, error}) => where + ': ' + error)", context)],
  };
}

test("the values of a tab that Chrome unloads go to its new ID, before anyone can read them there", async () => {
  const worker = startWorker();
  const {browser, stored} = worker;
  await browser.sessions.setTabValue(2, "node", {id: "b", label: "Named", note: "A note"});
  await browser.sessions.setTabValue(2, "firstLook", {page: "hash"});
  await browser.sessions.setTabValue(3, "node", {id: "c"});

  worker.replace(7, 2);
  // Asked in the same moment as Chrome tells, as the extension's scripts do for the events that follow.
  assert.deepEqual(plain(await browser.sessions.getTabValue(7, "node")), {id: "b", label: "Named", note: "A note"});
  assert.deepEqual(plain(await browser.sessions.getTabValue(7, "firstLook")), {page: "hash"});
  assert.deepEqual(
    Object.keys(stored)
      .filter(key => key.startsWith(PREFIX))
      .sort(),
    [`${PREFIX}tab.3.node`, `${PREFIX}tab.7.firstLook`, `${PREFIX}tab.7.node`],
  );
  assert.deepEqual(plain(await browser.sessions.getTabValue(3, "node")), {id: "c"}, "another tab keeps its own");
  await assert.rejects(browser.sessions.getTabValue(2, "node"), {message: "Invalid tab ID: 2"});
  await assert.rejects(browser.sessions.setTabValue(2, "node", {id: "late"}), {message: "Invalid tab ID: 2"});
  assert.deepEqual(worker.reports(), []);
});

test("what is written for the new ID right away is not replaced by the older values", async () => {
  const worker = startWorker();
  const {browser} = worker;
  await browser.sessions.setTabValue(2, "node", {id: "b", label: "Before"});
  worker.replace(7, 2);
  const written = browser.sessions.setTabValue(7, "node", {id: "b", label: "After"});
  const removed = browser.sessions.removeTabValue(7, "firstLook");
  await Promise.all([written, removed]);
  assert.deepEqual(plain(await browser.sessions.getTabValue(7, "node")), {id: "b", label: "After"});
});

test("a tab that is unloaded, loaded and unloaded again has its values under its last ID", async () => {
  const worker = startWorker();
  const {browser, stored} = worker;
  await browser.sessions.setTabValue(2, "node", {id: "b"});
  worker.replace(7, 2);
  worker.replace(8, 7);
  assert.deepEqual(plain(await browser.sessions.getTabValue(8, "node")), {id: "b"});
  assert.deepEqual(
    Object.keys(stored).filter(key => key.startsWith(PREFIX)),
    [`${PREFIX}tab.8.node`],
  );
});

test("a tab that closes right after it got a new ID leaves no values behind", async () => {
  const worker = startWorker();
  const {browser, stored} = worker;
  await browser.sessions.setTabValue(2, "node", {id: "b"});
  worker.replace(7, 2);
  for (const listener of worker.listeners.removed) listener(7, {windowId: 1, isWindowClosing: false});
  for (let turns = 0; turns < 5; turns++) await turn();
  assert.deepEqual(
    Object.keys(stored).filter(key => key.startsWith(PREFIX)),
    [],
  );
  assert.deepEqual(worker.reports(), []);
});

test("tabs.discard moves the values by Chrome's answer too, and a tab is moved once", async () => {
  const worker = startWorker();
  const {browser, chrome} = worker;
  await browser.sessions.setTabValue(2, "node", {id: "b"});
  await browser.sessions.setTabValue(3, "node", {id: "c"});
  worker.calls.length = 0;
  // 2 gets a new ID, and Chrome's event comes after its answer, or not at all. 3 keeps its ID, as with WebContentsDiscard.
  chrome.tabs.discard = async id => {
    if (id !== 2) return {id, discarded: true};
    worker.swap(7, 2);
    return {id: 7, discarded: true};
  };
  assert.deepEqual(plain(await browser.tabs.discard([2, 3])), [undefined, undefined], "as Firefox, it answers nothing");
  assert.deepEqual(plain(await browser.sessions.getTabValue(7, "node")), {id: "b"});
  assert.deepEqual(plain(await browser.sessions.getTabValue(3, "node")), {id: "c"});
  for (const listener of worker.listeners.replaced) listener(7, 2);
  await turn();
  assert.deepEqual(worker.calls, [
    ["set", `${PREFIX}tab.7.node`],
    ["remove", `${PREFIX}tab.2.node`],
  ]);
  assert.deepEqual(worker.reports(), []);
});

test("values that could not be moved are reported, and the tab is read as it is", async () => {
  const worker = startWorker();
  const {browser} = worker;
  await browser.sessions.setTabValue(2, "node", {id: "b"});
  const {get} = worker.chrome.storage.session;
  worker.chrome.storage.session.get = async keys => {
    if (keys === null) throw new Error("made up in the storage");
    return get(keys);
  };
  worker.replace(7, 2);
  assert.equal(await browser.sessions.getTabValue(7, "node"), undefined);
  assert.deepEqual(worker.reports(), [
    "replaced-tabs.js: move the tab's values to its new ID: Error: made up in the storage",
  ]);
});

test("a new-tab page that Chrome unloads is still one that it does not list when it closes, and has no opener", async () => {
  const worker = startWorker();
  const {browser, chrome, stored} = worker;
  browser.tabs.onCreated.addListener(() => {});
  for (const listener of worker.listeners.created)
    listener({id: 2, windowId: 1, openerTabId: 1, url: "chrome://newtab/"});
  await turn();
  assert.deepEqual(stored["ct.newTabs"], [2]);
  worker.replace(7, 2);
  await turn();
  assert.deepEqual(stored["ct.newTabs"], [7]);
  // The user has gone to a page there since.
  chrome.tabs.details = {7: {openerTabId: 1, url: "https://example.com/"}};
  assert.equal((await browser.tabs.get(7)).openerTabId, undefined);
});

test("the values move in the queue of session-copy.js, after it has given them to the old ID", async () => {
  const stored = {};
  const moved = [];
  let queue = Promise.resolve();
  const copy = {
    inTurn: task => {
      const result = queue.then(task);
      queue = result.catch(() => {});
      return result;
    },
    saveSoon: () => moved.push("save"),
  };
  const replaced = [];
  const chrome = {
    tabs: {onReplaced: {addListener: listener => replaced.push(listener)}, onRemoved: {addListener() {}}},
    storage: {
      session: {
        get: async () => plain(stored),
        set: async values => void Object.assign(stored, plain(values)),
        remove: async keys => {
          for (const key of keys) delete stored[key];
        },
      },
    },
  };
  const context = vm.createContext({});
  vm.runInContext(REPLACED, context);
  const tabs = vm.runInContext("replacedTabs", context)(chrome, PREFIX, () => error => moved.push(error.message), copy);
  // The copy has found the window of tab 2 again, and gives the tab its values. Chrome unloads the tab meanwhile.
  const given = copy.inTurn(async () => {
    await turn();
    stored[`${PREFIX}tab.2.node`] = {id: "b"};
  });
  for (const listener of replaced) listener(7, 2);
  await tabs.arrived(7);
  await given;
  assert.deepEqual(plain(stored), {[`${PREFIX}tab.7.node`]: {id: "b"}});
  assert.deepEqual(moved, ["save"], "and the copy is saved again");
  assert.equal(tabs.arrived(7), undefined, "nobody waits once the values are there");
});

// The extension's background scripts, as Firefox loads them, with replaced-tabs.js in the same scope, as the worker has
// it. `replace` does what Chrome and the shim do to an unloaded tab: the tab and its values get a new ID.
const node = (id, parentId = null, extra = {}) => ({
  id,
  parentId,
  folded: false,
  label: null,
  openedAt: null,
  lastUsedAt: null,
  note: "",
  ...extra,
});
const page = (id, extra = {}) => ({url: `https://example.com/${id}`, title: id, ...extra});

function startBackground() {
  const firefox = createFirefox();
  const h = loadBackground(firefox);
  vm.runInContext(REPLACED, h.sandbox, {filename: "replaced-tabs.js"});
  let next = 1000;
  const replace = id => {
    const tab = firefox.tabs.get(id);
    firefox.tabs.delete(id);
    Object.assign(tab, {id: ++next, discarded: true});
    firefox.tabs.set(tab.id, tab);
    h.call("followReplacedTab", tab.id, id);
    firefox.events.tabs.onUpdated.fire(tab.id, {discarded: true, status: "loading"}, plain(tab));
    return tab.id;
  };
  const tree = async windowId => (await h.request("tree.get", {windowId, appearance: true})).result;
  return {firefox, h, replace, tree};
}

test("a tab with a new ID is the same tab to the extension: its branch, name, note and page title", async () => {
  const {firefox, h, replace, tree} = startBackground();
  const {windowId, tabIds} = firefox.openWindow([
    {...page("a"), metadata: node("a")},
    {...page("b"), metadata: node("b", "a", {label: "Named", note: "A note", folded: true})},
    {...page("c"), metadata: node("c", "b")},
    {...page("z"), active: true, metadata: node("z")},
  ]);
  const shape = rows => rows.map(({id, parentId, title, note, folded}) => [id, parentId, title, note, folded]);
  const before = shape(await tree(windowId));
  h.run(`seedPageTitle(${tabIds[1]}, "https://example.com/b", "The page's title")`);

  const added = replace(tabIds[1]);
  const after = await tree(windowId);
  assert.deepEqual(shape(after), before);
  assert.deepEqual(
    after.map(row => [row.id, row.tabId, row.discarded]),
    [
      ["a", tabIds[0], false],
      ["b", added, true],
      ["c", tabIds[2], false],
      ["z", tabIds[3], false],
    ],
  );
  assert.equal(h.run(`cachedTabWithId("b")`), added, "the tab is found by its stable ID under its new native ID");
  assert.equal(h.run(`tabNodeCache.has(${tabIds[1]})`), false);
  assert.equal(h.run(`pageTitles.get(${added}).title`), "The page's title");
  assert.equal(h.run(`pageTitles.has(${tabIds[1]})`), false);

  // A name given afterwards is stored with the tab as it is now.
  assert.equal((await h.request("tab.name.set", {windowId, tabId: "b", name: "Renamed"})).ok, true);
  assert.equal(firefox.tabs.get(added).metadata.label, "Renamed");
  assert.equal((await tree(windowId))[1].title, "Renamed");
});

test("Unload tab counts the tabs that Chrome gave new IDs", async () => {
  const {firefox, h, replace, tree} = startBackground();
  const {windowId} = firefox.openWindow([
    {...page("a"), active: true, metadata: node("a")},
    {...page("b"), metadata: node("b", "a")},
    {...page("c"), metadata: node("c", "b")},
    {...page("d"), discarded: true, metadata: node("d")},
  ]);
  firefox.browser.tabs.discard = async ids => {
    for (const id of ids) if (!firefox.tabs.get(id).active) replace(id);
  };
  assert.deepEqual((await h.request("tab.unload", {windowId, tabIds: ["a", "b", "c", "d"]})).result, {
    unloaded: 2,
    skipped: 2,
  });
  assert.deepEqual(
    (await tree(windowId)).map(row => [row.id, row.parentId, row.discarded]),
    [
      ["a", null, false],
      ["b", "a", true],
      ["c", "b", true],
      ["d", null, true],
    ],
  );
});

test("a tab without a stored ID keeps the one that it was shown with", async () => {
  const {firefox, h, replace} = startBackground();
  const {tabIds} = firefox.openWindow([{...page("a"), active: true}, page("b")]);
  h.run(`assignedTabIds.set(${tabIds[1]}, "generated")`);
  const added = replace(tabIds[1]);
  assert.equal(h.run(`assignedTabId(${added}, new Map())`), "generated");
  assert.equal(h.run(`assignedTabIds.has(${tabIds[1]})`), false);
});

test("what was written for a new tab that could be a copy is stored when the tab gets a new ID", async () => {
  const {firefox, h, replace} = startBackground();
  const {windowId, tabIds} = firefox.openWindow([{...page("a"), active: true, metadata: node("a")}, page("b")]);
  const [, old] = tabIds;
  // As tabs.onCreated leaves such a tab: what is written stays in memory, for a timer that knows the tab by this ID.
  h.run(`
    undecidedTabs.add(${old});
    newTabs.set(${old}, {openedAt: 1, value: null});
    tabNodeCache.set(${old}, {version: 2, windowId: ${windowId}, value: tabMetadata({id: "b", label: "Named"})});
  `);
  const added = replace(old);
  await h.idle();
  assert.equal(firefox.tabs.get(added).metadata.label, "Named");
  assert.equal(firefox.tabs.get(added).metadata.id, "b");
  assert.equal(h.run(`undecidedTabs.size + overdueTabs.size + newTabs.size`), 0);
});

// Every collection that a background script keeps at its top level is either moved to a tab's new ID by
// followReplacedTab, or listed here with why a new ID changes nothing for it: what it is kept by, or, for one by native
// tab ID, why it needs nothing.
//
// The test reads the scripts' text, so it sees a Map, a Set, an array or an object that a `const` or a `let` at the top
// level starts with, and one that such a `let` gets later, as `arrival` does. It does not see a collection in an object
// that a function makes, such as the fields of the windows' records (window-records.js) and the entries of `strays`, nor
// what is inside a collection that it does see, nor what a request holds in a variable of its own while it waits.
const NOT_FOLLOWED = {
  DataConsent: "functions and texts",
  Drafts: "by the step and the stable ID of its tab, or the ID of its group or context",
  closedWindowIds: "window IDs",
  firstReads: "by native tab ID: a read that is under way, which takes its own entry out when it ends",
  tabNodeWatchers: "functions",
  knownGroups: "group IDs",
  closedGroupIds: "group IDs",
  goneGroups: "group IDs",
  leavingTabs: "by native tab ID: closed tabs only",
  closedDestination: "by native tab ID: closed tabs only",
  recentWindowIds: "window IDs",
  passedWindows: "window IDs",
  lateWindows: "closed windows",
  removedTabIds: "by native tab ID: closed tabs only. Chrome never lists an old ID again",
  closedTabIds: "stable IDs",
  changedWindows: "window IDs",
  movedTabIds: "window IDs, and stable IDs in them",
  movedTabsRead: "window IDs",
  tabsLeftBehind: "context IDs, and stable IDs in them",
  firstRunWaiting: "steps of Getting started",
  revokedActionWindows: "window IDs",
  revokedActionPolicies: "policies",
  leftContextKeys: "storage keys",
  contextIndex: "context IDs",
  contextsFailure: "an error and its time",
  latestTabUses: "by the object of a saved context",
  apiWaiters: "action IDs",
  apiTickets: "tickets",
  apiNarrowed: "client IDs",
  openingTimes:
    "by native tab ID: read and dropped by the turn of tabs.onCreated for the tab, which knows it by its first ID",
  stillOpenNotices: "window IDs",
  closedParents: "stable IDs",
  turns: "by the object of a request's parameters",
  movedClosedTabs: "stable IDs",
  views: "stable IDs",
  bridgeState: "the state of the connection to the host",
  reopenCheck:
    "tabs that opened unloaded, as the browser reported them, until the check queued for them runs: one with an old ID is read as gone",
  storageWatchers: "functions",
  reportedErrors: "reports",
};

// The names of the collections that a script keeps at its top level. A table of constants is none.
function topLevelCollections(text) {
  const start = String.raw`(?:new (?:Weak)?(?:Map|Set)\(|\[|\{)`;
  const names = new Set();
  for (const [, name] of text.matchAll(new RegExp(String.raw`^(?:const|let) (\w+) = ${start}`, "gm"))) names.add(name);
  for (const [, name] of text.matchAll(/^let (\w+)\b/gm)) {
    if (new RegExp(String.raw`(?<![\w.])${name} (?:\?\?|\|\|)?= ${start}`).test(text)) names.add(name);
  }
  return [...names].filter(name => !/^[A-Z][A-Z_\d]*$/.test(name));
}

// What a function of a script does, without its comments.
function codeOf(text, name) {
  const start = text.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} is there`);
  return text.slice(start, text.indexOf("\n}\n", start)).replace(/\/\/.*$/gm, "");
}

// `unknown`: neither followed nor listed. `stale`: listed, and gone or followed. `unexplained`: listed without a reason.
function sortCollections(declared, code, notFollowed) {
  const followed = name => new RegExp(String.raw`\b${name}\b`).test(code);
  return {
    unknown: declared.filter(name => !followed(name) && !Object.hasOwn(notFollowed, name)),
    stale: Object.keys(notFollowed).filter(name => !declared.includes(name) || followed(name)),
    unexplained: Object.keys(notFollowed).filter(
      name => typeof notFollowed[name] !== "string" || !/\p{L}{3}/u.test(notFollowed[name]),
    ),
  };
}

test("every collection of the background scripts is either followed to a tab's new ID, or listed with why not", () => {
  const declared = backgroundScripts().flatMap(file => topLevelCollections(source(file)));
  for (const name of ["tabNodeCache", "windowRecords", "arrival", "Drafts"]) assert.ok(declared.includes(name), name);
  const {unknown, stale, unexplained} = sortCollections(declared, codeOf(REPLACED, "followReplacedTab"), NOT_FOLLOWED);
  assert.deepEqual(
    unknown,
    [],
    "Kept by a tab's native ID? Then move it to the new ID in followReplacedTab. Otherwise name it in NOT_FOLLOWED.",
  );
  assert.deepEqual(stale, [], "NOT_FOLLOWED names a collection that is gone, or that followReplacedTab moves");
  assert.deepEqual(unexplained, [], "NOT_FOLLOWED says for each collection why it needs nothing");
});

test("a collection counts as followed only in the code, as listed only with a reason, and is seen in a `let` and an object", () => {
  const script = [
    "const reviewTabs = new Map();",
    "const reviewNamed = new Map();",
    "let reviewLater = null;",
    "const reviewHolder = {",
    "  ids: new Set(),",
    "};",
    "let reviewCount = 0;",
    "const REVIEW_LIMITS = new Map([[1, 2]]);",
    "function open() {",
    "  reviewLater = {windowId: 1, moving: new Set()};",
    "  reviewCount = 1;",
    "}",
  ].join("\n");
  const declared = topLevelCollections(script);
  assert.deepEqual(declared, ["reviewTabs", "reviewNamed", "reviewHolder", "reviewLater"]);
  const shim = [
    "// reviewHolder is moved in followReplacedTab.",
    "function followReplacedTab(added, removed) {",
    "  // reviewNamed is only named here.",
    "  rekey(others); // and reviewLater here",
    "}",
    "",
    "function replacedTabs() {",
    "  rekey(reviewTabs);",
    "}",
    "",
  ].join("\n");
  const code = codeOf(shim, "followReplacedTab");
  assert.deepEqual(sortCollections(declared, code, {}), {unknown: declared, stale: [], unexplained: []});
  assert.deepEqual(sortCollections(declared, code, {reviewTabs: "", reviewNamed: " - ", reviewLater: "window IDs"}), {
    unknown: ["reviewHolder"],
    stale: [],
    unexplained: ["reviewTabs", "reviewNamed"],
  });
  const moved = codeOf(shim.replace("rekey(others);", "rekey(reviewHolder);"), "followReplacedTab");
  assert.deepEqual(sortCollections(declared, moved, {reviewHolder: "window IDs", gone: "context IDs"}), {
    unknown: ["reviewTabs", "reviewNamed", "reviewLater"],
    stale: ["reviewHolder", "gone"],
    unexplained: [],
  });
});

test("each collection by native tab ID has the tab under its new ID, and nothing under the old one", () => {
  const {firefox, h} = startBackground();
  const {windowId} = firefox.openWindow([{...page("a"), active: true, metadata: node("a")}]);
  const [old, added, other] = [501, 502, 503];
  h.run(`
    for (const ids of [undecidedTabs, overdueTabs, givenTabs, reopenedUnseen, untitledTabs, placedTabs]) {
      ids.add(${old});
      ids.add(${other});
    }
    globalThis.byId = {tabNodeCache, assignedTabIds, copySources, movedTabs, pageTitles, tabGroupIds, openedAddresses,
      newWindowIds, firstLooks, earlierUses, addressTimes, newPages, newTabs};
    for (const map of Object.values(byId)) {
      map.set(${old}, {was: "old"});
      map.set(${other}, {was: "other"});
    }
    copySources.set(600, ${old});
    sourcesOf("context").set("stable", ${old});
    sourcesOf("context").set("another", ${other});
    strays.set(${windowId}, {tabIds: new Set([${old}, ${other}]), leftIds: new Set()});
    slowCloses.set(${windowId}, {contextId: null, going: [], tabIds: new Set([${old}]), ended: null, putOff: new Set()});
    slowCloses.set(${windowId + 1}, {contextId: null, going: [], ended: null, putOff: new Set()});
    arrival = {windowId: ${windowId}, moving: new Set([${old}]), hasChanged: false};
    closedPlaces.set(${windowId}, {
      open: [{tabId: ${other}, pinned: false}, {tabId: ${old}, pinned: false}],
      order: [{tabId: ${old}, pinned: false}, {id: "closed", pinned: false}],
      closed: new Map(),
      moved: new Set([${old}]),
    });
    Object.assign(windowRecord(${windowId}), {activeTabId: ${old}, closingTabs: new Set([${old}, ${other}])});
    // Not a new tab that waits: that one is settled, in a test of its own.
    undecidedTabs.clear();
    overdueTabs.clear();
    followReplacedTab(${added}, ${old});
  `);
  const seen = plain(
    h.run(`({
      sets: [givenTabs, reopenedUnseen, untitledTabs, placedTabs].map(ids => [...ids].sort()),
      maps: Object.entries(byId).map(([name, map]) => [name, [...map.keys()].sort(), map.get(${added})?.was]),
      copySource: copySources.get(600),
      sources: [...sourcesOf("context")],
      strays: [...strays.get(${windowId}).tabIds].sort(),
      slowCloses: [...slowCloses.get(${windowId}).tabIds],
      arrival: [...arrival.moving],
      place: closedPlaces.get(${windowId}),
      moved: [...closedPlaces.get(${windowId}).moved],
      record: [windowRecord(${windowId}).activeTabId, [...windowRecord(${windowId}).closingTabs].sort()],
    })`),
  );
  for (const ids of seen.sets) assert.deepEqual(ids, [added, other]);
  for (const [name, keys, was] of seen.maps) {
    assert.deepEqual([keys.filter(key => key !== 600), was], [[added, other], "old"], name);
  }
  assert.equal(seen.copySource, added);
  assert.deepEqual(seen.sources, [
    ["stable", added],
    ["another", other],
  ]);
  assert.deepEqual(seen.strays, [added, other]);
  assert.deepEqual(seen.slowCloses, [added]);
  assert.deepEqual(seen.arrival, [added]);
  assert.deepEqual(
    [seen.place.open.map(item => item.tabId), seen.place.order.map(item => item.tabId ?? item.id), seen.moved],
    [[other, added], [added, "closed"], [added]],
  );
  assert.deepEqual(seen.record, [added, [added, other]]);
  h.run(`arrival = null; strays.clear(); slowCloses.clear();`);
});

test("compat.js alone, as in a page, has nothing to follow", () => {
  const context = vm.createContext({});
  vm.runInContext(REPLACED, context);
  assert.doesNotThrow(() => vm.runInContext("followReplacedTab(2, 1)", context));
});
