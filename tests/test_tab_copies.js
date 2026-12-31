"use strict";

// Other tabs with the page that a new tab opened (#517): which tabs count as new, which others have the page, and going to
// one of them.

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {createClock, createFirefox, loadBackground, tab} = require("./helpers/firefox");

const DOCS = "https://docs.test/api";
const node = (id, extra = {}) => ({id, parentId: null, folded: false, label: null, note: "", ...extra});
const page = (id, url, {metadata, ...extra} = {}) => ({url, title: id, metadata: node(id, metadata), ...extra});
const context = (id, tabs, extra = {}) => ({id, name: id, savedAt: "2026-12-01T00:00:00Z", tabs, ...extra});

function setup({contexts = [], live = [], ...options} = {}) {
  const firefox = createFirefox({
    clock: createClock(Date.UTC(2026, 11, 28, 12)),
    storage: {"contexts.v1": Object.fromEntries(contexts.map(item => [item.id, item]))},
    live,
    ...options,
  });
  const h = {firefox, ...loadBackground(firefox)};
  const native = id => firefox.tabs.get(id);
  const go = async (id, url) => {
    native(id).url = url;
    firefox.events.tabs.onUpdated.fire(id, {url}, structuredClone(native(id)));
    await h.idle();
  };
  const send = async (method, params) => {
    const reply = await h.request(method, params);
    assert.equal(reply.ok, true, reply.error);
    return reply.result;
  };
  return {
    ...h,
    go,
    send,
    // Opens a tab as a click on a link does: it is empty until its page answers.
    open: async (windowId, url, extra = {}) => {
      const {id} = await firefox.browser.tabs.create({windowId, url: "about:blank", ...extra});
      if (extra.active !== false) await firefox.browser.tabs.update(id, {active: true});
      firefox.events.tabs.onCreated.fire(structuredClone(native(id)));
      await h.idle();
      if (url) await go(id, url);
      return id;
    },
    copies: async (windowId, params = {}) => (await send("tab.copies", {windowId, ...params})).copies,
    isNew: async windowId =>
      (await send("tree.get", {windowId, appearance: true})).find(item => item.active).newPage === true,
  };
}

test("a new tab finds the tabs with its page: in its window, in others, and saved ones, the latest viewed first", async () => {
  const saved = [
    tab("folder", null),
    tab("s1", "folder", {url: DOCS, lastUsedAt: 5}),
    tab("s2", null, {url: DOCS, lastUsedAt: 9}),
  ];
  const h = setup({
    contexts: [context("Reading", saved), context("Work", [tab("w1", null, {url: DOCS})])],
    live: ["Work"],
  });
  const [work] = h.firefox.windows.keys();
  const {windowId} = h.firefox.openWindow([
    page("top", "https://other.test/", {active: true}),
    page("mine", DOCS, {metadata: {parentId: "top"}}),
    page("section", `${DOCS}#install`),
  ]);
  const id = await h.open(windowId, DOCS, {openerTabId: h.firefox.windowTabs(windowId)[0].id});
  const copies = await h.copies(windowId);
  assert.deepEqual(
    copies.map(copy => [copy.tabId, copy.windowId, copy.contextName, copy.parentTitle]),
    [
      ["mine", windowId, null, "top"],
      ["w1", work, "Work", null],
      ["s2", null, "Reading", null],
      ["s1", null, "Reading", "folder"],
    ],
  );
  assert.equal(await h.isNew(windowId), true);
  assert.ok(h.firefox.tabs.has(id));
});

test("a page in another container, a private window or the archive is no copy", async () => {
  const h = setup({contexts: [context("Bank", [tab("b", null, {url: DOCS, cookieStoreId: "firefox-container-2"})])]});
  h.firefox.openWindow([page("private", DOCS)], {incognito: true});
  h.firefox.openWindow([page("personal", DOCS, {cookieStoreId: "firefox-container-1"})]);
  h.firefox.storage["archivedContexts.v1"] = {Old: context("Old", [tab("o", null, {url: DOCS})])};
  const {windowId} = h.firefox.openWindow([page("top", "https://other.test/", {active: true})]);
  await h.open(windowId, DOCS);
  assert.deepEqual(await h.copies(windowId), []);
});

test("only the first page of a new tab counts, after redirects and in an empty new tab too", async () => {
  const h = setup();
  h.firefox.openWindow([page("other", DOCS)]);
  const {windowId, tabIds} = h.firefox.openWindow([page("old", "https://other.test/", {active: true})]);
  await h.go(tabIds[0], DOCS);
  assert.deepEqual(await h.copies(windowId), [], "a tab that was there before");
  assert.equal((await h.copies(windowId, {any: true})).length, 1, "the palette asks for any tab");

  const id = await h.open(windowId, "https://short.test/x");
  assert.deepEqual(await h.copies(windowId), []);
  h.firefox.clock.advance(2000);
  await h.go(id, DOCS);
  assert.equal((await h.copies(windowId)).length, 2, "where a short link leads");
  h.firefox.clock.advance(10000);
  await h.go(id, DOCS);
  assert.equal(await h.isNew(windowId), true, "a reload");
  await h.go(id, "https://docs.test/next");
  await h.go(id, DOCS);
  assert.deepEqual(await h.copies(windowId), [], "it went on to another page, and back");

  const empty = await h.open(windowId, null, {url: "about:newtab"});
  assert.equal(await h.isNew(windowId), false);
  h.firefox.clock.advance(60000);
  await h.go(empty, DOCS);
  assert.equal((await h.copies(windowId)).length, 3, "the first page of an empty new tab, however late");
});

test("a reopened, duplicated or opened saved tab is not new", async () => {
  const h = setup({contexts: [context("Trip", [tab("t", null, {url: DOCS, active: true})])]});
  const {windowId} = h.firefox.openWindow([page("source", DOCS, {active: true})]);
  const reopened = await h.firefox.browser.tabs.create({windowId, url: "about:blank"});
  h.firefox.tabs.get(reopened.id).metadata = node("reopened");
  await h.firefox.browser.tabs.update(reopened.id, {active: true});
  h.firefox.events.tabs.onCreated.fire(structuredClone(h.firefox.tabs.get(reopened.id)));
  await h.go(reopened.id, DOCS);
  assert.equal(await h.isNew(windowId), false, "Firefox gave it what was stored for it");

  const {create, duplicate} = h.firefox.browser.tabs;
  const announced =
    make =>
    async (...args) => {
      const made = await make(...args);
      h.firefox.events.tabs.onCreated.fire(structuredClone(h.firefox.tabs.get(made.id)));
      return made;
    };
  Object.assign(h.firefox.browser.tabs, {create: announced(create), duplicate: announced(duplicate)});
  await h.send("tab.duplicate", {windowId, tabIds: ["source"]});
  await h.idle();
  assert.equal(await h.isNew(windowId), false, "a copy that the user asked for");
  const trip = (await h.send("context.open", {contextId: "Trip"})).windowId;
  await h.idle();
  assert.equal(await h.isNew(trip), false);
  assert.deepEqual(await h.copies(trip), []);
});

test("going to a copy shows it and then closes the new tab", async () => {
  const h = setup();
  const other = h.firefox.openWindow([page("first", "https://a.test/", {active: true}), page("target", DOCS)]).windowId;
  const {windowId} = h.firefox.openWindow([page("top", "https://other.test/", {active: true})], {focused: true});
  await h.open(windowId, DOCS);
  const {tabId, copies} = await h.send("tab.copies", {windowId});
  const result = await h.send("tab.copies.go", {windowId, tabId, copy: copies[0]});
  assert.equal(result.windowId, other);
  assert.equal(result.closed, 1);
  assert.ok(result.record, "for the undo key");
  assert.equal(h.firefox.windowTabs(other).find(item => item.active).metadata.id, "target");
  assert.equal(h.firefox.windows.get(other).focused, true);
  assert.deepEqual(
    h.firefox.windowTabs(windowId).map(item => item.metadata.id),
    ["top"],
  );
});

test("going to a saved copy opens its context at that tab, also when the context was opened meanwhile", async () => {
  for (const isOpened of [false, true]) {
    const tabs = [tab("first", null, {active: true}), tab("target", null, {url: DOCS})];
    const h = setup({contexts: [context("Trip", tabs)]});
    const {windowId} = h.firefox.openWindow([page("top", "https://other.test/", {active: true})], {focused: true});
    await h.open(windowId, DOCS);
    const {tabId, copies} = await h.send("tab.copies", {windowId});
    if (isOpened) await h.send("context.open", {contextId: "Trip"});
    h.firefox.finishLoading();
    await h.idle();
    const {windowId: trip} = await h.send("tab.copies.go", {windowId, tabId, copy: copies[0]});
    assert.notEqual(trip, windowId);
    assert.equal(h.firefox.windows.size, 2);
    assert.equal(h.firefox.windowTabs(trip).find(item => item.active).metadata.id, "target");
    assert.deepEqual(
      h.firefox.windowTabs(windowId).map(item => item.metadata.id),
      ["top"],
      "the window stays open",
    );
  }
});

test("a new tab stays open when its copy went on to another page or closed", async () => {
  for (const leave of ["navigates", "closes"]) {
    const h = setup();
    const other = h.firefox.openWindow([page("first", "https://a.test/", {active: true}), page("target", DOCS)]);
    const {windowId} = h.firefox.openWindow([page("top", "https://other.test/", {active: true})], {focused: true});
    const id = await h.open(windowId, DOCS);
    const {tabId, copies} = await h.send("tab.copies", {windowId});
    if (leave === "closes") await h.firefox.browser.tabs.remove(other.tabIds[1]);
    else await h.go(other.tabIds[1], "https://docs.test/next");
    const reply = await h.request("tab.copies.go", {windowId, tabId, copy: copies[0]});
    assert.equal(reply.code, "tabCopyGone", leave);
    assert.ok(h.firefox.tabs.has(id), leave);
    assert.equal(h.firefox.windowTabs(other.windowId)[0].active, true, "and nothing else changes");
  }
});

test("a dismissed tab is not asked about again", async () => {
  const h = setup();
  h.firefox.openWindow([page("other", DOCS)]);
  const {windowId} = h.firefox.openWindow([page("top", "https://other.test/", {active: true})]);
  await h.open(windowId, DOCS);
  const {tabId} = await h.send("tab.copies", {windowId});
  await h.send("tab.copies.dismiss", {windowId, tabId});
  assert.deepEqual(await h.copies(windowId), []);
  assert.equal((await h.copies(windowId, {any: true})).length, 1, "the palette still has the command");
});

test("a page that no other tab has is looked up once", async () => {
  const h = setup();
  const {windowId} = h.firefox.openWindow([page("top", "https://other.test/", {active: true})]);
  const id = await h.open(windowId, "https://short.test/x");
  assert.equal(await h.isNew(windowId), true);
  assert.deepEqual(await h.copies(windowId), []);
  assert.equal(await h.isNew(windowId), false, "the sidebar need not ask again");
  h.firefox.openWindow([page("later", DOCS)]);
  await h.go(id, DOCS);
  assert.equal((await h.copies(windowId)).length, 1, "where the link leads is another page");
});

test("a copy that Firefox itself made of a tab is not new, whenever it gets the tab's stored value", async () => {
  for (const [name, extra, reads] of [
    ["at once", {}, 0],
    ["after the first question, as for a tab with an opener", {openerTabId: 1}, 1],
    ["once the copied tab's page has answered", {}, 25],
  ]) {
    const h = setup();
    const {windowId, tabIds} = h.firefox.openWindow([page("source", DOCS, {active: true})]);
    await h.send("tree.get", {windowId});
    const {sessions, tabs} = h.firefox.browser;
    const copy = await tabs.duplicate(tabIds[0], {active: true});
    const {getTabValue} = sessions;
    let asked = 0;
    sessions.getTabValue = async (id, key) => {
      const value = await getTabValue(id, key);
      return id === copy.id && key === "node" && asked++ < reads ? undefined : value;
    };
    h.firefox.events.tabs.onCreated.fire({
      ...structuredClone(h.firefox.tabs.get(copy.id)),
      url: "about:blank",
      status: "loading",
      ...extra,
    });
    await h.idle();
    // Firefox keeps the source's value there, whatever was written before.
    h.firefox.tabs.get(copy.id).metadata = node("source");
    asked = reads;
    await h.go(copy.id, DOCS);
    assert.equal(await h.isNew(windowId), false, name);
  }
});

test("a tab that takes another one's place in a container is not new", async () => {
  const h = setup();
  h.firefox.identities.push({cookieStoreId: "firefox-container-1", name: "Work", color: "blue", icon: "briefcase"});
  h.firefox.openWindow([page("work", DOCS, {cookieStoreId: "firefox-container-1"})]);
  const {windowId} = h.firefox.openWindow([page("mine", DOCS, {active: true})]);
  const {create} = h.firefox.browser.tabs;
  h.firefox.browser.tabs.create = async options => {
    const made = await create(options);
    h.firefox.events.tabs.onCreated.fire(structuredClone(h.firefox.tabs.get(made.id)));
    return made;
  };
  await h.send("tab.reopen-in-container", {windowId, tabIds: ["mine"], containerId: "firefox-container-1"});
  await h.idle();
  assert.equal(await h.isNew(windowId), false);
  assert.equal((await h.copies(windowId, {any: true})).length, 1, "though the page is in both");
});

test("a tab that Firefox duplicated while its page worked has the background's own value, and is not new", async () => {
  const h = setup();
  const {windowId, tabIds} = h.firefox.openWindow([page("source", DOCS, {active: true})]);
  const id = await h.open(windowId, DOCS, {openerTabId: tabIds[0]});
  assert.ok((await h.send("tree.get", {windowId})).find(item => item.tabId === id).id !== "source");
  assert.equal(await h.isNew(windowId), false);
  assert.deepEqual(await h.copies(windowId), []);

  h.firefox.openWindow([page("other", "https://docs.test/next")]);
  await h.firefox.browser.tabs.update(tabIds[0], {active: true});
  await h.open(windowId, "https://docs.test/next", {openerTabId: tabIds[0]});
  assert.equal((await h.copies(windowId)).length, 1, "a link from it to another page");
});

test("a new tab stays new when its value is written, fails to be written, and is read again", async () => {
  const h = setup();
  h.firefox.openWindow([page("other", DOCS)]);
  const {windowId} = h.firefox.openWindow([page("top", "https://other.test/", {active: true})]);
  await h.open(windowId, DOCS);
  const {tabId} = await h.send("tab.copies", {windowId});
  await h.send("tab.note.set", {windowId, tabId, note: "Read this"});
  const {sessions} = h.firefox.browser;
  const {setTabValue} = sessions;
  sessions.setTabValue = async () => {
    throw new Error("Not now");
  };
  h.expectReports("request tab.note.set: Error: Not now");
  assert.equal((await h.request("tab.note.set", {windowId, tabId, note: "Later"})).ok, false);
  sessions.setTabValue = setTabValue;
  assert.equal((await h.send("tab.note.get", {windowId, tabId})).note, "Read this");
  assert.equal(await h.isNew(windowId), true);
});
