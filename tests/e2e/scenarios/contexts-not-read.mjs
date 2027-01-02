// While the context store can't give the saved contexts (extension/context-store.js), the sidebar and the palette say so
// in their notice, above the open tabs and above the results. The sidebar still lists the window's tabs and does not
// call the window unnamed, and the palette lists its commands and does not say that nothing matches (#556). Both are back
// by themselves once the contexts are read, with what was typed in them.
//
// What is about open tabs alone goes on meanwhile (#583): tabs close from the sidebar and from the palette, the palette
// lists the open tabs of every window and runs its commands for the current tab, and nothing offers a move to another
// context. The Archive page and Settings say the same where their content would be. After the return the context has
// every tab that the user had saved in it, also those that closed meanwhile, and the tab that opened meanwhile.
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

  // A named window with its pages, and a parked context. The Porto pages close while the store refuses, each in
  // another way. The museum opens after the window got its name, so only an auto-save has it saved.
  const PORTO = ["Porto food", "Porto map", "Porto beach", "Porto ferry"];
  await ctx.openTab(ctx.pageUrl("Lisbon flights"));
  await ctx.openTab(ctx.pageUrl("Lisbon hotels"));
  for (const title of PORTO) await ctx.openTab(ctx.pageUrl(title));
  const setup = await ctx.openExtensionPage("options.html");
  const windowId = await setup.evaluate(async () => (await browser.windows.getCurrent()).id);
  await ctx.call(setup, "context.bind", {windowId, name: "Lisbon in May"});
  await ctx.openTab(ctx.pageUrl("Porto museum"));
  const savedTitles = async page =>
    Object.values(await ctx.savedContexts(page))
      .find(context => context.name.startsWith("Lisbon in"))
      .tabs.map(tab => [tab.title, tab.autoSaved === true]);
  await until("an auto-save has the museum", async () =>
    (await savedTitles(setup)).some(([title, auto]) => title === "Porto museum" && auto),
  );
  await ctx.refocus(setup);
  // A second window, without a name.
  const madrid = await setup.evaluate(
    async url => (await browser.windows.create({url})).id,
    ctx.pageUrl("Madrid plan"),
  );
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
  const savedBefore = await savedTitles(setup);
  log("saved before the store refuses", savedBefore);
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
    currentWindow: await message("paletteCurrentWindow"),
    otherWindow: await message("paletteOtherWindow"),
    closeTab: await message("menuCloseTab"),
    moveTab: await message("menuMoveTab"),
    moveCommand: await message("commandMoveCurrent"),
    pinTab: await message("menuPinTab"),
    unpinTab: await message("menuUnpinTab"),
    newTabBelow: await message("menuNewTabBelow"),
    appliesToActive: await message("paletteAppliesToActive"),
    moveTo: await message("sidebarMoveTo"),
    archiveEmpty: await message("archiveEmpty"),
    loading: await message("loading"),
    welcomeNav: await message("welcomeNav"),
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
  await sidebar.click("#clear-filter");
  await until("all tabs are listed again", async () => (await sidebarState()).rows.includes("Porto map"));

  // ---- Closing tabs from the sidebar, with contexts of a newer version (#583).
  const open = async () => (await ctx.call(sidebar, "tree.get", {windowId})).map(tab => tab.title);
  const idOf = async title => (await ctx.call(sidebar, "tree.get", {windowId})).find(tab => tab.title === title).id;
  const rowOf = async title => `#tree [data-tab-id="${await idOf(title)}"]`;
  const closedMessage = await sidebar.evaluate(`tp("sidebarClosedTabs", 1)`);
  // The keyboard: Delete on the row.
  await sidebar.focus(await rowOf("Porto map"));
  assert.match(await ctx.focused(sidebar), /Porto map/);
  await sidebar.keyboard.press("Delete");
  await until("Delete closed the tab", async () => !(await open()).includes("Porto map"));
  await until("the sidebar says that it closed", async () => (await sidebarState()).status === closedMessage);
  assert.equal(await notice(sidebar), texts.newer, "the notice stays");
  assert.notEqual(await ctx.focused(sidebar), "body", "the focus is on a row");
  // The menu: Close tab is there, and the moves are off, as there is nowhere to move a tab to.
  const museumRow = await rowOf("Porto museum");
  await ctx.contextMenu(sidebar, `${museumRow} > .row`);
  await sidebar.waitForSelector("#tab-menu:not([hidden])");
  const menu = await sidebar.$$eval("#tab-menu > button", items =>
    items.map(item => [item.textContent.replace(/\s+/g, " ").trim(), item.disabled]),
  );
  log("tab menu while the store refuses", menu);
  const off = menu.filter(([, disabled]) => disabled).map(([label]) => label);
  assert.equal(off.length, 1, `only the move is off: ${JSON.stringify(off)}`);
  assert.ok(off[0].startsWith(texts.moveTab), off[0]);
  await ctx.shot(sidebar, "sidebar-newer-menu");
  for (let i = 0; i < 30 && !(await ctx.focused(sidebar)).includes(`"${texts.closeTab}`); i++) {
    await sidebar.keyboard.press("ArrowDown");
  }
  assert.ok(
    (await ctx.focused(sidebar)).startsWith(`button[role=menuitem] "${texts.closeTab}`),
    await ctx.focused(sidebar),
  );
  await sidebar.keyboard.press("Enter");
  await until("Close tab closed the tab", async () => !(await open()).includes("Porto museum"));
  // Selecting tabs: Close selected works, and Move to… is off before anything is typed.
  await sidebar.click("#select-mode");
  await sidebar.click(`${await rowOf("Lisbon flights")} > .row`);
  const selectionButtons = await sidebar.evaluate(() =>
    ["close-selected", "move-selected", "copy-selected"].map(id => document.getElementById(id).disabled),
  );
  assert.deepEqual(selectionButtons, [false, true, false], "Move to… is off, the others are not");
  await ctx.shot(sidebar, "sidebar-newer-selection");
  await sidebar.click("#select-mode");
  assert.equal(await sidebar.$eval("#move-dialog", dialog => dialog.open), false);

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
  assert.ok(!state.labels.includes(texts.moveCommand), "nor one that moves the tab to a context");
  assert.deepEqual(
    [state.labels.includes(texts.pinTab), state.labels.includes(texts.unpinTab)],
    [true, false],
    "the tab is known, so it has one of the two",
  );
  await palette.keyboard.press("ArrowDown");
  assert.match(await ctx.focused(palette), /^input#search/, "the arrows move in the list from the search field");
  await ctx.shot(palette, "palette-newer-commands");
  await palette.keyboard.type("nothing like this");
  await until("a search of the commands that finds nothing says so", async () => {
    const {empty} = await paletteState();
    return empty.length === 1 && empty[0] === texts.noMatches;
  });
  // ---- A command for the current tab, and the open tabs, in a second palette (#583).
  const commands = await ctx.openExtensionPage("contexts.html#commands", {width: 900, height: 600});
  await ctx.paletteLoaded(commands);
  await until("the second palette has its notice", async () => (await notice(commands)) === texts.newer);
  await commands.keyboard.type(texts.newTabBelow);
  await until(
    "the command is the first result",
    async () => (await ctx.text(commands, "#results [role=option][aria-selected=true] .label")) === texts.newTabBelow,
  );
  const preview = (await ctx.text(commands, "#preview")).replace(/\s+/g, " ");
  log("preview of a command for the current tab", preview);
  const ownTitle = await commands.title();
  assert.ok(
    preview.includes(`${texts.appliesToActive} ${ownTitle}`) || preview.includes(`${texts.appliesToActive}${ownTitle}`),
    preview,
  );
  await ctx.shot(commands, "palette-newer-tab-command");
  const tabIds = () =>
    sidebar.evaluate(async id => (await browser.tabs.query({windowId: id})).map(tab => tab.id), windowId);
  const tabsBefore = await tabIds();
  await commands.keyboard.press("Enter").catch(() => {});
  await until("the palette closed, as after every command that ran", async () => {
    const urls = await sidebar.evaluate(async () => (await browser.tabs.query({})).map(tab => tab.url));
    if (!urls.some(url => url.endsWith("contexts.html#commands"))) return true;
    return ctx.text(commands, "#status");
  });
  const opened = (await tabIds()).filter(id => !tabsBefore.includes(id));
  assert.equal(opened.length, 1, "New tab below opened a tab");
  // It goes again, as Firefox closes a tab.
  await sidebar.evaluate(id => browser.tabs.remove(id), opened[0]);

  const tabsPalette = await ctx.openExtensionPage("contexts.html#tabs", {width: 900, height: 600});
  await ctx.paletteLoaded(tabsPalette);
  const results = () =>
    tabsPalette.$$eval("#results [role=option]", rows =>
      rows.map(row => [row.querySelector(".label").textContent, row.querySelector(".meta")?.textContent ?? ""]),
    );
  await until("the Tabs scope lists the open tabs", async () =>
    (await results()).some(([label]) => label === "Porto beach"),
  );
  const listed = await results();
  log("Tabs scope while the store refuses", listed);
  for (const title of ["Lisbon flights", "Lisbon hotels", "Porto food", "Porto beach", "Porto ferry", "Madrid plan"]) {
    assert.ok(
      listed.some(([label]) => label === title),
      title,
    );
  }
  assert.ok(!listed.some(([label]) => label === "Flat to rent"), "a parked tab can't be listed");
  const placeOf = title => listed.find(([label]) => label === title)[1];
  assert.ok(placeOf("Lisbon flights").includes(texts.currentWindow), placeOf("Lisbon flights"));
  assert.ok(
    placeOf("Madrid plan").includes(texts.otherWindow),
    "a window of which nothing is known is not called unnamed",
  );
  assert.ok(!(await ctx.text(tabsPalette, "#results")).includes(texts.unnamed));
  await ctx.shot(tabsPalette, "palette-newer-tabs");
  // The source of parked tabs is off and says why: it can't list them, and must not look on and empty.
  const parkedChip = page =>
    page.$eval("#toggle-saved", chip => [chip.disabled, chip.getAttribute("aria-pressed"), chip.title]);
  assert.deepEqual(await parkedChip(tabsPalette), [true, "false", texts.newer]);
  assert.equal(await tabsPalette.$eval("#toggle-closed", chip => chip.disabled), false, "the other sources work");
  // The actions of an open tab have no move, and its close key closes it. The palette stays open.
  await tabsPalette.keyboard.type("porto beach");
  await until("the tab is the only result", async () => (await results()).length === 1);
  await tabsPalette.keyboard.press("ArrowRight");
  await until("the tab's actions", () => tabsPalette.evaluate(() => document.body.dataset.step === "actions"));
  const actions = (await results()).map(([label]) => label);
  log("actions of an open tab while the store refuses", actions);
  assert.ok(actions.includes(texts.closeTab) && !actions.includes(texts.moveTo), JSON.stringify(actions));
  await tabsPalette.keyboard.press("Escape");
  await tabsPalette.keyboard.down("Control");
  await tabsPalette.keyboard.press("x");
  await tabsPalette.keyboard.up("Control");
  await until("the palette closed the tab", async () => !(await open()).includes("Porto beach"));
  await until("the palette says that it closed", async () =>
    (await ctx.text(tabsPalette, "#status")).includes(closedMessage),
  );
  assert.equal(await notice(tabsPalette), texts.newer);
  assert.match(await ctx.focused(tabsPalette), /^input#search/);
  await ctx.shot(tabsPalette, "palette-newer-tab-closed");
  await tabsPalette.close();

  // ---- The other pages say it where their content would be (#583).
  const archive = await ctx.openExtensionPage("archive.html", {width: 900, height: 600});
  await until(
    "the Archive page says that the contexts can't be read",
    async () => (await notice(archive)) === texts.newer,
  );
  const archiveState = () =>
    archive.evaluate(() => ({
      notice: document.getElementById("page-notice").innerText.trim(),
      role: document.getElementById("page-notice").getAttribute("role"),
      empty: document.getElementById("archive-empty").hidden
        ? null
        : document.getElementById("archive-empty").textContent,
      status: document.getElementById("archive-status").textContent,
    }));
  state = await archiveState();
  log("Archive page while the store refuses", state);
  assert.deepEqual([state.role, state.empty, state.status], ["status", null, ""], "no line says that it is loading");
  assert.ok(!(await ctx.text(archive, "main")).includes(texts.loading));
  await archive.keyboard.type("old trip");
  await ctx.shot(archive, "archive-newer");
  const settings = await ctx.openExtensionPage("options.html#welcome", {width: 1000, height: 700});
  await until(
    "Getting started says that the contexts can't be read",
    async () => (await notice(settings)) === texts.newer,
  );
  assert.equal(await ctx.text(settings, "#clients-status"), "", "not in a message at the bottom");
  assert.ok((await ctx.text(settings, "#welcome-title")).includes(texts.welcomeNav));
  // It stays in view when Settings is scrolled, as a page that Firefox brings back can be.
  assert.equal(await settings.$eval("#page-notice", notice => getComputedStyle(notice).position), "sticky");
  await ctx.shot(settings, "getting-started-newer");

  // Saving the contexts to a file and loading one need them: both buttons are off, under the notice that says why.
  const fileButtons = () =>
    settings.evaluate(() => ["save-contexts", "load-contexts"].map(id => document.getElementById(id).disabled));
  assert.deepEqual(await fileButtons(), [true, true]);

  // ---- Settings at an address: the notice covers neither the heading nor a control that has the focus (#583).
  // What of the page is under the notice, which sticks to the top while Settings is scrolled.
  const underNotice = page =>
    page.evaluate(() => {
      const notice = document.getElementById("page-notice").getBoundingClientRect();
      const isUnder = element => {
        const box = element.getBoundingClientRect();
        const overlaps = box.top < notice.bottom - 0.5 && box.bottom > notice.top + 0.5;
        return box.height > 0 && overlaps && box.left < notice.right && box.right > notice.left;
      };
      const heading = document.querySelector("#settings-main .pane:not([hidden]) h1");
      const active = document.activeElement;
      const named = document.querySelector("#settings-main :target:not(.pane)");
      return {
        noticeShows: notice.height > 0 && notice.top >= 0 && notice.bottom <= innerHeight,
        heading: heading ? isUnder(heading) : false,
        headingTop: heading ? Math.round(heading.getBoundingClientRect().top) : null,
        noticeBottom: Math.round(notice.bottom),
        scrolled: Math.round(scrollY),
        active: active.id || active.textContent.trim().slice(0, 30) || active.tagName.toLowerCase(),
        activeUnder: active !== document.body && isUnder(active),
        named: named ? isUnder(named) : false,
      };
    });
  const settingsAt = async (address, width, height) => {
    const page = await ctx.openExtensionPage(`options.html#${address}`, {width, height});
    await until("Settings has its notice", async () => (await notice(page)) === texts.newer);
    await ctx.settle(400);
    return page;
  };
  const sizes = [
    ["home", 1280, 720],
    ["appearance", 1000, 520],
    ["tabs", 1000, 520],
    ["home", 420, 700],
    // The address of a setting, as a link to it has.
    ["show-tab-age", 1000, 520],
  ];
  for (const [address, width, height] of sizes) {
    const page = await settingsAt(address, width, height);
    const name = `${address} at ${width}x${height}`;
    let covered = await underNotice(page);
    log(`Settings, ${name}`, covered);
    assert.equal(covered.noticeShows, true, `${name}: the notice is in view`);
    assert.deepEqual(
      [covered.heading, covered.named],
      [false, false],
      `${name}: nothing that was scrolled to is covered`,
    );
    await ctx.shot(page, `settings-${address}-${width}x${height}`);
    // The keyboard: forward through the page's controls, and back up through those that were scrolled away.
    const trail = [];
    for (const key of [...Array(16).fill("Tab"), ...Array(10).fill("Shift+Tab")]) {
      if (key === "Tab") await page.keyboard.press("Tab");
      else {
        await page.keyboard.down("Shift");
        await page.keyboard.press("Tab");
        await page.keyboard.up("Shift");
      }
      covered = await underNotice(page);
      trail.push(`${covered.active}${covered.activeUnder ? " UNDER" : ""}`);
      assert.equal(covered.activeUnder, false, `${name}: ${covered.active} has the focus under the notice`);
    }
    log(`Settings, ${name}: the focus went to`, trail);
    assert.equal((await underNotice(page)).noticeShows, true, `${name}: the notice is still in view`);
    await page.close();
  }
  // The search of Settings, and the results that Tab then goes to.
  const searched = await settingsAt("tabs", 1000, 520);
  await searched.focus("#settings-search");
  await searched.keyboard.type(await message("optionsDensity"));
  await until("the search finds the setting", () =>
    searched.evaluate(() => document.getElementById("settings-main").dataset.view === "search"),
  );
  assert.equal(await searched.$eval("#density-row", row => row.classList.contains("no-match")), false);
  for (let i = 0; i < 14; i++) {
    await searched.keyboard.press("Tab");
    const {active, activeUnder} = await underNotice(searched);
    assert.equal(activeUnder, false, `after a search, ${active} has the focus under the notice`);
  }
  await ctx.shot(searched, "settings-search-1000x520");
  await searched.close();
  // A command of the palette that opens Settings at a setting.
  const toSetting = await ctx.openExtensionPage("contexts.html#commands", {width: 900, height: 600});
  await ctx.paletteLoaded(toSetting);
  const autoApprove = await message("commandAutoApprove");
  await toSetting.keyboard.type(autoApprove);
  await until(
    "the command is the first result",
    async () => (await ctx.text(toSetting, "#results [role=option][aria-selected=true] .label")) === autoApprove,
  );
  const settingUrl = await sidebar.evaluate(() => browser.runtime.getURL("options.html#approve-everything"));
  await toSetting.keyboard.press("Enter").catch(() => {});
  const linked = await ctx.openedPage(settingUrl);
  await until("Settings has its notice", async () => (await notice(linked)) === texts.newer);
  // The switch is off while its state can't be read, so it takes no focus: the address alone shows it.
  await ctx.settle(1000);
  const atSetting = await underNotice(linked);
  log("Settings, opened at a setting by the palette", {...atSetting, focused: await ctx.focused(linked)});
  assert.deepEqual([atSetting.noticeShows, atSetting.activeUnder, atSetting.named], [true, false, false]);
  await ctx.shot(linked, "settings-from-palette");
  await linked.close();

  // Back to the contexts, with a search that a context will match.
  await ctx.refocus(palette);
  await palette.keyboard.press("Escape");
  await palette.keyboard.press("Backspace");
  await palette.keyboard.type("@flat");
  await until("the palette searches the contexts", async () => {
    const {scope, search} = await paletteState();
    return scope === "scope-contexts" && search === "flat";
  });

  // The sidebar's search again, which stays over what follows.
  await ctx.refocus(sidebar);
  await sidebar.focus("#filter");
  await sidebar.keyboard.type("hotel");
  await until("the search finds the tab", async () => (await sidebarState()).rows.join() === "Lisbon hotels");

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
  for (const [name, page] of Object.entries({sidebar, palette, archive, settings})) {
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

  for (const [name, page] of Object.entries({sidebar, palette, archive, settings})) {
    await ctx.refocus(page);
    for (const scheme of ["light", "dark"]) {
      await ctx.colorScheme(page, scheme);
      await ctx.shot(page, `${name}-not-read-${scheme}`);
    }
  }

  // The mouse closes a tab with its ×, also while the storage fails (#583).
  await ctx.refocus(sidebar);
  await sidebar.click("#clear-filter");
  await until("all tabs are listed again", async () => lists((await sidebarState()).rows));
  const foodRow = await rowOf("Porto food");
  await sidebar.hover(`${foodRow} > .row`);
  await sidebar.click(`${foodRow} > .row .close-tab`);
  await until("× closed the tab", async () => !(await open()).includes("Porto food"));
  await until("the sidebar says that it closed", async () => (await sidebarState()).status === closedMessage);
  assert.equal(await notice(sidebar), texts.notRead);
  // The undo key brings it back into the window, and × closes it again.
  await sidebar.focus(await rowOf("Lisbon hotels"));
  await sidebar.keyboard.down("Control");
  await sidebar.keyboard.press("z");
  await sidebar.keyboard.up("Control");
  await until("the undo key brought the tab back", async () => (await open()).includes("Porto food"));
  await ctx.refocus(sidebar);
  const foodAgain = await rowOf("Porto food");
  await sidebar.hover(`${foodAgain} > .row`);
  await sidebar.click(`${foodAgain} > .row .close-tab`);
  await until("× closed the tab again", async () => !(await open()).includes("Porto food"));
  // One tab closes as Firefox's own tab bar closes it, and one opens: both while the store refuses.
  await sidebar.evaluate(async id => {
    const tabs = await browser.tabs.query({windowId: id});
    await browser.tabs.remove(tabs.find(tab => tab.title === "Porto ferry").id);
  }, windowId);
  await ctx.openTab(ctx.pageUrl("Porto notes"));
  await ctx.refocus(sidebar);
  await until("the new tab is listed", async () => (await sidebarState()).rows.includes("Porto notes"));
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

  // ---- The other pages are back too (#583).
  await until(
    "the Archive page lists its contexts again: it has none",
    async () => {
      const {notice: words, empty} = await archiveState();
      return words === "" && empty === texts.archiveEmpty;
    },
    30,
  );
  assert.equal(await archive.$eval("#archive-search", field => field.value), "old trip", "what was typed stays");
  await ctx.refocus(archive);
  await ctx.shot(archive, "archive-back");
  await until("Settings has no notice", async () => (await notice(settings)) === "", 30);
  assert.deepEqual(await fileButtons(), [false, false], "the file buttons are on again, without a reload");
  assert.equal(await settings.evaluate(() => document.documentElement.style.scrollPaddingTop), "");
  await ctx.refocus(settings);
  await ctx.shot(settings, "getting-started-back");

  // ---- What the context has saved after the return (#583). An auto-save stores the window once the store works.
  await until(
    "an auto-save has the tab that opened meanwhile",
    async () => (await savedTitles(sidebar)).some(([title, auto]) => title === "Porto notes" && auto),
    30,
  );
  const savedAfter = await savedTitles(sidebar);
  log("saved after the return", savedAfter);
  const isSaved = title => savedAfter.some(([saved]) => saved === title);
  for (const title of ["Lisbon flights", "Lisbon hotels"]) assert.ok(isSaved(title), `${title} is open and saved`);
  // Closed by the sidebar's ×, by Delete, from the palette, and by Firefox itself: all four stay saved, as the user had
  // saved them and no save had looked at the window before they closed. So does the one that only an auto-save had.
  for (const title of [...PORTO, "Porto museum"]) assert.ok(isSaved(title), `${title} is still saved`);
  assert.deepEqual(
    savedAfter.filter(([, auto]) => !auto).map(([title]) => title),
    savedBefore.filter(([, auto]) => !auto).map(([title]) => title),
    "what the user had saved is all there, in its order",
  );
  // All of them are known as closed by the user, which is a value of the window: parking would ask about none.
  const closedIds = await sidebar.evaluate(id => browser.sessions.getWindowValue(id, "closedTabs"), windowId);
  const savedIds = Object.values(await ctx.savedContexts(sidebar)).find(
    context => context.name === "Lisbon in May",
  ).tabs;
  const closedTitles = savedIds.filter(tab => closedIds.includes(tab.id)).map(tab => tab.title);
  log("closed by the user, as the window has it", closedTitles);
  for (const title of [...PORTO, "Porto museum"])
    assert.ok(closedTitles.includes(title), `${title} is noted as closed`);
  const [row] = (await ctx.call(sidebar, "context.list", {windowId})).filter(item => item.name === "Lisbon in May");
  const asked = row.drops.map(tab => tab.title);
  log("what parking the window would ask about", asked);
  // Only the page of Settings that named the window, which closed when the extension started again.
  for (const title of [...PORTO, "Porto museum"]) assert.ok(!asked.includes(title), `parking would ask about ${title}`);
  assert.equal(asked.length, 1);
  assert.ok(madrid > 0);

  assert.deepEqual((await parkedChip(palette)).slice(0, 1), [false], "the source of parked tabs is on offer again");
  assert.notEqual((await parkedChip(palette))[2], texts.newer);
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
