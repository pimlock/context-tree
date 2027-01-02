// What the scenarios `unload-tab` and `unload-tab-same-id` share: tabs with names, notes, branches, a fold, a group and
// a pin are unloaded, by Unload tab from the sidebar and the palette, and by Chrome itself. Each stays the tab that it
// was: its stable ID, name, note and place in the tree, in its group, and saved once in its context.
//
// Chrome unloads a tab by itself when memory runs low, or with Memory Saver after a while. Here its page
// chrome://discards does it, through the same code (DiscardsDetailsProviderImpl::DiscardById, in
// chrome/browser/ui/webui/discards/discards_ui.cc of Chromium). That page is one of the debugging pages, which are
// turned on at chrome://chrome-urls. Chrome unloads no tab that DevTools is connected to, as the harness is to every
// tab, except with the feature AllowDevtoolsConnectedDiscard.
//
// `launchOptions(replaces)` are for a Chromium that gives an unloaded tab a new ID, or that keeps the ID. DevTools stays
// off the worker, which Chrome would not start again otherwise.
export const launchOptions = replaces => ({
  attachWorker: false,
  args: [
    replaces ? "--disable-features=WebContentsDiscard" : "--enable-features=WebContentsDiscard",
    "--enable-features=AllowDevtoolsConnectedDiscard",
  ],
});

export async function unloadedTabs(ctx, {replaces}) {
  const {assert} = ctx;
  const sidebar = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 820});
  const windowId = await sidebar.evaluate(async () => (await browser.windows.getCurrent()).id);
  const call = (method, params) => ctx.call(sidebar, method, {windowId, ...params});
  const until = async (label, check) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const result = await check();
      if (result) return result;
      await ctx.settle(100);
    }
    throw new Error(`Timed out: ${label}`);
  };
  const label = (key, ...parts) =>
    sidebar.evaluate((name, values) => browser.i18n.getMessage(name, values), key, parts);
  const status = () => ctx.text(sidebar, "#status");

  const ids = {};
  const open = async (name, parent) => {
    ids[name] = (await call("tab.open", {url: ctx.pageUrl(name), active: false, parentId: ids[parent]})).id;
  };
  await call("context.bind", {name: "Work"});
  await open("Pinned");
  await open("Parent");
  await open("Child", "Parent");
  await open("Grand", "Child");
  await open("Folded", "Parent");
  await open("Inside", "Folded");
  await open("Own", "Parent");
  await open("Trip");
  await open("Hotel", "Trip");
  await open("First");
  await open("Second");
  const pages = Object.keys(ids);
  await call("tab.pin", {tabId: ids.Pinned, pinned: true});
  await call("group.create", {tabIds: [ids.Trip], title: "Travel"});
  const named = {Child: "Named child", Own: "Named own", Hotel: "Named hotel"};
  const notes = {
    Pinned: "Pinned note",
    Child: "Child note",
    Folded: "Folded note",
    Own: "Own note",
    Hotel: "Hotel note",
  };
  for (const [name, text] of Object.entries(named)) await call("tab.name.set", {tabId: ids[name], name: text});
  for (const [name, note] of Object.entries(notes)) await call("tab.note.set", {tabId: ids[name], note});
  await call("tab.fold", {tabId: ids.Folded, folded: true});

  const pageOf = url => new URL(url).searchParams.get("title");
  const rows = async () => (await call("tree.get", {appearance: true})).filter(row => row.url.startsWith("http"));
  // What the user sees of each tab, by its page: the tree's row, with the stable ID.
  const state = async () =>
    Object.fromEntries(
      (await rows()).map(row => [
        pageOf(row.url),
        {
          id: row.id,
          title: row.title,
          note: row.note,
          parentId: row.parentId,
          folded: row.folded === true,
          pinned: row.pinned,
          isGrouped: row.groupId !== undefined,
          discarded: row.discarded,
        },
      ]),
    );
  const nativeIds = async () => Object.fromEntries((await rows()).map(row => [pageOf(row.url), row.tabId]));
  // The context as it is saved: its web pages, in order.
  const saved = async () => {
    const [context] = Object.values(await ctx.savedContexts(sidebar));
    return context.tabs
      .filter(tab => tab.url.startsWith("http"))
      .map(tab => ({
        page: pageOf(tab.url),
        id: tab.id,
        label: tab.label ?? null,
        note: tab.note ?? "",
        parentId: tab.parentId ?? null,
        isGrouped: tab.groupId !== undefined && tab.groupId !== null,
      }));
  };
  const isSaved = (tabs, page, key, value) => tabs.find(tab => tab.page === page)?.[key] === value;

  await until("every page has loaded", async () => {
    const shown = await state();
    return pages.every(name => shown[name] && !shown[name].title.includes("127.0.0.1"));
  });
  const savedBefore = await until("an auto-save has the tabs as they are", async () => {
    const tabs = await saved();
    const isWhole = tabs.length === pages.length && isSaved(tabs, "Hotel", "isGrouped", true);
    return (
      isWhole && isSaved(tabs, "Hotel", "note", "Hotel note") && isSaved(tabs, "Inside", "parentId", ids.Folded) && tabs
    );
  });
  const expected = await state();
  const before = await nativeIds();
  assert.deepEqual(
    pages.map(name => expected[name].id),
    Object.values(ids),
  );
  assert.deepEqual(
    [expected.Child.title, expected.Child.note, expected.Child.parentId, expected.Grand.parentId],
    ["Named child", "Child note", ids.Parent, ids.Child],
  );
  assert.deepEqual([expected.Folded.folded, expected.Hotel.isGrouped, expected.Pinned.pinned], [true, true, true]);
  await ctx.refocus(sidebar);
  await ctx.shot(sidebar, "loaded");

  // Every tab is what it was, and `unloaded` are the ones that are not loaded. Their native IDs are new, or the same.
  const unloaded = new Set();
  const check = async (step, ...names) => {
    for (const name of names) {
      unloaded.add(name);
      expected[name] = {...expected[name], discarded: true};
    }
    await until(`${step}: ${names} unloaded`, async () => {
      const shown = await state();
      return names.every(name => shown[name]?.discarded);
    });
    assert.deepEqual(await state(), expected, step);
    const now = await nativeIds();
    const changed = pages.filter(name => now[name] !== before[name]);
    assert.deepEqual(changed, replaces ? pages.filter(name => unloaded.has(name)) : [], `${step}: the native IDs`);
    ctx.log(step, names.map(name => `${name}: ${before[name]} -> ${now[name]}`).join(", "));
  };

  const menu = async (name, text) => {
    await ctx.refocus(sidebar);
    const row = `#tree [data-tab-id="${ids[name]}"] > .row, #pinned [data-tab-id="${ids[name]}"]`;
    await sidebar.waitForSelector(row);
    await ctx.contextMenu(sidebar, row);
    await sidebar.waitForSelector("#tab-menu:not([hidden])");
    for (const item of await sidebar.$$("#tab-menu [role=menuitem]")) {
      if ((await item.evaluate(node => node.textContent.trim())) === text) return item.click();
    }
    throw new Error(`The menu of ${name} has no ${text}`);
  };
  const unloadTab = await label("menuUnloadTab");
  const oneUnloaded = await label("sidebarUnloadedTabs_one", "1");

  // The sidebar's menu: a child tab with a name, a note and a child of its own.
  await menu("Child", unloadTab);
  await check("a child tab, from the sidebar", "Child");
  assert.equal(await status(), oneUnloaded);
  await sidebar.waitForSelector(`#tree [data-tab-id="${ids.Child}"] .unloaded-icon`);
  await ctx.shot(sidebar, "child-unloaded");

  // A folded branch: its tab is unloaded, and the branch stays folded under it.
  await menu("Folded", unloadTab);
  await check("a folded branch, from the sidebar", "Folded");
  assert.equal(await status(), oneUnloaded);

  // A pinned tab.
  await menu("Pinned", unloadTab);
  await check("a pinned tab, from the sidebar", "Pinned");
  assert.equal(await status(), oneUnloaded);

  // Two tabs at once.
  const row = name => `#tree [data-tab-id="${ids[name]}"] > .row`;
  await sidebar.click("#select-mode");
  await sidebar.click(`${row("First")} .tab`);
  await sidebar.click(`${row("Second")} .tab`);
  await menu("Second", await label("menuUnloadSelected"));
  await check("two tabs at once, from the sidebar", "First", "Second");
  assert.equal(await status(), await label("sidebarUnloadedTabs_other", "2"));
  await sidebar.click("#select-mode");

  // The palette, with the keyboard: a tab in a group.
  const opened = ctx.browser.waitForTarget(target => target.url() === ctx.url("contexts.html#commands"));
  ctx.xkey("alt+k");
  const palette = await (await opened).asPage();
  await ctx.paletteLoaded(palette);
  await palette.keyboard.type("#named hotel");
  await until("the palette has found the tab", async () =>
    (await ctx.text(palette, "#results [aria-selected=true] .label").catch(() => "")).includes("Named hotel"),
  );
  await palette.keyboard.press("ArrowRight");
  await palette.waitForFunction(() => document.body.dataset.step === "actions");
  await palette.keyboard.type(unloadTab);
  await until("the palette offers Unload tab", async () =>
    (await ctx.text(palette, "#results [aria-selected=true] .label").catch(() => "")).includes(unloadTab),
  );
  await ctx.settle();
  ctx.screen("palette-unload-tab");
  await palette.keyboard.press("Enter").catch(() => {});
  await check("a tab in a group, from the palette", "Hotel");

  // Chrome itself. `>>>` also finds what is inside the components of Chrome's pages.
  const chromePage = async url => {
    const page = await ctx.browser.newPage();
    await page.goto(url, {waitUntil: "load"});
    return page;
  };
  const withText = async (page, selector, text) => {
    for (const element of await page.$$(`>>> ${selector}`)) {
      if ((await element.evaluate(node => node.textContent)).includes(text)) return element;
    }
    return null;
  };
  const urls = await chromePage("chrome://chrome-urls");
  const turnOn = await until("chrome://chrome-urls has its button", () =>
    withText(urls, "cr-button", "Enable internal debugging pages"),
  );
  await turnOn.click();
  await until("Chrome's debugging pages are on", () => withText(urls, "cr-button", "Disable internal debugging pages"));
  await urls.close();
  const discards = await chromePage("chrome://discards");
  const listed = await until("chrome://discards lists the tab", () => withText(discards, "tr", ctx.pageUrl("Own")));
  ctx.log("chrome://discards", (await listed.evaluate(node => node.textContent)).replace(/\s+/g, " ").trim());
  const links = await listed.$$("[is=action-link]");
  const urgent = [];
  for (const link of links)
    if ((await link.evaluate(node => node.textContent)).includes("Urgent Discard")) urgent.push(link);
  assert.equal(urgent.length, 1, "the row has Urgent Discard");
  await urgent[0].click();
  await check("a child tab, by Chrome itself", "Own");
  await discards.close();

  // What is written for a tab afterwards is the tab's too, also for a worker that starts anew.
  await call("tab.name.set", {tabId: ids.Child, name: "Renamed child"});
  await call("tab.note.set", {tabId: ids.Own, note: "Own note, edited"});
  expected.Child = {...expected.Child, title: "Renamed child"};
  expected.Own = {...expected.Own, note: "Own note, edited"};
  assert.deepEqual(await state(), expected, "a name and a note, given afterwards");
  await ctx.stopServiceWorker(sidebar);
  assert.deepEqual(await state(), expected, "after Chrome stopped the worker");

  // The context has each tab once, as it had it.
  const savedNow = await until("an auto-save has the new name and note", async () => {
    const tabs = await saved();
    return isSaved(tabs, "Child", "label", "Renamed child") && isSaved(tabs, "Own", "note", "Own note, edited") && tabs;
  });
  const edited = {Child: {label: "Renamed child"}, Own: {note: "Own note, edited"}};
  assert.deepEqual(
    savedNow,
    savedBefore.map(tab => ({...tab, ...edited[tab.page]})),
  );

  // Nothing closed, and no value is left behind for an ID that is gone.
  const closed = (await call("tab.closed.list")).map(tab => tab.title);
  assert.deepEqual(
    closed.filter(title => pages.includes(title)),
    [],
    `the closed tabs are ${closed}`,
  );
  const leftBehind = await sidebar.evaluate(async () => {
    const openIds = new Set((await globalThis.chrome.tabs.query({})).map(tab => tab.id));
    const names = Object.keys(await globalThis.chrome.storage.session.get(null));
    return names.filter(name => {
      const [, id] = /^ct\.session\.tab\.(\d+)\./.exec(name) ?? [];
      return id && !openIds.has(Number(id));
    });
  });
  assert.deepEqual(leftBehind, []);
  await ctx.refocus(sidebar);
  await ctx.shot(sidebar, "unloaded");

  // Selected, the tab loads again and is still the same one.
  await sidebar.click(`${row("Child")} .tab`);
  await until("the child tab has loaded again", async () => (await state()).Child.discarded === false);
  expected.Child = {...expected.Child, discarded: false};
  await sidebar.evaluate(async () => {
    const own = await browser.tabs.getCurrent();
    await browser.tabs.update(own.id, {active: true});
  });
  assert.deepEqual(await state(), expected, "after the tab loaded again");
  assert.deepEqual(ctx.consoleErrors, []);
}
