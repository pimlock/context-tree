// Parking a window that is older than its context asks before newer saved pages are replaced, and can keep them: in the
// sidebar, also with Ask before parking off, with Archive context…, and in the palette with Switch (#486). In ordinary use
// nothing is asked. At 200 px and with large text nothing is cut off. Works with --locale pl.
export default async function parkOlderPages(ctx) {
  const {assert, log} = ctx;
  const until = async (what, check) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await check()) return;
      await ctx.settle(100);
    }
    throw new Error(`Timed out: ${what}`);
  };
  const control = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 600});
  const message = (key, ...args) => control.evaluate((name, values) => window.t(name, ...values), key, args);
  const plural = (key, count) => control.evaluate((name, n) => window.tp(name, n), key, count);
  const native = windowId => control.evaluate(id => browser.tabs.query({windowId: id}), windowId);
  const windowIds = () => control.evaluate(async () => (await browser.windows.getAll()).map(({id}) => id));
  const list = () => ctx.call(control, "context.list");
  // Without this scenario's own pages, which are in a tab of the window that is parked.
  const record = async contextId =>
    (await ctx.call(control, "context.get", {contextId})).tabs
      .filter(tab => /^http/.test(tab.url))
      .map(tab => tab.title);
  const loaded = (windowId, count) =>
    until("the pages load", async () => {
      const tabs = await native(windowId);
      const isLoaded = tab => tab.discarded || (tab.status === "complete" && tab.title && tab.url !== "about:blank");
      return tabs.length === count && tabs.every(isLoaded);
    });
  await control.evaluate(() => browser.storage.local.set({"askBeforeParking.v1": false}));

  // The user looks at a tab and goes to another page there.
  const goesOn = async (windowId, index, title) => {
    await control.evaluate(
      async (win, at, url) => {
        const {id} = (await browser.tabs.query({windowId: win}))[at];
        await browser.tabs.update(id, {active: true});
        await new Promise(resolve => setTimeout(resolve, 300));
        await browser.tabs.update(id, {url});
      },
      windowId,
      index,
      ctx.pageUrl(title),
    );
    await until(`${title} loads`, async () => (await native(windowId))[index].title === title);
  };
  // A context that went on in a later window, which is parked, and the older window, which Firefox brings back.
  const PAGES = ["Hotels", "Lakes", "Trains"];
  const older = async (name, change) => {
    const first = await control.evaluate(
      async urls => (await browser.windows.create({url: urls})).id,
      PAGES.map(title => ctx.pageUrl(`${name} ${title}`)),
    );
    await loaded(first, 3);
    const {id} = await ctx.call(control, "context.bind", {windowId: first, name});
    await ctx.settle(1000);
    await ctx.call(control, "context.park", {windowId: first});
    const {windowId: later} = await ctx.call(control, "context.open", {contextId: id});
    await loaded(later, 3);
    await change(later);
    await ctx.settle(1500);
    // In the current window, nothing is asked, although its pages changed.
    const current = (await list()).find(context => context.id === id);
    assert.deepEqual([current.drops, current.newerPages], [[], []]);
    await ctx.call(control, "context.park", {windowId: later});
    const before = await windowIds();
    await control.evaluate(async () => {
      const closed = (await browser.sessions.getRecentlyClosed()).filter(item => item.window);
      await browser.sessions.restore(closed[1].window.sessionId);
    });
    let windowId;
    await until("the older window is back", async () => {
      windowId = (await windowIds()).find(item => !before.includes(item));
      return windowId !== undefined && (await native(windowId)).length === 3;
    });
    await control.evaluate(win => browser.windows.update(win, {focused: true}), windowId);
    await ctx.settle(2000);
    return {id, name, windowId};
  };
  const isCut = page =>
    page.evaluate(() => {
      const dialog = document.querySelector("dialog:modal");
      const box = dialog.getBoundingClientRect();
      const buttons = [...dialog.querySelectorAll("button")].filter(button => button.checkVisibility());
      return (
        dialog.scrollWidth > dialog.clientWidth ||
        box.right > innerWidth ||
        box.bottom > innerHeight ||
        buttons
          .map(button => button.getBoundingClientRect())
          .some(({right, bottom}) => right > box.right || bottom > box.bottom)
      );
    });
  const textZoom = async (page, value) => {
    const tabId = await page.evaluate(async () => (await browser.tabs.getCurrent()).id);
    await ctx.inFirefox(`{
      const {ExtensionParent} = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
      const tab = ExtensionParent.apiManager.global.tabTracker.getTab(${tabId});
      tab.linkedBrowser.browsingContext.textZoom = ${value};
    }`);
    await ctx.settle();
  };
  // A sidebar page in a tab of its own window, showing another one.
  const sidebarOf = async windowId => {
    const page = await ctx.openExtensionPage("sidebar.html", {width: 200, height: 640});
    await page.evaluate(`windowId = ${windowId}`);
    await page.evaluate("render()");
    await page.waitForFunction(() => !document.querySelector("#older-window").hidden);
    return page;
  };

  const trip = await older("Trip", async later => {
    await goesOn(later, 1, "Lakes in the north");
    await goesOn(later, 2, "A very long title of a page about the night ferry across the bay");
  });
  const listed = (await list()).find(({id}) => id === trip.id);
  log("listed", listed.newerPages);
  assert.equal(listed.newerPages.length, 2);
  const sidebar = await sidebarOf(trip.windowId);
  const park = async () => {
    await sidebar.focus("#park");
    await sidebar.keyboard.press("Enter");
    await sidebar.waitForSelector("#park-dialog[open]");
  };
  await park();
  const spoken = await sidebar.evaluate(() => {
    const ids = document.querySelector("#park-dialog").getAttribute("aria-describedby").split(" ");
    return ids.map(id => document.getElementById(id).innerText).join(" ");
  });
  log("spoken", spoken);
  for (const text of [await plural("parkNewerPages", 2), "Lakes in the north", await message("parkLosesRest")]) {
    assert.ok(spoken.includes(text), text);
  }
  assert.match(await ctx.focused(sidebar), /cancel|Cancel|Anuluj/i);
  assert.equal(await isCut(sidebar), false, "200 px");
  for (const scheme of ["light", "dark"]) {
    await ctx.colorScheme(sidebar, scheme);
    await ctx.shot(sidebar, `sidebar-200-${scheme}`);
  }
  await textZoom(sidebar, 2);
  assert.equal(await sidebar.evaluate(() => document.querySelector("#park-dialog").scrollWidth <= 200), true);
  await ctx.shot(sidebar, "sidebar-200-large-text");
  await textZoom(sidebar, 1);
  await sidebar.keyboard.press("Enter");
  await sidebar.waitForSelector("#park-dialog:not([open])");
  await ctx.settle(500);
  assert.ok((await windowIds()).includes(trip.windowId), "Cancel changes nothing");

  // Archive context… asks the same in its own question.
  await sidebar.evaluate("showArchiveDialog()");
  await sidebar.waitForSelector("#archive-dialog[open]");
  assert.ok((await ctx.text(sidebar, "#archive-loss")).includes(await plural("parkNewerPages", 2)));
  assert.equal(await isCut(sidebar), false, "the archive question at 200 px");
  await ctx.shot(sidebar, "sidebar-200-archive");
  await sidebar.click("#cancel-archive");

  // The keyboard reaches both choices. The last one keeps the pages.
  await park();
  const reached = [await ctx.tab(sidebar), await ctx.tab(sidebar)].flat();
  log("tab", reached);
  await ctx.shot(sidebar, "sidebar-200-keep-focused");
  await sidebar.keyboard.press("Enter");
  await until("the window is parked", async () => !(await windowIds()).includes(trip.windowId));
  assert.deepEqual(await record(trip.id), [
    "Trip Hotels",
    "Lakes in the north",
    "A very long title of a page about the night ferry across the bay",
  ]);

  // Tabs and pages in one question, and Park as it is.
  await ctx.refocus(control);
  const both = await older("Garden", async later => {
    await goesOn(later, 1, "Roses");
    for (const title of ["Seeds", "Soil"]) {
      await control.evaluate(
        (win, url) => browser.tabs.create({windowId: win, url, active: false}),
        later,
        ctx.pageUrl(title),
      );
    }
    await loaded(later, 5);
  });
  const second = await sidebarOf(both.windowId);
  await second.focus("#park");
  await second.keyboard.press("Enter");
  await second.waitForSelector("#park-dialog[open]");
  const text = await ctx.text(second, "#park-loss");
  for (const part of [await plural("parkMissingTabs", 2), "Seeds", await plural("parkNewerPages", 1), "Roses"]) {
    assert.ok(text.includes(part), `${part} in ${text}`);
  }
  assert.equal(await isCut(second), false);
  await ctx.shot(second, "sidebar-200-tabs-and-pages");
  await second.click("#park-confirm");
  await until("the window is parked", async () => !(await windowIds()).includes(both.windowId));
  assert.deepEqual(
    await record(both.id),
    PAGES.map(title => `Garden ${title}`),
  );

  // The palette's Switch, in the older window itself.
  await ctx.refocus(control);
  const music = await older("Music", later => goesOn(later, 0, "Concerts"));
  await control.evaluate(win => browser.windows.update(win, {focused: true}), music.windowId);
  const palette = await ctx.openExtensionPage("contexts.html", {width: 700, height: 480});
  await ctx.paletteLoaded(palette);
  await palette.keyboard.type("@Trip");
  await ctx.settle(300);
  await palette.keyboard.down("Control");
  await palette.keyboard.press("Enter");
  await palette.keyboard.up("Control");
  await palette.waitForSelector("#park-dialog[open]");
  assert.equal((await ctx.text(palette, "#park-confirm")).trim(), await message("switchAsItIs"));
  assert.match(await ctx.focused(palette), /cancel|Cancel|Anuluj/i);
  for (const scheme of ["light", "dark"]) {
    await ctx.colorScheme(palette, scheme);
    await ctx.shot(palette, `palette-switch-${scheme}`);
  }
  await palette.click("#park-keep");
  await until("Music is parked", async () => (await list()).find(({id}) => id === music.id).windowId === null);
  const kept = await record(music.id);
  assert.ok(kept.includes("Concerts") && !kept.includes("Music Hotels"), kept.join());
  await until("Trip is open", async () => (await list()).find(({id}) => id === trip.id).windowId !== null);
  assert.deepEqual(ctx.consoleErrors, []);
}
