"use strict";

// Tabs that are closed while a page of one of them asks whether to leave it (#587). Firefox closes the other tabs and
// answers tabs.remove when the user has answered the prompt. The request waits for that outside the background's queue,
// so the other windows go on working, and nothing acts on the tab's window or on its context until the request goes on
// (`removeTabs` and `waitForClose` in background.js). What the user sees after "Stay on page" and after "Leave page" is
// what it was when the close kept the queue: the tests compare the two.
// The second part is about a window that stayed open after the wait for it ended: it still closes when its user
// chooses to leave, so it does not count as a window that Firefox has left (`closePending`).
// tests/e2e/scenarios/close-tab-leave-prompt.mjs and park-after-leave-prompt-wait.mjs do both in a real Firefox.

const assert = require("node:assert/strict");
const {createHash, webcrypto} = require("node:crypto");
const {test} = require("node:test");
const {createClock, createFirefox, loadBackground, settle, tab, savedContexts} = require("./helpers/firefox");
const {connectHost} = require("./helpers/native");

// How long a close keeps the queue, and how long a request waits for a window to close.
const IN_QUEUE = 250;
const WAIT = 5000;
const CONTAINER = "firefox-container-1";
const ALL = {allContexts: true, contextIds: [], notes: true, parked: true, write: true};

// Two windows with a context each, and a clock that the test moves. "work" has the tabs b and c in a group, unless
// `tabs` and `group` say otherwise.
// With `refuses`, the context store can't read the saved contexts from the start, until `h.storeWorks()`.
async function setup({
  tabs = [tab("a", null, {active: true}), tab("b"), tab("c"), tab("d")],
  group = ["b", "c"],
  live = ["work", "home"],
  refuses = false,
} = {}) {
  const firefox = createFirefox({
    contexts: {
      work: {id: "work", name: "Work", tabs},
      home: {id: "home", name: "Home", tabs: [tab("h1", null, {active: true}), tab("h2")]},
    },
    live,
    clock: createClock(Date.UTC(2026, 2, 1)),
  });
  await firefox.browser.contextualIdentities.create({name: "Job", color: "blue", icon: "circle"});
  if (refuses) firefox.fault.storageSet = values => "contextIndex.v1" in values;
  const timers = [];
  const globals = {
    // A hash is there at once, so that the background only ever waits for the test's timers and for Firefox (`flush`).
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
  if (refuses) h.expectReports("start: read the saved contexts: Error: Simulated storageSet failure");
  // The storage works again, and the store's next try, ten seconds after its last one, reads the contexts.
  h.storeWorks = async () => {
    firefox.fault.storageSet = null;
    await pass(h, 10000);
    await h.ask("context.list", {});
  };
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
  if (group.length)
    await h.ask("group.create", {windowId: h.work, tabIds: group, title: "Trip", includeDescendants: false});
  // Past the start of the background, when no window counts as new, and the group is saved.
  await pass(h, 20000);
  return h;
}

// Whatever the background can do without a timer is done.
async function flush() {
  for (let i = 0; i < 5; i++) await settle();
}

// Lets `ms` pass, running each timer when it is due. It also works while a request holds the queue up.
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

// What a request has come to: `reply` once it is answered.
function started(promise) {
  const state = {reply: undefined};
  void promise.then(reply => {
    state.reply = reply;
  });
  return state;
}

// The pages of these tabs ask whether to leave them, each time one of them is closed, as Firefox 163 does it
// (Tabbrowser.sys.mjs: removeTabs, removeTab):
// - A call that names several tabs, all of the window's, is a close of the window. No tab closes while a page asks.
//   After `stay()` all are still open, and after `leave()` the window is gone with every tab in it, also one that opened
//   meanwhile.
// - Otherwise the tabs that do not ask close at once, but the one that the window shows, which closes after the answer,
//   whatever that is. After `stay()` the tabs that asked are still open, and after `leave()` they are gone, and the
//   window with them if no other tab is left in it then.
// tabs.remove settles when the user has answered every prompt.
function promptOnTabs(h, ...ids) {
  const {remove} = h.firefox.browser.tabs;
  const asking = new Set(ids.map(id => h.native(id).id));
  // Firefox tells that its list of closed tabs changed, and that a window closed with its last tab. A tab that an
  // extension closes is gone at once, without the closing animation.
  const closes = async closing => {
    const open = new Set(h.firefox.windows.keys());
    await remove(closing);
    h.firefox.finishClosing();
    for (const id of open) if (!h.firefox.windows.has(id)) h.firefox.events.windows.onRemoved.fire(id);
    h.firefox.events.sessions.onChanged.fire();
  };
  const answered = prompt =>
    new Promise(resolve => {
      prompt.asked++;
      prompt.answer = leaves => {
        prompt.answer = null;
        resolve(leaves);
      };
    });
  // `remove`: closes tabs as the user does in Firefox, without a prompt.
  const prompt = {asked: 0, answer: null, asking, remove};
  h.firefox.browser.tabs.remove = async given => {
    const all = [given].flat().filter(id => h.firefox.tabs.has(id));
    const kept = all.filter(id => asking.has(id));
    if (!kept.length) return remove(given);
    const {windowId} = h.firefox.tabs.get(kept[0]);
    const inWindow = h.firefox.windowTabs(windowId);
    if (all.length > 1 && inWindow.every(item => all.includes(item.id))) {
      if (await answered(prompt)) await closes(h.firefox.windowTabs(windowId).map(item => item.id));
      return;
    }
    const shown = all.filter(id => !kept.includes(id) && h.firefox.tabs.get(id).active);
    const others = all.filter(id => !kept.includes(id) && !shown.includes(id));
    if (others.length) await closes(others);
    const leaves = await answered(prompt);
    const last = [...(leaves ? kept : []), ...shown].filter(id => h.firefox.tabs.has(id));
    if (last.length) await closes(last);
  };
  const answer = leaves => async () => {
    assert.ok(prompt.answer, "a prompt is open");
    prompt.answer(leaves);
    await flush();
  };
  prompt.stay = answer(false);
  prompt.leave = answer(true);
  return prompt;
}

// A page of the window asks whether to leave it when the window is closed: windows.remove settles when the user
// answers Leave, with `leave()`, or the window closes in another way, and never after "Stay on page".
function promptOnWindow(h, windowId = h.work) {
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
    h.firefox.events.windows.onRemoved.fire(windowId);
    await flush();
  };
  return prompt;
}

// Closes tabs of "work" from its own sidebar while a page of `asking` asks, up to where the request has left the queue.
async function closeWithPrompt(h, asking, params, method = "tab.close") {
  const prompt = promptOnTabs(h, ...asking);
  const closing = started(h.request(method, {windowId: h.work, ...params}));
  await pass(h, IN_QUEUE);
  assert.equal(prompt.asked, 1, "Firefox was asked to close the tabs");
  assert.equal(closing.reply, undefined, "the request waits for the answer");
  assert.equal(h.run("slowCloses.size"), 1, "outside the queue");
  return {prompt, closing};
}

const marked = nodes => nodes.map(node => `${node.id}${node.groupId ? "*" : ""}`).join(" ");

test("while a page of a closing tab asks, the other window's requests are answered, and the tab's own window waits", async () => {
  const h = await setup();
  const prompt = promptOnTabs(h, "d");
  const closing = started(h.request("tab.close", {windowId: h.work, tabIds: ["d"]}));
  await flush();
  assert.equal(prompt.asked, 1);
  // A close that takes no longer than most do keeps the queue's turn, so that nothing comes between its steps.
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
    list.map(({id, windowId, tabs}) => [id, windowId, tabs]),
    [
      ["work", h.work, 4],
      ["home", h.home, 2],
    ],
  );
  assert.equal((await h.ask("palette.tabs", {windowId: h.home, all: true})).length, 6);
  await h.ask("tab.fold", {windowId: h.home, tabId: "h1", folded: true});
  await h.ask("tab.close", {windowId: h.home, tabIds: ["h2"]});

  // What the window's own sidebar asks waits, as it did when the close kept the queue.
  const own = started(h.request("tree.get", {windowId: h.work}));
  // There is no limit to the wait: Firefox answers when the user does.
  await pass(h, 60000);
  assert.equal(own.reply, undefined);
  assert.equal(closing.reply, undefined);
  assert.equal((await h.request("tree.get", {windowId: h.home})).ok, true);

  await prompt.stay();
  assert.deepEqual(closing.reply, {ok: true, result: {closed: 0}});
  assert.deepEqual(
    own.reply.result.map(node => node.id),
    ["a", "b", "c", "d"],
  );
  assert.equal(h.run("slowCloses.size"), 0);
  assert.equal(h.timers.filter(timer => timer.ms === IN_QUEUE).length, 0, "no timer of the wait is left");
});

// What a close leaves behind: the reply, the windows, what is saved, and the records that bring closed tabs back.
async function outcome(h, reply) {
  await pass(h, 20000);
  // The next time Firefox's list of closed tabs changes, the background looks for tabs that are back. After a wait
  // outside the queue it has done so already, and no longer takes a tab that stayed for one that closed.
  h.firefox.events.sessions.onChanged.fire();
  await pass(h, 20000);
  const {record: replied, ...result} = reply.result ?? reply;
  const undo = record =>
    record && {
      branch: record.branch,
      contextId: record.contextId,
      order: record.order.map(node => `${node.id}<${node.parentId ?? ""}`).join(" "),
      tabs: marked(record.tabs),
      links: record.links,
      groups: record.groups.map(group => group.title),
      sessions: record.sessions.length,
      window: record.windowSession,
      earlierWindows: Boolean(record.earlierWindows),
      emptied: record.emptied,
    };
  const windows = {};
  for (const id of h.firefox.windows.keys()) {
    const tree = await h.ask("tree.get", {windowId: id});
    windows[h.firefox.windows.get(id).contextId ?? id] = {
      strip: h.strip(id),
      parents: tree.map(node => `${node.id}<${node.parentId ?? ""}`).join(" "),
      active: tree.find(node => node.active)?.id,
      containers: tree.filter(node => node.cookieStoreId === CONTAINER).map(node => node.id),
    };
  }
  // A tab that opened meanwhile has an ID of its own.
  const named = value => JSON.parse(JSON.stringify(value).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "new"));
  return named({
    reply: result,
    replied: undo(replied),
    windows,
    saved: Object.fromEntries(
      Object.values(savedContexts(h.firefox.storage)).map(context => [
        context.id,
        [marked(context.tabs), (context.groups ?? []).map(group => group.title)],
      ]),
    ),
    closedGroups: (h.firefox.storage["closedGroups.v1"] ?? []).map(({group, tabIds, open}) => [
      group.title,
      tabIds,
      open,
    ]),
    undo: undo(h.firefox.storage["branchUndo.v1"]),
    closedParents: h.run("[...closedParents]"),
    closedInFirefox: h.firefox.recentlyClosed.map(entry => entry.tab?.title ?? `window of ${entry.window.tabs.length}`),
    reports: h.run("reportedErrors.length"),
  });
}

// Each way to close tabs, with the tabs whose pages ask. `call`: the background's function and what it gets, for the run
// in which the close keeps the queue, as every close did before.
const CLOSES = {
  "one tab": {
    asking: ["d"],
    method: "tab.close",
    params: {tabIds: ["d"]},
  },
  "a whole group, of which one tab asks": {
    asking: ["c"],
    method: "tab.close",
    params: {tabIds: ["b", "c"]},
  },
  "a group with Close group": {
    asking: ["b"],
    method: "group.close",
    params: h => ({groupId: h.native("b").groupId, record: true}),
    call: "closeGroup",
  },
  "the rest of a group of which a tab closed before": {
    tabs: [tab("a", null, {active: true}), tab("b"), tab("c"), tab("d"), tab("e")],
    group: ["b", "c", "d"],
    before: async h => {
      await h.firefox.browser.tabs.remove(h.native("b").id);
      h.firefox.finishClosing();
      h.firefox.events.sessions.onChanged.fire();
      await pass(h, 20000);
    },
    asking: ["d"],
    method: "tab.close",
    params: {tabIds: ["c", "d"]},
  },
  "several tabs, one of a group that stays": {
    asking: ["a"],
    method: "tab.close",
    params: {tabIds: ["a", "c"], record: true},
  },
  "a folded branch whose parent asks": {
    tabs: [tab("a", null, {active: true}), tab("p", null, {folded: true}), tab("p1", "p"), tab("p2", "p1"), tab("d")],
    group: ["p", "p1", "p2"],
    asking: ["p"],
    method: "tab.close",
    params: {tabIds: ["p"], includeFoldedBranches: true},
  },
  "a branch of which a child asks": {
    tabs: [tab("a", null, {active: true}), tab("p"), tab("p1", "p"), tab("p2", "p1"), tab("d")],
    group: [],
    asking: ["p1"],
    method: "tab.close",
    params: {tabIds: ["p"], includeDescendants: true},
  },
  "a tab with children that stay, and another one that asks": {
    tabs: [tab("a", null, {active: true}), tab("p"), tab("p1", "p"), tab("p2", "p1"), tab("d")],
    group: ["p1", "p2"],
    asking: ["d"],
    method: "tab.close",
    params: {tabIds: ["p", "d"]},
  },
  "a pinned tab with a child, and a tab that asks": {
    tabs: [
      tab("x", null, {pinned: true}),
      tab("y", null, {pinned: true}),
      tab("a", null, {active: true}),
      tab("k", "x"),
      tab("d"),
    ],
    group: [],
    asking: ["d"],
    method: "tab.close",
    params: {tabIds: ["x", "d"]},
  },
  "every tab of the window, as a branch": {
    tabs: [tab("a", null, {active: true}), tab("a1", "a"), tab("a2", "a")],
    group: [],
    asking: ["a1"],
    method: "tab.close",
    params: {tabIds: ["a"], includeDescendants: true, record: true},
  },
  "every tab of the window, as tabs": {
    asking: ["a", "c"],
    method: "tab.close",
    params: {tabIds: ["a", "b", "c", "d"]},
  },
  "a tab that is reopened in a container": {
    asking: ["c"],
    method: "tab.reopen-in-container",
    params: {tabIds: ["b", "c", "d"], containerId: CONTAINER},
    call: "reopenInContainer",
  },
  "a tab whose copy is shown instead": {
    tabs: [tab("a", null, {active: true}), tab("b"), tab("c"), tab("d", null, {url: "https://example.com/h2"})],
    asking: ["d"],
    method: "tab.copies.go",
    params: h => ({tabId: "d", copy: {tabId: "h2", windowId: h.home, contextId: "home"}}),
    call: "goToTabCopy",
  },
};

// What happens in Firefox while the prompt is open. The background hears of it at once, and did so only after the
// answer when the close kept the queue.
const MEANWHILE = {
  nothing: async () => {},
  "a tab opens in the other window, and a page of the window gets a title": async h => {
    const created = await h.firefox.browser.tabs.create({
      windowId: h.home,
      url: "https://example.com/new",
      title: "New",
    });
    h.firefox.events.tabs.onCreated.fire(created);
    h.firefox.events.sessions.onChanged.fire();
    const {id} = h.firefox.windowTabs(h.work).at(-1);
    Object.assign(h.firefox.tabs.get(id), {title: "Changed"});
    h.firefox.events.tabs.onUpdated.fire(id, {title: "Changed"}, structuredClone(h.firefox.tabs.get(id)));
  },
  "the tabs that closed are reopened, and a tab opens in the window": async h => {
    for (const {tab: closed} of await h.firefox.browser.sessions.getRecentlyClosed({})) {
      if (closed?.windowId === h.work) await h.firefox.browser.sessions.restore(closed.sessionId);
    }
    const created = await h.firefox.browser.tabs.create({
      windowId: h.work,
      url: "https://example.com/new",
      title: "New",
    });
    h.firefox.events.tabs.onCreated.fire(created);
  },
  "a tab of the window is pinned, and one is moved in the strip": async (h, prompt) => {
    const others = h.firefox.windowTabs(h.work).filter(item => !prompt.asking.has(item.id) && !item.pinned);
    if (others.length) await h.firefox.browser.tabs.update(others[0].id, {pinned: true});
    if (others.length > 1) await h.firefox.browser.tabs.move(others.at(-1).id, {windowId: h.work, index: 1});
  },
  "a tab is dragged out to the other window, and one is dragged in": async (h, prompt) => {
    const drag = async (id, from, to) => {
      const {index} = h.firefox.tabs.get(id);
      h.firefox.events.tabs.onDetached.fire(id, {oldWindowId: from, oldPosition: index});
      await h.firefox.browser.tabs.move(id, {windowId: to, index: -1});
    };
    const [other] = h.firefox.windowTabs(h.work).filter(item => !prompt.asking.has(item.id));
    if (other) await drag(other.id, h.work, h.home);
    await drag(h.native("h1").id, h.home, h.work);
  },
  "a link opens a tab from a tab of the window, and tabs are grouped and ungrouped in the strip": async (h, prompt) => {
    const others = h.firefox.windowTabs(h.work).filter(item => !prompt.asking.has(item.id) && !item.pinned);
    const [opener] = others;
    if (opener) {
      const created = await h.firefox.browser.tabs.create({
        windowId: h.work,
        url: "https://example.com/linked",
        title: "Linked",
        openerTabId: opener.id,
        index: opener.index + 1,
        active: false,
      });
      h.firefox.events.tabs.onCreated.fire(created);
    }
    const grouped = others.find(item => item.groupId);
    if (grouped) await h.firefox.browser.tabs.ungroup(grouped.id);
    const free = h.firefox.windowTabs(h.work).filter(item => !item.groupId && !item.pinned);
    if (free.length > 1)
      await h.firefox.browser.tabs.group({tabIds: [free.at(-1).id], createProperties: {windowId: h.work}});
  },
  "another tab of the window is closed, and one is viewed": async (h, prompt) => {
    const others = h.firefox.windowTabs(h.work).filter(item => !prompt.asking.has(item.id));
    if (others.length > 1) {
      await prompt.remove(others[0].id);
      h.firefox.finishClosing();
      h.firefox.events.sessions.onChanged.fire();
    }
    const shown = h.firefox.windowTabs(h.work).at(-1);
    const previous = h.firefox.windowTabs(h.work).find(item => item.active);
    for (const item of h.firefox.windowTabs(h.work)) h.firefox.tabs.get(item.id).active = item.id === shown.id;
    h.firefox.events.tabs.onActivated.fire({windowId: h.work, tabId: shown.id, previousTabId: previous?.id});
  },
};

for (const [name, {tabs, group, before, asking, method, params, call}] of Object.entries(CLOSES)) {
  for (const [meanwhile, happens] of Object.entries(MEANWHILE)) {
    for (const answer of ["stay", "leave"]) {
      test(`${name}: ${answer} ends as when the close kept the queue (meanwhile: ${meanwhile})`, async () => {
        const ends = {};
        for (const how of ["outside the queue", "in the queue"]) {
          const h = await setup({tabs, group});
          await before?.(h);
          const given = {windowId: h.work, ...(typeof params === "function" ? params(h) : params)};
          const prompt = promptOnTabs(h, ...asking);
          // Without the turn of a page's request, the close keeps the queue, as every close did before.
          const closing = started(
            how === "in the queue"
              ? h.run(`serialize(() => ${call ?? "closeTabs"}(${JSON.stringify(given)}))`)
              : h.request(method, given),
          );
          await pass(h, 1000);
          assert.equal(prompt.asked, 1, how);
          assert.equal(closing.reply, undefined, how);
          assert.equal(h.run("slowCloses.size"), how === "in the queue" ? 0 : 1, how);
          const other = started(h.request("tree.get", {windowId: h.home}));
          await pass(h, 1000);
          assert.equal(other.reply?.ok, how === "in the queue" ? undefined : true, how);
          await happens(h, prompt);
          // Longer than a window's close waits: a tab's has no limit.
          await pass(h, 7000);
          assert.equal(closing.reply, undefined, how);
          await prompt[answer]();
          await pass(h, 1000);
          assert.notEqual(closing.reply, undefined, how);
          assert.equal(h.run("slowCloses.size"), 0);
          ends[how] = await outcome(h, closing.reply);
        }
        assert.deepEqual(ends["outside the queue"], ends["in the queue"]);
      });
    }
  }
}

// One thing is not as it was. The background now hears at once of what happens in the tab's window while its page asks,
// and no longer after the answer. So a new tab that the user opens there is placed as Settings say, as at any other
// time. When the close kept the queue, the new tab had its own place in the tree by the time its turn came, and stayed
// at the end.
test("a new tab that the user opens in the window while a tab asks goes below the tab in front, as at any other time", async () => {
  for (const answer of ["stay", "leave"]) {
    const h = await setup();
    await h.firefox.browser.storage.local.set({"newTabPosition.v1": "child"});
    const {prompt, closing} = await closeWithPrompt(h, ["b"], {tabIds: ["b"]});
    // Firefox shows the tab whose page asks.
    const {id: asking} = h.native("b");
    for (const item of h.firefox.windowTabs(h.work)) h.firefox.tabs.get(item.id).active = item.id === asking;
    h.firefox.events.tabs.onActivated.fire({windowId: h.work, tabId: asking, previousTabId: h.native("a").id});
    await pass(h, 1000);
    const created = await h.firefox.browser.tabs.create({windowId: h.work, url: "about:newtab", active: true});
    h.firefox.events.tabs.onCreated.fire(created);
    await pass(h, 5000);
    assert.equal(h.strip().replace(/[0-9a-f-]{36}/, "new"), "a b* new* c* d", answer);
    await prompt[answer]();
    await pass(h, 1000);
    assert.equal(closing.reply.result.closed, answer === "stay" ? 0 : 1);
    const tree = await h.ask("tree.get", {windowId: h.work});
    const opened = tree.find(node => node.tabId === created.id);
    assert.equal(opened.parentId, answer === "stay" ? "b" : null, answer);
    assert.equal(marked(tree).replace(opened.id, "new"), answer === "stay" ? "a b* new* c* d" : "a new* c* d", answer);
  }
});

test("no auto-save stores the window while its closing tabs are out of their group, and it is saved afterwards", async () => {
  const h = await setup();
  const before = h.saved();
  const {prompt, closing} = await closeWithPrompt(h, ["c"], {tabIds: ["b", "c"]});
  assert.equal(h.strip(), "a c d", "the tab that asks is out of its group, and the other one is closed");
  const {id} = h.native("d");
  Object.assign(h.firefox.tabs.get(id), {title: "Changed"});
  h.firefox.events.tabs.onUpdated.fire(id, {title: "Changed"}, structuredClone(h.firefox.tabs.get(id)));
  const created = await h.firefox.browser.tabs.create({windowId: h.home, url: "https://example.com/new", title: "New"});
  h.firefox.events.tabs.onCreated.fire(created);
  await pass(h, 30000);
  assert.equal(closing.reply, undefined);
  assert.deepEqual(h.saved(), before, "the context is as it was saved before the close");
  assert.deepEqual([...h.run(`slowCloses.get(${h.work}).putOff`)], [h.work]);
  assert.equal(h.saved("home").tabs.length, 3, "the other window is saved as usual");

  await prompt.stay();
  assert.deepEqual(closing.reply, {ok: true, result: {closed: 1}});
  assert.equal(h.strip(), "a c* d", "the tab that stayed has its group again");
  await pass(h, 20000);
  // The closed tab stays saved, as after any close of a tab that the context has the only copy of.
  assert.equal(marked(h.saved().tabs), "a b* c* d");
  assert.equal(h.saved().tabs.find(node => node.id === "d").title, "Changed", "the change is saved after the answer");
  assert.deepEqual(
    h.saved().groups.map(item => item.title),
    ["Trip"],
  );
});

test("what names the tab's window or its context waits for the answer, in the order in which it came", async () => {
  for (const answer of ["stay", "leave"]) {
    const h = await setup();
    const {prompt, closing} = await closeWithPrompt(h, ["d"], {tabIds: ["d"]});
    const waiting = {
      close: h.request("tab.close", {windowId: h.work, tabIds: ["a"]}),
      fromHome: h.request("tab.close", {windowId: h.home, contextId: "work", tabIds: ["b"]}),
      move: h.request("tab.move", {windowId: h.home, contextId: "work", tabIds: ["h2"]}),
      rename: h.request("context.rename", {contextId: "work", name: "Job"}),
      park: h.request("context.park", {windowId: h.work}),
    };
    const states = Object.fromEntries(Object.entries(waiting).map(([name, promise]) => [name, started(promise)]));
    await h.ask("context.rename", {contextId: "home", name: "House"});
    await h.ask("tab.note.set", {windowId: h.home, tabId: "h1", note: "Mine"});
    await pass(h, 30000);
    for (const [name, state] of Object.entries(states)) assert.equal(state.reply, undefined, `${answer}: ${name}`);
    assert.equal(h.strip(), "a b* c* d");
    assert.equal(h.strip(h.home), "h1 h2");
    assert.equal(h.saved().name, "Work");
    assert.equal(prompt.asked, 1, "Firefox is asked nothing else about the window");

    await prompt[answer]();
    await pass(h, 1000);
    assert.deepEqual(closing.reply, {ok: true, result: {closed: answer === "stay" ? 0 : 1}});
    for (const [name, state] of Object.entries(states)) assert.equal(state.reply?.ok, true, `${answer}: ${name}`);
    // The park came last: it saved what the others had left, and closed the window.
    assert.equal(h.firefox.windows.has(h.work), false);
    assert.equal(marked(h.saved().tabs), answer === "stay" ? "c* d h2" : "c* h2");
    assert.equal(h.saved().name, "Job");
  }
});

test("while the old tab of one that is reopened in a container asks, what names the window's context waits", async () => {
  const h = await setup();
  const given = {tabIds: ["c"], containerId: CONTAINER};
  const {prompt, closing} = await closeWithPrompt(h, ["c"], given, "tab.reopen-in-container");
  assert.equal(h.firefox.windowTabs(h.work).length, 5, "the window has both tabs meanwhile");
  const rename = started(h.request("context.rename", {contextId: "work", name: "Job"}));
  const {id} = h.native("d");
  Object.assign(h.firefox.tabs.get(id), {title: "Changed"});
  h.firefox.events.tabs.onUpdated.fire(id, {title: "Changed"}, structuredClone(h.firefox.tabs.get(id)));
  await pass(h, 30000);
  assert.equal(rename.reply, undefined);
  assert.equal(h.saved().tabs.length, 4, "and no auto-save stores the two");
  assert.equal((await h.request("tree.get", {windowId: h.home})).ok, true);
  await prompt.stay();
  await pass(h, 1000);
  assert.deepEqual(closing.reply, {ok: true, result: {reopened: 0, loading: 0}});
  assert.equal(rename.reply.ok, true);
  assert.equal(h.strip(), "a b* c* d");
  assert.equal(h.native("c").cookieStoreId, "firefox-default", "the tab that stayed is the one that was there");
});

test("a request that names another window without a context is answered while a tab of a window without one asks", async () => {
  const h = await setup();
  const open = () =>
    h.firefox.openWindow([
      {url: "https://example.com/u", title: "u", active: true},
      {url: "https://example.com/v", title: "v"},
    ]);
  const [first, second] = [open(), open()];
  await pass(h, 20000);
  const [, asks] = await h.ask("tree.get", {windowId: first.windowId});
  const prompt = promptOnTabs(h, asks.id);
  const closing = started(h.request("tab.close", {windowId: first.windowId, tabIds: [asks.id]}));
  await pass(h, IN_QUEUE);
  assert.equal(prompt.asked, 1);
  assert.equal(h.run(`slowCloses.get(${first.windowId}).contextId`), null);
  assert.equal((await h.request("tree.get", {windowId: second.windowId})).ok, true);
  const own = started(h.request("tree.get", {windowId: first.windowId}));
  await pass(h, 1000);
  assert.equal(own.reply, undefined, "its own window waits");
  await prompt.leave();
  assert.deepEqual(closing.reply, {ok: true, result: {closed: 1}});
  assert.equal(own.reply.result.length, 1);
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

test("a tool's batch and an update do not start while a tab asks, and what a tool reads is answered", async () => {
  const h = await setup();
  let reloads = 0;
  h.firefox.browser.runtime.reload = () => {
    reloads++;
  };
  h.firefox.browser.storage.session = {get: async () => ({}), set: async () => {}, remove: async () => {}};
  const client = await (await pairedTools(h)).pair("Agent", ["close"]);
  const {prompt, closing} = await closeWithPrompt(h, ["d"], {tabIds: ["d"]});
  const listed = await client.call("context.list");
  assert.deepEqual(
    listed.result.contexts.map(({name, tabCount}) => [name, tabCount]),
    [
      ["Work", 4],
      ["Home", 2],
    ],
  );
  const batch = started(
    client.call("action.submit", {
      operations: [{type: "close", context: "Home", tabIds: ["h2"]}],
      idempotencyKey: "a".repeat(32),
    }),
  );
  h.firefox.events.runtime.onUpdateAvailable.fire({version: "2.0.0"});
  await pass(h, 30000);
  assert.equal(batch.reply, undefined);
  assert.equal(reloads, 0);
  assert.equal(h.strip(h.home), "h1 h2");
  await prompt.stay();
  await pass(h, 5000);
  assert.deepEqual(closing.reply, {ok: true, result: {closed: 0}});
  assert.equal(batch.reply.result.state, "succeeded");
  assert.equal(h.strip(h.home), "h1");
  assert.equal(reloads, 1);
});

test("a tool's batch that closes a tab whose page asks keeps the queue, as its steps are one job", async () => {
  const h = await setup();
  const client = await (await pairedTools(h)).pair("Agent", ["close"]);
  const prompt = promptOnTabs(h, "d");
  const batch = started(
    client.call("action.submit", {
      operations: [{type: "close", context: "Work", tabIds: ["d"]}],
      idempotencyKey: "a".repeat(32),
    }),
  );
  await pass(h, IN_QUEUE);
  assert.equal(prompt.asked, 1);
  const other = started(h.request("tree.get", {windowId: h.home}));
  await pass(h, 7000);
  assert.equal(other.reply, undefined, "the other window waits, as before");
  assert.equal(h.run("slowCloses.size"), 0);
  await prompt.leave();
  await pass(h, 1000);
  assert.equal(batch.reply.result.state, "succeeded");
  assert.equal(other.reply.ok, true);
  assert.equal(h.strip(), "a b* c*");
});

test("a tab of the closing group that is reopened while another one asks is in the group after the answer", async () => {
  const h = await setup({
    tabs: [tab("a", null, {active: true}), tab("b"), tab("c"), tab("d"), tab("e")],
    group: ["b", "c", "d"],
  });
  await h.firefox.browser.tabs.remove(h.native("b").id);
  h.firefox.finishClosing();
  await pass(h, 20000);
  assert.equal(h.strip(), "a c* d* e");
  const {prompt, closing} = await closeWithPrompt(h, ["d"], {tabIds: ["c", "d"]});
  assert.equal(h.strip(), "a d e", "the group is gone while its last tab asks");
  const [closed] = (await h.firefox.browser.sessions.getRecentlyClosed({})).filter(entry => entry.tab?.title === "b");
  await h.firefox.browser.sessions.restore(closed.tab.sessionId);
  await pass(h, 30000);
  assert.equal(h.strip(), "a b d e", "nothing is grouped before the answer");
  const own = started(h.request("tree.get", {windowId: h.work}));
  await prompt.stay();
  await pass(h, 1000);
  assert.deepEqual(closing.reply, {ok: true, result: {closed: 1}});
  assert.equal(h.strip(), "a b* d* e", "one group, with the tab that stayed and the one that came back");
  assert.equal(new Set(h.firefox.windowTabs(h.work).flatMap(item => (item.groupId ? [item.groupId] : []))).size, 1);
  assert.equal(marked(own.reply.result), "a b* d* e", "a request that waited for the window sees it so");
});

// A close without a prompt that takes `ms`.
function closesAfter(h, ms) {
  const {remove} = h.firefox.browser.tabs;
  const closes = async ids => {
    await remove(ids);
    h.firefox.finishClosing();
  };
  h.firefox.browser.tabs.remove = ids =>
    new Promise(resolve => {
      h.timers.push({ms, at: h.firefox.clock.now() + ms, run: () => resolve(closes(ids))});
    });
}

test("a close that ends within its time in the queue lets nothing in before the rest of its request", async () => {
  const h = await setup();
  closesAfter(h, IN_QUEUE - 50);
  const order = [];
  const sent = (name, method, params) =>
    h.request(method, params).then(reply => {
      order.push([name, reply.ok, Boolean(h.firefox.storage["branchUndo.v1"])]);
    });
  const requests = [sent("close", "group.close", {windowId: h.work, groupId: h.native("b").groupId})];
  await flush();
  requests.push(sent("the other window", "tree.get", {windowId: h.home}));
  requests.push(sent("the window itself", "tree.get", {windowId: h.work}));
  await pass(h, IN_QUEUE - 100);
  assert.deepEqual(order, [], "the close holds the queue up");
  assert.equal(h.run("slowCloses.size"), 0);
  await pass(h, 100);
  await Promise.all(requests);
  assert.deepEqual(
    order,
    [
      ["close", true, true],
      ["the other window", true, true],
      ["the window itself", true, true],
    ],
    "in the order in which they came, each after the close was recorded",
  );
  assert.equal(h.timers.filter(timer => timer.ms === IN_QUEUE).length, 0);
});

test("a close that only takes longer than its time in the queue ends as one that does not", async () => {
  const h = await setup();
  closesAfter(h, IN_QUEUE + 150);
  const closing = started(h.request("tab.close", {windowId: h.work, tabIds: ["b", "c"]}));
  await pass(h, IN_QUEUE);
  assert.equal(h.run("slowCloses.size"), 1);
  assert.equal((await h.request("tree.get", {windowId: h.home})).ok, true);
  await pass(h, 150);
  assert.deepEqual(closing.reply, {ok: true, result: {closed: 2}});
  assert.equal(h.strip(), "a d");
  assert.deepEqual(
    h.firefox.storage["closedGroups.v1"].map(({tabIds}) => tabIds),
    [["b", "c"]],
  );
  assert.equal(h.run("slowCloses.size"), 0);
});

test("a close that Firefox refuses while the request is outside the queue is answered as before", async () => {
  const h = await setup();
  h.firefox.browser.tabs.remove = () =>
    new Promise((_resolve, reject) => {
      h.timers.push({ms: 400, at: h.firefox.clock.now() + 400, run: () => reject(new Error("Firefox said no"))});
    });
  h.expectReports("request tab.close: Error: Firefox said no");
  const closing = started(h.request("tab.close", {windowId: h.work, tabIds: ["d"]}));
  await pass(h, 1000);
  assert.equal(closing.reply.ok, false);
  assert.equal(closing.reply.error, "Firefox said no");
  assert.equal(h.run("slowCloses.size"), 0);
  assert.equal((await h.request("tree.get", {windowId: h.work})).ok, true, "the queue goes on");
});

test("closing every tab of a window while one asks: Firefox closes the window, which counts as one that goes", async () => {
  const h = await setup();
  const {prompt, closing} = await closeWithPrompt(h, ["a"], {tabIds: ["a", "b", "c", "d"]});
  assert.equal(h.strip(), "a b c d", "no tab closes while the page asks");
  assert.equal(await h.run(`mayGo(${h.work})`), true);
  assert.equal((await h.request("context.park", {windowId: h.home})).ok, true);
  assert.equal(h.firefox.windows.size, 2, "the window that asks and a spare one");
  await prompt.leave();
  assert.deepEqual(closing.reply, {ok: true, result: {closed: 4}});
  assert.deepEqual(
    [...h.firefox.windows.keys()].map(id => h.firefox.windowTabs(id).map(item => item.url)),
    [["about:blank"]],
    "Firefox has a window left",
  );
  assert.equal(await h.run(`mayGo(${h.work})`), false);
});

// Firefox closes the window when the call names all its tabs, with whatever has opened in it since.
test("every tab of a window is closed and one asks, a tab opens there, and the only other window is parked: Firefox has a window", async () => {
  for (const answer of ["leave", "stay"]) {
    const h = await setup();
    const {prompt, closing} = await closeWithPrompt(h, ["a"], {tabIds: ["a", "b", "c", "d"]});
    const created = await h.firefox.browser.tabs.create({
      windowId: h.work,
      url: "https://example.com/new",
      title: "New",
    });
    h.firefox.events.tabs.onCreated.fire(created);
    await pass(h, 1000);
    assert.equal(await h.run(`mayGo(${h.work})`), true, "the window still goes, with the new tab");
    assert.equal((await h.request("context.park", {windowId: h.home})).ok, true);
    assert.equal(h.firefox.windows.size, 2, "the window that asks and a spare one");
    await prompt[answer]();
    await pass(h, 1000);
    if (answer === "leave") {
      assert.deepEqual(closing.reply, {ok: true, result: {closed: 4}});
      assert.deepEqual(
        [...h.firefox.windows.keys()].map(id => h.firefox.windowTabs(id).map(item => item.url)),
        [["about:blank"]],
        "Firefox has a window left",
      );
    } else {
      assert.deepEqual(closing.reply, {ok: true, result: {closed: 0}}, "after Stay no tab has closed");
      assert.equal(h.firefox.windowTabs(h.work).length, 5);
      assert.equal(h.firefox.windows.size, 2, "and the blank window is left next to the window that stayed");
      assert.equal(await h.run(`mayGo(${h.work})`), false);
    }
  }
});

// One tab is closed as a tab: whether its window goes with it is looked at when it closes.
test("the only tab of a window asks as it is closed, and a tab opens there: the window stays, and counts so", async () => {
  const h = await setup({tabs: [tab("a", null, {active: true})], group: []});
  const {prompt, closing} = await closeWithPrompt(h, ["a"], {tabIds: ["a"]});
  assert.equal(await h.run(`mayGo(${h.work})`), true, "it is the window's last tab");
  const created = await h.firefox.browser.tabs.create({windowId: h.work, url: "https://example.com/new", title: "New"});
  h.firefox.events.tabs.onCreated.fire(created);
  await pass(h, 1000);
  assert.equal(await h.run(`mayGo(${h.work})`), false);
  assert.equal((await h.request("context.park", {windowId: h.home})).ok, true);
  assert.deepEqual([...h.firefox.windows.keys()], [h.work], "no spare window");
  await prompt.leave();
  assert.deepEqual(closing.reply, {ok: true, result: {closed: 1}});
  assert.equal(h.firefox.windowTabs(h.work).length, 1, "the window is there with the new tab");
});

test("the window's other tabs are closed in Firefox while its closing tab asks, and the only other window is parked: Firefox has a window", async () => {
  const h = await setup();
  const {prompt, closing} = await closeWithPrompt(h, ["d"], {tabIds: ["d"]});
  assert.equal(await h.run(`mayGo(${h.work})`), false, "the window has tabs that stay");
  // The user closes the other tabs in Firefox's tab strip, so the tab that asks is the window's last.
  await h.firefox.closeAnimated(["a", "b", "c"].map(id => h.native(id).id));
  assert.equal(await h.run(`mayGo(${h.work})`), true, "asked now, it goes with the tab, also while the others fade");
  h.firefox.finishClosing();
  h.firefox.events.sessions.onChanged.fire();
  await pass(h, 1000);
  assert.equal(h.strip(), "d");
  assert.equal(await h.run(`mayGo(${h.work})`), true);
  assert.equal((await h.request("context.park", {windowId: h.home})).ok, true);
  await pass(h, 1000);
  await prompt.leave();
  await pass(h, 1000);
  assert.deepEqual(closing.reply, {ok: true, result: {closed: 1}});
  assert.deepEqual(
    [...h.firefox.windows.keys()].map(id => h.firefox.windowTabs(id).map(item => item.url)),
    [["about:blank"]],
    "Firefox has a window left",
  );
});

test("a move that is taken back keeps its new window when the only other window goes with a tab that asks", async () => {
  const h = await setup();
  await h.ask("tab.close", {windowId: h.home, tabIds: ["h2"]});
  await pass(h, 20000);
  const {prompt} = await closeWithPrompt(h, ["d"], {tabIds: ["d"]});
  // The user closes the window's other tabs in Firefox: only asked now, the window goes with the tab that asks.
  await prompt.remove(["a", "b", "c"].map(id => h.native(id).id));
  h.firefox.finishClosing();
  await pass(h, 1000);
  assert.deepEqual([h.run(`isGoing(${h.work})`), await h.run(`mayGo(${h.work})`)], [false, true]);
  // The tab closes as the new context's window opens, and its window with it.
  const {windows, tabs} = h.firefox.browser;
  const {create: createWindow} = windows;
  windows.create = async options => {
    const created = await createWindow(options);
    await prompt.remove(h.native("h1").id);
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
  assert.equal(h.firefox.windows.size, 2, "the window that asks and the new one");
  await prompt.leave();
  assert.equal(h.firefox.windows.size, 1, "Firefox has a window left");
});

// The Chrome build's tabs.remove stops waiting for a page's answer: it then says so, and gives what settles when the tabs
// are gone after all (chrome/compat.js). The prompt can still be open then.
test("a window whose last tab the browser has stopped waiting for still counts as one that goes, until the tab is answered for", async () => {
  for (const answer of ["leave", "stay"]) {
    const h = await setup();
    const {remove} = h.firefox.browser.tabs;
    const asking = h.native("a").id;
    let leave;
    const closed = new Promise(resolve => {
      leave = resolve;
    });
    h.firefox.browser.tabs.remove = async ids => {
      const all = [ids].flat();
      if (!all.includes(asking)) return remove(ids);
      await remove(all.filter(id => id !== asking));
      h.firefox.finishClosing();
      return new Promise(resolve => {
        h.timers.push({ms: WAIT, at: h.firefox.clock.now() + WAIT, run: () => resolve({closed})});
      });
    };
    const closing = started(h.request("tab.close", {windowId: h.work, tabIds: ["a", "b", "c", "d"]}));
    await pass(h, WAIT + 1000);
    assert.deepEqual(
      closing.reply,
      {ok: true, result: {closed: 3}},
      "the close is answered with the prompt still open",
    );
    assert.equal(h.run("slowCloses.size"), 0);
    assert.equal(await h.run(`mayGo(${h.work})`), true);
    assert.equal((await h.request("tree.get", {windowId: h.work})).ok, true, "the window is answered again");
    if (answer === "stay") {
      // The user opens a tab there: the window has one that stays.
      const created = await h.firefox.browser.tabs.create({windowId: h.work, url: "https://example.com/new"});
      h.firefox.events.tabs.onCreated.fire(created);
      await pass(h, 1000);
      assert.equal(await h.run(`mayGo(${h.work})`), false);
      await remove(created.id);
      h.firefox.finishClosing();
      await pass(h, 1000);
    }
    assert.equal((await h.request("context.park", {windowId: h.home})).ok, true);
    assert.equal(h.firefox.windows.size, 2, "the window that asks and a spare one");
    if (answer === "leave") {
      await remove(asking);
      h.firefox.events.windows.onRemoved.fire(h.work);
      leave();
      await pass(h, 1000);
      assert.deepEqual(
        [...h.firefox.windows.keys()].map(id => h.firefox.windowTabs(id).map(item => item.url)),
        [["about:blank"]],
        "Firefox has a window left",
      );
      assert.equal(h.run(`Boolean(knownWindow(${h.work}))`), false, "and nothing is left about the one that is gone");
    } else {
      // The tab is closed later in another way than by that request, in a window with another tab: Chrome answers then.
      const other = await h.firefox.browser.tabs.create({windowId: h.work, url: "https://example.com/other"});
      await remove(asking);
      h.firefox.finishClosing();
      leave();
      await pass(h, 1000);
      assert.deepEqual(
        [...h.run(`knownWindow(${h.work}).closingTabs`)],
        [],
        "nothing is kept about a tab that is gone",
      );
      assert.equal(h.firefox.tabs.has(other.id), true);
    }
  }
});

test("children of a tab that closes in a window whose park waits for its page stay where they are until the answer", async () => {
  const h = await setup({
    tabs: [
      tab("x", null, {pinned: true}),
      tab("a", null, {active: true}),
      tab("k", "x"),
      tab("p"),
      tab("p1", "p"),
      tab("p2", "p1"),
      tab("d"),
    ],
    group: ["p1", "p2"],
  });
  const {remove} = h.firefox.browser.tabs;
  promptOnWindow(h);
  const parking = started(h.request("context.park", {windowId: h.work}));
  await pass(h, 1000);
  assert.equal(h.run("slowCloses.size"), 1);
  await h.firefox.browser.tabs.update(h.native("p1").id, {pinned: true});
  await flush();
  await remove(h.native("p").id);
  h.firefox.finishClosing();
  h.firefox.events.sessions.onChanged.fire();
  await pass(h, 500);
  const tree = started(h.request("tree.get", {windowId: h.work}));
  await pass(h, WAIT);
  assert.equal(parking.reply.code, "windowNotClosed");
  assert.equal(
    marked(tree.reply.result),
    "x a k p1* p2* d",
    "as before #585, when the check for strays waited behind the park",
  );
});

test("closing some tabs of a window while one asks: the window stays, and counts so", async () => {
  const h = await setup();
  const {prompt} = await closeWithPrompt(h, ["a"], {tabIds: ["a", "b", "c"]});
  assert.equal(await h.run(`mayGo(${h.work})`), false);
  assert.equal((await h.request("context.park", {windowId: h.home})).ok, true);
  assert.deepEqual([...h.firefox.windows.keys()], [h.work], "no spare window");
  await prompt.leave();
  assert.equal(h.strip(), "d");
});

test("the record of a closed window's branch names that window, and none when another window closed meanwhile", async () => {
  for (const meanwhile of ["nothing", "the other window is parked"]) {
    const h = await setup({
      tabs: [tab("a", null, {active: true}), tab("a1", "a"), tab("a2", "a")],
      group: [],
    });
    const {prompt, closing} = await closeWithPrompt(h, ["a1"], {tabIds: ["a"], includeDescendants: true, record: true});
    if (meanwhile !== "nothing") {
      await h.ask("context.park", {windowId: h.home});
      h.firefox.events.windows.onRemoved.fire(h.home);
      await flush();
      // Firefox lists a closed window only when its pages have answered: the one that is parked first is there first.
      const {getRecentlyClosed} = h.firefox.browser.sessions;
      h.firefox.browser.sessions.getRecentlyClosed = async filter =>
        (await getRecentlyClosed(filter)).filter(entry => entry.window?.sessionId !== `closed-window-${h.work}`);
    }
    await prompt.leave();
    await pass(h, 1000);
    assert.equal(closing.reply.result.closed, 3, meanwhile);
    const {windowSession, earlierWindows} = closing.reply.result.record;
    if (meanwhile === "nothing") assert.equal(windowSession, `closed-window-${h.work}`);
    else assert.deepEqual([windowSession, earlierWindows], [null, undefined], "not the parked window's entry");
  }
});

// The second part: a window that stayed open after the wait for it ended.

// Parks "work" while its page asks whether to leave, and waits until the request gives up: the window is still open,
// with the prompt.
async function parkUntilStillOpen(h, method = "context.park", params = {}) {
  const prompt = promptOnWindow(h);
  const parking = started(h.request(method, {windowId: h.work, ...params}));
  await pass(h, WAIT + 1000);
  assert.equal(prompt.asked, 1);
  assert.equal(parking.reply.ok, false);
  assert.equal(h.firefox.windows.has(h.work), true);
  assert.equal(h.run("slowCloses.size"), 0);
  return {prompt, parking};
}

for (const [method, params, code] of [
  ["context.park", {}, "windowNotClosed"],
  ["context.archive", {contextId: "work"}, "windowNotArchived"],
]) {
  test(`${method}: the last other window is parked after the wait for a window ended with its prompt open, then Leave: Firefox has a window`, async () => {
    const h = await setup();
    const {prompt, parking} = await parkUntilStillOpen(h, method, params);
    assert.equal(parking.reply.code, code);
    assert.equal(h.run(`isGoing(${h.work})`), true, "Firefox can still close it");
    // Much later: nothing tells whether the user has answered.
    await pass(h, 600000);
    assert.equal((await h.request("context.park", {windowId: h.home})).ok, true);
    assert.deepEqual(
      [...h.firefox.windows.keys()].map(id => h.firefox.windowTabs(id).map(item => item.url)[0]),
      ["https://example.com/a", "about:blank"],
      "a spare window opens, as the other one can still go",
    );
    await prompt.leave();
    await pass(h, 1000);
    assert.deepEqual(
      [...h.firefox.windows.keys()].map(id => h.firefox.windowTabs(id).map(item => item.url)),
      [["about:blank"]],
      "Firefox has a window left",
    );
    const [row] = await h.ask("context.list", {windowId: [...h.firefox.windows.keys()][0]});
    assert.deepEqual([row.id, row.windowId, row.tabs], ["work", null, 4], "and the context is parked");
    // Nothing is left about the window that is gone.
    assert.equal(h.run(`isGoing(${h.work})`), false);
    assert.equal(h.run(`Boolean(knownWindow(${h.work}))`), false);
  });
}

test("a window that stayed open after the wait is parked again: no spare window opens while another window stays", async () => {
  const h = await setup();
  const {prompt} = await parkUntilStillOpen(h);
  const again = started(h.request("context.park", {windowId: h.work}));
  await pass(h, IN_QUEUE);
  assert.equal(prompt.asked, 2);
  assert.deepEqual(
    [...h.firefox.windows.keys()],
    [h.work, h.home],
    "the other window stays, so Firefox keeps a window",
  );
  await prompt.leave();
  assert.equal(again.reply.ok, true);
  assert.deepEqual([...h.firefox.windows.keys()], [h.home]);
});

test("a window that stayed open after the wait no longer counts as going once Firefox says that it will not close it", async () => {
  const h = await setup();
  const {remove} = h.firefox.browser.windows;
  let refuse;
  h.firefox.browser.windows.remove = id =>
    id === h.work
      ? new Promise((_resolve, reject) => {
          refuse = reject;
        })
      : remove(id);
  const parking = started(h.request("context.park", {windowId: h.work}));
  await pass(h, WAIT + 1000);
  assert.equal(parking.reply.code, "windowNotClosed");
  assert.equal(h.run(`isGoing(${h.work})`), true);
  refuse(new Error("Firefox said no"));
  await flush();
  assert.equal(h.run(`isGoing(${h.work})`), false);
  assert.equal((await h.request("context.park", {windowId: h.home})).ok, true);
  assert.deepEqual([...h.firefox.windows.keys()], [h.work], "no spare window");
  assert.equal(h.run("reportedErrors.length"), 0);
});

test("a tool's batch that could not archive a window with a prompt leaves it marked too", async () => {
  const h = await setup();
  const client = await (await pairedTools(h)).pair("Agent", ["close"]);
  const prompt = promptOnWindow(h);
  const batch = started(
    client.call("action.submit", {operations: [{type: "archive", context: "Work"}], idempotencyKey: "a".repeat(32)}),
  );
  await pass(h, WAIT + 1000);
  assert.equal(batch.reply.result.state, "failed");
  assert.equal(h.run(`isGoing(${h.work})`), true);
  assert.equal((await h.request("context.park", {windowId: h.home})).ok, true);
  assert.equal(h.firefox.windows.size, 2, "the window that asks and a spare one");
  await prompt.leave();
  assert.equal(h.firefox.windows.size, 1);
});

test("a window that closes within the wait is never marked", async () => {
  const h = await setup();
  const prompt = promptOnWindow(h);
  const parking = started(h.request("context.park", {windowId: h.work}));
  await pass(h, 1000);
  assert.equal(h.run(`Boolean(knownWindow(${h.work})?.closePending)`), false, "`slowCloses` says it during the wait");
  assert.equal(h.run(`isGoing(${h.work})`), true);
  await prompt.leave();
  assert.equal(parking.reply.ok, true);
  assert.equal(h.run(`isGoing(${h.work})`), false);
  assert.equal(h.run(`Boolean(knownWindow(${h.work}))`), false);
});

// ---------- While the saved contexts can't be read (#583) ----------
// A close of open tabs goes on without them (closeTabs). The window's context is known only by its ID, which is a
// value of the window, so the wait outside the queue keeps the window and that context busy as at any other time.

test("while the saved contexts can't be read, a tab that asks keeps its window and its context busy, and the other window works", async () => {
  for (const answer of ["stay", "leave"]) {
    const h = await setup({refuses: true});
    assert.equal((await h.request("context.list", {})).code, "contextsNotRead");
    const {prompt, closing} = await closeWithPrompt(h, ["c"], {tabIds: ["b", "c"], record: true});
    assert.deepEqual(
      JSON.parse(h.run(`JSON.stringify([...slowCloses].map(([id, close]) => [id, close.contextId, close.going]))`)),
      [[h.work, "work", []]],
      "the context's ID is the window's value, which needs no store",
    );
    assert.equal(h.strip(), "a c d", "the tab that does not ask is gone, and the other one is out of the group");
    // The other window is answered, and what names this window or its context waits.
    assert.equal((await h.ask("tree.get", {windowId: h.home})).length, 2);
    await h.ask("tab.close", {windowId: h.home, tabIds: ["h2"]});
    const own = started(h.request("tab.pin", {windowId: h.work, tabIds: ["d"], pinned: true}));
    const named = started(h.request("context.rename", {contextId: "work", name: "Job"}));
    await pass(h, 1000);
    assert.deepEqual([own.reply, named.reply], [undefined, undefined]);
    await prompt[answer]();
    await pass(h, 1000);
    assert.equal(closing.reply.ok, true, closing.reply.error);
    assert.equal(closing.reply.result.closed, answer === "stay" ? 1 : 2);
    assert.equal(own.reply.ok, true, "then the request for the window runs, and pins d");
    assert.equal(h.strip(), answer === "stay" ? "d a c*" : "d a", "a tab that stayed is in its group again");
    assert.equal(named.reply.code, "contextsNotRead", "and the one for the context is refused like any other");
    assert.equal(h.run("slowCloses.size"), 0);
    assert.deepEqual(
      h.firefox.storage["contexts.v1"].work.tabs.map(node => node.id),
      ["a", "b", "c", "d"],
    );
    assert.equal(h.firefox.storage["contextIndex.v1"], undefined, "nothing of a context was written");
  }
});

test("a branch that is the whole window and closes after the store works again empties no context: the close began without it", async () => {
  for (const answer of ["stay", "leave"]) {
    const h = await setup({
      tabs: [tab("a", null, {active: true}), tab("a1", "a"), tab("a2", "a")],
      group: [],
      refuses: true,
    });
    const {prompt, closing} = await closeWithPrompt(h, ["a1"], {tabIds: ["a"], includeDescendants: true, record: true});
    assert.deepEqual(
      JSON.parse(h.run(`JSON.stringify([...slowCloses].map(([id, close]) => [id, close.contextId, close.going]))`)),
      [[h.work, "work", [h.work]]],
      "Firefox closes the window with all of its tabs, so it counts as going",
    );
    // The storage works while the page still asks. No save stores the window or its context until the answer.
    await h.storeWorks();
    await pass(h, 20000);
    assert.deepEqual(
      h.saved().tabs.map(node => node.id),
      ["a", "a1", "a2"],
    );
    assert.equal(h.saved().savedAt, undefined, "as it was stored");
    await prompt[answer]();
    await pass(h, 20000);
    assert.equal(closing.reply.ok, true, closing.reply.error);
    const {closed, record} = closing.reply.result;
    if (answer === "stay") {
      assert.equal(closed, 0);
      assert.equal(record, null);
      assert.equal(h.strip(), "a a1 a2");
      assert.deepEqual(
        h.saved().tabs.map(node => node.id),
        ["a", "a1", "a2"],
        "saved as the window is",
      );
      continue;
    }
    assert.equal(closed, 3);
    assert.equal(h.firefox.windows.has(h.work), false);
    assert.deepEqual([record.contextId, record.savedAt, record.emptied], ["work", null, false]);
    // With the contexts read at its start, this close empties the context and records what it had.
    assert.deepEqual(
      h.saved().tabs.map(node => node.id),
      ["a", "a1", "a2"],
      "the context keeps its saved tabs",
    );
    assert.equal(h.firefox.storage["emptiedContexts.v1"], undefined);
    // The undo opens the context again, with the tabs where they were.
    const undone = await h.ask("branch.undo", {});
    assert.deepEqual(
      (await h.ask("tree.get", {windowId: undone.windowId})).map(node => [node.id, node.parentId]),
      [
        ["a", null],
        ["a1", "a"],
        ["a2", "a"],
      ],
    );
    assert.deepEqual(
      h.saved().tabs.map(node => node.id),
      ["a", "a1", "a2"],
    );
  }
});
