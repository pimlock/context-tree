// What happens in the window that is being parked while its page asks whether to leave, as the user can cause it in
// Firefox itself: a closed tab of its group is reopened there, and a new tab opens there. After "Stay on page" the
// reopened tab is in its group, at its place, and saved so, also for a request that waited. Then a second park, during
// which a request from the window's own sidebar and two from the other window wait for the answer, and "Leave page".
export default async function closingWindowEvents(ctx) {
  const {assert, log} = ctx;
  const currentWindow = page => page.evaluate(async () => (await browser.windows.getCurrent()).id);
  const windowIds = page => page.evaluate(async () => (await browser.windows.getAll()).map(win => win.id));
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
  // The same for what the context has saved, and its groups.
  const saved = async (page, name) => {
    const context = Object.values(await ctx.savedContexts(page)).find(item => item.name === name);
    if (!context) return "(none)";
    const tabs = context.tabs.map(
      tab => `${tab.url.endsWith("/sidebar.html") ? "sidebar" : tab.label || tab.title}${tab.groupId ? "*" : ""}`,
    );
    return `${tabs.join(" | ")} || groups: ${(context.groups ?? []).map(group => group.title).join(",") || "-"}`;
  };
  // The tabs that are recorded as closed with their group.
  const records = page =>
    page.evaluate(async () => {
      const {"closedGroups.v1": stored = []} = await browser.storage.local.get("closedGroups.v1");
      return stored
        .map(({group, tabIds, open}) => `${group.title}: ${tabIds.length}${open ? ", open" : ""}`)
        .join("; ");
    });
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
  // The same for the tree of a window, as the request gets it: each tab's title, with * when it is in a group.
  const sendTree = (page, label, windowId) =>
    page.evaluate(
      (name, id) => {
        window.sent ??= {};
        window.sent[name] = {pending: true};
        browser.runtime.sendMessage({v: 1, method: "tree.get", params: {windowId: id}}).then(reply => {
          const titles = (reply.result ?? []).map(
            node => `${node.url.endsWith("/sidebar.html") ? "sidebar" : node.title}${node.groupId ? "*" : ""}`,
          );
          window.sent[name] = {ok: reply.ok, tree: titles.join(" | ")};
        });
      },
      label,
      windowId,
    );
  const until = async (read, expected, tries = 100) => {
    let value = await read();
    for (let i = 0; i < tries && value !== expected; i++) {
      await ctx.settle(100);
      value = await read();
    }
    return value;
  };

  // 1. Two windows. "Drafts" has a group of three replies and a page that warns before it closes.
  const notes = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 640});
  const notesWindow = await currentWindow(notes);
  await ctx.call(notes, "context.bind", {windowId: notesWindow, name: "Notes"});
  const draftUrl = ctx.pageUrl("Draft reply");
  const draftsWindow = await notes.evaluate(
    async urls => (await browser.windows.create({url: urls, focused: true})).id,
    [draftUrl, ctx.pageUrl("Reply two"), ctx.pageUrl("Reply three"), ctx.pageUrl("Reply four")],
  );
  await ctx.settle(2000);
  const drafts = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 640});
  assert.equal(await currentWindow(drafts), draftsWindow);
  await ctx.call(drafts, "context.bind", {windowId: draftsWindow, name: "Drafts"});
  const tree = await ctx.call(drafts, "tree.get", {windowId: draftsWindow});
  const replies = tree.filter(tab => /^Reply/.test(tab.title));
  assert.equal(replies.length, 3);
  await ctx.call(drafts, "group.create", {
    windowId: draftsWindow,
    tabIds: replies.map(tab => tab.id),
    title: "Replies",
  });
  await ctx.settle(1500);
  // "Reply three" closes as in Firefox's tab strip, so that Firefox can reopen it.
  const three = replies.find(tab => tab.title === "Reply three");
  await notes.evaluate(id => browser.tabs.remove(id), three.tabId);
  await ctx.settle(2500);
  const closedSession = await notes.evaluate(async id => {
    const closed = await browser.sessions.getRecentlyClosed();
    return closed.find(entry => entry.tab?.windowId === id && /Reply three/.test(entry.tab.title))?.tab.sessionId;
  }, draftsWindow);
  assert.ok(closedSession, "Firefox lists the closed tab");
  assert.equal(await strip(notes, draftsWindow), "Draft reply | Reply two* | Reply four* | sidebar");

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
  const prompts = [];
  draft.on("dialog", dialog => prompts.push({dialog, at: Date.now()}));
  const promptShown = async count => {
    for (let i = 0; i < 100 && prompts.length < count; i++) await ctx.settle(50);
    assert.equal(prompts.length, count, "Firefox asks before it closes the page");
    return prompts.at(-1);
  };
  const park = async () => {
    await ctx.refocus(drafts);
    await drafts.waitForSelector("#park:not([disabled])");
    await drafts.click("#park");
    await drafts.waitForFunction(() => document.querySelector("#park-dialog").open);
    await drafts.click("#park-confirm");
  };

  // 2. Park. While Firefox asks, the closed tab is reopened in the closing window, and a new tab opens there.
  await park();
  const first = await promptShown(1);
  await ctx.settle(400);
  await send(notes, "treeOfTheOtherWindow", "tree.get", {windowId: notesWindow, appearance: true});
  const restored = await notes.evaluate(async session => {
    const {tab} = await browser.sessions.restore(session);
    return {windowId: tab.windowId, title: tab.title};
  }, closedSession);
  assert.deepEqual(restored, {windowId: draftsWindow, title: "Reply three"});
  await notes.evaluate(
    (id, url) => browser.tabs.create({windowId: id, url, active: false}),
    draftsWindow,
    ctx.pageUrl("Opened during the prompt"),
  );
  await ctx.settle(600);
  // A request about the closing window, sent after the tab came back. It waits for the answer to the prompt.
  await sendTree(notes, "treeOfTheClosingWindow", draftsWindow);
  await ctx.settle(600);
  const during = {
    sinceThePrompt: Date.now() - first.at,
    strip: await strip(notes, draftsWindow),
    saved: await saved(notes, "Drafts"),
    records: await records(notes),
    sent: await sent(notes),
  };
  log("during the first prompt", during);
  assert.ok(during.sinceThePrompt < 4500, `within the wait (${during.sinceThePrompt} ms after the prompt)`);
  assert.equal(
    during.strip,
    "Draft reply | Reply two | Reply three | Reply four | sidebar | Opened during the prompt",
    "nothing is grouped before the answer",
  );
  assert.equal(during.saved, "Draft reply | Reply two* | Reply four* | sidebar || groups: Replies");
  assert.equal(during.sent.treeOfTheOtherWindow.ok, true, "the other window is answered");
  assert.equal(during.sent.treeOfTheClosingWindow.pending, true, "a request about the closing window waits");

  // 3. Stay on page. The reopened tab is in its group, at its place, and saved so.
  await first.dialog.dismiss();
  const status = () => drafts.$eval("#status", element => element.textContent);
  for (let i = 0; i < 150 && !/Drafts/.test(await status()); i++) await ctx.settle(100);
  assert.match(await status(), /Drafts/, "the window says that it is still open");
  const afterStay = "Draft reply | Reply two* | Reply three* | Reply four* | sidebar | Opened during the prompt";
  for (let i = 0; i < 100 && (await sent(notes)).treeOfTheClosingWindow.pending; i++) await ctx.settle(50);
  assert.deepEqual(
    (await sent(notes)).treeOfTheClosingWindow,
    {ok: true, tree: afterStay},
    "the request that waited finds the window as it stays",
  );
  assert.equal(await until(() => strip(notes, draftsWindow), afterStay), afterStay);
  assert.equal(
    await until(() => saved(notes, "Drafts"), `${afterStay} || groups: Replies`),
    `${afterStay} || groups: Replies`,
  );
  assert.equal(await records(notes), "", "no tab is still recorded as closed");
  assert.equal(await draft.$eval("#draft", area => area.value), "Unsaved reply", "the draft is kept");
  await ctx.refocus(drafts);
  await ctx.shot(drafts, "closing-window-after-stay");
  // The next tab that opens anywhere changes nothing there.
  await notes.evaluate(
    (id, url) => browser.tabs.create({windowId: id, url, active: false}),
    notesWindow,
    ctx.pageUrl("Later tab"),
  );
  await ctx.settle(3000);
  assert.equal(await strip(notes, draftsWindow), afterStay);

  // 4. Park again. While Firefox asks, three requests that are about the closing window or its context wait: one from
  // its own sidebar, two from the other window. One that is about neither is answered.
  const draftsContext = await named(notes, "Drafts");
  const two = (await ctx.call(drafts, "tree.get", {windowId: draftsWindow})).find(tab => tab.title === "Reply two");
  const later = (await ctx.call(notes, "tree.get", {windowId: notesWindow})).find(tab => tab.title === "Later tab");
  await park();
  const second = await promptShown(2);
  await ctx.settle(400);
  await send(drafts, "noteFromItsOwnSidebar", "tab.note.set", {windowId: draftsWindow, tabId: two.id, note: "Late"});
  await send(notes, "rename", "context.rename", {contextId: draftsContext.id, name: "Drafts renamed"});
  await send(notes, "moveIntoItsContext", "tab.move", {
    windowId: notesWindow,
    tabIds: [later.id],
    contextId: draftsContext.id,
    follow: false,
  });
  await send(notes, "treeWhileTheyWait", "tree.get", {windowId: notesWindow, appearance: true});
  await ctx.settle(1000);
  const waiting = {
    sinceThePrompt: Date.now() - second.at,
    fromTheOtherWindow: await sent(notes),
    fromItsOwnSidebar: await sent(drafts),
  };
  log("during the second prompt", waiting);
  assert.ok(waiting.sinceThePrompt < 4500, `within the wait (${waiting.sinceThePrompt} ms after the prompt)`);
  assert.equal(waiting.fromItsOwnSidebar.noteFromItsOwnSidebar.pending, true);
  assert.equal(waiting.fromTheOtherWindow.rename.pending, true);
  assert.equal(waiting.fromTheOtherWindow.moveIntoItsContext.pending, true);
  assert.equal(waiting.fromTheOtherWindow.treeWhileTheyWait.ok, true);
  assert.equal((await named(notes, "Drafts"))?.id, draftsContext.id, "the context has its name until the answer");

  // 5. Leave page. The window closes, and then the two requests of the other window are answered: the context gets its
  // new name, and the move opens it again with the tab.
  await second.dialog.accept();
  for (let i = 0; i < 100 && (await windowIds(notes)).includes(draftsWindow); i++) await ctx.settle(100);
  assert.equal((await windowIds(notes)).includes(draftsWindow), false, "the window is gone");
  for (let i = 0; i < 100 && (await sent(notes)).moveIntoItsContext.pending; i++) await ctx.settle(100);
  await ctx.settle(1500);
  const answers = await sent(notes);
  log("after Leave", answers);
  assert.equal(answers.rename.ok, true);
  assert.equal(answers.moveIntoItsContext.ok, true);
  const renamed = await named(notes, "Drafts renamed");
  assert.equal(renamed.id, draftsContext.id);
  assert.equal(renamed.tabs, 7);
  assert.equal(
    await saved(notes, "Drafts renamed"),
    `${afterStay} | Later tab || groups: Replies`,
    "the context has the moved tab, and its group",
  );
  assert.equal(await records(notes), "");
  await ctx.refocus(notes);
  await ctx.shot(notes, "other-sidebar-after-leave");

  assert.deepEqual(ctx.consoleErrors, []);
}
