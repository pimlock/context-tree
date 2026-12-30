// Chrome gives windows and tabs new IDs when it brings them back, so the extension recognizes them by their pages. After
// a restart, a reload of the extension and Reopen Closed Window, each window has its context again, and its tabs their
// places in the tree, names, notes and folding. A window that only looks like a closed one, or like another, gets nothing.
export const launchOptions = {attachWorker: false};

export default async function restartKeepsTree(ctx) {
  const {assert} = ctx;
  let page = await ctx.openExtensionPage("analytics.html");
  const call = (method, params) => ctx.call(page, method, params);
  const until = async (label, check) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await check();
      if (result) return result;
      await ctx.settle(100);
    }
    throw new Error(`Timed out: ${label}`);
  };
  const create = async titles => {
    const id = await page.evaluate(
      async url => (await browser.windows.create({url})).id,
      titles.map(title => ctx.pageUrl(title)),
    );
    await until(`${titles} loaded`, () =>
      page.evaluate(
        async (windowId, count) => {
          const tabs = await browser.tabs.query({windowId});
          return tabs.length === count && tabs.every(tab => tab.status === "complete" && !tab.title.includes("/"));
        },
        id,
        titles.length,
      ),
    );
    return id;
  };
  const tree = windowId => call("tree.get", {windowId});
  const child = async (windowId, title, parentId) => {
    await call("tab.open", {windowId, url: ctx.pageUrl(title), parentId, active: false});
    return until(`${title} open`, async () => (await tree(windowId)).find(tab => tab.title === title));
  };
  // Everything the user would miss. The harness' own page can be in any window.
  const shape = async windowId => {
    const tabs = (await tree(windowId)).filter(tab => tab.url.startsWith("http"));
    const names = new Map(tabs.map(tab => [tab.id, tab.title]));
    return tabs.map(tab => ({
      id: tab.id,
      title: tab.title,
      parent: names.get(tab.parentId) ?? null,
      note: tab.note || "",
      folded: tab.folded === true,
    }));
  };
  const windows = () => page.evaluate(async () => (await browser.windows.getAll()).map(({id}) => id));
  const state = async () => {
    const contexts = await call("context.list");
    const all = await Promise.all(
      (await windows()).map(async id => ({
        name: contexts.find(context => context.windowId === id)?.name ?? null,
        tabs: await shape(id),
      })),
    );
    return all.filter(({tabs}) => tabs.length).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  };
  const windowWith = async title => {
    for (const id of await windows()) if ((await shape(id)).some(tab => tab.title === title)) return id;
  };

  // Research: a folded branch, a note, a name, and one page three times with a note on the second.
  const research = await create(["Atlas", "Same", "Same", "Same"]);
  await call("context.bind", {windowId: research, name: "Research"});
  const [atlas, , same] = await tree(research);
  const map = await child(research, "Map", atlas.id);
  await child(research, "Legend", map.id);
  await call("tab.note.set", {windowId: research, tabId: map.id, note: "Check the scale"});
  await call("tab.note.set", {
    windowId: research,
    tabId: (await tree(research)).filter(tab => tab.title === "Same")[1].id,
    note: "The second",
  });
  await call("tab.name.set", {windowId: research, tabId: same.id, name: "Named copy"});
  await call("tab.fold", {windowId: research, tabId: map.id, folded: true});
  // Mail shares a page with Research.
  const mail = await create(["Inbox", "Atlas"]);
  await call("context.bind", {windowId: mail, name: "Mail"});
  // No context: nothing else has these.
  const loose = await create(["Loose", "Ends"]);
  const [looseTab] = await tree(loose);
  await child(loose, "Knot", looseTab.id);
  await call("tab.note.set", {windowId: loose, tabId: looseTab.id, note: "No context here"});
  await ctx.settle(2500);
  const before = await state();
  ctx.log("before", before);
  assert.deepEqual(before.map(({name}) => name).sort(), ["Mail", "Research", null].sort());

  // Reloading the extension empties storage.session and closes its pages; the IDs stay. An unpacked extension comes back
  // only in developer mode, and in the first run of the browser only, as later ones load it from the command line.
  const extensions = await ctx.openTab("chrome://extensions");
  await extensions.evaluate(async id => {
    await globalThis.chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode: true});
    await globalThis.chrome.developerPrivate.reload(id, {failQuietly: true});
  }, new URL(ctx.base).host);
  await ctx.settle(2500);
  page = await ctx.openExtensionPage("analytics.html");
  await extensions.close();
  assert.deepEqual(await state(), before, "a reload of the extension keeps contexts and trees");
  ctx.log("reload", "same");
  await ctx.settle(2000);

  page = await ctx.restart("analytics.html", {restore: true});
  const started = Date.now();
  const restarted = await state();
  ctx.log("first answer after the restart, ms", Date.now() - started);
  assert.deepEqual(restarted, before, "a restart keeps contexts and trees");
  ctx.log("restart", "same");
  await ctx.settle(12000);
  assert.deepEqual(await state(), before, "auto-save leaves them as they are");
  assert.equal((await call("context.list")).length, 2);

  // A second restart, now that all values were given back once.
  page = await ctx.restart("analytics.html", {restore: true});
  assert.deepEqual(await state(), before, "and so does a second restart");
  ctx.log("second restart", "same");
  await ctx.settle(2000);

  page = await ctx.restart("analytics.html", {restore: true, crash: true});
  assert.deepEqual(await state(), before, "and so does a crash");
  ctx.log("crash", "same");
  const stored = await page.evaluate(async () => {
    const all = await globalThis.chrome.storage.local.get(null);
    return Object.fromEntries(Object.entries(all).filter(([key]) => key.startsWith("ct.sessionCopy")));
  });
  assert.ok(Object.keys(stored).length > 1);
  assert.doesNotMatch(JSON.stringify(stored), /127\.0\.0\.1|Inbox|Legend/, "the copy names no page");
  await ctx.settle(2000);

  const sidebar = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 500});
  const researchId = await windowWith("Legend");
  await sidebar.evaluate(async id => {
    const tab = await browser.tabs.getCurrent();
    await browser.tabs.move(tab.id, {windowId: id, index: -1});
    await browser.tabs.update(tab.id, {active: true});
  }, researchId);
  await sidebar.reload();
  await sidebar.waitForFunction(() => document.querySelector("#context-name")?.textContent === "Research");
  await ctx.settle(500);
  await ctx.shot(sidebar, "research-after-restart");
  await sidebar.close();
  await ctx.settle(2000);

  // Reopen Closed Window.
  const closing = await windowWith("Inbox");
  await page.evaluate(id => browser.windows.remove(id), closing);
  await ctx.settle(1500);

  // The same pages, opened anew while Mail is closed: not Mail.
  const lookalike = await create(["Inbox", "Atlas"]);
  await ctx.settle(1000);
  const listed = await call("context.list");
  ctx.log("lookalike", {lookalike, contexts: listed.map(({name, windowId}) => [name, windowId])});
  assert.equal(listed.find(({name}) => name === "Mail").windowId, null, "a window with the same pages is not Mail");
  const reopenLastWindow = async () => {
    await page.evaluate(async () => {
      const {window} = (await browser.sessions.getRecentlyClosed()).find(entry => entry.window);
      await browser.sessions.restore(window.sessionId);
    });
    await ctx.settle(1500);
  };
  await reopenLastWindow();
  const mailId = (await call("context.list")).find(({name}) => name === "Mail").windowId;
  assert.ok(mailId, "Reopen Closed Window brings Mail back");
  assert.deepEqual(await shape(mailId), before.find(({name}) => name === "Mail").tabs);
  ctx.log("reopened window", "same");

  // Closed within moments of each other, the two can't be told apart when one comes back, and neither is guessed.
  await page.evaluate(ids => Promise.all(ids.map(id => browser.windows.remove(id))), [lookalike, mailId]);
  await ctx.settle(1500);
  await reopenLastWindow();
  const guessed = (await call("context.list")).find(({name}) => name === "Mail").windowId;
  assert.equal(guessed, null, "of two closed windows with the same pages, none is guessed");
  ctx.log("two alike", "left alone");
  assert.deepEqual(ctx.consoleErrors, []);
}
