// Tabs whose site doesn't answer: Chrome gives them no address, but says where they are going. An auto-save keeps that, also
// after the user went to another such page, after the worker stopped, and once the window is closed or parked.
import {createServer} from "node:http";

export const launchOptions = {attachWorker: false};

export default async function slowTabs(ctx) {
  const {assert} = ctx;
  const server = createServer(() => {});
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
  const add = url =>
    page.evaluate((open, to) => browser.tabs.create({windowId: open, url: to, active: false}), windowId, url);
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
  assert.deepEqual(ctx.consoleErrors, []);
  server.closeAllConnections();
  server.close();
}
