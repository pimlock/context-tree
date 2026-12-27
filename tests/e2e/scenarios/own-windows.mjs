// What the user does in a window that Context Tree has just opened for itself stays, also in its blank tab, and a moved
// tab is not lost when the user closes that window (#477, #478). A second page acts as the user, as soon as Firefox
// reports the window.
// Enough to give the user time.
const TABS = 20;

export default async function ownWindows(ctx) {
  const {assert, log} = ctx;
  const page = await ctx.openExtensionPage("sidebar.html", {width: 200, height: 500});
  const message = (key, ...args) => page.evaluate(`t(${[key, ...args].map(arg => JSON.stringify(arg)).join(", ")})`);
  const saved = name => ({
    name,
    tabs: Array.from({length: TABS}, (_, index) => `Page ${index + 1}`).map((title, index) => ({
      id: String(index),
      parentId: null,
      title: `${name} ${title}`,
      url: ctx.pageUrl(`${name} ${title}`),
      active: index === 0,
      pinned: false,
      folded: false,
      containerId: null,
    })),
  });
  const urls = async () => {
    const {open, stored} = await page.evaluate(async () => ({
      open: (await browser.tabs.query({})).map(tab => tab.url),
      stored: Object.values((await browser.storage.local.get("contexts.v1"))["contexts.v1"]).flatMap(({tabs}) => tabs),
    }));
    return {open, stored: stored.map(({url}) => url)};
  };
  const count = async url => (await urls()).open.filter(other => other === url).length;
  // `act` happens in the next window that opens, once its first other tab is there. Before that, Firefox itself drops an
  // address that is typed in the blank tab.
  const inNextWindow = (act, url) =>
    page.evaluate(
      (what, address) => {
        browser.windows.onCreated.addListener(async function user({id}) {
          browser.windows.onCreated.removeListener(user);
          const [blank] = await browser.tabs.query({windowId: id});
          const arrived = new Promise(resolve => {
            const come = (tabId, windowId) => windowId === id && tabId !== blank.id && resolve();
            browser.tabs.onCreated.addListener(tab => come(tab.id, tab.windowId));
            browser.tabs.onAttached.addListener((tabId, {newWindowId}) => come(tabId, newWindowId));
          });
          await arrived;
          if (what === "open") await browser.tabs.create({windowId: id, url: address, active: true});
          else if (what === "type") await browser.tabs.update(blank.id, {url: address});
          else await browser.windows.remove(id);
        });
      },
      act,
      url,
    );
  const settled = async (what, check) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await check()) return;
      await ctx.settle(100);
    }
    throw new Error(`Timed out: ${what}`);
  };

  for (const act of ["open", "type"]) {
    const name = `Trip ${act}`;
    const {id: contextId} = await ctx.call(page, "context.import", saved(name));
    const mine = ctx.pageUrl(`Mine ${act}`);
    await inNextWindow(act, mine);
    await ctx.call(page, "context.open", {contextId});
    await settled(`${name}: the user's page is open`, async () => (await count(mine)) === 1);
    assert.equal(await count(ctx.pageUrl(`${name} Page 1`)), 1);
    const {windowId} = (await ctx.call(page, "context.list")).find(({id}) => id === contextId);
    const tabs = await page.evaluate(id => browser.tabs.query({windowId: id}), windowId);
    log(
      name,
      tabs.map(tab => tab.url),
    );
    assert.equal(tabs.length, TABS + 1, "and the blank tab is gone if nobody used it");
    await settled(`${name}: it is saved`, async () => (await urls()).stored.includes(mine));
  }
  // Without the user, only the context's tabs are there.
  const openContext = async name => {
    const {id: contextId} = await ctx.call(page, "context.import", saved(name));
    await ctx.call(page, "context.open", {contextId});
    return (await ctx.call(page, "context.list")).find(({id}) => id === contextId).windowId;
  };
  const plain = await openContext("Plain");
  const own = await page.evaluate(id => browser.tabs.query({windowId: id}), plain);
  assert.equal(own.length, TABS);

  for (const act of ["open", "type", "close"]) {
    const windowId = await openContext(`Source ${act}`);
    const moving = (await ctx.call(page, "tree.get", {windowId})).slice(1);
    const mine = ctx.pageUrl(`Mine too ${act}`);
    await inNextWindow(act, mine);
    const params = {windowId, newContextName: `New ${act}`, tabIds: moving.map(({id}) => id)};
    const move = values => browser.runtime.sendMessage({v: 1, method: "tab.move", params: values});
    log(`move, ${act}`, await page.evaluate(move, params));
    await ctx.settle(1500);
    const {open, stored} = await urls();
    if (act !== "close") assert.ok(open.includes(mine), `${act}: the user's page stays`);
    const lost = moving.filter(({url}) => ![...open, ...stored].includes(url));
    assert.deepEqual(lost, [], `${act}: no moved tab is lost`);
  }

  // Move to… says why a name that only looks like another one makes no new context.
  await ctx.refocus(page);
  await page.evaluate("showMoveDialog(lastTree.slice(0, 1), false)");
  await page.waitForSelector("#move-dialog[open]");
  await page.focus("#move-search");
  await page.keyboard.type("Pl\u200bain");
  const reason = await message("nameLooksUsed", ["Pl\u200bain", "Plain"]);
  await page.waitForFunction(text => document.querySelector("#move-empty").textContent === text, {}, reason);
  await ctx.shot(page, "sidebar-looks-the-same");
  await page.keyboard.press("Escape");
  const palette = await ctx.openExtensionPage("contexts.html", {width: 640, height: 480});
  await ctx.paletteLoaded(palette);
  await palette.keyboard.type("#Plain Page 1");
  await palette.waitForFunction(() => document.querySelectorAll("#results [role=option]").length > 0);
  await palette.keyboard.press("ArrowRight");
  await palette.evaluate("step.list.find(({icon}) => icon === 'move').run()");
  await palette.waitForFunction("step?.type === 'move'");
  await palette.keyboard.type("Pl\u200bain");
  await palette.waitForFunction(text => document.querySelector("#results .empty")?.textContent === text, {}, reason);
  await ctx.shot(palette, "palette-looks-the-same");
  assert.deepEqual(ctx.consoleErrors, []);
}
