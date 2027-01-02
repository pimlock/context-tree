"use strict";

const assert = require("node:assert/strict");
const {test} = require("node:test");
const vm = require("node:vm");
const {createClock, createFirefox, loadBackground, settle, tab, savedContexts} = require("./helpers/firefox");
const {connectHost} = require("./helpers/native");

const ALL = {allContexts: true, contextIds: [], notes: true, parked: true, write: true};

function harness({
  live = [],
  sourceTabs,
  destinationTabs,
  initialTime = Date.now(),
  sortsStoredKeys = false,
  // The IDs of the two contexts.
  ids = {source: "source", destination: "destination"},
} = {}) {
  const clock = createClock(initialTime);
  const contexts = {};
  // As keys of their own, also for an ID such as "__proto__".
  for (const context of [
    {
      id: ids.source,
      name: "Hosting and previews",
      tabs: sourceTabs ?? [tab("parent", null, {note: "Keep me"}), tab("child", "parent")],
    },
    {id: ids.destination, name: "Documentation", tabs: destinationTabs ?? [tab("docs")]},
  ]) {
    Object.defineProperty(contexts, context.id, {value: context, enumerable: true, writable: true, configurable: true});
  }
  const firefox = createFirefox({
    sortsStoredKeys,
    clock,
    live,
    storage: {"bridge.v1": {enabled: false}},
    contexts,
  });
  const {storage, windows, tabs, fault} = firefox;
  let remainingWrites = Infinity;
  fault.setTabValue = () => --remainingWrites < 0;
  const background = loadBackground(firefox);
  return {
    firefox,
    background,
    clock,
    storage,
    windows,
    tabs,
    sandbox: background.sandbox,
    changeSaved: background.changeSaved,
    writes: firefox.writes,
    fail: () => {
      fault.setTabValue = () => true;
    },
    failAfter: count => {
      remainingWrites = count;
    },
    failBinding: () => {
      fault.setWindowValue = () => true;
      background.expectReports("closeOwnWindow: unbind: Error: Simulated setWindowValue failure");
      // After the test's end the window's values still can't be stored.
      background.allowReports(
        /^(storeClosedByUser|nameWindow|currentOrigin): Error: Simulated setWindowValue failure$/,
      );
    },
    advance: clock.advance,
  };
}

// The same contexts with the native host connected and a tool that may read and change everything, which asks first.
async function tool(options) {
  const h = harness(options);
  const {firefox, background, storage, clock} = h;
  await background.idle();
  await settle();
  const host = await connectHost(firefox, background);
  const api = (apiSettings, params = {}) => background.message("options.html", {apiSettings, ...params});
  async function paired(name, scopes = ALL, autoApprove = []) {
    const client = host.client(name, {write: scopes.write});
    assert.equal((await client.pair()).ok, true);
    const {id} = (await api("status")).result.clients.find(item => item.name === name && item.state === "pending");
    const approved = await api("approve-pairing", {clientId: id, scopes, autoApprove});
    assert.equal(approved.ok, true, approved.error);
    return Object.assign(client, {id});
  }
  const client = await paired("Agent");
  let keys = 0;
  const key = () => String(++keys).padStart(32, "0");
  // The reply to a batch. One that needs approval waits in Settings, where approving it runs it at once.
  const submit = (operations, {from = client, idempotencyKey = key(), ...more} = {}) =>
    from.call("action.submit", {operations, idempotencyKey, ...more});
  return {
    ...h,
    host,
    client,
    paired,
    api,
    key,
    submit,
    settings: (actionSettings, params = {}) => background.message("options.html", {actionSettings, ...params}),
    async prepare(operations) {
      const reply = await submit(operations);
      assert.equal(reply.result?.state, "pending", JSON.stringify(reply));
      return reply.result.actionId;
    },
    approve: actionId => api("approve-action", {actionId}),
    record: id => storage["apiActions.v1"]?.[id],
    history: async () => (await background.message("events.html", {actionSettings: "history"})).result,
    expire: id => {
      storage["apiActions.v1"][id].expiresAt = clock.now() - 1;
    },
    // A message as Firefox delivers it, from any sender.
    async send(message, sender) {
      background.sandbox.__message = structuredClone(message);
      const [reply] = firefox.events.runtime.onMessage.fire(background.run("__message"), sender);
      return JSON.parse(JSON.stringify(await reply));
    },
  };
}

const moveAll = [{type: "move", source: "Hosting and previews", destination: "Documentation", all: true}];

test("a parked move needs explicit approval and preserves the entire tree and notes", async () => {
  const h = await tool();
  const idempotencyKey = h.key();
  const waiting = await h.submit(moveAll, {idempotencyKey});
  assert.deepEqual([waiting.result.state, waiting.result.executed], ["pending", false]);
  assert.equal(savedContexts(h.storage).source.tabs.length, 2);
  const approved = await h.approve(waiting.result.actionId);
  assert.equal(approved.result.state, "succeeded", JSON.stringify(approved));
  assert.equal(h.windows.size, 0);
  assert.deepEqual(savedContexts(h.storage).source.tabs, []);
  assert.deepEqual(
    savedContexts(h.storage).destination.tabs.map(t => [t.id, t.parentId, t.note]),
    [
      ["docs", null, ""],
      ["parent", null, "Keep me"],
      ["child", "parent", ""],
    ],
  );
  assert.equal((await h.submit(moveAll, {idempotencyKey})).result.state, "succeeded");
  assert.equal(savedContexts(h.storage).destination.tabs.length, 3);
  assert.deepEqual(Object.values(h.storage["actionAnalytics.v1"]), [{"tab.move": 1}]);
});

test("analytics counts concurrent successful commands by local day and drops older counts", async () => {
  const h = harness({initialTime: new Date(2026, 10, 1, 23, 59).getTime()});
  const key = "actionAnalytics.v1";
  h.storage[key] = {"2026-10-02": {"tab.close": 1}, "2026-10-03": {"tab.close": 2}};
  const edit = {v: 1, method: "tab.note.set", params: {contextId: "source", tabId: "parent", note: "private"}};
  const send = message => {
    h.sandbox.message = message;
    return vm.runInContext("request(message)", h.sandbox);
  };
  const replies = await Promise.all([
    send(edit),
    send(edit),
    send({v: 1, method: "context.list"}),
    send({...edit, params: {...edit.params, tabId: "missing"}}),
  ]);
  assert.deepEqual(
    replies.map(reply => reply.ok),
    [true, true, true, false],
  );
  assert.deepEqual(h.storage[key], {"2026-10-03": {"tab.close": 2}, "2026-11-01": {"tab.note.set": 2}});
  h.advance(60000);
  assert.equal((await send(edit)).ok, true);
  assert.deepEqual(h.storage[key], {"2026-11-01": {"tab.note.set": 2}, "2026-11-02": {"tab.note.set": 1}});
});

test("opening Search tabs and switching context count as local activity", async () => {
  const h = harness({live: ["source", "destination"]});
  const send = (method, params) => {
    h.sandbox.message = {v: 1, method, params};
    return vm.runInContext("request(message)", h.sandbox);
  };
  const [windowId, unnamed] = h.windows.keys();
  h.windows.get(unnamed).contextId = null;
  assert.equal((await send("palette.command-used", {commandId: "search-tabs"})).ok, true);
  const {result: tabs} = await send("palette.tabs", {windowId, all: true, includeUnnamed: true});
  assert.equal(tabs.find(tab => tab.windowId === unnamed).contextName, null, "the palette names unnamed windows");
  assert.equal(
    tabs.some(tab => tab.windowId === null),
    true,
  );
  const {result: legacyTabs} = await send("palette.tabs", {windowId, all: true});
  assert.equal(
    legacyTabs.some(tab => tab.windowId === unnamed),
    false,
  );
  assert.equal((await send("context.open", {contextId: "source"})).ok, true);
  assert.deepEqual(Object.values(h.storage["actionAnalytics.v1"]), [{"search-tabs": 1, "context.open": 1}]);
});

for (const live of [["source"], ["destination"], ["source", "destination"]]) {
  test(`move all with live contexts ${live.join(", ")} preserves native tabs and parks temporary windows`, async () => {
    const h = await tool({live});
    const originalNativeIds = [...h.tabs.keys()];
    const id = await h.prepare(moveAll);
    const result = await h.approve(id);
    assert.equal(result.result?.state, "succeeded", JSON.stringify(result));
    assert.deepEqual(savedContexts(h.storage).source.tabs, []);
    assert.equal(savedContexts(h.storage).destination.tabs.length, 3);
    assert.equal(
      [...h.windows.values()].some(w => w.contextId === "source"),
      false,
    );
    assert.equal(
      [...h.windows.values()].some(w => w.contextId === "destination"),
      live.includes("destination"),
    );
    if (live.includes("destination")) for (const id of originalNativeIds) assert.ok(h.tabs.has(id));
  });
}

for (const [live, destinationTabs] of [
  [["source"], undefined],
  [["source"], []],
  [["destination"], undefined],
  [["source", "destination"], undefined],
]) {
  const kind = destinationTabs ? "an empty destination" : "tabs in both contexts";
  test(`an approved move with live contexts ${live.join(", ")} and ${kind} does not take focus (#249)`, async () => {
    const h = await tool({live, destinationTabs});
    const {windows} = h.sandbox.browser;
    const home = await windows.create({url: "https://example.com/home"});
    const focused = [];
    const update = windows.update;
    h.sandbox.browser.windows.update = async (id, options) => {
      if (options.focused) focused.push(id);
      return update(id, options);
    };
    const id = await h.prepare(moveAll);
    const result = await h.approve(id);
    assert.equal(result.result?.state, "succeeded", JSON.stringify(result));
    assert.equal(h.windows.get(home.id).focused, true);
    assert.equal(
      focused.every(windowId => windowId === home.id),
      true,
    );
  });
}

for (const destinationTabs of [undefined, []]) {
  test(`focus is back before an approved move fills ${destinationTabs ? "an empty" : "a parked"} context (#249)`, async () => {
    const h = await tool({live: ["source"], destinationTabs});
    const {tabs, windows} = h.sandbox.browser;
    const home = await windows.create({url: "https://example.com/home"});
    const inFront = new Set();
    for (const name of ["create", "move"]) {
      const original = tabs[name];
      tabs[name] = async (...args) => {
        inFront.add([...h.windows.values()].find(win => win.focused)?.id);
        return original(...args);
      };
    }
    const id = await h.prepare(moveAll);
    assert.equal((await h.approve(id)).result?.state, "succeeded");
    assert.deepEqual([...inFront], [home.id]);
  });
}

for (const live of [["source"], ["source", "destination"]]) {
  test(`moving a web tab leaves debugging tabs open and saved with live contexts ${live.join(", ")}`, async () => {
    const h = harness({
      live,
      sourceTabs: [
        tab("debug", null, {url: "about:debugging#/runtime/this-firefox", active: true}),
        tab("parent", "debug", {note: "Keep me"}),
        tab("child", "parent"),
      ],
    });
    const sourceWindow = [...h.windows.values()].find(win => win.contextId === "source");
    const debug = [...h.tabs.values()].find(tab => tab.metadata?.id === "debug");
    const parent = [...h.tabs.values()].find(tab => tab.metadata?.id === "parent");
    const result = await vm.runInContext(
      `moveTabs({windowId: ${sourceWindow.id}, contextId: "destination", tabIds: ["parent"]})`,
      h.sandbox,
    );
    assert.equal(result.moved, 1);
    assert.equal(h.tabs.get(parent.id).windowId, result.windowId);
    assert.equal(h.tabs.get(parent.id).metadata.parentId, null);
    assert.equal(h.tabs.get(parent.id).metadata.note, "Keep me");
    assert.equal(h.tabs.get(debug.id).windowId, sourceWindow.id);
    assert.equal(h.tabs.get(debug.id).active, true);
    const child = [...h.tabs.values()].find(tab => tab.metadata?.id === "child");
    assert.equal(child.metadata.parentId, "debug");
    assert.deepEqual(
      savedContexts(h.storage).source.tabs.map(tab => [tab.id, tab.parentId, tab.active]),
      [
        ["debug", null, true],
        ["child", "debug", false],
      ],
    );
    assert.deepEqual(
      savedContexts(h.storage).destination.tabs.map(tab => tab.id),
      ["docs", "parent"],
    );
  });
}

test("moving the last web tab keeps the remaining debugging tab saved in the source", async () => {
  const h = harness({
    live: ["source"],
    sourceTabs: [tab("debug", null, {url: "about:debugging", active: true}), tab("parent")],
  });
  const sourceWindow = [...h.windows.values()].find(win => win.contextId === "source");
  await vm.runInContext(
    `moveTabs({windowId: ${sourceWindow.id}, contextId: "destination", tabIds: ["parent"]})`,
    h.sandbox,
  );
  assert.deepEqual(
    savedContexts(h.storage).source.tabs.map(tab => [tab.id, tab.url]),
    [["debug", "about:debugging"]],
  );
  assert.equal(savedContexts(h.storage).source.name, "Hosting and previews");
  const remaining = [...h.tabs.values()].filter(tab => tab.windowId === sourceWindow.id);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].url, "about:debugging");
});

test("moving into a live context saves its debugging page in the snapshot", async () => {
  const h = harness({
    live: ["source", "destination"],
    destinationTabs: [tab("debug", null, {url: "about:debugging", active: true}), tab("docs", "debug")],
  });
  const sourceWindow = [...h.windows.values()].find(win => win.contextId === "source");
  const debug = [...h.tabs.values()].find(tab => tab.metadata?.id === "debug");
  const result = await vm.runInContext(
    `moveTabs({windowId: ${sourceWindow.id}, contextId: "destination", tabIds: ["parent"], includeDescendants: true})`,
    h.sandbox,
  );
  assert.equal(result.moved, 2);
  assert.equal(h.tabs.get(debug.id).windowId, result.windowId);
  assert.equal(h.tabs.get(debug.id).active, true);
  assert.deepEqual(
    savedContexts(h.storage).destination.tabs.map(tab => [tab.id, tab.parentId]),
    [
      ["debug", null],
      ["docs", "debug"],
      ["parent", null],
      ["child", "parent"],
    ],
  );
});

test("a debugging tab moves live into a parked destination and is saved there", async () => {
  const h = harness({
    live: ["source"],
    sourceTabs: [tab("keep", null, {active: true}), tab("debug", null, {url: "about:debugging"})],
  });
  const sourceWindow = [...h.windows.values()][0];
  const debug = [...h.tabs.values()].find(tab => tab.metadata?.id === "debug");
  const result = await vm.runInContext(
    `moveTabs({windowId: ${sourceWindow.id}, contextId: "destination", tabIds: ["debug"]})`,
    h.sandbox,
  );
  assert.equal(result.moved, 1);
  assert.equal(h.tabs.get(debug.id).windowId, result.windowId, "the same Firefox tab moves; nothing is reopened");
  assert.equal(h.tabs.get(debug.id).url, "about:debugging");
  assert.ok(savedContexts(h.storage).destination.tabs.some(tab => tab.id === "debug" && tab.url === "about:debugging"));
});

test("moving live tabs into an empty parked destination preserves tabs and removes temporary placeholders", async () => {
  const h = await tool({live: ["source"], destinationTabs: []});
  const id = await h.prepare(moveAll);
  const result = await h.approve(id);
  assert.equal(result.result?.state, "succeeded", JSON.stringify(result));
  assert.deepEqual(savedContexts(h.storage).source.tabs, []);
  assert.deepEqual(
    savedContexts(h.storage).destination.tabs.map(t => t.id),
    ["parent", "child"],
  );
  assert.equal(
    [...h.windows.values()].some(w => w.contextId === "destination"),
    false,
  );
});

test("overlong notes are rejected before approval for live and parked contexts", async () => {
  for (const live of [[], ["source"]]) {
    const h = await tool({live});
    const reply = await h.submit([{type: "note", context: "source", tabId: "parent", note: "n".repeat(10001)}]);
    assert.equal(reply.error?.code, "invalid_params", JSON.stringify(reply));
    assert.equal(h.storage["apiActions.v1"], undefined);
  }
});

test("failed initialization of an empty destination removes its temporary window", async () => {
  const h = await tool({live: ["source"], destinationTabs: []});
  const id = await h.prepare(moveAll);
  h.failBinding();
  const result = await h.approve(id);
  assert.equal(result.result.state, "failed");
  assert.equal(result.result.completed, 0);
  assert.equal(h.windows.size, 1);
  assert.equal([...h.windows.values()][0].contextId, "source");
  assert.equal(savedContexts(h.storage).source.tabs.length, 2);
  assert.deepEqual(savedContexts(h.storage).destination.tabs, []);
});

test("approval accepts unchanged snapshots from a storage that sorts keys, as Chrome's does", async () => {
  const h = await tool({sortsStoredKeys: true});
  const id = await h.prepare(moveAll);
  const result = await h.approve(id);
  assert.equal(result.result?.state, "succeeded", JSON.stringify(result));
});

test("approval rejects changed context snapshots", async () => {
  const h = await tool();
  const id = await h.prepare(moveAll);
  await h.changeSaved(({source}) => {
    source.tabs[0].url = "https://example.com/changed";
  });
  const result = await h.approve(id);
  assert.equal(result.ok, false);
  assert.match(result.error, /Tabs changed/);
  assert.equal(savedContexts(h.storage).destination.tabs.length, 1);
  assert.equal(h.record(id).state, "rejected");
  assert.equal((await h.client.call("action.get", {actionId: id})).result.error.code, "stale_snapshot");
});

async function addTabWithoutStoredId(h, kind) {
  const window = [...h.windows.values()].find(win => win.contextId === "source");
  const parent = [...h.tabs.values()].find(item => item.metadata?.id === "parent");
  if (kind === "duplicated") return h.sandbox.browser.tabs.duplicate(parent.id, {active: false});
  return h.sandbox.browser.tabs.create({windowId: window.id, url: "https://example.com/unloaded", discarded: true});
}

test("a duplicated or unloaded tab keeps one ID from preparation through approval and execution", async () => {
  for (const kind of ["duplicated", "unloaded"]) {
    const h = await tool({live: ["source"]});
    await addTabWithoutStoredId(h, kind);
    const id = await h.prepare(moveAll);
    const prepared = h.record(id).steps[0].before.find(context => context.id === "source").tabs;
    assert.equal(new Set(prepared.map(item => item.id)).size, 3, `${kind}: IDs must be unique`);
    const result = await h.approve(id);
    assert.equal(result.result?.state, "succeeded", `${kind}: ${JSON.stringify(result)}`);
    const addedId = prepared.find(item => !["parent", "child"].includes(item.id)).id;
    assert.deepEqual(
      savedContexts(h.storage)
        .destination.tabs.map(item => item.id)
        .sort(),
      ["child", "docs", "parent", addedId].sort(),
    );
  }
});

test("a tab duplicated or added unloaded after preparation still blocks approval", async () => {
  for (const kind of ["duplicated", "unloaded"]) {
    const h = await tool({live: ["source"]});
    const id = await h.prepare(moveAll);
    await addTabWithoutStoredId(h, kind);
    const result = await h.approve(id);
    assert.equal(result.ok, false, kind);
    assert.match(result.error, /Tabs changed in "Hosting and previews"/);
  }
});

test("other tokens, expired and rejected requests cannot change tabs", async () => {
  const h = await tool();
  const id = await h.prepare(moveAll);
  const stranger = h.host.client("Stranger");
  assert.equal((await stranger.call("action.get", {actionId: id})).error.code, "unauthorized");
  const other = await h.paired("Other");
  for (const method of ["action.get", "action.wait", "action.cancel"]) {
    assert.equal((await other.call(method, {actionId: id})).error.code, "not_found", method);
  }
  h.expire(id);
  assert.equal((await h.approve(id)).code, "requestExpired");
  assert.equal((await h.client.call("action.get", {actionId: id})).result.state, "expired");
  const next = await h.prepare(moveAll);
  assert.equal((await h.api("reject-action", {actionId: next})).ok, true);
  assert.equal((await h.approve(next)).code, "cannotApprove");
  assert.equal((await h.client.call("action.get", {actionId: next})).result.state, "rejected");
  assert.equal(savedContexts(h.storage).source.tabs.length, 2);
});

test("batch notes, reparenting, and parent-only closures leave unselected children intact", async () => {
  for (const live of [[], ["source"]]) {
    const h = await tool({live});
    const id = await h.prepare([
      {type: "note", context: "source", tabId: "child", note: "A new note"},
      {type: "reparent", context: "source", tabId: "child", parentId: null},
      {type: "reparent", context: "source", tabId: "child", parentId: "parent"},
      {type: "close", context: "source", tabIds: ["parent"]},
    ]);
    const result = await h.approve(id);
    assert.equal(result.result?.state, "succeeded", JSON.stringify(result));
    const remaining = savedContexts(h.storage).source.tabs;
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, "child");
    assert.equal(remaining[0].parentId, null);
    assert.equal(remaining[0].note, "A new note");
  }
});

test("a batch keeps pinned tabs out of unpinned branches, and the order it was approved with (#347)", async () => {
  const pin = {pinned: true};
  const sourceTabs = [
    tab("p", null, pin),
    tab("q", null, pin),
    tab("p1", "p"),
    tab("q1", "q"),
    tab("a"),
    tab("b", "a"),
  ];
  const destinationTabs = [tab("x", null, pin), tab("x1", "x"), tab("y")];
  for (const live of [[], ["source"], ["source", "destination"]]) {
    const h = await tool({live, sourceTabs, destinationTabs});
    const refused = await h.submit([{type: "reparent", context: "source", tabId: "q", parentId: "a"}]);
    assert.match(refused.error.message, /A pinned tab can only be at the top level or under another pinned tab\./);
    const id = await h.prepare([
      {type: "reparent", context: "source", tabId: "b", parentId: "p"},
      {type: "close", context: "source", tabIds: ["p"]},
      {type: "move", source: "source", destination: "destination", tabIds: ["q"], includeDescendants: true},
    ]);
    const {result} = await h.approve(id);
    assert.equal(result?.state, "succeeded", JSON.stringify(result));
    const saved = name => savedContexts(h.storage)[name].tabs.map(item => [item.id, item.parentId]);
    assert.deepEqual(saved("destination"), [
      ["x", null],
      ["q", null],
      ["x1", "x"],
      ["q1", "q"],
      ["y", null],
    ]);
    assert.deepEqual(saved("source"), [
      ["p1", null],
      ["b", null],
      ["a", null],
    ]);
  }
});

test("invalid batches never produce an approvable request", async () => {
  for (const operations of [
    [{type: "reparent", context: "source", tabId: "parent", parentId: "child"}],
    [{type: "close", context: "source", tabIds: ["missing"]}],
    [{type: "move", source: "source", destination: "source", all: true}],
    [{type: "close", context: "source", all: true, tabIds: ["parent"]}],
    [{type: "note", context: "source", tabId: "parent", note: "ok", method: "context.import"}],
    [{type: "context.import", context: "source"}],
  ]) {
    const h = await tool();
    assert.equal((await h.submit(operations)).ok, false);
    assert.equal(h.storage["apiActions.v1"], undefined);
  }
});

test("closing all tabs saves an empty context for both live and parked contexts", async () => {
  for (const live of [[], ["source"]]) {
    const h = await tool({live});
    const id = await h.prepare([{type: "close", context: "source", all: true}]);
    const result = await h.approve(id);
    assert.equal(result.result?.state, "succeeded", JSON.stringify(result));
    assert.deepEqual(savedContexts(h.storage).source.tabs, []);
  }
});

test("a failure consumes approval and reports completed steps without replaying mutations", async () => {
  const h = await tool({live: ["source"]});
  const idempotencyKey = h.key();
  const operations = [
    {type: "note", context: "source", tabId: "parent", note: "Changed"},
    {type: "close", context: "source", tabIds: ["child"]},
  ];
  const {actionId: id} = (await h.submit(operations, {idempotencyKey})).result;
  h.fail();
  const result = await h.approve(id);
  assert.equal(result.result.state, "failed");
  assert.equal(result.result.completed, 0);
  assert.match(result.result.error.message, /partially completed/);
  const writes = h.writes();
  assert.equal((await h.approve(id)).code, "cannotApprove");
  assert.equal((await h.submit(operations, {idempotencyKey})).result.state, "failed");
  assert.equal((await h.client.call("action.get", {actionId: id})).result.state, "failed");
  assert.equal(h.writes(), writes);
});

test("an interrupted execution remains consumed after restart and keeps an authenticated receipt", async () => {
  const h = await tool();
  const id = await h.prepare(moveAll);
  h.record(id).state = "running";
  h.expire(id);
  assert.equal((await h.submit(moveAll)).error.code, "conflict");
  await h.background.call("recoverApiActions");
  const get = (from = h.client) => from.call("action.get", {actionId: id});
  assert.equal((await get()).result.state, "interrupted");
  assert.equal((await h.approve(id)).code, "cannotApprove");
  const next = await h.prepare(moveAll);
  assert.notEqual(next, id);
  assert.equal((await get()).result.state, "interrupted");
  assert.equal((await get()).result.total, 1);
  assert.equal((await get(await h.paired("Other"))).error.code, "not_found");
});

test("partial batches report only verified completed steps", async () => {
  const h = await tool({live: ["source"]});
  const id = await h.prepare([
    {type: "note", context: "source", tabId: "parent", note: "First completed"},
    {type: "note", context: "source", tabId: "child", note: "Second fails"},
  ]);
  h.failAfter(1);
  const result = await h.approve(id);
  assert.equal(result.result.state, "failed");
  assert.equal(result.result.completed, 1);
  assert.equal(savedContexts(h.storage).source.tabs[0].note, "First completed");
  assert.equal(savedContexts(h.storage).source.tabs[1].note, "");
});

test("preparation freezes branch expansion and exposes exact replacement notes for approval", async () => {
  const h = await tool();
  const id = await h.prepare([
    {type: "note", context: "source", tabId: "parent", note: "Replacement"},
    {type: "move", source: "source", destination: "destination", tabIds: ["parent"], includeDescendants: true},
  ]);
  const [visible] = (await h.api("status")).result.actions;
  assert.equal(visible.id, id);
  assert.doesNotMatch(JSON.stringify(visible), new RegExp(`${h.client.token}|${h.client.digest}`));
  assert.equal(visible.steps[0].before[0].tabs[0].note, "Keep me");
  assert.equal(visible.steps[0].operation.note, "Replacement");
  assert.deepEqual(Array.from(visible.steps[1].operation.tabIds), ["parent", "child"]);
  assert.equal((await h.approve(id)).result.state, "succeeded");
  const next = await h.prepare([{type: "note", context: "destination", tabId: "docs", note: "Next batch"}]);
  assert.notEqual(next, id);
  assert.equal((await h.client.call("action.get", {actionId: id})).result.state, "succeeded");
  assert.equal(savedContexts(h.storage).destination.tabs.length, 3);
});

test("Firefox settings alone can approve requests", async () => {
  const h = await tool();
  const {id: extension, getURL} = h.firefox.browser.runtime;
  const id = await h.prepare(moveAll);
  const approve = {apiSettings: "approve-action", actionId: id};
  for (const sender of [
    {id: extension, url: "https://example.com/options.html"},
    {id: "other-extension", url: getURL("options.html")},
    {id: extension, url: getURL("sidebar.html")},
  ]) {
    assert.equal((await h.send(approve, sender)).ok, false);
    assert.equal(h.record(id).state, "pending");
  }
  assert.equal((await h.send(approve, {id: extension, url: getURL("options.html")})).ok, true);
  assert.equal(h.record(id).state, "succeeded");
});

test("approval settings opened from the palette keep the trusted sender restriction", async () => {
  const h = await tool();
  const {id: extension, getURL} = h.firefox.browser.runtime;
  const id = await h.prepare(moveAll);
  const sender = {id: extension, url: getURL("options.html#action-heading")};
  assert.equal((await h.send({actionSettings: "policy"}, sender)).ok, true);
  for (const url of [getURL("sidebar.html#action-heading"), getURL("options.html?untrusted=1#action-heading")]) {
    assert.equal((await h.send({actionSettings: "policy"}, {...sender, url})).ok, false);
    assert.equal((await h.send({apiSettings: "status"}, {...sender, url})).ok, false);
    assert.equal((await h.send({apiSettings: "approve-action", actionId: id}, {...sender, url})).ok, false);
  }
  assert.equal((await h.send({apiSettings: "approve-action", actionId: id}, sender)).ok, true);
});

test("all-context access includes future named contexts but excludes unnamed and private windows", async () => {
  const h = await tool({live: ["source", "destination"]});
  const some = {allContexts: false, contextIds: ["source"], notes: false, parked: false, write: false};
  const reader = await h.paired("Reader", some);
  const listed = async () => (await reader.call("context.list")).result.contexts.map(c => c.id);
  const update = scopes => h.api("update-client", {clientId: reader.id, scopes});
  assert.deepEqual(await listed(), ["source"]);
  assert.equal((await update({...some, allContexts: true})).ok, true);
  for (const id of ["future", "private"]) {
    await h.changeSaved(saved => {
      saved[id] = {id, name: id, tabs: [tab(id)]};
    });
    const win = await h.sandbox.browser.windows.create({url: `https://example.com/${id}`});
    await h.sandbox.browser.sessions.setWindowValue(win.id, "context", id);
    const [native] = await h.sandbox.browser.tabs.query({windowId: win.id});
    await h.sandbox.browser.sessions.setTabValue(native.id, "node", tab(id));
    if (id === "private") h.windows.get(win.id).incognito = true;
  }
  await h.sandbox.browser.windows.create({url: "https://example.com/unnamed"});
  assert.deepEqual(await listed(), ["source", "destination", "future"]);
  assert.equal((await update(some)).ok, true);
  assert.deepEqual(await listed(), ["source"]);
});

test("all-context pairing permits an empty selection while selected-context access requires a choice", async () => {
  const h = await tool();
  const reader = h.host.client("Reader");
  await reader.pair();
  const {id: clientId} = (await h.api("status")).result.clients.find(item => item.state === "pending");
  const scopes = {allContexts: false, contextIds: [], notes: false, parked: false, write: false};
  assert.equal((await h.api("approve-pairing", {clientId, scopes})).code, "chooseContext");
  assert.equal((await reader.call("context.list")).error.code, "unauthorized");
  assert.equal((await h.api("approve-pairing", {clientId, scopes: {...scopes, allContexts: true}})).ok, true);
  assert.equal(h.storage["apiClients.v1"][clientId].scopes.allContexts, true);
  assert.equal((await reader.call("action.get", {actionId: "b".repeat(32)})).error.code, "not_found");
});

test("concurrent duplicate approvals and requests make exactly one state transition", async () => {
  const h = await tool();
  const id = await h.prepare(moveAll);
  const results = await Promise.all([h.approve(id), h.approve(id)]);
  assert.deepEqual(
    results.map(r => r.result?.state ?? r.code),
    ["succeeded", "cannotApprove"],
  );
  assert.equal(savedContexts(h.storage).destination.tabs.length, 3);

  await h.settings("set-policy", {enabled: true, policyId: null});
  const idempotencyKey = h.key();
  const back = [{type: "move", source: "destination", destination: "source", tabIds: ["docs"]}];
  const twice = await Promise.all([h.submit(back, {idempotencyKey}), h.submit(back, {idempotencyKey})]);
  assert.deepEqual(
    twice.map(r => r.result.state),
    ["succeeded", "succeeded"],
  );
  assert.equal(twice[0].result.actionId, twice[1].result.actionId);
  assert.equal(Object.keys(h.storage["apiActions.v1"]).length, 2);
  assert.deepEqual(
    savedContexts(h.storage).source.tabs.map(t => t.id),
    ["docs"],
  );
});

test("a request cannot approve itself, and a client that may only read cannot write", async () => {
  const h = await tool();
  assert.equal((await h.client.call("tab.close", {tabIds: ["parent"]})).error.code, "unknown_method");
  assert.equal((await h.submit(moveAll, {approved: true})).error.code, "invalid_params");
  assert.equal((await h.submit(moveAll, {state: "approved"})).error.code, "invalid_params");
  const reader = await h.paired("Reader", {...ALL, write: false});
  assert.equal((await h.submit(moveAll, {from: reader})).error.code, "forbidden");
  const id = await h.prepare(moveAll);
  assert.equal((await h.client.call("action.wait", {actionId: id, waitMs: 0})).result.state, "pending");
  assert.equal((await h.client.call("action.approve", {actionId: id})).error.code, "unknown_method");
  assert.equal(savedContexts(h.storage).source.tabs.length, 2);
});

test("event log retains approved action results across proposals without exposing credentials", async () => {
  const h = await tool();
  assert.deepEqual(await h.history(), []);
  const id = await h.prepare(moveAll);
  assert.equal((await h.history()).length, 0);
  await h.approve(id);
  const [approved] = await h.history();
  assert.equal(approved.state, "succeeded");
  assert.ok(approved.approvedAt);
  assert.equal(approved.client, "Agent");
  assert.equal(approved.operations[0].type, "move");
  assert.equal(approved.operations[0].context, "Hosting and previews");
  assert.equal(approved.operations[0].destination, "Documentation");
  assert.equal(approved.operations[0].tabs, 2);
  const next = await h.prepare([{type: "note", context: "destination", tabId: "docs", note: "new"}]);
  let history = await h.history();
  assert.equal(history.length, 1);
  assert.equal(history[0].id, id);
  assert.equal(history[0].completed, 1);
  assert.ok(history[0].finishedAt);
  h.advance(1000);
  await h.approve(next);
  history = await h.history();
  assert.deepEqual(
    Array.from(history, entry => entry.id),
    [next, id],
  );
  const json = JSON.stringify(history);
  assert.equal(json.includes(h.client.digest), false);
  assert.equal(json.includes(h.client.token), false);
  assert.equal(json.includes('"snapshots"'), false);
});

test("event log supports legacy receipts and preserves partial execution errors", async () => {
  const h = await tool({live: ["source"]});
  const digest = "d".repeat(64);
  h.storage["actionReceipts.v1"] = [
    {
      id: "legacy",
      digest,
      state: "succeeded",
      completed: 1,
      total: 1,
      startedAt: "2026-11-20T22:24:09.267Z",
      finishedAt: "2026-11-20T22:24:09.624Z",
    },
  ];
  const id = await h.prepare([
    {type: "note", context: "source", tabId: "parent", note: "first"},
    {type: "note", context: "source", tabId: "child", note: "second"},
  ]);
  h.failAfter(1);
  await h.approve(id);
  const history = await h.history();
  assert.equal(history[0].state, "failed");
  assert.equal(history[0].completed, 1);
  assert.equal(history[0].total, 2);
  assert.match(history[0].error, /partially completed/);
  assert.deepEqual(Object.values(h.storage["actionAnalytics.v1"]), [{"tab.note.set": 1}]);
  assert.equal(history[1].id, "legacy");
  assert.equal(history[1].operations.length, 0);
  assert.equal(history[1].approvedAt, undefined);
  assert.equal(JSON.stringify(history).includes(digest), false);
});

test("event log page can read history but cannot approve actions or change a tool's access", async () => {
  const h = await tool();
  const {id: extension, getURL} = h.firefox.browser.runtime;
  const id = await h.prepare(moveAll);
  const sender = {id: extension, url: getURL("events.html")};
  assert.equal((await h.send({actionSettings: "history"}, sender)).ok, true);
  assert.equal((await h.send({apiSettings: "approve-action", actionId: id}, sender)).ok, false);
  const widen = {apiSettings: "update-client", clientId: h.client.id, scopes: ALL, autoApprove: ["move"]};
  assert.equal((await h.send(widen, sender)).ok, false);
  assert.equal((await h.send({apiSettings: "revoke-client", clientId: h.client.id}, sender)).ok, false);
  assert.equal((await h.send({actionSettings: "set-policy", enabled: true}, sender)).ok, false);
  assert.equal(
    (await h.send({v: 1, method: "tab.close", params: {windowId: 1, tabIds: ["parent"]}}, sender)).ok,
    false,
  );
  assert.equal((await h.send({actionSettings: "history"}, {...sender, id: "other-extension"})).ok, false);
  assert.equal((await h.client.call("action.history")).error.code, "unknown_method");
  assert.equal(h.record(id).state, "pending");
  assert.deepEqual(h.storage["apiClients.v1"][h.client.id].autoApprove, []);
});

test("event log can read progress while action execution holds the mutation queue", async () => {
  const h = await tool();
  const id = await h.prepare(moveAll);
  let release;
  let started;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const running = new Promise(resolve => {
    started = resolve;
  });
  const originalSet = h.sandbox.browser.storage.local.set;
  h.sandbox.browser.storage.local.set = async values => {
    await originalSet(values);
    if (values["apiActions.v1"]?.[id]?.state === "running") {
      started();
      await gate;
    }
  };
  const execution = h.approve(id);
  await running;
  const read = h.history();
  const result = await Promise.race([read, new Promise(resolve => setImmediate(() => resolve("blocked")))]);
  release();
  await execution;
  assert.notEqual(result, "blocked");
  assert.equal(result[0].state, "running");
});

test("five-minute approval allows any client and retains one execution attempt per request", async () => {
  const h = await tool();
  await h.settings("approve-window", {scope: "all-clients"});
  const grant = structuredClone(h.storage["actionWindow.v1"]);
  const first = await h.submit(moveAll);
  assert.equal(first.result.state, "succeeded");
  assert.deepEqual(first.result.approval, {mode: "window", auto: true, expiresAt: grant.expiresAt});
  const [logged] = await h.history();
  assert.deepEqual([logged.approvalMode, logged.approvalScope], ["window", "all-clients"]);
  h.advance(60000);
  const other = await h.paired("Other");
  const idempotencyKey = h.key();
  const operations = [{type: "note", context: "destination", tabId: "docs", note: "Bulk edit"}];
  const noted = await h.submit(operations, {from: other, idempotencyKey});
  assert.equal(noted.result.state, "succeeded");
  assert.equal(noted.result.approval.expiresAt, grant.expiresAt);
  await h.changeSaved(({destination}) => {
    destination.tabs[0].note = "Edited since";
  });
  const again = await h.submit(operations, {from: other, idempotencyKey});
  assert.deepEqual([again.result.state, again.result.actionId], ["succeeded", noted.result.actionId]);
  assert.equal(savedContexts(h.storage).destination.tabs[0].note, "Edited since");
  assert.equal(h.storage["actionWindow.v1"].expiresAt, grant.expiresAt);
});

test("a global timed window can start before the first request and does not extend on repeated requests", async () => {
  const h = await tool();
  assert.equal((await h.settings("window-status")).result, null);
  assert.equal((await h.settings("approve-window", {scope: "all-clients"})).ok, true);
  const grant = structuredClone(h.storage["actionWindow.v1"]);
  assert.equal(grant.scope, "all-clients");
  assert.equal(grant.digest, undefined);
  assert.equal((await h.settings("window-status")).result.id, grant.id);
  assert.equal((await h.submit(moveAll)).result.state, "succeeded");
  h.advance(60000);
  assert.equal((await h.settings("approve-window", {scope: "all-clients"})).ok, false);
  assert.equal(h.storage["actionWindow.v1"].expiresAt, grant.expiresAt);
  await h.settings("revoke-window", {windowId: grant.id});
  const next = await h.prepare([{type: "note", context: "destination", tabId: "docs", note: "Requires approval"}]);
  assert.equal(h.record(next).state, "pending");
  assert.equal(savedContexts(h.storage).destination.tabs[0].note, "");
});

test("an all-client window expires even when no request has been submitted", async () => {
  const h = await tool();
  await h.settings("approve-window", {scope: "all-clients"});
  h.advance(5 * 60 * 1000);
  assert.equal((await h.settings("window-status")).result, null);
  const id = await h.prepare(moveAll);
  assert.equal(h.record(id).state, "pending");
  assert.equal(savedContexts(h.storage).source.tabs.length, 2);
});

test("a window for one client, which only protocol 2 had, approves nothing and cannot be started", async () => {
  const h = await tool();
  h.storage["actionWindow.v1"] = {id: "1".repeat(32), digest: h.client.digest, expiresAt: h.clock.now() + 300000};
  const id = await h.prepare(moveAll);
  assert.equal(h.record(id).state, "pending");
  await h.background.call("removeProtocol2Data");
  assert.equal(h.storage["actionWindow.v1"], undefined);
  assert.equal((await h.settings("window-status")).result, null);
  for (const params of [{}, {id}, {scope: "client", id}]) {
    assert.equal((await h.settings("approve-window", params)).code, "invalidWindowScope");
  }
  assert.equal(h.storage["actionWindow.v1"], undefined);
  assert.equal(h.record(id).state, "pending");
});

test("revocation ends automatic approval, and a waiting batch still needs its own approval", async () => {
  const h = await tool();
  const id = await h.prepare(moveAll);
  await h.settings("approve-window", {scope: "all-clients"});
  assert.equal(h.record(id).state, "pending", "a batch that was shown for approval is not run unseen");
  const grant = h.storage["actionWindow.v1"];
  assert.equal((await h.settings("revoke-window", {windowId: "0".repeat(32)})).code, "windowChanged");
  assert.equal((await h.settings("revoke-window", {windowId: grant.id})).ok, true);
  assert.equal(h.storage["actionWindow.v1"], undefined);
  const other = await h.paired("Other");
  const note = [{type: "note", context: "destination", tabId: "docs", note: "After the window"}];
  assert.equal((await h.submit(note, {from: other})).result.state, "pending");
  assert.equal(savedContexts(h.storage).source.tabs.length, 2);
});

test("automatic approval does not bypass a waiting batch's stale snapshot or grant read access", async () => {
  const h = await tool();
  const id = await h.prepare([{type: "note", context: "destination", tabId: "docs", note: "Bulk edit"}]);
  await h.settings("approve-window", {scope: "all-clients"});
  await h.changeSaved(({destination}) => {
    destination.tabs[0].note = "Changed externally";
  });
  assert.match((await h.approve(id)).error, /Tabs changed in "Documentation"/);
  assert.equal(savedContexts(h.storage).destination.tabs[0].note, "Changed externally");

  const some = {allContexts: false, contextIds: ["source"], notes: true, parked: true, write: true};
  const scoped = await h.paired("Scoped", some);
  const elsewhere = [{type: "note", context: "destination", tabId: "docs", note: "Out of scope"}];
  assert.equal((await h.submit(elsewhere, {from: scoped})).error.code, "not_found");
  assert.equal((await scoped.call("context.get", {context: "destination"})).error.code, "not_found");
  const reader = await h.paired("Reader", {...ALL, write: false});
  assert.equal((await h.submit(elsewhere, {from: reader})).error.code, "forbidden");
  assert.equal((await h.host.client("Stranger").call("context.list")).error.code, "unauthorized");
  assert.equal(savedContexts(h.storage).destination.tabs[0].note, "Changed externally");
});

test("expiry between batch steps preserves verified progress and stops remaining steps", async () => {
  const h = await tool({live: ["source"]});
  await h.settings("approve-window", {scope: "all-clients"});
  const original = h.sandbox.browser.sessions.setTabValue;
  let changed = false;
  h.sandbox.browser.sessions.setTabValue = async (...args) => {
    await original(...args);
    if (!changed) {
      changed = true;
      h.advance(5 * 60 * 1000);
    }
  };
  const {result} = await h.submit([
    {type: "note", context: "source", tabId: "parent", note: "First"},
    {type: "note", context: "source", tabId: "child", note: "Second"},
  ]);
  assert.equal(result.state, "failed");
  assert.equal(result.completed, 1);
  assert.match(result.error.message, /expired or was revoked/);
  assert.equal(savedContexts(h.storage).source.tabs[1].note, "");
});

test("revoke control stops remaining steps while the current operation finishes", async () => {
  const h = await tool({live: ["source"]});
  await h.settings("approve-window", {scope: "all-clients"});
  let release;
  let started;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const operationStarted = new Promise(resolve => {
    started = resolve;
  });
  const original = h.sandbox.browser.sessions.setTabValue;
  let blocked = false;
  h.sandbox.browser.sessions.setTabValue = async (...args) => {
    await original(...args);
    if (!blocked) {
      blocked = true;
      started();
      await gate;
    }
  };
  const execution = h.submit([
    {type: "note", context: "source", tabId: "parent", note: "First"},
    {type: "note", context: "source", tabId: "child", note: "Second"},
  ]);
  await operationStarted;
  const revoked = h.settings("revoke-window", {windowId: h.storage["actionWindow.v1"].id});
  release();
  const {result} = await execution;
  assert.equal(result.state, "failed");
  assert.equal(result.completed, 1);
  assert.equal((await revoked).ok, true);
  assert.equal(h.storage["actionWindow.v1"], undefined);
});

test("approval-free mode is disabled by default and applies to fresh clients and future contexts until switched off", async () => {
  const h = await tool();
  assert.equal((await h.settings("policy")).result.enabled, false);
  await h.settings("set-policy", {enabled: true, policyId: null});
  assert.equal((await h.settings("policy")).result.enabled, true);
  const moved = await h.submit(moveAll);
  assert.equal(moved.result.state, "succeeded");
  assert.equal(h.record(moved.result.actionId).approvalMode, "unrestricted");
  h.advance(24 * 60 * 60 * 1000);
  await h.changeSaved(saved => {
    saved.future = {id: "future", name: "Future context", tabs: [tab("future-tab")]};
  });
  const none = {allContexts: false, contextIds: ["source"], notes: false, parked: false, write: false};
  const fresh = await h.paired("Fresh", none);
  const note = [{type: "note", context: "Future context", tabId: "future-tab", note: "New client's edit"}];
  const next = await h.submit(note, {from: fresh});
  assert.equal(next.result.state, "succeeded");
  assert.deepEqual(next.result.approval.mode, "policy");
  assert.equal((await h.client.call("action.get", {actionId: next.result.actionId})).error.code, "not_found");
  assert.equal(savedContexts(h.storage).future.tabs[0].note, "New client's edit");
  await h.settings("set-policy", {enabled: false, policyId: h.storage["actionPolicy.v2"].id});
  assert.equal((await h.submit(note, {from: fresh})).error.code, "forbidden");
  assert.equal((await fresh.call("context.get", {context: "Future context"})).error.code, "not_found");
});

test("restoring approvals makes the next request wait, also after the mode is enabled again for others", async () => {
  const h = await tool();
  await h.settings("set-policy", {enabled: true, policyId: null});
  const oldPolicy = h.storage["actionPolicy.v2"].id;
  await h.settings("set-policy", {enabled: false, policyId: oldPolicy});
  const id = await h.prepare(moveAll);
  const disabledId = h.storage["actionPolicy.v2"].id;
  assert.equal((await h.settings("set-policy", {enabled: true, policyId: oldPolicy})).code, "policyChanged");
  assert.equal((await h.settings("policy")).result.enabled, false);
  await h.settings("set-policy", {enabled: true, policyId: disabledId});
  assert.equal(h.record(id).state, "pending", "a batch that was shown for approval is not run unseen");
  assert.equal(savedContexts(h.storage).source.tabs.length, 2);
  const other = await h.paired("Other");
  const note = [{type: "note", context: "destination", tabId: "docs", note: "Unasked"}];
  assert.equal((await h.submit(note, {from: other})).result.state, "succeeded");
});

test("switching approval-free mode on and off clears timed approval", async () => {
  const h = await tool();
  await h.settings("approve-window", {scope: "all-clients"});
  await h.settings("set-policy", {enabled: true, policyId: null});
  assert.equal(h.storage["actionWindow.v1"], undefined);
  const moved = await h.submit(moveAll);
  assert.equal(moved.result.state, "succeeded");
  assert.equal(h.record(moved.result.actionId).approvalMode, "unrestricted");
  await h.settings("set-policy", {enabled: false, policyId: h.storage["actionPolicy.v2"].id});
  const next = await h.submit([{type: "note", context: "destination", tabId: "docs", note: "Needs approval again"}]);
  assert.equal(next.result.state, "pending");
});

test("approval-free mode preserves snapshot checks, supported operations, and the boundaries of unpaired clients", async () => {
  // A batch runs as soon as it is submitted, so its tabs can change only between its steps.
  const live = await tool({live: ["source"]});
  await live.settings("set-policy", {enabled: true, policyId: null});
  const child = [...live.tabs.values()].find(item => item.metadata?.id === "child");
  const original = live.sandbox.browser.sessions.setTabValue;
  let closed = false;
  live.sandbox.browser.sessions.setTabValue = async (...args) => {
    await original(...args);
    if (closed) return;
    closed = true;
    await live.sandbox.browser.tabs.remove(child.id);
  };
  const {result} = await live.submit([
    {type: "note", context: "source", tabId: "parent", note: "First"},
    {type: "note", context: "source", tabId: "child", note: "Second"},
  ]);
  assert.deepEqual([result.state, result.completed], ["failed", 1]);
  assert.match(result.error.message, /Tabs changed during execution/);
  assert.equal(live.record(result.actionId).approvalMode, "unrestricted");

  const h = await tool();
  await h.settings("set-policy", {enabled: true, policyId: null});
  const open = [{type: "open", context: "source", url: "https://example.com"}];
  assert.equal((await h.submit(open)).error.code, "invalid_params");
  const stranger = h.host.client("Stranger", {write: true});
  assert.equal((await h.submit(moveAll, {from: stranger})).error.code, "unauthorized");
  assert.equal((await stranger.call("context.list")).error.code, "unauthorized");
  await stranger.pair();
  assert.equal((await h.submit(moveAll, {from: stranger})).error.code, "unauthorized", "its pairing still waits");
  assert.equal(savedContexts(h.storage).source.tabs.length, 2);
  assert.equal((await h.client.call("action.set-policy", {enabled: true})).error.code, "unknown_method");
});

test("restoring approvals during execution stops subsequent steps", async () => {
  const h = await tool({live: ["source"]});
  await h.settings("set-policy", {enabled: true, policyId: null});
  let release;
  let started;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const operationStarted = new Promise(resolve => {
    started = resolve;
  });
  const original = h.sandbox.browser.sessions.setTabValue;
  let blocked = false;
  h.sandbox.browser.sessions.setTabValue = async (...args) => {
    await original(...args);
    if (!blocked) {
      blocked = true;
      started();
      await gate;
    }
  };
  const execution = h.submit([
    {type: "note", context: "source", tabId: "parent", note: "First"},
    {type: "note", context: "source", tabId: "child", note: "Second"},
  ]);
  await operationStarted;
  const restored = h.settings("set-policy", {enabled: false, policyId: h.storage["actionPolicy.v2"].id});
  release();
  const {result} = await execution;
  assert.equal(result.state, "failed");
  assert.equal(result.completed, 1);
  assert.equal((await restored).ok, true);
  assert.equal((await h.settings("policy")).result.enabled, false);
  assert.equal(savedContexts(h.storage).source.tabs[1].note, "");
});

test("note access is explicit, scoped, and revocable", async () => {
  const note = "Private reference\nwork#22\nwork#99\nOther note text";
  const h = await tool({live: ["source", "destination"], sourceTabs: [tab("parent", null, {note})]});
  const some = {allContexts: false, contextIds: ["source"], notes: false, parked: false, write: false};
  const reader = await h.paired("Reader", some);
  const read = async () => (await reader.call("context.get", {context: "source"})).result.tabs[0];
  const update = scopes => h.api("update-client", {clientId: reader.id, scopes});
  assert.equal((await reader.call("context.list")).result.contexts.length, 1);
  assert.equal((await read()).note, undefined);
  assert.equal((await read()).workIssues, undefined);
  assert.equal((await h.api("status")).result.clients.find(item => item.id === reader.id).scopes.notes, false);
  assert.equal((await update({...some, notes: true})).ok, true);
  assert.equal((await reader.call("context.list")).result.contexts.length, 1);
  assert.equal((await read()).note, note);
  assert.deepEqual((await read()).workIssues, [22, 99]);
  await update(some);
  assert.equal((await read()).note, undefined);
  assert.equal((await read()).workIssues, undefined);
  assert.equal((await update({...some, notes: "true"})).code, "invalidScopes");
  assert.equal((await read()).note, undefined);
});

test("large note exports fail clearly before exceeding native message limits", async () => {
  const h = await tool({
    live: ["source"],
    sourceTabs: Array.from({length: 100}, (_, index) => tab(`tab-${index}`, null, {note: "n".repeat(10000)})),
  });
  const reply = await h.client.call("context.get", {context: "source"});
  assert.equal(reply.ok, false);
  assert.match(reply.error.message, /The reply is too large for the local connection\. Ask for less/);
  assert.ok(JSON.stringify(reply).length < 1000);
});

test("search closes a saved parent without opening its context and preserves its children", async () => {
  const h = harness({
    sourceTabs: [
      tab("root"),
      tab("parent", "root", {active: true}),
      tab("child", "parent", {note: "Preserve this", openedAt: 123}),
    ],
  });
  h.sandbox.params = {contextId: "source", windowId: null, tabIds: ["parent"]};
  const result = await vm.runInContext('dispatch({v: 1, method: "tab.close", params})', h.sandbox);
  assert.equal(result.closed, 1);
  assert.equal(h.windows.size, 0);
  const saved = savedContexts(h.storage).source.tabs;
  assert.deepEqual(
    saved.map(t => [t.id, t.parentId, t.active]),
    [
      ["root", null, true],
      ["child", "root", false],
    ],
  );
  assert.equal(saved[1].note, "Preserve this");
  assert.equal(saved[1].openedAt, 123);
});

test("search removes the final saved tab and keeps an empty context", async () => {
  const h = harness({sourceTabs: [tab("last")]});
  h.sandbox.params = {contextId: "source", windowId: null, tabIds: ["last"]};
  await vm.runInContext('dispatch({v: 1, method: "tab.close", params})', h.sandbox);
  assert.deepEqual(savedContexts(h.storage).source.tabs, []);
  assert.equal(h.windows.size, 0);
});

test("search resolves the current context window instead of using its stale window ID", async () => {
  const h = harness({live: ["source"], sourceTabs: [tab("last")]});
  h.sandbox.params = {contextId: "source", windowId: null, tabIds: ["last"]};
  const result = await vm.runInContext('dispatch({v: 1, method: "tab.close", params})', h.sandbox);
  assert.equal(result.closed, 1);
  assert.equal(h.tabs.size, 0);
  assert.deepEqual(
    savedContexts(h.storage).source.tabs.map(({id}) => id),
    ["last"],
    "the saved tabs stay (#212)",
  );
});

test("search can close a context that was parked after the search results loaded", async () => {
  const h = harness();
  h.sandbox.params = {contextId: "source", windowId: 999, tabIds: ["parent"]};
  const result = await vm.runInContext('dispatch({v: 1, method: "tab.close", params})', h.sandbox);
  assert.equal(result.closed, 1);
  assert.deepEqual(
    savedContexts(h.storage).source.tabs.map(t => [t.id, t.parentId]),
    [["child", null]],
  );
  assert.equal(h.windows.size, 0);
});

for (const {follow, parked, active, expected} of [
  {parked: false, active: "child", expected: "docs"},
  {follow: true, parked: false, active: "child", expected: "child"},
  {follow: true, parked: true, active: "other", expected: "parent"},
]) {
  test(`interactive move follows preference ${follow ?? "unset"} with active tab ${active}`, async () => {
    const h = harness({
      live: parked ? ["source"] : ["source", "destination"],
      sourceTabs: ["parent", "child", "other"].map(id => tab(id, null, {active: id === active})),
      destinationTabs: [tab("docs", null, {active: true})],
    });
    if (follow !== undefined) h.storage["followMovedTabs.v1"] = follow;
    const focused = [];
    h.sandbox.browser.windows.update = async (id, options) => {
      if (options.focused) focused.push(id);
    };
    const source = [...h.windows.values()].find(win => win.contextId === "source");
    h.sandbox.params = {windowId: source.id, contextId: "destination", tabIds: ["parent", "child"]};
    const result = await vm.runInContext('dispatch({v: 1, method: "tab.move", params})', h.sandbox);
    assert.equal(result.moved, 2);
    assert.deepEqual(focused, follow ? [result.windowId] : []);
    assert.equal(savedContexts(h.storage).destination.tabs.find(tab => tab.active).id, expected);
  });
}

test("permanent deletion checks the saved count and open windows and forgets empty contexts", async () => {
  const h = harness({live: ["source"], destinationTabs: []});
  h.storage["contextUsage.v1"] = {source: 10, destination: 20};
  const remove = (contextId, expectedTabs) => {
    h.sandbox.params = {contextId, expectedTabs};
    return vm.runInContext('dispatch({v: 1, method: "context.delete", params})', h.sandbox);
  };
  const drafts = ["note:context:destination", "archive:context:destination", "note:context:source", "name:tab:other"];
  vm.runInContext("removedDrafts = []; Drafts.remove = key => removedDrafts.push(key);", h.sandbox);
  await assert.rejects(remove("source", 2), /Park the context/);
  await assert.rejects(remove("destination", 1), /count changed/);
  assert.equal(h.sandbox.removedDrafts.length, 0);
  await remove("destination", 0);
  assert.deepEqual(
    drafts.map(key => h.sandbox.removedDrafts.includes(key)),
    [true, true, false, false],
    "a draft for a deleted context goes too",
  );
  assert.deepEqual(Object.keys(savedContexts(h.storage)), ["source"]);
  assert.deepEqual(h.storage["contextUsage.v1"], {source: 10});
  h.windows.set(99, {id: 99, type: "normal", contextId: "destination"});
  const restored = await vm.runInContext("openWindows()", h.sandbox);
  assert.equal(restored.find(win => win.id === 99).contextId, null);
});

test("read-only titles never repeat the stripped query string or fragment", async () => {
  const secret = "https://example.com/reset?token=SECRET#frag";
  const h = await tool({
    live: ["source"],
    sourceTabs: [
      tab("echo", null, {url: secret, title: "example.com/reset?token=SECRET#frag"}),
      tab("decoded", null, {url: "https://example.com/q?name=caf%C3%A9", title: "https://example.com/q?name=café"}),
      tab("untitled", null, {url: "https://example.com/doc?key=SECRET", title: ""}),
      tab("truncated", null, {url: "https://example.com/reset?token=SECRET", title: "example.com/reset?tok…"}),
      tab("fragment", null, {url: "https://example.com/app#access_token=SECRET", title: "App #access_token=SECRET"}),
      tab("normal", null, {url: "https://example.com/page?utm=1", title: "Normal page"}),
    ],
  });
  const reply = await h.client.call("context.get", {context: "source"});
  assert.equal(reply.ok, true, JSON.stringify(reply));
  const titles = Object.fromEntries(reply.result.tabs.map(item => [item.id, item.title]));
  assert.deepEqual(titles, {
    echo: "https://example.com/reset",
    decoded: "https://example.com/q",
    untitled: "https://example.com/doc",
    truncated: "https://example.com/reset",
    fragment: "https://example.com/app",
    normal: "Normal page",
  });
  assert.doesNotMatch(JSON.stringify(reply), /SECRET|caf/);
});

test("an unrelated local file tab no longer blocks a move, and clients never see it", async () => {
  const h = await tool({
    sourceTabs: [
      tab("parent", null, {active: true}),
      tab("child", "parent"),
      tab("local", null, {url: "file:///Users/me/salary-2025.pdf", title: "salary-2025.pdf"}),
    ],
  });
  const reply = await h.submit([
    {type: "move", source: "source", destination: "destination", tabIds: ["parent"], includeDescendants: true},
  ]);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.doesNotMatch(JSON.stringify(reply), /salary|file:/);
  const executed = await h.approve(reply.result.actionId);
  assert.equal(executed.result?.state, "succeeded", executed.error);
  assert.doesNotMatch(JSON.stringify(executed), /salary|file:/);
  assert.doesNotMatch(JSON.stringify(await h.client.call("context.get", {context: "source"})), /salary|file:/);
  assert.doesNotMatch(JSON.stringify(h.host.port.sent), /salary|file:/);
  assert.deepEqual(
    savedContexts(h.storage).source.tabs.map(tab => [tab.id, tab.url]),
    [["local", "file:///Users/me/salary-2025.pdf"]],
  );
});

test("closing a live parent shows its children under the nearest surviving ancestor and keeps their parent", async () => {
  const h = harness({
    live: ["source"],
    sourceTabs: [
      tab("root", null, {active: true}),
      tab("parent", "root"),
      tab("child", "parent"),
      tab("leaf", "child"),
    ],
  });
  const source = [...h.windows.values()].find(win => win.contextId === "source");
  h.sandbox.params = {windowId: source.id, tabIds: ["parent"]};
  const result = await vm.runInContext('dispatch({v: 1, method: "tab.close", params})', h.sandbox);
  assert.equal(result.closed, 1);
  h.sandbox.params = {windowId: source.id};
  const rows = await vm.runInContext('dispatch({v: 1, method: "tree.get", params})', h.sandbox);
  assert.deepEqual(
    rows.map(row => [row.id, row.parentId]),
    [
      ["root", null],
      ["child", "root"],
      ["leaf", "child"],
    ],
  );
  const child = [...h.tabs.values()].find(t => t.metadata.id === "child");
  assert.equal(child.metadata.parentId, "parent", "the child rejoins its parent if Firefox reopens it");
});

test("a closed live branch can be undone into its original position and parents", async () => {
  const h = harness({
    live: ["source"],
    sourceTabs: [
      tab("root", null, {active: true}),
      tab("parent", "root"),
      tab("child", "parent"),
      tab("after", "root"),
    ],
  });
  const source = [...h.windows.values()].find(win => win.contextId === "source");
  h.sandbox.params = {windowId: source.id, tabIds: ["parent"], includeDescendants: true};
  assert.equal((await vm.runInContext('dispatch({v: 1, method: "tab.close", params})', h.sandbox)).closed, 2);
  const restored = await vm.runInContext('dispatch({v: 1, method: "branch.undo"})', h.sandbox);
  assert.equal(restored.restored, 2);
  const nodes = [...h.tabs.values()].sort((a, b) => a.index - b.index).map(t => [t.metadata.id, t.metadata.parentId]);
  assert.deepEqual(nodes, [
    ["root", null],
    ["parent", "root"],
    ["child", "parent"],
    ["after", "root"],
  ]);
});

test("read-only export attaches web tabs under a hidden page to the nearest exported ancestor", async () => {
  const h = await tool({
    live: ["source"],
    sourceTabs: [tab("parent"), tab("local", "parent", {url: "about:blank"}), tab("child", "local")],
  });
  const context = (await h.client.call("context.get", {context: "source"})).result;
  assert.deepEqual(
    context.tabs.map(t => [t.id, t.parentId]),
    [
      ["parent", null],
      ["child", "parent"],
    ],
  );
});

test("contextTabTree reads open contexts from their window and parked contexts from saved tabs", async () => {
  const h = harness({live: ["source"]});
  const source = [...h.windows.values()].find(win => win.contextId === "source");
  const open = await vm.runInContext('contextTabTree({contextId: "source", windowId: 999})', h.sandbox);
  assert.equal(open.windowId, source.id);
  assert.equal(open.context.name, "Hosting and previews");
  assert.deepEqual(
    open.tabs.map(t => [t.id, t.parentId, typeof t.tabId]),
    [
      ["parent", null, "number"],
      ["child", "parent", "number"],
    ],
  );
  const parked = await vm.runInContext('contextTabTree({contextId: "destination"})', h.sandbox);
  assert.equal(parked.windowId, null);
  assert.equal(parked.tabs, parked.items.destination.tabs);
  const unnamed = await h.sandbox.browser.windows.create({url: "https://example.com/loose"});
  h.sandbox.unnamed = unnamed.id;
  const loose = await vm.runInContext("contextTabTree({windowId: unnamed}, false)", h.sandbox);
  assert.equal(loose.context, null);
  assert.equal(loose.windowId, unnamed.id);
  assert.equal(loose.tabs[0].url, "https://example.com/loose");
  assert.equal(h.writes(), 0);
  await assert.rejects(vm.runInContext('contextTabTree({contextId: "missing"})', h.sandbox), /Context not found/);
});

test("tab notes read and write through the open window or the parked context", async () => {
  const h = harness({live: ["source"]});
  const note = (contextId, tabId, text) => {
    h.sandbox.params = {contextId, tabId, ...(text === undefined ? {} : {note: text})};
    return vm.runInContext(
      `dispatch({v: 1, method: "tab.note.${text === undefined ? "get" : "set"}", params})`,
      h.sandbox,
    );
  };
  assert.equal((await note("source", "parent")).note, "Keep me");
  await note("source", "child", "Live note");
  assert.equal([...h.tabs.values()].find(t => t.metadata.id === "child").metadata.note, "Live note");
  assert.equal(savedContexts(h.storage).source.tabs[1].note, "");
  await note("destination", "docs", "Parked note");
  assert.equal(savedContexts(h.storage).destination.tabs[0].note, "Parked note");
  assert.equal((await note("destination", "docs")).note, "Parked note");
  await assert.rejects(note("destination", "missing"), /no longer exists/);
});

test("contextTabTree rejects a request with neither a context ID nor a window ID", async () => {
  const h = harness();
  await assert.rejects(vm.runInContext("contextTabTree({windowId: null})", h.sandbox), /context ID or a window ID/);
});

test("a batch plans and runs in contexts whose IDs are names that every object has", async () => {
  const names = Object.getOwnPropertyNames(Object.prototype);
  const saved = (h, id) => Object.getOwnPropertyDescriptor(savedContexts(h.storage), id).value;
  for (const [index, source] of names.entries()) {
    const destination = names[(index + 1) % names.length];
    for (const live of [[], [source], [source, destination]]) {
      const what = `${source} to ${destination}, open: ${live}`;
      const h = await tool({live, ids: {source, destination}});
      // A note, a move of the whole branch, a new context that gets a tab back, and a close.
      const id = await h.prepare([
        {type: "note", context: "Hosting and previews", note: "Written by a tool"},
        {type: "move", source: "Hosting and previews", destination: "Documentation", all: true},
        {type: "create", name: "Made here"},
        {type: "move", source: "Documentation", destination: "Made here", tabIds: ["docs"]},
        {type: "close", context: "Documentation", tabIds: ["child"]},
      ]);
      const record = h.record(id);
      assert.deepEqual(
        record.steps
          .flatMap(({operation}) => [operation.contextId, operation.destinationId])
          .filter(one => names.includes(one)),
        [source, source, destination, destination, destination],
        what,
      );
      const result = await h.approve(id);
      assert.equal(result.result?.state, "succeeded", `${what}: ${JSON.stringify(result)}`);
      await h.background.idle();
      assert.deepEqual([saved(h, source).note, saved(h, source).tabs], ["Written by a tool", []], what);
      assert.deepEqual(
        saved(h, destination).tabs.map(node => [node.id, node.parentId, node.note]),
        [["parent", null, "Keep me"]],
        what,
      );
      const made = Object.values(savedContexts(h.storage)).find(item => item.name === "Made here");
      assert.deepEqual(
        made.tabs.map(node => node.id),
        ["docs"],
        what,
      );
      assert.deepEqual(Object.keys(savedContexts(h.storage)), [source, destination, made.id], what);
    }
  }
});
