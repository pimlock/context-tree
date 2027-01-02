// A window is parked, and a page of it asks whether to leave. The user answers nothing for longer than the park waits,
// so the park says that the window is still open. Then the only other window is parked, and after that the answer is
// "Leave page". Firefox must have a window left: the second park opens a blank one, as the first window can still go.
// The scenario's own page is in a popup window, which Context Tree does not count, so Firefox stays open whatever
// happens. Works with --locale pl too.
export default async function parkAfterLeavePromptWait(ctx) {
  const {assert, log} = ctx;
  const message = (page, key, subs = []) => page.evaluate((k, s) => browser.i18n.getMessage(k, s), key, subs);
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
  // The park button of a window's sidebar, then Park in the extension's own question.
  const park = async sidebar => {
    await ctx.refocus(sidebar);
    await sidebar.waitForSelector("#park:not([disabled])");
    await sidebar.click("#park");
    await sidebar.waitForFunction(() => document.querySelector("#park-dialog").open);
    await sidebar.click("#park-confirm");
  };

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
  assert.equal((await normalWindows()).length, 2, "Firefox has two normal windows");

  // 2. Park "Work" from its sidebar. Firefox asks, and nobody answers: after five seconds the sidebar says that the
  // window is still open. The prompt is still there.
  await park(work);
  for (let i = 0; i < 100 && !prompts.length; i++) await ctx.settle(50);
  assert.equal(prompts.length, 1, "Firefox asks before it closes the window");
  const stillOpen = [await message(work, "windowStillOpen", ["Work"]), await message(work, "windowStillOpenHint")];
  const status = () => work.$eval("#status", element => element.textContent);
  for (let i = 0; i < 150 && (await status()) !== stillOpen.join(""); i++) await ctx.settle(100);
  assert.equal(await status(), stillOpen.join(""));
  const waited = Date.now() - prompts[0].at;
  log("the park said that the window is still open, ms after the prompt", waited);
  assert.ok(waited > 4000, `only after the wait (${waited} ms)`);
  await ctx.refocus(work);
  await ctx.shot(work, "parked-window-still-open");

  // 3. Park "Home", the only other window, from its sidebar. A blank window opens, as "Work" can still close.
  await park(home);
  for (let i = 0; i < 100 && (await normalWindows()).some(win => win.id === homeWindow); i++) await ctx.settle(100);
  const during = await normalWindows();
  log("after the other window was parked, with the prompt still open", during);
  assert.equal(
    during.some(win => win.id === homeWindow),
    false,
    "the other window is parked",
  );
  assert.deepEqual(
    during.map(win => win.context).sort(),
    [null, workId].sort(),
    "the window that asks, and a blank one",
  );

  // 4. Leave page, a while after the park gave up: the window closes, its context is parked, and the blank one is left.
  await prompts[0].dialog.accept();
  for (let i = 0; i < 100 && (await normalWindows()).some(win => win.id === workWindow); i++) await ctx.settle(100);
  await ctx.settle(1000);
  const after = await normalWindows();
  log("after Leave", after);
  assert.equal(after.length, 1, "Firefox has a window left");
  assert.equal(after[0].context, null);
  assert.equal(after[0].tabs.length, 1);
  const contexts = await ctx.call(driver, "context.list");
  assert.deepEqual(
    contexts.map(({name, windowId}) => [name, windowId]).sort(),
    [
      ["Home", null],
      ["Work", null],
    ],
    "both contexts are parked",
  );
  // The draft page, the other page and the sidebar's own tab.
  assert.equal(contexts.find(({name}) => name === "Work").tabs, 3);

  // 5. A context opens in a window again, and the blank window, which nobody used, goes.
  const blank = after[0].id;
  await ctx.call(driver, "context.open", {contextId: contexts.find(({name}) => name === "Home").id});
  for (let i = 0; i < 100 && (await normalWindows()).some(win => win.id === blank); i++) await ctx.settle(100);
  const reopened = await normalWindows();
  log("after a context was opened again", reopened);
  assert.equal(reopened.length, 1);
  assert.notEqual(reopened[0].context, null);

  assert.deepEqual(ctx.consoleErrors, []);
}
