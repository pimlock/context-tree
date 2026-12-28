import {createServer} from "node:http";
import {mkdtempSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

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

  // Firefox can keep a window whose last tab closes, and puts a new tab there, which can be another extension's page. The
  // blank window that parking the last one left closes all the same, and is not in the list of closed windows.
  const folder = mkdtempSync(join(tmpdir(), "new-tab-"));
  const manifest = {
    manifest_version: 2,
    name: "New tab page",
    version: "1",
    chrome_url_overrides: {newtab: "new.html"},
    browser_specific_settings: {gecko: {id: "new-tab@test"}},
  };
  writeFileSync(join(folder, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(folder, "new.html"), "<!doctype html><title>New tab</title><script src=new.js></script>");
  // What the page does: nothing, go on to a site, or take another address each time.
  // A site that takes four seconds, longer than Context Tree waits at once (#482).
  const slowSite = createServer((_request, response) => {
    response.writeHead(200, {"content-type": "text/html; charset=utf-8"});
    response.write("<!doctype html><title>Slow home</title>");
    setTimeout(() => response.end("<p>Here"), 4000);
  });
  await new Promise(done => slowSite.listen(0, "127.0.0.1", done));
  const newTabPages = {
    "Firefox's own page": null,
    "an extension's page": "",
    "a page that goes on to a site": `location.replace(${JSON.stringify(ctx.pageUrl("Home"))});`,
    "a page with another address each time": "location.hash = Math.random();",
    "a page that goes on to a slow site": `location.replace("http://127.0.0.1:${slowSite.address().port}/");`,
  };
  const script = join(folder, "new.js");
  writeFileSync(script, "");
  const installs = `(async () => {
    const {AddonManager} = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
    const {AboutNewTab} = ChromeUtils.importESModule("resource:///modules/AboutNewTab.sys.mjs");
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(${JSON.stringify(folder)});
    await AddonManager.installTemporaryAddon(file);
    for (let i = 0; i < 100 && !AboutNewTab.newTabURL.endsWith("/new.html"); i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return AboutNewTab.newTabURL;
  })()`;
  const address = await page.evaluate(async () => {
    const url = browser.runtime.getURL("options.html#tabs");
    await browser.windows.create({type: "popup", url, width: 700, height: 600});
    return url;
  });
  const control = await ctx.openedPage(address);
  const kept = await openContext("Kept");
  const {id: keptId} = (await ctx.call(control, "context.list")).find(({windowId}) => windowId === kept);
  await control.evaluate(async id => {
    for (const win of await browser.windows.getAll({windowTypes: ["normal"]})) {
      if (win.id !== id) await browser.windows.remove(win.id);
    }
  }, kept);
  const normal = () => control.evaluate(() => browser.windows.getAll({populate: true, windowTypes: ["normal"]}));
  const inContext = async () => (await ctx.call(control, "context.list")).find(({id}) => id === keptId).windowId;
  await ctx.inFirefox('Services.prefs.setBoolPref("browser.tabs.closeWindowWithLastTab", false); 1');
  // Windows that the user closed. Firefox keeps only a few of them.
  await control.evaluate(
    async addresses => {
      for (const url of addresses) {
        const {id} = await browser.windows.create({url});
        while ((await browser.tabs.query({windowId: id}))[0].status !== "complete") {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        await new Promise(resolve => setTimeout(resolve, 300));
        await browser.windows.remove(id);
      }
    },
    Array.from({length: 6}, (_, index) => ctx.pageUrl(`Closed ${index}`)),
  );
  const listed = () =>
    control.evaluate(async () =>
      (await browser.sessions.getRecentlyClosed()).flatMap(({window}) => (window ? [window.sessionId] : [])),
    );
  for (const [kind, code] of Object.entries(newTabPages)) {
    if (code === "") assert.match(await ctx.inFirefox(installs), /^moz-extension:.*new\.html$/);
    if (code) writeFileSync(script, code);
    await ctx.call(control, "context.park", {windowId: await inContext()});
    await settled("the spare window", async () => (await normal()).length === 1 && (await inContext()) === null);
    await ctx.settle(500);
    const before = await listed();
    await ctx.call(control, "context.open", {contextId: keptId});
    await settled("only one window", async () => (await normal()).length === 1);
    await ctx.settle(1500);
    const left = (await normal()).map(({id, tabs}) => [id, tabs.length]);
    assert.deepEqual(left, [[await inContext(), TABS]], `only the context's window is open, with ${kind}`);
    assert.deepEqual(await listed(), before, `Firefox's list of closed windows is the same, with ${kind}`);
    log(kind, before.length);
  }
  slowSite.close();
  assert.deepEqual(ctx.consoleErrors, []);
}
