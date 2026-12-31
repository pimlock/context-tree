"use strict";

// Who may send what to the background. Every kind of message that the extension's pages send, from every page of the
// extension, from a page that is not Settings or the event log by its address alone, and from a sender that is not the
// extension, gets the answer that is written down in fixtures/message-senders.json.
//
// The answers in that file are those of the listener in background.js as it was before it became routeMessage (commit
// ebefaf89): this test wrote them with that code, and they have not been edited since. A change to who may send a
// message changes an answer here, and has to be meant.
const assert = require("node:assert/strict");
const {readdirSync, readFileSync} = require("node:fs");
const {join} = require("node:path");
const {test} = require("node:test");
const {createFirefox, loadBackground, settle, tab} = require("./helpers/firefox");

const EXTENSION = join(__dirname, "..", "extension");
const EXPECTED = JSON.parse(readFileSync(join(__dirname, "fixtures", "message-senders.json"), "utf8"));
const OWN = "context-tree@pimlock.github.io";
const url = path => `moz-extension://test/${path}`;
const PAGES = readdirSync(EXTENSION)
  .filter(file => file.endsWith(".html"))
  .sort();

// Name -> sender, as Firefox describes it to runtime.onMessage.
const SENDERS = {
  ...Object.fromEntries(PAGES.map(page => [page, {id: OWN, url: url(page)}])),
  // A page keeps its rights whatever its fragment is, and loses them with a query.
  "options.html#approval-screen": {id: OWN, url: url("options.html#approval-screen")},
  "options.html?a=1#approval-screen": {id: OWN, url: url("options.html?a=1#approval-screen")},
  "events.html#latest": {id: OWN, url: url("events.html#latest")},
  "events.html?a=1": {id: OWN, url: url("events.html?a=1")},
  "sidebar.html#options.html": {id: OWN, url: url("sidebar.html#options.html")},
  "the extension, without an address": {id: OWN},
  "the extension, on a website": {id: OWN, url: "https://example.com/options.html"},
  "the extension, on another add-on's Settings": {id: OWN, url: "moz-extension://other/options.html"},
  "the extension, on another add-on's event log": {id: OWN, url: "moz-extension://other/events.html"},
  "another add-on, as options.html": {id: "other@example.com", url: url("options.html")},
  "another add-on, as events.html": {id: "other@example.com", url: url("events.html")},
  "another add-on, as sidebar.html": {id: "other@example.com", url: url("sidebar.html")},
  "another add-on, on its own page": {id: "other@example.com", url: "moz-extension://other/options.html"},
  "another add-on, without an address": {id: "other@example.com"},
  "no ID, as options.html": {url: url("options.html")},
  "no ID, as events.html": {url: url("events.html")},
  "no ID and no address": {},
};

const ACTION_ID = "0".repeat(32);
const fold = {v: 1, method: "tab.fold", params: {windowId: "WINDOW", tabId: "one", folded: true}};
const approve = {apiSettings: "approve-action", actionId: ACTION_ID};

// Name -> message. "WINDOW" and "TAB" stand for the IDs of the window and of its tab.
const MESSAGES = {
  // Each kind that a page sends.
  "approvalScreen: open": {approvalScreen: "open"},
  "approvalScreen: waiting": {approvalScreen: "waiting"},
  stableIdOf: {stableIdOf: "TAB"},
  "actionSettings: history": {actionSettings: "history"},
  "actionSettings: window-status": {actionSettings: "window-status"},
  "actionSettings: approve-window": {actionSettings: "approve-window", scope: "all-clients"},
  "actionSettings: revoke-window": {actionSettings: "revoke-window", windowId: ACTION_ID},
  "actionSettings: policy": {actionSettings: "policy"},
  "actionSettings: set-policy on": {actionSettings: "set-policy", enabled: true},
  "actionSettings: set-policy off": {actionSettings: "set-policy", enabled: false, policyId: ACTION_ID},
  "apiSettings: status": {apiSettings: "status"},
  "apiSettings: approve-action": approve,
  "apiSettings: reject-action": {apiSettings: "reject-action", actionId: ACTION_ID},
  "apiSettings: approve-pairing": {apiSettings: "approve-pairing", clientId: "client", scopes: {}, autoApprove: []},
  "apiSettings: reject-pairing": {apiSettings: "reject-pairing", clientId: "client"},
  "apiSettings: update-client": {apiSettings: "update-client", clientId: "client", scopes: {}, autoApprove: []},
  "apiSettings: revoke-client": {apiSettings: "revoke-client", clientId: "client"},
  "bridge: connect": {bridge: "connect"},
  "bridge: disconnect": {bridge: "disconnect"},
  "bridge: status": {bridge: "status"},
  "request that reads": {v: 1, method: "window.list"},
  "request that changes a tab": fold,
  // What no page sends.
  "approvalScreen: another word": {approvalScreen: "close"},
  "stableIdOf: a text": {stableIdOf: "1"},
  "actionSettings: another word": {actionSettings: "approve"},
  "actionSettings: true": {actionSettings: true},
  "apiSettings: another word": {apiSettings: "approve"},
  "bridge: another word": {bridge: "reconnect"},
  "request for another method": {v: 1, method: "tab.destroy"},
  "request of another version": {v: 2, method: "window.list"},
  "an empty message": {},
  "no message": null,
  "a text": "open",
  // A message of two kinds is of the first one whose sender may send it.
  "approvalScreen: open, and apiSettings: approve-action": {approvalScreen: "open", ...approve},
  "approvalScreen: waiting, and actionSettings: set-policy on": {
    approvalScreen: "waiting",
    actionSettings: "set-policy",
    enabled: true,
  },
  "approvalScreen: open, and a request": {approvalScreen: "open", ...fold},
  "stableIdOf, and apiSettings: approve-action": {stableIdOf: "TAB", ...approve},
  "stableIdOf, and a request": {stableIdOf: "TAB", ...fold},
  "actionSettings: history, and apiSettings: approve-action": {actionSettings: "history", ...approve},
  "actionSettings: history, and a request": {actionSettings: "history", ...fold},
  "actionSettings: policy, and apiSettings: approve-action": {actionSettings: "policy", ...approve},
  "actionSettings: policy, and bridge: connect": {actionSettings: "policy", bridge: "connect"},
  "apiSettings: status, and a request": {apiSettings: "status", ...fold},
  "apiSettings: status, and bridge: status": {apiSettings: "status", bridge: "status"},
  "bridge: status, and a request": {bridge: "status", ...fold},
};

// What a reply says, in one line: the error's code, or what came back. A refusal for who sent it is one of the two codes
// that only the listener gives.
function described(reply) {
  if (reply === null || typeof reply !== "object") return `gives ${JSON.stringify(reply)}`;
  // An error without a code is the browser's or the engine's, whose text ends with what it was about.
  if (reply.ok === false) return `fails: ${reply.code ?? reply.error.split(" of '")[0]}`;
  const {ok, ...rest} = reply;
  return `ok: ${JSON.stringify(rest)}`;
}

// The answer to one message from one sender, in a browser of its own: the reply, and what changed.
async function answer(message, sender) {
  const firefox = createFirefox({live: ["a"], contexts: {a: {id: "a", name: "A", tabs: [tab("one")]}}});
  const background = loadBackground(firefox);
  // A request without a message is an error of the background's own.
  if (message === null) background.allowReports(/^request undefined: TypeError: Cannot destructure property 'v'/);
  await background.idle();
  await settle();
  const [win] = [...firefox.windows.values()];
  const [{id: tabId}] = firefox.windowTabs(win.id);
  const filled = JSON.parse(
    JSON.stringify(message ?? null)
      .replaceAll('"WINDOW"', String(win.id))
      .replaceAll('"TAB"', String(tabId)),
  );
  const state = () => ({
    popups: [...firefox.windows.values()].filter(item => item.type === "popup").length,
    folded: firefox.tabs.get(tabId)?.metadata?.folded === true,
    window: firefox.storage["actionWindow.v1"] !== undefined,
    policy: firefox.storage["actionPolicy.v2"]?.enabled === true,
    bridge: firefox.storage["bridge.v1"]?.enabled,
  });
  const before = state();
  background.sandbox.__message = filled;
  background.sandbox.__sender = structuredClone(sender);
  const [reply] = firefox.events.runtime.onMessage.fire(background.run("__message"), background.run("__sender"));
  const text = described(JSON.parse(JSON.stringify((await reply) ?? null)));
  await background.idle();
  const after = state();
  const changed = Object.keys(after).filter(key => after[key] !== before[key]);
  // The connection tries again by itself until it is turned off.
  await background.call("disableBridge");
  return changed.length ? `${text} (changed: ${changed.map(key => `${key} ${after[key]}`).join(", ")})` : text;
}

test("the answers are written down for every message and every sender, and for no other", () => {
  assert.deepEqual(Object.keys(EXPECTED), Object.keys(MESSAGES));
  for (const [name, answers] of Object.entries(EXPECTED)) {
    assert.deepEqual(Object.values(answers).flat().sort(), Object.keys(SENDERS).sort(), name);
  }
  // A new page of the extension is a new sender.
  assert.ok(PAGES.length >= 9);
  for (const page of ["contexts.html", "events.html", "options.html", "sidebar.html"]) assert.ok(PAGES.includes(page));
});

for (const [name, message] of Object.entries(MESSAGES)) {
  test(`each sender gets the same answer as before to ${name}`, async () => {
    const answers = [];
    for (const [who, sender] of Object.entries(SENDERS)) answers.push([who, await answer(message, sender)]);
    const senders = Object.groupBy(answers, ([, text]) => text);
    for (const text of Object.keys(senders)) senders[text] = senders[text].map(([who]) => who);
    assert.deepEqual({...senders}, EXPECTED[name]);
  });
}

// What the answers above come to, for the kinds that only some pages may send.
const REFUSALS = ["fails: approveInSettings", "fails: eventLogReadOnly"];
const accepted = name =>
  Object.entries(EXPECTED[name])
    .filter(([text]) => !REFUSALS.some(refusal => text.startsWith(refusal)))
    .flatMap(([, senders]) => senders)
    .sort();
const SETTINGS = ["options.html", "options.html#approval-screen"];

test("only Settings may change what tools may do, and approve or reject what they ask for", () => {
  for (const name of Object.keys(MESSAGES).filter(name => /^(actionSettings|apiSettings): /.test(name))) {
    const reads = name.startsWith("actionSettings: history");
    const expected = reads ? [...SETTINGS, "events.html", "events.html#latest"] : SETTINGS;
    assert.deepEqual(accepted(name), expected.sort(), name);
  }
});

test("the event log may read the history, ask what waits, open the approval screen and ask for a tab's ID, and no more", () => {
  const allowed = Object.keys(MESSAGES).filter(name => accepted(name).includes("events.html"));
  assert.deepEqual(allowed, [
    "approvalScreen: open",
    "approvalScreen: waiting",
    "stableIdOf",
    "actionSettings: history",
    "approvalScreen: open, and apiSettings: approve-action",
    "approvalScreen: waiting, and actionSettings: set-policy on",
    "approvalScreen: open, and a request",
    "stableIdOf, and apiSettings: approve-action",
    "stableIdOf, and a request",
    "actionSettings: history, and apiSettings: approve-action",
    "actionSettings: history, and a request",
  ]);
  // Of a message of two kinds, it gets the answer to the kind that it may send, and nothing of the other one.
  for (const name of allowed.slice(4)) {
    const [text] = Object.entries(EXPECTED[name]).find(([, senders]) => senders.includes("events.html"));
    assert.doesNotMatch(text, /changed: (folded|policy|window|bridge)/, name);
    assert.doesNotMatch(text, /requestExpired|actionChanged/, name);
  }
});
