// A tab whose page asks whether to leave it is closed, in Chrome (#587). Chrome answers the close only when the tab is
// gone, so never if the user stays on the page, and the extension then answered nothing more in any window. The build
// stops waiting after five seconds: the other window goes on working while the page asks, a tab whose user stays is
// still there, and one whose user leaves is closed.
export default async function closeTabLeavePrompt(ctx) {
  const {assert, log} = ctx;
  const currentWindow = page => page.evaluate(async () => (await browser.windows.getCurrent()).id);
  // The window's tab strip: each tab's title, with * when it is in a tab group.
  const strip = (page, windowId) =>
    page.evaluate(
      async id =>
        (await browser.tabs.query({windowId: id}))
          .map(tab => `${tab.url.endsWith("/sidebar.html") ? "sidebar" : tab.title}${tab.groupId > 0 ? "*" : ""}`)
          .join(" | "),
      windowId,
    );
  // Sends a request without waiting for it, and notes when the reply comes: {ms, ok, code}.
  const send = (page, label, method, params) =>
    page.evaluate(
      (name, m, p) => {
        window.sent ??= {};
        const start = performance.now();
        window.sent[name] = {pending: true};
        browser.runtime.sendMessage({v: 1, method: m, params: p}).then(reply => {
          window.sent[name] = {ms: Math.round(performance.now() - start), ok: reply.ok, code: reply.code};
        });
      },
      label,
      method,
      params,
    );
  const sent = async (page, label, ms = 3000) => {
    const state = () => page.evaluate(name => window.sent[name], label);
    for (let waited = 0; waited < ms && (await state()).pending; waited += 50) await ctx.settle(50);
    return state();
  };
  // A window with these pages and the sidebar's page, which says which window it is in when it loads.
  const open = async (driver, titles) => {
    const urls = titles.map(title => ctx.pageUrl(title));
    const windowId = await driver.evaluate(
      async list => (await browser.windows.create({url: list, focused: true})).id,
      urls,
    );
    await ctx.settle(1500);
    const sidebar = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 640});
    if ((await currentWindow(sidebar)) !== windowId) {
      await sidebar.evaluate(async id => {
        const tab = await browser.tabs.getCurrent();
        await browser.tabs.move(tab.id, {windowId: id, index: -1});
      }, windowId);
      await sidebar.reload({waitUntil: "load"});
    }
    assert.equal(await currentWindow(sidebar), windowId, "the sidebar belongs to the new window");
    return {windowId, urls, sidebar};
  };
  // The page gets text that it would lose, and asks before it closes. Each prompt waits for the scenario's answer.
  const prompts = [];
  const asks = async url => {
    const page = (await ctx.browser.pages()).find(candidate => candidate.url() === url);
    await page.evaluate(() => {
      const area = document.createElement("textarea");
      area.id = "draft";
      document.body.append(area);
      window.addEventListener("beforeunload", event => {
        if (area.value) event.preventDefault();
      });
    });
    await page.bringToFront();
    await page.click("#draft");
    await page.keyboard.type("Unsaved reply");
    page.on("dialog", dialog => prompts.push({dialog, at: Date.now()}));
    return page;
  };
  const promptShown = async count => {
    for (let i = 0; i < 100 && prompts.length < count; i++) await ctx.settle(50);
    assert.equal(prompts.length, count, "Chrome asks before it closes the page");
    assert.equal(prompts.at(-1).dialog.type(), "beforeunload");
    return prompts.at(-1);
  };
  const statusOf = page => page.$eval("#status", element => element.textContent);
  const untilStatus = async (page, text, ms = 15000) => {
    for (let waited = 0; waited < ms && (await statusOf(page)) !== text; waited += 100) await ctx.settle(100);
    assert.equal(await statusOf(page), text);
  };
  // An answer that takes this long waited for the prompt.
  const ANSWERED_MS = 1000;

  const notes = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 640});
  const notesWindow = await currentWindow(notes);
  await ctx.call(notes, "context.bind", {windowId: notesWindow, name: "Notes"});

  // 1. A tab whose page asks is closed from its window's sidebar. While Chrome asks, the other window is answered.
  const letters = await open(notes, ["Letter draft", "Letter two"]);
  await ctx.call(notes, "context.bind", {windowId: letters.windowId, name: "Letters"});
  await asks(letters.urls[0]);
  const row = '#tree [role=treeitem][aria-label="Letter draft"] > .row';
  const close = async () => {
    await ctx.refocus(letters.sidebar);
    await letters.sidebar.waitForSelector(row);
    await letters.sidebar.hover(row);
    await letters.sidebar.click(`${row} .close-tab`);
  };
  // The sidebar's own words for it, in the form that the language has for the number.
  /* biome-ignore lint/correctness/noUndeclaredVariables: a function of the sidebar's page, where this runs. */
  const closedText = count => letters.sidebar.evaluate(closed => tp("sidebarClosedTabs", closed), count);
  await close();
  const first = await promptShown(1);
  await send(notes, "treeDuring", "tree.get", {windowId: notesWindow, appearance: true});
  await send(notes, "listDuring", "context.list", {windowId: notesWindow});
  const during = {tree: await sent(notes, "treeDuring"), list: await sent(notes, "listDuring")};
  log("the other window's requests while a tab's prompt is open", during);
  assert.ok(during.tree.ok && during.tree.ms < ANSWERED_MS, JSON.stringify(during));
  assert.ok(during.list.ok && during.list.ms < ANSWERED_MS, JSON.stringify(during));

  // 2. Stay on page: Chrome does not tell, so the close gives up after a while, and says that nothing closed.
  await first.dialog.dismiss();
  await untilStatus(letters.sidebar, await closedText(0));
  log("the close said that nothing closed, ms after the prompt", Date.now() - first.at);
  assert.deepEqual((await strip(notes, letters.windowId)).split(" | ").sort(), [
    "Letter draft",
    "Letter two",
    "sidebar",
  ]);
  assert.equal(
    (await ctx.call(notes, "tree.get", {windowId: letters.windowId})).length,
    3,
    "the window is answered again",
  );

  // 3. Close it again, and leave the page: the tab is closed.
  await close();
  const second = await promptShown(2);
  await ctx.settle(500);
  await second.dialog.accept();
  await untilStatus(letters.sidebar, await closedText(1));
  assert.deepEqual((await strip(notes, letters.windowId)).split(" | ").sort(), ["Letter two", "sidebar"]);
  await ctx.refocus(letters.sidebar);
  await ctx.shot(letters.sidebar, "sidebar-after-tab-closed");

  assert.deepEqual(ctx.consoleErrors, []);
}
