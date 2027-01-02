// While a page of a tab that is being closed asks whether to leave it, the sidebar and the palette of another window go
// on working: the close waits for the answer outside the background's queue, for as long as the user takes. After "Stay
// on page" the tab is where it was, in its group, and after "Leave page" it is closed, as before. Works with --locale pl
// too.
export default async function closeTabLeavePrompt(ctx) {
  const {assert, log} = ctx;
  const currentWindow = page => page.evaluate(async () => (await browser.windows.getCurrent()).id);
  const named = async (page, name) => (await ctx.call(page, "context.list")).find(context => context.name === name);
  // The window's tab strip: each tab's title, with * when it is in a tab group of Firefox.
  const strip = (page, windowId) =>
    page.evaluate(
      async id =>
        (await browser.tabs.query({windowId: id}))
          .map(tab => `${tab.url.endsWith("/sidebar.html") ? "sidebar" : tab.title}${tab.groupId > 0 ? "*" : ""}`)
          .join(" | "),
      windowId,
    );
  // Sends what a sidebar asks for when it refreshes, from `page`, without waiting for the answers, and notes how long
  // each takes, in ms. Before this change they came only after the prompt was answered.
  const startRefresh = (page, label, windowId) =>
    page.evaluate(
      (name, id) => {
        window.refreshes ??= {};
        const times = {};
        window.refreshes[name] = times;
        void (async () => {
          for (const [method, params] of [
            ["tree.get", {windowId: id, appearance: true}],
            ["context.list", {windowId: id}],
          ]) {
            const start = performance.now();
            const reply = await browser.runtime.sendMessage({v: 1, method, params});
            times[method] = reply.ok ? Math.round(performance.now() - start) : `failed: ${reply.error}`;
          }
        })();
      },
      label,
      windowId,
    );
  // The times of that refresh, once both answers are there or `ms` have passed.
  const refreshed = async (page, label, ms = 3000) => {
    const times = () => page.evaluate(name => window.refreshes[name], label);
    for (let waited = 0; waited < ms && Object.keys(await times()).length < 2; waited += 50) await ctx.settle(50);
    return times();
  };
  const refreshTimes = async (page, label, windowId) => {
    await startRefresh(page, label, windowId);
    return refreshed(page, label);
  };
  // "In well under a second": the first answer can wait for the quarter of a second that the close keeps the queue.
  const ANSWERED_MS = 1000;
  const isAnswered = (times, when) => {
    for (const method of ["tree.get", "context.list"]) {
      assert.ok(times[method] < ANSWERED_MS, `${method} ${when}: ${JSON.stringify(times)}`);
    }
  };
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
  const sent = page => page.evaluate(() => window.sent ?? {});

  // 1. Two windows with a context each. "Drafts" has a tab group with a page that warns before it closes.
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
  assert.equal(await currentWindow(drafts), draftsWindow, "this sidebar belongs to the window whose tab is closed");
  await ctx.call(drafts, "context.bind", {windowId: draftsWindow, name: "Drafts"});
  const tree = await ctx.call(drafts, "tree.get", {windowId: draftsWindow});
  const replies = tree.filter(tab => /^(Draft reply|Reply two)$/.test(tab.title)).map(tab => tab.id);
  assert.equal(replies.length, 2);
  await ctx.call(drafts, "group.create", {windowId: draftsWindow, tabIds: replies, title: "Replies"});
  const before = "Draft reply* | Reply two* | Reply three | sidebar";
  assert.equal(await strip(drafts, draftsWindow), before);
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
  const row = '#tree [role=treeitem][aria-label="Draft reply"] > .row';
  const status = () => drafts.$eval("#status", element => element.textContent);
  // The sidebar's own words for it, in the form that the language has for the number.
  /* biome-ignore lint/correctness/noUndeclaredVariables: a function of the sidebar's page, where this runs. */
  const closedText = count => drafts.evaluate(closed => tp("sidebarClosedTabs", closed), count);
  await notes.waitForSelector("#tree [role=treeitem]");
  // "+ New tab" in the other sidebar: until the new tab's row is there, in ms.
  const rows = () => notes.$$eval("#tree [role=treeitem]", items => items.length);
  const newTabRow = async () => {
    const start = await rows();
    const clicked = Date.now();
    await notes.click("#new-tab");
    for (let i = 0; i < 100 && (await rows()) <= start; i++) await ctx.settle(50);
    assert.equal(await rows(), start + 1, "the new tab has a row");
    return Date.now() - clicked;
  };
  await ctx.refocus(notes);
  log("the other window with no prompt open, ms", await refreshTimes(notes, "quiet", notesWindow));

  // 2. Close the page's tab with the close button of its row in the window's sidebar. While Firefox asks, the other
  // window's sidebar is answered, and goes on being so for longer than a window's close waits.
  await ctx.refocus(drafts);
  await drafts.waitForSelector(row);
  await drafts.hover(row);
  await drafts.click(`${row} .close-tab`);
  const first = await promptShown(1);
  const during = await refreshTimes(notes, "during", notesWindow);
  const later = await refreshTimes(notes, "later", notesWindow);
  log("the other window's refresh while the prompt is open, ms", {
    atOnce: during,
    later,
    sinceThePrompt: Date.now() - first.at,
  });
  isAnswered(during, "as the prompt appears");
  isAnswered(later, "right after that");
  // What names the tab's own window waits for the answer, as it did before.
  await send(notes, "ownTree", "tree.get", {windowId: draftsWindow});
  await ctx.refocus(notes);
  const newRow = await newTabRow();
  log("a new tab's row in the other sidebar while the prompt is open, ms", newRow);
  await ctx.shot(notes, "other-sidebar-during-prompt");
  await ctx.settle(Math.max(0, 6500 - (Date.now() - first.at)));
  const afterSix = await refreshTimes(notes, "afterSix", notesWindow);
  log("the same more than six seconds after the prompt appeared, ms", {
    times: afterSix,
    sinceThePrompt: Date.now() - first.at,
    ownTree: (await sent(notes)).ownTree,
  });
  isAnswered(afterSix, "six seconds into the prompt");
  assert.equal((await sent(notes)).ownTree.pending, true, "a request for the tab's own window waits for the answer");
  assert.equal(await status(), "", "and so does the close: its sidebar says nothing yet");
  assert.equal(
    await strip(notes, draftsWindow),
    before,
    "the tab is in its group while its page asks: the group stays",
  );

  // 3. Stay on page: the sidebar says that nothing closed, and the tab is where it was, with its text.
  await first.dialog.dismiss();
  const none = await closedText(0);
  for (let i = 0; i < 100 && (await status()) !== none; i++) await ctx.settle(100);
  assert.equal(await status(), none);
  assert.equal(await strip(notes, draftsWindow), before);
  assert.equal(await draft.$eval("#draft", area => area.value), "Unsaved reply", "the draft is kept");
  for (let i = 0; i < 50 && (await sent(notes)).ownTree.pending; i++) await ctx.settle(100);
  assert.equal((await sent(notes)).ownTree.ok, true, "what waited for the window is answered");
  await ctx.refocus(drafts);
  await drafts.waitForSelector(row);
  await ctx.shot(drafts, "own-sidebar-after-stay");

  // 4. Close it again, with the keyboard. While Firefox asks, the other window's palette lists this window's tabs.
  await ctx.refocus(notes);
  const palette = await ctx.openExtensionPage("contexts.html#tabs", {width: 780, height: 580});
  await ctx.paletteLoaded(palette);
  assert.equal(await currentWindow(palette), notesWindow, "the palette belongs to the other window");
  await ctx.refocus(drafts);
  // A click on a row shows its tab, so the sidebar's own tab comes to the front again before the keys.
  await drafts.click('#tree [role=treeitem][aria-label="Reply three"] .tab');
  await ctx.refocus(drafts);
  await ctx.settle(500);
  await drafts.keyboard.press("Home");
  for (let i = 0; i < 20; i++) {
    if ((await drafts.evaluate(() => document.activeElement.getAttribute("aria-label"))) === "Draft reply") break;
    await drafts.keyboard.press("ArrowDown");
  }
  assert.match(await ctx.focused(drafts), /Draft reply/);
  await drafts.keyboard.press("Delete");
  const second = await promptShown(2);
  const again = await refreshTimes(notes, "again", notesWindow);
  log("the other window's refresh while the second prompt is open, ms", again);
  isAnswered(again, "as the second prompt appears");
  await ctx.refocus(palette);
  const typed = Date.now();
  await palette.click("#search");
  await palette.keyboard.type("reply");
  await palette.waitForFunction(
    () => [...document.querySelectorAll("#results [role=option]")].some(option => /Reply two/.test(option.textContent)),
    {timeout: 10000},
  );
  log("the other window's palette lists the tabs of the window that asks, ms", {
    listed: Date.now() - typed,
    sinceThePrompt: Date.now() - second.at,
  });
  assert.equal(await status(), "", "the close still waits");
  await ctx.shot(palette, "other-palette-during-prompt");

  // 5. Leave page: the tab is closed, its sidebar says so, and Firefox can reopen it.
  await second.dialog.accept();
  const one = await closedText(1);
  for (let i = 0; i < 100 && (await status()) !== one; i++) await ctx.settle(100);
  assert.equal(await status(), one);
  assert.equal(await strip(notes, draftsWindow), "Reply two* | Reply three | sidebar");
  const closed = await notes.evaluate(async () =>
    (await browser.sessions.getRecentlyClosed()).flatMap(({tab}) => (tab ? [tab.title] : [])),
  );
  assert.ok(closed.includes("Draft reply"), `Firefox lists the closed tab: ${closed}`);
  assert.equal((await named(notes, "Drafts")).windowId, draftsWindow);
  await ctx.refocus(drafts);
  await ctx.settle(300);
  assert.match(await ctx.focused(drafts), /treeitem/, "the keyboard is still in the tree");
  await ctx.shot(drafts, "own-sidebar-after-leave");

  assert.deepEqual(ctx.consoleErrors, []);
}
