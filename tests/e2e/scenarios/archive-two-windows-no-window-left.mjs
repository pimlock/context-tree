// A context with two windows is archived, and a page of the window that closes first asks whether to leave. While it
// asks, the only other window is parked, and then the answer is "Leave page". Firefox must have a window left: the park
// opens a blank one, as both of the archive's windows are going. The scenario's own page is in a popup window, which
// Context Tree does not count, so Firefox stays open whatever happens.
export default async function archiveTwoWindowsNoWindowLeft(ctx) {
  const {assert, log} = ctx;
  const first = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 640});
  const homeWindow = await first.evaluate(async () => (await browser.windows.getCurrent()).id);
  const driverUrl = await first.evaluate(() => browser.runtime.getURL("archive.html"));
  await first.evaluate(url => browser.windows.create({type: "popup", url, width: 500, height: 400}), driverUrl);
  const driver = await ctx.openedPage(driverUrl, {timeout: 15000});
  // The normal windows, each with its context and the titles of its tabs.
  const normalWindows = () =>
    driver.evaluate(async () => {
      const windows = await browser.windows.getAll({windowTypes: ["normal"], populate: true});
      return Promise.all(
        windows.map(async win => ({
          context: (await browser.sessions.getWindowValue(win.id, "context")) ?? null,
          tabs: win.tabs.map(tab => tab.title || tab.url),
        })),
      );
    });
  // Sends a request without waiting for it, and notes when the reply comes: {ms, ok, code}.
  const send = (label, method, params) =>
    driver.evaluate(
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
  const sent = () => driver.evaluate(() => window.sent ?? {});

  // 1. "Home" is the only other window. "Work" has two: the one that is saved, and an older one with a page that asks.
  await ctx.call(driver, "context.bind", {windowId: homeWindow, name: "Home"});
  const workWindow = await driver.evaluate(
    async urls => (await browser.windows.create({url: urls})).id,
    [ctx.pageUrl("Work one"), ctx.pageUrl("Work two")],
  );
  await ctx.settle(2000);
  const {id: workId} = await ctx.call(driver, "context.bind", {windowId: workWindow, name: "Work"});
  const draftUrl = ctx.pageUrl("Older draft");
  const olderWindow = await driver.evaluate(
    async (url, id) => {
      const created = await browser.windows.create({url, focused: true});
      await browser.sessions.setWindowValue(created.id, "context", id);
      return created.id;
    },
    draftUrl,
    workId,
  );
  await ctx.settle(2500);
  // A change in the older window, so that an auto-save looks at it and adds its tab to the context.
  await driver.evaluate(
    (id, url) => browser.tabs.create({windowId: id, url, active: false}),
    olderWindow,
    ctx.pageUrl("Older two"),
  );
  await ctx.settle(5000);
  assert.equal((await normalWindows()).filter(win => win.context === workId).length, 2, "the context has two windows");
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

  // 2. Archive "Work", asked from its saved window. The older window closes first, and asks.
  await send("archive", "context.archive", {contextId: workId, windowId: workWindow});
  for (let i = 0; i < 100 && !prompts.length; i++) await ctx.settle(50);
  assert.equal(prompts.length, 1, "Firefox asks before it closes the older window");
  await ctx.settle(500);

  // 3. While it asks, the only other window is parked. It is answered at once, and a blank window opens.
  await send("parkHome", "context.park", {windowId: homeWindow});
  for (let i = 0; i < 30 && (await sent()).parkHome.pending; i++) await ctx.settle(50);
  const during = {sinceThePrompt: Date.now() - prompts[0].at, sent: await sent(), windows: await normalWindows()};
  log("during the prompt, after the other window was parked", during);
  assert.equal(during.sent.parkHome.ok, true, "the other window is parked during the prompt");
  assert.equal(during.sent.archive.pending, true, "the archive still waits for the answer");
  assert.ok(during.sinceThePrompt < 4500, `within the wait (${during.sinceThePrompt} ms after the prompt)`);
  assert.deepEqual(
    during.windows.map(win => win.context).sort(),
    [null, workId, workId].sort(),
    "a blank window is there",
  );

  // 4. Leave page: both windows of the context close, and the blank one is left.
  await prompts[0].dialog.accept();
  for (let i = 0; i < 100 && (await sent()).archive.pending; i++) await ctx.settle(100);
  await ctx.settle(1000);
  const windows = await normalWindows();
  log("after Leave", {sent: await sent(), windows});
  assert.equal((await sent()).archive.ok, true, "the context is archived");
  assert.equal(windows.length, 1, "Firefox has a window left");
  assert.equal(windows[0].context, null);
  assert.equal(windows[0].tabs.length, 1);
  assert.equal(
    (await ctx.call(driver, "context.list")).some(context => context.id === workId),
    false,
  );

  assert.deepEqual(ctx.consoleErrors, []);
}
