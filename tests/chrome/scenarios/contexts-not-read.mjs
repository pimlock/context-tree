// In Chrome the background is a service worker that can start again under open pages, and its context store can then
// refuse what it gave before (#583). A palette and a sidebar that were open before show the notice when an action is
// refused, nothing of the refusal stays in the status line once the store works again, and meanwhile the open tabs
// close and are listed as in Firefox (tests/e2e/scenarios/contexts-not-read.mjs).
//
// The store refuses contexts of a schema that this version does not know, as a newer version would store them: the
// scenario writes such an index and stops the worker, so the next request starts it with that index.
export const launchOptions = {attachWorker: false};

const INDEX = "contextIndex.v1";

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
  for (const title of ["Lisbon flights", "Lisbon hotels", "Porto food", "Porto beach"]) {
    await ctx.openTab(ctx.pageUrl(title));
  }
  const sidebar = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 700});
  await sidebar.waitForSelector("#tree [role=treeitem]");
  const windowId = await sidebar.evaluate(async () => (await browser.windows.getCurrent()).id);
  await ctx.call(sidebar, "context.bind", {windowId, name: "Lisbon in May"});
  await sidebar.waitForFunction(() => document.querySelector("#context-name").textContent === "Lisbon in May");
  const savedBefore = Object.values(await ctx.savedContexts(sidebar))[0].tabs.map(tab => tab.title);
  const newer = await sidebar.evaluate(`t("error_contextsNewer")`);
  const closedOne = await sidebar.evaluate(`tp("sidebarClosedTabs", 1)`);
  const notice = page => page.evaluate(() => document.getElementById("page-notice").innerText.trim());
  const status = page => page.evaluate(() => document.getElementById("status").textContent);
  const open = async () => (await ctx.call(sidebar, "tree.get", {windowId})).map(tab => tab.title);
  const rowOf = async title => {
    const {id} = (await ctx.call(sidebar, "tree.get", {windowId})).find(tab => tab.title === title);
    return `#tree [data-tab-id="${id}"]`;
  };

  // A palette that is open before the store refuses, with the name of the context being changed in it.
  const palette = await ctx.openExtensionPage("contexts.html#commands", {width: 900, height: 600});
  await ctx.paletteLoaded(palette);
  await palette.keyboard.type(await palette.evaluate(`t("commandRename")`));
  await palette.keyboard.press("Enter");
  await until("the step that names the context", () => palette.evaluate(() => document.body.dataset.step === "rename"));
  await palette.keyboard.down("Control");
  await palette.keyboard.press("a");
  await palette.keyboard.up("Control");
  await palette.keyboard.type("Lisbon in June");
  assert.equal(await notice(palette), "");

  const setSchema = schema =>
    sidebar.evaluate(
      async (key, value) => {
        const {[key]: index} = await browser.storage.local.get(key);
        await browser.storage.local.set({[key]: {...index, schema: value}});
      },
      INDEX,
      schema,
    );
  await setSchema(2);
  await ctx.stopServiceWorker(sidebar);
  await ctx.settle(500);

  // ---- The palette that was open: Enter is refused, and says so in the status line and in the notice.
  await ctx.refocus(palette);
  await palette.keyboard.press("Enter");
  await until("the refused action says why", async () => (await status(palette)) === newer);
  await until("the notice is there from now on", async () => (await notice(palette)) === newer);
  assert.equal(await palette.$eval("#search", field => field.value), "Lisbon in June", "the typed name stays");
  assert.match(await ctx.focused(palette), /^input#search/);
  log("open palette, refused", {status: await status(palette), notice: await notice(palette)});
  await ctx.shot(palette, "open-palette-refused");

  // ---- The sidebar that was open: it has the notice with its next refresh, and closes a tab.
  await ctx.refocus(sidebar);
  await until("the sidebar says that the contexts can't be read", async () => (await notice(sidebar)) === newer, 15);
  const food = await rowOf("Porto food");
  await sidebar.hover(`${food} > .row`);
  await sidebar.click(`${food} > .row .close-tab`);
  await until("× closed the tab", async () => !(await open()).includes("Porto food"));
  await until("the sidebar says that it closed", async () => (await status(sidebar)) === closedOne);
  await ctx.shot(sidebar, "sidebar-refused-closed");

  // ---- A palette that opens now lists the open tabs, and closes one.
  const tabsPalette = await ctx.openExtensionPage("contexts.html#tabs", {width: 900, height: 600});
  await ctx.paletteLoaded(tabsPalette);
  const results = () => tabsPalette.$$eval("#results [role=option] .label", rows => rows.map(row => row.textContent));
  await until("the Tabs scope lists the open tabs", async () => (await results()).includes("Porto beach"));
  assert.equal(await notice(tabsPalette), newer);
  for (const title of ["Lisbon flights", "Lisbon hotels"]) assert.ok((await results()).includes(title), title);
  await tabsPalette.keyboard.type("porto beach");
  await until("the tab is the only result", async () => (await results()).length === 1);
  await ctx.shot(tabsPalette, "palette-refused-tabs");
  await tabsPalette.keyboard.down("Control");
  await tabsPalette.keyboard.press("x");
  await tabsPalette.keyboard.up("Control");
  await until("the palette closed the tab", async () => !(await open()).includes("Porto beach"));
  assert.equal(await status(tabsPalette), closedOne);
  await tabsPalette.close();

  // ---- The index is as it was: both pages are back by themselves, with nothing of the refusal.
  await setSchema(1);
  const restored = Date.now();
  await ctx.refocus(palette);
  await until("the palette has no notice", async () => (await notice(palette)) === "", 30);
  log("palette: back after ms", Date.now() - restored);
  assert.equal(await status(palette), "", "nothing stale stays in the status line");
  assert.equal(await palette.$eval("#search", field => field.value), "Lisbon in June");
  assert.equal(await palette.evaluate(() => document.body.dataset.step), "rename", "the step is still open");
  await ctx.shot(palette, "open-palette-back");
  await until("the sidebar has the window's name again", async () => (await notice(sidebar)) === "", 30);
  assert.equal(await status(sidebar), "");

  // What was typed is saved with the same Enter now, and the context has the tabs that the user had saved.
  await palette.keyboard.press("Enter").catch(() => {});
  await until("the new name is saved", async () =>
    Object.values(await ctx.savedContexts(sidebar)).some(context => context.name === "Lisbon in June"),
  );
  const saved = Object.values(await ctx.savedContexts(sidebar))[0].tabs.map(tab => tab.title);
  log("saved before and after", {savedBefore, saved});
  for (const title of savedBefore) assert.ok(saved.includes(title), `${title} is still saved`);
}
