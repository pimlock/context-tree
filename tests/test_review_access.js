"use strict";

// What a paired tool reads (review-access.js) through the local socket protocol.

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {createClock, createFirefox, loadBackground, settle, tab, savedContexts} = require("./helpers/firefox");
const {connectHost, ticketId} = require("./helpers/native");

const NONE = {allContexts: false, contextIds: [], notes: false, parked: false, write: false};

// The native host connected, and Settings as its page drives it.
async function connected(firefox) {
  const h = {firefox, ...loadBackground(firefox)};
  await h.idle();
  await settle();
  h.host = await connectHost(firefox, h);
  h.settings = (apiSettings, params = {}) => h.message("options.html", {apiSettings, ...params});
  h.waiting = async () => (await h.settings("status")).result.clients.filter(item => item.state === "pending");
  // Pairs a tool and approves it in Settings with the given access.
  h.paired = async (scopes, name = "Reader") => {
    const client = h.host.client(name, {write: scopes.write});
    assert.equal((await client.pair()).ok, true);
    const {id} = (await h.waiting()).find(item => item.name === name);
    const approved = await h.settings("approve-pairing", {clientId: id, scopes: {...NONE, ...scopes}});
    assert.equal(approved.ok, true, approved.error);
    client.update = change => h.settings("update-client", {clientId: id, scopes: {...NONE, ...scopes, ...change}});
    client.read = async () => {
      const {contexts} = (await client.call("context.list")).result;
      const result = [];
      for (const {id: context} of contexts) result.push((await client.call("context.get", {context})).result);
      return result;
    };
    return Object.assign(client, {id});
  };
  return h;
}

function setup({tabs} = {}) {
  return connected(
    createFirefox({
      clock: createClock(Date.UTC(2026, 4, 1)),
      contexts: {work: {id: "work", name: "Work", tabs: tabs ?? [tab("w", null, {active: true})]}},
      live: ["work"],
      storage: {"bridge.v1": {enabled: false}},
    }),
  );
}

const WORK = {contextIds: ["work"]};
const shown = ({id, parentId, title, url}) => ({id, parentId, title, url});

test("pairing shows a comparison code, survives retries and expires after ten minutes", async () => {
  const h = await setup();
  const client = h.host.client("Reader");
  const {digest} = client;
  const code = `${digest.slice(0, 4)}-${digest.slice(4, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}`;
  assert.equal((await client.pair()).result.code, code);
  assert.equal((await client.pair()).result.code, code, "the same client can retry");
  const [request, ...others] = await h.waiting();
  assert.deepEqual(others, [], "a retry is no second request");
  assert.equal(request.code, code);
  assert.deepEqual((await h.settings("status")).result.contexts, [{id: "work", name: "Work"}]);
  h.firefox.clock.advance(10 * 60 * 1000);
  assert.deepEqual(await h.waiting(), []);
  const late = await h.settings("approve-pairing", {clientId: request.id, scopes: {...NONE, ...WORK}});
  assert.equal(late.ok, false);
  assert.equal((await client.call("context.list")).error.code, "unauthorized");
  assert.equal((await client.pair()).ok, true, "an expired request can be asked again");
  assert.equal((await h.waiting()).length, 1);
});

test("only a waiting request can be approved and only for saved contexts", async () => {
  const h = await setup();
  for (const bad of ["", "C".repeat(64), "c".repeat(63), 42]) {
    const reply = (await h.host.request("client.pair", {name: "Reader", digest: bad})).response;
    assert.equal(reply.error?.code, "invalid_params", String(bad));
  }
  assert.deepEqual(await h.waiting(), []);
  const client = h.host.client("Reader");
  await client.pair();
  const [{id: clientId}] = await h.waiting();
  const approve = (scopes, id = clientId) =>
    h.settings("approve-pairing", {clientId: id, scopes: {...NONE, ...scopes}});
  assert.equal((await approve(WORK, "f".repeat(32))).ok, false);
  assert.match((await approve({contextIds: ["nope"]})).error, /at least one context/);
  assert.match((await approve({...WORK, allContexts: "yes"})).error, /Invalid tool access/);
  assert.equal((await approve({contextIds: ["work", "work"]})).ok, true);
  assert.deepEqual(h.firefox.storage["apiClients.v1"][clientId].scopes, {...NONE, ...WORK});
  assert.equal((await client.call("context.list")).ok, true);
  assert.equal((await h.host.client("Other").call("context.list")).error.code, "unauthorized");
});

test("rejecting a request for other access keeps the access a tool has, and removing the tool ends it", async () => {
  const h = await setup();
  const client = await h.paired(WORK);
  const wider = h.host.client("Reader", {write: true});
  await h.host.request("client.pair", {name: "Reader", digest: wider.digest, write: true}, {auth: client.token});
  const [request] = await h.waiting();
  assert.equal(request.replaces, client.id);
  assert.equal((await h.settings("reject-pairing", {clientId: request.id})).ok, true);
  assert.deepEqual(await h.waiting(), []);
  assert.equal((await client.call("context.list")).ok, true);
  assert.equal((await wider.call("context.list")).error.code, "unauthorized");
  await h.settings("revoke-client", {clientId: client.id});
  assert.equal((await client.call("context.list")).error.code, "unauthorized");
  assert.match((await h.settings("grant-everything", {clientId: client.id})).error, /Unknown review access action/);
});

test("what a tool reads has no credentials, queries or fragments, and no pages that are not on the web", async () => {
  const h = await setup({
    tabs: [
      tab("root", null, {active: true, url: "https://user:pw@example.com/secret"}),
      tab("page", "root", {url: "https://example.com/path?q=private#frag"}),
      tab("ext", "page", {url: "moz-extension://abc/page.html"}),
      tab("leaf", "ext", {url: "http://example.org/leaf"}),
    ],
  });
  const [context] = await (await h.paired(WORK)).read();
  assert.deepEqual(
    context.tabs.map(t => [t.id, t.parentId, t.url]),
    [
      ["page", null, "https://example.com/path"],
      ["leaf", "page", "http://example.org/leaf"],
    ],
  );
  assert.equal("note" in context.tabs[0], false);
  assert.equal("workIssues" in context.tabs[0], false);
  assert.doesNotMatch(JSON.stringify(h.host.port.sent), /user:pw|secret|private|frag|moz-extension/);
});

test("issue numbers are parsed from whole note lines, and come only with the notes", async () => {
  const note = "work#12\n  WORK#7 \nsee work#99 inline\nwork#0\nwork#12";
  const h = await setup({tabs: [tab("w", null, {active: true, note})]});
  const client = await h.paired(WORK);
  const item = async () => (await client.read())[0].tabs[0];
  assert.equal("note" in (await item()) || "workIssues" in (await item()), false);
  assert.equal((await client.update({notes: true})).ok, true);
  assert.deepEqual((await item()).workIssues, [12, 7]);
  assert.equal((await item()).note, note);
});

test("the socket rejects internal API methods and other protocol versions", async () => {
  const h = await setup();
  const client = await h.paired(WORK);
  for (const method of ["tree.get", "tab.close", "review.approve", "review.tabs", "action.prepare", "action.execute"]) {
    assert.equal((await client.call(method)).error.code, "unknown_method", method);
  }
  // What the host of protocol 2 sent, and its requests inside a frame of protocol 3.
  for (const v of [1, 2]) {
    const sent = h.host.port.sent.length;
    const old = {v, method: "review.tabs", token: client.token};
    h.host.port.onMessage.fire({id: "1", request: old});
    for (const [request, code] of [
      [old, "unknown_method"],
      [{...old, v: 3, id: "r1", params: {}, auth: client.token}, "unknown_method"],
      [{v, id: "r1", method: "context.list", params: {}, auth: client.token}, "invalid_request"],
    ]) {
      const ticket = ticketId();
      h.host.port.onMessage.fire({type: "request", ticket, request});
      const {response} = await h.host.port.next(frame => frame.ticket === ticket, sent);
      assert.equal(response.error.code, code, JSON.stringify(request));
    }
    await settle();
    assert.deepEqual(
      h.host.port.sent.slice(sent).map(frame => frame.type),
      ["response", "response", "response"],
      "the frame without a ticket gets no answer",
    );
  }
  assert.doesNotMatch(JSON.stringify(h.host.port.sent), /example\.com\/w/);
});

test("tab.focus activates a web tab the tool can read and nothing outside its access", async () => {
  const h = await setup({
    tabs: [
      tab("w", null, {active: true}),
      tab("other", null, {url: "https://example.com/other"}),
      tab("ext", null, {url: "moz-extension://abc/page.html"}),
    ],
  });
  const client = await h.paired(WORK);
  const focus = (fields, from = client) => from.call("tab.focus", {context: "work", ...fields});
  assert.equal((await focus({tabId: "other"})).ok, true);
  const active = async () => (await h.firefox.browser.tabs.query({active: true}))[0].url;
  assert.equal(await active(), "https://example.com/other");
  assert.equal((await focus({tabId: "ext"})).error.code, "not_found", "tools do not see pages that are not on the web");
  assert.equal((await focus({tabId: "missing"})).error.code, "not_found");
  assert.equal((await focus({context: "home", tabId: "w"})).error.code, "not_found");
  assert.equal((await focus({tabId: "w"}, h.host.client("Other"))).error.code, "unauthorized");
  assert.equal(await active(), "https://example.com/other");
});

// "open" has a window; "prs" and "secret" are parked.
function setupSaved(prTabs) {
  return connected(
    createFirefox({
      clock: createClock(Date.UTC(2026, 4, 1)),
      contexts: {
        open: {id: "open", name: "Open work", tabs: [tab("o", null, {active: true})]},
        prs: {
          id: "prs",
          name: "PR reviews",
          savedAt: "2026-04-01T00:00:00.000Z",
          tabs: prTabs ?? [
            tab("list", null, {active: true, url: "https://github.example/acme/app/pulls?q=is%3Apr"}),
            tab("pr-1", "list", {url: "https://github.example/acme/app/pull/1#discussion", note: "work#1\nmerged"}),
            tab("pr-2", "pr-1", {url: "https://github.example/acme/app/pull/2"}),
          ],
        },
        secret: {id: "secret", name: "Secret", tabs: [tab("s", null, {url: "https://secret.example/"})]},
      },
      live: ["open"],
      storage: {"bridge.v1": {enabled: false}},
    }),
  );
}

const PRS = {contextIds: ["prs"], parked: true};

test("a client finds closed PRs in a parked context and closes only those, leaving it parked", async () => {
  const h = await setupSaved();
  const client = await h.paired({...PRS, write: true});
  const windowsBefore = [...h.firefox.windows.keys()];
  await h.idle();
  const storedBefore = structuredClone(h.firefox.storage);
  const [context, ...others] = await client.read();
  assert.deepEqual(others, []);
  assert.deepEqual(
    {...context, tabs: context.tabs.map(shown)},
    {
      id: "prs",
      name: "PR reviews",
      state: "parked",
      tabs: [
        {id: "list", parentId: null, title: "list", url: "https://github.example/acme/app/pulls"},
        {id: "pr-1", parentId: "list", title: "pr-1", url: "https://github.example/acme/app/pull/1"},
        {id: "pr-2", parentId: "pr-1", title: "pr-2", url: "https://github.example/acme/app/pull/2"},
      ],
    },
  );
  assert.deepEqual(structuredClone(h.firefox.storage), storedBefore, "reading changes nothing");

  const closed = context.tabs.filter(item => item.url.endsWith("/pull/1")).map(item => item.id);
  const operations = [{type: "close", context: context.id, tabIds: closed}];
  const proposal = (await client.call("action.submit", {operations, idempotencyKey: "1".repeat(32)})).result;
  assert.equal(proposal.state, "pending");
  assert.equal(proposal.executed, false);
  assert.equal(savedContexts(h.firefox.storage).prs.tabs.length, 3, "nothing closes before the approval");
  const receipt = (await h.settings("approve-action", {actionId: proposal.actionId})).result;
  assert.equal(receipt.state, "succeeded", receipt.error);

  const [after] = await client.read();
  assert.equal(after.state, "parked");
  assert.deepEqual(
    after.tabs.map(item => [item.id, item.parentId]),
    [
      ["list", null],
      ["pr-2", "list"],
    ],
  );
  assert.deepEqual([...h.firefox.windows.keys()], windowsBefore, "no window was opened or closed");
});

test("a batch against a parked context is refused once its saved tabs change", async () => {
  const h = await setupSaved();
  const client = await h.paired({...PRS, write: true});
  const operations = [{type: "close", context: "prs", tabIds: ["pr-1"], includeDescendants: true}];
  const {actionId} = (await client.call("action.submit", {operations, idempotencyKey: "1".repeat(32)})).result;
  await h.changeSaved(({prs}) => {
    prs.tabs[2].url = "https://github.example/acme/app/pull/3";
  });
  assert.match((await h.settings("approve-action", {actionId})).error, /changed/);
  assert.equal(savedContexts(h.firefox.storage).prs.tabs.length, 3);
});

test("access without the parked contexts never exposes one", async () => {
  const some = {contextIds: ["open", "prs"]};
  const accesses = {
    "every context": {allContexts: true, notes: true},
    "selected contexts only": some,
    "may change tabs": {...some, write: true},
  };
  for (const [name, scopes] of Object.entries(accesses)) {
    const h = await setupSaved();
    const client = await h.paired(scopes);
    const result = await client.read();
    assert.deepEqual(
      result.map(({id, state}) => [id, state]),
      [["open", "open"]],
      name,
    );
    const direct = await client.call("context.get", {context: "prs"});
    assert.equal(direct.error.code, "forbidden", name);
    const found = (await client.call("tab.search", {query: "acme"})).result.tabs;
    assert.deepEqual(found, [], name);
    assert.doesNotMatch(JSON.stringify(h.host.port.sent), /github\.example|secret\.example/i, name);
  }
  const h = await setupSaved();
  const client = await h.paired({allContexts: true});
  for (const params of [{parked: true}, {includeSaved: true}, {scopes: {parked: true}}]) {
    assert.equal((await client.call("context.list", params)).error.code, "invalid_params");
  }
  assert.deepEqual(
    (await client.read()).map(({id}) => id),
    ["open"],
    "a request cannot widen the access",
  );
  assert.equal((await client.update({allContexts: true, parked: "true"})).ok, false, "not a boolean");
  assert.equal((await h.settings("status")).result.clients[0].scopes.parked, false);
});

test("parked contexts follow the context selection, and saving without them withdraws them", async () => {
  const h = await setupSaved();
  const client = await h.paired({contextIds: ["prs"]});
  assert.deepEqual(await client.read(), []);
  assert.match((await client.update({parked: "yes"})).error, /Invalid tool access/);
  assert.deepEqual(await client.read(), [], "a rejected update leaves the access as it was");

  assert.equal((await client.update({parked: true})).ok, true);
  assert.equal((await h.settings("status")).result.clients[0].scopes.parked, true);
  assert.deepEqual(
    (await client.read()).map(({id}) => id),
    ["prs"],
    "unselected parked contexts stay hidden",
  );
  await client.update({parked: true, allContexts: true});
  assert.deepEqual(
    (await client.read()).map(({id, state}) => [id, state]),
    [
      ["open", "open"],
      ["prs", "parked"],
      ["secret", "parked"],
    ],
    "an open context is listed once, from its window",
  );
  await client.update({allContexts: true});
  assert.deepEqual(
    (await client.read()).map(({id}) => id),
    ["open"],
  );

  await h.settings("revoke-client", {clientId: client.id});
  assert.equal((await client.call("context.list")).error.code, "unauthorized");
});

test("parked tabs follow the note permission", async () => {
  const read = async scopes => {
    const h = await setupSaved();
    return (await (await h.paired({...PRS, ...scopes})).read())[0].tabs[1];
  };
  const plain = await read({});
  assert.equal("note" in plain || "workIssues" in plain, false);
  const full = await read({notes: true});
  assert.equal(full.note, "work#1\nmerged");
  assert.deepEqual(full.workIssues, [1]);
});

test("parked tabs get the same URL, title, and web-only rules as open tabs", async () => {
  const tabs = [
    tab("creds", null, {active: true, url: "https://user:pw@example.com/secret"}),
    tab("page", "creds", {url: "https://example.com/path?q=private#frag", title: "example.com/path?q=private#frag"}),
    tab("local", "page", {url: "file:///home/me/private.txt"}),
    tab("about", "page", {url: "about:preferences"}),
    tab("leaf", "local", {url: "http://example.org/leaf"}),
  ];
  const [parked] = await (await (await setupSaved(tabs)).paired(PRS)).read();
  const [open] = await (await (await setup({tabs})).paired(WORK)).read();
  assert.deepEqual(parked.tabs.map(shown), open.tabs.map(shown));
  assert.deepEqual(
    parked.tabs.map(({id, parentId, title, url}) => [id, parentId, title, url]),
    [
      ["page", null, "https://example.com/path", "https://example.com/path"],
      ["leaf", "page", "leaf", "http://example.org/leaf"],
    ],
  );
});

test("imported tabs without notes or with unusable addresses do not break the reading", async () => {
  const h = await setupSaved();
  const client = await h.paired({...PRS, notes: true});
  const row = (id, fields) => ({
    id,
    parentId: null,
    title: "",
    url: "https://example.com/",
    active: false,
    pinned: false,
    folded: false,
    containerId: null,
    ...fields,
  });
  const imported = await h.request("context.import", {
    name: "Imported",
    tabs: [
      row("untitled", {active: true, url: "https://example.com/doc?token=hidden"}),
      row("labelled", {title: "Page title", label: "My label"}),
      row("broken", {url: "https://"}),
    ],
  });
  await client.update({contextIds: [imported.result.id]});
  const [context] = await client.read();
  assert.deepEqual(
    context.tabs.map(({title, url, note, workIssues}) => [title, url, note, workIssues]),
    [
      ["https://example.com/doc", "https://example.com/doc", "", []],
      ["My label", "https://example.com/", "", []],
    ],
  );
});

test("tab.focus does not open a parked context for a tool that may not read parked ones", async () => {
  const h = await setupSaved();
  const client = await h.paired({contextIds: ["prs"]});
  const windows = h.firefox.windows.size;
  for (const [method, params] of [
    ["tab.focus", {context: "prs", tabId: "pr-1"}],
    ["context.open", {context: "prs"}],
  ]) {
    assert.equal((await client.call(method, params)).error.code, "forbidden", method);
  }
  assert.equal(h.firefox.windows.size, windows);
});
