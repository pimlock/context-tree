"use strict";

const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {test} = require("node:test");
const vm = require("node:vm");
const {fullText, pageContext} = require("./helpers/i18n");

class Element {
  constructor(tag = "div") {
    this.tagName = tag;
    this.children = [];
    this.hidden = false;
    this.checked = false;
    this.dataset = {};
    this.attributes = {};
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  focus() {}
  contains() {
    return false;
  }
  append(...children) {
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.children = children;
  }
  querySelectorAll(selector) {
    return this.children
      .filter(child => child instanceof Element)
      .flatMap(child => [
        ...(child.tagName === "input" && (selector !== "input:checked" || child.checked) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
  }
}

test("Settings has a row for every shortcut in the manifest", () => {
  const read = file => readFileSync(join(__dirname, "..", "extension", file), "utf8");
  const rows = [...read("options.html").matchAll(/data-command="([^"]+)"/g)].map(([, command]) => command);
  assert.deepEqual(rows, Object.keys(JSON.parse(read("manifest.json")).commands));
});

test("shortcut settings show current bindings and delegate editing to Firefox", async () => {
  const outputs = Array.from({length: 4}, () => new Element("output"));
  const rows = ["_execute_browser_action", "open-command-palette", "search-tabs", "_execute_sidebar_action"].map(
    (command, index) => ({
      dataset: {command},
      querySelector: selector => (selector === "output" ? outputs[index] : null),
    }),
  );
  const edit = new Element("button");
  const status = new Element("p");
  const follow = new Element("input");
  const newTabPosition = new Element("select");
  const newTabStatus = new Element("p");
  const preferences = {};
  let onVisibilityChange;
  let opened = false;
  let shortcut = "Ctrl+Shift+Period";
  let searchTabs = "";
  let toggleSidebar = "";
  const shown = output => output.children.map(child => child.attributes?.["aria-label"] ?? child).join();
  const byId = {
    edit,
    "follow-moved-tabs": follow,
    "new-tab-position": newTabPosition,
    "new-tab-settings-status": newTabStatus,
  };
  const document = {
    hidden: false,
    createElement: tag => new Element(tag),
    querySelectorAll: () => rows,
    getElementById: id => byId[id] ?? status,
    addEventListener: (event, callback) => {
      if (event === "visibilitychange") onVisibilityChange = callback;
    },
  };
  const browser = {
    storage: {
      local: {get: async () => preferences, set: async values => Object.assign(preferences, values)},
      onChanged: {addListener() {}},
    },
    commands: {
      getAll: async () => [
        {name: "_execute_browser_action", shortcut},
        {name: "open-command-palette", shortcut: "Ctrl+Shift+P"},
        {name: "search-tabs", shortcut: searchTabs},
        {name: "_execute_sidebar_action", shortcut: toggleSidebar},
      ],
      openShortcutSettings: async () => {
        opened = true;
      },
    },
    runtime: {getPlatformInfo: async () => ({os: "mac"})},
  };
  const sandbox = pageContext({document, browser});
  for (const file of [
    "shortcuts.js",
    "key-caps.js",
    "menu-keys.js",
    "host-commands.js",
    "host-messages.js",
    "tab-preferences.js",
    "options.js",
  ]) {
    vm.runInContext(readFileSync(join(__dirname, "..", "extension", file), "utf8"), sandbox);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(shown(outputs[0]), "Shift Command .");
  assert.equal(shown(outputs[1]), "Shift Command P");
  assert.equal(shown(outputs[2]), "Not set");
  assert.equal(shown(outputs[3]), "Not set");
  assert.equal(follow.checked, false);
  follow.checked = true;
  await follow.onchange();
  assert.equal(preferences["followMovedTabs.v1"], true);
  await edit.onclick();
  assert.equal(opened, true);
  shortcut = "";
  searchTabs = "MacCtrl+Alt+K";
  toggleSidebar = "Ctrl+E";
  onVisibilityChange();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(shown(outputs[0]), "Not set");
  assert.equal(shown(outputs[2]), "Control Option K");
  assert.equal(shown(outputs[3]), "Command E");
  assert.equal(status.textContent, "");
});

test("Settings loads, validates, saves, and syncs the default new-tab position under Tabs and contexts", async () => {
  const read = file => readFileSync(join(__dirname, "..", "extension", file), "utf8");
  const html = read("options.html");
  const tabsPane = html.match(/<section id="tabs"[\s\S]*?<\/section>/)?.[0] ?? "";
  assert.match(tabsPane, /id="new-tab-position-row" class="row" data-search/);
  assert.match(tabsPane, /<select id="new-tab-position"[\s\S]*?value="root"[\s\S]*?value="child"[\s\S]*?value="below"/);
  assert.match(html, /<p id="new-tab-settings-status" role="status"><\/p>/);
  assert.doesNotMatch(read("settings-pages.js"), /new-tab-position-row/);

  const elements = new Map();
  const document = {
    hidden: false,
    createElement: tag => new Element(tag),
    querySelectorAll: () => [],
    getElementById: id => {
      if (!elements.has(id)) elements.set(id, new Element(id === "new-tab-position" ? "select" : "div"));
      return elements.get(id);
    },
    addEventListener() {},
  };
  const preferences = {"newTabPosition.v1": "invalid"};
  let failSet = false;
  const listeners = [];
  const browser = {
    storage: {
      local: {
        get: async () => ({...preferences}),
        set: async values => {
          if (failSet) throw new Error("Storage write failed");
          Object.assign(preferences, values);
        },
      },
      onChanged: {addListener: listener => listeners.push(listener)},
    },
    commands: {getAll: async () => []},
    runtime: {getPlatformInfo: async () => ({os: "mac"}), sendMessage: async () => ({ok: true, connected: false})},
  };
  const sandbox = pageContext({document, browser});
  for (const file of [
    "shortcuts.js",
    "key-caps.js",
    "menu-keys.js",
    "host-commands.js",
    "host-messages.js",
    "tab-preferences.js",
    "options.js",
  ]) {
    vm.runInContext(read(file), sandbox);
  }
  await new Promise(resolve => setImmediate(resolve));

  const select = elements.get("new-tab-position");
  const status = elements.get("new-tab-settings-status");
  assert.equal(select.value, "root", "invalid stored values fall back to root");
  assert.equal(select.disabled, false);

  select.value = "child";
  await select.onchange();
  assert.equal(preferences["newTabPosition.v1"], "child");
  assert.equal(status.textContent, "");

  failSet = true;
  select.value = "below";
  await select.onchange();
  assert.equal(select.value, "child", "reverts on storage failure");
  assert.equal(status.textContent, "Storage write failed");

  failSet = false;
  for (const listener of listeners) listener({"newTabPosition.v1": {newValue: "below"}}, "local");
  assert.equal(select.value, "below");
  for (const listener of listeners) listener({"newTabPosition.v1": {newValue: "bogus"}}, "local");
  assert.equal(select.value, "root");
});

test("Settings shows tab ages in the sidebar by default and saves the choice", async () => {
  const read = file => readFileSync(join(__dirname, "..", "extension", file), "utf8");
  const html = read("options.html");
  assert.match(html, /<input id="show-tab-age" type="checkbox"/);
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map(([, src]) => src);
  assert.ok(scripts.indexOf("tab-age.js") < scripts.indexOf("sidebar-settings.js"));

  const elements = new Map();
  const document = {
    getElementById: id => {
      if (!elements.has(id)) elements.set(id, new Element("input"));
      return elements.get(id);
    },
    querySelectorAll: () => [],
  };
  const preferences = {};
  let onChanged;
  const browser = {
    storage: {
      local: {get: async () => ({...preferences}), set: async values => Object.assign(preferences, values)},
      onChanged: {
        addListener: listener => {
          onChanged = listener;
        },
      },
    },
  };
  const sandbox = pageContext({document, browser});
  for (const file of ["tab-age.js", "appearance-preferences.js", "sidebar-settings.js"]) {
    vm.runInContext(read(file), sandbox);
  }
  await new Promise(resolve => setImmediate(resolve));
  const checkbox = elements.get("show-tab-age");
  assert.equal(checkbox.checked, true);
  assert.equal(checkbox.disabled, false);
  checkbox.checked = false;
  await checkbox.onchange();
  assert.equal(preferences["sidebarShowTabAge.v1"], false);
  onChanged({"sidebarShowTabAge.v1": {newValue: true}}, "local");
  assert.equal(checkbox.checked, true);
  assert.equal(elements.get("sidebar-settings-status").textContent ?? "", "");
});

test("Settings asks before parking by default, warns about unsaved text, and saves the choice (#74)", async () => {
  const read = file => readFileSync(join(__dirname, "..", "extension", file), "utf8");
  const html = read("options.html");
  assert.match(
    html,
    /<input id="ask-before-parking" type="checkbox" role="switch" aria-describedby="ask-before-parking-description"/,
  );
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map(([, src]) => src);
  assert.ok(scripts.indexOf("park-preference.js") < scripts.indexOf("park-settings.js"));
  const messages = JSON.parse(read("_locales/en/messages.json"));
  assert.match(messages.optionsAskBeforeParkingDescription.message, /^When off, parking saves.*may be lost\./);

  const elements = new Map();
  const document = {
    getElementById: id => {
      if (!elements.has(id)) elements.set(id, new Element("input"));
      return elements.get(id);
    },
  };
  const preferences = {};
  let onChanged;
  const browser = {
    storage: {
      local: {get: async () => ({...preferences}), set: async values => Object.assign(preferences, values)},
      onChanged: {
        addListener: listener => {
          onChanged = listener;
        },
      },
    },
  };
  const sandbox = pageContext({document, browser});
  for (const file of ["park-preference.js", "park-settings.js"]) vm.runInContext(read(file), sandbox);
  await new Promise(resolve => setImmediate(resolve));
  const checkbox = elements.get("ask-before-parking");
  assert.equal(checkbox.checked, true);
  assert.equal(checkbox.disabled, false);
  checkbox.checked = false;
  await checkbox.onchange();
  assert.equal(preferences["askBeforeParking.v1"], false);
  onChanged({"askBeforeParking.v1": {newValue: true}}, "local");
  assert.equal(checkbox.checked, true);
  assert.equal(elements.get("park-settings-status").textContent ?? "", "");
});

test("palette commands open the approval panel and event log without granting approval", async () => {
  const elements = new Map();
  const document = {
    getElementById: id => {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
  };
  const messages = [];
  const opened = [];
  let closed = false;
  const browser = {
    runtime: {
      getURL: path => `moz-extension://test/${path}`,
      sendMessage: async message => {
        messages.push(message);
        return {ok: true};
      },
    },
    tabs: {
      create: async options => {
        opened.push(options.url);
      },
    },
  };
  const sandbox = pageContext({
    document,
    browser,
    window: {
      close: () => {
        closed = true;
      },
    },
  });
  vm.runInContext(readFileSync(join(__dirname, "..", "extension", "note-links.js"), "utf8"), sandbox);
  vm.runInContext(readFileSync(join(__dirname, "..", "extension", "tab-actions.js"), "utf8"), sandbox);
  vm.runInContext(readFileSync(join(__dirname, "..", "extension", "container-marks.js"), "utf8"), sandbox);
  vm.runInContext(readFileSync(join(__dirname, "..", "extension", "tab-age.js"), "utf8"), sandbox);
  vm.runInContext(readFileSync(join(__dirname, "..", "extension", "host-commands.js"), "utf8"), sandbox);
  vm.runInContext(readFileSync(join(__dirname, "..", "extension", "shortcuts.js"), "utf8"), sandbox);
  vm.runInContext(readFileSync(join(__dirname, "..", "extension", "search-preferences.js"), "utf8"), sandbox);
  const source = readFileSync(join(__dirname, "..", "extension", "contexts.js"), "utf8");
  vm.runInContext(source.slice(0, source.indexOf("// ---------- Steps ----------")), sandbox);
  const entry = vm.runInContext("commandEntries().find(entry => entry.label === 'Approve action')", sandbox);
  await entry.run();
  assert.deepEqual(structuredClone(messages.at(-1)), {approvalScreen: "open"});
  assert.deepEqual(opened, []);
  assert.equal(closed, true);
  const log = vm.runInContext("commandEntries().find(entry => entry.label === 'Action event log')", sandbox);
  await log.run();
  assert.equal(opened[0], "moz-extension://test/events.html");
  const access = vm.runInContext("commandEntries().find(entry => entry.label === 'Manage tools')", sandbox);
  await access.run();
  assert.equal(opened[1], "moz-extension://test/options.html#clients-heading");
  assert.equal(
    messages.some(message => message.actionSettings || message.apiSettings),
    false,
  );
});

test("event log renders results and errors, updates on execution, and handles older receipts", async () => {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const text = item =>
    typeof item === "string" ? item : [item.textContent ?? "", ...item.children.map(text)].join(" ");
  let entries = [];
  let onChange;
  const messages = [];
  const browser = {
    runtime: {
      sendMessage: async message => {
        messages.push(message);
        return {ok: true, result: structuredClone(entries)};
      },
    },
    storage: {
      onChanged: {
        addListener: callback => {
          onChange = callback;
        },
      },
    },
  };
  const sandbox = pageContext({
    document: {getElementById: get, createElement: tag => new Element(tag)},
    browser,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  vm.runInContext(readFileSync(join(__dirname, "..", "extension", "events.js"), "utf8"), sandbox);
  await vm.runInContext("renderEvents()", sandbox);
  assert.equal(get("events-status").textContent, "No approved actions recorded.");
  entries = [
    {
      id: "action",
      state: "approved",
      completed: 0,
      total: 2,
      expiresAt: Date.now() + 60000,
      approvedAt: "2026-11-23T18:00:00Z",
      operations: [{type: "move", context: "<script>untrusted</script>", destination: "Documentation", tabs: 3}],
    },
  ];
  onChange({"apiActions.v1": {}});
  await new Promise(resolve => setImmediate(resolve));
  let rows = get("events-list").children;
  assert.equal(rows.length, 1);
  assert.match(text(rows[0]), /Approved, awaiting execution/);
  assert.match(text(rows[0]), /Move 3 tabs/);
  assert.match(text(rows[0]), /<script>untrusted<\/script>/);
  assert.equal(
    rows[0].children.some(child => child.tagName === "script"),
    false,
  );
  rows[0].open = true;
  entries[0] = {
    ...entries[0],
    state: "failed",
    completed: 1,
    error: "The current step may have partially completed.",
    startedAt: "2026-11-23T18:01:00Z",
    finishedAt: "2026-11-23T18:01:01Z",
  };
  entries.push({id: "legacy", state: "succeeded", completed: 1, total: 1});
  onChange({"actionReceipts.v1": {}});
  await new Promise(resolve => setImmediate(resolve));
  rows = get("events-list").children;
  assert.equal(rows[0].open, true);
  assert.match(text(rows[0]), /Failed/);
  assert.match(text(rows[0]), /1 of 2 steps verified complete/);
  assert.match(text(rows[0]), /partially completed/);
  assert.match(text(rows[0]), /Execution finished/);
  assert.match(text(rows[1]), /Operation details were not retained/);
  rows[0].open = false;
  entries.push({
    id: "notes",
    state: "succeeded",
    completed: 2,
    total: 2,
    approvalMode: "unrestricted",
    lostContainers: 2,
    droppedTabs: 3,
    operations: [
      {type: "note", context: "Documentation"},
      {type: "note", context: "Egress monitoring"},
    ],
  });
  onChange({"actionReceipts.v1": {}});
  await new Promise(resolve => setImmediate(resolve));
  rows = get("events-list").children;
  assert.equal(rows[0].open, false);
  assert.equal(rows[2].children[0].tagName, "summary");
  assert.match(text(rows[2].children[0]), /2 tab note edits/);
  assert.match(text(rows[2]), /2 tabs opened without a container/);
  assert.match(text(rows[2]), /3 saved tabs that were not open were removed/);
  assert.match(text(rows[2]), /prompts disabled/);
  assert.equal(get("events-count").textContent, "3");
  entries.push({
    id: "marks",
    state: "interrupted",
    completed: 0,
    total: 1,
    client: "Agent",
    error: "Tabs changed in Work\u202e.",
    errorCode: "tabsChangedIn",
    errorParams: ["Work\u202e\n2"],
    operations: [{type: "close", context: "Work\u202e\u2028(1) tab", tabs: 1}],
  });
  onChange({"apiActions.v1": {}});
  await new Promise(resolve => setImmediate(resolve));
  const [summary, body] = get("events-list").children[3].children;
  assert.match(fullText(summary), /Close 1 tab in "Work \(1\) tab"/, "names cannot change our words (#379)");
  assert.match(fullText(body), /in "Work 2"/);
  assert.doesNotMatch(fullText(summary) + fullText(body), /\p{Bidi_Control}/u);
  assert.equal(
    messages.every(message => message.actionSettings === "history"),
    true,
  );
});

test("settings offer explicit five-minute approval and a revoke control", async () => {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  let grant = null;
  const messages = [];
  const browser = {
    runtime: {
      sendMessage: async message => {
        messages.push(structuredClone(message));
        if (message.actionSettings === "approve-window") {
          assert.equal(message.id, undefined);
          assert.equal(message.scope, "all-clients");
          grant = {id: "window", expiresAt: Date.now() + 300000, scope: "all-clients"};
        }
        if (message.actionSettings === "revoke-window") {
          assert.equal(message.windowId, "window");
          grant = null;
        }
        return {ok: true, result: message.actionSettings === "window-status" ? grant : {}};
      },
    },
    storage: {onChanged: {addListener: () => {}}},
  };
  const sandbox = pageContext({
    document: {getElementById: get, createElement: tag => new Element(tag)},
    browser,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  vm.runInContext(readFileSync(join(__dirname, "..", "extension", "action-settings.js"), "utf8"), sandbox);
  await vm.runInContext("renderActionSettings()", sandbox);
  assert.equal(get("action-window-row").hidden, false);
  assert.equal(get("action-window").hidden, true);
  await get("action-approve-window").onclick();
  assert.equal(get("action-window").hidden, false);
  assert.equal(get("action-window-row").hidden, true);
  await get("action-window-revoke").onclick();
  assert.equal(get("action-window").hidden, true);
  assert.ok(messages.some(message => message.actionSettings === "revoke-window"));
  assert.deepEqual([...new Set(messages.map(message => message.actionSettings))].sort(), [
    "approve-window",
    "policy",
    "revoke-window",
    "window-status",
  ]);
});

test("one switch approves everything automatically, warns while it is on, and reflects the saved state", async () => {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  let policy = {enabled: false, id: null};
  let refuse = false;
  const messages = [];
  const browser = {
    runtime: {
      sendMessage: async message => {
        messages.push(structuredClone(message));
        if (message.actionSettings === "set-policy") {
          if (refuse) return {ok: false, error: "Refused."};
          if (message.enabled) assert.equal(message.policyId, policy.id);
          policy = {enabled: message.enabled, id: `p${messages.length}`};
        }
        return {ok: true, result: message.actionSettings === "policy" ? {...policy} : null};
      },
    },
    storage: {onChanged: {addListener: () => {}}},
  };
  const sandbox = pageContext({
    document: {getElementById: get, createElement: tag => new Element(tag)},
    browser,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  vm.runInContext(readFileSync(join(__dirname, "..", "extension", "action-settings.js"), "utf8"), sandbox);
  await vm.runInContext("renderActionSettings()", sandbox);
  const everything = get("approve-everything");
  assert.equal(everything.checked, false);
  assert.equal(get("approve-everything-warning").hidden, true);
  everything.checked = true;
  await everything.onchange();
  assert.equal(policy.enabled, true);
  assert.equal(get("approve-everything-warning").hidden, false);
  assert.equal(get("action-window-row").hidden, true, "five minutes add nothing while everything is approved");
  assert.match(get("action-state").textContent, /Approval prompts are disabled/);
  refuse = true;
  everything.checked = false;
  await everything.onchange();
  assert.equal(everything.checked, true, "the switch shows what is in effect");
  assert.equal(get("action-status").textContent, "Refused.");
  refuse = false;
  everything.checked = false;
  await everything.onchange();
  assert.equal(policy.enabled, false);
  everything.checked = true;
  const turningOn = everything.onchange();
  everything.checked = false;
  everything.onchange();
  assert.deepEqual(
    messages.filter(message => message.actionSettings === "set-policy").map(message => message.enabled),
    [true, false, false, true, false],
    "turning it off does not wait for turning it on",
  );
  await turningOn;
  assert.deepEqual([policy.enabled, everything.checked], [false, false], "the last of two quick changes counts");
  assert.equal(get("action-state").textContent, "No actions awaiting approval.");
});

test("a delayed settings response cannot replace the latest approval policy display", async () => {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  let first = true;
  let release;
  const browser = {
    runtime: {
      sendMessage: async message => {
        if (message.actionSettings !== "policy") return {ok: true, result: null};
        if (first) {
          first = false;
          return new Promise(resolve => {
            release = () => resolve({ok: true, result: {enabled: false, id: null}});
          });
        }
        return {ok: true, result: {enabled: true, id: "policy"}};
      },
    },
    storage: {onChanged: {addListener: () => {}}},
  };
  const sandbox = pageContext({
    document: {getElementById: get, createElement: tag => new Element(tag)},
    browser,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  vm.runInContext(readFileSync(join(__dirname, "..", "extension", "action-settings.js"), "utf8"), sandbox);
  await vm.runInContext("renderActionSettings()", sandbox);
  assert.equal(get("approve-everything").checked, true);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(get("approve-everything").checked, true);
});

test("five-minute approval starts directly from settings without any request", async () => {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  let grant = null;
  const messages = [];
  const browser = {
    runtime: {
      sendMessage: async message => {
        messages.push(message);
        if (message.actionSettings === "approve-window")
          grant = {id: "window", scope: "all-clients", expiresAt: Date.now() + 300000};
        if (message.actionSettings === "revoke-window") grant = null;
        return {
          ok: true,
          result:
            message.actionSettings === "policy"
              ? {enabled: false}
              : message.actionSettings === "window-status"
                ? grant
                : null,
        };
      },
    },
    storage: {onChanged: {addListener: () => {}}},
  };
  const sandbox = pageContext({
    document: {getElementById: get, createElement: tag => new Element(tag)},
    browser,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  vm.runInContext(readFileSync(join(__dirname, "..", "extension", "action-settings.js"), "utf8"), sandbox);
  await vm.runInContext("renderActionSettings()", sandbox);
  assert.equal(get("action-window-row").hidden, false);
  assert.equal(get("action-approve-window").disabled, false);
  await get("action-approve-window").onclick();
  assert.equal(get("action-window").hidden, false);
  assert.equal(get("action-window-row").hidden, true);
  assert.match(get("action-window-state").textContent, /Every change is approved until/);
  assert.equal(messages.find(message => message.actionSettings === "approve-window").id, undefined);
  assert.equal(messages.find(message => message.actionSettings === "approve-window").scope, "all-clients");
  await get("action-window-revoke").onclick();
  assert.equal(get("action-window").hidden, true);
  assert.equal(get("action-window-row").hidden, false);
});

test("every settings page is in the menu, every address used elsewhere exists, and Home borrows existing rows", () => {
  const read = file => readFileSync(join(__dirname, "..", "extension", file), "utf8");
  const html = read("options.html");
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length, "ids are unique, so each control exists once");
  const panes = [...html.matchAll(/<section id="(\w+)" class="pane"/g)].map(match => match[1]);
  assert.deepEqual(panes, ["home", "appearance", "tabs", "search", "shortcuts", "tools", "welcome"]);
  const nav = html.slice(html.indexOf('<nav class="settings-nav"'), html.indexOf("</nav>"));
  assert.deepEqual(
    [...nav.matchAll(/href="#(\w+)"/g)].map(match => match[1]),
    panes,
  );
  for (const file of [
    "contexts.js",
    "first-run.js",
    "events.html",
    "analytics.html",
    "approval-screen.js",
    "options.html",
  ]) {
    for (const [, id] of read(file).matchAll(/(?:options\.html|href=")#([\w-]+)"/g))
      assert.ok(ids.includes(id), `${file} #${id}`);
  }
  const shared = /const SHARED_ROWS = \{[\s\S]*?\n\};/.exec(read("settings-pages.js"))[0];
  for (const [, id] of shared.matchAll(/"([\w-]+)"/g)) assert.ok(ids.includes(id), id);
  assert.match(html, /<a href="events.html" target="_blank"/);
  assert.match(html, /<a href="analytics.html" target="_blank"/);
});

test("the pages outside Settings share its sidebar: the logo, a link back, and each other, without the search", () => {
  const read = file => readFileSync(join(__dirname, "..", "extension", file), "utf8");
  const pages = ["tabs.html", "archive.html", "events.html", "analytics.html"];
  for (const page of pages) {
    const html = read(page);
    const sidebar = html.slice(html.indexOf('<aside class="settings-sidebar">'), html.indexOf("</aside>"));
    assert.match(sidebar, /<a class="brand" href="options\.html"[^>]*>\s*<img src="icon\.svg"/, page);
    assert.match(sidebar, /<a href="options\.html">.*data-i18n="settingsTitle"/, page);
    assert.doesNotMatch(html, /settings-search/, page);
    const activity = sidebar.slice(sidebar.indexOf("activity-nav"));
    assert.deepEqual(
      [...activity.matchAll(/<a href="([\w.]+)"( aria-current="page")?/g)].map(([, href, current]) => [
        href,
        Boolean(current),
      ]),
      pages.map(href => [href, href === page]),
      page,
    );
    assert.ok(html.indexOf("</aside>") < html.indexOf("<main"), `${page}: the sidebar comes before the page`);
  }
});

test("a shortcut's keys are shown in the order and with the signs of the platform", () => {
  const {shortcutKeys} = vm.runInNewContext(
    `${readFileSync(join(__dirname, "..", "extension", "shortcuts.js"), "utf8")}; ({shortcutKeys})`,
  );
  const symbols = (shortcut, mac) =>
    shortcutKeys(shortcut, mac)
      .map(key => key.symbol)
      .join(" ");
  assert.equal(symbols("Ctrl+Shift+Period", true), "⇧ ⌘ .");
  assert.equal(symbols("MacCtrl+Shift+P", true), "⌃ ⇧ P");
  assert.equal(symbols("Control+Alt+Meta+9", true), "⌃ ⌥ ⌘ 9");
  assert.equal(symbols("Ctrl+Shift+Comma", false), "Ctrl Shift ,");
  assert.equal(symbols("Control+B", false), "Ctrl B");
  assert.equal(
    shortcutKeys("Ctrl+Alt+K", true)
      .map(key => key.name)
      .join(" "),
    "Option Command K",
  );
});

test("Settings loads its preferences before the script that reads them at once (#114)", () => {
  const html = readFileSync(join(__dirname, "..", "extension", "options.html"), "utf8");
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map(([, src]) => src);
  assert.ok(scripts.includes("tab-preferences.js"));
  assert.ok(scripts.indexOf("tab-preferences.js") < scripts.indexOf("options.js"));
});
