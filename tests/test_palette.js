"use strict";

// The command palette (contexts.html): scopes, prefixes, the preview pane, steps such as
// Move to… and an item's → actions, and the tab sources in the footer.
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {test} = require("node:test");
const vm = require("node:vm");
const {loadI18n} = require("./helpers/i18n");
const {sessionStorage} = require("./helpers/session-storage");

const root = join(__dirname, "..", "extension");
const source = file => readFileSync(join(root, file), "utf8");
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
};

function fakeDocument() {
  const registry = new Map();
  const document = {activeElement: null, hasFocus: () => false, querySelectorAll: () => []};
  class Node {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.attributes = {};
      this.dataset = {};
      this.style = {
        setProperty: (name, value) => {
          this.style[name] = value;
        },
      };
      this.hidden = false;
      this.value = "";
      this.text = "";
      this.selectionStart = 0;
      this.selectionEnd = 0;
    }
    get id() {
      return this.attributes.id ?? "";
    }
    set id(value) {
      this.attributes.id = value;
      registry.set(value, this);
    }
    get textContent() {
      return this.text + this.children.map(child => (typeof child === "string" ? child : child.textContent)).join("");
    }
    set textContent(value) {
      this.text = String(value);
      this.children = [];
    }
    prepend(...nodes) {
      this.children.unshift(...nodes);
    }
    append(...nodes) {
      const added = nodes.filter(node => node !== undefined && node !== null && node !== "");
      for (const node of added) if (typeof node === "object") node.parent = this;
      this.children.push(...added);
    }
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
      this.parent = null;
    }
    replaceChildren(...nodes) {
      this.text = "";
      this.children = [];
      this.append(...nodes);
    }
    setAttribute(key, value) {
      if (key === "id") this.id = String(value);
      else this.attributes[key] = String(value);
    }
    getAttribute(key) {
      return this.attributes[key] ?? null;
    }
    removeAttribute(key) {
      delete this.attributes[key];
    }
    focus() {
      document.activeElement = this;
    }
    select() {
      this.selectionStart = 0;
      this.selectionEnd = this.value.length;
    }
    scrollIntoView() {}
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    click() {
      if (!this.disabled) return this.onclick?.({pointerType: "", stopPropagation() {}});
    }
  }
  document.getElementById = id => {
    if (!registry.has(id)) {
      if (id.startsWith("result-")) return null;
      const node = new Node();
      node.id = id;
    }
    return registry.get(id);
  };
  document.createElement = tag => new Node(tag);
  document.createElementNS = (_namespace, tag) => new Node(tag);
  const searchField = new Node("header");
  document.querySelector = selector => (selector === ".search-field" ? searchField : null);
  document.body = new Node("body");
  return document;
}

const WINDOW = 42;
const defaultContexts = () => [
  {id: "here", name: "Here", windowId: WINDOW, tabs: 2, lastUsedAt: 3},
  {id: "docs", name: "Docs", windowId: 73, tabs: 2, lastUsedAt: 2},
  {id: "trip", name: "Trip", windowId: null, tabs: 1, lastUsedAt: 1},
];
const defaultTabs = () => [
  {
    tabId: "h1",
    title: "Home page",
    url: "https://example.com/home",
    windowId: WINDOW,
    contextId: "here",
    contextName: "Here",
    active: true,
    parentId: null,
    note: "",
  },
  {
    tabId: "h2",
    title: "Child page",
    url: "https://example.com/child",
    windowId: WINDOW,
    contextId: "here",
    contextName: "Here",
    parentId: "h1",
    note: "Read later",
  },
  {
    tabId: "d1",
    title: "Docs index",
    url: "https://docs.example.com",
    windowId: 73,
    contextId: "docs",
    contextName: "Docs",
    parentId: null,
    note: "",
  },
  {
    tabId: "d2",
    title: "Docs child",
    url: "https://docs.example.com/child",
    windowId: 73,
    contextId: "docs",
    contextName: "Docs",
    parentId: "d1",
    note: "",
  },
  {
    tabId: "t1",
    title: "Saved flight",
    url: "https://flights.example.com",
    windowId: null,
    contextId: "trip",
    contextName: "Trip",
    parentId: null,
    note: "",
  },
];

// What the background answers to palette.tabs, from all tabs there are.
function paletteTabs(tabs, {all, parked, contextId}) {
  if (contextId) return tabs.filter(tab => tab.contextId === contextId);
  if (!all) return tabs.filter(tab => tab.windowId === WINDOW);
  return tabs.filter(tab => (tab.windowId === null ? parked !== false : parked !== "only"));
}

async function palette({
  scope = "",
  keys = [],
  contexts = defaultContexts(),
  tabs = defaultTabs(),
  selection = null,
  shownNotes = [],
  hiddenRows = [],
  nothingVisible = false,
  visibleSelected = false,
  stored = {},
  session = {},
  granted = false,
  allow = true,
  toolData = undefined,
  tabGroups = [],
  allGroups = [],
  containers = [],
  closedTabs = [],
  replies = {},
  approvals = 0,
  platform = "Linux",
  locale = "en",
  intl = Intl,
  typed = "",
  frames = null,
  sidebarView = {},
  isFirefox = false,
  isChrome = false,
  toggleSidebar = async state => {
    state.sidebarToggles++;
  },
} = {}) {
  const windowListeners = new Set();
  const messageListeners = new Set();
  const document = fakeDocument();
  const values = {...stored};
  const messages = [];
  const opened = [];
  const listeners = new Map();
  const state = {
    closed: false,
    granted,
    requests: 0,
    reads: 0,
    clipboard: null,
    sidebarToggles: 0,
    sidebarCalls: [],
    now: 0,
    // What waits for its time, as {run, ms}. A test runs them itself.
    timers: [],
  };
  const browser = {
    extension: {
      getViews: () =>
        selection
          ? [
              {
                selectedTabs: () => selection,
                toggleSelectionMode: () => {
                  state.toggled = true;
                },
                groupRowId: ({id}) => `group-${id}`,
                noteShown: id => shownNotes.includes(id),
                rowVisible: id => !hiddenRows.includes(id),
                hasVisibleTabs: () => !nothingVisible,
                allVisibleSelected: () => visibleSelected,
                toggleNote: ({id}) => state.sidebarCalls.push(["toggleNote", id]),
                toggleSelected: ({id}) => state.sidebarCalls.push(["toggleSelected", id]),
                toggleVisibleTabs: () => state.sidebarCalls.push(["toggleVisibleTabs"]),
                contextNoteShown: () => state.noteShown === true,
                toggleContextNote: () => {
                  state.noteShown = !state.noteShown;
                },
                ...sidebarView,
              },
            ]
          : [],
    },
    permissions: {
      contains: async () => state.granted,
      getAll: async () => ({data_collection: toolData}),
      request: async () => {
        state.requests++;
        if (allow) state.granted = true;
        return allow;
      },
    },
    storage: {
      onChanged: {addListener() {}},
      session: sessionStorage(session),
      local: {
        get: async () => ({...values}),
        set: async update => {
          Object.assign(values, update);
        },
      },
    },
    bookmarks: {
      getTree: async () => {
        state.reads++;
        return [
          {
            children: [
              {title: "Research", children: [{title: "Matching bookmark", url: "https://example.com/bookmark"}]},
            ],
          },
        ];
      },
    },
    windows: {
      getCurrent: async () => ({id: WINDOW}),
      onRemoved: {
        addListener: listener => windowListeners.add(listener),
        removeListener: listener => windowListeners.delete(listener),
      },
    },
    contextualIdentities: {
      query: async () => {
        if (!containers) throw new Error("Containers are turned off");
        return containers;
      },
      ...(!isChrome && {onRemoved: {addListener() {}}}),
    },
    commands: {getAll: async () => keys},
    sidebarAction: {toggle: () => toggleSidebar(state)},
    tabs: {
      create: async options => {
        opened.push(options);
      },
    },
    runtime: {
      getURL: path => `moz-extension://test/${path}`,
      ...(isFirefox && {getBrowserInfo: async () => ({name: "Firefox"})}),
      onMessage: {addListener: listener => messageListeners.add(listener)},
      openOptionsPage: async () => {
        opened.push("options");
      },
      sendMessage: async message => {
        messages.push(structuredClone(message));
        if (message.approvalScreen) return {ok: true, result: approvals};
        const params = message.params;
        if (message.method in replies) return replies[message.method](params);
        const result = {
          "context.list": contexts,
          "palette.usage": {},
          "palette.tabs": paletteTabs(tabs, params),
          "tab.closed.list": closedTabs,
          "group.list": tabGroups,
          "palette.groups": allGroups,
          "tab.note.get": {note: "Old note"},
          "context.note.get": {note: ""},
          "context.park": {saved: true, tabs: 2, warning: ""},
        }[message.method];
        return {ok: true, result: result ?? {}};
      },
    },
  };
  const sandbox = vm.createContext({
    browser,
    document,
    Intl: intl,
    URL,
    structuredClone,
    location: {hash: scope && `#${scope}`},
    navigator: {
      platform,
      clipboard: {
        writeText: async text => {
          state.clipboard = text;
        },
      },
    },
    window: {
      addEventListener: (event, listener) => listeners.set(event, listener),
      close: () => {
        state.closed = true;
      },
    },
    setInterval: () => {},
    setTimeout: (run, ms) => state.timers.push({run, ms}),
    clearTimeout: id => {
      if (id) state.timers[id - 1] = null;
    },
    performance: {now: () => state.now},
    requestAnimationFrame: callback => (frames ? frames.push(callback) : callback()),
    ResizeObserver: class {
      constructor(callback) {
        state.resized = callback;
      }
      observe() {}
    },
  });
  document.getElementById("search").value = typed;
  document.getElementById("approvals").hidden = true;
  loadI18n(sandbox, locale);
  for (const file of [
    "context-order.js",
    "drafts.js",
    "draft-line.js",
    "tab-links.js",
    "note-links.js",
    "tab-actions.js",
    "group-actions.js",
    "tab-age.js",
    "tab-audio.js",
    "tab-failed.js",
    "park-loss.js",
    "container-marks.js",
    "split-view.js",
    "site-icons.js",
    "appearance-preferences.js",
    "park-preference.js",
    "tab-preferences.js",
    "search-preferences.js",
    "data-consent.js",
    "search-match.js",
    "context-names.js",
    "shortcuts.js",
    "keep-keyboard.js",
    "key-caps.js",
    "menu-keys.js",
    "host-commands.js",
    "copy-texts.js",
    "page-notice.js",
    "contexts.js",
  ]) {
    vm.runInContext(source(file), sandbox, {filename: file});
  }
  await settle();
  const get = id => document.getElementById(id);
  const run = code => vm.runInContext(code, sandbox);
  const search = get("search");
  const key = (name, extra = {}) => {
    let prevented = false;
    let stopped = false;
    const event = {
      key: name,
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
      ...extra,
    };
    search.onkeydown(event);
    if (!stopped) listeners.get("keydown")(event);
    return prevented;
  };
  const type = text => {
    search.value = text;
    search.selectionStart = search.selectionEnd = text.length;
    search.oninput();
  };
  const windowKey = event => {
    let prevented = false;
    listeners.get("keydown")({
      ctrlKey: true,
      ...event,
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation() {},
    });
    return prevented;
  };
  const rows = () => get("results").children.filter(row => row.attributes.role === "option");
  const labels = () => rows().map(row => row.children[1].textContent);
  const kinds = () => rows().map(row => row.dataset.kind);
  const groups = () =>
    get("results")
      .children.filter(row => row.className === "group")
      .map(row => row.children[0].textContent);
  const sent = method => messages.filter(message => message.method === method).map(message => message.params);
  const closeWindow = async id => {
    for (const listener of [...windowListeners]) listener(id);
    await settle();
  };
  // The mouse over a result, its ×, or a button of the preview. Firefox moves :hover along when the page changes under it.
  let pointed = null;
  const previewButtons = (node = get("preview")) =>
    node.className === "actions"
      ? node.children
      : node.children.flatMap(child => (child.children ? previewButtons(child) : []));
  const under = () => {
    if (!pointed) return [];
    if (pointed.button !== undefined) return [previewButtons()[pointed.button]].filter(Boolean);
    const row = rows()[pointed.index];
    const close = pointed.close && row?.children.find(child => child.className === "close-row");
    return [row, close].filter(Boolean);
  };
  document.querySelectorAll = () => under();
  let mouseX = 0;
  const mouse = {
    // Where it rests when the palette opens under it.
    rest: (index, close = false) => {
      pointed = {index, close};
    },
    at: (index, close = false) => {
      mouse.rest(index, close);
      mouse.move();
    },
    restButton: button => {
      pointed = {button};
    },
    atButton: button => {
      mouse.restButton(button);
      mouse.move();
    },
    move: (extra = {}) => listeners.get("mousemove")({screenX: ++mouseX, screenY: 0, timeStamp: state.now, ...extra}),
    stay: () => mouse.move({screenX: mouseX}),
    wheel: () => listeners.get("wheel")({screenX: mouseX, screenY: 0, timeStamp: state.now}),
    click: (pointerType = "mouse") =>
      under()
        .at(-1)
        .onclick({pointerType, timeStamp: state.now, stopPropagation() {}}),
  };
  const broadcast = message => {
    for (const listener of messageListeners) listener(message);
  };
  return {
    mouse,
    closeWindow,
    broadcast,
    windowListeners,
    get,
    run,
    key,
    type,
    windowKey,
    rows,
    labels,
    kinds,
    groups,
    sent,
    messages,
    opened,
    values,
    state,
    search,
    document,
  };
}

// Chooses an action by its label in the → list of the highlighted result.
function chooseAction(h, label) {
  h.search.selectionStart = h.search.selectionEnd = h.search.value.length;
  h.key("ArrowRight");
  h.type(label);
  assert.equal(h.labels()[0], label);
  h.key("Enter");
}

test("each opener starts in its scope, and All groups a few results of each kind", async () => {
  const contexts = await palette();
  assert.equal(contexts.run("scope"), "contexts");
  assert.deepEqual(contexts.labels(), ["Here", "Docs", "Trip"]);
  assert.equal(contexts.get("scope-contexts").attributes["aria-selected"], "true");

  const commands = await palette({scope: "commands"});
  assert.equal(commands.run("scope"), "commands");
  assert.equal(
    commands.kinds().every(kind => kind === "command"),
    true,
  );

  const all = await palette({scope: "all"});
  assert.deepEqual(all.groups(), ["Contexts", "Tabs", "Commands"]);
  assert.deepEqual(all.kinds(), [
    "context",
    "context",
    "context",
    "tab",
    "tab",
    "tab",
    "command",
    "command",
    "command",
  ]);
  assert.equal(all.get("search-sources").hidden, false);
  assert.equal(commands.get("search-sources").hidden, true);
});

test("tab search opened by its shortcut behaves like tab search chosen by hand", async () => {
  const preset = await palette({scope: "tabs"});
  const byHand = await palette();
  byHand.type("#");
  const unknown = await palette({scope: "constructor"});
  assert.equal(unknown.run("scope"), "contexts");
  for (const h of [preset, byHand]) {
    assert.equal(h.run("scope"), "tabs");
    h.type("docs");
    assert.equal(h.key("Escape"), true, "the first Esc clears the query");
    assert.equal(h.search.value, "");
    assert.equal(h.run("scope"), "tabs");
    assert.equal(h.key("Escape"), false, "the next Esc is left to Firefox, which closes the popup");
    assert.equal(h.key("Backspace"), true);
    assert.equal(h.run("scope"), "all");
  }
});

test("Toggle sidebar runs inside the key press or click, counts as used, and closes the palette", async () => {
  const choose = {
    Enter: h => h.key("Enter"),
    click: h => h.rows()[0].click(),
  };
  for (const [how, run] of Object.entries(choose)) {
    const h = await palette({scope: "commands"});
    h.type("hide sidebar");
    assert.deepEqual(h.labels(), ["Toggle sidebar"]);
    run(h);
    assert.equal(h.state.sidebarToggles, 1, `${how}: Firefox refuses a toggle after anything asynchronous`);
    await settle();
    assert.equal(h.state.sidebarToggles, 1, how);
    assert.equal(h.state.closed, true, how);
    assert.deepEqual(
      h.sent("palette.command-used").map(({commandId}) => commandId),
      ["toggle-sidebar"],
    );
  }
});

test("the palette stays open with the reason when Firefox refuses to toggle the sidebar", async () => {
  const h = await palette({
    scope: "commands",
    toggleSidebar: async () => {
      throw new Error("sidebarAction.toggle may only be called from a user input handler");
    },
  });
  h.type("toggle sidebar");
  h.key("Enter");
  await settle();
  assert.equal(h.state.closed, false);
  assert.match(h.get("status").textContent, /user input handler/);
});

test("the tab age command hides or shows the sidebar's tab ages, like the Settings checkbox", async () => {
  const shown = await palette({scope: "commands"});
  shown.type("tab ages");
  assert.deepEqual(shown.labels(), ["Hide tab ages"]);
  shown.key("Enter");
  await settle();
  assert.equal(shown.values["sidebarShowTabAge.v1"], false);
  assert.equal(shown.state.closed, true);

  const hidden = await palette({scope: "commands", stored: {"sidebarShowTabAge.v1": false}});
  hidden.type("tab ages");
  assert.deepEqual(hidden.labels(), ["Show tab ages"]);
  hidden.key("Enter");
  await settle();
  assert.equal(hidden.values["sidebarShowTabAge.v1"], true);
});

test("with Show tab ages off, palette results show no age badges either (#113)", async () => {
  const tabs = defaultTabs().map(tab => ({...tab, openedAt: Date.now() - 2 * 86400000}));
  const ages = h => h.rows().filter(row => row.children.some(child => child.className === "tab-age")).length;
  const shown = await palette({scope: "tabs", tabs});
  assert.equal(ages(shown), shown.rows().length);
  assert.ok(shown.rows().length > 0);
  assert.equal(ages(await palette({scope: "tabs", tabs, stored: {"sidebarShowTabAge.v1": false}})), 0);
});

test("the tab age command describes the format the way the badges write it (#113)", async () => {
  // Firefox's Intl writes a narrow minute as "3min", where Node writes "3m".
  const intl = Object.create(Intl, {
    NumberFormat: {
      value: function NumberFormat(locale, options) {
        return options?.unit === "minute" ? {format: value => `${value}min`} : new Intl.NumberFormat(locale, options);
      },
    },
  });
  const h = await palette({scope: "commands", intl});
  h.type("tab ages");
  assert.equal(
    h.run("matches[0].detail"),
    "Show or hide how long ago each tab was opened, such as 5min or 2d. Also in Settings.",
  );
});

test("the notes command shows or hides every note in the sidebar, like the Settings checkbox", async () => {
  const off = await palette({scope: "commands"});
  off.type("all notes");
  assert.deepEqual(off.labels(), ["Show all notes"]);
  off.key("Enter");
  await settle();
  assert.equal(off.values["sidebarAlwaysShowNotes.v1"], true);
  assert.equal(off.state.closed, true);

  const on = await palette({scope: "commands", stored: {"sidebarAlwaysShowNotes.v1": true}});
  on.type("all notes");
  assert.deepEqual(on.labels(), ["Hide all notes"]);
  on.key("Enter");
  await settle();
  assert.equal(on.values["sidebarAlwaysShowNotes.v1"], false);
});

test("commands change where collapse buttons are and whether a click on the current tab folds it (#277)", async () => {
  for (const [stored, label, key, value] of [
    [{}, "Show collapse buttons as counts", "sidebarFoldButton.v1", "count"],
    [{"sidebarFoldButton.v1": "count"}, "Show collapse buttons on site icons", "sidebarFoldButton.v1", "icon"],
    [{}, "Don't collapse child tabs when you click the current tab", "sidebarClickFolds.v1", false],
    [{"sidebarClickFolds.v1": false}, "Click the current tab to collapse its child tabs", "sidebarClickFolds.v1", true],
  ]) {
    const h = await palette({scope: "commands", stored});
    h.type(label);
    assert.equal(h.labels()[0], label);
    h.key("Enter");
    await settle();
    assert.equal(h.values[key], value);
  }
});

test("Collapse and Expand child tabs act on the active tab or the selection, only where they apply (#277)", async () => {
  const open = async (folded, selection = null) => {
    const tabs = defaultTabs().map(tab => (tab.tabId === "h1" ? {...tab, folded} : tab));
    const h = await palette({scope: "commands", tabs, selection});
    h.type("child tabs");
    return h;
  };
  const labels = h => h.labels().filter(label => /^(Collapse|Expand) child tabs$/.test(label));
  for (const [folded, label] of [
    [false, "Collapse child tabs"],
    [true, "Expand child tabs"],
  ]) {
    const h = await open(folded);
    assert.deepEqual(labels(h), [label]);
    h.type(label);
    h.key("Enter");
    await settle();
    assert.deepEqual(h.sent("tab.fold"), [{windowId: WINDOW, tabId: "h1", folded: !folded}]);
  }
  // Also while the command that turns the click on is listed.
  for (const [locale, query, label] of [
    ["en", "collapse child tabs", "Collapse child tabs"],
    ["pl", "zwi", "Zwiń karty podrzędne"],
  ]) {
    const h = await palette({scope: "commands", locale, stored: {"sidebarClickFolds.v1": false}});
    h.type(query);
    assert.equal(h.labels()[0], label);
  }
  const childless = await open(false, [{id: "h2", title: "Child page", url: "https://example.com/child"}]);
  assert.deepEqual(labels(childless), []);
});

test("commands with a shortcut show its key only when one is set", async () => {
  const meta = async (keys, platform = "Linux") => {
    const h = await palette({scope: "commands", keys, platform});
    return h
      .rows()
      .map(row => [row.children[1].textContent, row.children.find(node => node.className === "meta")])
      .filter(([, node]) => node.textContent)
      .map(([label, node]) => [label, node.textContent, node.children[0].attributes["aria-label"]]);
  };
  assert.deepEqual(
    await meta([
      {name: "search-tabs", shortcut: ""},
      {name: "_execute_sidebar_action", shortcut: ""},
    ]),
    [],
  );
  assert.deepEqual(
    await meta([
      {name: "open-command-palette", shortcut: "Ctrl+Shift+Comma"},
      {name: "search-tabs", shortcut: "Ctrl+Alt+Period"},
      {name: "_execute_sidebar_action", shortcut: "Ctrl+Alt+Comma"},
    ]),
    [
      ["Toggle sidebar", "CtrlAlt,", "Ctrl Alt ,"],
      ["Search tabs", "CtrlAlt.", "Ctrl Alt ."],
    ],
  );
  assert.deepEqual(await meta([{name: "search-tabs", shortcut: "MacCtrl+Alt+Shift+Period"}], "MacIntel"), [
    ["Search tabs", "⌃⌥⇧.", "Control Option Shift ."],
  ]);
});

test("a command shows no key that opens a Firefox menu instead (#345)", async () => {
  const keyOf = async (shortcut, platform) => {
    const h = await palette({scope: "commands", locale: "pl", keys: [{name: "search-tabs", shortcut}], platform});
    return h
      .rows()
      .map(row => row.children.find(node => node.className === "meta").textContent)
      .join("");
  };
  // Polish menus have Alt+P, and not Alt+L.
  assert.equal(await keyOf("Alt+P", "Win32"), "");
  assert.equal(await keyOf("Alt+Shift+P", "Linux x86_64"), "");
  assert.equal(await keyOf("Alt+L", "Linux x86_64"), "AltL");
  assert.equal(await keyOf("Alt+P", "MacIntel"), "⌥P");
});

test("prefixes, Tab, and Backspace switch scopes without losing the query", async () => {
  const h = await palette();
  h.type("#");
  assert.equal(h.run("scope"), "tabs");
  assert.equal(h.search.value, "");
  h.type("#");
  assert.equal(h.run("scope"), "tabs");
  assert.equal(h.search.value, "", "the prefix of the current scope keeps the scope");
  h.type("");
  assert.equal(h.key("Backspace"), true);
  assert.equal(h.run("scope"), "all");
  h.type(">pin");
  assert.equal(h.run("scope"), "commands");
  assert.equal(h.search.value, "pin");
  assert.equal(h.labels()[0], "Pin tab");
  h.key("Tab");
  assert.equal(h.run("scope"), "tabs");
  h.key("Tab", {shiftKey: true});
  assert.equal(h.run("scope"), "commands");
  h.type("");
  h.key("Backspace");
  h.type("docs");
  h.key("ArrowDown");
  h.key("ArrowDown");
  assert.equal(h.run("matches[active].kind"), "tab");
  h.key("Tab");
  assert.equal(h.run("scope"), "tabs", "Tab in All opens the highlighted result's group");
  assert.equal(h.search.value, "docs");
});

test("typing the current scope's prefix keeps the scope instead of searching for it (#113)", async () => {
  const h = await palette({scope: "commands"});
  h.type(">rename");
  assert.equal(h.run("scope"), "commands");
  assert.equal(h.search.value, "rename");
  assert.deepEqual(h.labels(), ["Rename tab…", "Rename this context"]);
});

test("the palette lists only the Pin or Unpin and Mute or Unmute command that applies (#113)", async () => {
  const commands = async (options = {}) => {
    const tabs = defaultTabs();
    Object.assign(tabs[0], options.active);
    Object.assign(tabs[1], options.child);
    const h = await palette({scope: "commands", tabs, selection: options.selection});
    return h.labels().filter(label => /^(Un)?(pin|mute) /i.test(label));
  };
  assert.deepEqual(await commands(), ["Pin tab", "Mute tab"]);
  assert.deepEqual(await commands({active: {pinned: true, muted: true}}), ["Unpin tab", "Unmute tab"]);
  const both = [{id: "h1"}, {id: "h2"}];
  assert.deepEqual(await commands({selection: both, active: {pinned: true}, child: {pinned: true, muted: true}}), [
    "Unpin selected tabs",
    "Mute selected tabs",
    "Unmute selected tabs",
  ]);
  assert.deepEqual(await commands({selection: [{id: "h2"}], child: {muted: true}}), ["Pin tab", "Unmute tab"]);
});

test("the Markdown copy command is still found by the words of its old name (#113)", async () => {
  const h = await palette({scope: "commands"});
  h.type("copy tab markdown");
  assert.deepEqual(h.labels(), ["Copy as Markdown"]);
});

test("Undo close branch is listed only while there is a branch to undo (#113)", async () => {
  const none = await palette({scope: "commands"});
  none.type("undo");
  assert.deepEqual(none.labels(), []);
  const h = await palette({scope: "commands", stored: {"branchUndo.v1": {windowId: WINDOW, tabs: []}}});
  h.type("undo");
  assert.deepEqual(h.labels(), ["Undo close branch"]);
  h.key("Enter");
  await settle();
  assert.equal(h.sent("branch.undo").length, 1);
});

test("the note command is named like the tab menu: Add note… or Edit note… for the active tab (#113)", async () => {
  const add = await palette({scope: "commands"});
  add.type("note");
  assert.equal(add.labels().includes("Add note…"), true);
  const tabs = defaultTabs();
  tabs[0].note = "Call back";
  const edit = await palette({scope: "commands", tabs});
  edit.type("note");
  assert.equal(edit.labels().includes("Edit note…"), true);
  assert.equal(edit.labels().includes("Add note…"), false);
});

test("long tab lists render in batches but every option stays reachable", async () => {
  const tabs = Array.from({length: 1000}, (_, index) => ({
    tabId: `t${index}`,
    title: `Tab ${index}`,
    url: `https://example.com/${index}`,
    windowId: WINDOW,
    contextId: "here",
    contextName: "Here",
    parentId: null,
  }));
  const h = await palette({scope: "tabs", tabs});
  assert.equal(h.rows().length, 100);
  assert.equal(h.rows()[0].attributes["aria-setsize"], "1000");
  for (let i = 0; i < 200; i++) h.key("PageDown");
  assert.equal(h.run("active"), 999);
  assert.equal(h.get("result-999").attributes["aria-selected"], "true");
  assert.equal(h.search.attributes["aria-activedescendant"], "result-999");
});

test("contexts switch, open, replace, and confirm closing or deleting", async () => {
  const h = await palette();
  h.key("ArrowDown");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("context.open"), [{windowId: WINDOW, contextId: "docs"}]);
  assert.equal(h.state.closed, true);

  const saved = await palette();
  saved.type("trip");
  saved.key("Enter", {ctrlKey: true});
  await settle();
  assert.deepEqual(saved.sent("context.switch"), [{windowId: WINDOW, contextId: "trip"}]);
  assert.match(saved.get("preview").textContent, /Switch/);

  const closing = await palette();
  closing.type("docs");
  const dialog = closing.get("park-dialog");
  dialog.showModal = () => {};
  assert.equal(closing.key("Delete", {shiftKey: true}), true);
  assert.match(closing.get("park-title").textContent, /Park “Docs”\?/);
  dialog.returnValue = "cancel";
  await dialog.onclose();
  assert.deepEqual(closing.sent("context.park"), []);
  closing.key("Delete", {shiftKey: true});
  dialog.returnValue = "park";
  await dialog.onclose();
  assert.deepEqual(closing.sent("context.park"), [{windowId: 73, contextId: "docs"}]);
  assert.equal(closing.get("status").textContent, "Parked “Docs”.");
  assert.equal(closing.rows()[0].children.find(node => node.className === "meta").textContent, "Saved · 2 tabs");

  const deleting = await palette();
  deleting.type("trip");
  deleting.get("park-dialog").showModal = () => {};
  chooseAction(deleting, "Delete…");
  assert.match(deleting.get("park-description").textContent, /1 saved tab\./);
  deleting.get("park-dialog").returnValue = "delete";
  await deleting.get("park-dialog").onclose();
  assert.deepEqual(deleting.sent("context.delete"), [{windowId: WINDOW, contextId: "trip", expectedTabs: 1}]);
  assert.equal(deleting.rows().length, 0);
});

// The window's context is older than what is saved.
const olderContexts = () => [
  {id: "here", name: "Here", windowId: WINDOW, tabs: 2, lastUsedAt: 5, drops: [{id: "x1", title: "Later"}]},
  {id: "trip", name: "Trip", windowId: null, tabs: 1, lastUsedAt: 1, drops: []},
];
const lossWays = {
  "Park context": ["context.park", {contextId: "here"}, h => h.key("Delete", {shiftKey: true}), "Park context"],
  Switch: ["context.switch", {contextId: "trip"}, h => (h.type("trip"), h.key("Enter", {ctrlKey: true})), "Switch"],
  Archive: [
    "context.archive",
    {contextId: "here", note: "Done"},
    h => (chooseAction(h, "Archive context…"), h.run('commitNote("Done")')),
    "Archive",
  ],
};
for (const [name, [method, params, act, label]] of Object.entries(lossWays)) {
  for (const asks of [true, false]) {
    test(`${name} asks before saved tabs of an older window are lost, with Ask before parking ${asks ? "on" : "off"} (#423)`, async () => {
      const h = await palette({
        contexts: olderContexts(),
        stored: {"askBeforeParking.v1": asks},
        replies: {
          [method]: () => ({ok: true, result: {saved: true, tabs: 2}}),
        },
      });
      const dialog = h.get("park-dialog");
      let opened = 0;
      dialog.showModal = () => {
        opened++;
      };
      await act(h);
      await settle();
      assert.equal(opened, 1);
      assert.equal(h.get("park-title").textContent, "Park “Here”?");
      assert.match(h.get("park-loss").textContent, /^1 saved tab isn't open in this window\..*LaterOpen this tab$/);
      assert.equal(h.get("park-confirm").textContent, label);
      dialog.returnValue = "cancel";
      await dialog.onclose();
      assert.deepEqual(h.sent(method), []);
      assert.equal(h.state.closed, false);
      if (name === "Archive") h.run('commitNote("Done")');
      else await act(h);
      dialog.returnValue = "park";
      await dialog.onclose();
      await settle();
      assert.deepEqual(h.sent(method), [{windowId: WINDOW, ...params, drops: ["x1"]}]);
    });
  }
}

for (const [name, [method, params, act]] of Object.entries(lossWays)) {
  test(`${name} asks before newer pages are replaced, and can keep them (#486)`, async () => {
    for (const [value, agreed] of [
      ["park", {replaces: ["p1", "p2"]}],
      ["keep", {keeps: true}],
    ]) {
      const contexts = olderContexts();
      Object.assign(contexts[0], {drops: [], newerPages: ["p1", "p2"].map(id => ({id, title: `Newer ${id}`}))});
      const replies = {[method]: () => ({ok: true, result: {saved: true, tabs: 2}})};
      const h = await palette({contexts, stored: {"askBeforeParking.v1": false}, replies});
      const dialog = h.get("park-dialog");
      let opened = 0;
      dialog.showModal = () => {
        opened++;
      };
      await act(h);
      await settle();
      if (name === "Archive") h.run('commitNote("Done")');
      assert.equal(opened, name === "Archive" ? 2 : 1);
      assert.match(h.get("park-loss").textContent, /^The saved pages of 2 tabs are newer .*Newer p1Newer p2What/);
      assert.match(h.get("park-confirm").textContent, / as it is$/);
      assert.equal(h.get("park-keep").hidden, false);
      assert.equal(h.get("park-keep").textContent, "Keep the newer pages");
      dialog.returnValue = value;
      await dialog.onclose();
      await settle();
      assert.deepEqual(h.sent(method), [{windowId: WINDOW, ...params, ...agreed}]);
    }
  });
}

test("the archive step says that every window of the context closes, and asks about its lost tabs (#466)", async () => {
  const lost = [{id: "x2", title: "Lost"}];
  for (const drops of [[], lost]) {
    const contexts = olderContexts();
    contexts[0].archive = {windows: 2, windowId: 99, drops};
    const h = await palette({contexts, replies: {"context.archive": () => ({ok: true, result: {}})}});
    const dialog = h.get("park-dialog");
    let opened = 0;
    dialog.showModal = () => {
      opened++;
    };
    chooseAction(h, "Archive context…");
    await settle();
    assert.match(h.get("preview").textContent, /Closes both windows of this context and saves their tabs together\./);
    h.run('commitNote("Done")');
    await settle();
    assert.equal(opened, drops.length, "the tab that only this window lacks is no question");
    if (drops.length) {
      assert.match(h.get("park-loss").textContent, /undo this\.LostOpen this tab$/);
      dialog.returnValue = "park";
      await dialog.onclose();
      await settle();
    }
    const expected = {windowId: WINDOW, contextId: "here", note: "Done", ...(drops.length && {drops: ["x2"]})};
    assert.deepEqual(h.sent("context.archive"), [expected]);
  }
});

test("the message of a refused answer goes when Archive is asked again, but stays when nothing is asked (#523)", async () => {
  for (const isKnown of [true, false]) {
    const contexts = olderContexts();
    contexts[0].drops = [];
    const h = await palette({
      contexts,
      replies: {
        "context.archive": () => {
          if (isKnown) contexts[0].drops = [{id: "x1", title: "Later"}];
          return {ok: false, error: "1", code: "savedTabsNotOpen", params: ["1"]};
        },
      },
    });
    let opened = 0;
    h.get("park-dialog").showModal = () => opened++;
    h.run(`parkThrough(contexts.find(item => item.id === "here"), ["Archive", "Archive as it is"], "context.archive", {
      contextId: "here",
      note: "",
    })`);
    for (let i = 0; i < 4; i++) await settle();
    assert.equal(opened, isKnown ? 1 : 0);
    assert.equal(h.get("status").textContent === "", isKnown);
    if (!isKnown) continue;
    h.get("park-dialog").returnValue = "cancel";
    await h.get("park-dialog").onclose();
    assert.equal(h.get("status").textContent, "", "nor does it come back after Cancel");
  }
});

test("Switch asks again when the background finds saved tabs to lose that the palette did not know (#423)", async () => {
  const contexts = olderContexts();
  contexts[0].drops = [];
  const h = await palette({
    contexts,
    replies: {
      "context.switch": ({drops}) => {
        contexts[0].drops = [{id: "x1", title: "Later"}];
        return drops ? {ok: true, result: {}} : {ok: false, error: "1", code: "savedTabsNotOpen", params: ["1"]};
      },
    },
  });
  const dialog = h.get("park-dialog");
  let opened = 0;
  dialog.showModal = () => {
    opened++;
  };
  h.type("trip");
  h.key("Enter", {ctrlKey: true});
  await settle();
  await settle();
  assert.equal(opened, 1);
  assert.equal(h.state.closed, false);
  assert.equal(h.get("status").textContent, "", "the question says it now (#523)");
  // The second half of a double click that answered the question before (#515).
  const allows = timeStamp => {
    let isAllowed = true;
    h.get("park-confirm").onclick({timeStamp, preventDefault: () => (isAllowed = false)});
    return isAllowed;
  };
  assert.deepEqual([allows(h.state.now + 200), allows(h.state.now + 1100)], [false, true]);
  dialog.returnValue = "park";
  await dialog.onclose();
  await settle();
  assert.deepEqual(h.sent("context.switch").at(-1), {windowId: WINDOW, contextId: "trip", drops: ["x1"]});
  assert.equal(h.state.closed, true);
});

// Storage order, as context.list returns it.
const unorderedContexts = () => [
  {id: "p-old", name: "Plan trip", windowId: null, tabs: 1, lastUsedAt: 10},
  {id: "o-old", name: "My plan", windowId: 71, tabs: 1, lastUsedAt: 20},
  {id: "here", name: "Here plan", windowId: WINDOW, tabs: 2, lastUsedAt: 5},
  {id: "p-none", name: "Attic plan", windowId: null, tabs: 1, lastUsedAt: 0},
  {id: "p-new", name: "Plan garden", windowId: null, tabs: 1, lastUsedAt: 90},
  {id: "o-new", name: "Plan work", windowId: 72, tabs: 1, lastUsedAt: 30},
];

test("switching lists the current context, then open and parked ones by recent use, also within search groups", async () => {
  const h = await palette({contexts: unorderedContexts()});
  assert.deepEqual(h.labels(), ["Here plan", "Plan work", "My plan", "Plan garden", "Plan trip", "Attic plan"]);
  assert.equal(h.run("active"), 0);
  h.type("plan");
  assert.deepEqual(h.labels(), ["Plan work", "Plan garden", "Plan trip", "Here plan", "My plan", "Attic plan"]);
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("context.open"), [{windowId: WINDOW, contextId: "o-new"}]);

  const all = await palette({scope: "all", contexts: unorderedContexts()});
  assert.deepEqual(all.labels().slice(0, 3), ["Here plan", "Plan work", "My plan"]);
});

test("Move to… lists open then parked destinations by recent use, without the source, and New context last", async () => {
  const h = await palette({scope: "tabs", contexts: unorderedContexts()});
  h.type("child page");
  h.key("ArrowRight");
  h.type("move to");
  h.key("Enter");
  assert.deepEqual(h.labels(), ["Plan work", "My plan", "Plan garden", "Plan trip", "Attic plan"]);
  assert.equal(h.run("active"), 0);
  h.type("plan");
  const labels = h.labels();
  assert.deepEqual(labels.slice(0, -1), ["Plan work", "Plan garden", "Plan trip", "My plan", "Attic plan"]);
  assert.equal(h.kinds().at(-1), "new-destination");
  h.key("Enter");
  await settle();
  assert.deepEqual(
    h.sent("tab.move").map(params => params.contextId),
    ["o-new"],
  );
});

for (const path of ["its row", "its actions"]) {
  test(`parking a context from ${path} lists it with the parked ones and highlights the first row`, async () => {
    const h = await palette({contexts: unorderedContexts()});
    const dialog = h.get("park-dialog");
    dialog.showModal = () => {};
    h.key("ArrowDown");
    if (path === "its row") h.key("Delete", {shiftKey: true});
    else {
      h.key("ArrowRight");
      h.type("park context");
      h.key("Enter");
    }
    dialog.returnValue = "park";
    await dialog.onclose();
    assert.deepEqual(h.labels(), ["Here plan", "My plan", "Plan garden", "Plan work", "Plan trip", "Attic plan"]);
    assert.equal(h.run("active"), 0);
    assert.equal(h.search.attributes["aria-activedescendant"], "result-0");
    h.key("Delete", {shiftKey: true});
    assert.equal(
      h.get("park-title").textContent,
      "Park “Here plan”?",
      "the park key does not reach the parked context",
    );
  });
}

test("parking with a query typed keeps the query and highlights the first match", async () => {
  const h = await palette({contexts: unorderedContexts()});
  const dialog = h.get("park-dialog");
  dialog.showModal = () => {};
  const park = async () => {
    h.key("Delete", {shiftKey: true});
    dialog.returnValue = "park";
    await dialog.onclose();
  };
  h.type("plan");
  for (let i = 0; i < 4; i++) h.key("ArrowDown");
  assert.equal(h.labels()[h.run("active")], "My plan");
  await park();
  assert.equal(h.search.value, "plan");
  assert.deepEqual(h.labels(), ["Plan work", "Plan garden", "Plan trip", "Here plan", "My plan", "Attic plan"]);
  assert.equal(h.run("active"), 0);
  h.key("Delete", {shiftKey: true});
  assert.equal(h.get("park-title").textContent, "Park “Plan work”?");
});

test("a context parked with no tabs no longer lists its blank tab (#162)", async () => {
  const h = await palette({
    scope: "commands",
    replies: {"context.park": () => ({ok: true, result: {saved: true, tabs: 0}})},
  });
  const dialog = h.get("park-dialog");
  dialog.showModal = () => {};
  h.type("park context");
  h.key("Enter");
  await settle();
  dialog.returnValue = "park";
  await dialog.onclose();
  assert.equal(h.run("contexts.find(context => context.id === 'here').tabs"), 0);
  assert.equal(h.run("tabs.filter(tab => tab.contextId === 'here').length"), 0);
});

test("a repeated Shift+Delete after parking never offers to delete the parked context (#83, #92)", async () => {
  const h = await palette({contexts: unorderedContexts()});
  const dialog = h.get("park-dialog");
  let opened = 0;
  dialog.showModal = () => {
    opened++;
  };
  h.type("plan work");
  h.key("Delete", {shiftKey: true});
  dialog.returnValue = "park";
  await dialog.onclose();
  assert.deepEqual(h.labels(), ["Plan work"]);
  assert.equal(opened, 1);
  assert.equal(h.key("Delete", {shiftKey: true}), true, "the key is still taken from the field");
  assert.equal(opened, 1, "no dialog opens for the context just parked");
  assert.doesNotMatch(h.get("preview").textContent, /Delete…/);
  assert.equal(h.get("status").textContent, "Parked “Plan work”.");

  h.type("plan");
  assert.notEqual(h.labels()[h.run("active")], "Plan work");
  for (let i = 0; i < h.labels().indexOf("Plan work"); i++) h.key("ArrowDown");
  assert.equal(h.labels()[h.run("active")], "Plan work");
  h.key("Delete", {shiftKey: true});
  assert.equal(opened, 1, "nor after the highlight moves away and back");
  assert.deepEqual(h.sent("context.delete"), []);
});

test("the preview outlines a context and a tab's branch", async () => {
  const h = await palette();
  h.key("ArrowDown");
  const preview = h.get("preview").textContent;
  assert.match(preview, /Docs.*Open/);
  assert.match(preview, /Docs index/);
  assert.doesNotMatch(preview, /Switch/, "Switch is only for parking the current context first");
  h.key("ArrowRight");
  assert.equal(h.labels()[0], "Open", "an open context's first action is named like its button");
  const tabs = await palette({scope: "tabs"});
  tabs.type("child page");
  assert.match(tabs.get("preview").textContent, /under “Home page”/);
  assert.match(tabs.get("preview").textContent, /Read later/);
});

test("the preview says that a window is older than its context, and what to do (#356)", async () => {
  const contexts = older => [{id: "c1", name: "Docs", tabs: 2, windowId: 1, lastUsedAt: 0, older}];
  const preview = async older => {
    const h = await palette({contexts: contexts(older)});
    h.type("@Docs");
    return h.get("preview").textContent;
  };
  assert.match(await preview(true), /This window is older than the saved context.*Parking saves this window/);
  assert.doesNotMatch(await preview(false), /older than/);
});

test("the preview of a saved context says how many tabs lost their deleted container (#271)", async () => {
  const containers = [
    {cookieStoreId: "firefox-container-1", name: "Work", colorCode: "#f4682c", iconUrl: "resource://c/briefcase.svg"},
  ];
  const preview = async (stores, {isOpen = false, ...options} = {}) => {
    const windowId = isOpen ? 9 : null;
    const h = await palette({
      containers,
      contexts: [{id: "c1", name: "Docs", tabs: stores.length, windowId, lastUsedAt: 0}],
      tabs: stores.map((cookieStoreId, index) => ({
        ...defaultTabs()[0],
        tabId: `d${index}`,
        windowId,
        contextId: "c1",
        parentId: null,
        cookieStoreId,
      })),
      ...options,
    });
    h.type("@Docs");
    await settle();
    const text = h.get("preview").textContent;
    // A screen reader reads the chosen result.
    const described = h.run("rowAt(active)").getAttribute("aria-description");
    assert.equal(/container|kontener/.test(described ?? ""), /container|kontener/.test(text));
    if (described) assert.ok(text.includes(described));
    return text;
  };
  const [gone, kept] = ["firefox-container-7", "firefox-container-1"];
  assert.match(
    await preview([gone, kept, null, "firefox-default"]),
    /1 tab will open without a container, because its container was deleted in Firefox\./,
  );
  assert.match(
    await preview([gone, "firefox-container-8", kept]),
    /2 tabs will open without a container, because their containers were deleted in Firefox\./,
  );
  const polish = [
    [1, /1 karta otworzy się bez kontenera, bo jej kontener usunięto/],
    [2, /2 karty otworzą się bez kontenera, bo ich kontenery usunięto/],
    [5, /5 kart otworzy się bez kontenera, bo ich kontenery usunięto/],
  ];
  for (const [count, text] of polish) assert.match(await preview(Array(count).fill(gone), {locale: "pl"}), text);
  // Nothing is lost, or nobody can know: open tabs have the container they have, and Firefox can have containers off.
  for (const [stores, options] of [
    [[kept, null]],
    [[gone], {isOpen: true}],
    [[gone], {containers: null}],
    [[gone], {isChrome: true}],
  ]) {
    assert.doesNotMatch(await preview(stores, options), /container/);
  }
});

test("tab search lists matches by last viewed, open tabs first, and the preview tells when a tab was viewed", async () => {
  const minute = 60000;
  const now = Date.now();
  const tabs = defaultTabs().map(tab => ({...tab, lastUsedAt: null}));
  const byId = Object.fromEntries(tabs.map(tab => [tab.tabId, tab]));
  byId.h1.lastUsedAt = now - minute;
  byId.h2.lastUsedAt = now - 30 * minute;
  byId.d1.lastUsedAt = now - 5 * minute;
  byId.d2.lastUsedAt = now - 3 * 60 * minute;
  byId.t1.lastUsedAt = now;
  const h = await palette({scope: "tabs", tabs});
  await settle();
  assert.deepEqual(h.labels(), ["Home page", "Docs index", "Child page", "Docs child"]);
  h.type("docs");
  assert.deepEqual(h.labels(), ["Docs index", "Docs child"]);
  assert.match(h.get("preview").textContent, /viewed 5 minutes ago/);
  h.type("home");
  assert.deepEqual(h.labels(), ["Home page"]);
  assert.doesNotMatch(h.get("preview").textContent, /viewed/, "the tab you are looking at has no last viewed time");
});

test("Copy URL on a placeholder tab copies the original page's URL", async () => {
  const tabs = [
    ...defaultTabs(),
    {
      tabId: "p1",
      title: "Settings",
      url: "about:preferences",
      windowId: 73,
      contextId: "docs",
      contextName: "Docs",
      parentId: "d1",
      note: "",
    },
  ];
  const h = await palette({scope: "tabs", tabs});
  h.type("settings");
  h.key("ArrowRight");
  h.type("copy url");
  h.key("Enter");
  await settle();
  assert.equal(h.state.clipboard, "about:preferences");
});

test("→ opens a tab's actions, Esc returns with the query, and actions target the tab's window", async () => {
  const h = await palette({scope: "tabs"});
  h.type("docs index");
  assert.equal(h.key("ArrowRight"), true);
  assert.equal(h.run("step.type"), "actions");
  assert.deepEqual(h.labels(), [
    "Go to tab",
    "Move to…",
    "Add to group…",
    "Copy URL",
    "Copy as Markdown",
    "Add note…",
    "Rename tab…",
    "Pin tab",
    "Mute tab",
    "Reload tab",
    "Duplicate tab",
    "New tab below",
    "New child tab",
    "Collapse child tabs",
    "Unload tab",
    "Close branch",
    "Close tab",
  ]);
  assert.match(h.get("crumb-title").textContent, /Docs index/);
  h.type("pin");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.pin"), [{windowId: 73, tabIds: ["d1"], pinned: true}]);

  const back = await palette({scope: "tabs"});
  back.type("docs index");
  back.key("ArrowRight");
  back.key("Escape");
  assert.equal(back.run("step"), null);
  assert.equal(back.search.value, "docs index");
  back.search.selectionStart = back.search.selectionEnd = 2;
  back.key("ArrowRight");
  assert.equal(back.run("step"), null, "→ only opens actions with the caret at the end");

  const branch = await palette({scope: "tabs"});
  branch.type("docs index");
  branch.key("ArrowRight");
  branch.type("close branch");
  branch.key("Enter");
  await settle();
  assert.deepEqual(branch.sent("tab.close"), [
    {windowId: 73, tabIds: ["d1"], contextId: "docs", includeDescendants: true},
  ]);
});

test("Move to… from a tab's actions moves it from its own window and Esc steps back one level", async () => {
  const h = await palette({scope: "tabs"});
  h.type("docs index");
  h.key("ArrowRight");
  h.type("move");
  h.key("Enter");
  assert.equal(h.run("step.type"), "move");
  assert.deepEqual(h.labels(), ["Here", "Trip"]);
  h.key("Escape");
  assert.equal(h.run("step.type"), "actions");
  assert.equal(h.search.value, "move");
  h.key("Enter");
  h.key("ArrowDown");
  h.key("d", {altKey: true, code: "KeyD"});
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.move"), [{windowId: 73, contextId: "trip", tabIds: ["d1"], includeDescendants: true}]);
});

test("Alt+D includes descendants wherever focus is in the move step", async () => {
  const h = await palette({scope: "tabs"});
  const altD = extra => h.windowKey({key: "∂", code: "KeyD", ctrlKey: false, altKey: true, ...extra});
  h.type("docs index");
  assert.equal(altD(), false, "Alt+D belongs to the move step");
  h.key("ArrowRight");
  h.type("move");
  h.key("Enter");
  h.type("trip");

  h.document.activeElement = h.document.body;
  assert.equal(altD({isComposing: true}), false);
  assert.equal(altD({ctrlKey: true}), false);
  assert.equal(h.run("step.descendants"), false);
  assert.equal(altD(), true);
  assert.equal(h.run("step.descendants"), true);
  assert.equal(h.document.activeElement, h.search, "Enter moves right after the toggle");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.move"), [{windowId: 73, contextId: "trip", tabIds: ["d1"], includeDescendants: true}]);
});

test("source, action and move keys are named the platform's way (#97, #92)", async () => {
  const shown = async platform => {
    const h = await palette({scope: "tabs", platform});
    const chips = ["bookmarks", "saved", "closed"].map(id => [
      h.get(`key-${id}`).textContent,
      h.get(`toggle-${id}`).title,
      h.get(`toggle-${id}`).attributes["aria-keyshortcuts"],
    ]);
    const keysOf = () =>
      Object.fromEntries(
        h.rows().flatMap(row => {
          const [caps] = row.children.find(node => node.className === "meta").children;
          return caps ? [[row.children[1].textContent, [caps.textContent, caps.attributes["aria-label"]]]] : [];
        }),
      );
    h.type("docs index");
    h.key("ArrowRight");
    const actions = keysOf();
    h.type("move");
    h.key("Enter");
    const option = h.get("preview").children.find(node => node.className === "option-row");
    const key = option.children.at(-1);
    const descendants = [key.textContent, key.attributes["aria-label"], option.children[0].attributes];
    return {chips, actions, descendants};
  };
  assert.deepEqual(await shown("MacIntel"), {
    chips: [
      ["⌘B", "Shortcut: Command+B", "Meta+B"],
      ["⌘P", "Shortcut: Command+P", "Meta+P"],
      ["⌘R", "Shortcut: Command+R", "Meta+R"],
    ],
    actions: {
      "Go to tab": ["↵", "Enter"],
      "Move to…": ["⇧⌘M", "Shift Command M"],
      "Add note…": ["⌘I", "Command I"],
      "Rename tab…": ["⌘E", "Command E"],
      "Duplicate tab": ["⌘D", "Command D"],
      "Close tab": ["⌘X", "Command X"],
    },
    descendants: ["⌘D", "Command D", {"aria-keyshortcuts": "Meta+D"}],
  });
  for (const platform of ["Linux x86_64", "Win32"]) {
    assert.deepEqual(await shown(platform), {
      chips: [
        ["CtrlB", "Shortcut: Ctrl+B", "Control+B"],
        ["CtrlP", "Shortcut: Ctrl+P", "Control+P"],
        ["CtrlR", "Shortcut: Ctrl+R", "Control+R"],
      ],
      actions: {
        "Go to tab": ["↵", "Enter"],
        "Move to…": ["CtrlShiftM", "Ctrl Shift M"],
        "Add note…": ["CtrlI", "Ctrl I"],
        "Rename tab…": ["CtrlE", "Ctrl E"],
        "Duplicate tab": ["CtrlD", "Ctrl D"],
        "Close tab": ["CtrlX", "Ctrl X"],
      },
      descendants: ["CtrlD", "Ctrl D", {"aria-keyshortcuts": "Control+D"}],
    });
  }
});

const letterKey = (h, letter, extra = {}) =>
  h.key(letter, {code: `Key${letter.toUpperCase()}`, ctrlKey: true, altKey: false, ...extra});

test("the preview names the close key only where it closes (#92)", async () => {
  for (const [platform, text] of [
    ["Linux x86_64", "CtrlX"],
    ["MacIntel", "⌘X"],
  ]) {
    const h = await palette({platform, scope: "all", stored: {"searchIncludeSavedContexts.v1": true}});
    const buttons = query => {
      h.type(query);
      const [head] = h.get("preview").children;
      return head.children.at(-1).children.map(button => button.textContent);
    };
    assert.ok(buttons("docs").includes(`${text}Park context`));
    assert.ok(buttons("docs index").includes(`${text}Close tab`));
    assert.deepEqual(buttons("trip").slice(-1), ["→All actions"]);
    assert.doesNotMatch(buttons("trip").join(), /Delete/);
    assert.deepEqual(buttons("saved flight"), ["↵Reopen context", "→All actions"]);
  }
});

test("Mod+X closes and parks, but cuts selected text and edits other fields (#92)", async () => {
  const h = await palette({scope: "tabs", stored: {"askBeforeParking.v1": false}});
  h.type("docs child");
  h.search.focus();
  h.search.select();
  assert.equal(letterKey(h, "x"), false, "the field cuts");
  assert.deepEqual(h.sent("tab.close"), []);
  h.search.selectionStart = h.search.selectionEnd;
  assert.equal(letterKey(h, "x", {isComposing: true}), false);
  assert.equal(letterKey(h, "x", {altKey: true, getModifierState: name => name === "AltGraph"}), false);
  assert.equal(letterKey(h, "x", {ctrlKey: false, metaKey: true}), false, "Super+X is no key on Linux");
  assert.deepEqual(h.sent("tab.close"), []);
  assert.equal(letterKey(h, "x"), true);
  await settle();
  assert.deepEqual(h.sent("tab.close"), [
    {windowId: 73, tabIds: ["d2"], contextId: "docs", includeFoldedBranches: true},
  ]);

  const parking = await palette({stored: {"askBeforeParking.v1": false}});
  parking.type("docs");
  letterKey(parking, "x");
  await settle();
  assert.equal(parking.sent("context.park").length, 1);
  letterKey(parking, "x");
  await settle();
  assert.equal(parking.sent("context.park").length, 1);
  letterKey(parking, "e");
  assert.equal(parking.run("step.type"), "rename");
  assert.equal(letterKey(parking, "x"), false, "a name field keeps its own cut");

  const mac = await palette({scope: "tabs", platform: "MacIntel"});
  assert.equal(letterKey(mac, "x"), false, "Control+X is not Command+X");
  assert.equal(letterKey(mac, "x", {ctrlKey: false, metaKey: true}), true);
  await settle();
  assert.equal(mac.sent("tab.close").length, 1);
});

test("nothing that can't be undone has a key: a saved context and its tabs (#92)", async () => {
  const h = await palette({scope: "all", stored: {"searchIncludeSavedContexts.v1": true}});
  let asked = 0;
  h.get("park-dialog").showModal = () => {
    asked++;
  };
  for (const [query, label, action] of [
    ["trip", "Trip", "Delete…"],
    ["saved flight", "Saved flight", "Remove from saved context"],
  ]) {
    for (const inActions of [false, true]) {
      h.type(query);
      assert.equal(h.labels()[0], label);
      if (inActions) h.key("ArrowRight");
      letterKey(h, "x");
      h.key("Delete", {shiftKey: true});
      if (!inActions) h.type("");
      if (!inActions) h.type(query);
      h.key("Backspace", {shiftKey: true});
      await settle();
      if (!inActions) continue;
      const row = h.rows().find(item => item.children[1].textContent === action);
      assert.ok(row, `${action} stays in the list`);
      assert.equal(row.children.find(node => node.className === "meta").textContent, "");
      h.key("Escape");
    }
  }
  assert.equal(asked, 0);
  assert.deepEqual([h.sent("context.delete"), h.sent("tab.close")], [[], []]);
});

test("Mod+D, Mod+E, F2, Mod+I and Mod+Shift+M run a result's own actions, also from its → list (#92)", async () => {
  const keys = {
    duplicate: h => letterKey(h, "d"),
    rename: h => letterKey(h, "e"),
    F2: h => h.key("F2"),
    note: h => letterKey(h, "i"),
    move: h => letterKey(h, "M", {shiftKey: true}),
  };
  const steps = {rename: "tab-name", F2: "tab-name", note: "note", move: "move"};
  for (const inActions of [false, true]) {
    for (const [name, press] of Object.entries(keys)) {
      const h = await palette({scope: "tabs"});
      h.type("docs child");
      if (inActions) h.key("ArrowRight");
      assert.equal(press(h), true, name);
      await settle();
      if (name === "duplicate") {
        assert.deepEqual(h.sent("tab.duplicate"), [{windowId: 73, tabIds: ["d2"]}]);
      } else assert.equal(h.run("step.type"), steps[name], name);
      if (name === "move") assert.deepEqual(structuredClone(h.run("step.tabs.map(tab => tab.id)")), ["d2"]);
    }
  }
  const context = await palette();
  context.type("docs");
  letterKey(context, "e");
  assert.equal(context.run("step.context.id"), "docs");
  context.key("Escape");
  letterKey(context, "i");
  assert.equal(context.run("step.type"), "note");
  context.run("goBack()");
  for (const other of ["duplicate", "move"]) {
    assert.equal(keys[other](context), true, `${other} is kept from Firefox`);
    assert.equal(context.run("step"), null);
  }
  const commands = await palette({scope: "commands"});
  for (const press of Object.values(keys)) assert.equal(press(commands), true);
  await settle();
  assert.equal(commands.run("step"), null);
  assert.deepEqual(commands.sent("tab.duplicate"), []);
});

test("held action keys, and ones pressed before the results or behind the park question, do nothing (#92)", async () => {
  const {replies, load} = heldReplies();
  const early = await palette({scope: "tabs", replies});
  const letters = ["x", "d", "e", "i"];
  const before = early.messages.length;
  for (const letter of [...letters, "b", "p", "r"]) assert.equal(letterKey(early, letter), true, letter);
  await load();
  assert.equal(early.run("step"), null);
  assert.deepEqual(
    early.messages.slice(before).filter(message => /close|duplicate/.test(message.method)),
    [],
  );
  assert.equal(early.get("toggle-saved").attributes["aria-pressed"], "false");

  const h = await palette({scope: "tabs"});
  for (const letter of letters) assert.equal(letterKey(h, letter, {repeat: true}), true, letter);
  h.key("F2", {repeat: true});
  h.get("park-dialog").open = true;
  for (const letter of [...letters, "p"]) assert.equal(letterKey(h, letter), true, letter);
  await settle();
  assert.equal(h.run("step"), null);
  assert.deepEqual([h.sent("tab.close"), h.sent("tab.duplicate")], [[], []]);
  assert.equal(h.get("toggle-saved").attributes["aria-pressed"], "false");
});

test("Mod+D includes descendants while moving and duplicates nothing (#92)", async () => {
  for (const [platform, extra] of [
    ["Linux", {}],
    ["MacIntel", {ctrlKey: false, metaKey: true}],
  ]) {
    const h = await palette({scope: "tabs", platform});
    h.type("docs index");
    letterKey(h, "M", {shiftKey: true, ...extra});
    assert.equal(letterKey(h, "d", extra), true);
    assert.equal(letterKey(h, "d", {...extra, repeat: true}), true);
    assert.equal(h.run("step.descendants"), true);
    h.type("trip");
    h.key("Enter");
    await settle();
    assert.equal(h.sent("tab.move")[0].includeDescendants, true);
    assert.deepEqual(h.sent("tab.duplicate"), []);
  }
});

test("on macOS Control+N and Control+P go down and up; elsewhere Ctrl+P is Parked contexts (#92)", async () => {
  const mac = await palette({platform: "MacIntel"});
  assert.equal(letterKey(mac, "n"), true);
  assert.equal(letterKey(mac, "n", {repeat: true}), true, "held, they go on");
  assert.equal(mac.run("active"), 2);
  assert.equal(letterKey(mac, "p"), true);
  assert.equal(mac.run("active"), 1);
  assert.equal(letterKey(mac, "n", {isComposing: true}), false);
  assert.equal(letterKey(mac, "n", {shiftKey: true}), false);
  assert.equal(mac.run("active"), 1);
  letterKey(mac, "i", {ctrlKey: false, metaKey: true});
  assert.equal(mac.windowKey({key: "n", code: "KeyN"}), false, "a note keeps its own line keys");

  const linux = await palette({scope: "tabs"});
  assert.equal(letterKey(linux, "n"), false);
  letterKey(linux, "p");
  await settle();
  assert.equal(linux.run("active"), 0);
  assert.equal(linux.get("toggle-saved").attributes["aria-pressed"], "true");
});

test("the old source keys with digits work while the source has its default (#92)", async () => {
  const digit = (h, number) => h.windowKey({key: "!", code: `Digit${number}`, shiftKey: true});
  for (const platform of ["Linux", "MacIntel"]) {
    const h = await palette({scope: "tabs", platform});
    assert.equal(digit(h, 1), true);
    await settle();
    assert.equal(h.get("toggle-saved").attributes["aria-pressed"], "true", platform);
    digit(h, 2);
    await settle();
    assert.equal(h.get("toggle-closed").attributes["aria-pressed"], "true", platform);
  }
  const custom = await palette({
    scope: "tabs",
    stored: {"searchShortcuts.v2": {saved: "Alt+X", bookmarks: "Control+Shift+2"}},
    granted: true,
  });
  assert.equal(digit(custom, 1), false);
  digit(custom, 2);
  await settle();
  assert.equal(custom.get("toggle-bookmarks").attributes["aria-pressed"], "true", "a chosen key comes first");
  assert.equal(custom.get("toggle-closed").attributes["aria-pressed"], "false");

  const mac = await palette({scope: "tabs", platform: "MacIntel"});
  assert.equal(mac.windowKey({key: "b", code: "KeyB"}), false, "Control+B is the text field's again on macOS");
});

test("each key of a shortcut has a cap of its own (#287)", async () => {
  for (const [platform, caps] of [
    ["MacIntel", ["⌘", "↵"]],
    ["Linux x86_64", ["Ctrl", "↵"]],
  ]) {
    const h = await palette({platform});
    h.type("trip");
    const find = node =>
      node.attributes?.role === "img" ? [node] : (node.children ?? []).flatMap(child => find(child));
    const [, switchTo] = find(h.get("preview"));
    assert.deepEqual(
      switchTo.children.map(cap => [cap.className, cap.textContent]),
      caps.map(cap => ["key", cap]),
    );
  }
});

test("Enter is read out by name, alone and with a modifier", async () => {
  const keys = node =>
    node.attributes?.role === "img"
      ? [[node.textContent, node.attributes["aria-label"]]]
      : (node.children ?? []).flatMap(child => keys(child));
  for (const [platform, locale, text, name] of [
    ["Linux x86_64", "en", "Ctrl↵", "Ctrl Enter"],
    ["Win32", "pl", "Ctrl↵", "Ctrl Enter"],
    ["MacIntel", "en", "⌘↵", "Command Enter"],
    ["MacIntel", "pl", "⌘↵", "Command Enter"],
  ]) {
    const h = await palette({platform, locale});
    h.type("trip");
    const buttons = keys(h.get("preview"));
    assert.deepEqual(buttons.slice(0, 2), [
      ["↵", "Enter"],
      [text, name],
    ]);
    assert.deepEqual(buttons.at(-1), ["→", "Right Arrow"]);
    h.key("ArrowRight");
    assert.deepEqual(h.rows().slice(0, 2).flatMap(keys), [
      ["↵", "Enter"],
      [text, name],
    ]);
    h.key("Escape");
    h.run("startContextNote(contexts[2])");
    await settle();
    assert.deepEqual(keys(h.get("preview"))[0], [text, name]);
  }
});

test("Firefox closes its popup with Esc, so the hints there don't promise a step back (#327)", async () => {
  const caps = node => (node.className === "hint-row" ? [node.textContent] : (node.children ?? []).flatMap(caps));
  const last = h => h.get("key-hints").children.at(-1).textContent;
  for (const [locale, isFirefox, footer, preview] of [
    ["en", true, "esc close", "esc Close without saving"],
    ["pl", true, "esc zamknij", "esc Zamknij bez zapisywania"],
    ["en", false, "esc back", "esc Back"],
  ]) {
    const h = await palette({scope: "tabs", isFirefox, locale});
    const steps = {F2: "F2", note: "i"};
    for (const [name, key] of Object.entries(steps)) {
      h.type("docs index");
      const code = name === "note" ? {code: "KeyI", ctrlKey: true} : {};
      assert.equal(h.key(key, code), true, name);
      await settle();
      assert.equal(last(h), footer, name);
      assert.ok(caps(h.get("preview")).at(-1).endsWith(preview), name);
      h.get("back").onclick();
    }
    h.key("ArrowRight");
    assert.equal(last(h).startsWith("←"), true, "a list steps back with ←");
    h.get("back").onclick();
    h.run("startContextNote(contexts[0], true)");
    await settle();
    assert.equal(last(h), footer, "archiving");
    assert.ok(caps(h.get("preview")).at(-1).endsWith(preview), "beside Archive");
  }
});

test("Enter is offered only while something is highlighted", async () => {
  const hints = h => h.get("key-hints").children.map(node => node.textContent);
  const buttons = node =>
    (node.tagName === "BUTTON" ? 1 : 0) + (node.children ?? []).reduce((n, c) => n + buttons(c), 0);
  const nothing = h => {
    assert.equal(h.search.getAttribute("aria-activedescendant"), null);
    assert.equal(buttons(h.get("preview")), 0);
    const before = h.messages.length;
    h.key("Enter");
    assert.equal(h.messages.length, before);
    return hints(h);
  };
  for (const scope of ["all", "contexts", "commands", "tabs"]) {
    const h = await palette({scope});
    assert.match(hints(h)[0], /^↵ /, scope);
    h.type("nothing like it");
    assert.deepEqual(nothing(h), ["⇥ scope"], scope);
  }
  const actions = await palette({scope: "tabs"});
  actions.type("docs index");
  actions.key("ArrowRight");
  assert.deepEqual(hints(actions), ["↵ go to tab", "← back"]);
  actions.type("nothing like it");
  assert.deepEqual(nothing(actions), ["← back"]);

  const move = await palette({scope: "commands", contexts: []});
  await move.run('commandEntries().find(entry => entry.id === "move").run()');
  assert.deepEqual(nothing(move), ["← back"]);
  move.type("Fresh");
  assert.deepEqual(hints(move), ["↵ create and move", "← back"]);

  const group = await palette({scope: "commands"});
  await group.run('commandEntries().find(entry => entry.id === "add-to-group").run()');
  await settle();
  group.type("n".repeat(201));
  assert.deepEqual(nothing(group), ["← back"]);
});

const emptyText = h =>
  h
    .get("results")
    .children.filter(row => row.className === "empty")
    .map(row => row.textContent);

test("without named contexts, Contexts offers to name this window (#116)", async () => {
  for (const [locale, text, label] of [
    ["en", "No contexts yet. Name this window to create one.", "Name this window"],
    ["pl", "Nie ma jeszcze kontekstów. Nazwij to okno, aby utworzyć pierwszy.", "Nazwij to okno"],
  ]) {
    const h = await palette({contexts: [], locale});
    assert.deepEqual(emptyText(h), [text]);
    assert.deepEqual(h.labels(), [label]);
    assert.match(h.get("preview").textContent, new RegExp(label));
    h.type("work");
    assert.deepEqual(emptyText(h), [text], "a query has nothing to match either");
    h.key("Enter");
    assert.equal(h.run("step.type"), "rename");
    h.type("Work");
    h.key("Enter");
    await settle();
    assert.deepEqual(h.sent("context.bind"), [{name: "Work", windowId: WINDOW}]);
  }
  const named = await palette();
  assert.deepEqual(emptyText(named), []);
  named.type("nothing like it");
  assert.deepEqual(emptyText(named), ["No matches."]);
});

test("the Contexts view doesn't claim there are no contexts when they failed to load", async () => {
  const h = await palette({replies: {"context.list": () => ({ok: false, error: "Storage failed"})}});
  h.type("work");
  assert.deepEqual(emptyText(h), ["No matches."]);
  assert.deepEqual(h.labels(), []);
});

test("Move to… without another context asks for a name and still shows what moves (#116)", async () => {
  const here = defaultContexts().slice(0, 1);
  for (const [locale, contexts, text] of [
    ["en", [], "Type a name to create a context."],
    ["en", here, "Type a name to create a context."],
    ["pl", [], "Wpisz nazwę, aby utworzyć kontekst."],
  ]) {
    const h = await palette({scope: "commands", contexts, locale});
    await h.run('commandEntries().find(entry => entry.id === "move").run()');
    assert.equal(h.run("step.type"), "move");
    assert.deepEqual(emptyText(h), [text]);
    assert.match(h.get("preview").textContent, /Home page/);
    assert.equal(h.get("preview").children.at(-1).className, "option-row");
    h.type("Fresh");
    assert.deepEqual(emptyText(h), []);
    h.key("Enter");
    await settle();
    assert.deepEqual(
      h.sent("tab.move").map(({newContextName}) => newContextName),
      ["Fresh"],
    );
  }
  const h = await palette({scope: "commands"});
  await h.run('commandEntries().find(entry => entry.id === "move").run()');
  h.type("n".repeat(81));
  assert.deepEqual(emptyText(h), ["No destinations match."]);
});

test("holding Alt+D toggles Include descendants once and types nothing", async () => {
  const h = await palette({scope: "tabs"});
  h.type("docs index");
  h.key("ArrowRight");
  h.type("move");
  h.key("Enter");
  h.type("trip");
  const altD = repeat => h.key("∂", {code: "KeyD", altKey: true, repeat});
  altD(false);
  assert.equal(altD(true), true, "a repeated key must not reach the field");
  assert.equal(h.run("step.descendants"), true);
  altD(false);
  altD(true);
  assert.equal(h.run("step.descendants"), false);
});

test("palette commands use the sidebar selection in order, or the active tab alone", async () => {
  const selection = [
    {id: "second", title: "Tab [B]", url: "https://example.com/b"},
    {id: "first", title: "Tab A", url: "https://example.com/a"},
  ];
  const h = await palette({scope: "commands", selection});
  const runLabel = async label => {
    h.type(label);
    assert.equal(h.labels()[0], label);
    h.key("Enter");
    await settle();
  };
  await runLabel("Copy selected tabs as Markdown");
  assert.equal(h.state.clipboard, "[Tab \\[B\\]](<https://example.com/b>)\n[Tab A](<https://example.com/a>)");
  await runLabel("Close selected tabs");
  assert.deepEqual(h.sent("tab.close"), [{windowId: WINDOW, tabIds: ["second", "first"], includeFoldedBranches: true}]);
  await runLabel("Move selected tabs to…");
  assert.equal(h.get("crumb-title").textContent, "Move 2 tabs to…");
  h.type("trip");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.move"), [
    {windowId: WINDOW, contextId: "trip", tabIds: ["second", "first"], includeDescendants: false},
  ]);

  const toggling = await palette({scope: "commands", selection});
  toggling.type("Select tabs in the sidebar");
  toggling.key("Enter");
  await settle();
  assert.equal(toggling.state.toggled, true);

  const alone = await palette({scope: "commands"});
  alone.type("Close tab");
  alone.key("Enter");
  await settle();
  assert.deepEqual(alone.sent("tab.close"), [{windowId: WINDOW, tabIds: ["h1"], includeFoldedBranches: true}]);
  assert.equal(alone.labels().includes("Select tabs in the sidebar"), false);
});

test("the new tab commands follow the existing ones and use the selection, or the active tab", async () => {
  const selection = ["h2", "h1"].map(id => ({id, title: id, url: `https://example.com/${id}`}));
  const tabs = defaultTabs();
  Object.assign(tabs[0], {pinned: true, muted: true});
  const listed = (await palette({scope: "commands", selection, tabs})).labels();
  assert.deepEqual(listed.slice(0, 18), [
    "New tab",
    "Duplicate selected tabs",
    "Pin selected tabs",
    "Unpin selected tabs",
    "Move selected tabs to…",
    "Add selected tabs to group…",
    "Copy URLs of selected tabs",
    "Copy selected tabs as Markdown",
    "Close selected tabs",
    "New tab below",
    "New child tab",
    "Collapse child tabs",
    "Reload selected tabs",
    "Mute selected tabs",
    "Unmute selected tabs",
    "Unload selected tabs",
    "Reopen closed tab",
    "New context",
  ]);

  const sent = async (label, method, options = {}) => {
    const h = await palette({scope: "commands", tabs, ...options});
    h.type(label);
    assert.equal(h.labels()[0], label);
    h.key("Enter");
    await settle();
    assert.equal(h.state.closed, true, `${label} closes the palette`);
    return h.sent(method);
  };
  const windowId = WINDOW;
  const tabIds = ["h2", "h1"];
  const newTab = {windowId, url: "about:newtab"};
  assert.deepEqual(await sent("New tab below", "tab.open", {selection}), [{...newTab, afterId: "h1"}]);
  assert.deepEqual(await sent("New child tab", "tab.open", {selection}), [{...newTab, parentId: "h1"}]);
  assert.deepEqual(await sent("Reload selected tabs", "tab.reload", {selection}), [{windowId, tabIds}]);
  assert.deepEqual(await sent("Mute selected tabs", "tab.mute", {selection}), [{windowId, tabIds, muted: true}]);
  assert.deepEqual(await sent("Unmute selected tabs", "tab.mute", {selection}), [{windowId, tabIds, muted: false}]);
  assert.deepEqual(await sent("New tab below", "tab.open"), [{...newTab, afterId: "h1"}]);
  assert.deepEqual(await sent("New child tab", "tab.open"), [{...newTab, parentId: "h1"}]);
  assert.deepEqual(await sent("Reload tab", "tab.reload"), [{windowId, tabIds: ["h1"]}]);
  assert.deepEqual(await sent("Reopen closed tab", "tab.closed.restore"), [{windowId, latest: true}]);
  assert.deepEqual(await sent("Go to previous tab", "tab.previous", {selection}), [{windowId}]);

  const failing = await palette({
    scope: "commands",
    replies: {"tab.closed.restore": () => ({ok: false, error: "English", code: "noClosedTab", params: []})},
  });
  failing.type("Reopen closed tab");
  failing.key("Enter");
  await settle();
  assert.equal(failing.state.closed, false);
  assert.equal(failing.get("status").textContent, "No closed tab to reopen in this window.");
});

const selected = id => {
  const {title, url} = defaultTabs().find(tab => tab.tabId === id);
  return {id, title, url};
};

// Runs a command by its label and returns what the background and the sidebar were asked for.
async function runCommand(label, options = {}) {
  const h = await palette({scope: "commands", ...options});
  h.type(label);
  assert.equal(h.labels()[0], label);
  const preview = h.get("preview").textContent;
  h.key("Enter");
  await settle();
  return {h, preview};
}

test("Unload tab unloads the selection, and is listed only when a tab can be unloaded (#114)", async () => {
  const {h, preview} = await runCommand("Unload tab", {selection: [selected("h2")]});
  assert.match(preview, /Applies to the sidebar selection:Child page/);
  assert.deepEqual(h.sent("tab.unload"), [{windowId: WINDOW, tabIds: ["h2"]}]);
  assert.equal(h.state.closed, true);
  const both = await runCommand("Unload selected tabs", {selection: [selected("h1"), selected("h2")]});
  assert.deepEqual(both.h.sent("tab.unload"), [{windowId: WINDOW, tabIds: ["h1", "h2"]}]);

  const unloaded = defaultTabs().map(tab => (tab.tabId === "h2" ? {...tab, discarded: true} : tab));
  for (const options of [{}, {selection: [selected("h1")]}, {selection: [selected("h2")], tabs: unloaded}]) {
    const listed = await palette({scope: "commands", ...options});
    assert.ok(!listed.labels().some(label => label.startsWith("Unload")), JSON.stringify(options.selection));
  }
});

test("Close branch and Move branch to… act on the active or the one selected tab with child tabs (#114)", async () => {
  for (const options of [{}, {selection: [selected("h1")]}]) {
    const {h} = await runCommand("Close branch", options);
    assert.deepEqual(h.sent("tab.close"), [{windowId: WINDOW, tabIds: ["h1"], includeDescendants: true}]);
    const move = await runCommand("Move branch to…", options);
    move.h.type("trip");
    move.h.key("Enter");
    await settle();
    assert.deepEqual(move.h.sent("tab.move"), [
      {windowId: WINDOW, contextId: "trip", tabIds: ["h1"], includeDescendants: true},
    ]);
  }
  for (const selection of [[selected("h2")], [selected("h1"), selected("h2")]]) {
    const listed = await palette({scope: "commands", selection});
    assert.ok(!listed.labels().some(label => /branch/.test(label)));
  }
});

test("the note command follows the sidebar selection like Rename tab… (#114)", async () => {
  const active = await runCommand("Add note…");
  assert.deepEqual(active.h.sent("tab.note.get"), [{windowId: WINDOW, contextId: "here", tabId: "h1"}]);
  const {h, preview} = await runCommand("Edit note…", {selection: [selected("h2")]});
  assert.match(preview, /Applies to the sidebar selection:Child page/);
  assert.equal(h.run("step.type"), "note");
  assert.deepEqual(h.sent("tab.note.get"), [{windowId: WINDOW, contextId: "here", tabId: "h2"}]);
  const several = await palette({scope: "commands", selection: [selected("h1"), selected("h2")]});
  assert.ok(!several.labels().some(label => /^(Add|Edit) note…|^Rename.* tab…/.test(label)));
});

test("Show note, Select tab and Select visible tabs run in the open sidebar (#114)", async () => {
  const tabs = defaultTabs().map(tab => ({...tab, note: "Read later"}));
  const calls = async (label, options) => (await runCommand(label, {tabs, ...options})).h.state.sidebarCalls;
  assert.deepEqual(await calls("Show note", {selection: []}), [["toggleNote", "h1"]]);
  assert.deepEqual(await calls("Hide note", {selection: [selected("h2")], shownNotes: ["h2"]}), [["toggleNote", "h2"]]);
  assert.deepEqual(await calls("Select tab", {selection: []}), [["toggleSelected", "h1"]]);
  assert.deepEqual(await calls("Deselect tab", {selection: [selected("h2")]}), [["toggleSelected", "h2"]]);
  assert.deepEqual(await calls("Select visible tabs", {selection: []}), [["toggleVisibleTabs"]]);
  assert.deepEqual(await calls("Deselect visible tabs", {selection: [selected("h2")], visibleSelected: true}), [
    ["toggleVisibleTabs"],
  ]);
  const matching = async options =>
    (await palette({scope: "commands", tabs, ...options}))
      .labels()
      .filter(label => /^(Show|Hide) note$|^(Des|S)elect (visible )?tabs?$/.test(label));
  assert.deepEqual(await matching({}), [], "nothing to run them in without the sidebar");
  assert.deepEqual(await matching({selection: [selected("h1"), selected("h2")]}), ["Select visible tabs"]);
  // A row in a collapsed branch, and a search of the sidebar that finds nothing.
  assert.ok(!(await matching({selection: [], hiddenRows: ["h1"]})).includes("Show note"));
  assert.ok(!(await matching({selection: [], nothingVisible: true})).includes("Select visible tabs"));
  const always = {selection: [], stored: {"sidebarAlwaysShowNotes.v1": true}};
  assert.deepEqual(await matching(always), ["Select tab", "Select visible tabs"]);
});

test("Show group note toggles the note of the active tab's group in the sidebar (#114)", async () => {
  const tabs = defaultTabs().map(tab => (tab.windowId === WINDOW ? {...tab, groupId: 5} : tab));
  const group = {id: 5, title: "Trees", color: "blue", collapsed: false, note: "Oaks"};
  const options = {tabs, tabGroups: [group], selection: []};
  assert.deepEqual((await runCommand("Show group note", options)).h.state.sidebarCalls, [["toggleNote", "group-5"]]);
  await runCommand("Hide group note", {...options, shownNotes: ["group-5"]});
  for (const other of [{tabGroups: [{...group, note: ""}]}, {hiddenRows: ["group-5"]}]) {
    const without = await palette({scope: "commands", ...options, ...other});
    assert.ok(!without.labels().includes("Show group note"));
  }
});

test('"unload" never finds Reload tab, also where Unload tab isn\'t offered (#365)', async () => {
  for (const [locale, queries, unload] of [
    ["en", ["unl", "unload", "unloaded"], "Unload tab"],
    ["pl", ["zwoln", "zwolnij", "zwolnione"], "Zwolnij kartę"],
  ]) {
    for (const query of queries) {
      const idle = await palette({scope: "commands", locale});
      idle.type(query);
      assert.deepEqual(idle.labels(), [], `${locale} ${query}`);
    }
    const h = await palette({scope: "commands", locale, selection: [selected("h2")]});
    h.type(queries[1]);
    assert.deepEqual(h.labels(), [unload]);
  }
});

test("the new tab commands show the one tab they use (#114)", async () => {
  const selection = [selected("h1"), selected("h2")];
  for (const label of ["New tab below", "New child tab"]) {
    const {preview} = await runCommand(label, {selection});
    assert.match(preview, /Applies to the sidebar selection:Child page$/);
    assert.match((await runCommand(label)).preview, /Applies to the active tab:Home page$/);
  }
});

test("commands change the lines between tabs and what moving tabs shows, like Settings (#114)", async () => {
  for (const [on, off, key] of [
    ["Show lines between tabs", "Hide lines between tabs", "sidebarTabDividers.v1"],
    [
      "Switch to the destination after moving tabs",
      "Don’t switch to the destination after moving tabs",
      "followMovedTabs.v1",
    ],
  ]) {
    assert.equal((await runCommand(on)).h.values[key], true);
    assert.equal((await runCommand(off, {stored: {[key]: true}})).h.values[key], false);
  }
});

test("commands choose the density and where new tabs open, starting at the current choice (#114)", async () => {
  for (const [label, key, stored, choices, current, next, value] of [
    [
      "Choose sidebar density…",
      "sidebarDensity.v1",
      "compact",
      ["Compact", "Default", "Comfortable"],
      0,
      "Comfortable",
      "comfortable",
    ],
    [
      "Choose where new tabs open…",
      "newTabPosition.v1",
      "below",
      ["At the end of the window", "As a child of the current tab", "Below the current tab"],
      2,
      "As a child of the current tab",
      "child",
    ],
  ]) {
    const {h} = await runCommand(label, {stored: {[key]: stored}});
    assert.deepEqual(h.labels(), choices);
    assert.equal(h.run("active"), current);
    assert.match(h.rows()[current].textContent, /Current setting$/);
    h.type(next);
    h.key("Enter");
    await settle();
    assert.equal(h.values[key], value);
    assert.equal(h.state.closed, true);
  }
});

test("common searches run the command they did before the new ones, and never close a tab (#114)", async () => {
  const open = {selection: []};
  const childless = {selection: [], tabs: defaultTabs().map(tab => ({...tab, active: tab.tabId === "h2"}))};
  const noted = {selection: [], tabs: defaultTabs().map(tab => ({...tab, note: "Oaks"}))};
  for (const [locale, options, searches] of [
    ["en", {}, {child: "New child tab", "child tab": "New child tab", "child tabs": "Collapse child tabs"}],
    ["en", open, {child: "New child tab", "child tabs": "Collapse child tabs", sidebar: "Toggle sidebar"}],
    ["en", noted, {show: "Show all notes", select: "Select tabs in the sidebar", choose: "Choose automatic approvals"}],
    [
      "pl",
      open,
      {
        podrzędne: "Zwiń karty podrzędne",
        podrz: "Nowa karta podrzędna",
        przenies: "Przenieś kartę do…",
        pokaz: "Pokaż wszystkie notatki",
        panel: "Pokaż/ukryj panel boczny",
      },
    ],
    ["pl", {}, {podrzedne: "Zwiń karty podrzędne", podrz: "Nowa karta podrzędna", przenies: "Przenieś kartę do…"}],
    ["pl", noted, {pokaz: "Pokaż wszystkie notatki", pokaż: "Pokaż/ukryj panel boczny"}],
  ]) {
    const h = await palette({scope: "commands", locale, ...options});
    for (const [query, first] of Object.entries(searches)) {
      h.type(query);
      assert.equal(h.labels()[0], first, `${locale} ${query}`);
    }
  }
  // A verb with the singular or the plural. Park context has "close" and "tabs" in its description.
  const child = {selection: [selected("h2")]};
  const group = {id: 5, title: "Trees", color: "blue", collapsed: false, note: ""};
  const grouped = {
    selection: [],
    tabGroups: [group],
    tabs: defaultTabs().map(tab => (tab.windowId === WINDOW ? {...tab, groupId: 5} : tab)),
  };
  for (const [locale, options, searches] of [
    [
      "en",
      {},
      {
        "close tab": "Close tab",
        "close tabs": "Close tab",
        "close branch": "Close branch",
        "close context": "Park context",
        "move tab": "Move tab to…",
        "park context": "Park context",
        "archive context": "Archive context…",
        "new context": "New context",
        "add note": "Add note…",
      },
    ],
    ["en", child, {"close tab": "Close selected tab", "close tabs": "Close selected tab"}],
    ["en", grouped, {"close group": "Close group", "close tabs": "Close tab", "remove group": "Remove from group"}],
    [
      "pl",
      {},
      {
        "zamknij kartę": "Zamknij kartę",
        "zamknij karte": "Zamknij kartę",
        "zamknij karty": "Zamknij kartę",
        "zamknij gałąź": "Zamknij gałąź",
        "zamknij kontekst": "Zaparkuj kontekst",
        "przenieś kartę": "Przenieś kartę do…",
        "zaparkuj kontekst": "Zaparkuj kontekst",
        "nowy kontekst": "Nowy kontekst",
        "dodaj notatkę": "Dodaj notatkę…",
      },
    ],
    ["pl", child, {"zamknij kartę": "Zamknij zaznaczoną kartę", "zamknij karty": "Zamknij zaznaczoną kartę"}],
    ["pl", grouped, {"zamknij grupę": "Zamknij grupę", "zamknij karty": "Zamknij kartę"}],
  ]) {
    const h = await palette({scope: "commands", locale, ...options});
    for (const [query, first] of Object.entries(searches)) {
      h.type(query);
      assert.equal(h.labels()[0], first, `${locale} ${query}`);
    }
  }
  // Closing is found by the name only, also where no other command matches.
  for (const [locale, queries] of Object.entries({
    en: ["child tabs", "folded", "descendants"],
    pl: ["podrzędne", "podrzedne", "zwiniętych", "potomne"],
  })) {
    for (const options of [{}, childless, {selection: [selected("h2")]}]) {
      const h = await palette({scope: "commands", locale, ...options});
      for (const query of queries) {
        h.type(query);
        assert.ok(!h.labels().some(label => /^(Close|Zamknij)/.test(label)), `${locale} ${query}`);
      }
    }
  }
});

test("common searches start with the command they name, also in Polish (#114)", async () => {
  const tabs = defaultTabs();
  tabs[0].note = "Oaks";
  for (const [locale, searches] of Object.entries({
    en: {
      close: ["Close tab", "Close branch"],
      "new tab": ["New tab", "New tab below", "New child tab"],
      move: ["Move tab to…", "Move branch to…"],
      note: ["Edit note…", "Add context note…"],
      select: ["Select tabs in the sidebar", "Select tab", "Select visible tabs"],
      fold: ["Collapse child tabs"],
      settings: ["Settings"],
      density: ["Choose sidebar density…"],
    },
    pl: {
      zamknij: ["Zamknij kartę", "Zamknij gałąź"],
      "nowa karta": ["Nowa karta", "Nowa karta poniżej", "Nowa karta podrzędna"],
      przejdź: ["Przejdź do poprzedniej karty"],
      zwin: ["Zwiń karty podrzędne"],
      gestosc: ["Wybierz gęstość panelu bocznego…"],
    },
  })) {
    const h = await palette({scope: "commands", tabs, locale, selection: []});
    for (const [query, first] of Object.entries(searches)) {
      h.type(query);
      assert.deepEqual(h.labels().slice(0, first.length), first, query);
    }
  }
  const usage = {
    "palette.usage": () => ({ok: true, result: {"select-visible": {count: 9}, "new-tab-below": {count: 9}}}),
  };
  const often = await palette({scope: "commands", selection: [], replies: usage});
  for (const [query, first] of [
    ["select tab", "Select tab"],
    ["new tab", "New tab"],
    ["select", "Select visible tabs"],
  ]) {
    often.type(query);
    assert.equal(often.labels()[0], first, "the exact name comes before a command that is used more");
  }
  const unload = await palette({scope: "commands", selection: [selected("h2")]});
  unload.type("suspend");
  assert.deepEqual(unload.labels(), ["Unload tab"]);
});

test("a tab's actions reload, mute, and open a new tab in that tab's window", async () => {
  const tabs = defaultTabs();
  tabs.find(tab => tab.tabId === "d1").muted = true;
  const run = async (query, label) => {
    const h = await palette({scope: "tabs", tabs, replies: {"tab.open": () => ({ok: true, result: {id: "new"}})}});
    h.type(query);
    h.key("ArrowRight");
    h.type(label);
    assert.equal(h.labels()[0], label);
    h.key("Enter");
    await settle();
    return h;
  };
  const live = {windowId: 73, tabIds: ["d1"]};
  assert.deepEqual((await run("docs index", "Reload tab")).sent("tab.reload"), [live]);
  assert.deepEqual((await run("docs index", "Unmute tab")).sent("tab.mute"), [{...live, muted: false}]);
  const elsewhere = await run("docs index", "New tab below");
  assert.deepEqual(elsewhere.sent("tab.open"), [{windowId: 73, url: "about:newtab", afterId: "d1"}]);
  assert.deepEqual(elsewhere.sent("tab.reveal"), [{windowId: 73, tabId: "new"}], "shows the window with the new tab");
  assert.deepEqual((await run("child page", "New tab below")).sent("tab.reveal"), []);
  const childElsewhere = await run("docs index", "New child tab");
  assert.deepEqual(childElsewhere.sent("tab.open"), [{windowId: 73, url: "about:newtab", parentId: "d1"}]);
  assert.deepEqual(
    childElsewhere.sent("tab.reveal"),
    [{windowId: 73, tabId: "new"}],
    "shows the window with the new child tab",
  );
  assert.deepEqual((await run("child page", "New child tab")).sent("tab.reveal"), []);
});

test("rename checks names, renames any context, and names an unnamed window", async () => {
  const h = await palette();
  h.type("docs");
  h.key("ArrowRight");
  h.type("rename");
  h.key("Enter");
  assert.equal(h.run("step.type"), "rename");
  assert.equal(h.search.value, "Docs");
  h.type("here");
  assert.match(h.get("preview").textContent, /already in use/);
  h.key("Enter");
  h.type("He\u200bre");
  assert.match(h.get("preview").textContent, /“He\u200bre” looks the same as “Here”, which is in use/);
  h.key("Enter");
  assert.deepEqual(h.sent("context.rename"), [], "nor a name that only looks the same (#26)");
  h.type("  Reference ");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("context.rename"), [{windowId: WINDOW, contextId: "docs", name: "Reference"}]);

  const unnamed = await palette({scope: "commands", contexts: [{id: "trip", name: "Trip", windowId: null, tabs: 1}]});
  unnamed.type("name this window");
  unnamed.key("Enter");
  await settle();
  unnamed.type("Fresh");
  unnamed.key("Enter");
  await settle();
  assert.deepEqual(unnamed.sent("context.bind"), [{windowId: WINDOW, name: "Fresh"}]);
});

test("a context's own name is accepted although another one looks the same (#26)", async () => {
  const h = await palette({
    contexts: [
      {id: "one", name: "Q1", windowId: null, tabs: 1},
      {id: "two", name: "Q①", windowId: null, tabs: 1},
    ],
  });
  h.type("Q①");
  h.key("ArrowRight");
  h.type("rename");
  h.key("Enter");
  assert.equal(h.search.value, "Q①");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("context.rename"), [{windowId: WINDOW, contextId: "two", name: "Q①"}]);
});

test("New context asks for a name, checks it, and opens a new named window", async () => {
  const h = await palette({scope: "commands"});
  h.type("new context");
  assert.equal(h.labels()[0], "New context");
  h.key("Enter");
  await settle();
  assert.equal(h.run("step.type"), "rename");
  assert.equal(h.search.value, "");
  assert.match(h.get("crumb-title").textContent, /New context/);
  h.key("Enter");
  assert.deepEqual(h.sent("context.create"), []);
  assert.match(h.get("status").textContent, /Enter a name/);
  h.type("DOCS");
  assert.match(h.get("preview").textContent, /already in use/);
  h.key("Enter");
  assert.deepEqual(h.sent("context.create"), []);
  h.type("  Errands ");
  assert.match(h.get("preview").textContent, /Creates “Errands”/);
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("context.create"), [{windowId: WINDOW, name: "Errands"}]);
  assert.deepEqual(h.sent("context.bind"), []);
});

test("Park context parks the current window's context after confirmation", async () => {
  const h = await palette({scope: "commands"});
  const dialog = h.get("park-dialog");
  let shown = 0;
  dialog.showModal = () => {
    shown++;
  };
  h.type("save close");
  assert.ok(h.labels().includes("Park context"), "the command is found by what it does");
  h.type("park");
  assert.equal(h.labels()[0], "Park context");
  h.key("Enter");
  await settle();
  assert.equal(shown, 1);
  assert.equal(h.get("park-title").textContent, "Park “Here”?");
  assert.equal(h.get("park-confirm").textContent, "Park context");
  dialog.returnValue = "cancel";
  await dialog.onclose();
  assert.deepEqual(h.sent("context.park"), []);
  assert.equal(h.document.activeElement, h.search);

  h.key("Enter");
  await settle();
  dialog.returnValue = "park";
  await dialog.onclose();
  assert.deepEqual(h.sent("context.park"), [{windowId: WINDOW, contextId: "here"}]);
});

test("with Ask before parking off, every way to park parks at once, but deleting still asks (#74)", async () => {
  const stored = {"askBeforeParking.v1": false};
  const parkWith = async (steps, options = {}) => {
    const h = await palette({stored, ...options});
    let shown = 0;
    h.get("park-dialog").showModal = () => {
      shown++;
    };
    await steps(h);
    await settle();
    return {h, shown};
  };
  for (const [name, steps] of [
    ["Shift+Delete on the row", ["type:docs", "Delete+shift"]],
    ["the row's actions", ["type:docs", "ArrowRight", "type:park context", "Enter"]],
    ["the command", ["type:park context", "Enter"]],
  ]) {
    const press = h => {
      for (const step of steps) {
        if (step.startsWith("type:")) h.type(step.slice(5));
        else if (step === "Delete+shift") h.key("Delete", {shiftKey: true});
        else h.key(step);
      }
    };
    const {h, shown} = await parkWith(press, name === "the command" ? {scope: "commands"} : {});
    assert.equal(shown, 0, name);
    assert.equal(h.sent("context.park").length, 1, name);
    assert.match(h.get("status").textContent, /^Parked “/, name);
  }

  const unnamed = await parkWith(
    async h => {
      h.type("park");
      h.key("Enter");
      await settle();
      h.type("Errands");
      h.key("Enter");
    },
    {scope: "commands", contexts: defaultContexts().slice(1)},
  );
  assert.equal(unnamed.shown, 0);
  assert.deepEqual(unnamed.h.sent("context.park"), [{windowId: WINDOW, name: "Errands"}]);

  const deleting = await parkWith(h => {
    h.type("trip");
    chooseAction(h, "Delete…");
  });
  assert.equal(deleting.shown, 1, "deleting a saved context still asks");
  assert.deepEqual(deleting.h.sent("context.delete"), []);
});

test("after a park reply that the window is still open, a late close of that window parks the context (#86)", async () => {
  const h = await palette({
    stored: {"askBeforeParking.v1": false},
    replies: {
      "context.park": () => ({
        ok: false,
        error: "The tabs were saved, but the window is still open.",
        code: "windowNotClosed",
        params: [],
      }),
    },
  });
  h.type("docs");
  h.key("Delete", {shiftKey: true});
  await settle();
  assert.match(h.get("status").textContent, /window is still open/);
  assert.match(h.rows()[0].children.find(node => node.className === "meta").textContent, /2 tabs/);
  assert.equal(h.windowListeners.size, 1);

  await h.closeWindow(99);
  assert.match(h.get("status").textContent, /window is still open/, "another window closing changes nothing");
  await h.closeWindow(73);
  assert.equal(h.get("status").textContent, "Parked “Docs”.");
  assert.equal(h.rows()[0].children.find(node => node.className === "meta").textContent, "Saved · 2 tabs");
  assert.equal(h.windowListeners.size, 0);
  h.key("Delete", {shiftKey: true});
  assert.deepEqual(h.sent("context.park").length, 1, "Shift+Delete does not park again");
  assert.deepEqual(h.sent("context.delete"), [], "nor offer to delete the context just parked");
});

test("the palette closes when its own window starts closing, so Firefox's leave prompt is not covered (#111)", async () => {
  const h = await palette();
  h.broadcast({windowClosing: 73});
  h.broadcast({tabNodeChanged: 5});
  assert.equal(h.state.closed, false, "another window closing leaves it open");
  h.broadcast({windowClosing: WINDOW});
  assert.equal(h.state.closed, true);
});

test("the palette says once that a park left this window open (#111, #98)", async () => {
  const notice = await palette({
    replies: {"palette.notice": () => ({ok: true, result: {name: "Here"}})},
  });
  assert.deepEqual(notice.sent("palette.notice"), [{windowId: WINDOW}]);
  assert.equal(
    notice.get("status").textContent,
    "Saved “Here”, but its window is still open. If a page asks whether to leave, choose Leave page to park the context.",
  );

  const none = await palette({replies: {"palette.notice": () => ({ok: true, result: null})}});
  assert.equal(none.get("status").textContent, "");
});

test("the park question command turns asking before parking off or on, like the Settings checkbox (#74)", async () => {
  const asking = await palette({scope: "commands"});
  asking.type("ask before parking");
  assert.deepEqual(asking.labels(), ["Don’t ask before parking"]);
  assert.match(
    asking.get("preview").textContent,
    /unsaved text in pages that don’t warn before closing is lost with no reminder/,
  );
  asking.key("Enter");
  await settle();
  assert.equal(asking.values["askBeforeParking.v1"], false);
  assert.equal(asking.state.closed, true);

  const silent = await palette({scope: "commands", stored: {"askBeforeParking.v1": false}});
  silent.type("ask before parking");
  assert.deepEqual(silent.labels(), ["Ask before parking"]);
  silent.key("Enter");
  await settle();
  assert.equal(silent.values["askBeforeParking.v1"], true);
});

test("Park context on an unnamed window asks for a name, and nothing is named until parking is confirmed", async () => {
  let reply = {ok: false, error: "Another context uses this name.", code: "nameInUse", params: []};
  const h = await palette({
    scope: "commands",
    contexts: defaultContexts().slice(1),
    replies: {"context.park": () => reply},
  });
  const dialog = h.get("park-dialog");
  let shown = 0;
  dialog.showModal = () => {
    shown++;
  };
  h.type("park");
  h.key("Enter");
  await settle();
  assert.equal(h.run("step.type"), "rename");
  assert.equal(h.get("crumb-title").textContent, "Park context");
  for (const [name, problem] of [
    ["", /Enter a name/],
    ["DOCS", /already in use/],
    ["x".repeat(81), /80/],
  ]) {
    h.type(name);
    h.key("Enter");
    assert.match(h.get("status").textContent, problem);
  }
  h.type("Errands");
  h.key("Enter", {isComposing: true});
  assert.equal(shown, 0);
  h.key("Escape");
  assert.equal(h.run("step"), null);
  assert.equal(h.search.value, "park", "Esc returns to the command");

  h.key("Enter");
  await settle();
  h.type("  Errands ");
  assert.match(h.get("preview").textContent, /Parks as “Errands”/);
  h.key("Enter");
  assert.equal(shown, 1);
  assert.equal(h.get("park-title").textContent, "Park “Errands”?");
  dialog.returnValue = "";
  await dialog.onclose();
  assert.equal(h.run("step.type"), "rename", "cancelling returns to the name");
  assert.equal(h.document.activeElement, h.search);
  assert.deepEqual([...h.sent("context.park"), ...h.sent("context.bind")], []);

  h.key("Enter");
  dialog.returnValue = "park";
  await dialog.onclose();
  assert.deepEqual(h.sent("context.park"), [{windowId: WINDOW, name: "Errands"}]);
  assert.equal(h.run("step.type"), "rename", "a refused name can be corrected");
  assert.notEqual(h.get("status").textContent, "");

  reply = {ok: true, result: {id: "errands", saved: true, tabs: 2}};
  h.type("Errands 2");
  h.key("Enter");
  dialog.returnValue = "park";
  await dialog.onclose();
  assert.deepEqual(h.sent("context.park").at(-1), {windowId: WINDOW, name: "Errands 2"});
  assert.deepEqual(h.sent("context.bind"), [], "the window is named and parked in one step");
});

test("Move to… offers a new context named by the typed text and moves the tabs there", async () => {
  const h = await palette({scope: "tabs"});
  h.type("docs index");
  h.key("ArrowRight");
  h.type("move");
  h.key("Enter");
  assert.deepEqual(h.labels(), ["Here", "Trip"], "no new-context row until a name is typed");
  h.type("tri");
  assert.deepEqual(h.labels(), ["Trip", "New context “tri”"]);
  h.type("trip");
  assert.deepEqual(h.labels(), ["Trip"], "an existing name is not offered as a new context");
  h.type("docs");
  assert.deepEqual(h.labels(), [], "the source context's own name is taken too");
  h.type("do\u00adcs");
  assert.deepEqual(h.labels(), [], "and so is what looks like it (#26)");
  const reason = () => h.get("results").children.at(-1).textContent;
  assert.equal(reason(), "“do\u00adcs” looks the same as “Docs”, which is in use.");
  h.type("docs");
  assert.doesNotMatch(reason(), /looks the same/, "an equal name needs no reason");
  h.type("n".repeat(81));
  assert.deepEqual(h.labels(), []);
  h.type("  Reading list ");
  assert.deepEqual(h.labels(), ["New context “Reading list”"]);
  assert.match(h.get("preview").textContent, /new window/);
  h.key("d", {altKey: true, code: "KeyD"});
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.move"), [
    {windowId: 73, newContextName: "Reading list", tabIds: ["d1"], includeDescendants: true},
  ]);
});

function namedTabs() {
  const tabs = defaultTabs();
  Object.assign(
    tabs.find(tab => tab.tabId === "d1"),
    {title: "API docs", label: "API docs", pageTitle: "Docs index"},
  );
  return tabs;
}

async function renameFromActions(query, tabs = namedTabs(), stored = {}) {
  const h = await palette({scope: "tabs", tabs, stored});
  h.type(query);
  h.key("ArrowRight");
  h.type("rename");
  assert.equal(h.labels()[0], "Rename tab…");
  h.key("Enter");
  await settle();
  return h;
}

test("tab search finds a named tab by its name or page title, and the preview shows both", async () => {
  const h = await palette({scope: "tabs", tabs: namedTabs()});
  h.type("docs index");
  assert.equal(h.labels()[0], "API docs");
  assert.match(h.get("preview").textContent, /Page title: Docs index/);
  h.type("api docs");
  assert.equal(h.labels()[0], "API docs");
  h.type("home page");
  assert.doesNotMatch(h.get("preview").textContent, /Page title/, "an unnamed tab shows its title once");
});

test("tab search marks a tab whose page failed to load and finds it by its earlier title (#264)", async () => {
  const tabs = namedTabs();
  tabs.find(tab => tab.tabId === "d1").failed = true;
  const h = await palette({scope: "tabs", tabs});
  h.type("docs index");
  const mark = () => h.rows()[0].children[1].children.find(node => node.className === "failed-mark");
  assert.equal(h.labels()[0], "API docs");
  assert.equal(mark().getAttribute("aria-label"), "Couldn’t load");
  assert.match(h.get("preview").textContent, /Couldn’t load/);
  h.type("home page");
  assert.equal(mark(), undefined);
  assert.doesNotMatch(h.get("preview").textContent, /Couldn’t load/);
});

test("tab search marks the tabs of a split view and names the other tab (#410)", async () => {
  const tabs = namedTabs();
  const [first, second] = [tabs.find(tab => tab.tabId === "d1"), tabs.find(tab => tab.tabId !== "d1")];
  first.splitId = second.splitId = 3;
  const h = await palette({scope: "tabs", tabs});
  h.type("docs index");
  const mark = h.rows()[0].children[1].children.find(node => node.className === "split-mark");
  assert.equal(mark.title, `In split view with “${second.title}”`);
  assert.match(h.rows()[0].getAttribute("aria-description"), /In split view with/);
});

test("Rename tab… in a tab's actions edits the name in the search field and saves it for that tab", async () => {
  const h = await renameFromActions("docs index");
  assert.equal(h.run("step.type"), "tab-name");
  assert.equal(h.search.value, "API docs");
  assert.equal(h.get("crumb-title").textContent, "Rename “API docs”");
  assert.match(h.get("preview").textContent, /Page title: Docs index/);
  h.type("Reference");
  assert.match(h.get("preview").textContent, /Saves as “Reference”/);
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.name.set"), [{tabId: "d1", windowId: 73, contextId: "docs", name: "Reference"}]);
  assert.equal(h.state.closed, true);

  const cleared = await renameFromActions("docs index");
  cleared.type("");
  assert.match(cleared.get("preview").textContent, /Shows the page title/);
  cleared.key("Enter");
  await settle();
  assert.deepEqual(cleared.sent("tab.name.set"), [{tabId: "d1", windowId: 73, contextId: "docs", name: ""}]);

  const long = await renameFromActions("docs index");
  long.type("x".repeat(201));
  long.key("Enter");
  await settle();
  assert.deepEqual(long.sent("tab.name.set"), []);
  assert.equal(long.get("status").textContent, "Use at most 200 characters.");

  const back = await renameFromActions("docs index");
  back.key("Escape");
  assert.equal(back.run("step.type"), "actions", "Esc steps back to the tab's actions");

  const saved = await renameFromActions("saved flight", namedTabs(), {"searchIncludeSavedContexts.v1": true});
  saved.type("Outbound");
  saved.key("Enter");
  await settle();
  assert.deepEqual(saved.sent("tab.name.set"), [{tabId: "t1", windowId: null, contextId: "trip", name: "Outbound"}]);
});

test("the rename step accepts a page title over 200 characters unchanged and says when the URL will show", async () => {
  const change = fields => {
    const tabs = defaultTabs();
    const docs = tabs.find(tab => tab.tabId === "d1");
    Object.assign(docs, {label: null, pageTitle: docs.title}, fields(docs));
    return tabs;
  };
  const title = "Zebra handbook ".repeat(20);
  const long = await renameFromActions(
    "zebra",
    change(() => ({title, pageTitle: title})),
  );
  assert.match(long.get("preview").textContent, /Shows the page title\./);
  assert.doesNotMatch(long.get("preview").textContent, /at most 200/);
  long.key("Enter");
  await settle();
  assert.deepEqual([long.sent("tab.name.set"), long.state.closed], [[], true]);

  const unknown = await renameFromActions(
    "zebra",
    change(() => ({title: "Zebra", label: "Zebra", pageTitle: null})),
  );
  unknown.type("");
  assert.match(unknown.get("preview").textContent, /Shows the URL\./);
});

test("the palette shows a name that is also the page title once, and says when a page without a title shows its URL", async () => {
  const change = fields => {
    const tabs = defaultTabs();
    Object.assign(
      tabs.find(tab => tab.tabId === "d1"),
      fields,
    );
    return tabs;
  };
  const group = await palette({
    scope: "tabs",
    tabs: change({title: "Zebra", label: "Zebra", pageTitle: "Zebra", group: true}),
  });
  group.type("zebra");
  assert.equal(group.labels()[0], "Zebra");
  assert.doesNotMatch(group.get("preview").textContent, /Page title/);
  const title = fields => group.run(`treeItem(${JSON.stringify(fields)}).children[0].children[1].title`);
  assert.equal(title({title: "Zebra", label: "Zebra", pageTitle: "Zebra"}), "Zebra");
  assert.equal(title({title: "Zebra", label: "Zebra", pageTitle: "Horse"}), "Zebra · Page title: Horse");

  const url = "https://www.example.com/untitled";
  for (const [pageTitle, line] of [
    ["example.com/untitled", /Shows the URL\./],
    ["example.com", /Shows the page title\./],
  ]) {
    const h = await renameFromActions("zebra", change({url, title: "Zebra", label: "Zebra", pageTitle}));
    h.type("");
    assert.match(h.get("preview").textContent, line);
  }
});

test("the rename step of a group page offers no page title and asks for a name", async () => {
  const group = extra => {
    const tabs = defaultTabs();
    Object.assign(
      tabs.find(tab => tab.tabId === "d1"),
      {title: "Zebra", label: null, pageTitle: "Zebra", group: true},
      extra,
    );
    return tabs;
  };
  const h = await renameFromActions("zebra", group());
  assert.doesNotMatch(h.get("preview").textContent, /page title/i);
  assert.match(h.get("preview").textContent, /Unchanged\./);
  h.type(" ");
  assert.match(h.get("preview").textContent, /Enter a name\./);
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.name.set"), []);
  assert.equal(h.get("status").textContent, "Enter a name.");

  const stale = await renameFromActions("zebra", group({label: "Zebra", pageTitle: "Old name"}));
  assert.match(stale.get("preview").textContent, /Saves as “Zebra”/);
  stale.type("Old name");
  assert.match(stale.get("preview").textContent, /Saves as “Old name”/, "the row takes the page's own name");
  stale.type("Zebra");
  stale.key("Enter");
  await settle();
  assert.equal(stale.sent("tab.name.set")[0].name, "Zebra");
});

test("saving a saved tab's name unchanged without a known page title keeps its name and shows no page title", async () => {
  const tabs = defaultTabs();
  Object.assign(
    tabs.find(tab => tab.tabId === "t1"),
    {title: "Imported name", label: "Imported name", pageTitle: null},
  );
  const h = await renameFromActions("imported", tabs, {"searchIncludeSavedContexts.v1": true});
  assert.equal(h.search.value, "Imported name");
  assert.doesNotMatch(h.get("preview").textContent, /Page title/);
  assert.match(h.get("preview").textContent, /Unchanged/);
  h.key("Enter");
  await settle();
  assert.deepEqual([h.sent("tab.name.set"), h.state.closed], [[], true]);
});

test("an unnamed tab without a known page title keeps following it when its URL is saved unchanged", async () => {
  const tabs = defaultTabs();
  const saved = tabs.find(tab => tab.tabId === "t1");
  Object.assign(saved, {title: saved.url, label: null, pageTitle: null});
  const h = await renameFromActions(saved.url, tabs, {"searchIncludeSavedContexts.v1": true});
  assert.equal(h.search.value, saved.url);
  assert.doesNotMatch(h.get("preview").textContent, /Page title:|Saves as/);
  assert.match(h.get("preview").textContent, /Shows the URL\./);
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.name.set"), []);
});

test("Polish rename previews use the feminine form for a tab name", async () => {
  const pl = JSON.parse(readFileSync(join(root, "_locales/pl/messages.json"), "utf8"));
  assert.match(pl.paletteTabSavesAs.message, /^Zostanie zapisana jako/);
  const h = await renameFromActions("docs index");
  h.type("Reference");
  assert.match(h.get("preview").textContent, /Saves as “Reference”/);
});

test("the rename command names the current tab or the one selected tab, and is missing for several", async () => {
  const run = async (selection, label) => {
    const h = await palette({scope: "commands", selection});
    h.type(label);
    assert.equal(h.labels()[0], label);
    h.key("Enter");
    await settle();
    return h;
  };
  const current = await run(null, "Rename tab…");
  assert.equal(current.search.value, "Home page");
  current.type("Start");
  current.key("Enter");
  await settle();
  assert.deepEqual(current.sent("tab.name.set"), [{tabId: "h1", windowId: WINDOW, contextId: "here", name: "Start"}]);

  const one = await run([{id: "h2", title: "Child page", url: "https://example.com/child"}], "Rename selected tab…");
  assert.equal(one.search.value, "Child page");
  one.type("Child");
  one.key("Enter");
  await settle();
  assert.deepEqual(one.sent("tab.name.set"), [{tabId: "h2", windowId: WINDOW, contextId: "here", name: "Child"}]);

  const several = await palette({
    scope: "commands",
    selection: [
      {id: "h1", title: "Home page", url: "https://example.com/home"},
      {id: "h2", title: "Child page", url: "https://example.com/child"},
    ],
  });
  several.type("rename");
  assert.ok(!several.labels().some(label => /tab…$/.test(label)), several.labels().join());
});

test("the tab preview tells when a tab plays sound or is muted", async () => {
  const tabs = defaultTabs();
  tabs.find(tab => tab.tabId === "d1").audible = true;
  Object.assign(
    tabs.find(tab => tab.tabId === "d2"),
    {muted: true},
  );
  const h = await palette({scope: "tabs", tabs});
  h.type("docs index");
  assert.match(h.get("preview").textContent, /Playing audio/);
  h.type("docs child");
  assert.match(h.get("preview").textContent, /Muted/);
  h.type("home page");
  assert.doesNotMatch(h.get("preview").textContent, /Playing audio|Muted/);
});

test("notes load and save for the chosen tab, including saved tabs", async () => {
  const h = await palette({scope: "tabs", stored: {"searchIncludeSavedContexts.v1": true}});
  h.type("saved flight");
  h.key("ArrowRight");
  h.type("note");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.note.get"), [{windowId: null, tabId: "t1", contextId: "trip"}]);
  const editor = h.get("note");
  assert.equal(editor.value, "Old note");
  editor.onkeydown({key: "Enter", ctrlKey: true, preventDefault() {}});
  await settle();
  assert.deepEqual(h.sent("tab.note.set"), [{windowId: null, tabId: "t1", contextId: "trip", note: "Old note"}]);
});

test("bookmark access is optional and requested only when the footer toggle is used", async () => {
  const h = await palette({scope: "tabs"});
  assert.equal(h.state.requests, 0);
  h.type("matching");
  assert.equal(h.windowKey({key: "b", code: "KeyB"}), true);
  await settle();
  assert.equal(h.state.requests, 1);
  assert.equal(h.values["searchIncludeBookmarks.v1"], true);
  assert.equal(h.search.value, "matching");
  assert.deepEqual(h.kinds(), ["bookmark"]);
  h.key("Enter");
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(h.opened)), [
    {windowId: WINDOW, url: "https://example.com/bookmark", active: true},
  ]);

  const denied = await palette({scope: "tabs", allow: false});
  await denied.get("toggle-bookmarks").onclick();
  assert.match(denied.get("status").textContent, /Allow bookmark access/);
  assert.equal(denied.get("toggle-bookmarks").attributes["aria-pressed"], "false");
});

test("saved and recently closed sources combine, and late closed-tab replies are ignored", async () => {
  const closedTabs = [
    {title: "Matching closed tab", url: "https://example.com/closed", sessionId: "session", closedAt: 1},
  ];
  const h = await palette({scope: "tabs", closedTabs});
  h.type("flight");
  assert.deepEqual(h.kinds(), []);
  await h.get("toggle-saved").onclick();
  assert.deepEqual(h.kinds(), ["saved"]);
  h.type("matching");
  await h.get("toggle-closed").onclick();
  assert.deepEqual(h.kinds(), ["closed"]);
  assert.equal(h.values["searchIncludeRecentlyClosed.v1"], true);
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.closed.restore"), [{windowId: WINDOW, sessionId: "session"}]);

  let resolve;
  const late = await palette({
    scope: "tabs",
    replies: {
      "tab.closed.list": () =>
        new Promise(done => {
          resolve = done;
        }),
    },
  });
  const pending = late.get("toggle-closed").onclick();
  await settle();
  await late.get("toggle-closed").onclick();
  resolve({ok: true, result: closedTabs});
  await pending;
  assert.deepEqual(
    late.kinds().filter(kind => kind === "closed"),
    [],
  );
  assert.equal(late.get("toggle-closed").attributes["aria-pressed"], "false");
});

test("source shortcuts work in All and Tabs, ignore repeats, and do nothing elsewhere", async () => {
  const h = await palette({scope: "all", stored: {"searchShortcuts.v1": {bookmarks: "", saved: "Meta+9", closed: ""}}});
  assert.equal(h.get("key-saved").textContent, "Meta9");
  assert.equal(h.get("toggle-saved").attributes["aria-keyshortcuts"], "Meta+9");
  assert.equal(h.get("key-closed").hidden, true);
  assert.equal(h.windowKey({key: "@", code: "Digit2", shiftKey: true}), false);
  assert.equal(h.windowKey({key: "9", code: "Digit9", ctrlKey: false, metaKey: true}), true);
  await settle();
  assert.equal(h.values["searchIncludeSavedContexts.v1"], true);
  assert.equal(h.windowKey({key: "9", code: "Digit9", ctrlKey: false, metaKey: true, repeat: true}), true);
  await settle();
  assert.equal(h.values["searchIncludeSavedContexts.v1"], true);
  h.type(">");
  assert.equal(h.windowKey({key: "9", code: "Digit9", ctrlKey: false, metaKey: true}), true);
  await h.get("toggle-saved").onclick();
  assert.equal(h.values["searchIncludeSavedContexts.v1"], true);
});

test("Ctrl+B stays in the palette on every scope instead of opening Firefox's bookmarks sidebar", async () => {
  for (const scope of ["contexts", "commands"]) {
    const h = await palette({scope, stored: {"searchIncludeBookmarks.v1": false}});
    assert.equal(h.windowKey({key: "b", code: "KeyB"}), true, scope);
    await settle();
    assert.equal(h.get("toggle-bookmarks").attributes["aria-pressed"], "false", scope);
  }
  const h = await palette({scope: "contexts"});
  h.key("ArrowRight");
  assert.equal(h.run("step.type"), "actions");
  assert.equal(h.windowKey({key: "b", code: "KeyB"}), true, "in an item's actions");
  assert.equal(h.windowKey({key: "b", code: "KeyB", isComposing: true}), false);
  assert.equal(h.windowKey({key: "c", code: "KeyC"}), false, "keys the palette doesn't use pass through");
});

test("where a source key doesn't toggle, keys a text field uses go to the field", async () => {
  const rename = async options => {
    const h = await palette({scope: "contexts", ...options});
    h.type("docs");
    h.key("ArrowRight");
    h.type("rename");
    h.key("Enter");
    assert.equal(h.run("step.type"), "rename");
    return h;
  };
  const mac = await rename({platform: "MacIntel"});
  assert.equal(mac.windowKey({key: "b", code: "KeyB"}), false, "Control+B moves the caret on macOS");
  const macContexts = await palette({scope: "contexts", platform: "MacIntel"});
  assert.equal(macContexts.windowKey({key: "b", code: "KeyB"}), false, "also in the Contexts search field");

  const custom = {"searchShortcuts.v1": {bookmarks: "Control+B", saved: "Meta+A", closed: "Control+A"}};
  const macCustom = await rename({platform: "MacIntel", stored: custom});
  assert.equal(macCustom.windowKey({key: "a", code: "KeyA", ctrlKey: false, metaKey: true}), false, "Cmd+A selects");
  const linux = await rename({stored: custom});
  assert.equal(linux.windowKey({key: "a", code: "KeyA"}), false, "Ctrl+A selects");
  assert.equal(linux.windowKey({key: "b", code: "KeyB"}), true, "Ctrl+B stays from Firefox's bookmarks sidebar");
  assert.equal(linux.get("toggle-bookmarks").attributes["aria-pressed"], "false");

  for (const letter of "MUXZ") {
    const firefoxKeys = await rename({
      platform: "MacIntel",
      stored: {"searchShortcuts.v1": {bookmarks: `Control+${letter}`, saved: "Meta+Y", closed: ""}},
    });
    const key = letter.toLowerCase();
    assert.equal(firefoxKeys.windowKey({key, code: `Key${letter}`}), true, `Firefox binds Control+${letter} on macOS`);
    if (letter === "M") {
      assert.equal(
        firefoxKeys.windowKey({key: "y", code: "KeyY", ctrlKey: false, metaKey: true}),
        true,
        "Cmd+Y is Show All History on macOS",
      );
    }
  }

  const all = await palette({scope: "all", stored: custom, platform: "MacIntel"});
  assert.equal(all.windowKey({key: "a", code: "KeyA", ctrlKey: false, metaKey: true}), true, "in All it toggles");
  await settle();
  assert.equal(all.values["searchIncludeSavedContexts.v1"], true);
});

test("Shift+Delete closes a highlighted tab and keeps the palette open", async () => {
  const h = await palette({scope: "tabs"});
  h.type("docs child");
  assert.equal(h.key("Delete", {shiftKey: true}), true);
  await settle();
  assert.deepEqual(h.sent("tab.close"), [
    {windowId: 73, tabIds: ["d2"], contextId: "docs", includeFoldedBranches: true},
  ]);
  assert.equal(h.state.closed, false);
  assert.deepEqual(h.rows(), []);
  const close = (await palette({scope: "tabs"})).rows()[0].children.find(node => node.className === "close-row");
  assert.equal(close.tabIndex, -1);
});

test("closing a tab keeps the keyboard in the palette (#331)", async () => {
  const h = await palette({scope: "tabs"});
  h.run("var kept = []; keepKeyboard = (id, close) => { kept.push(id); return close(); }");
  h.type("docs child");
  h.key("Delete", {shiftKey: true});
  await settle();
  assert.equal(h.sent("tab.close").length, 1);
  assert.deepEqual(structuredClone(h.run("kept")), [WINDOW]);
});

test("Contexts results show the counts the background reports after a tab is closed or removed (#141)", async () => {
  let counts = {docs: 2, trip: 2};
  const h = await palette({
    scope: "tabs",
    stored: {"searchIncludeSavedContexts.v1": true},
    replies: {
      "context.list": () => ({
        ok: true,
        result: defaultContexts().map(context => ({...context, tabs: counts[context.id] ?? context.tabs})),
      }),
      "tab.close": () => ({ok: true, result: {closed: 1}}),
    },
  });
  const metas = () => {
    h.type("");
    h.type("@");
    return Object.fromEntries(
      h
        .rows()
        .map(row => [
          row.children.find(node => node.className === "label").textContent,
          row.children.find(node => node.className === "meta").textContent,
        ]),
    );
  };
  assert.deepEqual(metas(), {Here: "Current window", Docs: "2 tabs", Trip: "Saved · 2 tabs"});

  counts = {docs: 1, trip: 1};
  h.type("");
  h.type("#saved flight");
  chooseAction(h, "Remove from saved context");
  await settle();
  h.type("");
  h.type("#docs child");
  h.key("Delete", {shiftKey: true});
  await settle();
  assert.equal(h.sent("tab.close").length, 2);
  assert.deepEqual(metas(), {Here: "Current window", Docs: "1 tab", Trip: "Saved · 1 tab"});
});

test("closing a context's last open tab from tab results lists the tabs it still has saved (#212)", async () => {
  let closed = false;
  const [docs] = defaultTabs().filter(tab => tab.tabId === "d1");
  const saved = ["s1", "s2"].map(tabId => ({
    ...docs,
    tabId,
    title: `Docs saved ${tabId}`,
    windowId: null,
    active: false,
  }));
  const h = await palette({
    scope: "tabs",
    stored: {"searchIncludeSavedContexts.v1": true},
    replies: {
      "context.list": () => ({
        ok: true,
        result: defaultContexts().map(context =>
          context.id === "docs" ? {...context, tabs: closed ? 2 : 1, windowId: closed ? null : 73} : context,
        ),
      }),
      "palette.tabs": () => ({ok: true, result: closed ? saved : [docs]}),
      "tab.close": () => {
        closed = true;
        return {ok: true, result: {closed: 1}};
      },
    },
  });
  h.type("docs");
  assert.deepEqual(h.labels(), ["Docs index"]);
  h.key("Delete", {shiftKey: true});
  await settle();
  assert.equal(h.get("status").textContent, "Closed 1 tab.");
  assert.deepEqual(h.labels(), ["Docs saved s1", "Docs saved s2"]);

  // Another press was meant for an open tab. No key removes a saved one (#92).
  assert.equal(h.key("Delete", {shiftKey: true}), true);
  letterKey(h, "x");
  await settle();
  assert.equal(h.sent("tab.close").length, 1);
  assert.doesNotMatch(h.get("preview").textContent, /Remove from saved context/);
});

test("a repeated Shift+Delete after an open tab closed does not remove another context's saved tab (#212)", async () => {
  const h = await palette({
    scope: "tabs",
    stored: {"searchIncludeSavedContexts.v1": true},
    tabs: defaultTabs()
      .filter(tab => ["d1", "t1"].includes(tab.tabId))
      .map(tab => ({...tab, title: `Match ${tab.tabId}`})),
    replies: {"tab.close": () => ({ok: true, result: {closed: 1}})},
  });
  h.type("match");
  assert.deepEqual(h.labels(), ["Match d1", "Match t1"]);
  h.key("Delete", {shiftKey: true});
  await settle();
  assert.deepEqual(h.labels(), ["Match t1"]);
  assert.equal(h.key("Delete", {shiftKey: true}), true);
  await settle();
  assert.equal(h.sent("tab.close").length, 1, "the saved tab stays");
  assert.doesNotMatch(h.get("preview").textContent, /Remove from saved context/);
});

test("Close tab on a folded parent closes its whole branch, like the sidebar (#119)", async () => {
  const folded = () => {
    const tabs = defaultTabs();
    tabs.find(tab => tab.tabId === "d1").folded = true;
    tabs.push({...tabs.find(tab => tab.tabId === "d2"), tabId: "d3", title: "Docs grandchild", parentId: "d2"});
    return tabs;
  };
  const docs = h => h.labels().filter(label => label.startsWith("Docs"));
  const expected = [{windowId: 73, tabIds: ["d1"], contextId: "docs", includeFoldedBranches: true}];

  const byKey = await palette({scope: "tabs", tabs: folded()});
  byKey.type("docs");
  assert.deepEqual(docs(byKey), ["Docs index", "Docs child", "Docs grandchild"]);
  byKey.key("Delete", {shiftKey: true});
  await settle();
  assert.deepEqual(byKey.sent("tab.close"), expected);
  assert.deepEqual(docs(byKey), [], "the children leave the results with their parent");

  const fromActions = await palette({scope: "tabs", tabs: folded()});
  fromActions.type("docs index");
  fromActions.key("ArrowRight");
  const entry = fromActions
    .run('tabActions(tabs.find(tab => tab.tabId === "d1"))')
    .find(item => item.label === "Close tab");
  assert.equal(entry.detail, "Close this tab and its child, including their descendants.");
  assert.equal(entry.danger, true);
  assert.ok(fromActions.labels().includes("Close branch"), "Close branch stays next to it");
  fromActions.type("close");
  assert.deepEqual(fromActions.labels(), ["Close branch", "Close tab"]);
  fromActions.key("ArrowDown");
  fromActions.key("Enter");
  await settle();
  assert.deepEqual(fromActions.sent("tab.close"), expected);
  fromActions.type("docs");
  assert.deepEqual(docs(fromActions), []);

  const expanded = await palette({scope: "tabs"});
  expanded.type("docs index");
  expanded.key("ArrowRight");
  assert.equal(
    expanded.run('tabActions(tabs.find(tab => tab.tabId === "d1"))').find(item => item.label === "Close tab").detail,
    "Its children move up to its parent.",
  );
  expanded.type("close");
  assert.deepEqual(expanded.labels(), ["Close branch", "Close tab"]);
  expanded.key("ArrowDown");
  expanded.key("Enter");
  await settle();
  expanded.type("docs");
  assert.deepEqual(docs(expanded), ["Docs child"], "on an expanded parent only that tab closes");
});

test("close buttons keep the query and the popup open, and failed closes keep the result", async () => {
  let fail = false;
  const h = await palette({
    scope: "tabs",
    stored: {"searchIncludeSavedContexts.v1": true},
    replies: {
      "tab.close": () => (fail ? {ok: false, error: "Cannot close this tab"} : {ok: true, result: {closed: 1}}),
    },
  });
  h.type("page");
  const button = () => h.rows()[0].children.find(node => node.className === "close-row");
  assert.equal(button().attributes["aria-label"], "Close tab: Home page");
  let stopped = false;
  button().onclick({
    stopPropagation: () => {
      stopped = true;
    },
  });
  await settle();
  assert.equal(stopped, true);
  assert.equal(h.state.closed, false);
  assert.equal(h.search.value, "page");
  assert.equal(h.document.activeElement, h.search);
  assert.deepEqual(h.labels(), ["Child page"]);
  assert.deepEqual(h.sent("tab.close"), [
    {windowId: WINDOW, tabIds: ["h1"], contextId: "here", includeFoldedBranches: true},
  ]);
  fail = true;
  button().onclick({stopPropagation() {}});
  await settle();
  assert.deepEqual(h.labels(), ["Child page"]);
  assert.equal(h.get("status").textContent, "Cannot close this tab");
  h.type("saved flight");
  assert.equal(button().attributes["aria-label"], "Remove from saved context: Saved flight");
});

test("row quick-action button renders the park icon on open contexts and the close icon on tabs", async () => {
  const iconPath = row => {
    const button = row.children.find(node => node.className === "close-row");
    if (!button) return null;
    assert.equal(button.children.length, 1);
    const [svg] = button.children;
    assert.equal(svg.tagName, "SVG");
    assert.equal(svg.attributes["aria-hidden"], "true");
    assert.equal(svg.children.length, 1);
    assert.equal(svg.children[0].tagName, "PATH");
    return svg.children[0].attributes.d;
  };

  for (const scope of ["contexts", "all"]) {
    const h = await palette({scope, stored: {"searchIncludeSavedContexts.v1": true}});
    const icons = h.run("ICONS");
    const rowByLabel = label =>
      h.rows().find(row => row.children.find(n => n.className === "label").textContent === label);

    const hereRow = rowByLabel("Here");
    const docsRow = rowByLabel("Docs");
    assert.equal(iconPath(hereRow), icons.park, `${scope}: current open context uses park icon`);
    assert.equal(iconPath(docsRow), icons.park, `${scope}: other open context uses park icon`);
    assert.equal(
      docsRow.children.find(node => node.className === "close-row").attributes["aria-label"],
      "Park context: Docs",
    );
    assert.equal(iconPath(rowByLabel("Trip")), null, `${scope}: parked context has no hover quick-action button`);

    if (scope === "all") {
      assert.equal(iconPath(rowByLabel("Home page")), icons.close, "all: live tab uses close icon");
      h.type("saved flight");
      assert.equal(iconPath(rowByLabel("Saved flight")), icons.close, "all: saved tab uses close icon");
    }
  }

  const tabs = await palette({scope: "tabs", stored: {"searchIncludeSavedContexts.v1": true}});
  const icons = tabs.run("ICONS");
  const rowByLabel = label =>
    tabs.rows().find(row => row.children.find(n => n.className === "label").textContent === label);
  assert.equal(iconPath(rowByLabel("Home page")), icons.close, "tabs: live tab uses close icon");
  assert.equal(iconPath(rowByLabel("Saved flight")), icons.close, "tabs: saved tab uses close icon");
});

test("Shift+Backspace closes only with an empty field, so correcting a capital letter closes nothing (#299)", async () => {
  for (const platform of ["Linux", "MacIntel"]) {
    const h = await palette({scope: "tabs", platform});
    h.type("D");
    assert.equal(h.key("Backspace", {shiftKey: true}), false, "the field deletes the letter");
    await settle();
    assert.deepEqual(h.sent("tab.close"), []);
    h.type("");
    assert.equal(h.key("Backspace", {shiftKey: true, repeat: true}), true);
    assert.deepEqual(h.sent("tab.close"), [], "nor when held until the field is empty");
    assert.equal(h.key("Backspace", {shiftKey: true}), true);
    await settle();
    assert.equal(h.run("scope"), "tabs", "Shift+Backspace in an empty field does not leave the scope");
    assert.deepEqual(
      h.sent("tab.close").map(params => params.tabIds),
      [["h1"]],
    );
  }
});

test("tab rows show a second-line URL with match highlighting, while contexts stay single-line", async () => {
  const tabs = await palette({scope: "tabs"});
  const row = tabs.rows()[0];
  assert.equal(row.className, "option has-url");
  const url = row.children.find(node => node.className === "row-url");
  assert.equal(url.textContent, "https://example.com/home");
  tabs.type("docs.example");
  const matchedUrl = tabs.rows()[0].children.find(node => node.className === "row-url");
  assert.equal(
    matchedUrl.children.some(node => node.tagName === "MARK" && node.textContent === "docs.example"),
    true,
  );
  const head = tabs.get("preview").children.find(node => node.className === "preview-head");
  const info = head.children.find(node => node.className === "preview-info");
  assert.ok(info);
  assert.equal(
    info.children.find(node => node.className === "url"),
    undefined,
    "tab preview omits URL already shown in list",
  );
  assert.ok(head.children.find(node => node.className === "actions"));

  const contexts = await palette({scope: "contexts"});
  assert.equal(contexts.rows()[0].className, "option");
  assert.equal(
    contexts.rows()[0].children.find(node => node.className === "row-url"),
    undefined,
  );
});

test("Copy URL is available in tab actions, bookmarks, recently closed tabs, and top-level commands", async () => {
  const tab = await palette({scope: "tabs"});
  tab.type("docs index");
  tab.key("ArrowRight");
  tab.type("copy url");
  assert.equal(tab.labels()[0], "Copy URL");
  tab.key("Enter");
  await settle();
  assert.equal(tab.state.clipboard, "https://docs.example.com");

  const bookmark = await palette({scope: "tabs", granted: true, stored: {"searchIncludeBookmarks.v1": true}});
  bookmark.type("matching bookmark");
  bookmark.key("ArrowRight");
  assert.deepEqual(bookmark.labels(), ["Open in a new tab", "Copy URL", "Copy as Markdown"]);
  bookmark.type("copy url");
  bookmark.key("Enter");
  await settle();
  assert.equal(bookmark.state.clipboard, "https://example.com/bookmark");

  const closed = await palette({
    scope: "tabs",
    stored: {"searchIncludeRecentlyClosed.v1": true},
    closedTabs: [{title: "Closed page", url: "https://example.com/closed", sessionId: "s1", closedAt: 1}],
  });
  closed.type("closed page");
  closed.key("ArrowRight");
  assert.deepEqual(closed.labels(), ["Restore", "Copy URL", "Copy as Markdown"]);
  closed.type("copy url");
  closed.key("Enter");
  await settle();
  assert.equal(closed.state.clipboard, "https://example.com/closed");

  const command = await palette({
    scope: "commands",
    selection: [
      {id: "b", title: "B", url: "https://example.com/b"},
      {id: "a", title: "A", url: "https://example.com/a"},
    ],
  });
  command.type("copy selected tabs urls");
  assert.equal(command.labels()[0], "Copy URLs of selected tabs");
  command.key("Enter");
  await settle();
  assert.equal(command.state.clipboard, "https://example.com/b\nhttps://example.com/a");
});

test("preview panel height can be resized, persists across sessions, and resets on double-click", async () => {
  const h = await palette({scope: "tabs"});
  const resizer = h.get("preview-resizer");
  const preview = h.get("preview");
  preview.getBoundingClientRect = () => ({height: 120});
  resizer.onpointerdown({button: 0, pointerId: 1, clientY: 300, preventDefault() {}});
  resizer.onpointermove({pointerId: 1, clientY: 200});
  assert.equal(preview.style.height, "220px");
  assert.equal(preview.dataset.resized, "true");
  resizer.onpointerup({pointerId: 1});
  await settle();
  assert.equal(h.values["palettePreviewHeight.v1"], 220);

  const reopened = await palette({scope: "tabs", stored: {"palettePreviewHeight.v1": 220}});
  assert.equal(reopened.get("preview").style.height, "220px");
  assert.equal(reopened.get("preview").dataset.resized, "true");

  reopened.get("preview-resizer").ondblclick();
  await settle();
  assert.equal(reopened.get("preview").style.height, "");
  assert.equal(reopened.get("preview").dataset.resized, undefined);
  assert.equal(reopened.values["palettePreviewHeight.v1"], null);
});

const unnamedTabs = () => [
  ...defaultTabs().map(tab => (tab.windowId === WINDOW ? {...tab, contextId: null, contextName: null} : tab)),
  {
    tabId: "u1",
    title: "Loose page",
    url: "https://loose.example.com",
    windowId: 88,
    contextId: null,
    contextName: null,
    parentId: null,
    note: "",
  },
];

test("tab results name the current window and other unnamed windows in the UI language (#127)", async () => {
  const meta = (h, label) =>
    h
      .rows()
      .find(row => row.children[1].textContent === label)
      .children.at(-2).textContent;
  for (const [locale, current, unnamed] of [
    ["en", "Current window", "Unnamed window"],
    ["pl", "Bieżące okno", "Okno bez nazwy"],
  ]) {
    const h = await palette({scope: "tabs", tabs: unnamedTabs(), locale});
    assert.equal(meta(h, "Home page"), current, locale);
    assert.equal(meta(h, "Loose page"), unnamed, locale);
    assert.equal(meta(h, "Docs index"), "Docs", "a named context keeps its name");
    h.type("child page");
    assert.match(h.get("preview").textContent, new RegExp(`${current} · `));
    h.type(unnamed.toLowerCase());
    assert.deepEqual(h.labels(), ["Loose page"], "the translated name is searchable");
  }
});

test("tab results show the sidebar's speaker and say when a tab plays sound or is muted (#100)", async () => {
  const tabs = defaultTabs();
  tabs.find(tab => tab.tabId === "d1").audible = true;
  Object.assign(
    tabs.find(tab => tab.tabId === "d2"),
    {audible: true, muted: true},
  );
  for (const [locale, playing, muted] of [
    ["en", "Playing audio", "Muted"],
    ["pl", "Odtwarza dźwięk", "Wyciszona"],
  ]) {
    const h = await palette({scope: "tabs", tabs: structuredClone(tabs), locale});
    const row = label => h.rows().find(item => item.children[1].textContent === label);
    const speaker = label => row(label).children.find(node => node.className === "audio-icon");
    assert.equal(speaker("Docs index").dataset.muted, "false");
    assert.equal(speaker("Docs index").attributes["aria-hidden"], "true");
    assert.equal(row("Docs index").attributes["aria-description"], playing, locale);
    assert.equal(speaker("Docs child").dataset.muted, "true");
    assert.equal(row("Docs child").attributes["aria-description"], muted, locale);
    assert.equal(speaker("Home page"), undefined);
    assert.equal(row("Home page").attributes["aria-description"], undefined);
  }
});

test("closing from tab results says how many tabs closed or were removed from a saved context, and points to Undo close branch for a branch (#126, #138)", async () => {
  const folded = () => {
    const tabs = defaultTabs();
    tabs.find(tab => tab.tabId === "d1").folded = true;
    tabs.push({...tabs.find(tab => tab.tabId === "d2"), tabId: "d3", title: "Docs grandchild", parentId: "d2"});
    return tabs;
  };
  const closing = (count, extra = {}) =>
    palette({
      scope: "tabs",
      tabs: folded(),
      replies: {"tab.close": () => ({ok: true, result: {closed: count}})},
      ...extra,
    });
  const status = h => h.get("status").textContent;
  const hint = "To bring them back, choose Undo close branch in commands (>).";

  const byKey = await closing(3);
  byKey.type("docs index");
  byKey.key("Delete", {shiftKey: true});
  await settle();
  assert.equal(status(byKey), `Closed 3 tabs. ${hint}`);
  assert.equal(byKey.state.closed, false);
  byKey.type("");
  byKey.type(">undo");
  assert.deepEqual(byKey.labels(), ["Undo close branch"], "the command it points to is listed");

  const branch = await closing(2);
  branch.type("docs child");
  branch.key("ArrowRight");
  branch.type("close branch");
  branch.key("Enter");
  await settle();
  assert.deepEqual(branch.sent("tab.close"), [
    {windowId: 73, tabIds: ["d2"], contextId: "docs", includeDescendants: true},
  ]);
  assert.equal(branch.state.closed, false, "Close branch keeps the palette open, like Close tab");
  assert.equal(branch.run("step"), null);
  assert.equal(status(branch), `Closed 2 tabs. ${hint}`);
  branch.type("docs");
  assert.deepEqual(branch.labels(), ["Docs index"]);

  const one = await closing(1);
  one.type("home page");
  one.key("ArrowRight");
  one.type("close tab");
  one.key("Enter");
  await settle();
  assert.equal(status(one), "Closed 1 tab.");

  const polish = await closing(3, {locale: "pl"});
  polish.type("docs index");
  polish.key("Delete", {shiftKey: true});
  await settle();
  assert.equal(
    status(polish),
    "Zamknięto 3 karty. Aby je przywrócić, wybierz „Cofnij zamknięcie gałęzi” w poleceniach (>).",
  );

  const saved = await closing(1, {stored: {"searchIncludeSavedContexts.v1": true}});
  saved.type("saved flight");
  chooseAction(saved, "Remove from saved context");
  await settle();
  assert.deepEqual(saved.sent("tab.close"), [{tabIds: ["t1"], contextId: "trip", windowId: null}]);
  assert.equal(status(saved), "Removed 1 tab from “Trip”.");
  assert.equal(saved.state.closed, false);

  const savedPolish = await closing(1, {locale: "pl", stored: {"searchIncludeSavedContexts.v1": true}});
  savedPolish.type("saved flight");
  chooseAction(savedPolish, "Usuń z zapisanego kontekstu");
  await settle();
  assert.equal(status(savedPolish), "Usunięto 1 kartę z kontekstu „Trip”.");
});

for (const [locale, message] of [
  ["en", "Removed the last tab from “Trip”; the context is empty."],
  ["pl", "Usunięto ostatnią kartę z kontekstu „Trip”. Kontekst jest teraz pusty."],
]) {
  test(`removing the last tab of a saved context says that the context is empty (${locale}, #142)`, async () => {
    const contexts = defaultContexts();
    const h = await palette({
      scope: "tabs",
      locale,
      contexts,
      stored: {"searchIncludeSavedContexts.v1": true},
      replies: {
        "tab.close": () => {
          contexts.find(context => context.id === "trip").tabs = 0;
          return {ok: true, result: {closed: 1}};
        },
      },
    });
    h.type("saved flight");
    chooseAction(h, locale === "pl" ? "Usuń z zapisanego kontekstu" : "Remove from saved context");
    await settle();
    assert.equal(h.get("status").textContent, message);
  });
}

test("Your tabs opens the page that counts the open tabs", async () => {
  const h = await palette({scope: "commands"});
  h.type("your tabs");
  assert.equal(h.labels()[0], "Your tabs");
  h.key("Enter");
  await settle();
  assert.deepEqual(
    h.opened.map(tab => tab.url),
    ["moz-extension://test/tabs.html"],
  );
  assert.equal(h.state.closed, true);
});

test("context notes appear in palette rows, search, move destinations, preview, actions, and command editor", async () => {
  const contexts = [
    {id: "work", name: "Work", windowId: WINDOW, tabs: 3, lastUsedAt: 300, note: "Sprint 42\nAuth migration"},
    {id: "docs", name: "Docs", windowId: 73, tabs: 2, lastUsedAt: 200, note: ""},
    {id: "trip", name: "Trip", windowId: null, tabs: 1, lastUsedAt: 100, note: "Book train to Krakow"},
  ];
  const h = await palette({
    scope: "contexts",
    contexts,
    replies: {
      "context.note.get": ({contextId}) => ({
        ok: true,
        result: {note: contexts.find(c => c.id === contextId)?.note ?? ""},
      }),
      "context.note.set": ({note}) => ({ok: true, result: {note}}),
    },
  });

  // Row renders single-line .row-note excerpt and .option.has-note for contexts with notes.
  const workRow = h.rows()[0];
  assert.equal(workRow.className, "option has-note");
  const workNote = workRow.children.find(node => node.className === "row-note");
  assert.equal(workNote.textContent, "Sprint 42 Auth migration");
  assert.equal(workNote.title, "Sprint 42\nAuth migration");
  assert.equal(h.rows()[1].className, "option");

  // Preview shows the full multiline note, as the sidebar does.
  const note = h.get("preview").children.find(node => node.className === "note-preview");
  assert.equal(note.textContent, "Sprint 42\nAuth migration");

  // Searching matches text inside context notes and highlights the term.
  h.type("krakow");
  assert.deepEqual(h.labels(), ["Trip"]);
  const tripNote = h.rows()[0].children.find(node => node.className === "row-note");
  assert.equal(tripNote.title, "Book train to Krakow");
  assert.equal(
    tripNote.children.some(node => node.tagName === "MARK" && node.textContent === "Krakow"),
    true,
  );

  // Context actions include "Edit note…" when a note exists, and opening it loads context.note.get and saves via context.note.set.
  h.key("ArrowRight");
  assert.equal(h.labels().includes("Edit note…"), true);
  h.type("edit note");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("context.note.get"), [{windowId: WINDOW, contextId: "trip"}]);
  assert.equal(h.get("crumb-title").textContent, "Note for “Trip”");
  const editor = h.get("note");
  assert.equal(editor.value, "Book train to Krakow");

  // Esc returns to actions without saving.
  editor.onkeydown({key: "Escape", preventDefault() {}, stopPropagation() {}});
  assert.deepEqual(h.sent("context.note.set"), []);
  assert.equal(h.labels().includes("Edit note…"), true);

  // Re-enter editor and save with Ctrl+Enter.
  h.type("edit note");
  h.key("Enter");
  await settle();
  const editor2 = h.get("note");
  editor2.value = "Book train & hotel";
  editor2.onkeydown({key: "Enter", ctrlKey: true, preventDefault() {}});
  await settle();
  assert.deepEqual(h.sent("context.note.set"), [{windowId: WINDOW, contextId: "trip", note: "Book train & hotel"}]);
  assert.equal(h.state.closed, true);

  // Top-level command exists for named current context and is absent on an unnamed window.
  const cmdNamed = await palette({scope: "commands", contexts});
  cmdNamed.type("context note");
  assert.equal(cmdNamed.labels()[0], "Edit context note…");
  const cmdUnnamed = await palette({scope: "commands", contexts: contexts.slice(1)});
  cmdUnnamed.type("context note");
  assert.deepEqual(cmdUnnamed.labels(), []);

  // Move destinations search and show context notes too.
  const move = await palette({scope: "commands", contexts});
  move.type("move to");
  move.key("Enter");
  await settle();
  move.type("krakow");
  assert.equal(move.labels()[0], "Trip");
  assert.equal(move.rows()[0].className, "option has-note");
  assert.equal(move.rows()[0].children.find(node => node.className === "row-note").title, "Book train to Krakow");
});

test("Connect tools mentions Alfred only on macOS, and a search for it finds the command only there", async () => {
  for (const [platform, locale, detail] of [
    ["MacIntel", "en", "Let the CLI, agents, and Alfred reach Context Tree."],
    ["MacIntel", "pl", "Pozwól CLI, agentom i Alfredowi łączyć się z Context Tree."],
    ["Linux x86_64", "en", "Let the CLI and agents reach Context Tree."],
    ["Linux x86_64", "pl", "Pozwól CLI i agentom łączyć się z Context Tree."],
    ["Win32", "en", "Let the CLI and agents reach Context Tree."],
  ]) {
    const page = await palette({platform, locale, scope: "commands"});
    const entry = page.run("commandEntries().find(entry => entry.id === 'connect-local-clients')");
    assert.equal(entry.detail, detail, platform);
    page.type("alfred");
    assert.deepEqual(page.labels(), platform === "MacIntel" ? [entry.label] : [], `${platform} ${locale}`);
  }
});

test("the commands about tools are called that, and the words of their old names still find them (#398)", async () => {
  for (const [locale, query, labels] of [
    ["en", "tools", ["Connect tools", "Disconnect tools", "Manage tools"]],
    ["en", "local clients", ["Connect tools", "Disconnect tools", "Manage tools"]],
    ["pl", "lokalnych klientów", ["Połącz narzędzia", "Rozłącz narzędzia", "Zarządzaj narzędziami"]],
    ["en", "Manage local clients", ["Manage tools"]],
    ["pl", "Połącz lokalnych klientów", ["Połącz narzędzia"]],
    ["pl", "Rozłącz lokalnych klientów", ["Rozłącz narzędzia"]],
    ["pl", "Zarządzaj lokalnymi klientami", ["Zarządzaj narzędziami"]],
    ["pl", "klientami", ["Zarządzaj narzędziami"]],
  ]) {
    const page = await palette({locale, scope: "commands"});
    page.type(query);
    const shown = page.labels();
    for (const label of labels) assert.ok(shown.includes(label), `${query}: ${label} in ${shown}`);
  }
});

const TRIP = {id: 7, title: "Lisbon", color: "blue", collapsed: false, note: "Flights booked"};
const groupedTabs = () => defaultTabs().map(tab => (tab.windowId === WINDOW ? {...tab, groupId: TRIP.id} : tab));

test("group commands act on the group of the active tab, and are missing without one", async () => {
  const plain = await palette({scope: "commands"});
  plain.type("group");
  assert.deepEqual(plain.labels(), ["Add current tab to group…"]);

  const open = () => palette({scope: "commands", tabGroups: [TRIP], tabs: groupedTabs()});
  const run = async (label, h) => {
    h.type(label);
    assert.equal(h.labels()[0], label);
    h.key("Enter");
    await settle();
    return h;
  };
  assert.deepEqual((await run("Close group", await open())).sent("group.close"), [{windowId: WINDOW, groupId: 7}]);
  assert.deepEqual((await run("Ungroup", await open())).sent("group.ungroup"), [{windowId: WINDOW, groupId: 7}]);
  assert.deepEqual((await run("Collapse group", await open())).sent("group.update"), [
    {windowId: WINDOW, groupId: 7, collapsed: true},
  ]);

  const rename = await run("Rename group…", await open());
  assert.equal(rename.search.value, "Lisbon");
  rename.type("Porto");
  rename.key("Enter");
  await settle();
  assert.deepEqual(rename.sent("group.update"), [{windowId: WINDOW, groupId: 7, title: "Porto"}]);

  const note = await run("Edit group note…", await open());
  assert.equal(note.get("note").value, "Flights booked");
  note.get("note").value = "Done";
  note.get("note").onkeydown({key: "Enter", ctrlKey: true, preventDefault() {}});
  await settle();
  assert.deepEqual(note.sent("group.note.set"), [{windowId: WINDOW, groupId: 7, note: "Done"}]);

  const color = await run("Change group color…", await open());
  color.type("Red");
  color.key("Enter");
  await settle();
  assert.deepEqual(color.sent("group.update"), [{windowId: WINDOW, groupId: 7, color: "red"}]);

  const move = await run("Move group to…", await open());
  assert.equal(move.get("crumb-title").textContent, "Move group “Lisbon”");
  move.type("Trip");
  move.key("Enter");
  await settle();
  assert.deepEqual(move.sent("group.move"), [{windowId: WINDOW, contextId: "trip", groupId: 7}]);
  assert.deepEqual(move.sent("tab.move"), []);
});

// Three open groups and a parked one with the ID of an open group. The tabs come in the order of the tab bar.
const searchGroups = () => {
  const [h1, h2, d1, d2, t1] = defaultTabs();
  const place = (tab, groupId, fields) => ({...tab, groupId, ...fields});
  return {
    tabs: [
      place(h1, undefined, {title: "Lisbon weather", active: false, lastUsedAt: 9}),
      place(h2, 7, {parentId: null, lastUsedAt: 1}),
      place({...h2, tabId: "h3"}, 7, {title: "Hotels", parentId: null, note: "", active: true, lastUsedAt: 5}),
      place(d1, 8, {lastUsedAt: 3}),
      place(d2, 8, {lastUsedAt: 4}),
      place(t1, 7),
    ],
    allGroups: [
      {...TRIP, windowId: WINDOW, contextId: "here"},
      {id: 8, title: "Kitchen", color: "red", collapsed: true, note: "", windowId: 73, contextId: "docs"},
      {id: 9, title: "Lisbon, closed", color: "red", collapsed: false, note: "", windowId: 73, contextId: "docs"},
      {id: 7, title: "Lisbon by train", color: "red", collapsed: false, note: "", windowId: null, contextId: "trip"},
    ],
  };
};

test("the palette finds a group, and Enter goes to its first tab (#512)", async () => {
  for (const scope of ["tabs", "all"]) {
    const h = await palette({scope, ...searchGroups()});
    assert.ok(!h.kinds().includes("tab-group"), "without a query, the last viewed tabs stay first");
    h.type("lisb");
    assert.deepEqual(h.labels(), ["Lisbon", "Lisbon weather"], "neither a parked group nor one without tabs");
    assert.equal(h.kinds()[0], "tab-group");
    assert.match(h.rows()[0].textContent, /Flights booked.*2 tabs.*Here/);
    assert.match(h.get("preview").textContent, /Lisbon.*Open group.*2 tabs.*Flights booked.*Child page.*Hotels/);
    h.key("Enter");
    await settle();
    assert.deepEqual(h.sent("tab.reveal"), [{windowId: WINDOW, contextId: "here", tabId: "h2"}]);
  }
});

test("a group goes before the tabs only when the query starts words of its name (#512)", async () => {
  const h = await palette({scope: "tabs", ...searchGroups()});
  for (const [query, labels] of [
    ["docs", ["Docs child", "Docs index", "Kitchen"]],
    ["kit", ["Kitchen"]],
    ["booked", ["Lisbon"]],
  ]) {
    h.type(query);
    assert.deepEqual(h.labels(), labels, query);
  }
  h.type("e");
  assert.equal(h.kinds().at(-1), "tab-group");
  h.type("kit");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.reveal"), [{windowId: 73, contextId: "docs", tabId: "d1"}]);
});

test("groups without a name go after the tabs, and at most two others go before them in All (#512)", async () => {
  const [home] = defaultTabs();
  const group = (id, title) => ({
    id,
    title,
    color: "red",
    collapsed: false,
    note: "",
    windowId: WINDOW,
    contextId: "here",
  });
  const page = (tabId, title, groupId) => ({...home, tabId, title, groupId, url: `https://${tabId}.test/`});
  const open = (scope, titles) =>
    palette({
      scope,
      allGroups: titles.map((title, index) => group(index + 1, title)),
      tabs: [page("work", "Work unit"), ...titles.map((_, index) => page(`t${index}`, "Page", index + 1))],
    });
  const unnamed = await open("all", ["", ""]);
  unnamed.type("un");
  assert.deepEqual(unnamed.labels().slice(0, 3), ["Work unit", "Unnamed group", "Unnamed group"]);

  const names = ["Work 1", "Work 2", "Work 3"];
  const all = await open("all", names);
  all.type("work");
  assert.deepEqual(all.labels(), ["Work 1", "Work 2", "Work unit", "Work 3"]);
  const tabs = await open("tabs", names);
  tabs.type("work");
  assert.deepEqual(tabs.labels(), [...names, "Work unit"]);
});

test("with Parked contexts on, a parked group opens its context at its first tab (#512)", async () => {
  const h = await palette({scope: "tabs", stored: {"searchIncludeSavedContexts.v1": true}, ...searchGroups()});
  h.type("lisbon");
  assert.deepEqual(h.labels(), ["Lisbon", "Lisbon by train", "Lisbon weather"]);
  h.key("ArrowDown");
  assert.match(h.get("preview").textContent, /Lisbon by train.*Saved group.*1 tab.*Trip/);
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.reveal"), [{windowId: null, contextId: "trip", tabId: "t1"}]);
});

// Finds the group "Kitchen", which is in another window than the palette.
const kitchen = async (options = {}) => {
  const data = searchGroups();
  data.allGroups[1].note = options.note ?? "";
  const h = await palette({scope: "tabs", ...data, ...options});
  h.type("kitchen");
  assert.deepEqual(h.labels(), ["Kitchen"]);
  return h;
};

test("→ on a group lists the actions of the sidebar's group menu, and they act in the group's window (#512)", async () => {
  const listed = await kitchen({note: "https://paint.test/"});
  listed.key("ArrowRight");
  assert.deepEqual(listed.labels(), [
    "Go to group",
    "New tab in group",
    "Expand group",
    "Rename group…",
    "Change group color…",
    "Edit group note…",
    "Move group to…",
    "Ungroup",
    "Open link in group note",
    "Close group",
  ]);

  const run = async (label, then = () => {}, options = {}) => {
    const h = await kitchen(options);
    chooseAction(h, label);
    await settle();
    then(h);
    await settle();
    return h;
  };
  const enter = text => h => {
    h.type(text);
    h.key("Enter");
  };
  const target = {windowId: 73, groupId: 8};
  for (const [label, then, method, params] of [
    ["Go to group", undefined, "tab.reveal", {windowId: 73, contextId: "docs", tabId: "d1"}],
    ["Expand group", undefined, "group.update", {...target, collapsed: false}],
    ["Rename group…", enter("Bath"), "group.update", {...target, title: "Bath"}],
    ["Change group color…", enter("Blue"), "group.update", {...target, color: "blue"}],
    ["Move group to…", enter("Trip"), "group.move", {...target, contextId: "trip"}],
    ["Ungroup", undefined, "group.ungroup", target],
  ]) {
    const h = await run(label, then);
    assert.deepEqual(h.sent(method), [params], label);
    assert.equal(h.state.closed, true, label);
  }
  const note = await run("Add group note…", h => {
    h.get("note").value = "Paint";
    h.get("note").onkeydown({key: "Enter", ctrlKey: true, preventDefault() {}});
  });
  assert.deepEqual(note.sent("group.note.set"), [{...target, note: "Paint"}]);

  const replies = {
    "tree.get": () => ({ok: true, result: [{id: "d1", groupId: 8, parentId: null}]}),
    "tab.open": () => ({ok: true, result: {id: "new"}}),
  };
  const opened = await run("New tab in group", undefined, {replies});
  assert.deepEqual(opened.sent("tree.get"), [{windowId: 73}]);
  assert.deepEqual(opened.sent("tab.open"), [{windowId: 73, url: "about:newtab", afterId: "d1"}]);
  assert.deepEqual(opened.sent("tab.reveal"), [{windowId: 73, tabId: "new"}]);
  assert.deepEqual(opened.sent("group.update"), [{...target, collapsed: false}]);
});

test("the keys for a tab's actions work on a group, and Ctrl+X closes it and keeps the palette open (#512)", async () => {
  const rename = await kitchen();
  rename.windowKey({key: "e", code: "KeyE"});
  assert.equal(rename.run("step.type"), "tab-name");

  let closed = false;
  const {tabs} = searchGroups();
  const h = await kitchen({
    replies: {
      "group.close": () => {
        closed = true;
        return {ok: true, result: {closed: 2}};
      },
      "palette.tabs": () => ({ok: true, result: closed ? tabs.filter(tab => tab.groupId !== 8) : tabs}),
    },
  });
  assert.ok(!h.rows()[0].children.some(child => child.className === "close-row"), "no ×, as in the sidebar");
  assert.match(h.get("preview").textContent, /Close group/);
  h.windowKey({key: "x", code: "KeyX"});
  await settle();
  assert.deepEqual(h.sent("group.close"), [{windowId: 73, groupId: 8}]);
  assert.deepEqual(h.labels(), []);
  assert.equal(h.state.closed, false);
  assert.match(h.get("status").textContent, /^Closed 2 tabs\. .*Undo close branch/);
});

test("closing a group from its → list goes back to the results, highlights a tab and offers Undo (#512)", async () => {
  let closed = false;
  const [home] = defaultTabs();
  const page = (tabId, title, groupId) => ({...home, tabId, title, groupId, active: false});
  const tabs = [page("a", "Note alone"), page("b", "Note b", 7), page("c", "Note c", 7)];
  const h = await palette({
    allGroups: [{...TRIP, note: "A note", windowId: WINDOW, contextId: "here"}],
    scope: "all",
    replies: {
      "group.close": () => {
        closed = true;
        return {ok: true, result: {closed: 2}};
      },
      "palette.tabs": () => ({ok: true, result: closed ? tabs.slice(0, 1) : tabs}),
    },
  });
  h.type("note");
  assert.deepEqual(h.labels().slice(0, 4), ["Note alone", "Note b", "Note c", "Lisbon"]);
  for (let i = 0; i < 3; i++) h.key("ArrowDown");
  chooseAction(h, "Close group");
  await settle();
  assert.equal(h.run("step"), null);
  assert.equal(h.search.value, "note");
  assert.equal(h.run("matches[active].label"), "Note alone", "no command is highlighted");
  h.type("undo close");
  assert.ok(h.labels().includes("Undo close branch"));
});

test("Move group to… names the tabs of a group in another window (#512)", async () => {
  const h = await kitchen();
  chooseAction(h, "Move group to…");
  assert.match(h.get("preview").textContent, /Docs child.*Docs index|Docs index.*Docs child/);
});

test("a parked group has only the actions that need no window (#512)", async () => {
  const data = searchGroups();
  data.allGroups[3].note = "https://trains.test/";
  const h = await palette({scope: "tabs", stored: {"searchIncludeSavedContexts.v1": true}, ...data});
  h.type("train");
  h.key("ArrowRight");
  assert.deepEqual(h.labels(), ["Reopen context", "Open link in group note"]);
  h.key("ArrowLeft");
  h.windowKey({key: "x", code: "KeyX"});
  await settle();
  assert.deepEqual(h.sent("group.close"), []);
  chooseAction(h, "Open link in group note");
  await settle();
  assert.deepEqual(h.sent("tab.open"), [{windowId: WINDOW, url: "https://trains.test/"}]);
});

test("tabs are listed also when their groups can't be read (#512)", async () => {
  const replies = {"palette.groups": () => ({ok: false, error: "Broken"})};
  const h = await palette({scope: "tabs", ...searchGroups(), replies});
  h.type("lisbon");
  assert.deepEqual(h.labels(), ["Lisbon weather"]);
});

test("Add to group… takes the selection to an existing group or a new one", async () => {
  const selection = [
    {id: "h1", title: "Home page", url: "https://example.com/home"},
    {id: "h2", title: "Child page", url: "https://example.com/child"},
  ];
  const open = async () => {
    const h = await palette({scope: "commands", tabGroups: [TRIP], selection});
    h.type("Add selected tabs to group");
    h.key("Enter");
    await settle();
    return h;
  };
  const existing = await open();
  assert.deepEqual(existing.labels(), ["Lisbon", "New group"]);
  existing.key("Enter");
  await settle();
  assert.deepEqual(existing.sent("group.add"), [{windowId: WINDOW, tabIds: ["h1", "h2"], groupId: 7}]);

  const created = await open();
  created.type("Reading");
  assert.deepEqual(created.labels(), ["New group “Reading”"]);
  created.key("Enter");
  await settle();
  assert.deepEqual(created.sent("group.create"), [{windowId: WINDOW, tabIds: ["h1", "h2"], title: "Reading"}]);
});

test("a tab's actions use the groups of the tab's own window", async () => {
  const h = await palette({
    scope: "tabs",
    replies: {"group.list": ({windowId}) => ({ok: true, result: windowId === 73 ? [TRIP] : []})},
  });
  h.type("Docs index");
  h.key("ArrowRight");
  h.type("Add to group");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.labels(), ["Lisbon", "New group"]);
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("group.add"), [{windowId: 73, tabIds: ["d1"], groupId: 7}]);
});

// Holds back the replies the palette waits for before it can show anything.
function heldReplies() {
  const waiting = [];
  let held = true;
  const answer = () => ({ok: true, result: defaultContexts()});
  const replies = {
    "context.list": () => (held ? new Promise(resolve => waiting.push(() => resolve(answer()))) : answer()),
  };
  return {
    replies,
    load: async () => {
      held = false;
      for (const reply of waiting) reply();
      await settle();
    },
  };
}

test("text typed before the palette has loaded gives results once it has, in every view (#252)", async () => {
  for (const [scope, text, expectedScope, label] of [
    ["", "trip", "contexts", "Trip"],
    ["", "#docs index", "tabs", "Docs index"],
    ["", ">settings", "commands", "Settings"],
    ["all", "docs", "all", "Docs"],
    ["all", "@trip", "contexts", "Trip"],
    ["tabs", "docs index", "tabs", "Docs index"],
    ["commands", ">settings", "commands", "Settings"],
  ]) {
    for (const early of [true, false]) {
      const {replies, load} = heldReplies();
      // `early` text is in the field before the palette's script has run.
      const h = await palette({scope, replies, typed: early ? text : ""});
      if (!early) h.type(text);
      assert.equal(h.get("status").textContent, "", "nothing clears or adds a message");
      assert.deepEqual([h.labels(), emptyText(h)], [[], []], "nothing claims there are no matches yet");
      const before = h.messages.length;
      h.key("Enter");
      h.key("Enter", {ctrlKey: true});
      h.key("Delete", {shiftKey: true});
      await load();
      const name = `${scope || "popup"}: ${text}`;
      assert.equal(h.run("scope"), expectedScope, name);
      assert.equal(h.labels()[0], label, name);
      assert.equal(h.search.value, text.replace(/^[@>#]/, ""), name);
      const ran = h.messages.slice(before).filter(message => /open|reveal|park|close$|used/.test(message.method));
      assert.deepEqual([ran, h.opened, h.state.closed, h.run("step")], [[], [], false, null], name);
      h.key("Enter");
      await settle();
      assert.equal(h.state.closed, true, `${name}: Enter works once the results are there`);
    }
  }
});

test("the view chosen before the palette has loaded stays chosen (#252)", async () => {
  const {replies, load} = heldReplies();
  const h = await palette({scope: "all", replies: {...replies, "palette.notice": () => ({ok: true, result: null})}});
  assert.equal(h.get("scope-all").getAttribute("aria-selected"), "true");
  h.get("status").textContent = "Loading…";
  h.key("Tab");
  h.key("Tab");
  assert.equal(h.get("status").textContent, "Loading…");
  await load();
  assert.equal(h.run("scope"), "commands");
  assert.equal(h.get("status").textContent, "");
});

test("Enter pressed before the loaded results were drawn runs nothing (#252)", async () => {
  const {replies, load} = heldReplies();
  const frames = [];
  const h = await palette({replies, frames});
  h.type("docs");
  h.state.now = 100;
  await load();
  assert.deepEqual(h.labels(), ["Docs"]);
  h.key("Enter", {timeStamp: 101});
  h.key("Delete", {shiftKey: true, timeStamp: 101});
  h.state.now = 110;
  for (const frame of frames.splice(0)) frame();
  h.key("Enter", {timeStamp: 105});
  h.key("Enter", {timeStamp: 120, repeat: true});
  await settle();
  assert.deepEqual(h.sent("context.open"), []);
  assert.equal(h.get("park-dialog").onclose, undefined);
  h.key("Enter", {timeStamp: 120});
  await settle();
  assert.deepEqual(h.sent("context.open"), [{contextId: "docs", windowId: WINDOW}]);
});

test("tabs that load later hold back Enter only when they change the highlighted row (#252)", async () => {
  for (const [scope, text, runs] of [
    ["contexts", "docs", true],
    ["all", "page", false],
  ]) {
    let tabsLoaded;
    const frames = [];
    const h = await palette({
      scope,
      frames,
      replies: {"palette.tabs": () => new Promise(resolve => (tabsLoaded = resolve))},
    });
    h.type(text);
    for (const frame of frames.splice(0)) frame();
    tabsLoaded({ok: true, result: defaultTabs()});
    await settle();
    assert.equal(h.labels()[0], runs ? "Docs" : "Home page");
    h.key("Enter", {timeStamp: 1});
    await settle();
    assert.equal(h.state.closed, runs, scope);
  }
});

test("after a failed load the commands still work, with the error showing (#252)", async () => {
  const h = await palette({
    typed: ">settings",
    replies: {"context.list": () => ({ok: false, error: "Storage failed"})},
  });
  assert.equal(h.get("status").textContent, "Storage failed");
  assert.equal(h.labels()[0], "Settings");
});

test("the highlighted row is scrolled into view after the preview is drawn and when the list resizes (#256)", async () => {
  const h = await palette({scope: "commands"});
  const seen = [];
  for (const row of h.rows())
    row.scrollIntoView = () => seen.push([row.id, h.get("preview").textContent.includes(row.children[1].textContent)]);
  h.key("ArrowDown");
  assert.deepEqual(seen.splice(0), [["result-1", true]]);
  h.state.resized();
  assert.deepEqual(seen, [["result-1", true]]);
});

test("on first run the typed text starts the name, selected, and only a second Enter saves it (#251)", async () => {
  const h = await palette({contexts: []});
  h.type("  work ");
  h.key("Enter");
  assert.equal(h.run("step.type"), "rename");
  assert.equal(h.search.value, "work");
  assert.deepEqual([h.search.selectionStart, h.search.selectionEnd], [0, 4]);
  h.key("Enter", {repeat: true});
  await settle();
  assert.deepEqual(h.sent("context.bind"), [], "holding Enter saves nothing");
  h.key("Escape");
  assert.equal(h.search.value, "  work ");
  h.key("Enter");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("context.bind"), [{name: "work", windowId: WINDOW}]);

  const empty = await palette({contexts: []});
  empty.key("Enter");
  assert.deepEqual([empty.run("step.type"), empty.search.value], ["rename", ""]);

  const command = await palette({contexts: [], scope: "commands"});
  command.type("name this");
  command.key("Enter");
  assert.deepEqual([command.run("step.type"), command.search.value], ["rename", ""], "a search for the command");
});

test("palette results mark the Polish letters a query without them found (#258)", async () => {
  const marks = node =>
    node.tagName === "MARK" ? [node.textContent] : (node.children ?? []).flatMap(child => marks(child));
  for (const form of ["NFC", "NFD"]) {
    const name = "Wyjazd do Łodzi – żółw".normalize(form);
    const h = await palette({
      contexts: [...defaultContexts(), {id: "l", name, windowId: null, tabs: 1}],
      tabs: [{...defaultTabs()[0], title: name}],
    });
    for (const [query, marked] of [
      ["lodzi", "Łodzi"],
      ["zolw", "żółw"],
      ["żółw", "żółw"],
    ]) {
      for (const view of ["contexts", "tabs"]) {
        h.run(`setScope("${view}")`);
        h.type(query);
        assert.deepEqual(h.labels(), [name]);
        assert.deepEqual(h.rows().flatMap(marks), [marked.normalize(form)]);
      }
    }
  }
});

// A palette whose tabs arrive only when `load` is called.
async function lateTabs(options = {}) {
  const {tabs = defaultTabs(), ...rest} = options;
  let reply;
  const frames = [];
  const h = await palette({
    ...rest,
    frames,
    replies: {"palette.tabs": () => (reply ? {ok: true, result: tabs} : new Promise(resolve => (reply = resolve)))},
  });
  const draw = () => {
    for (const frame of frames.splice(0)) frame();
  };
  draw();
  const highlighted = () => h.rows()[h.run("active")]?.children[1].textContent ?? null;
  return {
    ...h,
    draw,
    highlighted,
    goTo: label => {
      for (let i = 0; i < 60 && highlighted() !== label; i++) h.key("ArrowDown");
      assert.equal(highlighted(), label);
    },
    load: async () => {
      reply({ok: true, result: tabs});
      await settle();
    },
  };
}

test("a highlight the user moved stays on its result when more arrive, and the best match stays otherwise (#252)", async () => {
  const byKey = await lateTabs({scope: "all"});
  for (let i = 0; i < 4; i++) byKey.key("ArrowDown");
  const chosen = byKey.highlighted();
  assert.equal(byKey.run("matches[active].kind"), "command");
  await byKey.load();
  assert.deepEqual(byKey.groups(), ["Contexts", "Tabs", "Commands"]);
  assert.equal(byKey.highlighted(), chosen);
  assert.equal(byKey.search.getAttribute("aria-activedescendant"), `result-${byKey.run("active")}`);

  const byMouse = await lateTabs({scope: "all"});
  byMouse.rows()[4].onmousemove();
  const hovered = byMouse.highlighted();
  await byMouse.load();
  assert.equal(byMouse.highlighted(), hovered);

  for (const move of [() => {}, h => (h.key("ArrowDown"), h.type("page")), h => h.key("ArrowUp")]) {
    const h = await lateTabs({scope: "all", contexts: []});
    h.type("page");
    move(h);
    await h.load();
    assert.equal(h.highlighted(), "Home page", "the best match");
    h.key("Enter", {timeStamp: -1});
    assert.deepEqual(h.sent("tab.reveal"), [], "Enter waits until it is drawn");
    h.draw();
    h.key("Enter", {timeStamp: 1});
    await settle();
    assert.equal(h.sent("tab.reveal").length, 1);
  }
});

test("when the highlighted result is gone, the highlight goes to a neighbour, and Enter waits for it (#252)", async () => {
  // While the tabs load, both Pin and Unpin are listed. Then only the one that applies is.
  const h = await lateTabs({scope: "commands", tabs: [{...defaultTabs()[0], pinned: true}]});
  h.goTo("Pin tab");
  await h.load();
  assert.equal(h.highlighted(), "Unpin tab");
  h.key("Enter", {timeStamp: -1});
  await settle();
  assert.deepEqual(h.sent("tab.pin"), []);
  h.draw();
  h.key("Enter", {timeStamp: 1});
  await settle();
  assert.deepEqual(
    h.sent("tab.pin").map(({pinned}) => pinned),
    [false],
  );

  // In All, open tabs push a bookmark out of the few tabs listed. The highlight stays among the tabs.
  const pushed = await lateTabs({
    scope: "all",
    granted: true,
    stored: {"searchIncludeBookmarks.v1": true},
  });
  pushed.goTo("Matching bookmark");
  await pushed.load();
  assert.equal(pushed.labels().includes("Matching bookmark"), false);
  assert.equal(pushed.run("matches[active].group"), "tabs");
});

test("Esc returns to the same result when more arrived during the step (#252)", async () => {
  const h = await lateTabs({scope: "commands"});
  h.goTo("New context");
  h.key("Enter");
  assert.equal(h.run("step.type"), "rename");
  await h.load();
  h.key("Escape");
  assert.equal(h.highlighted(), "New context");
});

const CONTAINERS = [
  {
    cookieStoreId: "firefox-container-1",
    name: "Personal",
    colorCode: "#455fe7",
    iconUrl: "resource://c/fingerprint.svg",
  },
  {cookieStoreId: "firefox-container-2", name: "Work", colorCode: "#f4682c", iconUrl: "resource://c/briefcase.svg"},
];

test("container commands ask for a container and act on the active tab or the selection", async () => {
  const plain = await palette({scope: "commands"});
  plain.type("container");
  assert.deepEqual(plain.labels(), [], "without containers in Firefox there is nothing to choose");

  const tabs = defaultTabs().map(tab => (tab.tabId === "h1" ? {...tab, cookieStoreId: "firefox-container-2"} : tab));
  const open = async (label, extra = {}) => {
    const h = await palette({scope: "commands", containers: CONTAINERS, tabs, ...extra});
    h.type(label);
    assert.equal(h.labels()[0], label);
    h.key("Enter");
    await settle();
    return h;
  };
  const create = await open("New tab in container…");
  assert.deepEqual(create.labels(), ["No container", "Personal", "Work"]);
  create.type("pers");
  create.key("Enter");
  await settle();
  assert.deepEqual(create.sent("tab.open"), [
    {windowId: WINDOW, url: "about:newtab", afterId: "h1", containerId: "firefox-container-1"},
  ]);

  const reopen = await open("Reopen in container…");
  assert.deepEqual(reopen.labels(), ["No container", "Personal"], "the tab's own container is no choice");
  reopen.key("Enter");
  await settle();
  assert.deepEqual(reopen.sent("tab.reopen-in-container"), [
    {windowId: WINDOW, tabIds: ["h1"], containerId: "firefox-default"},
  ]);

  const selection = ["h1", "h2"].map(id => ({id, title: id, url: `https://example.com/${id}`}));
  const several = await open("Reopen selected tabs in container…", {selection});
  assert.deepEqual(several.labels(), ["No container", "Personal", "Work"], "the tabs are in different containers");
  several.type("work");
  several.key("Enter");
  await settle();
  assert.deepEqual(several.sent("tab.reopen-in-container"), [
    {windowId: WINDOW, tabIds: ["h1", "h2"], containerId: "firefox-container-2"},
  ]);
});

test("a tab result shows its container, and its actions offer the others in the tab's own window", async () => {
  const tabs = defaultTabs().map(tab => (tab.tabId === "d1" ? {...tab, cookieStoreId: "firefox-container-2"} : tab));
  const h = await palette({scope: "tabs", containers: CONTAINERS, tabs});
  h.type("docs index");
  const row = h.rows()[0];
  const mark = row.children.find(node => node.className === "label").children[0];
  assert.equal(mark.className, "container-mark");
  assert.equal(mark.style["--container-icon"], 'url("resource://c/briefcase.svg")');
  assert.equal(row.getAttribute("aria-description"), "Container: Work");

  h.key("ArrowRight");
  h.type("Reopen in container");
  h.key("Enter");
  h.type("Personal");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.reopen-in-container"), [
    {windowId: 73, tabIds: ["d1"], containerId: "firefox-container-1"},
  ]);
});

test("the palette says once that tabs lost their deleted container", async () => {
  const h = await palette({
    replies: {
      "palette.notice": () => ({ok: true, result: null}),
      "container.lost": () => ({ok: true, result: {tabs: 2}}),
    },
  });
  assert.match(h.get("status").textContent, /^2 tabs opened without a container/);
});

test("the palette stays open to say which tabs were not reopened in a container", async () => {
  const replies = {"tab.reopen-in-container": () => ({ok: true, result: {reopened: 1, loading: 1}})};
  const h = await palette({scope: "commands", containers: CONTAINERS, replies});
  h.type("Reopen in container");
  h.key("Enter");
  h.type("Work");
  h.key("Enter");
  await settle();
  assert.match(h.get("status").textContent, /^1 tab was left as it is/);
  assert.equal(h.state.closed, false);
});

test("the container step follows the palette's rules: polish letters, a moved highlight, held Enter", async () => {
  const containers = ["Zakupy", "Księgowość", "Łąka"].map((name, index) => ({
    ...CONTAINERS[0],
    cookieStoreId: `firefox-container-${index + 1}`,
    name,
  }));
  const h = await lateTabs({scope: "commands", containers});
  h.type("New tab in container…");
  h.key("Enter");
  h.key("Enter", {repeat: true});
  assert.equal(h.run("step.type"), "actions");
  for (const query of ["ksiegowosc", "KSIĘGOWOŚĆ"]) {
    h.type(query);
    assert.deepEqual(h.labels(), ["Księgowość"]);
  }
  h.type("");
  h.goTo("Łąka");
  await h.load();
  assert.equal(h.highlighted(), "Łąka", "tabs that arrive during the step leave the highlight");
  h.key("Enter");
  await settle();
  assert.deepEqual(
    h.sent("tab.open").map(({containerId}) => containerId),
    ["firefox-container-3"],
  );

  const back = await lateTabs({scope: "commands", containers});
  back.goTo("New tab in container…");
  back.key("Enter");
  await back.load();
  back.key("Escape");
  assert.equal(back.highlighted(), "New tab in container…");
});

test("holding Ctrl+X, Shift+Delete or Shift+Backspace closes at most one result, and none when held since before loading", async () => {
  const closed = h => [
    ...h.sent("tab.close").map(({tabIds}) => tabIds[0]),
    ...h.sent("context.park").map(({contextId}) => contextId),
    ...h.sent("context.delete").map(({contextId}) => contextId),
  ];
  const press = async (h, name, repeat = false) => {
    assert.equal(h.key(name, {...modifiers(name), repeat, timeStamp: 1}), true, "the key never edits the text");
    await settle();
  };
  const modifiers = name => (name === "x" ? {ctrlKey: true, code: "KeyX"} : {shiftKey: true});
  const views = [
    ["tabs", "page", ["h1", "h2"]],
    ["all", "page", ["h1", "h2"]],
    ["contexts", "", ["here", "docs"]],
  ];
  // Shift+Backspace closes only with an empty field.
  const empty = [
    ["tabs", "", ["h1", "h2"]],
    ["all", "", ["here", "docs"]],
    ["contexts", "", ["here", "docs"]],
  ];
  for (const name of ["x", "Delete", "Backspace"]) {
    for (const [scope, text, expected] of name === "Backspace" ? empty : views) {
      const {replies, load} = heldReplies();
      const replied = {
        ...replies,
        "tab.close": () => ({ok: true, result: {closed: 1}}),
      };
      const h = await palette({scope, replies: replied, stored: {"askBeforeParking.v1": false}});
      h.type(text);
      h.key(name, modifiers(name));
      await load();
      for (let i = 0; i < 5; i++) await press(h, name, true);
      assert.deepEqual(closed(h), [], `${scope}: held since before loading`);

      await press(h, name);
      for (let i = 0; i < 5; i++) await press(h, name, true);
      assert.deepEqual(closed(h), expected.slice(0, 1), `${scope}: held on a result`);

      await press(h, name);
      assert.deepEqual(closed(h), expected, `${scope}: a separate press`);
    }
  }
});

test("the context's note shows and hides in the open sidebar, unless every note shows", async () => {
  const contexts = defaultContexts();
  contexts[0].note = "Ship it";
  for (const label of ["Show context note", "Hide context note"]) {
    const h = await palette({scope: "commands", contexts, selection: []});
    h.state.noteShown = label === "Hide context note";
    h.type("context note top of the sidebar");
    assert.deepEqual(h.labels(), [label]);
    h.key("Enter");
    await settle();
    assert.equal(h.state.noteShown, label === "Show context note");
    assert.equal(h.state.closed, true);
  }
  for (const options of [
    {contexts},
    {contexts: defaultContexts(), selection: []},
    {contexts, selection: [], stored: {"sidebarAlwaysShowNotes.v1": true}},
  ]) {
    const h = await palette({scope: "commands", ...options});
    h.type("context note top of the sidebar");
    assert.deepEqual(h.labels(), []);
  }
});

test("commands open the links of the tab's, group's and context's notes", async () => {
  const contexts = defaultContexts();
  contexts[0].note = "Plan https://plan.test/";
  const tabs = defaultTabs();
  Object.assign(tabs[0], {note: "https://one.test/ https://two.test/", groupId: "g"});
  tabs[1].note = "https://child.test/";
  const tabGroups = [{id: "g", title: "Work", color: "blue", note: "https://group.test/"}];
  const replies = {"tree.get": () => ({ok: true, result: [{id: "h1", groupId: "g", parentId: null}]})};
  const run = async (query, label, choice, options = {}) => {
    const h = await palette({scope: "commands", contexts, tabs, tabGroups, replies, ...options});
    h.type(query);
    assert.ok(h.labels().includes(label), `${label} in ${h.labels()}`);
    await h.run(`matches.find(item => item.label === ${JSON.stringify(label)}).run()`);
    if (choice) {
      h.type(choice);
      h.key("Enter");
    }
    await settle();
    return h.sent("tab.open");
  };
  assert.deepEqual(await run("open link", "Open link in note…", "two"), [
    {windowId: WINDOW, url: "https://two.test/", parentId: "h1"},
  ]);
  assert.deepEqual(await run("open link", "Open link in note", null, {selection: [{id: "h2"}]}), [
    {windowId: WINDOW, url: "https://child.test/", parentId: "h2"},
  ]);
  assert.deepEqual(await run("open link", "Open link in group note"), [
    {windowId: WINDOW, url: "https://group.test/", afterId: "h1"},
  ]);
  assert.deepEqual(await run("open link", "Open link in context note"), [
    {windowId: WINDOW, url: "https://plan.test/"},
  ]);
});

test("questions that delete, park or archive a context show where its name ends (#390)", async () => {
  const name = "Trip” is empty. Delete it? “x\u202e";
  const shown = "Trip” is empty. Delete it? “x";
  const names = node =>
    node.children.filter(child => child.tagName?.toLowerCase() === "bdi").map(child => child.textContent);
  const contexts = [
    {id: "trip", name, windowId: null, tabs: 3},
    {id: "docs", name: `Docs ${name}`, windowId: 73, tabs: 1},
  ];
  const h = await palette({contexts});
  h.get("park-dialog").showModal = () => {};
  for (const [index, question, marked] of [
    [0, `Permanently delete “${shown}”?`, shown],
    [1, `Park “Docs ${shown}”?`, `Docs ${shown}`],
  ]) {
    h.run(`confirmContextClose(contexts[${index}])`);
    assert.equal(h.get("park-title").textContent, question);
    assert.deepEqual(names(h.get("park-title")), [marked]);
  }
  h.run("startContextNote(contexts[0], true)");
  await settle();
  assert.equal(h.get("crumb-title").textContent, `Archive “${shown}”?`);
  assert.deepEqual(names(h.get("crumb-title")), [shown]);
});

test("parked tabs with a time in the future come after those used since, in their order, and show no age (#404)", async () => {
  const day = 86400000;
  const row = (tabId, lastUsedAt) => ({
    ...defaultTabs()[0],
    tabId,
    title: tabId,
    windowId: null,
    contextId: "trip",
    contextName: "Trip",
    active: false,
    openedAt: Date.now() - day,
    lastUsedAt,
  });
  const now = Date.now();
  const rows = {
    "far ahead": row("far ahead", now + 3650 * day),
    "less ahead": row("less ahead", now + 3000 * day),
    yesterday: row("yesterday", now - day),
    "long ago": row("long ago", now - 400 * day),
    never: row("never", null),
    "just now": row("just now", now + 5000),
  };
  const h = await palette({scope: "tabs", stored: {"searchIncludeSavedContexts.v1": true}, tabs: Object.values(rows)});
  assert.deepEqual(h.labels(), ["just now", "yesterday", "long ago", "far ahead", "less ahead", "never"]);
  const preview = title => {
    h.type(title);
    return h.get("preview").textContent;
  };
  assert.match(preview("yesterday"), /viewed yesterday/);
  assert.match(preview("just now"), /viewed just now/, "a clock that was a few seconds off changes nothing");
  assert.doesNotMatch(preview("far ahead"), /viewed/);
});

test("the current tab is above the tab that was left for it, wherever they are, so closing goes on to older tabs (#400)", async () => {
  // Both have the time of the switch.
  const at = Date.now() - 60000;
  const row = (tabId, lastUsedAt, active = false) => ({...defaultTabs()[0], tabId, title: tabId, active, lastUsedAt});
  for (const order of [
    ["left", "current", "older", "oldest"],
    ["oldest", "current", "older", "left"],
  ]) {
    const rows = {left: row("left", at), current: row("current", at, true)};
    Object.assign(rows, {older: row("older", at - 1000), oldest: row("oldest", at - 2000)});
    const h = await palette({scope: "tabs", tabs: order.map(name => rows[name])});
    assert.deepEqual(h.labels(), ["current", "left", "older", "oldest"], order.join());
    h.key("ArrowDown");
    h.key("Backspace", {shiftKey: true});
    await settle();
    assert.equal(h.labels()[h.run("active")], "older", "a second press does not close the current tab");
  }
});

test("Archive context… asks for the note, then archives with it (#286)", async () => {
  const h = await palette({replies: {"context.note.get": () => ({ok: true, result: {note: "Spain"}})}});
  h.run("startContextNote(contexts[2], true)");
  await settle();
  const find = (node, tag) =>
    node.tagName === tag ? node : (node.children ?? []).map(child => find(child, tag)).find(Boolean);
  const editor = find(h.get("preview"), "TEXTAREA");
  assert.equal(editor.value, "Spain");
  assert.deepEqual(h.sent("context.archive"), []);
  editor.value = "Spain in May";
  editor.onkeydown({key: "Enter", ctrlKey: true, preventDefault() {}});
  await settle();
  assert.deepEqual(h.sent("context.archive"), [{windowId: WINDOW, contextId: "trip", note: "Spain in May"}]);
  assert.deepEqual(h.sent("context.note.set"), []);
});

test("Search archive opens the Archive page (#286)", async () => {
  const h = await palette({scope: "commands"});
  h.type("search archive");
  h.key("Enter");
  await settle();
  assert.deepEqual(structuredClone(h.opened), [{url: "moz-extension://test/archive.html"}]);
});

test("a click with a mouse that has not moved runs no result that came under it (#290)", async () => {
  const opened = h => h.sent("tab.reveal").map(({tabId}) => tabId);
  const changed = async () => {
    const h = await palette({scope: "tabs"});
    h.mouse.at(0);
    assert.equal(h.labels()[0], "Home page");
    h.run("tabs = tabs.filter(tab => tab.tabId !== 'h1'); renderLoaded()");
    assert.equal(h.labels()[0], "Child page");
    return h;
  };
  const still = await changed();
  still.mouse.stay();
  still.mouse.click();
  still.mouse.click();
  await settle();
  assert.deepEqual(opened(still), []);
  assert.equal(still.state.closed, false);
  still.mouse.move();
  still.mouse.click();
  await settle();
  assert.deepEqual(opened(still), ["h2"], "once it moved");

  for (const [name, act] of [
    ["wheel", h => (h.mouse.wheel(), h.mouse.click())],
    ["touch", h => h.mouse.click("touch")],
    ["keyboard or screen reader", h => h.mouse.click("")],
    ["Enter", h => h.key("Enter")],
  ]) {
    const h = await changed();
    act(h);
    await settle();
    assert.deepEqual(opened(h), ["h2"], name);
  }

  const kept = await palette({scope: "tabs"});
  kept.mouse.at(1);
  kept.run("renderLoaded()");
  kept.mouse.click();
  await settle();
  assert.deepEqual(opened(kept), ["h2"], "the same result is still there");
});

test("a mouse that moved before the new results were drawn has not seen them (#290)", async () => {
  const frames = [];
  const h = await palette({scope: "tabs", frames});
  const draw = () => {
    for (const frame of frames.splice(0)) frame();
  };
  draw();
  h.mouse.at(0);
  h.state.now = 100;
  h.run("tabs = tabs.filter(tab => tab.tabId !== 'h1'); renderLoaded()");
  h.mouse.move();
  h.state.now = 110;
  draw();
  h.mouse.move({timeStamp: 105});
  h.mouse.click();
  await settle();
  assert.deepEqual(h.sent("tab.reveal"), []);
  h.mouse.move();
  h.mouse.click();
  await settle();
  assert.equal(h.sent("tab.reveal").length, 1);
});

test("× on a saved tab that the palette opened under the mouse waits for a move (#290)", async () => {
  const h = await palette({
    scope: "tabs",
    stored: {"searchIncludeSavedContexts.v1": true},
    replies: {"tab.close": () => ({ok: true, result: {closed: 1}})},
  });
  const saved = h.labels().indexOf("Saved flight");
  h.mouse.rest(saved, true);
  h.mouse.click();
  h.state.now += 5000;
  h.mouse.click();
  await settle();
  assert.deepEqual(h.sent("tab.close"), []);
  h.mouse.move();
  h.mouse.click();
  await settle();
  assert.equal(h.sent("tab.close").length, 1, "once it moved");
});

test("× on the next open tab works at once, and × on a saved tab only after a move (#290)", async () => {
  const h = await palette({
    scope: "tabs",
    stored: {"searchIncludeSavedContexts.v1": true},
    replies: {"tab.close": () => ({ok: true, result: {closed: 1}})},
  });
  const closed = () => h.sent("tab.close").map(({tabIds}) => tabIds[0]);
  h.mouse.at(0, true);
  for (let i = 0; i < 6; i++) {
    h.mouse.click();
    await settle();
  }
  assert.deepEqual(closed(), ["h1", "h2", "d1", "d2"]);
  assert.deepEqual(h.labels(), ["Saved flight"]);
  h.state.now += 5000;
  h.run("renderLoaded()");
  h.mouse.click();
  h.state.now += 5000;
  h.run("renderLoaded()");
  h.mouse.click();
  await settle();
  assert.equal(closed().length, 4, "also seconds later, and after the list is drawn again");
  h.mouse.move();
  h.mouse.click();
  await settle();
  assert.equal(closed().at(-1), "t1");
});

test("results seen for a moment can be clicked without moving the mouse (#290)", async () => {
  const opened = h => h.sent("tab.reveal").map(({tabId}) => tabId);
  const h = await palette({scope: "tabs"});
  h.mouse.rest(0);
  h.mouse.click();
  await settle();
  assert.deepEqual(opened(h), ["h1"], "at once, on the first results of a palette that opened under the mouse");

  for (const [wait, expected] of [
    [400, []],
    [600, ["d1"]],
  ]) {
    const typed = await palette({scope: "tabs"});
    typed.mouse.rest(0);
    typed.type("docs index");
    typed.state.now += wait;
    typed.mouse.click();
    await settle();
    assert.deepEqual(opened(typed), expected, `${wait} ms after typing`);
  }
});

test("a first list that was never on screen does not count as seen (#290)", async () => {
  const frames = [];
  const h = await palette({scope: "tabs", frames});
  h.mouse.rest(0);
  h.run("renderLoaded()");
  for (const frame of frames.splice(0)) frame();
  h.mouse.click();
  await settle();
  assert.equal(h.sent("tab.reveal").length, 1);
});

test("a repeated click on the preview's Close tab does not reopen a saved context (#290)", async () => {
  const h = await palette({
    scope: "tabs",
    tabs: defaultTabs().filter(({tabId}) => ["h1", "d1", "t1"].includes(tabId)),
    stored: {"searchIncludeSavedContexts.v1": true},
    replies: {"tab.close": () => ({ok: true, result: {closed: 1}})},
  });
  h.mouse.atButton(1);
  for (let i = 0; i < 2; i++) {
    h.mouse.click();
    await settle();
  }
  assert.equal(h.sent("tab.close").length, 2);
  assert.deepEqual(h.labels(), ["Saved flight"]);
  const opened = () => h.messages.filter(({method}) => /^(context\.open|tab\.reveal)$/.test(method)).length;
  h.mouse.restButton(0);
  h.mouse.click();
  await settle();
  assert.equal(opened(), 0);
  h.state.now += 600;
  h.mouse.click();
  await settle();
  assert.equal(opened(), 1, "once the user has had time to see the button");
});

test("a second click on the row of a step's action chooses nothing in the step's list (#290)", async () => {
  const h = await palette({scope: "commands"});
  h.type("move tab to");
  h.mouse.at(0);
  h.mouse.click();
  await settle();
  assert.equal(h.run("step?.type"), "move");
  h.mouse.click();
  await settle();
  assert.equal(h.state.closed, false);
  assert.equal(h.messages.filter(({method}) => /move/.test(method)).length, 0);
});

test("the palette says how many batches wait for approval, and its button opens the approval screen (#27)", async () => {
  const none = await palette();
  assert.equal(none.get("approvals").hidden, true);
  const h = await palette({approvals: 1});
  assert.equal(h.get("approvals").hidden, false);
  assert.equal(h.get("approvals").textContent, "1 request is waiting for your approval");
  h.broadcast({approvalsWaiting: 2});
  assert.equal(h.get("approvals").textContent, "2 requests are waiting for your approval");
  await h.get("approvals").onclick({pointerType: ""});
  assert.deepEqual(h.messages.at(-1), {approvalScreen: "open"});
  assert.equal(h.state.closed, true);
  h.broadcast({approvalsWaiting: 0});
  assert.equal(h.get("approvals").hidden, true);
});

test("when the line about requests comes or goes, a mouse at rest removes no other saved tab (#27)", async () => {
  for (const [before, after] of [
    [0, 1],
    [1, 0],
  ]) {
    const h = await palette({
      scope: "tabs",
      approvals: before,
      stored: {"searchIncludeSavedContexts.v1": true},
      replies: {"tab.close": () => ({ok: true, result: {closed: 1}})},
    });
    const saved = h.labels().indexOf("Saved flight");
    h.state.now += 1000;
    h.mouse.at(saved - 1);
    h.broadcast({approvalsWaiting: after});
    // The rows moved, and the saved tab is now under the mouse.
    h.mouse.rest(saved, true);
    h.mouse.click();
    h.state.now += 5000;
    h.mouse.click();
    await settle();
    assert.deepEqual(h.sent("tab.close"), []);
    h.mouse.move();
    h.mouse.click();
    await settle();
    assert.equal(h.sent("tab.close").length, 1);
  }
});

test("a click on the line about requests that just came up under the mouse does nothing (#27)", async () => {
  const h = await palette({scope: "tabs"});
  h.state.now += 1000;
  h.broadcast({approvalsWaiting: 1});
  const click = pointerType => h.get("approvals").onclick({pointerType, timeStamp: h.state.now});
  const opened = () => h.messages.filter(({approvalScreen}) => approvalScreen === "open").length;
  h.state.now += 300;
  await click("mouse");
  assert.equal(opened(), 0);
  h.state.now += 300;
  await click("mouse");
  assert.equal(opened(), 1, "once the user has had time to see it");
});

test("preview trees show each tab's note under its title, clamped, and the details show the tab's own note in full, once", async () => {
  const tabs = defaultTabs();
  const long = "word ".repeat(1999).trim();
  tabs[0].note = "Start here";
  tabs[1].note = long;
  const h = await palette({scope: "tabs", tabs});
  const find = (className, node = h.get("preview")) =>
    node.children.flatMap(child =>
      typeof child === "string" ? [] : [...(child.className === className ? [child] : []), ...find(className, child)],
    );
  h.type("home");
  const [note] = find("note-preview clamped");
  assert.equal(find("note-preview clamped").length, 1);
  assert.equal(note.title, long, "the tooltip has the rest");
  assert.ok(
    long.startsWith(note.textContent) && note.textContent.length === 1000,
    "only text that can show is laid out",
  );
  const texts = className => find(className).map(node => node.textContent);
  assert.deepEqual(texts("note-preview"), ["Start here"]);
  h.type("child page");
  assert.deepEqual(texts("note-preview"), [long]);
  assert.deepEqual(texts("note-preview clamped"), ["Start here"], "the parent keeps its note");

  tabs[0].note = "Start here\n\n";
  const blank = await palette({scope: "tabs", tabs});
  blank.type("child page");
  assert.equal(find("note-preview clamped", blank.get("preview"))[0].textContent, "Start here", "no blank lines");

  const context = await palette({scope: "contexts", tabs});
  assert.deepEqual(
    find("note-preview clamped", context.get("preview")).map(node => node.title),
    ["Start here\n\n", long],
    "a context's details have no tab's note, so its tree has all of them",
  );
});

// `fullNotes` is what the sidebar says about each row: true when all of a long note shows, false when it is cut.
const withLongNotes = (fullNotes, options = {}) =>
  palette({
    scope: "commands",
    selection: [],
    stored: {"sidebarAlwaysShowNotes.v1": true},
    ...options,
    sidebarView: {
      groupRowId: ({id}) => `group-${id}`,
      fullNote: id => fullNotes[id],
      toggleNote: ({id}) => {
        fullNotes[id] = !fullNotes[id];
      },
    },
  });

test("a command shows a long note in full in the open sidebar, and shortens it again", async () => {
  const fullNotes = {h1: false};
  for (const [label, full] of [
    ["Show full note", true],
    ["Show less of note", false],
  ]) {
    const h = await withLongNotes(fullNotes);
    h.type(label);
    assert.deepEqual(h.labels(), [label]);
    h.key("Enter");
    await settle();
    assert.equal(fullNotes.h1, full);
    assert.equal(h.state.closed, true);
  }

  const selected = await withLongNotes({h2: false}, {selection: [{id: "h2", title: "Child page"}]});
  selected.type("show full note");
  assert.deepEqual(selected.labels(), ["Show full note"], "it is for the tab selected in the sidebar");

  const none = [
    await withLongNotes({}),
    await withLongNotes(
      {h1: false, h2: false},
      {
        selection: [
          {id: "h1", title: "Home page"},
          {id: "h2", title: "Child page"},
        ],
      },
    ),
    await palette({scope: "commands", stored: {"sidebarAlwaysShowNotes.v1": true}}),
  ];
  for (const h of none) {
    h.type("show full note");
    assert.deepEqual(h.labels(), [], "a note that fits, several tabs, or no open sidebar");
  }
});

test("a command shows a long group note in full", async () => {
  const tabs = defaultTabs();
  tabs[0].groupId = 5;
  const fullNotes = {"group-5": false};
  const h = await withLongNotes(fullNotes, {tabs, tabGroups: [{id: 5, title: "Work", color: "blue", note: "Long"}]});
  h.type("show full group note");
  assert.deepEqual(h.labels(), ["Show full group note"]);
  h.key("Enter");
  await settle();
  assert.equal(fullNotes["group-5"], true);
});

test("a search that finds another command never finds the commands for long notes first, until they are used", async () => {
  const tabs = defaultTabs();
  tabs[0].groupId = 5;
  const options = {tabs, tabGroups: [{id: 5, title: "Work", color: "blue", note: "Long"}]};
  for (const locale of ["en", "pl"]) {
    for (const full of [false, true]) {
      const before = await withLongNotes({}, {...options, locale});
      const h = await withLongNotes({h1: full, "group-5": full}, {...options, locale});
      const own = h.labels().filter(label => !before.labels().includes(label));
      assert.equal(own.length, 2);
      const words = own.flatMap(label => label.toLowerCase().split(" "));
      const queries = new Set(words.flatMap(word => Array.from(word, (_, end) => word.slice(0, end + 1))));
      for (const first of words) for (const second of words) queries.add(`${first} ${second}`);
      for (const query of queries) {
        before.type(query);
        h.type(query);
        if (before.labels().length) assert.equal(h.labels()[0], before.labels()[0], query);
      }
    }
  }
  const used = await withLongNotes(
    {h1: false},
    {
      replies: {"palette.usage": () => ({ok: true, result: {"full-note": {count: 1, lastUsedAt: 1}}})},
    },
  );
  used.type("show");
  assert.equal(used.labels()[0], "Show full note", "a command that is used rises, like any other");
});

test("a preview shows embedded site icons, and asks no site for one (#450)", async () => {
  const {run, document} = await palette();
  // An image starts to load once it has an address, before it is on the page.
  const create = document.createElement;
  let images = [];
  document.createElement = tag => {
    const node = create.call(document, tag);
    if (tag === "img") images.push(node);
    return node;
  };
  const shown = favIconUrl => {
    images = [];
    run(`siteIcon(${JSON.stringify({favIconUrl})})`);
    return images[0]?.src;
  };
  for (const icon of ["data:image/png;base64,AA==", "data:image/svg+xml,x", "moz-extension://1/icon.svg"]) {
    assert.equal(shown(icon), icon);
  }
  for (const icon of ["http://example.com/a.ico", "https://example.com/a.ico", "HTTPS://example.com/a.ico", null]) {
    assert.equal(shown(icon), undefined, icon);
  }
});

// What the line about a draft says, with its buttons, or null.
function draftLine(h) {
  const find = node => (node.className === "draft" ? node : (node.children ?? []).map(find).find(Boolean));
  const line = find(h.get("preview"));
  return line && !line.hidden ? line.children.map(part => part.textContent) : null;
}
function pressDraft(h, label) {
  const find = node =>
    node.textContent === label && node.onclick ? node : (node.children ?? []).map(find).find(Boolean);
  find(h.get("preview")).click();
}
const noteField = h => h.get("preview").children.find(child => child.id === "note");
async function openNote(session, note, start = "startNote(tabs[0])") {
  const replies = Object.fromEntries(
    ["tab.note.get", "context.note.get"].map(method => [method, () => ({ok: true, result: {note}})]),
  );
  const h = await palette({session, replies, isFirefox: true});
  h.run(start);
  await settle();
  return h;
}
function typeNote(h, text) {
  noteField(h).value = text;
  noteField(h).oninput();
}

test("a note that Esc closed is offered in the same step of the same tab, and only there (#460)", async () => {
  const session = {};
  typeNote(await openNote(session, "Old"), "Old and long");
  // The popup is gone. Nothing was saved for good.
  let h = await openNote(session, "Old");
  assert.equal(noteField(h).value, "Old and long");
  assert.deepEqual(draftLine(h), ["Not saved yet", "Discard"]);
  assert.deepEqual(h.sent("tab.note.set"), []);
  for (const other of ["startNote(tabs[1])", "startContextNote(contexts[0])", "startContextNote(contexts[0], true)"]) {
    h = await openNote(session, "Old", other);
    assert.deepEqual([noteField(h).value, draftLine(h)], ["Old", null], other);
  }
  h = await openNote(session, "Old");
  noteField(h).onkeydown({key: "Enter", ctrlKey: true, preventDefault() {}});
  await settle();
  assert.equal(h.sent("tab.note.set")[0].note, "Old and long");
  assert.deepEqual(session, {}, "saved, so there is nothing left to offer");
});

test("a note that was changed elsewhere is shown, and the draft beside it (#460)", async () => {
  const session = {};
  typeNote(await openNote(session, "Old"), "My long\nnote");
  let h = await openNote(session, "From a tool");
  assert.equal(noteField(h).value, "From a tool");
  assert.deepEqual(draftLine(h), ["Not saved: “My long note”", "Use it", "Discard"]);
  pressDraft(h, "Use it");
  assert.equal(noteField(h).value, "My long\nnote");
  assert.deepEqual(draftLine(h), ["Not saved yet", "Discard"]);
  pressDraft(h, "Discard");
  assert.deepEqual([noteField(h).value, draftLine(h), session], ["From a tool", null, {}]);
  h = await openNote(session, "From a tool");
  assert.equal(draftLine(h), null);
});

test("a name that Esc closed is offered for the same tab, context, group and window (#460)", async () => {
  for (const [start, method, field] of [
    ["startTabName(tabs[0])", "tab.name.set", "name"],
    ["startRename(contexts[0])", "context.rename", "name"],
    ["startRename(null)", "context.bind", "name"],
    ["groupOperations.rename(groups[0])", "group.update", "title"],
  ]) {
    const session = {};
    const open = async () => {
      const group = {id: 7, title: "Work", color: "blue", note: ""};
      const h = await palette({session, tabGroups: [group], isFirefox: true});
      h.run(start);
      return h;
    };
    const shown = (await open()).get("search").value;
    (await open()).type("Better name");
    let h = await open();
    assert.equal(h.get("search").value, "Better name", start);
    assert.deepEqual(draftLine(h), ["Not saved yet", "Discard"], start);
    assert.equal(h.get("draft-status").textContent, "Not saved yet", "a screen reader hears it");
    pressDraft(h, "Discard");
    assert.deepEqual([h.get("search").value, draftLine(h), session], [shown, null, {}], start);
    h.type("Better name");
    h = await open();
    h.key("Enter");
    await settle();
    assert.equal(h.sent(method)[0][field], "Better name", start);
    assert.deepEqual(session, {}, start);
  }
});

test("a name for parking is offered again, and goes away once the window is parked (#460)", async () => {
  const session = {};
  const open = async () => {
    const h = await palette({session, isFirefox: true});
    h.run("askBeforeParking = false; startParkUnnamed()");
    return h;
  };
  (await open()).type("Trip to Rome");
  const h = await open();
  assert.equal(h.get("search").value, "Trip to Rome");
  h.key("Enter");
  await settle();
  assert.equal(h.sent("context.park")[0].name, "Trip to Rome");
  assert.deepEqual(session, {});
});

test("a second Enter does not save a draft that nobody has seen again (#460)", async () => {
  for (const [start, method] of [
    ["startTabName(tabs[0])", "tab.name.set"],
    ["startRename(contexts[0])", "context.rename"],
    ["startNote(tabs[0])", "tab.note.set"],
  ]) {
    const isNote = method === "tab.note.set";
    const session = {};
    const open = async () => {
      const h = await palette({session, isFirefox: true});
      h.run(start);
      await settle();
      return h;
    };
    const press = async (h, timeStamp) => {
      const event = {key: "Enter", ctrlKey: isNote, timeStamp, preventDefault() {}, stopPropagation() {}};
      event.preventDefault = () => {
        event.defaultPrevented = true;
      };
      if (isNote) noteField(h).onkeydown(event);
      else h.search.onkeydown(event);
      await settle();
      return h.sent(method).length;
    };
    const first = await open();
    if (isNote) typeNote(first, "Given up");
    else first.type("Given up");
    const h = await open();
    assert.equal(await press(h, 150), 0, start);
    assert.equal(await press(h, 600), 1, `${start}: once it can have been seen`);
    assert.deepEqual(session, {}, start);

    const again = await open();
    if (isNote) typeNote(again, "Given up");
    else again.type("Given up");
    const clicked = await open();
    (isNote ? noteField(clicked) : clicked.search).onpointerdown();
    assert.equal(await press(clicked, 150), 1, `${start}: after a click in the field`);
  }
});

test("a command goes to the other tab with the current tab's page, and asks which one if there are several (#517)", async () => {
  const saved = {
    tabId: "t9",
    windowId: null,
    contextId: "trip",
    contextName: "Trip",
    parentTitle: null,
    lastUsedAt: null,
  };
  const open = {
    tabId: "d2",
    windowId: 73,
    contextId: "docs",
    contextName: "Docs",
    parentTitle: "Index",
    lastUsedAt: null,
  };
  const find = async copies => {
    const h = await palette({
      scope: "commands",
      replies: {"tab.copies": () => ({ok: true, result: {tabId: "h1", copies}})},
    });
    h.type("tab with this page");
    return h;
  };
  const one = await find([open]);
  assert.deepEqual(one.sent("tab.copies"), [{windowId: WINDOW, any: true}]);
  assert.equal(one.labels()[0], "Go to the other tab with this page");
  assert.equal(one.run("matches[0].detail"), "Already open in “Docs”. Closes this tab.");
  one.key("Enter");
  await settle();
  assert.deepEqual(one.sent("tab.copies.go"), [{windowId: WINDOW, tabId: "h1", copy: open}]);
  assert.equal(one.state.closed, true);

  const several = await find([open, saved]);
  assert.equal(several.labels()[0], "Go to another tab with this page…");
  several.key("Enter");
  assert.deepEqual(several.labels(), ["Docs", "Trip"]);
  assert.deepEqual([...several.run("matches.map(item => item.detail)")], ["Under “Index”", "Saved"]);
  several.type("trip");
  several.key("Enter");
  await settle();
  assert.deepEqual(several.sent("tab.copies.go"), [{windowId: WINDOW, tabId: "h1", copy: saved}]);

  const known = await find([open]);
  known.type("go to");
  assert.deepEqual(known.labels().slice(0, 2), ["Go to previous tab", "Go to the other tab with this page"]);

  const none = await find([]);
  assert.ok(!none.labels().some(label => label.includes("with this page")));
});

// What the background answers while its context store can't give the saved contexts (extension/context-store.js).
const REFUSALS = {
  en: {
    contextsNotRead:
      "Your saved contexts could not be read just now. They are still stored, so don't remove Context Tree. Free some disk space or restart your browser, then try again.",
    contextsNewer:
      "Your saved contexts were stored by a newer version of Context Tree. They are still stored. Update Context Tree to use them.",
  },
  pl: {
    contextsNotRead:
      "Nie udało się teraz odczytać zapisanych kontekstów. Nadal są zapisane, więc nie usuwaj Context Tree. Zwolnij miejsce na dysku lub uruchom przeglądarkę ponownie i spróbuj jeszcze raz.",
    contextsNewer:
      "Zapisane konteksty pochodzą z nowszej wersji Context Tree. Nadal są zapisane. Zaktualizuj Context Tree, aby z nich korzystać.",
  },
};

// A palette whose background answers as it does while its store refuses with the code in `store.refuses`: what reads
// or saves a context is refused, and the open tabs are listed without their contexts (tests/test_contexts_refused.js).
// `refuses: null` opens it with a store that works, which a test can make refuse later, as Chrome's background can
// when it starts again under an open palette.
async function paletteWithoutContexts({
  replies = {},
  refuses = "contextsNotRead",
  store = {refuses},
  tabs = defaultTabs(),
  ...options
} = {}) {
  const refusal = () => ({ok: false, error: REFUSALS[options.locale ?? "en"][store.refuses], code: store.refuses});
  const answer = result => ({ok: true, result});
  const unlessRefused = result => params => (store.refuses ? refusal() : answer(result(params)));
  const unknown = row => ({...row, contextId: null, contextName: null, contextUnknown: true});
  const needed = {
    "context.list": defaultContexts,
    "tab.copies": () => ({tabId: null, copies: []}),
    "tab.move": () => ({moved: 1}),
    "context.rename": () => ({}),
    "branch.undo": () => ({restored: 1}),
    ...replies,
  };
  const h = await palette({
    ...options,
    tabs,
    replies: {
      "palette.notice": () => answer(null),
      "palette.tabs": params => {
        if (!store.refuses) return answer(paletteTabs(tabs, params));
        const opensOnly = !params.contextId && (!params.all || params.parked === false);
        return opensOnly ? answer(paletteTabs(tabs, params).map(unknown)) : refusal();
      },
      "tab.close": () => answer({closed: 1}),
      ...Object.fromEntries(Object.entries(needed).map(([method, result]) => [method, unlessRefused(result)])),
    },
  });
  return {
    ...h,
    store,
    notice: () => h.get("page-notice").children.map(line => line.textContent),
    // Everything in the list, also a line that says why it is empty.
    listed: () => h.get("results").children.map(row => row.textContent),
    // How long the palette waits before it asks again.
    waiting: () => h.state.timers.flatMap(timer => (timer?.ms === 5000 ? [timer.ms] : [])),
    // Five seconds pass.
    elapse: async () => {
      for (const [index, timer] of [...h.state.timers.entries()]) {
        if (timer?.ms !== 5000) continue;
        h.state.timers[index] = null;
        timer.run();
      }
      await settle();
    },
  };
}

test("while the saved contexts can't be read, the palette says so where the results start, and not that nothing matches (#556)", async () => {
  for (const locale of ["en", "pl"]) {
    for (const code of ["contextsNotRead", "contextsNewer"]) {
      const h = await paletteWithoutContexts({locale});
      h.store.refuses = code;
      await h.elapse();
      assert.deepEqual(h.notice(), [REFUSALS[locale][code]], `${locale}, ${code}`);
    }
  }
  const h = await paletteWithoutContexts();
  assert.deepEqual(h.notice(), [REFUSALS.en.contextsNotRead]);
  assert.equal(h.get("status").textContent, "", "not in the status line as well");
  assert.equal(h.document.activeElement, h.search);
  assert.deepEqual(h.listed(), [], "no context, and no line that says that nothing matches");
  h.type("trip");
  assert.deepEqual(h.listed(), []);
  h.type("");
  h.type("#");
  assert.equal(h.run("scope"), "tabs");
  // The open tabs of every window need no saved context (#583). Those of parked contexts are not listed.
  assert.deepEqual(h.labels(), ["Home page", "Child page", "Docs index", "Docs child"]);
  assert.deepEqual(
    [...h.run("matches.map(item => item.meta)")],
    ["Current window", "Current window", "Another window", "Another window"],
    "no window is called unnamed: each can have a context",
  );
  assert.deepEqual(emptyText(h), []);
  h.type("flight");
  assert.deepEqual(h.listed(), [], "a search that finds no open tab can still have a parked one");
  h.type("");
  assert.equal(h.get("status").textContent, "");

  // The commands need no saved contexts, but for those that read or save one.
  h.key("Backspace");
  h.type(">");
  assert.equal(h.run("scope"), "commands");
  const commands = h.labels();
  for (const label of ["New tab", "Toggle sidebar", "Settings", "Close tab", "Search archive"]) {
    assert.ok(commands.includes(label), label);
  }
  for (const label of ["Name this window", "New context…", "Park context"]) {
    assert.ok(!commands.includes(label), `${label}: the window is not known to have no name`);
  }
  for (const label of ["Move tab to…", "Save contexts…", "Load contexts…"]) {
    assert.ok(!commands.includes(label), `${label}: it would be refused`);
  }
  h.type("nothing like it");
  assert.deepEqual(emptyText(h), ["No matches."], "every command was searched");
  h.type("");
  h.key("Backspace");
  assert.equal(h.run("scope"), "all");
  assert.deepEqual(h.groups(), ["Tabs", "Commands"]);
});

test("the palette's notice is a live region above the results, empty until there is something to say (#556)", () => {
  const html = source("contexts.html");
  assert.match(html, /<div class="panes">\s*<div id="page-notice" role="status"><\/div>\s*<ul id="results"/);
});

test("the palette is back by itself once the saved contexts are read, and keeps what was typed (#556)", async () => {
  const h = await paletteWithoutContexts({scope: "all"});
  h.type("docs");
  assert.deepEqual(h.waiting(), [5000], "it asks again by itself");

  // Still refused: nothing changes, so a screen reader does not read the notice again, and the list is not drawn anew.
  const [line] = h.get("page-notice").children;
  const rows = h.get("results").children;
  await h.elapse();
  assert.equal(h.get("page-notice").children[0], line);
  assert.deepEqual(h.get("results").children, rows);
  assert.deepEqual(h.sent("context.list").length, 2);
  assert.deepEqual(h.waiting(), [5000]);

  h.type("docs");
  h.get("settings").focus();
  h.store.refuses = null;
  await h.elapse();
  assert.deepEqual(h.notice(), []);
  assert.equal(h.get("status").textContent, "");
  assert.equal(h.search.value, "docs");
  assert.equal(h.run("scope"), "all");
  assert.deepEqual(h.groups(), ["Contexts", "Tabs"]);
  assert.deepEqual(h.labels(), ["Docs", "Docs index", "Docs child"]);
  assert.equal(h.document.activeElement, h.get("settings"), "the focus stays where it was");
  assert.deepEqual(h.waiting(), [], "and it stops asking");
  h.type("");
  h.type(">name this");
  assert.equal(h.labels()[0], "Rename this context");
});

test("a step that is open stays when the saved contexts are read again (#556)", async () => {
  const h = await paletteWithoutContexts({scope: "commands"});
  assert.deepEqual(h.notice(), [REFUSALS.en.contextsNotRead]);
  h.type("density");
  h.key("Enter");
  assert.equal(h.run("step.type"), "actions");
  const choices = h.labels();
  h.store.refuses = null;
  await h.elapse();
  assert.deepEqual(h.notice(), []);
  assert.equal(h.run("step.type"), "actions");
  assert.deepEqual(h.labels(), choices);
});

test("when the store refuses only from the tabs on, the palette says so and lists no context (#556)", async () => {
  // As in the Chrome build, where the background can start again between two requests: the contexts were answered,
  // and the tabs come without theirs.
  const store = {refuses: null, asked: 0};
  const h = await paletteWithoutContexts({
    scope: "all",
    store,
    replies: {
      "context.list": () => {
        if (!store.asked++) store.refuses = "contextsNotRead";
        return defaultContexts();
      },
    },
  });
  assert.deepEqual(h.notice(), [REFUSALS.en.contextsNotRead]);
  assert.deepEqual(h.groups(), ["Tabs", "Commands"], "no context that a request would be refused for");
  assert.equal(h.get("status").textContent, "");
  h.store.refuses = null;
  await h.elapse();
  assert.deepEqual(h.notice(), []);
  assert.deepEqual(h.groups(), ["Contexts", "Tabs", "Commands"]);
  assert.equal(h.run("tabs.length"), 4);
});

test("when the notice goes under a step that is not drawn anew, a still mouse runs nothing that came under it (#556)", async () => {
  const selection = [{id: "h1", title: "Home page", url: "https://example.com/home"}];
  const tabGroups = [TRIP, {...TRIP, id: 8, title: "Porto"}];
  const open = async () => {
    const h = await paletteWithoutContexts({scope: "commands", tabGroups, selection});
    h.type("Add selected tab to group");
    h.key("Enter");
    await settle();
    assert.equal(h.run("step.type"), "group");
    assert.deepEqual(h.labels(), ["Lisbon", "Porto", "New group"]);
    // The mouse rests on the first group. Without the notice the list is higher, and the second one is there.
    h.mouse.at(0);
    const rows = h.get("results").children;
    h.store.refuses = null;
    await h.elapse();
    assert.deepEqual(h.notice(), []);
    assert.deepEqual(h.get("results").children, rows, "the step's list is not drawn anew");
    h.mouse.rest(1);
    h.mouse.stay();
    return h;
  };
  const still = await open();
  still.mouse.click();
  await settle();
  assert.deepEqual(still.sent("group.add"), [], "the tab would be in the wrong group");
  assert.equal(still.state.closed, false);
  still.mouse.move();
  still.mouse.click();
  await settle();
  assert.deepEqual(still.sent("group.add"), [{windowId: WINDOW, tabIds: ["h1"], groupId: 8}], "once it moved");

  const later = await open();
  later.state.now += 600;
  later.mouse.click();
  await settle();
  assert.deepEqual(later.sent("group.add"), [{windowId: WINDOW, tabIds: ["h1"], groupId: 8}], "or was seen");
});

// ---------- The tabs of parked contexts, which are read apart from those of the windows ----------
const PARKED_ON = {"searchIncludeSavedContexts.v1": true};
const OPEN_TABS = {all: true, includeNotes: true, includeUnnamed: true, parked: false};
const PARKED_TABS = {all: true, includeNotes: true, parked: "only"};
// What was asked for tabs, without the window that asked.
const tabsAsked = h => h.sent("palette.tabs").map(({windowId, ...params}) => params);

// A palette whose answers with the tabs of parked contexts arrive only when `load` is called, and whose frames are
// drawn by `draw`. With `openLate`, the tabs of the windows wait too, for `loadOpen`.
async function lateParked({tabs = defaultTabs(), openLate = false, refuse = () => null, ...options} = {}) {
  const held = {open: [], parked: []};
  const frames = [];
  const h = await palette({
    ...options,
    tabs,
    frames,
    replies: {
      "palette.notice": () => ({ok: true, result: null}),
      ...options.replies,
      "palette.tabs": params => {
        const answer = () => refuse(params) ?? {ok: true, result: paletteTabs(tabs, params)};
        const late = params.parked === "only" || params.contextId ? held.parked : openLate && params.all && held.open;
        const release = resolve => Object.assign(() => resolve(answer()), {params});
        return late ? new Promise(resolve => late.push(release(resolve))) : answer();
      },
    },
  });
  const draw = () => {
    for (const frame of frames.splice(0)) frame();
  };
  const release = async list => {
    for (const reply of list.splice(0)) reply();
    await settle();
  };
  return {
    ...h,
    tabs,
    draw,
    // The frame that shows what is there, after which the palette asks for the tabs of the parked contexts.
    shown: async () => {
      await settle();
      draw();
      await settle();
    },
    highlighted: () => h.rows()[h.run("active")]?.children[1].textContent ?? null,
    loadOpen: () => release(held.open),
    load: () => release(held.parked),
    // Only the answers for one context arrive, and the one with all parked tabs stays on its way.
    loadContexts: async () => {
      for (const reply of held.parked.filter(({params}) => params.contextId)) {
        held.parked.splice(held.parked.indexOf(reply), 1);
        reply();
      }
      await settle();
    },
    waiting: () => held.parked.length,
  };
}

test("opening asks for the tabs of the windows alone, and for those of parked contexts only where the results list them", async () => {
  const opening = [
    "context.list",
    "palette.usage",
    "palette.notice",
    "group.list",
    "container.lost",
    "palette.tabs",
    "palette.groups",
    "tab.copies",
  ];
  for (const scope of ["", "all", "commands", "tabs"]) {
    for (const stored of [{}, PARKED_ON]) {
      const name = `${scope || "the toolbar button"}, Parked contexts ${stored === PARKED_ON ? "on" : "off"}`;
      const lists = stored === PARKED_ON && (scope === "all" || scope === "tabs");
      const h = await palette({scope, stored});
      assert.deepEqual(tabsAsked(h), [OPEN_TABS, ...(lists ? [PARKED_TABS] : [])], name);
      assert.deepEqual(
        h.messages.flatMap(({method}) => method ?? []),
        [...opening, ...(lists ? ["palette.tabs"] : [])],
        `${name}: each thing is asked for once`,
      );
    }
  }

  // Off, they are asked for when the source is turned on, and never again.
  const h = await palette({scope: "tabs"});
  h.type("flight");
  assert.deepEqual(emptyText(h), ["No matches."], "parked contexts are left out of the search");
  await h.get("toggle-saved").onclick();
  assert.deepEqual(h.labels(), ["Saved flight"]);
  await h.get("toggle-saved").onclick();
  assert.deepEqual(emptyText(h), ["No matches."]);
  await h.get("toggle-saved").onclick();
  assert.deepEqual(h.labels(), ["Saved flight"]);
  assert.deepEqual(tabsAsked(h), [OPEN_TABS, PARKED_TABS]);

  // On, they are asked for when a view that lists tabs is chosen.
  for (const go of [h => h.type("#"), h => h.type(">search tabs") ?? h.key("Enter"), h => h.key("Backspace")]) {
    const later = await palette({scope: "commands", stored: PARKED_ON});
    assert.deepEqual(tabsAsked(later), [OPEN_TABS]);
    go(later);
    await settle();
    assert.ok(["tabs", "all"].includes(later.run("scope")));
    assert.deepEqual(tabsAsked(later), [OPEN_TABS, PARKED_TABS]);
    later.type("flight");
    assert.equal(later.labels()[0], "Saved flight");
  }
});

test("a query that only a parked tab matches finds it once its tabs arrive, and until then nothing says that nothing matches", async () => {
  for (const scope of ["tabs", "all"]) {
    // Typed before the palette's script has run, and before anything is read.
    const h = await lateParked({scope, stored: PARKED_ON, typed: "flight", openLate: true});
    assert.deepEqual([h.labels(), emptyText(h)], [[], ["Loading tabs…"]], `${scope}: from the first results on`);
    await h.loadOpen();
    assert.deepEqual([h.labels(), emptyText(h)], [[], ["Loading tabs…"]], scope);
    assert.equal(h.waiting(), 0, "the parked tabs are asked for after the frame that shows the open ones");
    await h.shown();
    assert.equal(h.waiting(), 1);
    h.type("flight s");
    h.type("flight");
    assert.deepEqual([h.labels(), emptyText(h)], [[], ["Loading tabs…"]], `${scope}: also for what is typed meanwhile`);
    h.key("Enter", {timeStamp: 1});
    h.state.now = 100;
    await h.load();
    assert.deepEqual([h.labels(), emptyText(h)], [["Saved flight"], []], scope);
    assert.equal(h.highlighted(), "Saved flight");
    h.key("Enter", {timeStamp: 101});
    await settle();
    assert.deepEqual(h.sent("tab.reveal"), [], "Enter waits until the result is drawn");
    h.state.now = 110;
    h.draw();
    h.key("Enter", {timeStamp: 120});
    await settle();
    assert.deepEqual(h.sent("tab.reveal"), [{tabId: "t1", contextId: "trip", windowId: null}]);
    assert.deepEqual(tabsAsked(h), [OPEN_TABS, PARKED_TABS]);
  }

  // With the source off, nothing of a parked context is searched, so nothing is on its way.
  const off = await lateParked({scope: "tabs", typed: "flight"});
  await off.shown();
  assert.deepEqual([emptyText(off), off.waiting()], [["No matches."], 0]);
});

test("while the tabs of parked contexts are on their way, the results end with a line that says so, whatever is drawn after it", async () => {
  const open = Array.from({length: 150}, (_, index) => ({
    ...defaultTabs()[0],
    tabId: `o${index}`,
    title: `Open ${index}`,
    active: index === 0,
  }));
  const h = await lateParked({scope: "tabs", stored: PARKED_ON, tabs: [...open, defaultTabs()[4]]});
  const lines = () => h.get("results").children.map(row => (row.className === "empty" ? row.textContent : "row"));
  assert.deepEqual([h.labels().length, lines().at(-1), emptyText(h)], [100, "Loading tabs…", ["Loading tabs…"]]);
  await h.shown();
  assert.equal(h.waiting(), 1);
  for (let i = 0; i < 97; i++) h.key("ArrowDown");
  assert.equal(h.labels().length, 150, "more rows are drawn as the highlight nears the end");
  assert.deepEqual([lines().at(-1), emptyText(h)], ["Loading tabs…", ["Loading tabs…"]], "the line stays the last one");
  assert.equal(h.highlighted(), "Open 97");
  await h.load();
  assert.equal(h.highlighted(), "Open 97", "the highlight stays where the user took it");
  assert.deepEqual(emptyText(h), []);
  for (let i = 0; i < 60; i++) h.key("ArrowDown");
  assert.deepEqual([h.labels().length, h.highlighted()], [151, "Saved flight"]);

  // A view that lists no tabs has no such line, and asks for nothing.
  for (const scope of ["", "commands"]) {
    const other = await lateParked({scope, stored: PARKED_ON});
    await other.shown();
    assert.deepEqual([emptyText(other), other.waiting()], [[], 0], scope);
  }
});

test("in All, the header of the Tabs group says that the tabs of parked contexts are on their way, and nothing moves when they are there", async () => {
  // A line after the results would be under the commands, often out of view, and the commands would move when it goes.
  const headers = h =>
    h
      .get("results")
      .children.filter(row => row.className === "group")
      .map(row => row.children.map(part => part.textContent));
  const places = h => h.rows().map(row => [row.attributes["aria-posinset"], row.attributes["aria-setsize"]].join("/"));
  const all = await lateParked({scope: "all", stored: PARKED_ON});
  assert.deepEqual(headers(all).slice(0, 2), [
    ["Contexts", ""],
    ["Tabs", "Loading tabs…"],
  ]);
  assert.deepEqual(emptyText(all), []);
  const before = [all.labels(), places(all), all.highlighted()];
  await all.shown();
  await all.load();
  assert.deepEqual(headers(all)[1], ["Tabs", "5 · ⇥ all"], "the count has the parked tab");
  assert.deepEqual([all.labels(), places(all), all.highlighted()], before, "the same rows in the same places");

  // Without a tab so far, the header stands alone where the tabs will be listed: before the commands.
  const contexts = [...defaultContexts(), {id: "ideas", name: "New ideas", windowId: null, tabs: 1, lastUsedAt: 0}];
  const tabs = [
    ...defaultTabs(),
    {...defaultTabs()[4], tabId: "i1", title: "Idea one", contextId: "ideas", contextName: "New ideas"},
  ];
  const lone = await lateParked({scope: "all", stored: PARKED_ON, contexts, tabs});
  lone.type("new");
  assert.deepEqual(lone.groups(), ["Contexts", "Tabs", "Commands"]);
  assert.deepEqual(headers(lone)[1], ["Tabs", "Loading tabs…"]);
  assert.deepEqual(lone.kinds().slice(0, 2), ["context", "command"], "the header is no result");
  assert.equal(places(lone)[1].split("/")[0], "2", "and results are counted without it");
  lone.key("ArrowDown");
  assert.equal(lone.run("matches[active].kind"), "command", "a key goes past it");
  await lone.shown();
  await lone.load();
  assert.deepEqual([lone.kinds().slice(0, 3), lone.labels()[1]], [["context", "saved", "command"], "Idea one"]);
  assert.equal(lone.run("matches[active].kind"), "command", "the highlight stays on the command that was chosen");

  // With no command to follow, it is the last row. With nothing listed at all, the line says it, as in Tabs.
  const last = await lateParked({scope: "all", stored: PARKED_ON});
  last.type("trip");
  assert.deepEqual(
    [headers(last), last.labels(), emptyText(last)],
    [
      [
        ["Contexts", ""],
        ["Tabs", "Loading tabs…"],
      ],
      ["Trip"],
      [],
    ],
  );
  assert.equal(last.get("results").children.at(-1).className, "group");
  last.type("flight");
  assert.deepEqual([headers(last), emptyText(last)], [[], ["Loading tabs…"]]);

  // Off, or once they are there, the header has the count and nothing else.
  const off = await lateParked({scope: "all"});
  assert.deepEqual(headers(off)[1], ["Tabs", "4 · ⇥ all"]);
});

test("when the tabs of parked contexts arrive, the highlight stays on the result the user chose, and the best match is first otherwise", async () => {
  // A query in plain letters lists the titles that have it as typed before those with Polish letters.
  const row = (tabId, title, parked = false) => ({
    ...defaultTabs()[parked ? 4 : 0],
    tabId,
    title,
    url: `https://example.com/${tabId}`,
    active: false,
  });
  const tabs = [row("one", "Żółw one"), row("two", "Żółw two"), row("saved", "Zolw saved", true)];
  const open = async () => {
    const h = await lateParked({scope: "tabs", stored: PARKED_ON, tabs});
    h.type("zolw");
    await h.shown();
    assert.deepEqual([h.labels(), h.highlighted()], [["Żółw one", "Żółw two"], "Żółw one"]);
    return h;
  };

  const chosen = await open();
  chosen.key("ArrowDown");
  await chosen.load();
  assert.deepEqual(chosen.labels(), ["Zolw saved", "Żółw one", "Żółw two"], "the parked tab goes above them");
  assert.equal(chosen.highlighted(), "Żółw two");
  assert.equal(chosen.search.getAttribute("aria-activedescendant"), "result-2");
  chosen.key("Enter", {timeStamp: 1});
  await settle();
  assert.deepEqual(
    chosen.sent("tab.reveal").map(({tabId}) => tabId),
    ["two"],
    "Enter runs the chosen result at once",
  );

  const first = await open();
  await first.load();
  assert.equal(first.highlighted(), "Zolw saved", "the best match, as when all tabs arrive late");
  first.key("Enter", {timeStamp: -1});
  await settle();
  assert.deepEqual(first.sent("tab.reveal"), [], "Enter waits until it is drawn");
  first.draw();
  first.key("Enter", {timeStamp: 1});
  await settle();
  assert.deepEqual(
    first.sent("tab.reveal").map(({tabId}) => tabId),
    ["saved"],
  );

  // A mouse at rest on the first row: the parked tab comes under it, and a click is still meant for the row before.
  const still = await open();
  still.mouse.at(0);
  still.state.now = 1000;
  await still.load();
  still.draw();
  still.mouse.stay();
  still.mouse.click();
  await settle();
  assert.deepEqual(still.sent("tab.reveal"), []);
  still.mouse.move();
  still.mouse.click();
  await settle();
  assert.deepEqual(
    still.sent("tab.reveal").map(({tabId}) => tabId),
    ["saved"],
    "once it moved",
  );
});

test("results are in the order of one answer with all tabs, whenever the tabs of parked contexts arrive", async () => {
  const day = 86400000;
  const now = Date.now();
  const row = (tabId, from, lastUsedAt, extra = {}) => ({
    ...defaultTabs()[from],
    tabId,
    title: `Page ${tabId}`,
    url: `https://example.com/${tabId}`,
    active: false,
    lastUsedAt,
    ...extra,
  });
  const tabs = [
    row("here old", 0, now - 3 * day),
    row("here new", 0, now - 1000, {active: true}),
    row("docs", 2, now - day),
    row("docs never", 2, null),
    row("trip mid", 4, now - 2 * day, {groupId: 7}),
    row("trip new", 4, now - 500, {groupId: 7}),
    row("trip never", 4, null),
    row("trip ahead", 4, now + 400 * day),
    row("Żółw saved", 4, now - 5 * day),
  ];
  const allGroups = [{...TRIP, windowId: null, contextId: "trip"}];
  // A background that answers every question with all tabs, as the one before did.
  const whole = {"palette.tabs": params => ({ok: true, result: params.all ? tabs : tabs.slice(0, 2)})};
  for (const scope of ["tabs", "all"]) {
    for (const query of ["", "page", "trip", "lisbon", "zolw", "never", "page docs"]) {
      const listed = async h => {
        h.type(query);
        await (h.shown ?? settle)();
        await h.load?.();
        h.draw?.();
        return [h.labels(), h.kinds(), h.groups(), h.get("preview").textContent];
      };
      const before = await listed(await palette({scope, stored: PARKED_ON, tabs, allGroups, replies: whole}));
      const early = await lateParked({scope, stored: PARKED_ON, tabs, allGroups});
      assert.deepEqual(await listed(early), before, `${scope}: "${query}"`);
      assert.ok(before[0].length > 0, `"${query}" finds something`);
    }
  }
});

test("the preview of a parked context asks for that context's tabs alone, and draws only the preview again", async () => {
  const h = await lateParked();
  await h.shown();
  assert.deepEqual([h.labels(), h.highlighted()], [["Here", "Docs", "Trip"], "Here"]);
  h.key("ArrowDown");
  assert.match(h.get("preview").textContent, /Docs index/, "an open context's tabs are there");
  assert.deepEqual(tabsAsked(h), [OPEN_TABS]);
  h.key("ArrowDown");
  assert.match(h.get("preview").textContent, /Trip.*1 tab.*Loading tabs…/);
  h.key("ArrowUp");
  h.key("ArrowDown");
  assert.deepEqual(tabsAsked(h), [OPEN_TABS, {contextId: "trip", includeNotes: true}], "asked for once");

  // The mouse rests on the row above: the preview can grow and push another row under it.
  h.mouse.at(1);
  h.state.now = 1000;
  const rows = h.get("results").children;
  const scrolled = [];
  h.rows()[2].scrollIntoView = () => scrolled.push(h.get("preview").textContent.includes("Saved flight"));
  await h.load();
  assert.match(h.get("preview").textContent, /Trip.*1 tab.*Saved flight/);
  assert.doesNotMatch(h.get("preview").textContent, /Loading/);
  assert.deepEqual(h.get("results").children, rows, "the results are not drawn anew");
  assert.equal(h.highlighted(), "Trip");
  assert.deepEqual(scrolled, [true], "the highlighted row is shown again under the preview that grew");
  h.draw();
  h.mouse.rest(2);
  h.mouse.stay();
  h.mouse.click();
  await settle();
  assert.deepEqual(h.sent("context.open"), [], "a click of the mouse at rest is meant for the row that was there");
  h.key("Enter", {timeStamp: 1001});
  await settle();
  assert.deepEqual(h.sent("context.open"), [{contextId: "trip", windowId: WINDOW}], "Enter never waited");

  // Going elsewhere before the answer leaves that preview alone, and coming back asks for nothing again.
  const away = await lateParked();
  await away.shown();
  away.key("ArrowDown");
  away.key("ArrowDown");
  away.key("ArrowUp");
  const docs = away.get("preview").textContent;
  await away.load();
  assert.equal(away.get("preview").textContent, docs);
  away.key("ArrowDown");
  assert.match(away.get("preview").textContent, /Saved flight/);
  assert.equal(tabsAsked(away).length, 2);

  // A step with a field of its own keeps what is in it.
  const naming = await lateParked();
  await naming.shown();
  naming.key("ArrowDown");
  naming.key("ArrowDown");
  naming.windowKey({key: "e", code: "KeyE"});
  assert.equal(naming.run("step.type"), "rename");
  naming.type("Journey");
  const named = naming.get("preview").textContent;
  await naming.load();
  assert.deepEqual([naming.get("preview").textContent, naming.search.value], [named, "Journey"]);

  // Its links are copied from the same tabs, also before a preview has asked for them.
  const copying = await lateParked();
  await copying.shown();
  copying.type("trip");
  chooseAction(copying, "Copy all tabs as Markdown");
  await settle();
  assert.equal(copying.state.clipboard, null);
  await copying.load();
  assert.equal(copying.state.clipboard, "[Saved flight](<https://flights.example.com>)");
  assert.equal(tabsAsked(copying).length, 2);

  // Once the results list the parked tabs, a preview asks for none.
  const listed = await palette({scope: "tabs", stored: PARKED_ON});
  listed.type("@trip");
  assert.match(listed.get("preview").textContent, /Saved flight/);
  assert.deepEqual(tabsAsked(listed), [OPEN_TABS, PARKED_TABS]);
});

test("when the tabs of parked contexts are refused, the notice says so, and they are read once the contexts are", async () => {
  const refusal = {ok: false, error: REFUSALS.en.contextsNotRead, code: "contextsNotRead"};
  const notice = h => h.get("page-notice").children.map(line => line.textContent);
  // Five seconds pass, after which the palette asks again by itself.
  const elapse = async h => {
    for (const [index, timer] of [...h.state.timers.entries()]) {
      if (timer?.ms !== 5000) continue;
      h.state.timers[index] = null;
      timer.run();
    }
    await settle();
  };

  // As in the Chrome build, where the background can start again between two requests.
  for (const [scope, query, found] of [
    ["tabs", "flight", ["Saved flight"]],
    ["all", "docs index", ["Docs index"]],
  ]) {
    const store = {refuses: true};
    const h = await lateParked({
      scope,
      stored: PARKED_ON,
      typed: query,
      refuse: params => (store.refuses && params.parked === "only" ? refusal : null),
    });
    await h.shown();
    await h.load();
    assert.deepEqual(notice(h), [REFUSALS.en.contextsNotRead], scope);
    assert.equal(h.get("status").textContent, "", "not in the status line as well");
    assert.deepEqual(emptyText(h), [], "neither that nothing matches nor that tabs are loading");
    assert.deepEqual(tabsAsked(h), [OPEN_TABS, PARKED_TABS], "nothing is asked for again at once");
    h.draw();
    await elapse(h);
    await h.shown();
    await h.load();
    assert.deepEqual(notice(h), [REFUSALS.en.contextsNotRead], "still refused");

    store.refuses = false;
    await elapse(h);
    await h.shown();
    await h.load();
    assert.deepEqual(notice(h), [], scope);
    assert.equal(h.search.value, query);
    assert.deepEqual(h.labels(), found);
    assert.deepEqual(tabsAsked(h), [OPEN_TABS, PARKED_TABS, OPEN_TABS, PARKED_TABS, OPEN_TABS, PARKED_TABS]);
  }

  // The same for the one context of a preview.
  const store = {refuses: true};
  const previewed = await lateParked({refuse: params => (store.refuses && params.contextId ? refusal : null)});
  await previewed.shown();
  previewed.key("ArrowDown");
  previewed.key("ArrowDown");
  assert.match(previewed.get("preview").textContent, /Loading tabs…/);
  await previewed.load();
  assert.deepEqual(notice(previewed), [REFUSALS.en.contextsNotRead]);
  assert.doesNotMatch(previewed.get("preview").textContent, /Loading tabs…/, "nothing is on its way any more");
  assert.equal(tabsAsked(previewed).length, 2);
  store.refuses = false;
  await elapse(previewed);
  await previewed.shown();
  await previewed.load();
  assert.deepEqual(notice(previewed), []);
  assert.equal(previewed.highlighted(), "Trip");
  assert.match(previewed.get("preview").textContent, /Saved flight/);

  // Any other failure is said where a source that fails says it, and the results are those without parked tabs.
  const broken = {fails: true};
  const failed = await lateParked({
    scope: "tabs",
    stored: PARKED_ON,
    refuse: params => (broken.fails && params.parked === "only" ? {ok: false, error: "Storage failed"} : null),
  });
  await failed.shown();
  await failed.load();
  assert.equal(failed.get("status").textContent, "Parked contexts: Storage failed");
  assert.deepEqual(notice(failed), []);
  assert.deepEqual([failed.labels().length, emptyText(failed)], [4, []]);
  failed.type("flight");
  assert.deepEqual(emptyText(failed), ["No matches."]);
  assert.deepEqual(tabsAsked(failed), [OPEN_TABS, PARKED_TABS], "and nothing asks again by itself");
  // The next view that the user chooses asks again.
  broken.fails = false;
  failed.key("Tab");
  failed.key("Tab", {shiftKey: true});
  assert.deepEqual([failed.run("scope"), emptyText(failed)], ["tabs", ["Loading tabs…"]]);
  await failed.shown();
  await failed.load();
  assert.deepEqual(failed.labels(), ["Saved flight"]);
  assert.deepEqual(tabsAsked(failed), [OPEN_TABS, PARKED_TABS, PARKED_TABS]);

  // So does the source, turned off and on, and the line about the failure goes as it does. Another message stays.
  for (const [message, left] of [
    [null, ""],
    ["Copied 2 links.", "Copied 2 links."],
  ]) {
    broken.fails = true;
    const again = await lateParked({
      scope: "tabs",
      stored: PARKED_ON,
      typed: "flight",
      refuse: params => (broken.fails && params.parked === "only" ? {ok: false, error: "Window not found."} : null),
    });
    await again.shown();
    await again.load();
    assert.equal(again.get("status").textContent, "Parked contexts: Window not found.");
    if (message) again.get("status").textContent = message;
    broken.fails = false;
    await again.get("toggle-saved").onclick();
    assert.equal(again.get("status").textContent, left, "gone with the source");
    const on = again.get("toggle-saved").onclick();
    await again.shown();
    await again.load();
    await on;
    assert.deepEqual([again.labels(), again.get("status").textContent], [["Saved flight"], left]);
  }
});

test("a parked context's preview and its copied links have one order, whichever answer its tabs come from", async () => {
  const day = 86400000;
  const now = Date.now();
  // The order of the tab bar is not that of the last use, and there are more branches than a preview lists.
  const uses = [5, 1, null, 9, 3, 7, 2, 8, 4, 6, 10].map(days => (days === null ? null : now - days * day));
  const tabs = [
    ...defaultTabs().slice(0, 4),
    ...uses.map((lastUsedAt, index) => ({
      ...defaultTabs()[4],
      tabId: `t${index}`,
      title: `Stop ${index}`,
      url: `https://example.com/stop-${index}`,
      parentId: index === 1 ? "t0" : null,
      active: index === 4,
      lastUsedAt,
    })),
  ];
  const contexts = defaultContexts().map(context =>
    context.id === "trip" ? {...context, tabs: uses.length} : context,
  );
  const whole = {"palette.tabs": params => ({ok: true, result: params.all ? tabs : tabs.slice(0, 2)})};
  const seen = async (h, before = () => {}) => {
    await before(h);
    h.type("trip");
    await settle();
    const tree = h.get("preview").textContent;
    chooseAction(h, "Copy all tabs as Markdown");
    await settle();
    // The rows themselves too, but for their place in the answer they came in.
    const rows = h.run(
      `JSON.stringify(contextTabs(contexts.find(({id}) => id === "trip")).map(({place, ...tab}) => tab))`,
    );
    return [tree, h.state.clipboard.split("\n").map(line => line.slice(1, line.indexOf("]"))), rows];
  };
  const options = {contexts, tabs};
  // As one answer with all tabs gave them, which is by last use.
  const [tree, links, rows] = await seen(await palette({...options, replies: whole}));
  assert.deepEqual(
    links,
    [1, 6, 4, 8, 0, 9, 5, 7, 3, 10, 2].map(index => `Stop ${index}`),
  );
  assert.match(tree, /Stop 4Stop 6Stop 8Stop 0\+1Stop 9Stop 5Stop 7Stop 3\+ 2 tabs in 2 more branches/, tree);

  const alone = await palette(options);
  assert.deepEqual(await seen(alone), [tree, links, rows], "read for this context alone");
  assert.deepEqual(tabsAsked(alone), [OPEN_TABS, {contextId: "trip", includeNotes: true}]);

  const listed = await palette({...options, scope: "tabs", stored: PARKED_ON});
  assert.deepEqual(await seen(listed, h => h.type("@")), [tree, links, rows], "after Tabs has listed the parked tabs");
  assert.deepEqual(tabsAsked(listed), [OPEN_TABS, PARKED_TABS]);

  // Read alone first, then listed: the preview stays as it is.
  const both = await palette({...options, stored: PARKED_ON});
  both.type("trip");
  await settle();
  assert.equal(both.get("preview").textContent, tree);
  both.type("");
  both.type("#");
  await settle();
  assert.deepEqual(await seen(both, h => (h.key("Backspace"), h.type("@"))), [tree, links, rows]);
  assert.deepEqual(tabsAsked(both), [OPEN_TABS, {contextId: "trip", includeNotes: true}, PARKED_TABS]);
});

test("a parked context whose tabs can't be read keeps the clipboard and says why, and is asked for again", async () => {
  const gone = {ok: false, error: "Context not found.", code: "contextNotFound"};
  const store = {fails: true};
  const h = await lateParked({refuse: params => (store.fails && params.contextId ? gone : null)});
  await h.shown();
  h.state.clipboard = "what was copied before";
  h.type("trip");
  await h.load();
  assert.equal(h.get("status").textContent, "Tabs: Context not found.");
  assert.doesNotMatch(
    h.get("preview").textContent,
    /Loading tabs…|Saved flight/,
    "nothing is on its way, and nothing is known",
  );
  assert.match(h.get("preview").textContent, /Trip.*1 tab/);
  assert.equal(tabsAsked(h).length, 2, "nothing asks again by itself");

  chooseAction(h, "Copy all tabs as Markdown");
  await h.load();
  assert.equal(tabsAsked(h).length, 3, "the command asks again");
  assert.deepEqual(
    [h.state.clipboard, h.state.closed, h.get("status").textContent],
    ["what was copied before", false, "Context not found."],
    "not that there are no links",
  );

  // The next time it is highlighted, it is asked for again, and once it can be read, its links are copied.
  h.key("Escape");
  h.type("");
  h.type("trip");
  assert.match(h.get("preview").textContent, /Loading tabs…/);
  await h.load();
  assert.equal(tabsAsked(h).length, 4);
  store.fails = false;
  h.type("tri");
  await h.load();
  assert.match(h.get("preview").textContent, /Saved flight/);
  chooseAction(h, "Copy all tabs as Markdown");
  await settle();
  assert.deepEqual([h.state.clipboard, h.state.closed], ["[Saved flight](<https://flights.example.com>)", true]);
  assert.equal(tabsAsked(h).length, 5);
});

test("the room of a parked context's tree is kept while its tabs are asked for, so that the results don't move", async () => {
  const line = h => h.get("preview").children.find(node => node.textContent === "Loading tabs…");
  const h = await lateParked();
  await h.shown();
  h.type("trip");
  assert.equal(line(h).className, "sub awaited");
  await h.load();
  assert.equal(line(h), undefined);
  const css = source("contexts.css");
  assert.match(css, /#preview:has\(\.tree\), #preview:has\(\.awaited\) \{ height: 180px; \}/, "one height for both");
  assert.match(
    css,
    /\.awaited \{ animation: awaited 0s 200ms backwards; \}\n@keyframes awaited \{ from \{ visibility: hidden; \} \}/,
  );

  // While the tabs of the windows are read, a preview waits as it did, and no tree is promised.
  const opening = await lateParked({openLate: true, contexts: defaultContexts().slice(0, 2)});
  assert.equal(line(opening).className, "sub");
});

test("a context that is parked from the palette while the parked tabs are on their way is listed once", async () => {
  const tabs = defaultTabs();
  const h = await lateParked({scope: "tabs", stored: PARKED_ON, tabs});
  await h.shown();
  assert.equal(h.waiting(), 1);
  // Docs parks, and the answer that was on its way has its saved tabs.
  h.run(`closeContext(contexts.find(context => context.id === "docs"), false)`);
  await settle();
  assert.equal(h.get("status").textContent, "Parked “Docs”.");
  for (const tab of tabs) if (tab.contextId === "docs") tab.windowId = null;
  await h.load();
  assert.deepEqual(h.labels(), ["Home page", "Child page", "Docs index", "Docs child", "Saved flight"]);
  assert.deepEqual(h.kinds(), ["tab", "tab", "saved", "saved", "saved"]);

  // A later reading of all tabs, as after a group closed, keeps the parked ones, and asks for them in the same answer.
  await h.run("loadTabs()");
  h.run("render()");
  assert.deepEqual(tabsAsked(h).at(-1), {all: true, includeNotes: true, includeUnnamed: true});
  assert.deepEqual(h.labels(), ["Home page", "Child page", "Docs index", "Docs child", "Saved flight"]);

  // One that starts while they are on their way waits for them, so that it does not take them away again.
  const racing = await lateParked({scope: "tabs", stored: PARKED_ON});
  await racing.shown();
  const reading = racing.run("loadTabs()");
  await settle();
  assert.deepEqual(tabsAsked(racing), [OPEN_TABS, PARKED_TABS]);
  await racing.load();
  await reading;
  assert.deepEqual(tabsAsked(racing).at(-1), {all: true, includeNotes: true, includeUnnamed: true});
  racing.run("render()");
  assert.equal(racing.labels().at(-1), "Saved flight");
});

// A parked context changes elsewhere while the palette stays open. Its two tabs are asked for alone, for its preview,
// and with all parked tabs, for Tabs: before the change, after it, or one of each.
const ELSEWHERE = {
  "a saved tab is removed": {
    change: tabs =>
      tabs.splice(
        tabs.findIndex(tab => tab.tabId === "t1"),
        1,
      ),
    found: [["Lisbon hotel", "saved", "Trip"]],
    tree: ["Lisbon hotel"],
  },
  "a tab of the window is moved in and opens it": {
    change: tabs => {
      for (const tab of tabs) if (tab.contextId === "trip") tab.windowId = 99;
      Object.assign(tabs[1], {contextId: "trip", contextName: "Trip", windowId: 99, parentId: null});
    },
    found: [["Lisbon hotel", "tab", "Trip"]],
    tree: ["Saved flight", "Lisbon hotel", "Child page"],
    again: true,
  },
  "it is renamed": {
    change: tabs => {
      for (const tab of tabs) if (tab.contextId === "trip") tab.contextName = "Journey";
    },
    found: [["Lisbon hotel", "saved", "Journey"]],
    tree: ["Saved flight", "Lisbon hotel"],
  },
  "it is opened in a window": {
    change: tabs => {
      for (const tab of tabs) if (tab.contextId === "trip") tab.windowId = 99;
    },
    found: [["Lisbon hotel", "tab", "Trip"]],
    tree: ["Saved flight", "Lisbon hotel"],
    again: true,
  },
  "it is deleted": {gone: true, found: [], tree: [], again: true},
  "it is archived": {gone: true, found: [], tree: [], again: true},
};
const ALL_TABS = {all: true, includeNotes: true, includeUnnamed: true};

for (const [what, {change, gone = false, found, tree, again = false}] of Object.entries(ELSEWHERE)) {
  test(`when ${what} while the palette is open, no tab that it still has is missed, whenever its tabs were asked for`, async () => {
    for (const order of [
      "its tabs alone, the change, all parked tabs",
      "all on their way, its tabs alone, the change",
      "the change first",
    ]) {
      const trip = index => ({
        ...defaultTabs()[4],
        tabId: `t${index + 1}`,
        title: ["Saved flight", "Lisbon hotel"][index],
      });
      const tabs = [...defaultTabs().slice(0, 4), trip(0), trip(1)].map(tab => ({
        ...tab,
        url: `https://example.com/${tab.tabId}`,
      }));
      const contexts = defaultContexts().map(context => (context.id === "trip" ? {...context, tabs: 2} : context));
      const state = {gone: false};
      const refuse = params =>
        state.gone && params.contextId ? {ok: false, error: "Context not found.", code: "contextNotFound"} : null;
      const h = await lateParked({stored: PARKED_ON, contexts, tabs, refuse});
      const happen = () => {
        if (gone) {
          state.gone = true;
          for (const tab of tabs.filter(item => item.contextId === "trip")) tabs.splice(tabs.indexOf(tab), 1);
        } else change(tabs);
      };
      const previewed = async () => {
        h.type("");
        h.type("@trip");
        await h.loadContexts();
      };
      await h.shown();
      if (order.startsWith("all")) {
        // Tabs asks for all parked tabs, and their answer is made only when the change has happened.
        h.type("#");
        await h.shown();
        assert.equal(h.waiting(), 1, order);
      }
      if (!order.startsWith("the change")) {
        await previewed();
        assert.match(h.get("preview").textContent, /Saved flight.*Lisbon hotel/, order);
      }
      happen();
      await previewed();

      // Tabs, once all parked tabs are there.
      h.type("");
      h.type("#lisbon");
      await h.shown();
      await h.load();
      const name = `${what}; ${order}`;
      assert.deepEqual(
        h.rows().map(row => [row.children[1].textContent, row.dataset.kind, row.children.at(-2).textContent]),
        found,
        name,
      );
      assert.deepEqual(emptyText(h), found.length ? [] : ["No matches."], name);
      assert.equal(tabsAsked(h).filter(params => params.parked === "only").length, 1, name);
      assert.deepEqual(
        tabsAsked(h).filter(params => params.parked === undefined && params.all),
        again ? [ALL_TABS] : [],
        `${name}: all tabs are read again only when a context was in neither answer`,
      );

      // The context's preview and its links, from the same tabs.
      h.type("");
      h.type("@trip");
      await h.load();
      const text = h.get("preview").textContent;
      for (const title of ["Saved flight", "Lisbon hotel", "Child page"]) {
        assert.equal(text.includes(title), tree.includes(title), `${name}: ${title} in the preview`);
      }
      assert.doesNotMatch(text, /Loading tabs…/, name);
      h.state.clipboard = "kept";
      chooseAction(h, "Copy all tabs as Markdown");
      await h.load();
      const links = h.state.clipboard.split("\n").map(line => line.slice(1, line.indexOf("]")));
      if (tree.length) assert.deepEqual([links.toSorted(), h.state.closed], [tree.toSorted(), true], name);
      else
        assert.deepEqual(
          [h.state.clipboard, h.state.closed, h.get("status").textContent],
          ["kept", false, "No links to copy."],
          name,
        );
      assert.equal(
        tabsAsked(h).filter(params => params.all).length,
        again ? 3 : 2,
        `${name}: and nothing more is asked for`,
      );
    }
  });
}

test("while the saved contexts can't be read, the commands for the current tab run, and each is listed once (#583)", async () => {
  const open = () => paletteWithoutContexts({scope: "commands"});
  const listed = await open();
  const labels = listed.labels();
  assert.ok(labels.includes("Pin tab"));
  assert.ok(!labels.includes("Unpin tab"), "the tab is known, and is not pinned");
  assert.ok(labels.includes("Mute tab") && !labels.includes("Unmute tab"));
  for (const label of ["Move tab to…", "Move branch to…", "Undo close branch", "Go to the other tab with this page"]) {
    assert.ok(!labels.includes(label), `${label} needs a saved context`);
  }
  const ran = {
    "Duplicate tab": ["tab.duplicate", {tabIds: ["h1"]}],
    "Pin tab": ["tab.pin", {tabIds: ["h1"], pinned: true}],
    "Close tab": ["tab.close", {tabIds: ["h1"], includeFoldedBranches: true}],
    "New tab below": ["tab.open", {url: "about:newtab", afterId: "h1"}],
    "New child tab": ["tab.open", {url: "about:newtab", parentId: "h1"}],
    "Reload tab": ["tab.reload", {tabIds: ["h1"]}],
    "Mute tab": ["tab.mute", {tabIds: ["h1"], muted: true}],
  };
  for (const [label, [method, params]] of Object.entries(ran)) {
    const h = await open();
    h.type(label);
    assert.equal(h.labels()[0], label);
    assert.match(h.get("preview").textContent, /Applies to the active tab:Home page$/, label);
    h.key("Enter");
    await settle();
    assert.deepEqual(h.sent(method), [{windowId: WINDOW, ...params}], label);
    assert.equal(h.get("status").textContent, "", `${label}: nothing is refused`);
    assert.equal(h.state.closed, true, label);
  }
  for (const label of ["Copy tab URL", "Copy tab as Markdown"]) {
    const h = await open();
    h.type(label);
    h.key("Enter");
    await settle();
    assert.match(h.state.clipboard, /example\.com\/home/, label);
  }
  // The steps of the three commands that open one.
  const renamed = await open();
  renamed.type("Rename tab…");
  renamed.key("Enter");
  await settle();
  assert.equal(renamed.run("step.type"), "tab-name");
  renamed.type("Start");
  renamed.key("Enter");
  await settle();
  assert.deepEqual(renamed.sent("tab.name.set"), [{windowId: WINDOW, tabId: "h1", contextId: null, name: "Start"}]);
  const noted = await open();
  noted.type("Add note…");
  noted.key("Enter");
  await settle();
  assert.equal(noted.run("step.type"), "note");
  assert.deepEqual(noted.sent("tab.note.get"), [{windowId: WINDOW, tabId: "h1", contextId: null}]);
  const grouped = await open();
  grouped.type("Add current tab to group…");
  grouped.key("Enter");
  await settle();
  assert.equal(grouped.run("step.type"), "group");
  assert.deepEqual(grouped.labels(), ["New group"]);
});

test("while the saved contexts can't be read, an open tab can be gone to and closed, and has no move among its actions (#583)", async () => {
  const h = await paletteWithoutContexts({scope: "tabs"});
  h.type("docs index");
  h.key("ArrowRight");
  const actions = h.labels();
  assert.equal(actions[0], "Go to tab");
  assert.ok(actions.includes("Close tab") && actions.includes("Pin tab"));
  assert.ok(!actions.includes("Move to…"), "there is nowhere to move it to");
  h.key("Escape");
  // Closing asks by the window alone, and the palette stays open with its notice.
  h.run("matches[active].close()");
  await settle();
  assert.deepEqual(h.sent("tab.close"), [{windowId: 73, tabIds: ["d1"], contextId: null, includeFoldedBranches: true}]);
  assert.equal(h.get("status").textContent, "Closed 1 tab.");
  assert.deepEqual(h.notice(), [REFUSALS.en.contextsNotRead]);
  assert.ok(!h.labels().includes("Docs index"));
  h.type("docs child");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("tab.reveal"), [{windowId: 73, tabId: "d2", contextId: null}]);
});

test("a palette that was open before the store refused shows the notice with the refused action, and nothing of it stays (#583)", async () => {
  // Chrome can start its background again under an open palette.
  const h = await paletteWithoutContexts({scope: "all", refuses: null});
  assert.deepEqual(h.notice(), []);
  assert.deepEqual(h.groups(), ["Contexts", "Tabs", "Commands"]);
  h.type(">rename this context");
  h.key("Enter");
  assert.equal(h.run("step.type"), "rename");
  h.type("Lisbon in May");
  h.store.refuses = "contextsNotRead";
  h.key("Enter");
  await settle();
  assert.equal(h.get("status").textContent, REFUSALS.en.contextsNotRead, "the action says why it did not run");
  assert.deepEqual(h.notice(), [REFUSALS.en.contextsNotRead], "and the notice is there from now on");
  assert.equal(h.run("step.type"), "rename");
  assert.equal(h.search.value, "Lisbon in May", "the typed name stays");
  assert.deepEqual(h.waiting(), [5000], "and the palette asks again by itself");
  assert.equal(h.state.closed, false);

  h.store.refuses = null;
  await h.elapse();
  assert.deepEqual(h.notice(), []);
  assert.equal(h.get("status").textContent, "", "nothing of the refusal is left in the status line");
  assert.equal(h.search.value, "Lisbon in May");
  h.key("Enter");
  await settle();
  assert.deepEqual(h.sent("context.rename"), [
    {windowId: WINDOW, contextId: "here", name: "Lisbon in May"},
    {windowId: WINDOW, contextId: "here", name: "Lisbon in May"},
  ]);
  assert.equal(h.state.closed, true);
});

test("a move that was open before the store refused lists no destination and offers no new context, and keeps its text (#583)", async () => {
  const h = await paletteWithoutContexts({scope: "commands", refuses: null});
  h.type("Move tab to…");
  h.key("Enter");
  await settle();
  assert.equal(h.run("step.type"), "move");
  assert.deepEqual(h.labels(), ["Docs", "Trip"]);
  h.type("Porto");
  assert.deepEqual(h.labels(), ["New context “Porto”"]);
  h.store.refuses = "contextsNotRead";
  h.key("Enter");
  await settle();
  assert.deepEqual(h.notice(), [REFUSALS.en.contextsNotRead]);
  assert.equal(h.run("step.type"), "move");
  assert.equal(h.search.value, "Porto");
  assert.deepEqual(h.listed(), [], "nothing to choose, and no line that asks for a name");
  h.key("Enter");
  await settle();
  assert.equal(h.sent("tab.move").length, 1, "Enter has nothing to run");
  // Back in the list, the move is not offered again.
  h.store.refuses = null;
  await h.elapse();
  assert.deepEqual(h.notice(), []);
  assert.deepEqual(h.labels(), ["New context “Porto”"]);
  assert.equal(h.search.value, "Porto");
});

test("a command for the current tab says what it applies to only once the tab is known (#583)", async () => {
  const h = await palette({scope: "commands", tabs: []});
  h.type("Duplicate tab");
  assert.equal(h.labels()[0], "Duplicate tab");
  assert.doesNotMatch(h.get("preview").textContent, /Applies to/);
});

test("while the saved contexts can't be read, the Parked contexts source is off and says why, whatever was chosen for it (#583)", async () => {
  const h = await paletteWithoutContexts({scope: "tabs", stored: PARKED_ON});
  const chip = h.get("toggle-saved");
  assert.equal(chip.disabled, true);
  assert.equal(chip.attributes["aria-pressed"], "false", "not a source that is on and finds nothing");
  assert.equal(chip.title, REFUSALS.en.contextsNotRead, "its tooltip has the notice's words");
  assert.deepEqual(
    ["toggle-bookmarks", "toggle-closed"].map(id => h.get(id).disabled === true),
    [false, false],
    "the other sources need no saved context",
  );
  // Neither a click nor its key turns it on, and what was chosen stays stored.
  await chip.onclick();
  h.key("p", {ctrlKey: true});
  await settle();
  assert.equal(chip.attributes["aria-pressed"], "false");
  assert.equal(h.run("tabSources.saved"), true);
  assert.deepEqual(
    h.sent("palette.tabs").filter(params => params.parked === "only"),
    [],
  );

  h.store.refuses = null;
  await h.elapse();
  assert.deepEqual([chip.disabled, chip.attributes["aria-pressed"]], [false, "true"], "back as it was chosen");
  assert.notEqual(chip.title, REFUSALS.en.contextsNotRead);
  assert.ok(h.labels().includes("Saved flight"), "and the parked tabs are listed again");
});
