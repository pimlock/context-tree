import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import vm from "node:vm";

const SOURCE = readFileSync(join(import.meta.dirname, "..", "..", "chrome", "session-copy.js"), "utf8");
const context = vm.createContext({console});
vm.runInContext(SOURCE, context);
const matchWindows = vm.runInContext("matchWindows", context);

test("a page without a title yet shows its address", () => {
  const hasOwnTitle = vm.runInContext("hasOwnTitle", context);
  const url = "https://www.example.com/mail?title=Inbox";
  assert.ok(hasOwnTitle({url, title: "Inbox"}));
  assert.ok(!hasOwnTitle({url, title: "example.com/mail?title=Inbox"}));
  assert.ok(!hasOwnTitle({url, title: url}));
  assert.ok(!hasOwnTitle({url, title: ""}));
});

let nextId = 1;
// "A" is a page with that title and address, "A|Title" one with another title.
const window = (id, pages, more = {}) => ({
  id,
  tabs: pages.map(page => {
    const [path, title = path] = page.split("|");
    return {id: nextId++, url: path === "blank" ? "about:blank" : `https://example.com/${path}`, title};
  }),
  ...more,
});
const matched = (saved, open) =>
  Object.fromEntries(matchWindows(saved, open).map(match => [match.saved.id, match.open.id]));
const places = (saved, open) => {
  const [match] = matchWindows([saved], [open]);
  return match?.pairs.map(([from, to]) => [saved.tabs.indexOf(from), open.tabs.indexOf(to)]).sort(([a], [b]) => a - b);
};
const same = (actual, expected, message) => assert.deepEqual(structuredClone(actual), expected, message);

test("windows are found by their pages, in any order", () => {
  same(matched([window(1, ["A", "B"]), window(2, ["C", "D"])], [window(8, ["C", "D"]), window(9, ["A", "B"])]), {
    1: 9,
    2: 8,
  });
});

test("a window is still found when a tab is missing, or a new one has joined", () => {
  same(matched([window(1, ["A", "B", "C"])], [window(9, ["A", "C"])]), {1: 9});
  same(matched([window(1, ["A", "B", "C"])], [window(9, ["A", "B", "C", "X", "blank"])]), {1: 9});
});

test("a window with other pages, or only blank tabs, is not", () => {
  same(matched([window(1, ["A", "B", "C"])], [window(9, ["A", "X", "Y"])]), {});
  same(matched([window(1, ["blank"])], [window(9, ["blank"])]), {});
});

test("two windows that look the same are left alone, and the others are still found", () => {
  same(matched([window(1, ["A"]), window(2, ["A"]), window(3, ["B"])], [window(8, ["A"]), window(9, ["B"])]), {3: 9});
  same(matched([window(1, ["A"])], [window(8, ["A"]), window(9, ["A"])]), {});
});

test("of two copies of one window, the one that closed later is used", () => {
  const [old, late] = [window(1, ["A", "B"], {lostAt: 1000}), window(2, ["A", "B"], {lostAt: 90_000})];
  same(matched([old, late], [window(9, ["A", "B"])]), {2: 9});
});

test("copies of one page keep their order", () => {
  same(places(window(1, ["A", "B", "A", "A"]), window(9, ["A", "B", "A", "A"])), [
    [0, 0],
    [1, 1],
    [2, 2],
    [3, 3],
  ]);
});

test("a tab is found after its title changed, and after it moved", () => {
  same(places(window(1, ["A", "B|Inbox (1)", "C"]), window(9, ["A", "B|Inbox (2)", "C"])), [
    [0, 0],
    [1, 1],
    [2, 2],
  ]);
  same(places(window(1, ["A", "B", "C"]), window(9, ["B", "C", "A"])), [
    [0, 2],
    [1, 0],
    [2, 1],
  ]);
});

test("while the browser runs, the same IDs tell windows with the same pages apart", () => {
  const [first, second] = [window(1, ["A"]), window(2, ["A"])];
  same(matched([first, second], [structuredClone(second), structuredClone(first)]), {1: 1, 2: 2});
});

// A browser that starts: `stored` is storage.local, and `windows` the windows that are open so far. `reports` has what
// the copy reported, through the function that compat.js gives it: "where: message".
function startWorker(stored, windows) {
  const plain = value => structuredClone(value);
  const area = data => ({
    data,
    get: async keys => plain(keys === null ? data : Object.fromEntries([keys].flat().map(key => [key, data[key]]))),
    set: async values => {
      writes.push(Object.keys(values));
      Object.assign(data, plain(values));
    },
    remove: async keys => {
      for (const key of [keys].flat()) delete data[key];
    },
  });
  const writes = [];
  const created = [];
  const tabCreated = [];
  const quiet = {addListener() {}};
  const on = list => ({addListener: listener => list.push(listener)});
  const updated = [];
  const removed = [];
  const chrome = {
    runtime: {onStartup: quiet},
    storage: {local: area(stored), session: area({})},
    windows: {getAll: async () => plain(windows), onCreated: on(created), onRemoved: on(removed)},
    tabs: {onCreated: on(tabCreated), onUpdated: on(updated), onRemoved: quiet, onMoved: quiet, onAttached: quiet},
  };
  const worker = vm.createContext({chrome, setTimeout, clearTimeout, console, crypto, TextEncoder, btoa});
  vm.runInContext(SOURCE, worker);
  const key = (...parts) => `s.${parts.join(".")}`;
  const reports = [];
  const unlessGone = where => error => void reports.push(`${where}: ${error.message}`);
  const copy = vm.runInContext("sessionCopy", worker)(chrome, "s.", key, unlessGone);
  return {
    copy,
    reports,
    local: chrome.storage.local,
    stored,
    writes,
    set: values => chrome.storage.session.set(values),
    change(tab, change) {
      Object.assign(tab, change);
      for (const listener of updated) listener(tab.id, change);
    },
    close(id) {
      windows.splice(
        windows.findIndex(window => window.id === id),
        1,
      );
      for (const listener of removed) listener(id);
    },
    values: chrome.storage.session.data,
    open(window) {
      windows.push(window);
      for (const listener of created) listener({id: window.id, type: "normal"});
      for (const tab of window.tabs) for (const listener of tabCreated) listener({...tab, windowId: window.id});
    },
  };
}

const SALT = "salt";
const hash = text => createHash("sha256").update(`${SALT} ${text}`).digest().subarray(0, 12).toString("base64");
const saved = (id, pages, name) => {
  const {tabs} = window(id, pages);
  return {
    id,
    values: {context: name},
    tabs: tabs.map(tab => ({
      id: tab.id,
      url: hash(tab.url),
      title: hash(tab.title),
      values: {node: `${name}/${tab.title}`},
    })),
  };
};
const KEY = "ct.sessionCopy";
const copyOf = (open, lost = []) => ({
  [KEY]: {version: 2, salt: SALT, open: open.map(({id}) => id), lost},
  ...Object.fromEntries(open.map(window => [`${KEY}.${window.id}`, window])),
});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test("windows that come back one by one after the worker started get their values, before anyone reads them", async () => {
  const stored = copyOf([saved(1, ["A", "B"], "Work"), saved(2, ["C"], "Home")]);
  const worker = startWorker(stored, []);
  const [work, home] = [window(11, ["A", "B"]), window(12, ["C"])];
  await pause(120);
  worker.open(work);
  await pause(120);
  worker.open(home);
  await worker.copy.ready(12);
  assert.equal(worker.values["s.window.11.context"], "Work");
  assert.equal(worker.values["s.window.12.context"], "Home");
  assert.equal(worker.values[`s.tab.${work.tabs[1].id}.node`], "Work/B");
  assert.deepEqual(worker.stored[KEY].open, [11, 12], "at once, for a crash right after the start");
  assert.equal(worker.stored[`${KEY}.11`].values.context, "Work");
});

test("a window that comes back long after the others, as with Restore after a crash, gets its values too", async () => {
  const stored = copyOf([saved(1, ["A", "B"], "Work")]);
  const worker = startWorker(stored, [window(10, ["blank"])]);
  await worker.copy.ready(10);
  assert.equal(worker.values["s.window.10.context"], undefined);
  worker.open(window(11, ["A", "B"]));
  await worker.copy.ready(11);
  assert.equal(worker.values["s.window.11.context"], "Work");
});

test("a window that the extension opens is never taken for a closed one", async () => {
  const stored = copyOf([saved(1, ["A", "B"], "Work")]);
  const worker = startWorker(stored, [window(10, ["blank"])]);
  await worker.copy.ready(10);
  worker.open(window(11, ["A", "B"]));
  await worker.copy.take(11);
  await worker.copy.ready(11);
  assert.equal(worker.values["s.window.11.context"], undefined);
});

test("the copy does not say which pages were open, and a change writes only its window", async () => {
  const windows = [window(11, ["Secret|My bank", "B"]), window(12, ["C"])];
  const worker = startWorker({}, windows);
  await worker.copy.ready(11);
  await worker.set({"s.window.11.context": "Work", "s.window.12.context": "Home"});
  worker.copy.saveSoon();
  await pause(1200);
  assert.deepEqual(Object.keys(worker.stored).sort(), [KEY, `${KEY}.11`, `${KEY}.12`]);
  assert.equal(worker.stored[`${KEY}.11`].values.context, "Work");
  assert.doesNotMatch(JSON.stringify(worker.stored), /example|Secret|bank/);

  const stored = () => worker.writes.filter(keys => keys.some(key => key.startsWith(KEY)));
  worker.writes.length = 0;
  worker.change(windows[1].tabs[0], {title: "New title"});
  await pause(1200);
  assert.deepEqual(stored(), [[`${KEY}.12`]]);
  worker.writes.length = 0;
  worker.change(windows[1].tabs[0], {title: "New title"});
  await pause(1200);
  assert.deepEqual(stored(), [], "and nothing when all is the same");

  worker.close(12);
  await pause(1200);
  assert.deepEqual(Object.keys(worker.stored).sort(), [KEY, `${KEY}.11`]);
  assert.equal(worker.stored[KEY].lost[0].values.context, "Home");
});

test("the readable copy of the first version is replaced", async () => {
  const old = {[KEY]: {open: [window(1, ["Secret"])], lost: []}};
  const worker = startWorker(old, [window(11, ["B"])]);
  await worker.copy.ready(11);
  await worker.set({"s.window.11.context": "Work"});
  worker.copy.saveSoon();
  await pause(1200);
  assert.doesNotMatch(JSON.stringify(worker.stored), /Secret/);
});

test("closed windows are forgotten after a week, but not before a browser that starts has looked at them", async () => {
  const days = count => Date.now() - count * 24 * 60 * 60 * 1000;
  const lost = [
    {...saved(1, ["A", "B"], "Work"), lostAt: days(20)},
    {...saved(2, ["C", "D"], "Old"), lostAt: days(8)},
    {...saved(3, ["E", "F"], "New"), lostAt: days(2)},
  ];
  const worker = startWorker(copyOf([], lost), [window(11, ["A", "B"])]);
  await worker.copy.ready(11);
  assert.equal(worker.values["s.window.11.context"], "Work", "it closed as the browser quit, three weeks ago");
  await pause(1200);
  assert.deepEqual(
    worker.stored[KEY].lost.map(({values}) => values.context),
    ["New"],
  );
});

test("a save that fails is reported, and the next one is made all the same", async () => {
  const worker = startWorker({}, [window(11, ["A"])]);
  await worker.copy.ready(11);
  await worker.set({"s.window.11.context": "Work"});
  const {set} = worker.local;
  worker.local.set = async () => {
    throw new Error("QUOTA_BYTES quota exceeded");
  };
  worker.copy.saveSoon();
  await pause(1200);
  assert.deepEqual(worker.reports, ["session-copy.js: save the copy: QUOTA_BYTES quota exceeded"]);
  assert.equal(worker.stored[`${KEY}.11`], undefined);
  worker.local.set = set;
  worker.copy.saveSoon();
  await pause(1200);
  assert.equal(worker.stored[`${KEY}.11`].values.context, "Work");
  assert.equal(worker.reports.length, 1);
});

test("when the values can't be given back after a start, that is reported, and whoever asks for a value goes on", async () => {
  const stored = copyOf([saved(1, ["A", "B"], "Work")]);
  const worker = startWorker(stored, [window(11, ["A", "B"])]);
  worker.local.get = async () => {
    throw new Error("The browser is shutting down.");
  };
  await worker.copy.ready(11);
  await worker.copy.take(11);
  assert.equal(worker.values["s.window.11.context"], undefined);
  // What Chrome's answer means is for the function that compat.js passes: reportUnlessGone of errors.js in the worker.
  assert.deepEqual(worker.reports, [
    "session-copy.js: give the values back after a start: The browser is shutting down.",
  ]);
  worker.open(window(12, ["C"]));
  await worker.copy.ready(12);
  assert.deepEqual(worker.reports.slice(1), [
    "session-copy.js: recognize a window that opened: The browser is shutting down.",
  ]);
});

test("windows with thousands of tabs are matched in a moment", () => {
  const pages = Array.from({length: 5000}, (_, index) => `page-${index % 4900}`);
  const shuffled = pages.map((_, index) => pages[(index * 7) % pages.length]);
  const [before, other] = [
    window(1, pages),
    window(
      2,
      pages.map(page => `other-${page}`),
    ),
  ];
  const start = performance.now();
  same(matched([before, other], [window(9, pages.toSpliced(2500, 1))]), {1: 9});
  same(matched([before], [window(9, shuffled)]), {1: 9});
  assert.ok(performance.now() - start < 2000, `${performance.now() - start} ms`);
});
