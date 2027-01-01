// A page that asks whether to leave it, in Chrome (#587). Chrome answers a close in another way than Firefox: at once
// for a window, with the prompt still open, and for a tab only when it is gone. The build waits as the extension does
// in Firefox: a parked window whose user stays on the page is still open, has its tab group again and says so, and is
// parked when the user leaves; a tab whose user stays is still there, and the other window goes on working meanwhile.
export default async function leavePrompts(ctx) {
  const {assert, log} = ctx;
  const message = (page, key, subs = []) => page.evaluate((k, s) => browser.i18n.getMessage(k, s), key, subs);
  const currentWindow = page => page.evaluate(async () => (await browser.windows.getCurrent()).id);
  const windowIds = page => page.evaluate(async () => (await browser.windows.getAll()).map(win => win.id));
  const named = async (page, name) => (await ctx.call(page, "context.list")).find(context => context.name === name);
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

  // 1. "Drafts" has a tab group, and a page that warns before it closes. Park it from its sidebar.
  const drafts = await open(notes, ["Draft reply", "Reply two", "Reply three"]);
  await ctx.call(notes, "context.bind", {windowId: drafts.windowId, name: "Drafts"});
  const tree = await ctx.call(notes, "tree.get", {windowId: drafts.windowId});
  const replies = tree.filter(tab => /^Reply/.test(tab.title)).map(tab => tab.id);
  await ctx.call(notes, "group.create", {windowId: drafts.windowId, tabIds: replies, title: "Replies"});
  const before = await strip(notes, drafts.windowId);
  assert.deepEqual(before.split(" | ").sort(), ["Draft reply", "Reply three*", "Reply two*", "sidebar"]);
  const draft = await asks(drafts.urls[0]);
  const park = async () => {
    await ctx.refocus(drafts.sidebar);
    await drafts.sidebar.waitForSelector("#park:not([disabled])");
    await drafts.sidebar.click("#park");
    await drafts.sidebar.waitForFunction(() => document.querySelector("#park-dialog").open);
    await drafts.sidebar.click("#park-confirm");
  };
  await park();
  const first = await promptShown(1);

  // 2. While Chrome asks, the park has not answered, the context is listed as open, and the other window is answered.
  await send(notes, "list", "context.list", {windowId: notesWindow});
  const list = await sent(notes, "list");
  log("the other window's context.list while the prompt is open", list);
  assert.ok(list.ok && list.ms < ANSWERED_MS, JSON.stringify(list));
  await ctx.settle(1000);
  assert.equal(await statusOf(drafts.sidebar), "", "the park waits for the answer");
  assert.equal((await named(notes, "Drafts")).windowId, drafts.windowId);
  assert.equal(await strip(notes, drafts.windowId), before.replaceAll("*", ""), "the tabs are out of their group");

  // 3. Stay on page: the window says that it is still open, and has its group again.
  await first.dialog.dismiss();
  const stillOpen = [await message(notes, "windowStillOpen", ["Drafts"]), await message(notes, "windowStillOpenHint")];
  await untilStatus(drafts.sidebar, stillOpen.join(""));
  log("the park said that the window is still open, ms after the prompt", Date.now() - first.at);
  assert.ok((await windowIds(notes)).includes(drafts.windowId), "the window stayed open");
  assert.equal(await strip(notes, drafts.windowId), before, "its tabs are back in their group");
  assert.equal((await named(notes, "Drafts")).windowId, drafts.windowId, "and its context is listed as open");
  assert.equal(await draft.$eval("#draft", area => area.value), "Unsaved reply", "the draft is kept");
  await ctx.refocus(drafts.sidebar);
  await drafts.sidebar.waitForFunction(() => document.querySelector("#tree [data-group-id]"));
  await ctx.shot(drafts.sidebar, "parked-window-after-stay");

  // 4. Park it again, and leave the page: the window closes, and its context is parked with its group.
  await park();
  const second = await promptShown(2);
  await ctx.settle(500);
  await second.dialog.accept();
  for (let i = 0; i < 100 && (await windowIds(notes)).includes(drafts.windowId); i++) await ctx.settle(100);
  assert.equal((await windowIds(notes)).includes(drafts.windowId), false, "the window is gone");
  await ctx.settle(1000);
  const parked = await named(notes, "Drafts");
  assert.equal(parked.windowId, null, "the context is parked");
  const saved = (await ctx.savedContexts(notes))[parked.id];
  assert.deepEqual(
    saved.groups.map(group => group.title),
    ["Replies"],
  );
  assert.equal(saved.tabs.filter(tab => tab.groupId).length, 2);

  // 5. A tab whose page asks is closed from its window's sidebar. While Chrome asks, the other window is answered.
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
  const closedText = count =>
    message(notes, count === 1 ? "sidebarClosedTabs_one" : "sidebarClosedTabs_other", [String(count)]);
  await close();
  const third = await promptShown(3);
  await send(notes, "treeDuring", "tree.get", {windowId: notesWindow, appearance: true});
  await send(notes, "listDuring", "context.list", {windowId: notesWindow});
  const during = {tree: await sent(notes, "treeDuring"), list: await sent(notes, "listDuring")};
  log("the other window's requests while a tab's prompt is open", during);
  assert.ok(during.tree.ok && during.tree.ms < ANSWERED_MS, JSON.stringify(during));
  assert.ok(during.list.ok && during.list.ms < ANSWERED_MS, JSON.stringify(during));

  // 6. Stay on page: Chrome does not tell, so the close gives up after a while, and says that nothing closed.
  await third.dialog.dismiss();
  await untilStatus(letters.sidebar, await closedText(0));
  log("the close said that nothing closed, ms after the prompt", Date.now() - third.at);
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

  // 7. Close it again, and leave the page: the tab is closed.
  await close();
  const fourth = await promptShown(4);
  await ctx.settle(500);
  await fourth.dialog.accept();
  await untilStatus(letters.sidebar, await closedText(1));
  assert.deepEqual((await strip(notes, letters.windowId)).split(" | ").sort(), ["Letter two", "sidebar"]);
  await ctx.refocus(letters.sidebar);
  await ctx.shot(letters.sidebar, "sidebar-after-tab-closed");

  assert.deepEqual(ctx.consoleErrors, []);
}
