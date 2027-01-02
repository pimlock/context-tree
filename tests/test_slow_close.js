"use strict";

// A window that is parked, switched away from or archived while one of its pages asks whether to leave it (#86): the
// request waits for the answer outside the background's queue, so the other windows go on working, and nothing acts on
// the closing window or on its context until the request goes on (`waitForClose` in background.js).
// tests/e2e/scenarios/park-leave-prompt-other-window.mjs does it in a real Firefox.

const assert = require("node:assert/strict");
const {createHash, webcrypto} = require("node:crypto");
const {test} = require("node:test");
const {createClock, createFirefox, loadBackground, settle, tab, savedContexts} = require("./helpers/firefox");
const {connectHost} = require("./helpers/native");

// The wait for a window to close: its start holds the queue up, and the rest does not.
const IN_QUEUE = 250;
const WAIT = 5000;
const ALL = {allContexts: true, contextIds: [], notes: true, parked: true, write: true};

// Two windows with a context each, "work" with the tabs b and c in a group, and a clock that the test moves. `tabs` and
// `group`: other tabs for "work", and those of them that are in the group.
async function setup({
  contexts = {},
  live = ["work", "home"],
  tabs = [tab("a", null, {active: true}), tab("b"), tab("c"), tab("d")],
  group = ["b", "c"],
} = {}) {
  const firefox = createFirefox({
    contexts: {
      work: {id: "work", name: "Work", tabs},
      home: {id: "home", name: "Home", tabs: [tab("h1", null, {active: true}), tab("h2")]},
      ...contexts,
    },
    live,
    clock: createClock(Date.UTC(2026, 2, 1)),
  });
  const timers = [];
  const globals = {
    // Node hashes on another thread, which takes as long as the machine likes. Here a hash is there at once, so that
    // the background only ever waits for the test's timers and for Firefox, which answers at once too (`flush`).
    crypto: {
      randomUUID: () => webcrypto.randomUUID(),
      getRandomValues: array => webcrypto.getRandomValues(array),
      subtle: {digest: async (_algorithm, bytes) => new Uint8Array(createHash("sha256").update(bytes).digest()).buffer},
    },
    setTimeout: (run, ms) => {
      const timer = {run, ms, at: firefox.clock.now() + (ms ?? 0)};
      timers.push(timer);
      return timer;
    },
    clearTimeout: timer => {
      if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1);
    },
  };
  const h = {firefox, timers, ...loadBackground(firefox, {globals})};
  h.windowOf = id => [...firefox.windows.values()].find(win => win.contextId === id)?.id;
  h.work = h.windowOf("work");
  h.home = h.windowOf("home");
  h.native = id => [...firefox.tabs.values()].find(item => item.metadata?.id === id);
  h.saved = (id = "work") => savedContexts(firefox.storage)[id];
  // The window's tabs as Firefox's tab strip shows them: each with a mark when it is in a group.
  h.strip = (windowId = h.work) =>
    firefox
      .windowTabs(windowId)
      .map(item => `${item.metadata?.id ?? "?"}${item.groupId ? "*" : ""}`)
      .join(" ");
  h.ask = async (method, params) => {
    const reply = await h.request(method, params);
    assert.equal(reply.ok, true, `${method}: ${reply.error}`);
    return reply.result;
  };
  await h.idle();
  await h.ask("group.create", {windowId: h.work, tabIds: group, title: "Trip", includeDescendants: false});
  // Past the start of the background, when no window counts as new, and the group is saved.
  await pass(h, 20000);
  assert.equal(h.saved().groups?.length, 1, "the group is saved");
  return h;
}

// Whatever the background can do without a timer is done: besides timers it only waits for the simulated Firefox and
// for hashes, which both answer before the next turn of Node's loop.
async function flush() {
  for (let i = 0; i < 5; i++) await settle();
}

// Lets `ms` pass, running each timer when it is due. Unlike idle(), it also works while a request holds the queue up.
async function pass(h, ms) {
  await flush();
  const end = h.firefox.clock.now() + ms;
  for (;;) {
    const next = h.timers.filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!next) break;
    h.timers.splice(h.timers.indexOf(next), 1);
    h.firefox.clock.set(Math.max(next.at, h.firefox.clock.now()));
    next.run();
    await flush();
  }
  h.firefox.clock.set(end);
}

// A page of the window asks whether to leave it: windows.remove settles only when the user answers Leave, with `leave()`,
// and never after "Stay on page".
function promptOnClose(h, windowId = h.work) {
  const {remove} = h.firefox.browser.windows;
  let answer;
  const answered = new Promise(resolve => {
    answer = resolve;
  });
  const prompt = {asked: 0};
  h.firefox.browser.windows.remove = id => {
    if (id !== windowId) return remove(id);
    prompt.asked++;
    return answered.then(() => remove(id));
  };
  prompt.leave = async () => {
    answer();
    await flush();
  };
  // Firefox closes the window without telling the background that asked, as when that one has stopped since.
  prompt.close = () => remove(windowId);
  return prompt;
}

// What `tab.close` returns for Undo, of a close that took no tab: `branch.undo` with it only has to find its window.
const RECORD = {
  id: "r",
  branch: true,
  windowId: 999,
  contextId: null,
  savedAt: null,
  order: [],
  tabs: [],
  links: [],
  groups: [],
  sessions: [],
  windowSession: null,
  emptied: false,
};

// What a request has come to: `reply` once it is answered.
function started(promise) {
  const state = {reply: undefined};
  void promise.then(reply => {
    state.reply = reply;
  });
  return state;
}

// Parks "work" while its page asks whether to leave, up to where the request has left the queue. `strip`: its tabs.
async function parkWithPrompt(h, method = "context.park", params = {}, strip = "a b c d") {
  const prompt = promptOnClose(h);
  const parking = started(h.request(method, {windowId: h.work, ...params}));
  await pass(h, IN_QUEUE);
  assert.equal(prompt.asked, 1, "Firefox was asked to close the window");
  assert.equal(parking.reply, undefined, "the request waits for the answer");
  assert.equal(h.strip(), strip, "the tabs are out of their group for the close");
  return {prompt, parking};
}

test("while a page asks whether to leave, the other window's requests are answered, and the closing window's wait", async () => {
  const h = await setup();
  const prompt = promptOnClose(h);
  const parking = started(h.request("context.park", {windowId: h.work}));
  await flush();
  assert.equal(prompt.asked, 1);
  // A close that takes no longer than most do keeps the queue's turn, so that nothing comes between save and close.
  const early = started(h.request("tree.get", {windowId: h.home}));
  await flush();
  assert.equal(early.reply, undefined, "at first the close holds the queue up");
  await pass(h, IN_QUEUE);
  assert.equal(early.reply?.ok, true, "and then no longer");

  const tree = await h.ask("tree.get", {windowId: h.home, appearance: true});
  assert.deepEqual(
    tree.map(node => node.id),
    ["h1", "h2"],
  );
  const list = await h.ask("context.list", {windowId: h.home});
  assert.deepEqual(
    list.map(({id, windowId}) => [id, windowId]),
    [
      ["work", h.work],
      ["home", h.home],
    ],
    "the context is still open in its window",
  );
  const all = await h.ask("palette.tabs", {windowId: h.home, all: true});
  assert.equal(all.length, 6);
  await h.ask("tab.fold", {windowId: h.home, tabId: "h1", folded: true});
  await h.ask("context.note.set", {contextId: "home", note: "Later"});
  assert.equal(parking.reply, undefined);

  // What the closing window's own sidebar and palette ask waits, as it did when the request kept the queue.
  const own = started(h.request("tree.get", {windowId: h.work, appearance: true}));
  const notice = started(h.request("palette.notice", {windowId: h.work}));
  await pass(h, 1000);
  assert.equal(own.reply, undefined);
  assert.equal(notice.reply, undefined);

  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  assert.equal(h.strip(), "a b* c* d", "the group is back");
  assert.deepEqual(
    own.reply.result.map(node => Boolean(node.groupId)),
    [false, true, true, false],
    "its own sidebar never saw the tabs without their group",
  );
  assert.deepEqual(notice.reply.result, {name: "Work"}, "and its palette gets the notice");
});

test("while a page asks whether to leave, another window's palette gets each part of its tabs, and only the closing context's own tabs wait", async () => {
  const h = await setup({contexts: {trip: {id: "trip", name: "Trip", tabs: [tab("t1", null, {active: true})]}}});
  const {parking} = await parkWithPrompt(h);
  const rows = async params =>
    (await h.ask("palette.tabs", {windowId: h.home, ...params})).map(row => [row.tabId, row.windowId]);
  assert.deepEqual(
    (await rows({all: true, parked: false})).sort(),
    [
      ["a", h.work],
      ["b", h.work],
      ["c", h.work],
      ["d", h.work],
      ["h1", h.home],
      ["h2", h.home],
    ],
    "the closing window is listed as the browser has it",
  );
  assert.deepEqual(await rows({all: true, parked: "only"}), [["t1", null]]);
  assert.deepEqual(await rows({contextId: "trip"}), [["t1", null]]);
  assert.equal(parking.reply, undefined);

  // A request that names the closing window's context waits, and this one does.
  const own = started(h.request("palette.tabs", {windowId: h.home, contextId: "work"}));
  await pass(h, 1000);
  assert.equal(own.reply, undefined);
  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  assert.deepEqual(
    own.reply.result.map(row => [row.tabId, row.windowId, Boolean(row.groupId)]),
    [
      ["a", h.work, false],
      ["b", h.work, true],
      ["c", h.work, true],
      ["d", h.work, false],
    ],
    "it never saw the tabs without their group",
  );
});

test("the rest of the request comes after the answer, in the same order as before", async () => {
  const h = await setup();
  const sent = [];
  h.firefox.browser.runtime.sendMessage = async message => {
    if (!("tabNodeChanged" in message)) sent.push(structuredClone(message));
  };
  const {prompt, parking} = await parkWithPrompt(h);
  assert.deepEqual(sent, [{windowClosing: h.work}]);
  assert.equal(h.firefox.storage["actionAnalytics.v1"]?.actions?.["context.park"], undefined);
  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  assert.deepEqual(sent, [{windowClosing: h.work}, {windowStillOpen: h.work, name: "Work"}]);
  assert.equal(prompt.asked, 1);
  assert.deepEqual(h.firefox.storage["closedGroups.v1"] ?? [], [], "the tabs are no longer recorded as closed");

  // A switch opens the other context first, and shows the window with the prompt again when the user has not seen it.
  await h.ask("context.park", {windowId: h.home});
  const switching = started(h.request("context.switch", {windowId: h.work, contextId: "home"}));
  await pass(h, IN_QUEUE);
  const opened = h.windowOf("home");
  assert.ok(opened, "the other context is open before the answer");
  assert.equal((await h.request("tree.get", {windowId: opened})).ok, true, "and its sidebar is answered");
  assert.equal(h.firefox.windows.get(h.work).focused, false);
  await pass(h, WAIT);
  assert.equal(switching.reply.code, "windowNotClosed");
  assert.equal(h.firefox.windows.get(h.work).focused, true, "the window with the prompt is in front");
});

test("Leave page during the wait parks the context with its group", async () => {
  const h = await setup();
  const {prompt, parking} = await parkWithPrompt(h);
  const own = started(h.request("tree.get", {windowId: h.work}));
  // A page of the closing window gets another title, so that an auto-save of it is put off.
  const {id} = h.native("d");
  Object.assign(h.firefox.tabs.get(id), {title: "Changed"});
  h.firefox.events.tabs.onUpdated.fire(id, {title: "Changed"}, structuredClone(h.firefox.tabs.get(id)));
  await pass(h, 1000);
  assert.deepEqual([...h.run(`slowCloses.get(${h.work}).putOff`)], [h.work]);
  await prompt.leave();
  assert.deepEqual(parking.reply, {ok: true, result: {id: "work", saved: true, tabs: 4}});
  assert.equal(h.firefox.windows.has(h.work), false);
  assert.deepEqual([...h.run("changedWindows")], [], "nothing is noted about the window that is gone");
  assert.equal(own.reply.ok, false, "what waited for the window is answered that it is gone");
  assert.deepEqual(
    h.saved().tabs.map(node => Boolean(node.groupId)),
    [false, true, true, false],
  );
  assert.equal(h.saved().groups.length, 1);
  assert.equal((await h.ask("palette.notice", {windowId: h.home})) ?? null, null);
  const [row] = await h.ask("context.list", {windowId: h.home});
  assert.deepEqual([row.id, row.windowId, row.tabs], ["work", null, 4]);
  assert.equal(h.run("slowCloses.size"), 0);
  assert.equal(h.timers.filter(timer => [IN_QUEUE, WAIT].includes(timer.ms)).length, 0, "no timer of the wait is left");
});

test("Leave page after the wait still closes the window, and the context is parked", async () => {
  const h = await setup();
  const {prompt, parking} = await parkWithPrompt(h);
  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  await pass(h, 1000);
  await prompt.leave();
  await pass(h, 1000);
  assert.equal(h.firefox.windows.has(h.work), false);
  const [row] = await h.ask("context.list", {windowId: h.home});
  assert.deepEqual([row.id, row.windowId, row.tabs], ["work", null, 4]);
  assert.equal(h.saved().groups.length, 1);
});

test("no auto-save stores the closing window while it waits, and a change made meanwhile is saved afterwards", async () => {
  const h = await setup();
  const before = h.saved();
  const {parking} = await parkWithPrompt(h);
  const saved = h.saved();
  assert.equal(saved.groups.length, 1);
  // The page of a tab in the closing window gets another title, and a tab opens in the other window.
  const {id} = h.native("d");
  Object.assign(h.firefox.tabs.get(id), {title: "Changed"});
  h.firefox.events.tabs.onUpdated.fire(id, {title: "Changed"}, structuredClone(h.firefox.tabs.get(id)));
  const created = await h.firefox.browser.tabs.create({windowId: h.home, url: "https://example.com/new", title: "New"});
  h.firefox.events.tabs.onCreated.fire(created);
  await pass(h, 3000);
  assert.equal(parking.reply, undefined);
  assert.deepEqual(h.saved(), saved, "the context is as the park saved it");
  assert.notEqual(saved.savedAt, before.savedAt);
  assert.equal(h.saved("home").tabs.length, 3, "the other window is saved as usual");

  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  await pass(h, 20000);
  assert.equal(h.saved().tabs.find(node => node.id === "d").title, "Changed", "the change is saved after the wait");
  assert.deepEqual(
    h.saved().tabs.map(node => Boolean(node.groupId)),
    [false, true, true, false],
  );
  assert.equal(h.saved().groups.length, 1);
});

test("no auto-save stores another window of the closing window's context while it waits", async () => {
  const h = await setup();
  // Firefox brought an older window of the context back.
  const {windowId: older} = h.firefox.openWindow(
    [{url: "https://example.com/e", title: "e", active: true, metadata: tab("e", null, {active: true})}],
    {contextId: "work"},
  );
  await pass(h, 20000);
  const {parking} = await parkWithPrompt(h);
  const saved = h.saved();
  const {id} = h.firefox.windowTabs(older)[0];
  Object.assign(h.firefox.tabs.get(id), {title: "Changed"});
  h.firefox.events.tabs.onUpdated.fire(id, {title: "Changed"}, structuredClone(h.firefox.tabs.get(id)));
  await pass(h, 3000);
  assert.deepEqual(h.saved(), saved);
  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  await pass(h, 20000);
  assert.equal(h.saved().tabs.find(node => node.id === "e")?.title, "Changed", "it is saved after the wait");
});

// A new, empty context whose window gets its first pages, x and y. It is saved as they load, for a while
// (returned-windows.js). Returns the window, the native IDs of the tabs, and what reads the saved context.
async function newContext(h) {
  const {windowId} = await h.ask("context.create", {name: "Trip"});
  const [blank] = h.firefox.windowTabs(windowId);
  const ids = [];
  for (const name of ["x", "y"]) {
    const url = `https://example.com/${name}`;
    const created = await h.firefox.browser.tabs.create({windowId, url, title: name});
    h.firefox.events.tabs.onCreated.fire(created);
    ids.push(created.id);
  }
  await h.firefox.browser.tabs.remove(blank.id);
  h.firefox.finishClosing();
  await pass(h, 1000);
  const trip = () => Object.values(savedContexts(h.firefox.storage)).find(context => context.name === "Trip");
  const load = id => {
    Object.assign(h.firefox.tabs.get(id), {title: "Loaded"});
    h.firefox.events.tabs.onUpdated.fire(id, {title: "Loaded"}, structuredClone(h.firefox.tabs.get(id)));
  };
  return {windowId, ids, trip, load};
}

test("a window that still waits for its pages is not saved without its group while it waits to close", async () => {
  const h = await setup();
  const {windowId, ids, trip, load} = await newContext(h);
  const tree = await h.ask("tree.get", {windowId});
  await h.ask("group.create", {windowId, tabIds: tree.map(node => node.id), title: "Plans"});
  await pass(h, 1000);
  assert.equal(trip().groups?.length, 1);
  assert.equal(h.run(`Boolean(returningWindow(${windowId}))`), true, "the window still waits for its pages");

  const prompt = promptOnClose(h, windowId);
  const parking = started(h.request("context.park", {windowId}));
  await pass(h, IN_QUEUE);
  assert.doesNotMatch(h.strip(windowId), /\*/, "the tabs are out of their group");
  const saved = trip();
  load(ids[0]);
  await pass(h, 1000);
  assert.deepEqual(trip(), saved);
  await prompt.leave();
  assert.equal(parking.reply.ok, true);
  assert.equal(trip().groups.length, 1);
});

test("a window whose wait for its pages ends while it waits to close is saved after that", async () => {
  const h = await setup();
  const {windowId, ids, trip, load} = await newContext(h);
  await pass(h, 6000);
  promptOnClose(h, windowId);
  const parking = started(h.request("context.park", {windowId}));
  await pass(h, IN_QUEUE);
  load(ids[0]);
  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  await pass(h, 1000);
  assert.equal(trip().tabs[0].title, "Loaded");
  assert.equal(h.run(`Boolean(returningWindow(${windowId}))`), false, "and it no longer waits for its pages");
});

test("a move into or out of the closing window's context waits for the answer", async () => {
  for (const answer of ["stay", "leave"]) {
    const h = await setup();
    const {prompt, parking} = await parkWithPrompt(h);
    const into = started(h.request("tab.move", {windowId: h.home, contextId: "work", tabIds: ["h2"]}));
    const toWindow = started(h.request("tab.move", {windowId: h.home, targetWindowId: h.work, tabIds: ["h2"]}));
    const out = started(h.request("tab.move", {windowId: h.work, contextId: "home", tabIds: ["d"]}));
    await pass(h, 1000);
    assert.deepEqual([into.reply, toWindow.reply, out.reply], [undefined, undefined, undefined], answer);
    assert.equal(h.strip(), "a b c d");
    assert.equal(h.strip(h.home), "h1 h2");
    assert.deepEqual(
      h.saved().tabs.map(node => node.id),
      ["a", "b", "c", "d"],
    );
    if (answer === "leave") {
      await prompt.leave();
      assert.equal(parking.reply.ok, true);
      await pass(h, 1000);
      // The context is parked by now: the move opens it, and the other two find no window.
      assert.equal(into.reply.ok, true);
      assert.equal(toWindow.reply.code, "windowNotFound");
      assert.equal(out.reply.code, "sourceWindowNotFound");
      assert.deepEqual(
        h.saved().tabs.map(node => node.id),
        ["a", "b", "c", "d", "h2"],
      );
    } else {
      await pass(h, WAIT);
      assert.equal(parking.reply.code, "windowNotClosed");
      // In the order in which they were asked: the second finds the tab gone, and the third takes one out.
      assert.equal(into.reply.ok, true);
      assert.equal(toWindow.reply.code, "moveTabMissing");
      assert.equal(out.reply.ok, true);
      assert.equal(h.strip(), "a b* c* h2");
      assert.equal(h.strip(h.home), "h1 d");
    }
  }
});

test("a second park of the closing window waits for the answer to the first", async () => {
  const h = await setup();
  const {prompt, parking} = await parkWithPrompt(h);
  const again = started(h.request("context.park", {windowId: h.work}));
  const save = started(h.request("context.save", {windowId: h.work}));
  const archive = started(h.request("context.archive", {windowId: h.home, contextId: "work"}));
  await pass(h, 1000);
  assert.equal(prompt.asked, 1, "Firefox is not asked twice");
  assert.deepEqual([again.reply, save.reply, archive.reply], [undefined, undefined, undefined]);
  assert.equal(h.firefox.storage["archivedContexts.v1"], undefined);
  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  assert.equal(prompt.asked, 2, "then the second park asks");
  assert.equal(again.reply, undefined);
  assert.equal(h.strip(), "a b c d");
  await prompt.leave();
  assert.equal(again.reply.ok, true);
  await pass(h, 1000);
  assert.equal(save.reply.code, "unnamedWindow", "the window is gone");
  assert.equal(archive.reply.ok, true);
  assert.equal(h.firefox.storage["archivedContexts.v1"].work.groups.length, 1);
});

test("what names the closing window's context from another window waits, and the rest is answered", async () => {
  const h = await setup();
  const {parking} = await parkWithPrompt(h);
  const waiting = {
    rename: h.request("context.rename", {contextId: "work", name: "Job"}),
    note: h.request("tab.note.set", {contextId: "work", tabId: "a", note: "Seen"}),
    close: h.request("tab.close", {windowId: h.home, contextId: "work", tabIds: ["d"]}),
    reveal: h.request("tab.reveal", {windowId: h.home, contextId: "work", tabId: "d"}),
    open: h.request("context.open", {contextId: "work"}),
    restore: h.request("tab.closed.restore", {windowId: h.home, sessionId: "1"}),
    undo: h.request("branch.undo", {windowId: h.home}),
    copyInWindow: h.request("tab.copies.go", {
      windowId: h.home,
      tabId: "h2",
      copy: {tabId: "d", windowId: h.work, contextId: null},
    }),
    copyInContext: h.request("tab.copies.go", {
      windowId: h.home,
      tabId: "h2",
      copy: {tabId: "d", windowId: null, contextId: "work"},
    }),
    undoInWindow: h.request("branch.undo", {windowId: h.home, record: {...RECORD, windowId: h.work}}),
    undoInContext: h.request("branch.undo", {windowId: h.home, record: {...RECORD, contextId: "work"}}),
  };
  const states = Object.fromEntries(Object.entries(waiting).map(([name, promise]) => [name, started(promise)]));
  await h.ask("context.rename", {contextId: "home", name: "House"});
  await h.ask("tab.note.set", {windowId: h.home, tabId: "h1", note: "Mine"});
  await h.ask("tab.closed.restore", {windowId: h.home, latest: true}).catch(() => {});
  await pass(h, 1000);
  for (const [name, state] of Object.entries(states)) assert.equal(state.reply, undefined, name);
  assert.equal(h.saved().name, "Work");
  assert.equal(h.strip(), "a b c d");
  assert.equal(h.firefox.windows.get(h.work).focused, false);
  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  await pass(h, 1000);
  for (const [name, state] of Object.entries(states)) assert.notEqual(state.reply, undefined, name);
  assert.equal(states.rename.reply.ok, true);
  assert.equal(h.saved().name, "Job");
});

// A host with tools that the user has paired: `pair(autoApprove)` gives one that may make these changes without asking.
async function pairedTools(h) {
  const host = await connectHost(h.firefox, h);
  const settings = (apiSettings, params = {}) => h.message("options.html", {apiSettings, ...params});
  const pair = async (name, autoApprove) => {
    const client = host.client(name, {write: true});
    await client.pair();
    const {id: clientId} = (await settings("status")).result.clients.find(item => item.name === name);
    const approved = await settings("approve-pairing", {clientId, scopes: ALL, autoApprove});
    assert.equal(approved.ok, true, approved.error);
    return client;
  };
  return {settings, pair};
}

test("a tool's batch does not start while a window waits to close, and what a tool reads is answered", async () => {
  const h = await setup();
  const {settings, pair} = await pairedTools(h);
  const client = await pair("Agent", ["close"]);
  const asking = await pair("Asker", []);
  const pending = await asking.call("action.submit", {
    operations: [{type: "close", context: "Work", tabIds: ["a"]}],
    idempotencyKey: "b".repeat(32),
  });
  assert.equal(pending.result.state, "pending");
  const {parking} = await parkWithPrompt(h);

  const listed = await client.call("context.list");
  assert.deepEqual(
    listed.result.contexts.map(({name, state, tabCount}) => [name, state, tabCount]),
    [
      ["Work", "open", 4],
      ["Home", "open", 2],
    ],
  );
  const batch = started(
    client.call("action.submit", {
      operations: [{type: "close", context: "Work", tabIds: ["d"]}],
      idempotencyKey: "a".repeat(32),
    }),
  );
  const approved = started(settings("approve-action", {actionId: pending.result.actionId}));
  const focus = started(client.call("tab.focus", {context: "Work", tabId: "c"}));
  await pass(h, 1000);
  assert.deepEqual([batch.reply, approved.reply, focus.reply], [undefined, undefined, undefined]);
  assert.equal(h.strip(), "a b c d");
  assert.equal(h.firefox.windows.get(h.work).focused, false);

  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  await pass(h, 1000);
  assert.equal(batch.reply.result.state, "succeeded");
  assert.equal(approved.reply.result.state, "succeeded");
  assert.equal(focus.reply.ok, true);
  assert.equal(h.strip(), "b* c*");
  assert.deepEqual(
    h.saved().tabs.map(node => node.id),
    ["b", "c"],
  );
});

test("a tool's batch that archives a window with a leave prompt keeps the queue, as its steps are one job", async () => {
  const h = await setup();
  const client = await (await pairedTools(h)).pair("Agent", ["close"]);
  const prompt = promptOnClose(h);
  const batch = started(
    client.call("action.submit", {operations: [{type: "archive", context: "Work"}], idempotencyKey: "a".repeat(32)}),
  );
  await pass(h, IN_QUEUE);
  assert.equal(prompt.asked, 1);
  const other = started(h.request("tree.get", {windowId: h.home}));
  await pass(h, 1000);
  assert.equal(other.reply, undefined, "the other window waits");
  assert.equal(h.run("slowCloses.size"), 0);
  await pass(h, WAIT);
  assert.equal(batch.reply.result.state, "failed");
  assert.match(batch.reply.result.error.message, /^Nothing was archived, but everything is saved/);
  assert.equal(other.reply.ok, true);
  assert.equal(h.strip(), "a b* c* d");
});

test("a tab that opens in another window does not put the closing window's tabs back in their group", async () => {
  const h = await setup();
  const {prompt, parking} = await parkWithPrompt(h);
  const records = structuredClone(h.firefox.storage["closedGroups.v1"]);
  assert.deepEqual(
    records.map(({tabIds, open}) => [tabIds, open]),
    [[["b", "c"], false]],
  );
  const created = await h.firefox.browser.tabs.create({windowId: h.home, url: "https://example.com/new", title: "New"});
  h.firefox.events.tabs.onCreated.fire(created);
  h.firefox.events.sessions.onChanged.fire();
  await pass(h, 1000);
  assert.equal(h.strip(), "a b c d", "they stay out of it until the answer");
  assert.deepEqual(h.firefox.storage["closedGroups.v1"], records);
  await prompt.leave();
  assert.equal(parking.reply.ok, true);
  assert.deepEqual(h.firefox.storage["closedGroups.v1"], records, "so that they join it when the window comes back");
});

test("parking the last other window while one waits to close leaves Firefox a window", async () => {
  const h = await setup();
  const {prompt, parking} = await parkWithPrompt(h);
  assert.equal((await h.request("context.park", {windowId: h.home})).ok, true);
  assert.equal(h.firefox.windows.has(h.home), false);
  assert.equal(h.firefox.windows.size, 2, "the closing window and a spare one");
  await prompt.leave();
  assert.equal(parking.reply.ok, true);
  assert.deepEqual(
    [...h.firefox.windows.keys()].map(id => h.firefox.windowTabs(id).map(item => item.url)),
    [["about:blank"]],
  );
});

test("archiving a context with two windows waits for each, and the other one of them stays as it is", async () => {
  const h = await setup();
  const {windowId: older} = h.firefox.openWindow(
    [{url: "https://example.com/a", title: "a", active: true, metadata: tab("a", null, {active: true})}],
    {contextId: "work"},
  );
  await pass(h, 20000);
  // The older window closes first, and its page asks.
  const prompt = promptOnClose(h, older);
  const archiving = started(h.request("context.archive", {windowId: h.home, contextId: "work"}));
  await pass(h, IN_QUEUE);
  assert.equal(prompt.asked, 1);
  assert.equal((await h.request("tree.get", {windowId: h.home})).ok, true);
  // The window that closes after it is another one of the same context.
  const fold = started(h.request("tab.fold", {windowId: h.work, tabId: "a", folded: true}));
  await pass(h, 1000);
  assert.equal(fold.reply, undefined);
  await prompt.leave();
  assert.deepEqual(archiving.reply, {ok: true, result: {id: "work", name: "Work", tabs: 4}});
  assert.equal(h.firefox.windows.has(h.work), false);
  await pass(h, 1000);
  assert.equal(fold.reply.ok, false);
  assert.equal(h.firefox.storage["archivedContexts.v1"].work.tabs.find(node => node.id === "a").folded, false);
});

test("an update of the extension is not installed while a window waits to close", async () => {
  const h = await setup();
  let reloads = 0;
  h.firefox.browser.runtime.reload = () => {
    reloads++;
  };
  h.firefox.browser.storage.session = {get: async () => ({}), set: async () => {}, remove: async () => {}};
  const {parking} = await parkWithPrompt(h);
  h.firefox.events.runtime.onUpdateAvailable.fire({version: "2.0.0"});
  await pass(h, 1000);
  assert.equal(reloads, 0);
  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  assert.equal(h.strip(), "a b* c* d");
  assert.equal(reloads, 1, "after the request that parked");
});

test("a background that stops during the wait leaves what one that held the queue left", async () => {
  const h = await setup();
  const {prompt} = await parkWithPrompt(h);
  const saved = h.saved();
  // Chrome stops its worker, or the extension is loaded again: nothing of the wait is stored anywhere.
  h.timers.length = 0;
  for (const group of Object.values(h.firefox.events)) for (const event of Object.values(group)) event.listeners = [];
  const timers = [];
  const again = loadBackground(h.firefox, {
    globals: {setTimeout: (run, ms) => timers.push({run, ms}), clearTimeout() {}},
  });
  await again.idle();
  assert.deepEqual(savedContexts(h.firefox.storage).work, saved, "the context is saved, with its group");
  assert.equal(h.strip(), "a b c d", "the tabs are out of their group");
  assert.equal(h.firefox.storage["closedGroups.v1"].length, 1, "and recorded as closed");
  const tree = await again.request("tree.get", {windowId: h.work});
  assert.equal(tree.ok, true, "the window's requests are answered");
  // The next tab that opens anywhere brings them back into their group, as tabs that were reopened.
  const created = await h.firefox.browser.tabs.create({windowId: h.home, url: "https://example.com/new", title: "New"});
  h.firefox.events.tabs.onCreated.fire(created);
  await again.idle();
  assert.equal(h.strip(), "a b* c* d");
  // A later Leave still closes the window, and its context is parked.
  await prompt.close();
  await again.idle();
  const [row] = (await again.request("context.list", {windowId: h.home})).result;
  assert.deepEqual([row.id, row.windowId, row.tabs], ["work", null, 4]);
});

test("a switch without a window waits, as it is for whichever window is in front", async () => {
  const h = await setup();
  const {parking} = await parkWithPrompt(h);
  const switching = started(h.request("context.switch", {contextId: "home"}));
  await pass(h, 1000);
  assert.equal(switching.reply, undefined);
  assert.equal(parking.reply, undefined);
  assert.equal(h.firefox.windows.size, 2);
});

test("a tool's context.open of the closing window's context waits", async () => {
  const h = await setup();
  const client = await (await pairedTools(h)).pair("Agent", []);
  const {parking} = await parkWithPrompt(h);
  const open = started(client.call("context.open", {context: "Work"}));
  await pass(h, 1000);
  assert.equal(open.reply, undefined);
  assert.equal(h.firefox.windows.get(h.work).focused, false);
  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  await pass(h, 1000);
  assert.equal(open.reply.ok, true);
});

test("parking the last other window while a context with two windows is archived leaves Firefox a window", async () => {
  const h = await setup();
  const {windowId: older} = h.firefox.openWindow(
    [{url: "https://example.com/o", title: "o", active: true, metadata: tab("o", null, {active: true})}],
    {contextId: "work"},
  );
  await pass(h, 20000);
  // The older window closes first, and its page asks. The other window of the context closes after it.
  const prompt = promptOnClose(h, older);
  const archiving = started(h.request("context.archive", {windowId: h.work, contextId: "work"}));
  await pass(h, IN_QUEUE);
  assert.equal(prompt.asked, 1);
  assert.equal((await h.request("context.park", {windowId: h.home})).ok, true);
  assert.equal(h.firefox.windows.size, 3, "the archive's two windows and a spare one");
  await prompt.leave();
  assert.equal(archiving.reply.ok, true);
  await pass(h, 1000);
  assert.deepEqual(
    [...h.firefox.windows.keys()].map(id => h.firefox.windowTabs(id).map(item => item.url)),
    [["about:blank"]],
    "Firefox has a window left",
  );
});

test("parking one of a context's two windows does not make the other one count as going", async () => {
  const h = await setup();
  const {windowId: older} = h.firefox.openWindow(
    [{url: "https://example.com/o", title: "o", active: true, metadata: tab("o", null, {active: true})}],
    {contextId: "work"},
  );
  await pass(h, 20000);
  const {prompt, parking} = await parkWithPrompt(h);
  assert.equal((await h.request("context.park", {windowId: h.home})).ok, true);
  assert.deepEqual([...h.firefox.windows.keys()], [h.work, older], "no spare window: the context's other window stays");
  await prompt.leave();
  assert.equal(parking.reply.ok, true);
  assert.deepEqual([...h.firefox.windows.keys()], [older]);
});

// A close without a prompt that takes `ms`, as that of a window with many tabs does.
function closesAfter(h, ms, windowId = h.work) {
  const {remove} = h.firefox.browser.windows;
  h.firefox.browser.windows.remove = id => {
    if (id !== windowId) return remove(id);
    return new Promise(resolve => {
      h.timers.push({ms, at: h.firefox.clock.now() + ms, run: () => resolve(remove(id))});
    });
  };
}

test("a close that ends within its time in the queue lets nothing in before the rest of its request", async () => {
  const h = await setup();
  closesAfter(h, IN_QUEUE - 50);
  const order = [];
  const sent = (name, method, params) =>
    h.request(method, params).then(reply => {
      const parks = h.firefox.storage["actionAnalytics.v1"];
      order.push([name, reply.ok, JSON.stringify(parks).includes("context.park")]);
    });
  const requests = [sent("park", "context.park", {windowId: h.work})];
  await flush();
  requests.push(sent("the other window", "tree.get", {windowId: h.home}));
  requests.push(sent("the window itself", "tree.get", {windowId: h.work}));
  await pass(h, IN_QUEUE - 100);
  assert.deepEqual(order, [], "the close holds the queue up");
  assert.equal(h.strip(), "a b c d");
  await pass(h, 100);
  await Promise.all(requests);
  assert.deepEqual(
    order,
    [
      ["park", true, true],
      ["the other window", true, true],
      ["the window itself", false, true],
    ],
    "in the order in which they came, each after the park was counted",
  );
  assert.equal(h.timers.filter(timer => [IN_QUEUE, WAIT].includes(timer.ms)).length, 0);
});

test("a close that only takes longer than its time in the queue ends as one that does not", async () => {
  const h = await setup();
  closesAfter(h, IN_QUEUE + 150);
  const parking = started(h.request("context.park", {windowId: h.work}));
  await pass(h, IN_QUEUE);
  assert.equal(h.run("slowCloses.size"), 1);
  assert.equal((await h.request("tree.get", {windowId: h.home})).ok, true);
  await pass(h, 150);
  assert.deepEqual(parking.reply, {ok: true, result: {id: "work", saved: true, tabs: 4}});
  assert.equal(h.saved().groups.length, 1);
  assert.equal(h.run("slowCloses.size"), 0);
});

test("only the job that has the queue's turn can wait outside the queue", async () => {
  const h = await setup();
  const outside = /Only the job that has the queue's turn can wait outside the queue\./;
  await assert.rejects(h.run("outsideQueue(undefined, Promise.resolve())"), outside);
  // A turn that has ended, as a function would have that kept it for later.
  await h.run("var ended; serialize(turn => { ended = turn; })");
  await assert.rejects(h.run("outsideQueue(ended, Promise.resolve())"), outside);
  // Another job has the turn meanwhile. It keeps it.
  h.run("var release; var held = serialize(() => new Promise(resolve => { release = resolve; }))");
  await flush();
  await assert.rejects(h.run("outsideQueue(ended, Promise.resolve())"), outside);
  const behind = started(h.request("tree.get", {windowId: h.home}));
  await flush();
  assert.equal(behind.reply, undefined, "the job behind it has not started");
  h.run("release()");
  await flush();
  assert.equal(behind.reply.ok, true);
  // A job that gives its turn twice.
  const twice = h.run(
    "serialize(turn => Promise.all([outsideQueue(turn, Promise.resolve(1)), outsideQueue(turn, Promise.resolve(2))]))",
  );
  await assert.rejects(twice, outside);
  await h.idle();
  // A job that ends without waiting for what it gave its turn for.
  h.run("var late; serialize(turn => void outsideQueue(turn, new Promise(resolve => { late = resolve; })))");
  await flush();
  h.run("late()");
  await h.idle();
  assert.equal((await h.request("tree.get", {windowId: h.home})).ok, true, "the queue goes on");
  // Without its turn, a job that must wait for a closing window says so, and does not keep the queue from the request
  // that it waits for.
  const {parking} = await parkWithPrompt(h);
  await assert.rejects(h.run("afterSlowCloses(undefined)"), outside);
  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
});

// Tabs that had closed in the window are reopened there while its page asks, as Firefox's Reopen Closed Tab does. After
// Stay the window is as on main, where all that is done for a reopened tab waited for the park: each one in its group
// and at its place. `strip` and `parents` are what main ends with.
for (const [name, {tabs, group, closes, strip, parents = {}}] of Object.entries({
  "the last tab of the group": {
    tabs: [tab("a", null, {active: true}), tab("b"), tab("c"), tab("d")],
    group: ["b", "c"],
    closes: async h => {
      await h.firefox.browser.tabs.remove(h.native("c").id);
      h.firefox.finishClosing();
      await pass(h, 20000);
      assert.equal(h.strip(), "a b* d");
    },
    strip: "a b* c* d",
  },
  "a tab in the middle of the group": {
    tabs: [tab("a", null, {active: true}), tab("b"), tab("c"), tab("d"), tab("e")],
    group: ["b", "c", "d"],
    closes: async h => {
      await h.firefox.browser.tabs.remove(h.native("c").id);
      h.firefox.finishClosing();
      await pass(h, 20000);
      assert.equal(h.strip(), "a b* d* e");
    },
    strip: "a b* c* d* e",
  },
  "a branch of the group, whose places in the window are no longer known": {
    tabs: [tab("a", null, {active: true}), tab("b"), tab("c"), tab("c1", "c"), tab("d"), tab("e")],
    group: ["b", "c", "c1", "d"],
    closes: async h => {
      await h.ask("tab.close", {windowId: h.work, tabIds: ["c"], includeDescendants: true});
      await pass(h, 20000);
      assert.equal(h.strip(), "a b* d* e");
      // The background has started again since: it has the closed branch stored, and the closed tabs' places only in memory.
      h.run(`closedPlaces.get(${h.work}).closed.clear()`);
    },
    strip: "a b* c* c1* d* e",
    parents: {c1: "c"},
  },
  "a parent whose child has moved away from it, and whose place in the window is no longer known": {
    tabs: [tab("a", null, {active: true}), tab("p"), tab("k", "p"), tab("x"), tab("b"), tab("c")],
    group: ["b", "c"],
    closes: async h => {
      await h.firefox.browser.tabs.remove(h.native("p").id);
      h.firefox.finishClosing();
      await pass(h, 20000);
      // In Firefox's tab strip, which leaves it the child of the closed tab.
      await h.firefox.browser.tabs.move(h.native("k").id, {windowId: h.work, index: 2});
      await pass(h, 20000);
      assert.equal(h.strip(), "a x k b* c*");
      // The background has started again since: it has the closed parent stored, and its place only in memory.
      h.run(`closedPlaces.get(${h.work}).closed.clear()`);
    },
    strip: "a p k x b* c*",
    parents: {k: "p"},
  },
  "a parent whose child is in the group, apart from it": {
    tabs: [tab("a", null, {active: true}), tab("p"), tab("x"), tab("k", "p"), tab("b")],
    group: ["k", "b"],
    closes: async h => {
      await h.ask("tab.place", {windowId: h.work, tabId: "x", targetId: "p", position: "after"});
      assert.equal(h.strip(), "a p x k* b*");
      await h.firefox.browser.tabs.remove(h.native("p").id);
      h.firefox.finishClosing();
      await pass(h, 20000);
      assert.equal(h.strip(), "a x k* b*");
    },
    strip: "a p x k* b*",
  },
})) {
  test(`${name}, reopened in the closing window during the prompt, is at its place after Stay`, async () => {
    const h = await setup({tabs, group});
    await closes(h);
    const {parking} = await parkWithPrompt(h, "context.park", {}, h.strip().replaceAll("*", ""));
    for (const {tab: closed} of await h.firefox.browser.sessions.getRecentlyClosed({})) {
      if (closed) await h.firefox.browser.sessions.restore(closed.sessionId);
    }
    await pass(h, 1000);
    assert.doesNotMatch(h.strip(), /\*/, "nothing is grouped before the answer");
    await pass(h, WAIT);
    assert.equal(parking.reply.code, "windowNotClosed");
    await pass(h, 20000);
    assert.equal(h.strip(), strip);
    assert.deepEqual(h.firefox.storage["closedGroups.v1"] ?? [], [], "no tab is still recorded as closed");
    const tree = await h.ask("tree.get", {windowId: h.work});
    assert.deepEqual(
      Object.fromEntries(tree.flatMap(node => (node.parentId ? [[node.id, node.parentId]] : []))),
      parents,
    );
    assert.equal(
      h
        .saved()
        .tabs.map(node => `${node.id}${node.groupId ? "*" : ""}`)
        .join(" "),
      strip,
      "and it is saved so",
    );
  });
}

test("a move that is taken back keeps its new window when the only other window waits to close", async () => {
  const h = await setup({contexts: {home: {id: "home", name: "Home", tabs: [tab("h1", null, {active: true})]}}});
  const {prompt, parking} = await parkWithPrompt(h);
  // The tab closes as the new context's window opens, and its window with it.
  const {windows, tabs} = h.firefox.browser;
  const {create: createWindow} = windows;
  windows.create = async options => {
    const created = await createWindow(options);
    await tabs.remove(h.native("h1").id);
    h.firefox.finishClosing();
    return created;
  };
  h.firefox.fault.tabsMove = id => {
    if (!h.firefox.tabs.has(id)) throw new Error(`Invalid tab ID: ${id}`);
  };
  const {create: createTab} = tabs;
  tabs.create = async options => {
    if (!h.firefox.windows.has(options.windowId)) throw new Error(`Invalid window ID: ${options.windowId}`);
    return createTab(options);
  };
  const reply = await h.request("tab.move", {windowId: h.home, newContextName: "New", tabIds: ["h1"]});
  assert.equal(reply.code, "moveTabClosed");
  assert.equal(h.firefox.windows.has(h.home), false);
  assert.equal(h.firefox.windows.size, 2, "the closing window and the new one");
  await prompt.leave();
  assert.equal(parking.reply.ok, true);
  assert.equal(h.firefox.windows.size, 1, "Firefox has a window left");
});

test("a job that ends while the turn that it gave away waits to come back lets no job start early", async () => {
  const h = await setup();
  // A gives its turn for `wait` and does not wait for it; B has the queue meanwhile.
  h.run(`var log = [], wait, endA, endB;
    serialize(async turn => {
      void outsideQueue(turn, new Promise(resolve => { wait = resolve; }));
      await new Promise(resolve => { endA = resolve; });
    });
    serialize(() => new Promise(resolve => { endB = resolve; })).then(() => log.push("B ends"));`);
  await flush();
  h.run("wait()");
  await flush();
  h.run("endA()");
  await flush();
  h.run(`serialize(() => { log.push("C starts"); })`);
  await flush();
  assert.deepEqual([...h.run("log")], [], "C waits for B");
  h.run("endB()");
  await flush();
  assert.deepEqual([...h.run("log")], ["B ends", "C starts"]);
  await h.idle();
});

// The five seconds are over with the prompt still open, and another job has the queue. Before the request has its turn
// again the window closes: by a late Leave, which settles windows.remove, or in another way, which only Firefox's event
// tells. The request then goes on as for a window that closed in time.
for (const [method, params, result] of [
  ["context.park", {}, {id: "work", saved: true, tabs: 4}],
  ["context.switch", {contextId: "home"}, {saved: true, tabs: 4}],
  ["context.archive", {contextId: "work"}, {id: "work", name: "Work", tabs: 4}],
]) {
  for (const how of ["a late Leave", "another close"]) {
    test(`${method}: ${how} while another job has the queue is answered as a window that closed`, async () => {
      const h = await setup();
      const sent = [];
      h.firefox.browser.runtime.sendMessage = async message => {
        if ("windowStillOpen" in message) sent.push(message);
      };
      const {prompt, parking} = await parkWithPrompt(h, method, params);
      // A tab of the other window asks whether to leave it too. Closed without the turn of a page's request, as a tool's
      // batch closes it, that close holds the queue up until the answer.
      const {remove} = h.firefox.browser.tabs;
      let answerTab;
      const tabAnswered = new Promise(resolve => {
        answerTab = resolve;
      });
      const {id} = h.native("h2");
      h.firefox.browser.tabs.remove = ids =>
        [ids].flat().includes(id) ? tabAnswered.then(() => remove(ids)) : remove(ids);
      const closing = started(h.run(`serialize(() => closeTabs({windowId: ${h.home}, tabIds: ["h2"]}))`));
      await pass(h, WAIT);
      assert.equal(parking.reply, undefined, "the five seconds are over, and the request waits for its turn");
      if (how === "a late Leave") await prompt.leave();
      else {
        await prompt.close();
        h.firefox.events.windows.onRemoved.fire(h.work);
      }
      assert.equal(h.firefox.windows.has(h.work), false);
      answerTab();
      await pass(h, 1000);
      assert.ok(closing.reply, "the close of the tab is over");
      assert.equal(parking.reply.ok, true, parking.reply.error);
      assert.deepEqual(parking.reply.result, method === "context.switch" ? {windowId: h.home, ...result} : result);
      assert.deepEqual(sent, [], "no page is told that the window is still open");
      assert.deepEqual([...h.run("stillOpenNotices.keys()")], [], "and no notice is kept for it");
      assert.equal(h.firefox.storage["closedGroups.v1"].length, 1, "its group is still recorded");
      assert.equal(h.run("slowCloses.size"), 0);
      const archived = h.firefox.storage["archivedContexts.v1"]?.work;
      assert.equal(Boolean(archived), method === "context.archive");
      assert.equal((archived ?? h.saved()).groups.length, 1);
    });
  }
}

test("a request that waited for the closing window sees a tab that was reopened there in its group", async () => {
  const h = await setup();
  await h.firefox.browser.tabs.remove(h.native("c").id);
  h.firefox.finishClosing();
  await pass(h, 20000);
  const {parking} = await parkWithPrompt(h, "context.park", {}, "a b d");
  const [closed] = (await h.firefox.browser.sessions.getRecentlyClosed({})).filter(entry => entry.tab);
  await h.firefox.browser.sessions.restore(closed.tab.sessionId);
  await pass(h, 500);
  // The closing window's own sidebar, and a save of it, asked for after the tab came back. On main both come after
  // the check for reopened tabs in the queue.
  const tree = started(h.request("tree.get", {windowId: h.work}));
  let saved;
  const save = h.request("context.save", {windowId: h.work}).then(() => {
    saved = h
      .saved()
      .tabs.map(node => `${node.id}${node.groupId ? "*" : ""}`)
      .join(" ");
  });
  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  await save;
  assert.equal(tree.reply.result.map(node => `${node.id}${node.groupId ? "*" : ""}`).join(" "), "a b* c* d");
  assert.equal(saved, "a b* c* d");
});
