// While the context store can't give the saved contexts (extension/context-store.js), the sidebar and the palette say so
// in their notice, above the open tabs and above the results. The sidebar still lists the window's tabs and does not
// call the window unnamed, and the palette lists its commands and does not say that nothing matches (#556). Both are back
// by themselves once the contexts are read, with what was typed in them.
//
// The store reads the contexts once, when the background starts. So the scenario stores an index with a schema that this
// version does not know, as a newer version would, and starts the extension again: every request for saved contexts is
// then refused with contextsNewer. Then the browser's storage fails for the background, as with a full disk: the next try
// of the store is refused with contextsNotRead. In the end the storage works and the index is as it was.
const ID = "context-tree@pimlock.github.io";
const INDEX = "contextIndex.v1";
const STORAGE_FAILURE = "The disk is full, says this scenario";

export default async function contextsNotRead(ctx) {
  const {assert, log} = ctx;
  const until = async (what, check, seconds = 10) => {
    const started = Date.now();
    let last;
    while (Date.now() - started < seconds * 1000) {
      last = await check().catch(error => `failed: ${error.message}`);
      if (last === true) return Date.now() - started;
      await ctx.settle(100);
    }
    throw new Error(`Timed out after ${seconds} s: ${what} (${JSON.stringify(last)})`);
  };

  // A named window with two pages, and a parked context.
  await ctx.openTab(ctx.pageUrl("Lisbon flights"));
  await ctx.openTab(ctx.pageUrl("Lisbon hotels"));
  const setup = await ctx.openExtensionPage("options.html");
  const windowId = await setup.evaluate(async () => (await browser.windows.getCurrent()).id);
  await ctx.call(setup, "context.bind", {windowId, name: "Lisbon in May"});
  const parked = await setup.evaluate(
    async url => (await browser.windows.create({url})).id,
    ctx.pageUrl("Flat to rent"),
  );
  await until("the other window has its page", () =>
    setup.evaluate(
      async id => (await browser.tabs.query({windowId: id})).every(tab => tab.status === "complete"),
      parked,
    ),
  );
  await ctx.call(setup, "context.park", {windowId: parked, name: "Flat hunt"});
  await ctx.refocus(setup);
  assert.deepEqual(
    Object.values(await ctx.savedContexts(setup))
      .map(context => context.name)
      .sort(),
    ["Flat hunt", "Lisbon in May"],
  );

  const setSchema = (page, schema) =>
    page.evaluate(
      async (key, value) => {
        const {[key]: index} = await browser.storage.local.get(key);
        await browser.storage.local.set({[key]: {...index, schema: value}});
      },
      INDEX,
      schema,
    );
  // Starts the extension again, as an update or a start of Firefox does. Its pages close.
  const restartExtension = () =>
    ctx.inFirefox(`(async () => {
      const {AddonManager} = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
      const addon = await AddonManager.getAddonByID(${JSON.stringify(ID)});
      await addon.reload();
      return 1;
    })()`);
  await setSchema(setup, 2);
  await restartExtension();
  // The new background answers before the pages under test open, as it does when Firefox starts.
  const helper = await ctx.openExtensionPage("analytics.html");
  await until("the extension runs again", async () => {
    const reply = await helper.evaluate(() => browser.runtime.sendMessage({v: 1, method: "error.list"}));
    return reply?.ok === true;
  });

  const sidebar = await ctx.openExtensionPage("sidebar.html", {width: 300, height: 640});
  const message = (key, ...args) => sidebar.evaluate(`t(${[key, ...args].map(arg => JSON.stringify(arg)).join(", ")})`);
  const texts = {
    newer: await message("error_contextsNewer"),
    notRead: await message("error_contextsNotRead"),
    unnamed: await message("sidebarUnnamedWindow"),
    noMatches: await message("paletteNoMatches"),
    nameWindow: await message("paletteNameWindow"),
    newTab: await message("commandNewTab"),
    contextName: await message("paletteContextName"),
    renameContext: await message("sidebarRenameContext"),
  };
  const notice = page => page.evaluate(() => document.getElementById("page-notice").innerText.trim());
  const sidebarState = () =>
    sidebar.evaluate(() => ({
      notice: document.getElementById("page-notice").innerText.trim(),
      role: document.getElementById("page-notice").getAttribute("role"),
      // What the header says, top down, without the "/" of the search field.
      header: document.getElementById("sidebar-header").innerText.replace(/\n\/$/, "").trim(),
      name: document.getElementById("context-name").hidden ? null : document.getElementById("context-name").textContent,
      rows: [...document.querySelectorAll("#tree [role=treeitem] .tab-title")].map(row => row.textContent),
      off: ["rename", "context-note", "park"].map(id => document.getElementById(id).disabled),
      // What the pencil is called, for a screen reader and in its tooltip.
      pencil: [document.getElementById("rename").getAttribute("aria-label"), document.getElementById("rename").title],
      status: document.getElementById("status").textContent,
      filter: document.getElementById("filter").value,
    }));

  // ---- The sidebar, with contexts of a newer version.
  await until("the sidebar says that the contexts can't be read", async () => (await notice(sidebar)) === texts.newer);
  const lisbon = ["Lisbon flights", "Lisbon hotels"];
  const lists = rows => lisbon.every(title => rows.includes(title));
  await until("the sidebar lists the open tabs", async () => lists((await sidebarState()).rows));
  let state = await sidebarState();
  log("sidebar, contexts of a newer version", state);
  assert.equal(state.role, "status");
  assert.equal(state.header, texts.newer, "the notice is all that the header says");
  assert.equal(state.name, null);
  assert.ok(!(await ctx.text(sidebar)).includes(texts.unnamed), "nothing calls the window unnamed");
  assert.deepEqual(state.off, [true, true, true]);
  assert.deepEqual(state.pencil, [texts.contextName, texts.contextName], "nor does the pencil say to name this window");
  assert.equal(state.status, "");
  const inNotice = page => page.evaluate(() => document.getElementById("page-notice").contains(document.activeElement));
  assert.equal(await inNotice(sidebar), false, "the notice took no focus");
  await ctx.shot(sidebar, "sidebar-newer");

  // The keyboard goes through the header as before, without stopping at the buttons that are off.
  await sidebar.focus("#filter");
  const trail = await ctx.tab(sidebar, {times: 3});
  log("Tab from the search", trail);
  assert.match(trail[0], /#select-mode/);
  assert.match(trail[1], /#open-commands/);
  assert.ok(!trail.includes("body"));
  // The search needs no saved contexts.
  await sidebar.focus("#filter");
  await sidebar.keyboard.type("hotel");
  await until("the search finds the tab", async () => {
    const rows = (await sidebarState()).rows;
    return rows.length === 1 && rows[0] === "Lisbon hotels";
  });
  // An IME that is still composing must not open the first result.
  const active = () =>
    sidebar.evaluate(async () => (await browser.tabs.query({active: true, currentWindow: true}))[0].title);
  const before = await active();
  await sidebar.evaluate(() => {
    const event = new KeyboardEvent("keydown", {key: "Enter", isComposing: true, bubbles: true, cancelable: true});
    document.getElementById("filter").dispatchEvent(event);
  });
  await ctx.settle(300);
  assert.equal(await active(), before);
  await ctx.shot(sidebar, "sidebar-newer-search");

  // ---- The palette.
  const palette = await ctx.openExtensionPage("contexts.html", {width: 900, height: 600});
  await ctx.paletteLoaded(palette);
  const paletteState = () =>
    palette.evaluate(() => ({
      notice: document.getElementById("page-notice").innerText.trim(),
      role: document.getElementById("page-notice").getAttribute("role"),
      empty: [...document.querySelectorAll("#results .empty")].map(row => row.textContent),
      labels: [...document.querySelectorAll("#results [role=option] .label")].map(row => row.textContent),
      status: document.getElementById("status").textContent,
      search: document.getElementById("search").value,
      scope: document.querySelector("#scopes [aria-selected=true]").id,
    }));
  await until("the palette says that the contexts can't be read", async () => (await notice(palette)) === texts.newer);
  state = await paletteState();
  log("palette, contexts of a newer version", state);
  assert.deepEqual([state.role, state.empty, state.labels, state.status], ["status", [], [], ""]);
  assert.match(await ctx.focused(palette), /^input#search/, "the focus is where the palette puts it when it opens");
  await ctx.shot(palette, "palette-newer");
  await palette.keyboard.type("flat");
  await ctx.settle();
  state = await paletteState();
  assert.deepEqual([state.empty, state.labels], [[], []], "a search for a context does not say that nothing matches");
  await ctx.shot(palette, "palette-newer-search");

  // The commands need no saved contexts, but for those of a window that is known to have no name.
  for (let i = 0; i < 4; i++) await palette.keyboard.press("Backspace");
  await palette.keyboard.type(">");
  await until("the palette lists commands", async () => (await paletteState()).labels.includes(texts.newTab));
  state = await paletteState();
  assert.equal(state.scope, "scope-commands");
  assert.ok(!state.labels.includes(texts.nameWindow), "no command to name a window that may have a name");
  await palette.keyboard.press("ArrowDown");
  assert.match(await ctx.focused(palette), /^input#search/, "the arrows move in the list from the search field");
  await ctx.shot(palette, "palette-newer-commands");
  await palette.keyboard.type("nothing like this");
  await until("a search of the commands that finds nothing says so", async () => {
    const {empty} = await paletteState();
    return empty.length === 1 && empty[0] === texts.noMatches;
  });
  // Back to the contexts, with a search that a context will match.
  await palette.keyboard.press("Escape");
  await palette.keyboard.press("Backspace");
  await palette.keyboard.type("@flat");
  await until("the palette searches the contexts", async () => {
    const {scope, search} = await paletteState();
    return scope === "scope-contexts" && search === "flat";
  });

  // ---- The browser's storage fails: the words change by themselves.
  // The error that the store reports for a failed start, once.
  ctx.expectErrors(`[background script] Context Tree: start: read the saved contexts: Error: ${STORAGE_FAILURE}`);
  await sidebar.evaluate(
    async (failure, index) => {
      const background = await browser.runtime.getBackgroundPage();
      const {local} = background.browser.storage;
      background.realStorageGet = local.get;
      // Only the read that the store starts with fails, so nothing else of the background reports an error.
      local.get = keys =>
        [keys].flat().includes(index)
          ? Promise.reject(new background.Error(failure))
          : background.realStorageGet.call(local, keys);
    },
    STORAGE_FAILURE,
    INDEX,
  );
  for (const [name, page] of Object.entries({sidebar, palette})) {
    const took = await until(
      `the ${name} says that the storage failed`,
      async () => (await notice(page)) === texts.notRead,
      25,
    );
    log(`${name}: other words after ms`, took);
  }
  state = await sidebarState();
  assert.equal(state.header, texts.notRead);
  assert.equal(state.filter, "hotel");
  assert.equal((await paletteState()).search, "flat");

  for (const [name, page] of Object.entries({sidebar, palette})) {
    await ctx.refocus(page);
    for (const scheme of ["light", "dark"]) {
      await ctx.colorScheme(page, scheme);
      await ctx.shot(page, `${name}-not-read-${scheme}`);
    }
  }

  // A refused action says so in the status line, as every action does. The search has one row: the tab to close.
  await ctx.refocus(sidebar);
  await sidebar.hover("#tree [role=treeitem]");
  await sidebar.click("#tree [role=treeitem] .close-tab");
  await until(
    "closing a tab is refused in the status line",
    async () => (await sidebarState()).status === texts.notRead,
  );
  assert.deepEqual((await sidebarState()).rows, ["Lisbon hotels"], "no tab closed");
  await sidebar.click("#clear-filter");
  await until("all tabs are listed again", async () => lists((await sidebarState()).rows));
  // A tab that Firefox itself closes, as its own tab bar and its key do, leaves the list all the same.
  const helperTitle = await helper.title();
  assert.ok((await sidebarState()).rows.includes(helperTitle), helperTitle);
  await helper.close();
  await until("the closed tab left the list", async () => !(await sidebarState()).rows.includes(helperTitle));
  await sidebar.focus("#filter");
  await sidebar.keyboard.type("lisbon");
  await until("the search finds both tabs", async () => (await sidebarState()).rows.join() === lisbon.join());

  // ---- The storage works again and the index is as it was: both pages are back by themselves.
  await sidebar.evaluate(async () => {
    const background = await browser.runtime.getBackgroundPage();
    background.browser.storage.local.get = background.realStorageGet;
  });
  await setSchema(sidebar, 1);
  const restored = Date.now();
  await until(
    "the sidebar has the window's name again",
    async () => (await sidebarState()).name === "Lisbon in May",
    30,
  );
  log("sidebar: back after ms", Date.now() - restored);
  await until(
    "the palette lists the context again",
    async () => (await paletteState()).labels.includes("Flat hunt"),
    30,
  );
  log("palette: back after ms", Date.now() - restored);

  state = await sidebarState();
  log("sidebar, back", state);
  assert.deepEqual([state.notice, state.status], ["", ""], "nothing is left of the refusal");
  assert.deepEqual(state.off, [false, false, false]);
  assert.deepEqual(state.pencil, [texts.renameContext, texts.renameContext]);
  assert.equal(state.filter, "lisbon", "the search stays");
  assert.deepEqual(state.rows, lisbon);
  await ctx.refocus(sidebar);
  await ctx.shot(sidebar, "sidebar-back");

  state = await paletteState();
  log("palette, back", state);
  assert.deepEqual([state.notice, state.status, state.empty], ["", "", []]);
  assert.deepEqual([state.search, state.scope, state.labels], ["flat", "scope-contexts", ["Flat hunt"]]);
  await ctx.refocus(palette);
  await ctx.shot(palette, "palette-back");

  // What works again: the window gets another name.
  await ctx.refocus(sidebar);
  await sidebar.click("#rename");
  assert.match(await ctx.focused(sidebar), /^input#name/);
  await sidebar.keyboard.type("Lisbon in June");
  await sidebar.keyboard.press("Enter");
  await until("the new name is saved", async () => {
    const saved = await ctx.savedContexts(sidebar);
    return Object.values(saved).some(context => context.name === "Lisbon in June");
  });
}
