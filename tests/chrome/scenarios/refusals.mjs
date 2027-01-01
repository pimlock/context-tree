// What chrome/compat.js refuses on purpose reaches a page with a code, so the page says it in its own language, and the
// worker reports nothing. With `--locale pl` the texts are the Polish ones.
const TEXTS = {
  en: {
    closedTabNormalWindow: "A closed tab can be reopened only in a normal window.",
    containersUnavailable: "Containers are not available in Chrome.",
  },
  pl: {
    closedTabNormalWindow: "Zamkniętą kartę można przywrócić tylko w zwykłym oknie.",
    containersUnavailable: "Kontenery nie są dostępne w Chrome.",
  },
};

export default async function refusals(ctx) {
  const {assert} = ctx;
  const texts = TEXTS[ctx.locale ?? "en"];
  const page = await ctx.openExtensionPage("analytics.html");
  const ask = (method, params) =>
    page.evaluate((m, p) => browser.runtime.sendMessage({v: 1, method: m, params: p}), method, params);
  // What a page shows for a failed reply (i18n.js).
  const shown = reply => page.evaluate(failed => globalThis.replyError(failed), reply);

  // A tab whose window is gone can come back in any window, but not in a popup, which takes no tabs.
  const gone = await page.evaluate(
    async urls => (await browser.windows.create({url: urls})).id,
    [ctx.pageUrl("Atlas"), ctx.pageUrl("Ticket")],
  );
  await page.waitForFunction(
    async id => (await browser.tabs.query({windowId: id})).map(tab => tab.title).join() === "Atlas,Ticket",
    {},
    gone,
  );
  await page.evaluate(async id => {
    const [, ticket] = await browser.tabs.query({windowId: id});
    await browser.tabs.remove(ticket.id);
    await new Promise(done => setTimeout(done, 500));
    await browser.windows.remove(id);
  }, gone);
  await ctx.settle(500);

  // The palette as the page of a popup window asks for that window.
  const url = ctx.url("contexts.html#commands");
  await page.evaluate(address => browser.windows.create({url: address, type: "popup", width: 520, height: 420}), url);
  const palette = await ctx.findPage(address => address === url);
  await ctx.paletteLoaded(palette);
  await palette.keyboard.type(await palette.evaluate(() => browser.i18n.getMessage("menuReopenClosedTab")));
  await ctx.settle();
  await palette.keyboard.press("Enter");
  await palette.waitForFunction(() => document.querySelector("#status").textContent !== "");
  ctx.log("the palette in a popup window says", await ctx.text(palette, "#status"));
  await ctx.shot(palette, "closed-tab-refused");
  assert.equal(await ctx.text(palette, "#status"), texts.closedTabNormalWindow);
  const popup = await palette.evaluate(async () => (await browser.windows.getCurrent()).id);
  const restore = await ask("tab.closed.restore", {windowId: popup, latest: true});
  ctx.log("tab.closed.restore", restore);
  assert.deepEqual(restore, {
    ok: false,
    error: TEXTS.en.closedTabNormalWindow,
    code: "closedTabNormalWindow",
    params: [],
  });
  await palette.close();

  // Chrome has no containers to create. No page asks for one, so this is the request alone, and what a page would show.
  const tab = {id: "a", parentId: null, title: "Mail", url: ctx.pageUrl("Mail"), active: true, pinned: false};
  const imported = await ask("context.import", {
    name: "Work",
    tabs: [{...tab, folded: false, containerId: "work"}],
    containers: [{id: "work", name: "Work", color: "blue", icon: "briefcase"}],
    createContainers: true,
  });
  ctx.log("context.import", {reply: imported, shown: await shown(imported)});
  assert.deepEqual(imported, {
    ok: false,
    error: TEXTS.en.containersUnavailable,
    code: "containersUnavailable",
    params: [],
  });
  assert.equal(await shown(imported), texts.containersUnavailable);
  assert.equal(await shown(restore), texts.closedTabNormalWindow);

  // Neither is a failure, so the worker reported nothing.
  assert.deepEqual((await ask("error.list")).result, {total: 0, errors: []});
  assert.deepEqual(ctx.consoleErrors, []);
}
