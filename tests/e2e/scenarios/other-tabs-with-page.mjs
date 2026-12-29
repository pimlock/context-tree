// A new tab whose page another tab has too gets a note in its row (#517): after a click on a link, from another program,
// and as the first page of an empty new tab. Its button goes to the other tab and closes the new one, a menu asks which one
// if there are several, and a saved one opens its context. In a collapsed branch the note is below the list. A tab that goes
// on to another page has none. Works with --locale pl.
export default async function otherTabsWithPage(ctx) {
  const {assert, log} = ctx;
  const DOCS = ctx.pageUrl("Webhooks API reference");
  const RELEASE = ctx.pageUrl("Release checklist");
  const OTHER = ctx.pageUrl("Status page");
  const control = await ctx.openExtensionPage("options.html", {width: 900, height: 700});
  const call = (method, params) => ctx.call(control, method, params);
  // This window gets the new tabs.
  const page = await ctx.openTab(RELEASE);
  const windowId = await control.evaluate(async () => (await browser.windows.getCurrent()).id);
  const until = async (what, check) => {
    for (let attempt = 0; attempt < 120; attempt++) {
      const value = await check();
      if (value) return value;
      await ctx.settle(50);
    }
    throw new Error(`Timed out: ${what}`);
  };
  const newWindow = async (...urls) => {
    const id = await control.evaluate(async list => (await browser.windows.create({url: list})).id, urls);
    const loaded = tabs => tabs.length === urls.length && tabs.every(tab => tab.url.startsWith("http"));
    await until("the window's tabs", async () => loaded(await call("tree.get", {windowId: id})));
    return id;
  };

  // A parked context, and an open one.
  const parked = await newWindow(OTHER, DOCS);
  await call("context.bind", {windowId: parked, name: "Reading list"});
  await call("context.park", {windowId: parked});
  const payments = await newWindow(OTHER, DOCS);
  await call("context.bind", {windowId: payments, name: "Payments"});
  await call("context.bind", {windowId, name: "Release 2.4"});
  const tree = () => call("tree.get", {windowId});
  const current = async (id = windowId) => (await call("tree.get", {windowId: id})).find(tab => tab.active);
  const parent = (await tree()).find(tab => tab.url === RELEASE);
  await call("tab.focus", {windowId, tabId: parent.id});
  await control.evaluate(id => browser.windows.update(id, {focused: true}), windowId);

  // The sidebar as a page, which shows this window wherever it is. Opening it changes the current tab.
  const openSidebar = async width => {
    const back = await current();
    const page = await ctx.openExtensionPage("sidebar.html", {width, height: 520});
    await ctx.colorScheme(page, "light");
    await call("tab.focus", {windowId, tabId: back.id});
    await page.evaluate(id => {
      window.eval(`windowId = ${id}; focusedWindowId = ${id};`);
      return window.render();
    }, windowId);
    return page;
  };
  const sidebar = await openSidebar(340);
  const note = (page = sidebar) =>
    page.evaluate(() => {
      const box = document.querySelector("#copy-note");
      if (!box || box.hidden) return null;
      const {top, bottom} = box.getBoundingClientRect();
      const title = document.querySelector("#copy-title");
      const main = document.querySelector("main");
      return {
        text: document.querySelector("#copy-text").textContent,
        title: title.checkVisibility() ? title.textContent : null,
        button: document.querySelector("#copy-go").textContent,
        row: box.closest("[data-tab-id]")?.dataset.tabId ?? null,
        inView: top >= 0 && bottom <= innerHeight,
        overflow: main.scrollWidth - main.clientWidth,
      };
    });
  // Chrome gives a page in the background no real clicks.
  const press = selector =>
    ctx.inFirefox ? sidebar.click(selector) : sidebar.evaluate(what => document.querySelector(what).click(), selector);
  const label = (key, ...subs) => sidebar.evaluate((name, values) => window.t(name, values), key, subs);
  const shown = async what => until(`the note ${what}`, () => note());
  const gone = what => until(`no note ${what}`, async () => !(await note()));

  // A click on a link in the page of the parent.
  const click = async url => {
    await page.bringToFront();
    await page.evaluate(href => {
      document.body.innerHTML = `<a id="go" target="_blank" href="${href}">Open</a>`;
    }, url);
    await page.click("#go");
  };

  await click(OTHER.replace("status-page", "status-page-2"));
  await until("a new tab with a page of its own", async () => (await current()).parentId === parent.id);
  await ctx.settle(600);
  assert.equal(await note(), null, "no other tab has the page");
  await call("tab.close", {windowId, tabIds: [(await current()).id]});

  await click(DOCS);
  const several = await shown("for the link's tab");
  log("several", several);
  const child = await current();
  assert.equal(child.parentId, parent.id);
  assert.equal(several.row, child.id);
  assert.equal(several.button, await label("tabCopyChoose"));
  assert.equal(several.title, null);
  assert.ok(several.inView);
  assert.equal(several.overflow, 0);
  await ctx.shot(sidebar, "several");
  await press("#copy-go");
  await until("the menu", () => sidebar.evaluate(() => !document.querySelector("#tab-menu").hidden));
  const items = await sidebar.evaluate(() =>
    [...document.querySelectorAll("#tab-menu button")].map(button => button.firstChild.textContent),
  );
  assert.deepEqual(items, ["Payments", "Reading list"]);
  await ctx.shot(sidebar, "menu");
  await ctx.colorScheme(sidebar, "dark");
  await ctx.shot(sidebar, "menu-dark");
  await press("#tab-menu button");
  await until("the new tab closed", async () => !(await tree()).some(tab => tab.id === child.id));
  assert.equal((await current(payments)).url, DOCS, "the other window shows its tab");
  await gone("after going there");
  await ctx.colorScheme(sidebar, "light");

  // The other window goes on, so that only the saved copy is left. In a collapsed branch, the note is below the list.
  await call("tab.close", {windowId: payments, tabIds: [(await current(payments)).id]});
  await call("tab.open", {windowId, url: OTHER, parentId: parent.id, active: false});
  await call("tab.fold", {windowId, tabId: parent.id, folded: true});
  await click(DOCS);
  const hidden = await shown("below the list");
  log("hidden", hidden);
  assert.equal(hidden.row, null);
  assert.equal(hidden.title, "Webhooks API reference");
  assert.equal(hidden.text, await label("tabCopySaved", "Reading list"));
  assert.equal(hidden.button, await label("tabCopyOpenSaved"));
  assert.ok(hidden.inView);
  await ctx.shot(sidebar, "collapsed");
  await call("tab.fold", {windowId, tabId: parent.id, folded: false});
  await until("the note in the row", async () => (await note())?.row);
  const narrow = await openSidebar(200);
  await until("the note at 200px", async () => (await note(narrow))?.row);
  assert.equal((await note(narrow)).overflow, 0);
  await ctx.shot(narrow, "narrow");
  await narrow.close();

  // On to another page and back.
  const fresh = await current();
  const goTo = url => control.evaluate((id, to) => browser.tabs.update(id, {url: to}), fresh.tabId, url);
  await ctx.settle(5200);
  await goTo(`${OTHER}&x`);
  await gone("on the next page");
  await goTo(DOCS);
  await until("back", async () => (await current()).url === DOCS);
  await ctx.settle(600);
  assert.equal(await note(), null, "a tab that was already used");
  await call("tab.close", {windowId, tabIds: [fresh.id]});

  // From another program: no opener. Then an empty new tab.
  const openAs = url =>
    control.evaluate((id, to) => browser.tabs.create({windowId: id, ...(to && {url: to})}), windowId, url);
  await openAs(DOCS);
  assert.equal((await shown("for a tab without an opener")).text, hidden.text);
  await press("#copy-dismiss");
  await gone("after dismissing it");
  await ctx.settle(600);
  assert.equal(await note(), null, "it stays away");
  await call("tab.close", {windowId, tabIds: [(await current()).id]});

  const empty = await openAs(null);
  await until("an empty tab", async () => (await current()).tabId === empty.id);
  await ctx.settle(600);
  assert.equal(await note(), null, "nothing on an empty page");
  await control.evaluate((id, url) => browser.tabs.update(id, {url}), empty.id, DOCS);
  await shown("for the first page of an empty tab");
  const last = (await current()).id;
  await press("#copy-go");
  const reopened = await until("the parked context's window", async () => {
    const open = (await call("window.list", {})).find(
      win => win.id !== windowId && win.id !== payments && win.contextId,
    );
    return open?.id;
  });
  await until("its tab", async () => (await current(reopened))?.url === DOCS);
  await until("the empty tab's end", async () => !(await tree()).some(tab => tab.id === last));
  assert.ok((await tree()).length, "the window stays open");

  // Duplicate tab is no surprise to the user.
  const docs = await current(reopened);
  await call("tab.duplicate", {windowId: reopened, tabIds: [docs.id]});
  await until("the copy", async () => (await current(reopened)).id !== docs.id);
  await ctx.settle(1000);
  const copy = (await call("tree.get", {windowId: reopened, appearance: true})).find(tab => tab.active);
  assert.equal(copy.newPage, undefined, "a copy that the user made");

  // The palette offers it for any current tab.
  const {copies} = await call("tab.copies", {windowId: reopened, any: true});
  assert.equal(copies[0].tabId, docs.id);
}
