// A tool that may read one context proposes a new one with tabs in it, over the real context-tree binary (#26). The card
// shows the name and the tabs, nothing changes before the approval, and the new context is saved without a window. A name
// in use is refused at once, and a batch that fails leaves no empty context. Works with --locale pl too.
const NAME = 'AI "research"'; // Quotes must not end the name on the card.

export default async function createContext(ctx) {
  const {assert, log} = ctx;
  const settings = await ctx.openExtensionPage("options.html#tools", {width: 420, height: 900});
  const message = (key, ...args) =>
    settings.evaluate(`t(${[key, ...args].map(arg => JSON.stringify(arg)).join(", ")})`);
  const until = (check, ...args) => settings.waitForFunction(check, {polling: 100, timeout: 60000}, ...args);
  const list = () => ctx.call(settings, "context.list");
  const names = async () => (await list()).map(({name}) => name);
  const windowId = await settings.evaluate(
    async urls => {
      const win = await browser.windows.create({url: urls[0]});
      for (const url of urls.slice(1)) await browser.tabs.create({windowId: win.id, url, active: false});
      return win.id;
    },
    ["Agents", "Transformers", "Shopping", "Recipes"].map(title => ctx.pageUrl(title)),
  );
  await until(async id => (await browser.tabs.query({windowId: id})).every(tab => tab.status === "complete"), windowId);
  const inbox = await ctx.call(settings, "context.bind", {windowId, name: "Inbox"});
  await ctx.call(settings, "context.import", {
    name: "Taxes",
    tabs: [
      {
        id: "1",
        parentId: null,
        title: "Form",
        url: ctx.pageUrl("Form"),
        active: true,
        pinned: false,
        folded: false,
        containerId: null,
      },
    ],
  });
  await ctx.refocus(settings);

  // Pairing: only one context, and its notes.
  await until(async () => (await browser.runtime.sendMessage({bridge: "connect"})).ok);
  assert.equal((await ctx.bridge("pair", "--write", "--no-wait", "--name", "Tidy agent")).status, 0);
  const pairing = "#client-pairings .client-card";
  await settings.waitForSelector(pairing);
  await settings.click(`${pairing} input[value="${inbox.id}"]`);
  for (const number of [2, 3]) await settings.click(`${pairing} .client-scopes > label:nth-of-type(${number}) input`);
  await settings.click(`${pairing} .actions button.primary`);
  await ctx.answerFirefox(true);
  await until(selector => !document.querySelector(selector), pairing);

  const apply = (operations, ...args) =>
    ctx.bridgeWithInput(JSON.stringify(operations), "apply", "-", "--reason", "Sort the inbox", ...args);
  const read = async (...args) => JSON.parse((await ctx.bridge(...args, "--json")).stdout);
  const {tabs} = await read("context", "Inbox");
  const id = title => tabs.find(tab => tab.title === title).id;
  const move = (...titles) => ({type: "move", source: "Inbox", destination: NAME, tabIds: titles.map(id)});

  // Refused at once.
  for (const [operations, reason] of [
    [[{type: "create", name: "inbox"}], /“inbox” is already in use/],
    // The tool may not read this one. The two would look the same in every list.
    [[{type: "create", name: "Taxes\u200b"}], /“Taxes” is already in use/],
    [[move("Agents")], /add a create operation before the move/],
  ]) {
    const refused = await apply(operations);
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stderr, reason);
  }

  const card = "#action-queue .action-card";
  const propose = async operations => {
    const reply = await apply(operations, "--json");
    assert.equal(reply.status, 4, reply.stdout + reply.stderr);
    await settings.waitForSelector(card);
    return JSON.parse(reply.stdout).actionId;
  };
  const show = async name => {
    await settings.$eval(card, item => item.scrollIntoView());
    await ctx.settle(200);
    const fits = await settings.evaluate(() => {
      const {scrollWidth, clientWidth} = document.documentElement;
      return scrollWidth <= clientWidth;
    });
    assert.equal(fits, true, `${name}: nothing scrolls sideways`);
    await ctx.shot(settings, name);
  };
  const batch = await propose([
    {type: "create", name: NAME, note: "Papers to read"},
    move("Agents", "Transformers"),
    {type: "create", name: "Someday"},
  ]);
  const summaries = await settings.$$eval(`${card} summary`, items => items.map(item => item.textContent));
  log("card", summaries);
  assert.equal(summaries[0], `1. ${await message("actionStepCreate", NAME)}`);
  assert.equal(await settings.$eval(`${card} summary bdi`, name => name.textContent), NAME, "the whole name is marked");
  const first = await settings.$eval(`${card} details`, item => item.textContent);
  assert.ok(first.includes(await message("actionCreateAccess")) && first.includes("Papers to read"), first);
  assert.equal(await settings.$$eval(`${card} .action-tab`, rows => rows.length), 2);
  assert.deepEqual(await names(), ["Inbox", "Taxes"], "nothing is created before the approval");
  await show("card-420");
  await ctx.colorScheme(settings, "light");
  await show("card-420-light");
  await ctx.colorScheme(settings, "dark");
  await settings.evaluate(async () => browser.tabs.setZoom((await browser.tabs.getCurrent()).id, 2));
  await show("card-420-zoom-200");
  await settings.evaluate(async () => browser.tabs.setZoom((await browser.tabs.getCurrent()).id, 1));

  const approve = async () => {
    await ctx.refocus(settings);
    await settings.evaluate(() => (document.querySelector("#action-status").textContent = ""));
    await settings.focus(`${card} .actions button.primary`);
    await settings.keyboard.press("Enter");
    await until(() => document.querySelector("#action-status").textContent);
    return ctx.text(settings, "#action-status");
  };
  assert.equal(await approve(), await message("actionRan"));
  const done = await ctx.bridge("wait", batch);
  log("done", done.stdout);
  assert.match(done.stdout, /Created “AI "research"”; Moved 2 tabs from “Inbox” to “AI "research"”; Created “Someday”/);
  const made = (await list()).find(({name}) => name === NAME);
  assert.deepEqual([made.windowId, made.tabs, made.note], [null, 2, "Papers to read"]);
  assert.deepEqual(
    (await read("contexts")).contexts.map(({name, tabCount}) => [name, tabCount]),
    [
      ["Inbox", 2],
      [NAME, 2],
      ["Someday", 0],
    ],
    "the tool sees what it created, and not the context that the user didn't choose",
  );

  // A batch that fails on the way: the tab closes when its new context is there.
  const failing = await propose([
    {type: "create", name: "Unused"},
    {type: "move", source: "Inbox", destination: "Unused", tabIds: [id("Shopping")]},
  ]);
  await settings.evaluate(async key => {
    const shopping = (await browser.tabs.query({windowId: key})).find(tab => tab.title === "Shopping");
    browser.storage.onChanged.addListener(function close(changes) {
      if (!Object.values(changes["contexts.v1"]?.newValue ?? {}).some(({name}) => name === "Unused")) return;
      browser.storage.onChanged.removeListener(close);
      browser.tabs.remove(shopping.id);
    });
  }, windowId);
  await approve();
  const failed = await ctx.bridge("wait", failing);
  log("failed", failed.stdout);
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /after 1 of 2 steps.*Created “Unused”, and removed it again/);
  assert.ok(!(await names()).includes("Unused"), "no empty context stays");

  // The tool's own switch, and the level that doesn't ask.
  const ask = await settings.waitForSelector("#client-list details summary");
  await ask.click();
  const label = await message("actionCapabilityCreate");
  const labels = await settings.$$eval("#client-list label.check", rows => rows.map(row => row.textContent));
  assert.ok(labels.includes(label), labels.join());
  await settings.$eval("#client-list", item => item.scrollIntoView());
  await ctx.shot(settings, "tool-access-420");
  await settings.$eval("#action-status", item => item.scrollIntoView({block: "center"}));
  await ctx.shot(settings, "failed-420");

  // Don't ask leaves only creating contexts to tick.
  await settings.click("#client-list .segmented button:last-child");
  await until(() => document.querySelector("#client-list .segmented button:last-child").ariaPressed === "true");
  const still = await message("clientStillAsksToCreate");
  await until(text => document.querySelector("#client-list .level-note")?.textContent === text, still);
  assert.equal(await ctx.text(settings, "#client-list .warning"), await message("clientAutoWarning"));
  await settings.$eval("#client-list", item => item.scrollIntoView());
  await ctx.shot(settings, "does-not-ask-420");
  await ctx.colorScheme(settings, "light");
  await ctx.shot(settings, "does-not-ask-420-light");
  await ctx.colorScheme(settings, "dark");
  await settings.evaluate(async () => browser.tabs.setZoom((await browser.tabs.getCurrent()).id, 2));
  await settings.evaluate(() => (document.querySelector("#action-status").textContent = ""));
  await settings.$eval("#client-list .warning", item => item.scrollIntoView());
  await ctx.shot(settings, "does-not-ask-420-zoom-200");
  await settings.evaluate(async () => browser.tabs.setZoom((await browser.tabs.getCurrent()).id, 1));
  const asked = await apply([{type: "create", name: "Later"}], "--json");
  assert.equal(asked.status, 4, "creating still asks");
  await settings.waitForSelector(card);
  assert.ok((await ctx.text(settings, card)).includes(await message("actionCreateAccessUnasked")));
  await show("card-unasked-420");
  await until(selector => !document.querySelector(selector).disabled, `${card} .actions button:not(.primary)`);
  await settings.click(`${card} .actions button:not(.primary)`);
  await until(selector => !document.querySelector(selector), card);

  const events = await ctx.openExtensionPage("events.html", {width: 720, height: 600});
  await events.waitForSelector(".event");
  await events.click(".event:last-child summary");
  await ctx.shot(events, "event-log");
  const operations = await events.$$eval(".event:last-child .event-operations li", rows =>
    rows.map(row => row.textContent),
  );
  assert.equal(operations[0], await message("eventsCreate", NAME));

  // A name that looks like another one is refused with the reason. The context's own name is not, also when there are two
  // that look the same: up to 0.32.1 only the case was compared, so the pair is written as it was stored then.
  const plans = await settings.evaluate(async url => (await browser.windows.create({url})).id, ctx.pageUrl("Plans"));
  const {id: q1} = await ctx.call(settings, "context.bind", {windowId: plans, name: "Q1"});
  const sidebar = await ctx.openExtensionPage("sidebar.html", {width: 200, height: 500});
  const reason = await message("nameLooksUsed", ["Someday\u200b", "Someday"]);
  await sidebar.evaluate(`windowId = ${plans}`);
  await sidebar.evaluate("render()");
  await sidebar.waitForFunction(() => document.querySelector("#context-name").textContent === "Q1");
  const typeName = async name => {
    await sidebar.click("#rename");
    await sidebar.$eval(
      "#name",
      (field, value) => {
        field.value = value;
        field.dispatchEvent(new Event("input", {bubbles: true}));
      },
      name,
    );
    await sidebar.focus("#name");
    await sidebar.keyboard.press("Enter");
    await sidebar.waitForFunction(() => document.querySelector("#status").textContent);
    return sidebar.$eval("#status", item => item.textContent);
  };
  assert.equal(await typeName("Someday\u200b"), reason);
  await ctx.shot(sidebar, "looks-the-same-200");
  await sidebar.keyboard.press("Escape");
  await settings.evaluate(async someday => {
    const {"contexts.v1": items} = await browser.storage.local.get("contexts.v1");
    Object.values(items).find(({name}) => name === someday).name = "Q①";
    await browser.storage.local.set({"contexts.v1": items});
  }, "Someday");
  await sidebar.waitForFunction("moveTargets.some(({name}) => name === 'Q①')");
  assert.equal(await typeName("Q1"), await message("sidebarSaved", "Q1"));
  await sidebar.click("#park");
  await sidebar.waitForSelector("#park-dialog[open]");
  await sidebar.click("#park-dialog button[value=park]");
  for (let wait = 0; wait < 100 && (await list()).find(({id}) => id === q1).windowId !== null; wait++)
    await ctx.settle(100);
  assert.equal((await list()).find(({id}) => id === q1).windowId, null, "Q1 is parked although Q① looks the same");

  // The new context opens like any other.
  await ctx.call(settings, "context.open", {contextId: made.id});
  assert.equal((await list()).find(({name}) => name === NAME).tabs, 2);
  assert.deepEqual(ctx.consoleErrors, []);
}
