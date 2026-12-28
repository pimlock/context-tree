// Tabs whose site doesn't answer: Chrome gives them no address, but says where they are going. An auto-save keeps that, also
// after the user went to another such page, after the worker stopped, and once the window is closed or parked. A link that
// turns out to be a download gets a moment before its window is parked, as closing its tab ends it. A context that has such
// an address all the same opens without it.
import {createServer} from "node:http";

export const launchOptions = {attachWorker: false};

export default async function slowTabs(ctx) {
  const {assert} = ctx;
  const downloads = [];
  const server = createServer((request, response) => {
    if (!request.url.startsWith("/file")) return;
    const send = () => {
      response.writeHead(200, {"content-type": "application/zip", "content-disposition": "attachment"});
      response.end("not really a zip");
    };
    response.on("close", () => downloads.push([request.url, response.writableFinished]));
    setTimeout(send, request.url === "/file-slow" ? 1200 : 0);
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const site = path => `http://127.0.0.1:${server.address().port}/${path}`;
  await ctx.openTab(ctx.pageUrl("Home page"));
  const page = await ctx.openExtensionPage("options.html", {width: 900, height: 700});
  const row = (id, url) => ({
    id,
    parentId: null,
    title: id,
    url,
    active: id === "Start",
    pinned: false,
    folded: false,
    containerId: null,
  });
  const stored = id =>
    page.evaluate(async key => (await browser.storage.local.get("contexts.v1"))["contexts.v1"][key].tabs, id);
  const urls = async id => (await stored(id)).map(({url}) => url);
  const until = async (label, id, expected) => {
    let found;
    for (let attempt = 0; attempt < 80; attempt++) {
      found = await urls(id);
      if (JSON.stringify(found) === JSON.stringify(expected)) return;
      await ctx.settle(100);
    }
    assert.deepEqual(found, expected, label);
  };
  const start = ctx.pageUrl("Start");
  const tabs = [row("Start", start), row("First", site("first"))];
  const {id} = await ctx.call(page, "context.import", {name: "Slow pages", tabs});
  const {windowId} = await ctx.call(page, "context.open", {contextId: id});
  const add = (url, open = windowId, active = false) =>
    page.evaluate(options => browser.tabs.create(options).then(() => {}), {windowId: open, url, active});
  await add(site("link"));
  await until("a tab that the user opened", id, [start, site("first"), site("link")]);

  await page.evaluate(
    async (open, url) => {
      const [, first] = await browser.tabs.query({windowId: open});
      await browser.tabs.update(first.id, {url});
    },
    windowId,
    site("second"),
  );
  // Chrome sends no event for that, so it is saved with the next change in the window.
  await add(site("another"));
  const all = [start, site("second"), site("link"), site("another")];
  await until("the page that the user went to", id, all);

  await ctx.stopServiceWorker(page);
  await add(site("last"));
  await until("after the worker stopped", id, [...all, site("last")]);

  await page.evaluate(open => browser.windows.remove(open), windowId);
  await ctx.settle(1500);
  assert.deepEqual(await urls(id), [...all, site("last")], "after the window was closed");

  const again = await ctx.call(page, "context.open", {contextId: id});
  await ctx.settle(500);
  await ctx.call(page, "context.park", {windowId: again.windowId});
  assert.deepEqual(await urls(id), [...all, site("last")], "after parking");

  // From Chrome's new tab page, whose address the tab keeps until the site answers.
  const own = await page.evaluate(async url => (await browser.windows.create({url})).id, start);
  await ctx.settle(500);
  const bound = await ctx.call(page, "context.bind", {windowId: own, name: "Typed and downloaded"});
  const typed = await page.evaluate(async open => (await browser.tabs.create({windowId: open, active: false})).id, own);
  await until("the new tab", bound.id, [start, "chrome://newtab/"]);
  await page.evaluate((tabId, url) => browser.tabs.update(tabId, {url}).then(() => {}), typed, site("typed"));
  const beside = ctx.pageUrl("Beside");
  await add(beside, own);
  await until("a page opened from the new tab page", bound.id, [start, site("typed"), beside]);

  // A click on a download, and parking right after it.
  await add(site("file-slow"), own, true);
  await ctx.settle(200);
  await ctx.call(page, "context.park", {windowId: own});
  assert.deepEqual(downloads, [["/file-slow", true]], "the download was not cut off");
  assert.deepEqual(await urls(bound.id), [start, site("typed"), beside], "its address is not saved");

  // A context saved with such an address.
  for (const [name, isSelected] of [
    ["Selected", true],
    ["Not selected", false],
  ]) {
    const file = {...row("File", site("file-now")), active: isSelected};
    const list = [{...row("Page", start), active: !isSelected}, file];
    const saved = await ctx.call(page, "context.import", {name, tabs: list});
    const opened = await ctx.call(page, "context.open", {contextId: saved.id});
    await ctx.settle(800);
    const shown = await page.evaluate(
      async open => (await browser.tabs.query({windowId: open})).map(({url}) => url),
      opened.windowId,
    );
    assert.deepEqual(shown, [start], name);
  }
  assert.deepEqual(ctx.consoleErrors, []);
  server.closeAllConnections();
  server.close();
}
