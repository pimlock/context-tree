"use strict";

// All contexts in a file (contexts-file.js, save-contexts.js): what is in it, that it comes back whole, and what a file
// that is damaged or made up can't do.

const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {test} = require("node:test");
const {createFirefox, loadBackground, settle, tab, savedContexts, storesContexts} = require("./helpers/firefox");
const {connectHost} = require("./helpers/native");

const FIXTURE = readFileSync(join(__dirname, "fixtures", "contexts-file-v1.json"), "utf8");
const INDEX = "contextIndex.v1";
const isContextKey = key => key.startsWith("context.v1.");
const ARCHIVE = "archivedContexts.v1";
const USAGE = "contextUsage.v1";

async function setup({contexts = {}, archive = {}, usage = {}, live = [], containers = [], ...options} = {}) {
  const firefox = createFirefox({
    contexts,
    live,
    storage: {[ARCHIVE]: archive, [USAGE]: usage},
    enforceContainers: true,
    ...options,
  });
  for (const {id, ...details} of containers) firefox.identities.push({...details, cookieStoreId: id});
  const h = loadBackground(firefox);
  await h.idle();
  const ok = async (method, params) => {
    const reply = await h.request(method, params);
    assert.equal(reply.ok, true, reply.error);
    return reply.result;
  };
  const stored = key => Object.values(structuredClone(firefox.storage[key] ?? {}));
  const saved = () => structuredClone(savedContexts(firefox.storage));
  return {
    firefox,
    h,
    ok,
    saved,
    save: () => ok("contexts-file.create"),
    read: text => ok("contexts-file.read", {text}),
    // Loads what is ticked at first, or everything.
    async load(text, {all = false, ...params} = {}) {
      const {contexts: rows, archive: archived} = await ok("contexts-file.read", {text});
      const ticked = list => list.flatMap(({here}, index) => (here && !all ? [] : [index]));
      return ok("contexts-file.load", {text, contexts: ticked(rows), archive: ticked(archived), ...params});
    },
    contexts: () => Object.values(saved()),
    archive: () => stored(ARCHIVE),
    context: name => Object.values(saved()).find(context => context.name === name),
  };
}

const fileOf = (contexts, more = {}) =>
  JSON.stringify({format: "context-tree-contexts", version: 1, contexts, ...more});
const page = (id, more = {}) => ({id, title: `Page ${id}`, url: `https://example.com/${id}`, ...more});
const withoutDate = text => ({...JSON.parse(text), savedAt: undefined});

const TRIP = {
  id: "trip",
  name: "Trip",
  note: "Spain",
  savedAt: "2026-05-01T10:00:00.000Z",
  window: {name: "secret-window-name", savedAt: "2026-05-01T10:00:00.000Z"},
  groups: [
    {id: 1797904000000001, title: "Flights", color: "cyan", collapsed: true, note: "soon"},
    {id: 1797904000000002, title: "", color: "red", collapsed: false, note: ""},
  ],
  tabs: [
    tab("t0", null, {pinned: true, openedAt: 1770000000000}),
    tab("t1", null, {label: "Hotels", title: "Hotels", pageTitle: "Cheap hotels", note: "book soon", folded: true}),
    tab("t2", "t1", {active: true, lastUsedAt: 1770000500000, autoSaved: true, cookieStoreId: "firefox-container-3"}),
    tab("t3", null, {groupId: 1797904000000001}),
    tab("t4", "t3", {groupId: 1797904000000001}),
    tab("t5", null, {url: "moz-extension://test/group.html#Reading%20list", title: "Reading list"}),
    tab("t6", null, {url: "file:///home/me/a.pdf", title: "a.pdf"}),
    tab("t7", null, {title: "https://example.com/t7", cookieStoreId: "firefox-container-99"}),
    tab("t8", null, {groupId: 1797904000000002}),
  ],
};
const WORK = [{id: "firefox-container-3", name: "Work", color: "blue", icon: "briefcase"}];
const OLD = {id: "old", name: "Old", note: "done", archivedAt: 1760000000000, tabs: [tab("o1")]};

test("the file has every context and the archive, and nothing else of the add-on", async () => {
  const s = await setup({
    contexts: {
      trip: TRIP,
      work: {id: "work", name: "Work", tabs: [tab("w1")]},
      none: {id: "none", name: "None", tabs: []},
    },
    archive: {old: OLD},
    usage: {trip: 1770000600000},
    live: ["work"],
    containers: WORK,
  });
  Object.assign(s.firefox.storage, {
    "apiClients.v1": {c1: {name: "Agent", digest: "secret-digest"}},
    "sidebarDensity.v1": "compact",
    "pageSecret.v1": "secret-page",
  });
  s.firefox.openWindow([{url: "https://example.com/unnamed", title: "Unnamed", active: true}]);
  const saved = await s.save();
  assert.match(saved.name, /^context-tree-\d{4}-\d\d-\d\d\.json$/);
  assert.deepEqual([saved.contexts, saved.archived, saved.tabs, saved.problems.count], [3, 1, 11, 0]);
  assert.doesNotMatch(saved.text, /unnamed|secret|Agent|compact|autoSaved|firefox-container|moz-extension|"trip"|"t1"/);
  const file = JSON.parse(saved.text);
  assert.deepEqual([file.format, file.version], ["context-tree-contexts", 1]);
  assert.deepEqual(file.containers, [{id: 1, name: "Work", color: "blue", icon: "briefcase"}]);
  assert.deepEqual(
    file.contexts.map(({name}) => name),
    ["None", "Trip", "Work"],
  );
  assert.deepEqual(file.contexts[0].tabs, []);
  const {tabs, ...trip} = file.contexts[1];
  assert.deepEqual(trip, {
    name: "Trip",
    note: "Spain",
    savedAt: "2026-05-01T10:00:00.000Z",
    lastUsedAt: new Date(1770000600000).toISOString(),
    groups: [
      {id: 1, name: "Flights", color: "cyan", collapsed: true, note: "soon"},
      {id: 2, name: "", color: "red"},
    ],
  });
  assert.deepEqual(tabs[0], {
    id: 1,
    title: "t0",
    url: "https://example.com/t0",
    pinned: true,
    openedAt: new Date(1770000000000).toISOString(),
  });
  assert.deepEqual(tabs[1], {
    id: 2,
    title: "Cheap hotels",
    name: "Hotels",
    url: "https://example.com/t1",
    note: "book soon",
    collapsed: true,
  });
  assert.deepEqual([tabs[2].parent, tabs[2].container, tabs[2].selected], [2, 1, true]);
  assert.deepEqual([tabs[4].parent, tabs[4].group], [4, 1]);
  assert.equal(tabs[5].url, "context-tree:/group.html#Reading%20list");
  assert.deepEqual(tabs[7], {id: 8, url: "https://example.com/t7"}, "no title that is only the address");
  assert.deepEqual(file.archive[0].archivedAt, new Date(1760000000000).toISOString());
});

test("the times of names, notes and groups are not in the file, and it makes no difference to what is here (#488)", async () => {
  const s = await setup({contexts: {trip: TRIP}});
  const before = await s.save();
  await s.h.request("tab.note.set", {contextId: "trip", tabId: "t3", note: "x"});
  await s.h.request("tab.note.set", {contextId: "trip", tabId: "t3", note: ""});
  assert.ok(s.context("Trip").tabs.find(({id}) => id === "t3").editedAt.note);
  const {text} = await s.save();
  assert.doesNotMatch(text, /editedAt|titledAt|timesSince/);
  assert.deepEqual(withoutDate(text).contexts[0].tabs, withoutDate(before.text).contexts[0].tabs);
  assert.ok((await s.read(before.text)).contexts[0].here, "it is told to be here already");
});

test("an open context is saved as its window is at that moment", async () => {
  const s = await setup({
    contexts: {work: {id: "work", name: "Work", tabs: [tab("w1", null, {active: true})]}},
    live: ["work"],
  });
  const [windowId] = s.firefox.windows.keys();
  await s.firefox.browser.tabs.create({windowId, url: "https://example.com/new", title: "New page"});
  const file = JSON.parse((await s.save()).text);
  assert.deepEqual(
    file.contexts[0].tabs.map(({url}) => url),
    ["https://example.com/w1", "https://example.com/new"],
  );
});

test("a file loads into an empty profile, and saved again it is the same", async () => {
  const s = await setup({contexts: {trip: TRIP}, archive: {old: OLD}, usage: {trip: 1770000600000}, containers: WORK});
  const {text} = await s.save();
  const other = await setup();
  const before = await other.read(text);
  assert.deepEqual(before.containers, ["Work"]);
  assert.deepEqual(before.contexts, [{name: "Trip", tabs: 9, missing: {0: 1}}]);
  const loaded = await other.load(text, {createContainers: true});
  assert.deepEqual([loaded.contexts, loaded.archived, loaded.tabs], [1, 1, 10]);
  assert.equal(other.firefox.windows.size, 0, "nothing opens");
  assert.deepEqual(withoutDate((await other.save()).text), withoutDate(text));
  const [trip] = other.contexts();
  assert.notEqual(trip.id, "trip");
  assert.ok(trip.tabs.every(node => !TRIP.tabs.some(({id}) => id === node.id)));
  assert.ok(trip.groups.every(({id}) => !TRIP.groups.some(group => group.id === id)));
});

test("a loaded context opens with its tree, groups, containers and names", async () => {
  const s = await setup();
  await s.load(FIXTURE, {createContainers: true});
  const context = s.context("Lisbon in May ✈️");
  const {windowId} = await s.ok("context.open", {contextId: context.id});
  await s.h.idle();
  const tree = await s.ok("tree.get", {windowId});
  assert.deepEqual(
    // The simulated page of the pinned tab has not loaded.
    tree.map(({title, pinned, parentId}) => [pinned || title, tree.findIndex(({id}) => id === parentId)]),
    [
      [true, -1],
      ["Guide", -1],
      ["מוזיאון האריחים", 1],
      ["https://example.com/not-loaded-yet", 2],
      ["Morning flight", -1],
      ["Seats", 4],
      ["Reading list", -1],
      ["tickets.pdf", 6],
    ],
  );
  assert.equal(tree[2].cookieStoreId, s.firefox.identities[0].cookieStoreId);
  const [group] = await s.ok("group.list", {windowId});
  assert.deepEqual(
    [group.title, group.color, group.collapsed, group.note],
    ["Flights", "orange", true, "Book before Friday"],
  );
  const urls = s.firefox.windowTabs(windowId).map(({url}) => url);
  assert.equal(urls[6], "moz-extension://test/group.html#Reading%20list");
  assert.match(urls[7], /^moz-extension:\/\/test\/placeholder\.html#url=file/);
});

// Version 1 has to load in every later version. Don't change the file; add another one for a new version.
test("the example file of version 1 loads whole", async () => {
  const s = await setup();
  const {contexts, archive, problems, savedAt} = await s.read(FIXTURE);
  assert.equal(savedAt, "2026-08-01T09:30:00.000Z");
  assert.deepEqual(problems, {count: 0, list: []});
  assert.deepEqual(contexts, [
    {name: "Empty for now", tabs: 0},
    {name: "Lisbon in May ✈️", tabs: 8, missing: {0: 1}},
  ]);
  assert.deepEqual(archive, [{name: "Flat hunt", tabs: 1}]);
  await s.load(FIXTURE, {createContainers: true});
  const again = withoutDate((await s.save()).text);
  assert.deepEqual({...again, savedBy: undefined}, {...withoutDate(FIXTURE), savedBy: undefined});
});

test("fields that this version doesn't know are ignored", async () => {
  const file = JSON.parse(FIXTURE);
  const extend = value => {
    if (Array.isArray(value)) return value.map(extend);
    if (!value || typeof value !== "object") return value;
    return {...Object.fromEntries(Object.entries(value).map(([key, item]) => [key, extend(item)])), later: {a: [1]}};
  };
  const s = await setup();
  const text = JSON.stringify({...extend(file), settings: {density: "compact"}, clients: [{name: "Agent"}]});
  const before = Object.keys(s.firefox.storage);
  await s.load(text, {createContainers: true});
  assert.doesNotMatch(JSON.stringify(s.firefox.storage), /later|density|Agent/);
  assert.deepEqual(
    Object.keys(s.firefox.storage).filter(key => !before.includes(key) && !isContextKey(key)),
    [],
    "nothing but the loaded contexts, each under its key",
  );
});

test("what is here unchanged is told, and loading it all the same adds a second one", async () => {
  const s = await setup({contexts: {trip: TRIP}, archive: {old: OLD}, containers: WORK});
  const {text} = await s.save();
  let file = await s.read(text);
  assert.deepEqual([file.contexts[0].here, file.archive[0].here], ["contexts", "archive"]);
  // Only viewed since, and the palette opened Settings there.
  await s.h.changeSaved(({trip}) => {
    trip.tabs[3].lastUsedAt = 1780000000000;
    trip.tabs.push(tab("set", null, {url: "moz-extension://test/options.html#save-contexts"}));
  });
  assert.equal((await s.read(text)).contexts[0].here, "contexts");
  await s.h.changeSaved(({trip}) => {
    trip.tabs[3].note = "changed";
  });
  file = await s.read(text);
  assert.deepEqual([file.contexts[0].here, file.contexts[0].newName], [undefined, "Trip (2)"]);

  const before = s.saved().trip;
  await s.load(text);
  assert.deepEqual(
    s.contexts().map(({name}) => name),
    ["Trip", "Trip (2)"],
  );
  assert.deepEqual(s.saved().trip, before);
  assert.equal(s.archive().length, 1, "it was here already");
  assert.equal((await s.read(text)).contexts[0].here, "contexts", "as Trip (2)");
  await s.load(text, {all: true});
  assert.deepEqual(
    s.contexts().map(({name}) => name),
    ["Trip", "Trip (2)", "Trip (3)"],
  );
  assert.deepEqual(
    s.archive().map(({name}) => name),
    ["Old", "Old"],
    "the archive can have a name twice",
  );
});

test("a context that was archived or restored since is still told to be here", async () => {
  const s = await setup({contexts: {trip: TRIP}, archive: {old: OLD}, containers: WORK});
  const {text} = await s.save();
  await s.ok("context.archive", {contextId: "trip"});
  await s.ok("archive.restore", {contextId: "old"});
  const {contexts, archive} = await s.read(text);
  assert.deepEqual([contexts[0].here, archive[0].here], ["archive", "contexts"]);
});

test("names that look the same get a number, also within the file", async () => {
  const s = await setup({contexts: {trip: TRIP}, containers: WORK});
  await s.load(
    fileOf([
      {name: "TRIP\u200b", tabs: [page(1)]},
      {name: "New", tabs: []},
      {name: " new ", tabs: []},
    ]),
  );
  assert.deepEqual(
    s.contexts().map(({name}) => name),
    ["Trip", "TRIP\u200b (2)", "New", "new (2)"],
  );
});

test("containers: matched by name, color and icon, also twins; missing ones are made only when asked", async () => {
  const twins = [
    {id: "firefox-container-3", name: "Work", color: "blue", icon: "briefcase"},
    {id: "firefox-container-4", name: "Work", color: "blue", icon: "briefcase"},
  ];
  const tabs = [tab("a", null, {cookieStoreId: "firefox-container-4"}), tab("b")];
  const s = await setup({contexts: {w: {id: "w", name: "W", tabs}}, containers: twins});
  const {text} = await s.save();
  await s.load(text, {all: true});
  assert.equal(s.context("W (2)").tabs[0].cookieStoreId, "firefox-container-4", "the second of the two");

  const other = await setup({containers: [{...twins[0], color: "red"}]});
  assert.deepEqual((await other.read(text)).contexts[0].missing, {1: 1});
  await other.load(text);
  assert.equal(other.firefox.identities.length, 1);
  assert.equal(other.context("W").tabs[0].cookieStoreId, "firefox-default");
});

test("if a container can't be made, nothing is loaded and the others go again", async () => {
  const s = await setup();
  const {create} = s.firefox.browser.contextualIdentities;
  s.firefox.browser.contextualIdentities.create = async details => {
    if (details.color === "nocolor") throw new Error("Invalid color");
    return create(details);
  };
  const containers = [
    {id: 1, name: "Good", color: "blue", icon: "pet"},
    {id: 2, name: "Bad", color: "nocolor", icon: "pet"},
  ];
  const text = fileOf([{name: "A", tabs: [page(1, {container: 1}), page(2, {container: 2})]}], {containers});
  const reply = await s.h.request("contexts-file.load", {text, contexts: [0], archive: [], createContainers: true});
  assert.deepEqual([reply.code, reply.params], ["fileContainer", ["Bad"]]);
  assert.deepEqual([s.contexts(), s.firefox.identities.length], [[], 0]);
});

test("loading is one write: if it fails, nothing changed", async () => {
  const s = await setup({contexts: {trip: TRIP}, archive: {old: OLD}});
  const before = structuredClone(s.firefox.storage);
  const writes = [];
  s.firefox.fault.storageSet = values => {
    writes.push(Object.keys(values));
    if (storesContexts(values)) throw new Error("The disk is full");
  };
  const params = {text: FIXTURE, contexts: [0, 1], archive: [0], createContainers: true};
  const reply = await s.h.request("contexts-file.load", params);
  assert.match(reply.error, /disk is full/);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].filter(isContextKey).length, 2, "each loaded context has its key");
  assert.deepEqual(writes[0].filter(key => !isContextKey(key)).sort(), [ARCHIVE, USAGE, INDEX].sort());
  assert.deepEqual(structuredClone(s.firefox.storage), before);
  assert.equal(s.firefox.identities.length, 0);
});

test("only what is ticked is loaded, and nothing at all is an error", async () => {
  const s = await setup();
  await s.ok("contexts-file.load", {text: FIXTURE, contexts: [0], archive: []});
  assert.deepEqual([s.contexts().map(({name}) => name), s.archive()], [["Empty for now"], []]);
  for (const params of [{}, {contexts: [], archive: []}, {contexts: [7]}, {contexts: ["0"]}, {contexts: 1}]) {
    const reply = await s.h.request("contexts-file.load", {text: FIXTURE, ...params});
    assert.equal(reply.code, "fileNothingChosen");
  }
});

test("undo takes away exactly what was loaded", async () => {
  const s = await setup({contexts: {trip: TRIP}, archive: {old: OLD}, usage: {trip: 5}, containers: WORK});
  const before = structuredClone(s.firefox.storage);
  const savedBefore = s.saved();
  const {undo} = await s.load(FIXTURE, {createContainers: true});
  assert.equal(s.firefox.identities.length, 2);
  assert.deepEqual(await s.ok("contexts-file.undo", undo), {containersKept: 0});
  assert.deepEqual(s.saved(), savedBefore);
  assert.deepEqual(Object.keys(s.firefox.storage).filter(isContextKey), Object.keys(before).filter(isContextKey));
  for (const key of [ARCHIVE, USAGE]) assert.deepEqual(structuredClone(s.firefox.storage[key]), before[key]);
  assert.deepEqual(
    s.firefox.identities.map(({name}) => name),
    ["Work"],
  );
  const again = await s.h.request("contexts-file.undo", undo);
  assert.equal(again.code, "fileUndoGone", "they are gone already");
});

test("undo is refused once something of it was changed, opened or moved, and changes nothing", async () => {
  const changes = {
    note: (s, id) => s.ok("context.note.set", {contextId: id, note: "mine"}),
    name: (s, id) => s.ok("context.rename", {contextId: id, name: "Mine"}),
    opened: (s, id) => s.ok("context.open", {contextId: id}),
    archived: (s, id) => s.ok("context.archive", {contextId: id}),
    deleted: (s, id) => s.ok("context.delete", {contextId: id, expectedTabs: 8}),
  };
  for (const [change, apply] of Object.entries(changes)) {
    const s = await setup();
    const {undo} = await s.load(FIXTURE);
    await apply(s, s.context("Lisbon in May ✈️").id);
    await s.h.idle();
    const before = s.saved();
    const reply = await s.h.request("contexts-file.undo", undo);
    assert.match(reply.code ?? "", /^fileUndo(Changed|Gone)$/, change);
    assert.deepEqual(s.saved(), before, change);
  }
});

test("undo keeps a container that is used since", async () => {
  const s = await setup();
  const {undo} = await s.load(FIXTURE, {createContainers: true});
  const [{cookieStoreId}] = s.firefox.identities;
  s.firefox.openWindow([{url: "https://example.com/login", active: true, cookieStoreId}]);
  assert.deepEqual(await s.ok("contexts-file.undo", undo), {containersKept: 1});
  assert.equal(s.firefox.identities.length, 1);
  assert.deepEqual(s.contexts(), []);
});

test("a file that is something else, damaged, too new or too large says so and changes nothing", async () => {
  const s = await setup({contexts: {trip: TRIP}});
  const before = structuredClone(s.firefox.storage);
  const tabs = Array.from({length: 50001}, (_, index) => ({id: index + 1, url: "https://a.b/"}));
  const files = {
    fileNotContexts: ["", "hello", "{}", "[]", "null", "7", '{"format":"other","version":1}', '{"tabs":[]}'],
    fileDamaged: [
      FIXTURE.slice(0, 900),
      FIXTURE.replace('"contexts": [', '"contexts": {'),
      JSON.stringify({format: "context-tree-contexts", contexts: []}),
      fileOf([], {version: "1"}),
      fileOf([], {version: 0}),
      fileOf([], {version: 1.5}),
      fileOf(undefined),
      fileOf({}),
      fileOf([], {archive: "x"}),
    ],
    fileTooNew: [fileOf([], {version: 2}), fileOf("else", {version: 99})],
    fileTooLarge: [fileOf([{name: "A", tabs}]), fileOf(Array.from({length: 5001}, () => ({name: "A", tabs: []})))],
  };
  for (const [code, texts] of Object.entries(files)) {
    for (const text of texts) {
      const label = `${code}: ${text.slice(0, 80)}`;
      for (const method of ["contexts-file.read", "contexts-file.load"]) {
        const reply = await s.h.request(method, {text, contexts: [0], archive: []});
        assert.equal(reply.code, code, label);
      }
    }
  }
  assert.equal((await s.h.request("contexts-file.read", {text: 7})).code, "fileNotContexts");
  assert.deepEqual(structuredClone(s.firefox.storage), before);
});

test("saving tells when the file is too large to be loaded again, or lacks a tab then", async () => {
  const many = Array.from({length: 50001}, (_, index) => tab(`m${index}`));
  const large = await setup({contexts: {m: {id: "m", name: "Many", tabs: many}}});
  assert.equal((await large.save()).isTooLarge, true);
  const long = tab("long", null, {url: `data:text/plain,${"x".repeat(2000001)}`, title: "Long"});
  const s = await setup({contexts: {l: {id: "l", name: "Long ones", tabs: [tab("a"), long]}}});
  const saved = await s.save();
  assert.equal(saved.isTooLarge, false);
  assert.deepEqual(saved.problems.list, [{kind: "long", title: "Long", context: "Long ones"}]);
});

test("tabs that can't be loaded are named with the reason, and their child tabs move up", async () => {
  const s = await setup();
  const text = fileOf([
    {
      name: "Mixed",
      groups: [{id: 1, name: "G", color: "blue"}, {id: "x"}],
      tabs: [
        page(1),
        page(2, {parent: 1, url: "javascript:alert(1)", title: "Script"}),
        page(3, {parent: 2}),
        page(4, {url: "no address"}),
        {id: 5, title: "No address"},
        page(6, {note: "x".repeat(10001)}),
        page(7, {pinned: "yes"}),
        page(1, {title: "Same number"}),
        "tab",
        page(8, {url: " JavaScript:alert(1)"}),
        page(9, {url: "context-tree:"}),
        page(10, {group: 1}),
      ],
    },
    {name: "", tabs: [page(1)]},
    {name: "No tabs"},
    null,
  ]);
  const {contexts, problems} = await s.read(text);
  assert.deepEqual(contexts, [{name: "Mixed", tabs: 3}]);
  assert.deepEqual(problems.list, [
    {kind: "group", context: "Mixed"},
    {kind: "address", title: "Script", context: "Mixed"},
    {kind: "address", title: "Page 4", context: "Mixed"},
    {kind: "damaged", title: "No address", context: "Mixed"},
    {kind: "long", title: "Page 6", context: "Mixed"},
    {kind: "damaged", title: "Page 7", context: "Mixed"},
    {kind: "damaged", title: "Same number", context: "Mixed"},
    {kind: "damaged", title: "", context: "Mixed"},
    {kind: "address", title: "Page 8", context: "Mixed"},
    {kind: "address", title: "Page 9", context: "Mixed"},
    {kind: "context", context: ""},
    {kind: "context", context: "No tabs"},
    {kind: "context", context: ""},
  ]);
  assert.equal(problems.count, 13);
  const loaded = await s.load(text);
  assert.equal(loaded.problems.count, 13);
  const {tabs} = s.context("Mixed");
  assert.deepEqual(
    tabs.map(({title, parentId}) => [title, tabs.findIndex(({id}) => id === parentId)]),
    [
      ["Page 1", -1],
      ["Page 3", 0],
      ["Page 10", -1],
    ],
  );
});

test("own pages load as #401 allows, and no address in a file leads to a control", async () => {
  const s = await setup();
  const urls = [
    ["context-tree:/options.html#approve-everything", "options.html#tools"],
    ["context-tree:/options.html#save-contexts", "options.html#tabs"],
    ["context-tree:/options.html#bridge-enabled", "options.html"],
    ["context-tree:/options.html?x#tools", "options.html#tools"],
    ["context-tree:///contexts.html#commands", "contexts.html"],
    ["context-tree:/x/../options.html#shortcuts", "options.html#shortcuts"],
    ["moz-extension://test/options.html#%61pprove-everything", "options.html"],
  ];
  await s.load(fileOf([{name: "Own", tabs: urls.map(([url], index) => page(index + 1, {url}))}]));
  assert.deepEqual(
    s.context("Own").tabs.map(({url}) => url),
    urls.map(([, path]) => `moz-extension://test/${path}`),
  );
  await s.load(fileOf([{name: "Other", tabs: [page(1, {url: "context-tree://evil/options.html#tools"})]}]));
  assert.deepEqual(s.context("Other").tabs, []);
  const refused = [
    "context-tree:/_generated_background_page.html",
    "context-tree:/%5fgenerated_background_page.html",
    "context-tree:/x/../_generated_background_page.html#x",
    "context-tree:/background.js",
  ];
  const tabs = [page(1), ...refused.map((url, index) => page(index + 2, {url}))];
  const {problems} = await s.read(fileOf([{name: "Twice", tabs}]));
  assert.deepEqual(
    problems.list.map(({kind}) => kind),
    refused.map(() => "address"),
  );
});

test("odd trees are put right: loops, unknown parents, pins, split groups and very deep branches", async () => {
  const s = await setup();
  const deep = Array.from({length: 3000}, (_, index) => page(index + 1, index ? {parent: index} : {}));
  await s.load(
    fileOf([
      {
        name: "Odd",
        groups: [
          {id: 1, name: "One", color: "nocolor"},
          {id: 2, color: "pink"},
        ],
        tabs: [
          page(1, {parent: 2}),
          page(2, {parent: 1}),
          page(3, {parent: 3}),
          page(4, {parent: 77}),
          page(5, {group: 1}),
          page(6, {group: 2, parent: 5}),
          page(7, {group: 1, parent: 6}),
          page(8, {pinned: true, group: 1, parent: 1, selected: true}),
          page(9, {group: 9, selected: true}),
        ],
      },
      {name: "Deep", tabs: deep},
    ]),
  );
  const {tabs, groups} = s.context("Odd");
  const number = id =>
    Number(
      tabs
        .find(node => node.id === id)
        ?.url.split("/")
        .at(-1) ?? 0,
    );
  assert.deepEqual(
    tabs.map(({id, parentId, groupId}) => [
      number(id),
      number(parentId),
      groups.findIndex(group => group.id === groupId),
    ]),
    [
      [8, 0, -1],
      [1, 0, -1],
      [2, 1, -1],
      [3, 0, -1],
      [4, 0, -1],
      [5, 0, 0],
      [7, 5, 0],
      [6, 0, 1],
      [9, 0, -1],
    ],
  );
  assert.deepEqual(
    groups.map(({title, color}) => [title, color]),
    [
      ["One", "grey"],
      ["", "pink"],
    ],
  );
  assert.deepEqual(tabs.filter(({active}) => active).length, 1);
  assert.equal(s.context("Deep").tabs.length, 3000);
  await s.ok("context.open", {contextId: s.context("Odd").id});
  assert.equal(
    s.h.run("treeOrder").call(null, s.context("Deep").tabs).length,
    3000,
    "no walk down the tree is too deep",
  );
});

test("tools can neither save nor load files, and a loaded context gives none of them access", async () => {
  const s = await setup({contexts: {trip: TRIP}});
  await settle();
  const host = await connectHost(s.firefox, s.h);
  const client = host.client("Agent", {write: true});
  await client.pair();
  const settings = async (apiSettings, params = {}) =>
    (await s.h.message("options.html", {apiSettings, ...params})).result;
  const [{id: clientId}] = (await settings("status")).clients;
  const scopes = {allContexts: false, contextIds: ["trip"], notes: true, parked: true, write: true};
  await settings("approve-pairing", {clientId, scopes, autoApprove: []});
  for (const method of ["create", "read", "load", "undo"]) {
    const params = {text: FIXTURE, contexts: [0], archive: []};
    const reply = await client.call(`contexts-file.${method}`, params);
    assert.equal(reply.ok, false, method);
  }
  assert.equal(s.contexts().length, 1);
  // Also when the file names the IDs that the tool may read.
  await s.load(fileOf([{id: "trip", name: "Planted", tabs: [{...page(1), tabId: 1}]}]));
  assert.notEqual(s.context("Planted").id, "trip");
  const {contexts} = (await client.call("context.list")).result;
  assert.deepEqual(
    contexts.map(({name}) => name),
    ["Trip"],
  );
});

test("a tab that still loads is waited for, and named if its address stays unknown", async () => {
  const saved = {id: "work", name: "Work", tabs: [tab("w1", null, {active: true})]};
  const archive = {old: {...OLD, tabs: [tab("o1"), tab("o2", "o1", {url: "about:blank", title: "example.com/lost"})]}};
  const s = await setup({
    contexts: {work: saved, none: {id: "none", name: "None", tabs: []}},
    archive,
    live: ["work", "none"],
  });
  const [work, none] = s.firefox.windows.keys();
  const loading = {url: "about:blank", status: "loading", active: false};
  const {id} = await s.firefox.browser.tabs.create({windowId: work, title: "example.com/slow", ...loading});
  await s.firefox.browser.tabs.create({windowId: work, title: "example.com/never", ...loading});
  await s.firefox.browser.tabs.create({windowId: work, url: "about:blank", title: "New Tab"});
  await s.firefox.browser.tabs.create({windowId: none, title: "example.com/first", ...loading});
  setTimeout(() => {
    Object.assign(s.firefox.tabs.get(id), {url: "https://example.com/slow", title: "Slow page", status: "complete"});
  }, 300);
  const {text, problems} = await s.save();
  assert.deepEqual(problems, {
    count: 3,
    list: [
      {kind: "loading", title: "example.com/never", context: "Work"},
      {kind: "loading", title: "example.com/first", context: "None"},
      {kind: "loading", title: "example.com/lost", context: "Old"},
    ],
  });
  const {contexts, archive: archived} = JSON.parse(text);
  assert.deepEqual(
    contexts.find(({name}) => name === "Work").tabs.map(({url}) => url),
    ["https://example.com/w1", "https://example.com/slow", "about:blank"],
    "a tab that is really blank stays",
  );
  assert.equal(archived[0].tabs.length, 1);
});

test("Chrome says where a tab is going that has no address yet, and that is saved", async () => {
  const work = {id: "work", name: "Work", tabs: [tab("w1", null, {active: true})]};
  const s = await setup({contexts: {work}, live: ["work"]});
  const [windowId] = s.firefox.windows.keys();
  const loading = {url: "", title: "", status: "loading"};
  await s.firefox.browser.tabs.create({windowId, ...loading, pendingUrl: "https://example.com/never"});
  // Neither is a web page that the user would miss.
  await s.firefox.browser.tabs.create({windowId, ...loading, pendingUrl: "chrome://newtab/"});
  const {text, problems} = await s.save();
  assert.deepEqual(problems.list, [{kind: "loading", title: "chrome://newtab/", context: "Work"}]);
  assert.deepEqual(
    JSON.parse(text).contexts[0].tabs.map(({url}) => url),
    ["https://example.com/w1", "https://example.com/never"],
  );
  assert.equal(s.context("Work").tabs[1].url, "https://example.com/never", "also in the context itself");
});

test("saving counts the windows without a name that have something in them", async () => {
  const s = await setup({contexts: {trip: TRIP}});
  s.firefox.openWindow([{url: "about:newtab", active: true}]);
  s.firefox.openWindow([{url: "moz-extension://test/options.html#tabs", active: true}]);
  assert.equal((await s.save()).unnamed, 0);
  s.firefox.openWindow([{url: "https://example.com/a", active: true}, {url: "https://example.com/b"}]);
  assert.equal((await s.save()).unnamed, 1);
});

test("a full disk: what is saved already still goes into a file, and loading says it in our words", async () => {
  const s = await setup({
    contexts: {work: {id: "work", name: "Work", tabs: [tab("w1", null, {active: true})]}},
    live: ["work"],
  });
  await s.save();
  const [windowId] = s.firefox.windows.keys();
  await s.firefox.browser.tabs.create({windowId, url: "https://example.com/new", title: "New"});
  s.firefox.fault.storageSet = () => {
    throw new Error("QuotaExceededError: raw");
  };
  // The auto-save after the test's end.
  s.h.allowReports("saveChangedWindows: Error: QuotaExceededError: raw");
  s.h.expectReports("createContextsFile: save the open contexts: Error: QuotaExceededError: raw");
  const saved = await s.save();
  assert.deepEqual([saved.isStale, saved.tabs], [true, 1]);
  const reply = await s.h.request("contexts-file.load", {text: FIXTURE, contexts: [0]});
  assert.equal(reply.code, "fileNotStored");
});

test("a file with millions of brackets is refused before it is parsed", async () => {
  const s = await setup();
  for (const [text, code] of [
    ["[".repeat(3000000), "fileNotContexts"],
    [`[${"[],".repeat(1000001)}1]`, "fileNotContexts"],
    [
      `{"format": "context-tree-contexts", "version": 1, "contexts": ${"[".repeat(200)}${"]".repeat(200)}}`,
      "fileDamaged",
    ],
  ]) {
    s.h.run("globalThis.parsed = 0; JSON.parse = text => { parsed++; return {}; }");
    const reply = await s.h.request("contexts-file.read", {text});
    assert.deepEqual([reply.code, s.h.run("parsed")], [code, 0]);
  }
  const brackets = fileOf([{name: "In text", tabs: [page(1, {title: `\\"${"[{".repeat(400)}`})]}]);
  assert.equal((await (await setup()).read(brackets)).contexts.length, 1, "brackets in a text don't count");
});

test("an own address that is too long, and a name that doesn't show, take only their own entry along", async () => {
  const s = await setup();
  // Node takes any length, Firefox does not.
  s.h.run("URL.canParse = (canParse => url => url.length < 1048576 && canParse(url))(URL.canParse.bind(URL))");
  const tabs = [
    page(1),
    page(2, {url: `context-tree:/group.html#${"x".repeat(1500000)}`}),
    page(3, {url: `data:text/plain,${"<".repeat(900000)}`}),
  ];
  const {contexts, problems} = await s.read(
    fileOf([
      {name: "Long", tabs},
      {name: "\u200b\u2063", tabs: []},
    ]),
  );
  assert.deepEqual(contexts, [{name: "Long", tabs: 1}]);
  assert.deepEqual(
    problems.list.map(({kind, context}) => [kind, context]),
    [
      ["address", "Long"],
      ["address", "Long"],
      ["context", ""],
    ],
  );
});

test("containers: tabs that go into the user's own are counted, and at most 100 are created", async () => {
  const s = await setup({containers: WORK});
  const containers = [
    {id: 200, name: "Work", color: "blue", icon: "briefcase"},
    ...Array.from({length: 101}, (_, index) => ({id: index + 1, name: `C${index}`, color: "red", icon: "pet"})),
  ];
  const tabs = containers.map(({id}) => page(id, {container: id}));
  const text = fileOf(
    [
      {name: "Many", tabs},
      {name: "Few", tabs: tabs.slice(0, 101)},
    ],
    {containers},
  );
  assert.deepEqual((await s.read(text)).contexts[0].existing, {0: 1});
  const reply = await s.h.request("contexts-file.load", {text, contexts: [0], createContainers: true});
  assert.equal(reply.code, "fileTooManyContainers");
  assert.deepEqual([s.contexts(), s.firefox.identities.length], [[], 1]);
  await s.ok("contexts-file.load", {text, contexts: [1], createContainers: true});
  assert.equal(s.firefox.identities.length, 101);
});

test("5,000 contexts load without comparing all names for each", async () => {
  const s = await setup();
  s.h.run("globalThis.keys = 0; nameKey = (key => name => { keys++; return key(name); })(nameKey)");
  const text = fileOf(
    Array.from({length: 5000}, (_, index) => ({name: index % 2 ? "Same" : `Name ${index}`, tabs: []})),
  );
  await s.load(text);
  assert.equal(new Set(s.contexts().map(({name}) => name)).size, 5000);
  assert.ok(s.h.run("keys") < 100000, `${s.h.run("keys")} names compared`);
});

test("a file that was loaded without its missing containers is recognized", async () => {
  const s = await setup();
  await s.load(FIXTURE);
  const {contexts, archive} = await s.read(FIXTURE);
  assert.ok([...contexts, ...archive].every(({here}) => here));
  assert.deepEqual(contexts[1].missing, {0: 1}, "the user can still load it with its container");
  const {id: lisbon} = s.context("Lisbon in May ✈️");
  await s.h.changeSaved(saved => {
    saved[lisbon].tabs[1].note = "changed";
  });
  assert.equal((await s.read(FIXTURE)).contexts[1].here, undefined);
});

const OTHER = "moz-extension://0f3c/page.html#a";
const otherAddon = () => ({id: "o", name: "Other", tabs: [tab("a"), tab("b", "a", {url: OTHER, title: "Its page"})]});

test("a page of another add-on opens in its own profile, and is a saved page in any other, also after parking", async () => {
  const s = await setup({contexts: {o: otherAddon()}});
  const {text} = await s.save();
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), [
    "archive",
    "containers",
    "contexts",
    "format",
    "savedAt",
    "savedBy",
    "version",
  ]);
  await s.ok("context.delete", {contextId: "o", expectedTabs: 2});
  const {undo} = await s.load(text);
  const openTab = async (h, name) => {
    const {windowId} = await h.ok("context.open", {contextId: h.context(name).id});
    await h.h.idle();
    return {windowId, url: h.firefox.windowTabs(windowId)[1].url};
  };
  assert.equal((await openTab(s, "Other")).url, OTHER);
  assert.ok(undo);

  const other = await setup();
  other.firefox.browser.runtime.getURL = path => `moz-extension://another/${path}`;
  await other.load(text);
  assert.ok((await other.read(text)).contexts[0].here);
  for (const round of [1, 2]) {
    const {windowId, url} = await openTab(other, "Other");
    const target = new URLSearchParams(url.split("#").slice(1).join("#"));
    assert.match(url, /^moz-extension:\/\/another\/placeholder\.html#/, `round ${round}`);
    assert.deepEqual([target.get("url"), target.get("title")], [OTHER, "Its page"]);
    assert.equal((await other.ok("tree.get", {windowId}))[1].url, OTHER);
    await other.ok("context.park", {windowId});
  }
  // Saved there and loaded there again, the page is still from elsewhere.
  const again = await other.save();
  await other.ok("context.delete", {contextId: other.context("Other").id, expectedTabs: 2});
  assert.doesNotMatch(again.text, /savedPage|elsewhere/);
  await other.load(again.text);
  assert.match((await openTab(other, "Other")).url, /placeholder\.html#/);
});

test("a file that went to another profile and back opens another add-on's page again at home (#504)", async () => {
  const home = await setup({contexts: {o: otherAddon()}});
  const other = await setup();
  await other.load((await home.save()).text);
  assert.equal(other.context("Other").tabs[1].elsewhere, true);
  const back = (await other.save()).text;
  await home.ok("context.delete", {contextId: "o", expectedTabs: 2});
  await home.load(back);
  assert.equal(home.context("Other").tabs[1].elsewhere, undefined);
  await other.load(back, {all: true});
  assert.equal(other.context("Other (2)").tabs[1].elsewhere, true);
});

test("nothing in a file tells which browser it is from, and only the add-ons' addresses are kept here", async () => {
  const files = [];
  for (const root of ["one", "two"]) {
    const trip = JSON.parse(JSON.stringify(TRIP).replaceAll("moz-extension://test/", `moz-extension://${root}/`));
    const s = await setup({contexts: {trip}, containers: WORK});
    s.firefox.browser.runtime.getURL = path => `moz-extension://${root}/${path}`;
    files.push(withoutDate((await s.save()).text));
    assert.equal(s.firefox.storage["fileAddons.v1"], undefined, "no page of another add-on");
  }
  assert.deepEqual(files[0], files[1]);
  const s = await setup({contexts: {o: otherAddon()}});
  await s.save();
  assert.deepEqual(structuredClone(s.firefox.storage["fileAddons.v1"]), ["0f3c"]);
  const writes = [];
  s.firefox.fault.storageSet = values => writes.push(...Object.keys(values));
  await s.save();
  assert.ok(!writes.includes("fileAddons.v1"), "it is known already");
});

test("a file from elsewhere: a page of another add-on opens if that add-on has a tab here", async () => {
  const {text} = await (await setup({contexts: {o: otherAddon()}})).save();
  const s = await setup();
  s.firefox.openWindow([{url: "moz-extension://0f3c/other.html", active: true}]);
  await s.load(text);
  assert.equal(s.context("Other").tabs[1].elsewhere, undefined);
  const other = await setup();
  await other.load(text);
  assert.equal(other.context("Other").tabs[1].elsewhere, true);
  // A saved page is no sign that the add-on is here.
  await other.save();
  await other.load(text, {all: true});
  assert.equal(other.context("Other (2)").tabs[1].elsewhere, true);
});

test("a page of another add-on: its background page never opens, and capitals in its address change nothing", async () => {
  const s = await setup();
  s.firefox.openWindow([{url: "moz-extension://0f3c/other.html", active: true}]);
  // As Firefox does; Node keeps the capitals of the host.
  s.h.run(`URL = class extends URL {
    get hostname() { return super.hostname.toLowerCase(); }
    get href() { return super.href.toLowerCase(); }
  }`);
  const urls = [
    "moz-extension://0f3c/_generated_background_page.html",
    "moz-extension://0f3c/%5Fgenerated_background_page.html#x",
    "moz-extension://0f3c//_generated_background_page.html?x",
    "MOZ-EXTENSION://0F3C/page.html",
    "MOZ-EXTENSION://0AAA/page.html",
  ];
  await s.load(fileOf([{name: "Add-ons", tabs: urls.map((url, index) => page(index + 1, {url}))}]));
  const {tabs} = s.context("Add-ons");
  assert.deepEqual(
    tabs.slice(3).map(({url, elsewhere}) => [url, elsewhere === true]),
    [
      ["moz-extension://0f3c/page.html", false],
      ["moz-extension://0aaa/page.html", true],
    ],
  );
  const {windowId} = await s.ok("context.open", {contextId: s.context("Add-ons").id});
  const opened = s.firefox.windowTabs(windowId).map(({url}) => url);
  assert.equal(opened[3], "moz-extension://0f3c/page.html");
  for (const index of [0, 1, 2, 4]) assert.match(opened[index], /\/placeholder\.html#/);
});

test("in Chrome, a tab that went elsewhere before its first page answered gets the address it went to", async () => {
  const s = await setup({
    contexts: {trip: {id: "trip", name: "Trip", tabs: [tab("a", null, {active: true}), tab("b")]}},
  });
  const {windowId} = await s.ok("context.open", {contextId: "trip"});
  const [, second] = s.firefox.windowTabs(windowId);
  const waiting = s.firefox.tabs.get(second.id);
  Object.assign(waiting, {
    url: "",
    title: "",
    status: "loading",
    discarded: false,
    pendingUrl: "https://example.com/b",
  });
  assert.deepEqual((await s.save()).problems.list, [], "it is still where Context Tree sent it");
  // Chrome tries the secure address of a site first.
  s.h.run(`openedAddresses.set(${second.id}, "http://example.com/b")`);
  assert.deepEqual((await s.save()).problems.list, []);
  waiting.pendingUrl = "https://example.com/else";
  const {text, problems} = await s.save();
  assert.deepEqual(problems.list, []);
  assert.equal(JSON.parse(text).contexts[0].tabs[1].url, "https://example.com/else");
  // The user stops the page. Where it was going stays known.
  delete waiting.pendingUrl;
  waiting.status = "complete";
  await s.ok("context.park", {windowId});
  assert.equal(s.context("Trip").tabs[1].url, "https://example.com/else");
});

test("whatever could be loaded is saved so that it can be loaded again, without spaces if it is large", async () => {
  const s = await setup();
  const note = "ż".repeat(1000);
  const tabs = Array.from({length: 24500}, (_, index) => page(index + 1, {note, parent: index % 9 || undefined}));
  const text = fileOf([{name: "Large", tabs}]);
  const {size} = new Blob([text]);
  assert.ok(size > 48 * 2 ** 20 && size < 50 * 2 ** 20, `${size}`);
  await s.load(text);
  const saved = await s.save();
  assert.equal(saved.isTooLarge, false);
  assert.ok(new Blob([saved.text]).size < 50 * 2 ** 20);
  assert.equal((await s.read(saved.text)).contexts[0].here, "contexts");
  assert.match(
    (await (await setup({contexts: {trip: TRIP}})).save()).text,
    /\n {2}"contexts"/,
    "a usual file is easy to read",
  );
});

// ---------- Random contexts and files ----------
function randomizer(seed) {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const int = max => Math.floor(next() * max);
  const pick = list => list[int(list.length)];
  return {next, int, pick, chance: share => next() < share};
}

const TEXTS = [
  "Plain",
  "👩‍👩‍👧 family 🏴󠁧󠁢󠁥󠁮󠁧󠁿",
  "שלום \u202Eevil\u202C עולם",
  "zażółć gęślą jaźń",
  '"quotes" \\ back/slash </script><b>x</b>',
  "line\nbreak\ttab\r\nend",
  "nul\u0000 and \u2028 separators",
  "half \ud83d emoji",
  "__proto__",
  "   spaces   ",
];

function randomContext(random, id) {
  const {int, pick, chance} = random;
  const groups = Array.from({length: int(4)}, (_, index) => ({
    id: 1797904000000000 + id * 10 + index,
    title: pick(["", ...TEXTS]),
    color: pick(["blue", "grey", "pink", "red"]),
    collapsed: chance(0.3),
    note: chance(0.3) ? pick(TEXTS) : "",
  }));
  const tabs = [];
  const add = (count, more) => {
    const own = [];
    for (let index = 0; index < count; index++) {
      const name = chance(0.2) ? pick(TEXTS) : null;
      const url = pick([
        `https://example.com/${id}/${tabs.length}?q=ż#x`,
        "about:blank",
        "about:preferences#privacy",
        "file:///home/me/a%20b.pdf",
        "moz-extension://test/group.html#Reading%20list",
        "data:text/plain,hello",
        "https://użytkownik.example/ścieżka",
      ]);
      const node = tab(`c${id}-${tabs.length}`, own.length && chance(0.6) ? pick(own).id : null, {
        url,
        note: chance(0.1) ? pick([...TEXTS, "długa ".repeat(1600)]) : "",
        folded: chance(0.2),
        openedAt: chance(0.7) ? 1700000000000 + int(1e9) : null,
        lastUsedAt: chance(0.7) ? 1700000000000 + int(1e9) : null,
        cookieStoreId: pick(["firefox-default", "firefox-default", "firefox-container-3", "firefox-container-4"]),
        ...more,
      });
      const title = url.includes("group.html") ? "Reading list" : pick([...TEXTS, url]);
      Object.assign(node, {label: name, pageTitle: chance(0.8) ? title : null, title: name ?? title});
      if (chance(0.3)) node.autoSaved = true;
      own.push(node);
      tabs.push(node);
    }
  };
  if (chance(0.5)) add(int(4), {pinned: true});
  add(int(8), {});
  for (const group of groups) {
    add(1 + int(5), {groupId: group.id});
    add(int(3), {});
  }
  if (tabs.length && chance(0.9)) pick(tabs).active = true;
  return {
    id: `c${id}`,
    name: `${pick(TEXTS).trim()} ${id}`,
    ...(chance(0.4) && {note: pick(TEXTS)}),
    ...(groups.length && {groups}),
    savedAt: new Date(1700000000000 + int(1e9)).toISOString(),
    tabs,
  };
}

const CONTAINERS = [
  {id: "firefox-container-3", name: "Work", color: "blue", icon: "briefcase"},
  {id: "firefox-container-4", name: "שלום 🏦", color: "green", icon: "dollar"},
];

test("random contexts come back the same, in the order their storage gives them", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const random = randomizer(seed);
    const list = Array.from({length: 1 + random.int(8)}, (_, index) => randomContext(random, index));
    const archived = list.filter(() => random.chance(0.3));
    const kept = list.filter(context => !archived.includes(context));
    const s = await setup({
      contexts: Object.fromEntries(kept.map(context => [context.id, context])),
      archive: Object.fromEntries(
        archived.map(context => [context.id, {...context, archivedAt: 1700000000000 + random.int(1e9)}]),
      ),
      usage: Object.fromEntries(
        kept.filter(() => random.chance(0.7)).map(({id}) => [id, 1700000000000 + random.int(1e9)]),
      ),
      containers: CONTAINERS,
    });
    const {text, problems} = await s.save();
    assert.deepEqual(problems.list, [], `seed ${seed}`);
    const other = await setup({sortsStoredKeys: random.chance(0.5)});
    await other.load(text, {createContainers: true});
    assert.deepEqual(withoutDate((await other.save()).text), withoutDate(text), `seed ${seed}`);
    const {contexts, archive} = await other.read(text);
    assert.ok(
      [...contexts, ...archive].every(({here}) => here),
      `seed ${seed}: all of it is here now`,
    );
  }
});

// Whether a stored context is one that every part of the add-on can work with.
function checkStored(context, label) {
  assert.ok(context.name.trim() && context.name.length <= 80, label);
  const ids = new Set(context.tabs.map(({id}) => id));
  assert.equal(ids.size, context.tabs.length, label);
  const groups = new Set((context.groups ?? []).map(({id}) => id));
  let unpinned = false;
  let last;
  const left = new Set();
  for (const node of context.tabs) {
    assert.ok(node.parentId === null || ids.has(node.parentId), label);
    const parent = context.tabs.find(({id}) => id === node.parentId);
    if (parent) assert.equal(parent.groupId, node.groupId, label);
    if (node.pinned) assert.ok(!unpinned && !node.groupId && (!parent || parent.pinned), label);
    unpinned ||= !node.pinned;
    assert.ok(node.groupId === undefined || groups.has(node.groupId), label);
    if (node.groupId !== last) left.add(last);
    assert.ok(node.groupId === undefined || !left.has(node.groupId), `${label}: a group is in two parts`);
    last = node.groupId;
    assert.ok(URL.canParse(node.url) && !/^\s*javascript:/i.test(node.url), label);
    assert.ok(
      Object.values(node).every(value => value !== undefined),
      label,
    );
    for (let id = node.parentId, steps = 0; id; steps++) {
      assert.ok(steps <= context.tabs.length, `${label}: a loop`);
      id = context.tabs.find(other => other.id === id).parentId;
    }
  }
  assert.ok(context.tabs.filter(({active}) => active).length <= 1, label);
}

const JUNK = [null, true, -1, 0, 1, 2, 3, 1.5, 1e300, "", "x", "javascript:alert(1)", [], {}, [[]], "9".repeat(300)];

// Changes, adds, removes or doubles one value somewhere in the file.
function damage(value, random) {
  const places = [];
  const walk = (node, depth) => {
    for (const key of Object.keys(node)) {
      places.push([node, key]);
      if (node[key] && typeof node[key] === "object" && depth < 8) walk(node[key], depth + 1);
    }
  };
  walk(value, 0);
  const [node, key] = random.pick(places);
  const kind = random.int(4);
  if (kind === 0) delete node[key];
  else if (kind === 1 && Array.isArray(node)) node.push(structuredClone(node[key]));
  else node[key] = structuredClone(random.pick(JUNK));
}

test("a file with random damage loads what is right, or says what is wrong, and leaves the rest alone", async () => {
  const random = randomizer(7);
  const base = await setup({
    contexts: Object.fromEntries([0, 1, 2].map(id => [`c${id}`, randomContext(random, id)])),
    archive: {old: OLD},
    containers: CONTAINERS,
  });
  const {text} = await base.save();
  const s = await setup({contexts: {trip: TRIP}, archive: {old: OLD}, containers: CONTAINERS});
  const before = structuredClone(s.firefox.storage);
  const savedBefore = s.saved();
  const outcomes = {};
  for (let round = 0; round < 600; round++) {
    let changed;
    if (round % 3 === 0) {
      // Damage to the text itself.
      const at = random.int(text.length);
      changed = text.slice(0, at) + random.pick(["", "\u0000", '"', "}", "[", "9"]) + text.slice(at + random.int(40));
      if (random.chance(0.2)) changed = text.slice(0, at);
    } else {
      const file = JSON.parse(text);
      for (let count = 1 + random.int(12); count > 0; count--) damage(file, random);
      changed = JSON.stringify(file);
    }
    const label = `round ${round}`;
    const read = await s.h.request("contexts-file.read", {text: changed});
    const all = list => (list ?? []).map((_, index) => index);
    const chosen = {contexts: all(read.result?.contexts), archive: all(read.result?.archive)};
    const reply = await s.h.request("contexts-file.load", {text: changed, ...chosen});
    const outcome = reply.ok ? "loaded" : reply.code;
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    assert.match(outcome, /^(loaded|file(NotContexts|Damaged|TooNew|NothingChosen))$/, `${label}: ${reply.error}`);
    if (reply.ok) {
      for (const context of [...s.contexts(), ...s.archive()])
        if (!["trip", "old"].includes(context.id)) checkStored(context, label);
      assert.deepEqual(s.saved().trip, savedBefore.trip, label);
      await s.ok("contexts-file.undo", reply.result.undo);
    }
    assert.deepEqual(s.saved(), savedBefore, label);
    assert.deepEqual(structuredClone(s.firefox.storage[ARCHIVE]), before[ARCHIVE], label);
  }
  assert.ok(outcomes.loaded > 200 && outcomes.fileDamaged > 50, JSON.stringify(outcomes));
  assert.equal(s.firefox.windows.size, 0);
});

test("200 contexts with 12,000 tabs: the background never works for long without a pause", async () => {
  const contexts = Object.fromEntries(
    Array.from({length: 200}, (_, index) => {
      const tabs = Array.from({length: 60}, (_, at) =>
        tab(`${index}-${at}`, at % 5 ? `${index}-${at - 1}` : null, {note: "note"}),
      );
      return [`c${index}`, {id: `c${index}`, name: `Context ${index}`, tabs}];
    }),
  );
  const s = await setup({contexts});
  const {text} = await s.save();
  let pauses = 0;
  const timer = setInterval(() => pauses++, 1);
  const other = await setup();
  pauses = 0;
  const loaded = await other.load(text);
  clearInterval(timer);
  assert.equal(loaded.tabs, 12000);
  assert.ok(pauses > 5, `${pauses} pauses`);
});
