"use strict";

// When a new version of the extension is installed (#421). Firefox closes the extension's own pages then, so the update
// waits while one is open, or while a name or note is not saved yet. tests/e2e/scenarios/extension-update.mjs updates it in a real Firefox.

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {createFirefox, loadBackground, savedContexts, tab} = require("./helpers/firefox");
const {sessionStorage} = require("./helpers/session-storage");

const BASE = "moz-extension://test/";
const WEB = {url: "https://example.com/one", title: "One", active: true};

async function start(tabs) {
  const firefox = createFirefox();
  const {windowId, tabIds} = firefox.openWindow(tabs, {focused: true});
  const session = {};
  firefox.browser.storage.session = sessionStorage(session);
  let reloads = 0;
  const retries = new Map();
  firefox.browser.runtime.reload = () => {
    reloads++;
  };
  // Firefox stops the old version, which here goes on without the wait for it.
  const globals = {
    setTimeout: (run, ms) => {
      const timer = ms >= 10000 ? setTimeout(run, ms).unref() : setTimeout(run, ms === 2000 ? 0 : ms);
      if (ms === 60000) retries.set(timer, run);
      return timer;
    },
    clearTimeout: timer => {
      retries.delete(timer);
      clearTimeout(timer);
    },
  };
  const h = loadBackground(firefox, {globals});
  await h.idle();
  return {
    firefox,
    windowId,
    tabIds,
    ...h,
    session,
    reloads: () => reloads,
    retries,
    // A minute passes.
    async retry() {
      const [[timer, run]] = retries;
      retries.delete(timer);
      clearTimeout(timer);
      run();
      await h.idle();
    },
    offer: () => firefox.events.runtime.onUpdateAvailable.fire({version: "2.0.0"}),
  };
}

test("an update is installed at once when none of the extension's pages is open (#421)", async () => {
  const h = await start([WEB, {url: "moz-extension://another/page.html"}, {url: undefined}]);
  h.offer();
  await h.idle();
  assert.equal(h.reloads(), 1);
});

test("an update waits while one of the extension's pages is open in any window (#421)", async () => {
  for (const page of ["group.html#Research", "placeholder.html#url=about%3Apreferences", "options.html", "tabs.html"]) {
    const h = await start([WEB]);
    const {tabIds} = h.firefox.openWindow([{url: BASE + page, title: page, active: true}, WEB]);
    h.offer();
    await h.idle();
    assert.equal(h.reloads(), 0, page);

    // Firefox does not offer it again, unless there is a newer one.
    await h.firefox.browser.tabs.remove(tabIds[0]);
    h.firefox.finishClosing();
    await h.retry();
    assert.equal(h.reloads(), 1, page);
  }
});

const DRAFT = "draft:note:tab:1";
const draft = hours => ({text: "Call Ana", saved: "", at: Date.now() - hours * 60 * 60 * 1000});

test("an update waits while a name or note is typed but not saved, and is installed after that (#495)", async () => {
  const h = await start([WEB]);
  h.session[DRAFT] = draft(0);
  h.offer();
  await h.idle();
  h.offer();
  await h.idle();
  assert.deepEqual([h.reloads(), h.retries.size], [0, 1], "one check at a time");
  h.session[DRAFT] = draft(23);
  await h.retry();
  assert.equal(h.reloads(), 0);
  delete h.session[DRAFT];
  h.session.other = 1;
  await h.retry();
  assert.deepEqual([h.reloads(), h.retries.size], [1, 0], "saved or discarded");
});

test("an update waits for an unsaved name or note for a day at most (#495)", async () => {
  const h = await start([WEB]);
  h.session[DRAFT] = draft(23);
  h.offer();
  await h.idle();
  assert.equal(h.reloads(), 0);
  h.session[DRAFT] = draft(25);
  await h.retry();
  assert.equal(h.reloads(), 1);
});

test("an update waits when Firefox can't tell whether something is typed, and looks again (#495)", async () => {
  const h = await start([WEB]);
  const {session} = h.firefox.browser.storage;
  h.firefox.browser.storage.session = {
    get: async () => {
      throw new Error("Not now");
    },
  };
  h.expectReports("installUpdate: Error: Not now");
  h.offer();
  await h.idle();
  assert.equal(h.reloads(), 0);
  h.firefox.browser.storage.session = session;
  await h.retry();
  assert.equal(h.reloads(), 1);
});

test("after an unsaved note, an update still waits for an open page (#495)", async () => {
  const h = await start([WEB]);
  h.session[DRAFT] = draft(0);
  h.offer();
  await h.idle();
  delete h.session[DRAFT];
  const {tabIds} = h.firefox.openWindow([{url: `${BASE}options.html`}, WEB]);
  await h.retry();
  assert.equal(h.reloads(), 0);
  await h.firefox.browser.tabs.remove(tabIds[0]);
  h.firefox.finishClosing();
  await h.retry();
  assert.equal(h.reloads(), 1);
});

test("an update waits for a request that runs, and looks for open pages after it (#421)", async () => {
  for (const page of [null, {url: `${BASE}group.html#New`}]) {
    const h = await start([WEB]);
    h.run("var release; void serialize(() => new Promise(resolve => { release = resolve; }))");
    h.offer();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(h.reloads(), 0, "a request runs");
    if (page) h.firefox.openWindow([page]);
    h.run("release()");
    await h.idle();
    assert.equal(h.reloads(), page ? 0 : 1);
  }
});

test("nothing starts between the update and the end of the old version (#421)", async () => {
  const h = await start([WEB]);
  const order = [];
  h.firefox.browser.runtime.reload = () => order.push("update");
  h.offer();
  const request = h.request("context.bind", {windowId: h.windowId, name: "Work"}).then(() => order.push("request"));
  await request;
  assert.deepEqual(order, ["update", "request"], "it goes on when the update fails");
});

test("when Firefox can't list the tabs, the update waits, and requests go on (#421)", async () => {
  const h = await start([WEB]);
  const {query} = h.firefox.browser.tabs;
  h.firefox.browser.tabs.query = async () => {
    throw new Error("Not now");
  };
  h.expectReports("installUpdate: Error: Not now");
  h.offer();
  await h.idle();
  h.firefox.browser.tabs.query = query;
  assert.equal(h.reloads(), 0);
  assert.equal((await h.request("context.bind", {windowId: h.windowId, name: "Work"})).ok, true);
});

test("the Chrome build does not listen for updates, so Chrome installs them as before (#421)", () => {
  const firefox = createFirefox();
  delete firefox.browser.runtime.getBrowserInfo;
  loadBackground(firefox);
  assert.equal(firefox.events.runtime.onUpdateAvailable.listeners.length, 0);
});

// The version that the update installs stores each context under its own key (context-store.js). The profile still has
// them all under "contexts.v1", as the version before left them. tests/test_context_store.js has the move itself.
test("after an update from a version that stored all contexts under one key, they are all there and go on being saved", async () => {
  const work = {id: "work", name: "Work", savedAt: "2026-11-30T12:00:00.000Z", tabs: [tab("w1", null, {active: true})]};
  const trip = {id: "trip", name: "Trip", savedAt: "2026-11-29T12:00:00.000Z", tabs: [tab("t1"), tab("t2", "t1")]};
  const old = {id: "old", name: "Old", tabs: [tab("o1")], archivedAt: 5};
  const firefox = createFirefox({
    contexts: {work, trip},
    live: ["work"],
    storage: {"archivedContexts.v1": {old}, "contextUsage.v1": {work: 2, trip: 1}},
  });
  const before = structuredClone(firefox.storage);
  const h = loadBackground(firefox);
  const reply = await h.request("context.list");
  assert.equal(reply.ok, true, reply.error);
  const [windowId] = firefox.windows.keys();
  assert.deepEqual(
    reply.result.map(({id, name, tabs, windowId: open, lastUsedAt}) => [id, name, tabs, open, lastUsedAt]),
    [
      ["work", "Work", 1, windowId, 2],
      ["trip", "Trip", 2, null, 1],
    ],
  );
  assert.equal("contexts.v1" in firefox.storage, false);
  assert.deepEqual(firefox.storage["contextsBackup.v1"], {contexts: before["contexts.v1"]});
  assert.deepEqual(firefox.storage["archivedContexts.v1"], before["archivedContexts.v1"]);
  assert.deepEqual(firefox.storage["contextUsage.v1"], before["contextUsage.v1"]);
  assert.deepEqual(savedContexts(firefox.storage).trip, trip);

  // The open context is saved under its own key, and the parked one opens with its tree.
  const renamed = await h.request("context.rename", {contextId: "work", name: "Work now"});
  assert.equal(renamed.ok, true, renamed.error);
  assert.equal(firefox.storage["context.v1.work"].name, "Work now");
  const opened = await h.request("context.open", {contextId: "trip"});
  assert.equal(opened.ok, true, opened.error);
  const tree = await h.request("tree.get", {windowId: opened.result.windowId});
  assert.deepEqual(
    tree.result.map(({id, parentId}) => [id, parentId]),
    [
      ["t1", null],
      ["t2", "t1"],
    ],
  );
  const restored = await h.request("archive.restore", {contextId: "old"});
  assert.equal(restored.ok, true, restored.error);
  assert.deepEqual(firefox.storage["contextIndex.v1"].ids, ["work", "trip", "old"]);
});
