// A tab whose page asks whether to leave it is closed from its window's sidebar. While Firefox asks, the user closes the
// window's other tabs in Firefox itself, so the tab that asks is the window's last, and the window goes with it. Then
// the only other window is parked, and the answer is "Leave page". Firefox must have a window left: the park opens a
// blank one, as it asks at that moment whether the other window has a tab that stays. The scenario's own page is in a
// popup window, which Context Tree does not count, so Firefox stays open whatever happens.
export default async function closeLastTabLeavePrompt(ctx) {
  const {assert, log} = ctx;
  const currentWindow = page => page.evaluate(async () => (await browser.windows.getCurrent()).id);
  const home = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 640});
  const homeWindow = await currentWindow(home);
  const driverUrl = await home.evaluate(() => browser.runtime.getURL("archive.html"));
  await home.evaluate(url => browser.windows.create({type: "popup", url, width: 500, height: 400}), driverUrl);
  const driver = await ctx.openedPage(driverUrl, {timeout: 15000});
  // The normal windows, each with its context and the titles of its tabs. One that closes while it is asked is left out.
  const normalWindows = () =>
    driver.evaluate(async () => {
      const windows = await browser.windows.getAll({windowTypes: ["normal"], populate: true});
      const read = async win => ({
        id: win.id,
        context: (await browser.sessions.getWindowValue(win.id, "context")) ?? null,
        tabs: win.tabs.map(tab => (tab.url.endsWith("/sidebar.html") ? "sidebar" : tab.title || tab.url)),
      });
      return (await Promise.all(windows.map(win => read(win).catch(() => null)))).filter(Boolean);
    });

  // 1. Two windows with a context each: "Home", and "Work" with a page that warns before it closes.
  await ctx.call(driver, "context.bind", {windowId: homeWindow, name: "Home"});
  const draftUrl = ctx.pageUrl("Draft");
  const workWindow = await driver.evaluate(
    async urls => (await browser.windows.create({url: urls, focused: true})).id,
    [draftUrl, ctx.pageUrl("Work two")],
  );
  await ctx.settle(1500);
  const work = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 640});
  assert.equal(await currentWindow(work), workWindow, "this sidebar belongs to the window with the page that asks");
  const {id: workId} = await ctx.call(driver, "context.bind", {windowId: workWindow, name: "Work"});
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
  await draft.keyboard.type("Unsaved");
  const prompts = [];
  draft.on("dialog", dialog => prompts.push({dialog, at: Date.now()}));

  // 2. Close the page's tab with the close button of its row. Firefox asks.
  const row = '#tree [role=treeitem][aria-label="Draft"] > .row';
  await ctx.refocus(work);
  await work.waitForSelector(row);
  await work.hover(row);
  await work.click(`${row} .close-tab`);
  for (let i = 0; i < 100 && !prompts.length; i++) await ctx.settle(50);
  assert.equal(prompts.length, 1, "Firefox asks before it closes the tab");
  await ctx.settle(600);

  // 3. While it asks, the window's other tabs are closed in Firefox itself: the other page, and the sidebar's own tab.
  await driver.evaluate(async id => {
    const tabs = await browser.tabs.query({windowId: id});
    await browser.tabs.remove(tabs.filter(tab => tab.title !== "Draft").map(tab => tab.id));
  }, workWindow);
  await ctx.settle(500);
  assert.deepEqual(
    (await normalWindows()).find(win => win.id === workWindow)?.tabs,
    ["Draft"],
    "the tab that asks is the window's last",
  );

  // 4. Park "Home", the only other window, from its sidebar. A blank window opens, as "Work" goes with its last tab.
  await ctx.refocus(home);
  await home.waitForSelector("#park:not([disabled])");
  await home.click("#park");
  await home.waitForFunction(() => document.querySelector("#park-dialog").open);
  await home.click("#park-confirm");
  for (let i = 0; i < 40 && (await normalWindows()).some(win => win.id === homeWindow); i++) await ctx.settle(50);
  const during = await normalWindows();
  log("while the page asks, after the other window's park was asked for", {
    sinceThePrompt: Date.now() - prompts[0].at,
    windows: during,
  });
  assert.equal(
    during.some(win => win.id === homeWindow),
    false,
    "the other window is parked while the page asks",
  );
  assert.deepEqual(
    during.map(win => win.context).sort(),
    [null, workId].sort(),
    "the window that asks, and a blank one",
  );

  // 5. Leave page: the tab closes, and its window with it. The blank window is left.
  await prompts[0].dialog.accept();
  for (let i = 0; i < 100 && (await normalWindows()).some(win => win.id === workWindow); i++) await ctx.settle(100);
  await ctx.settle(1500);
  const after = await normalWindows();
  log("after Leave", after);
  assert.equal(after.length, 1, "Firefox has a window left");
  assert.equal(after[0].context, null);
  assert.equal(after[0].tabs.length, 1);

  assert.deepEqual(ctx.consoleErrors, []);
}
