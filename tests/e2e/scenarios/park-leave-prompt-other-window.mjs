// While a page of one window asks whether to leave it, the sidebar and the palette of another window go on working:
// the park waits for the answer outside the background's queue. After "Stay on page" the window is as before, with its
// tab group, and after "Leave page" its context is parked with that group. Works with --locale pl too.
export default async function parkLeavePromptOtherWindow(ctx) {
  const {assert, log} = ctx;
  const message = (page, key, subs = []) => page.evaluate((k, s) => browser.i18n.getMessage(k, s), key, subs);
  const currentWindow = page => page.evaluate(async () => (await browser.windows.getCurrent()).id);
  const windowIds = page => page.evaluate(async () => (await browser.windows.getAll()).map(win => win.id));
  const named = async (page, name) => (await ctx.call(page, "context.list")).find(context => context.name === name);
  // How many tabs of the window are in a tab group of Firefox.
  const grouped = (page, windowId) =>
    page.evaluate(
      async id => (await browser.tabs.query({windowId: id})).filter(tab => tab.groupId > 0).length,
      windowId,
    );
  // How long the background takes to answer what a sidebar asks for when it refreshes, sent from `page`, in ms.
  const refreshTimes = (page, windowId) =>
    page.evaluate(async id => {
      const times = {};
      for (const [method, params] of [
        ["tree.get", {windowId: id, appearance: true}],
        ["context.list", {windowId: id}],
      ]) {
        const start = performance.now();
        const reply = await browser.runtime.sendMessage({v: 1, method, params});
        if (!reply.ok) throw new Error(`${method}: ${reply.error}`);
        times[method] = Math.round(performance.now() - start);
      }
      return times;
    }, windowId);
  // An answer that takes this long is one that waited for the prompt: the whole wait is five seconds.
  const ANSWERED_MS = 1500;

  // 1. Two windows with a context each. "Drafts" has a tab group, and a page that warns before it closes.
  const notes = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 640});
  const notesWindow = await currentWindow(notes);
  await ctx.call(notes, "context.bind", {windowId: notesWindow, name: "Notes"});
  const draftUrl = ctx.pageUrl("Draft reply");
  const draftsWindow = await notes.evaluate(
    async urls => (await browser.windows.create({url: urls, focused: true})).id,
    [draftUrl, ctx.pageUrl("Reply two"), ctx.pageUrl("Reply three")],
  );
  await ctx.settle(1500);
  const drafts = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 640});
  assert.equal(await currentWindow(drafts), draftsWindow, "this sidebar belongs to the window that will be parked");
  await ctx.call(drafts, "context.bind", {windowId: draftsWindow, name: "Drafts"});
  const tree = await ctx.call(drafts, "tree.get", {windowId: draftsWindow});
  const replies = tree.filter(tab => /^Reply/.test(tab.title)).map(tab => tab.id);
  assert.equal(replies.length, 2);
  await ctx.call(drafts, "group.create", {windowId: draftsWindow, tabIds: replies, title: "Replies"});
  assert.equal(await grouped(drafts, draftsWindow), 2);
  const draft = (await ctx.browser.pages()).find(candidate => candidate.url() === draftUrl);
  await draft.evaluate(() => {
    const area = document.createElement("textarea");
    area.id = "draft";
    document.body.append(area);
    window.addEventListener("beforeunload", event => {
      if (area.value) event.preventDefault();
    });
  });
  await draft.bringToFront();
  await draft.click("#draft");
  await draft.keyboard.type("Unsaved reply");
  // The scenario answers each prompt when it has looked at the other window.
  const prompts = [];
  draft.on("dialog", dialog => prompts.push({dialog, at: Date.now()}));
  const promptShown = async count => {
    for (let i = 0; i < 100 && prompts.length < count; i++) await ctx.settle(50);
    assert.equal(prompts.length, count, "Firefox asks before it closes the page");
    assert.equal(prompts.at(-1).dialog.type(), "beforeunload");
    return prompts.at(-1);
  };
  // The sidebar's park button, then Park in the extension's own question.
  const park = async () => {
    await ctx.refocus(drafts);
    await drafts.waitForSelector("#park:not([disabled])");
    await drafts.click("#park");
    await drafts.waitForFunction(() => document.querySelector("#park-dialog").open);
    await drafts.click("#park-confirm");
  };
  await notes.waitForSelector("#tree [role=treeitem]");
  // "+ New tab" in the other sidebar: until the new tab's row is there, in ms. The new tab comes to the front, and a
  // page in a tab behind it is slow to wait in.
  const rows = () => notes.$$eval("#tree [role=treeitem]", items => items.length);
  const newTabRow = async () => {
    const before = await rows();
    const clicked = Date.now();
    await notes.click("#new-tab");
    for (let i = 0; i < 100 && (await rows()) <= before; i++) await ctx.settle(50);
    assert.equal(await rows(), before + 1, "the new tab has a row");
    return Date.now() - clicked;
  };
  await ctx.refocus(notes);
  const quiet = {...(await refreshTimes(notes, notesWindow)), newTabRow: await newTabRow()};
  log("the other window with no prompt open, ms", quiet);

  // 2. Park "Drafts" from its sidebar. While Firefox asks, the other window's sidebar is answered, at first once the
  // close has had the quarter of a second in which most windows are gone, and then at once.
  await park();
  const first = await promptShown(1);
  const during = await refreshTimes(notes, notesWindow);
  const later = await refreshTimes(notes, notesWindow);
  const asked = Date.now() - first.at;
  log("the other window's refresh while the prompt is open, ms", {atOnce: during, later, sinceThePrompt: asked});
  assert.ok(during["tree.get"] < ANSWERED_MS, `tree.get took ${during["tree.get"]} ms during the prompt`);
  assert.ok(during["context.list"] < ANSWERED_MS, `context.list took ${during["context.list"]} ms during the prompt`);
  assert.ok(asked < 4000, `the answers came while the park still waited (${asked} ms after the prompt)`);
  // The other sidebar works: "+ New tab" opens a tab, and its row appears.
  await ctx.refocus(notes);
  const row = await newTabRow();
  log("a new tab's row in the other sidebar while the prompt is open, ms", {
    row,
    sinceThePrompt: Date.now() - first.at,
  });
  assert.equal(await grouped(notes, draftsWindow), 0, "the closing window's tabs are out of their group meanwhile");
  assert.equal((await ctx.savedContexts(notes))[(await named(notes, "Drafts")).id].groups?.length, 1);
  await ctx.refocus(notes);
  await ctx.shot(notes, "other-sidebar-during-prompt");

  // 3. Stay on page: the window says that it is still open, and has its group again.
  await first.dialog.dismiss();
  const stillOpen = [await message(notes, "windowStillOpen", ["Drafts"]), await message(notes, "windowStillOpenHint")];
  const status = () => drafts.$eval("#status", element => element.textContent);
  for (let i = 0; i < 150 && (await status()) !== stillOpen.join(""); i++) await ctx.settle(100);
  assert.equal(await status(), stillOpen.join(""));
  assert.ok((await windowIds(notes)).includes(draftsWindow), "the window stayed open");
  assert.equal(await grouped(notes, draftsWindow), 2, "its tabs are back in their group");
  assert.equal(await draft.$eval("#draft", area => area.value), "Unsaved reply", "the draft is kept");
  assert.equal((await named(notes, "Drafts")).windowId, draftsWindow);
  await ctx.refocus(drafts);
  await drafts.waitForFunction(() => document.querySelector("#tree [data-group-id]"));
  await ctx.shot(drafts, "parked-window-after-stay");

  // 4. Park it again. While Firefox asks, the other window's palette lists its tabs.
  await ctx.refocus(notes);
  const palette = await ctx.openExtensionPage("contexts.html#tabs", {width: 780, height: 580});
  await ctx.paletteLoaded(palette);
  assert.equal(await currentWindow(palette), notesWindow, "the palette belongs to the other window");
  await park();
  const second = await promptShown(2);
  const again = await refreshTimes(notes, notesWindow);
  log("the other window's refresh while the second prompt is open, ms", again);
  assert.ok(again["tree.get"] < ANSWERED_MS && again["context.list"] < ANSWERED_MS, JSON.stringify(again));
  await ctx.refocus(palette);
  const typed = Date.now();
  await palette.click("#search");
  await palette.keyboard.type("reply");
  await palette.waitForFunction(
    () => [...document.querySelectorAll("#results [role=option]")].some(option => /Reply two/.test(option.textContent)),
    {timeout: 10000},
  );
  const listed = Date.now() - typed;
  const sincePrompt = Date.now() - second.at;
  log("the other window's palette lists the closing window's tabs, ms", {listed, sinceThePrompt: sincePrompt});
  assert.ok(
    sincePrompt < 4500,
    `the palette answered while the park still waited (${sincePrompt} ms after the prompt)`,
  );
  await ctx.shot(palette, "other-palette-during-prompt");

  // 5. Leave page: the window closes, and its context is parked with its group.
  await second.dialog.accept();
  for (let i = 0; i < 100 && (await windowIds(notes)).includes(draftsWindow); i++) await ctx.settle(100);
  assert.equal((await windowIds(notes)).includes(draftsWindow), false, "the window is gone");
  const parked = await named(notes, "Drafts");
  assert.equal(parked.windowId, null, "the context is parked");
  // The draft page, the two replies and the sidebar's own tab.
  assert.equal(parked.tabs, 4);
  const saved = (await ctx.savedContexts(notes))[parked.id];
  assert.deepEqual(
    saved.groups.map(group => group.title),
    ["Replies"],
  );
  assert.equal(saved.tabs.filter(tab => tab.groupId).length, 2);
  await ctx.refocus(notes);
  await ctx.shot(notes, "other-sidebar-after-leave");

  assert.deepEqual(ctx.consoleErrors, []);
}
