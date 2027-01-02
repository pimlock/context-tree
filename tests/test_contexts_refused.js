"use strict";

// What still works while the context store can't give the saved contexts (extension/context-store.js), with both of its
// refusals: `contextsNotRead`, for a storage that fails, and `contextsNewer`, for contexts of a schema that this version
// does not know. Work on open tabs goes on (#583): closing them, listing them for the palette, going to one, and
// bringing back what was closed. Nothing of it reads, saves, compares or changes a context, and everything that needs
// one is refused as before. tests/test_slow_tab_close.js has the close that a page's leave prompt holds up, and
// tests/e2e/scenarios/contexts-not-read.mjs does it in a real Firefox.

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {createClock, createFirefox, loadBackground, savedContexts, tab} = require("./helpers/firefox");

const OLD = "contexts.v1";
const INDEX = "contextIndex.v1";
const BACKUP = "contextsBackup.v1";
const ARCHIVE = "archivedContexts.v1";
const EMPTIED = "emptiedContexts.v1";
const BRANCH_UNDO = "branchUndo.v1";
const CLOSED = "closedTabs";
const START = Date.UTC(2026, 11, 1);
const KINDS = ["contextsNotRead", "contextsNewer"];
const NOT_MOVED = "start: read the saved contexts: Error: Simulated storageSet failure";
// The store's own keys, and those that are written only together with a context.
const isContextKey = key => [OLD, INDEX, BACKUP, ARCHIVE, EMPTIED].includes(key) || key.startsWith("context.v1.");

const context = (id, name, tabs) => ({id, name, savedAt: "2026-11-30T12:00:00.000Z", tabs});
// "alpha" and "beta" are open in a window each, "gamma" is parked. In alpha, a2 and a3 are a branch under a1.
const seed = () => ({
  alpha: context("alpha", "Alpha", [
    tab("a1", null, {active: true}),
    tab("a2", "a1"),
    tab("a3", "a2"),
    tab("a4", null, {lastUsedAt: START - 60000}),
    tab("a5"),
  ]),
  beta: context("beta", "Beta", [tab("b1", null, {active: true}), tab("b2")]),
  gamma: context("gamma", "Gamma", [tab("g1", null, {active: true})]),
});

// A background whose store refuses with `kind` from its start, as it does until the storage works again or the user
// updates. `works()` ends that: the storage works, or the index is one that this version knows, and ten seconds pass.
async function refusing(kind, {contexts = seed(), live = ["alpha", "beta"]} = {}) {
  const firefox = createFirefox({contexts, live, clock: createClock(START)});
  if (kind === "contextsNotRead") firefox.fault.storageSet = values => INDEX in values;
  else if (kind === "contextsNewer") firefox.storage[INDEX] = {schema: 2, ids: []};
  const before = structuredClone(firefox.storage);
  const writes = [];
  const {local} = firefox.browser.storage;
  for (const name of ["set", "remove"]) {
    const call = local[name];
    local[name] = async argument => {
      const result = await call(argument);
      writes.push({name, keys: name === "set" ? Object.keys(argument) : [argument].flat()});
      return result;
    };
  }
  const h = loadBackground(firefox);
  if (kind === "contextsNotRead") h.expectReports(NOT_MOVED);
  const windowOf = id => [...firefox.windows.values()].find(win => win.contextId === id)?.id;
  const ids = windowId => firefox.windowTabs(windowId).map(item => item.metadata?.id ?? "?");
  const ask = async (method, params) => {
    const reply = await h.request(method, params);
    assert.equal(reply.ok, true, `${kind}, ${method}: ${reply.error}`);
    return reply.result;
  };
  const refused = async (method, params, what = method) => {
    const reply = await h.request(method, params);
    assert.deepEqual([reply.ok, reply.code], [false, kind], `${what}: ${JSON.stringify(reply)}`);
  };
  return {
    ...h,
    kind,
    firefox,
    alpha: windowOf("alpha"),
    beta: windowOf("beta"),
    ids,
    ask,
    refused,
    value: (windowId, key) => firefox.browser.sessions.getWindowValue(windowId, key),
    // Nothing of a context was written, and what is stored of them is as it was.
    assertNothingSaved(what) {
      assert.deepEqual(
        writes.filter(({keys}) => keys.some(isContextKey)),
        [],
        `${kind}, ${what}`,
      );
      for (const key of Object.keys(before).filter(isContextKey)) {
        assert.deepEqual(firefox.storage[key], before[key], `${kind}, ${what}: ${key}`);
      }
      assert.deepEqual(
        Object.keys(firefox.storage).filter(isContextKey).sort(),
        Object.keys(before).filter(isContextKey).sort(),
      );
    },
    async works() {
      firefox.fault.storageSet = null;
      if (kind === "contextsNewer") delete firefox.storage[INDEX];
      firefox.clock.advance(10000);
      await ask("context.list");
    },
    // The auto-save that is due, at once.
    async autoSave() {
      await h.run("serialize(() => saveChangedWindows(Infinity))");
      await h.idle();
    },
  };
}

// Every method of the internal API, with parameters that make it do its work in the windows above: `ok` if it is about
// open tabs or needs no context, and so answers, and `refused` if it reads or would save a context. A method that is
// added to METHODS must be added here, with what it does in this state.
const FIRST = ["a1"];
const METHOD_CASES = {
  "window.list": {refused: true},
  "context.list": {refused: true},
  "context.get": {params: {contextId: "alpha"}, refused: true},
  "context.create": {params: {name: "New"}, refused: true},
  "context.bind": {params: {name: "Other"}, refused: true},
  "context.rename": {params: {contextId: "alpha", name: "Other"}, refused: true},
  "context.note.get": {params: {contextId: "alpha"}, refused: true},
  "context.note.set": {params: {contextId: "alpha", note: "A note"}, refused: true},
  "context.save": {refused: true},
  "context.switch": {params: {contextId: "gamma"}, refused: true},
  "context.park": {refused: true},
  "context.open": {params: {contextId: "gamma"}, refused: true},
  "context.open-missing": {refused: true},
  "context.delete": {params: {contextId: "gamma", expectedTabs: 1}, refused: true},
  "context.archive": {params: {contextId: "gamma"}, refused: true},
  "context.import": {params: {name: "Imported", tabs: [{url: "https://example.com/i", title: "I"}]}, refused: true},
  "contexts-file.create": {refused: true},
  "contexts-file.read": {params: h => ({text: h.file}), refused: true},
  "contexts-file.load": {params: h => ({text: h.file, contexts: [0, 1, 2]}), refused: true},
  "contexts-file.undo": {params: {contextIds: ["gamma"]}, refused: true},
  "archive.list": {refused: true},
  "archive.restore": {params: {contextId: "gamma"}, refused: true},
  "archive.delete": {params: {contextId: "gamma"}, refused: true},
  "archive.tab.open": {params: {contextId: "gamma", tabId: "g1"}, refused: true},
  "tree.get": {},
  "tab.overview": {},
  "tab.open": {params: {url: "about:newtab", parentId: "a1"}},
  "tab.focus": {params: {tabId: "a4"}},
  "tab.previous": {},
  "tab.reveal": {params: {tabId: "a4"}},
  "tab.close": {params: {tabIds: ["a4"], record: true}},
  "tab.closed.list": {},
  "tab.closed.restore": {
    before: h => h.ask("tab.close", {windowId: h.alpha, tabIds: ["a5"]}),
    params: {latest: true},
  },
  "branch.undo": {
    before: h => h.ask("tab.close", {windowId: h.alpha, tabIds: ["a2"], includeDescendants: true}),
  },
  "tab.duplicate": {params: {tabIds: FIRST}},
  "tab.reopen-in-container": {
    before: h => h.firefox.browser.contextualIdentities.create({name: "Job", color: "blue", icon: "circle"}),
    params: {tabIds: ["a4"], containerId: "firefox-container-1"},
  },
  "tab.unload": {params: {tabIds: ["a4"]}},
  "tab.reload": {params: {tabIds: FIRST}},
  "tab.mute": {params: {tabIds: FIRST, muted: true}},
  "tab.pin": {params: {tabIds: FIRST, pinned: true}},
  "tab.fold": {params: {tabId: "a1", folded: true}},
  "tab.place": {params: {tabId: "a5", targetId: "a4", position: "before"}},
  "tab.reparent": {params: {tabId: "a5", parentId: "a4"}},
  "tab.move": {params: h => ({tabIds: ["a4"], targetWindowId: h.beta}), refused: true},
  "tab.name.set": {params: {tabId: "a1", name: "Named"}},
  "tab.note.get": {params: {tabId: "a1"}},
  "tab.note.set": {params: {tabId: "a1", note: "A note"}},
  "tab.copies": {params: {any: true}, refused: true},
  "tab.copies.go": {params: h => ({tabId: "a1", copy: {windowId: h.beta, tabId: "b1"}}), refused: true},
  "tab.copies.dismiss": {params: {tabId: "a1"}},
  "group.list": {},
  "group.create": {params: {tabIds: ["a4"], title: "Trip"}},
  "group.add": {group: true, params: group => ({groupId: group.id, tabIds: ["a1"], includeDescendants: false})},
  "group.remove": {group: true, params: () => ({tabIds: ["a4"]})},
  "group.update": {group: true, params: group => ({groupId: group.id, title: "Lisbon"})},
  "group.ungroup": {group: true, params: group => ({groupId: group.id})},
  "group.close": {group: true, params: group => ({groupId: group.id, record: true})},
  "group.place": {group: true, params: group => ({groupId: group.id, targetId: "a1", position: "before"})},
  "group.move": {group: true, params: group => ({groupId: group.id, contextId: "gamma"}), refused: true},
  "group.note.get": {group: true, params: group => ({groupId: group.id})},
  "group.note.set": {group: true, params: group => ({groupId: group.id, note: "A note"})},
  "palette.tabs": {params: {all: true, parked: false, includeNotes: true, includeUnnamed: true}},
  "palette.groups": {},
  "palette.usage": {},
  "palette.command-used": {params: {commandId: "new-tab"}},
  "palette.notice": {},
  "container.lost": {},
  "first-run.set": {params: {shown: false}},
  "error.list": {},
};

// A contexts file as Settings saves it, from a browser whose store works.
async function contextsFile() {
  const firefox = createFirefox({contexts: seed(), clock: createClock(START)});
  const reply = await loadBackground(firefox).request("contexts-file.create");
  assert.equal(reply.ok, true, reply.error);
  return reply.result.text;
}

test("while the saved contexts can't be read, no method writes anything of a context, and each answers or is refused as listed (#583)", async () => {
  const file = await contextsFile();
  for (const kind of KINDS) {
    const probe = await refusing(kind);
    const methods = JSON.parse(probe.run("JSON.stringify(Object.keys(METHODS))"));
    assert.deepEqual(Object.keys(METHOD_CASES).sort(), methods.sort(), "every method of the table has a case here");
    for (const method of methods) {
      const {before, group, params = {}, refused = false} = METHOD_CASES[method];
      const h = {...(method === methods[0] ? probe : await refusing(kind)), file};
      await before?.(h);
      const made = group && (await h.ask("group.create", {windowId: h.alpha, tabIds: ["a4", "a5"], title: "Trip"}));
      const given = typeof params === "function" ? params(group ? made : h) : params;
      const reply = await h.request(method, {windowId: h.alpha, ...given});
      await h.idle();
      assert.deepEqual(
        [reply.ok, reply.code],
        refused ? [false, kind] : [true, undefined],
        `${kind}, ${method}: ${reply.error}`,
      );
      h.assertNothingSaved(method);
    }
  }
});

test("a tab closes while the saved contexts can't be read, and is noted as closed by the user in its window (#583)", async () => {
  for (const kind of KINDS) {
    const h = await refusing(kind);
    const {closed, record} = await h.ask("tab.close", {windowId: h.alpha, tabIds: ["a4"], record: true});
    assert.equal(closed, 1);
    assert.deepEqual(h.ids(h.alpha), ["a1", "a2", "a3", "a5"]);
    assert.deepEqual(
      [record.contextId, record.savedAt, record.emptied, record.tabs.map(node => node.id)],
      ["alpha", null, false, ["a4"]],
      "the record has the window's context by its ID, and nothing that was read of it",
    );
    await h.idle();
    assert.deepEqual(await h.value(h.alpha, CLOSED), ["a4"], "a value of the window, not of the store");
    // A folded branch closes whole, several tabs close together, and the undo key brings them back into the window.
    await h.ask("tab.fold", {windowId: h.alpha, tabId: "a1", folded: true});
    const branch = await h.ask("tab.close", {
      windowId: h.alpha,
      tabIds: ["a1"],
      includeFoldedBranches: true,
      record: true,
    });
    assert.equal(branch.closed, 3);
    assert.deepEqual(h.ids(h.alpha), ["a5"]);
    assert.deepEqual(
      [
        h.firefox.storage[BRANCH_UNDO].contextId,
        h.firefox.storage[BRANCH_UNDO].savedAt,
        h.firefox.storage[BRANCH_UNDO].emptied,
      ],
      ["alpha", null, false],
    );
    const undone = await h.ask("branch.undo", {record: branch.record});
    assert.equal(undone.restored, 3);
    assert.deepEqual(h.ids(h.alpha), ["a1", "a2", "a3", "a5"]);
    const tree = await h.ask("tree.get", {windowId: h.alpha});
    assert.deepEqual(
      tree.map(node => [node.id, node.parentId]),
      [
        ["a1", null],
        ["a2", "a1"],
        ["a3", "a2"],
        ["a5", null],
      ],
    );
    // What is found through a saved context stays refused: a parked tab, and a tab that is asked for by its context.
    await h.refused("tab.close", {contextId: "gamma", tabIds: ["g1"]}, "a parked tab");
    await h.refused("tab.close", {windowId: h.alpha, contextId: "alpha", tabIds: ["a5"]}, "by its context");
    assert.deepEqual(h.ids(h.alpha), ["a1", "a2", "a3", "a5"]);
    h.assertNothingSaved("closing tabs");
  }
});

test("closing every tab of a window while its context can't be read closes the window and does nothing to the context (#583)", async () => {
  for (const kind of KINDS) {
    for (const how of ["branch", "selection"]) {
      const contexts = {
        ...seed(),
        alpha: context("alpha", "Alpha", [tab("a1", null, {active: true}), tab("a2", "a1"), tab("a3", "a2")]),
      };
      const h = await refusing(kind, {contexts});
      // A tab that was opened while the store refused is in no context.
      await h.ask("tab.open", {windowId: h.alpha, url: "https://example.com/new", parentId: "a3"});
      const params = how === "branch" ? {tabIds: ["a1"], includeDescendants: true} : {tabIds: h.ids(h.alpha)};
      const {closed} = await h.ask("tab.close", {windowId: h.alpha, ...params});
      await h.idle();
      assert.equal(closed, 4, how);
      assert.equal(h.firefox.windows.has(h.alpha), false, "Firefox closes a window with its last tab");
      // In a store that works, a branch that is the whole window empties its context, and a record keeps what it had.
      h.assertNothingSaved(`${how}: the whole window`);
      assert.equal(h.firefox.storage[EMPTIED], undefined);
      assert.equal(h.firefox.storage[BRANCH_UNDO]?.emptied, how === "branch" ? false : undefined);
      if (how === "branch") await h.refused("branch.undo", {}, "the window is gone, so its context would be opened");

      await h.works();
      const saved = savedContexts(h.firefox.storage);
      assert.deepEqual(
        saved.alpha.tabs.map(node => [node.id, node.parentId ?? null]),
        [
          ["a1", null],
          ["a2", "a1"],
          ["a3", "a2"],
        ],
        `${kind}, ${how}: the context has what it had saved`,
      );
      assert.equal(saved.alpha.savedAt, "2026-11-30T12:00:00.000Z");
      const listed = await h.ask("context.list");
      assert.deepEqual(
        listed.map(item => [item.id, item.windowId === null, item.tabs]),
        [
          ["alpha", true, 3],
          ["beta", false, 2],
          ["gamma", true, 1],
        ],
        "parked, with its saved tabs",
      );
      if (how !== "branch") continue;
      // Undo close branch then opens the context with its saved tabs and the closed one that it did not have.
      const {windowId, restored} = await h.ask("branch.undo", {});
      assert.equal(restored, 1, "one tab that the context did not have");
      assert.equal(h.ids(windowId).length, 4);
      assert.deepEqual(h.ids(windowId).slice(0, 3), ["a1", "a2", "a3"]);
    }
  }
});

// The window of "work" as an auto-save left it before the browser started again: `kept` was saved by the user, and
// `auto` and `gone` only by an auto-save, which drops such a tab once the user closes it.
const workTabs = () => [
  tab("kept", null, {active: true}),
  {...tab("auto"), autoSaved: true},
  {...tab("gone"), autoSaved: true},
  tab("stays"),
];
const nativeOf = (h, id) => h.firefox.windowTabs(h.work).find(item => item.metadata?.id === id).id;
async function workWindow(kind) {
  const contexts = {
    work: context("work", "Work", workTabs()),
    home: context("home", "Home", [tab("h1", null, {active: true})]),
  };
  const h = await refusing(kind, {contexts, live: ["work", "home"]});
  h.work = [...h.firefox.windows.values()].find(win => win.contextId === "work").id;
  return h;
}
const savedWork = h => {
  const {savedAt: _, window: __, ...rest} = savedContexts(h.firefox.storage).work;
  return JSON.parse(
    JSON.stringify(rest, (key, value) => (["lastUsedAt", "openedAt"].includes(key) ? undefined : value)),
  );
};

test("after the store works again, an auto-save treats the tabs closed meanwhile as those that Firefox closed itself (#583)", async () => {
  for (const kind of KINDS) {
    // Closed with the sidebar's ×, which asks the background.
    const asked = await workWindow(kind);
    // The sidebar has listed the tabs, as it does when it opens.
    await asked.ask("tree.get", {windowId: asked.work});
    await asked.ask("tab.close", {windowId: asked.work, tabIds: ["kept"]});
    await asked.ask("tab.close", {windowId: asked.work, tabIds: ["gone"], record: true});
    await asked.ask("tab.open", {windowId: asked.work, url: "https://example.com/opened"});
    // Closed in Firefox's own tab strip, which the background only hears of.
    const own = await workWindow(kind);
    await own.ask("tree.get", {windowId: own.work});
    await own.firefox.browser.tabs.remove(nativeOf(own, "kept"));
    await own.firefox.browser.tabs.remove(nativeOf(own, "gone"));
    await own.ask("tab.open", {windowId: own.work, url: "https://example.com/opened"});
    const results = [];
    for (const h of [asked, own]) {
      // An auto-save that is due while the store refuses saves nothing, and is tried again.
      await h.autoSave();
      h.assertNothingSaved("an auto-save");
      assert.deepEqual(
        await h.value(h.work, CLOSED),
        ["kept", "gone"],
        `${kind}, ${h === asked ? "asked" : "own"}: the closes are a value of the window`,
      );
      await h.works();
      await h.autoSave();
      const saved = savedWork(h);
      results.push({
        tabs: saved.tabs.map(({id, ...node}) => ({
          ...node,
          id: ["kept", "auto", "gone", "stays"].includes(id) ? id : "new",
        })),
        closed: await h.value(h.work, CLOSED),
      });
    }
    assert.deepEqual(results[0], results[1], `${kind}: the same context and the same list of closed tabs`);
    const [{tabs, closed}] = results;
    // No save had looked at the window before the closes, so nobody knows that its context has these tabs from this
    // window. As after a start of the browser, a tab that closed then stays saved, also one that only an auto-save
    // had saved: nothing is dropped that could be the only copy. Parking the window takes them out, without asking.
    assert.deepEqual(
      tabs.map(node => [node.id, node.autoSaved === true]),
      [
        ["kept", false],
        ["auto", true],
        ["gone", true],
        ["stays", false],
        ["new", true],
      ],
      kind,
    );
    assert.deepEqual(closed, ["kept", "gone"], "both are known as closed by the user");
    const [row] = (await asked.ask("context.list")).filter(item => item.id === "work");
    assert.deepEqual(row.drops, [], "so parking asks about none of them");
    const parked = await asked.ask("context.park", {windowId: asked.work});
    assert.equal(parked.saved, true);
    assert.deepEqual(
      savedContexts(asked.firefox.storage)
        .work.tabs.map(node => node.id)
        .slice(0, 2),
      ["auto", "stays"],
      "and saves the window as it is",
    );
  }
});

test("the palette's open tabs, their groups and a tab to go to need no saved contexts, and parked tabs stay refused (#583)", async () => {
  for (const kind of KINDS) {
    const h = await refusing(kind);
    await h.ask("group.create", {windowId: h.beta, tabIds: ["b2"], title: "Trip"});
    const whole = {all: true, includeNotes: true, includeUnnamed: true};
    const open = await h.ask("palette.tabs", {windowId: h.alpha, ...whole, parked: false});
    assert.deepEqual(
      open.map(row => [row.tabId, row.windowId, row.contextId, row.contextName, row.contextUnknown]),
      [
        ...["a1", "a2", "a3", "a4", "a5"].map(id => [id, h.alpha, null, null, true]),
        ...["b1", "b2"].map(id => [id, h.beta, null, null, true]),
      ],
      "every open tab, in a window that is not known to have no name",
    );
    // What the commands for the current tab ask for.
    const own = await h.ask("palette.tabs", {windowId: h.alpha});
    assert.deepEqual(
      own.map(row => [row.tabId, row.active, row.contextUnknown]),
      [
        ["a1", true, true],
        ["a2", false, true],
        ["a3", false, true],
        ["a4", false, true],
        ["a5", false, true],
      ],
    );
    // Also without `includeUnnamed`: a window whose context is unknown is not one without a name.
    assert.equal((await h.ask("palette.tabs", {windowId: h.alpha, all: true, parked: false})).length, 7);
    for (const params of [
      whole,
      {...whole, parked: "only"},
      {contextId: "gamma"},
      {contextId: "alpha"},
      {recent: true},
    ]) {
      await h.refused("palette.tabs", {windowId: h.alpha, ...params}, JSON.stringify(params));
    }
    assert.deepEqual(
      (await h.ask("palette.groups")).map(group => [group.title, group.windowId, group.contextId]),
      [["Trip", h.beta, null]],
    );
    assert.deepEqual(await h.ask("tab.reveal", {windowId: h.beta, tabId: "b2"}), {windowId: h.beta});
    assert.equal(h.firefox.windowTabs(h.beta).find(item => item.active).metadata.id, "b2");
    await h.refused("tab.reveal", {contextId: "gamma", tabId: "g1"}, "a tab of a parked context");
    await h.refused("tab.reveal", {windowId: h.beta, contextId: "beta", tabId: "b1"}, "by its context");
    h.assertNothingSaved("listing");

    // With the store at work, the same requests name the contexts again.
    await h.works();
    const named = await h.ask("palette.tabs", {windowId: h.alpha, ...whole, parked: false});
    assert.deepEqual(
      [...new Set(named.map(row => `${row.contextId} ${row.contextName} ${row.contextUnknown}`))],
      ["alpha Alpha undefined", "beta Beta undefined"],
    );
  }
});

test("an undo while the saved contexts can't be read brings tabs back only into the window that they closed in (#583)", async () => {
  for (const kind of KINDS) {
    const h = await refusing(kind);
    const {record} = await h.ask("tab.close", {windowId: h.alpha, tabIds: ["a4", "a5"], record: true});
    assert.deepEqual(h.ids(h.alpha), ["a1", "a2", "a3"]);
    // A record of a close that emptied its context, as a page can still have it from before Chrome's background
    // started again, needs the saved tabs.
    await h.refused("branch.undo", {record: {...record, emptied: true}}, "a close that emptied its context");
    await h.refused("branch.undo", {record: {...record, contextId: "beta"}}, "another context than the window's");
    await h.refused("branch.undo", {record: {...record, windowId: 9999}}, "a window that is gone");
    assert.deepEqual(h.ids(h.alpha), ["a1", "a2", "a3"]);
    assert.equal((await h.ask("branch.undo", {record})).restored, 2);
    assert.deepEqual(h.ids(h.alpha), ["a1", "a2", "a3", "a4", "a5"]);
    h.assertNothingSaved("an undo");
  }
});
