"use strict";

// What the address of one of Context Tree's own pages can do. An imported context can hold any such address, so it may
// choose what a page shows, but never put the focus on a control: one press of Space or Enter would then use it.

const assert = require("node:assert/strict");
const {readdirSync} = require("node:fs");
const {join} = require("node:path");
const {test} = require("node:test");
const {createFirefox, loadBackground, loadScript, settle, source, tab} = require("./helpers/firefox");
const {HtmlElement, readHtml} = require("./helpers/html");

const EXTENSION = join(__dirname, "..", "extension");
const CONTROLS = "input, select, textarea, button, a, summary";
const html = () => readHtml(source("options.html"), "en");

// Opens a context with these tabs, as after an import, and returns the addresses they open at.
async function reopen(urls, scheme = "moz-extension") {
  const tabs = urls.map((url, index) => tab(`t${index}`, null, {url, active: index === 0}));
  const firefox = createFirefox({contexts: {trip: {id: "trip", name: "Trip", tabs}}});
  firefox.browser.runtime.getURL = path => `${scheme}://test/${path}`;
  const h = loadBackground(firefox);
  await h.idle();
  const {windowId} = (await h.request("context.open", {contextId: "trip"})).result;
  return firefox.windowTabs(windowId).map(({url}) => url);
}

test("a saved page of Settings opens again at the same page, a group page with its name, and Your tabs at its site", async () => {
  const panes = html()
    .querySelectorAll(".pane")
    .map(({id}) => `options.html#${id}`);
  const kept = [
    ...panes,
    "options.html",
    "group.html#Reading%20list",
    "group.html",
    "tabs.html#github.com",
    "events.html",
  ];
  for (const scheme of ["moz-extension", "chrome-extension"]) {
    const urls = kept.map(path => `${scheme}://test/${path}`);
    assert.deepEqual(await reopen(urls, scheme), urls, "a new page of Settings has to be added to SETTINGS_PAGES");
  }
});

// The parts of Settings that Context Tree's own pages link to, by the page of Settings they are on.
const linked = () => {
  const page = html();
  const paneOf = element => element.closest(".pane")?.id ?? "tools";
  const links = readdirSync(EXTENSION)
    .filter(file => /\.(js|html)$/.test(file))
    .flatMap(file => [...source(file).matchAll(/options\.html#([\w-]+)/g)].map(([, id]) => id));
  const focused = loadScript("settings-focus.js").run("SettingsFocus.controls");
  const elements = page.querySelectorAll("[id]");
  return new Map([...links, ...focused].map(id => [id, paneOf(elements.find(element => element.id === id))]));
};

test("a saved tab that one of the pages opened at a part of Settings opens again at its page", async () => {
  const links = linked();
  assert.ok(links.has("clients-heading") && links.has("approve-everything") && links.has("action-heading"));
  const opened = await reopen([...links.keys()].map(id => `moz-extension://test/options.html#${id}`));
  const expected = [...links.values()].map(pane => `moz-extension://test/options.html#${pane}`);
  assert.deepEqual(opened, expected, "a new link has to be added to SETTINGS_LINKS");
});

test("everything else in the address of a saved page is left out", async () => {
  const ids = html()
    .querySelectorAll("[id]")
    .filter(element => !element.classList.contains("pane") && !linked().has(element.id))
    .map(({id}) => id);
  assert.ok(ids.includes("bridge-enabled") && ids.includes("action-approve-window"));
  const pages = readdirSync(EXTENSION).filter(
    file => file.endsWith(".html") && !["group.html", "tabs.html"].includes(file),
  );
  const dropped = [
    ...ids.map(id => [`options.html#${id}`, "options.html"]),
    ...["#Tools", "#tools%20", "#too%6cs", "#tools?x", "#%61pprove-everything", "?x#bridge-enabled", "?x"].map(rest => [
      `options.html${rest}`,
      "options.html",
    ]),
    ...pages.flatMap(page => [
      [`${page}#bridge-enabled`, page],
      [`${page}?approve=1#commands`, page],
    ]),
    ["group.html?x#Trips", "group.html#Trips"],
    ["//options.html#bridge-enabled", "options.html"],
  ];
  for (const scheme of ["moz-extension", "chrome-extension"]) {
    const opened = await reopen(
      dropped.map(([path]) => `${scheme}://test/${path}`),
      scheme,
    );
    assert.deepEqual(
      opened,
      dropped.map(([, path]) => `${scheme}://test/${path}`),
    );
  }
  const others = ["https://example.com/a?b#approve-everything", "moz-extension://other/options.html?a#b"];
  assert.deepEqual(await reopen(others), others, "addresses of others stay as they are");
});

// Firefox has _generated_background_page.html too, which starts the background again: every action would then run twice.
test("only the extension's own HTML files open again, each of them, and anything else of ours is a saved page", async () => {
  const files = readdirSync(EXTENSION).filter(file => file.endsWith(".html"));
  const firefox = createFirefox();
  const {run} = loadBackground(firefox);
  assert.deepEqual([...run("OWN_PAGES")].sort(), files.sort(), "add a new page to OWN_PAGES");
  const others = [
    "_generated_background_page.html",
    "%5Fgenerated_background_page.html",
    "/_generated_background_page.html#x",
    "x/../_generated_background_page.html?y",
    "background.js",
    "manifest.json",
    "",
  ];
  for (const scheme of ["moz-extension", "chrome-extension"]) {
    const opened = await reopen(
      others.map(path => `${scheme}://test/${path}`),
      scheme,
    );
    for (const url of opened) assert.match(url, /:\/\/test\/placeholder\.html#url=/);
  }
  const h = loadBackground(createFirefox({contexts: {}}));
  await h.idle();
  const open = await h.request("tab.open", {windowId: 1, url: "moz-extension://test/_generated_background_page.html"});
  assert.equal(open.ok, false);
});

test("only the pages checked for it read their own address", () => {
  const reading = readdirSync(EXTENSION).filter(
    file => file.endsWith(".js") && /\blocation\.(hash|search|href)\b/.test(source(file)),
  );
  assert.deepEqual(reading.sort(), [
    "consent-settings.js", // moves the focus to a notice, not to a control
    "contexts.js", // the palette's scope
    "group.js", // the name it shows
    "placeholder.js", // the address and title it shows
    "settings-pages.js", // see the next tests
    "tabs-page.js", // the site it shows; moves the focus to a heading
  ]);
});

// Settings at an address, where the browser focuses the element that the address names, as Firefox and Chrome do.
async function settingsAt(id, note, hash = id) {
  const page = html();
  const all = page.querySelectorAll("[id]");
  const body = new HtmlElement("body", {});
  const document = {
    body,
    activeElement: body,
    getElementById: name => all.find(element => element.id === name) ?? null,
    querySelectorAll: () => [],
    createComment: () => new HtmlElement("#comment", {}),
    addEventListener() {},
  };
  const pressed = [];
  for (const element of all) {
    element.isConnected = true;
    element.click = () => pressed.push(element.id);
    element.scrollIntoView = () => {};
    element.focus = () => {
      document.activeElement = element;
    };
    element.blur = () => {
      document.activeElement = body;
    };
  }
  document.getElementById(id).focus();
  const stored = note ? {"settingsFocus.v1": note} : {};
  const listeners = {};
  loadScript(["search-match.js", "settings-focus.js", "settings-pages.js"], {
    document,
    browser: {
      storage: {
        local: {
          get: async key => ({[key]: stored[key]}),
          remove: async key => {
            delete stored[key];
          },
        },
      },
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    location: {hash: `#${hash}`},
    window: {addEventListener: (name, listener) => (listeners[name] = listener), scrollTo() {}},
    setTimeout: run => run(),
    clearTimeout() {},
  });
  await settle();
  const focused = document.activeElement.id;
  if (!note) document.getElementById(id).focus();
  listeners.load();
  return {focused, afterLoad: document.activeElement.id, stored, pressed};
}

const controls = html()
  .querySelectorAll(CONTROLS)
  .map(({id}) => id)
  .filter(Boolean);

test("the address of Settings gives no control the focus, whichever it names", async () => {
  assert.ok(controls.length > 30, `${controls.length} controls`);
  for (const id of controls) {
    const {focused, afterLoad, pressed} = await settingsAt(id);
    assert.deepEqual([focused, afterLoad, pressed], ["", "", []], `#${id}`);
    const encoded = `%${id.charCodeAt(0).toString(16)}${id.slice(1).replaceAll("-", "%2D")}`;
    const second = await settingsAt(id, undefined, encoded);
    assert.deepEqual([second.focused, second.afterLoad], ["", ""], `#${encoded}`);
  }
});

test("only the palette's note gives a control the focus or presses it, once, and only these", async () => {
  // Two of them give tools more. A control added here has to be one that a command of the palette leads to.
  const led = ["approve-everything", "data-consent-allow", "save-contexts", "load-contexts"];
  for (const id of controls) {
    const {focused, afterLoad, stored, pressed} = await settingsAt(id, {id, at: Date.now()});
    const expected = led.includes(id) ? id : "";
    assert.deepEqual([focused, afterLoad], [expected, expected], `#${id}`);
    // Its command says that it saves the file, which changes nothing.
    assert.deepEqual(pressed, id === "save-contexts" ? [id] : [], `#${id}`);
    if (expected) assert.deepEqual(stored, {}, "the note is used up");
  }
  const other = await settingsAt("approve-everything", {id: "data-consent-allow", at: Date.now()});
  assert.equal(other.focused, "", "a note for another control");
  const old = await settingsAt("approve-everything", {id: "approve-everything", at: Date.now() - 60000});
  assert.equal(old.focused, "", "an old note");
});
