// Every tab of a window is closed with one request, and the page of one asks whether to leave it. Firefox then closes
// the window as a whole: no tab closes while the page asks, and "Leave page" takes the window with every tab in it,
// also one that opened meanwhile. So while it asks, a tab opens in that window, the only other window is parked, and the
// answer is "Leave page". Firefox must have a window left: the park opens a blank one, as the window counts as one
// that goes, whatever opens in it. The scenario's own page is in a popup window, which Context Tree does not count, so
// Firefox stays open whatever happens.
export default async function closeAllTabsLeavePrompt(ctx) {
  const {assert, log} = ctx;
  const home = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 640});
  const homeWindow = await home.evaluate(async () => (await browser.windows.getCurrent()).id);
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
        tabs: win.tabs.map(tab => tab.title || tab.url),
      });
      return (await Promise.all(windows.map(win => read(win).catch(() => null)))).filter(Boolean);
    });
  // Sends a request without waiting for it, and notes when the reply comes: {ms, ok, result}.
  const send = (label, method, params) =>
    driver.evaluate(
      (name, m, p) => {
        window.sent ??= {};
        const start = performance.now();
        window.sent[name] = {pending: true};
        browser.runtime.sendMessage({v: 1, method: m, params: p}).then(reply => {
          window.sent[name] = {ms: Math.round(performance.now() - start), ok: reply.ok, result: reply.result};
        });
      },
      label,
      method,
      params,
    );
  const sent = label => driver.evaluate(name => window.sent[name], label);

  // 1. Two windows with a context each: "Home", and "Work" with a page that warns before it closes.
  await ctx.call(driver, "context.bind", {windowId: homeWindow, name: "Home"});
  const draftUrl = ctx.pageUrl("Draft");
  const workWindow = await driver.evaluate(
    async urls => (await browser.windows.create({url: urls, focused: true})).id,
    [draftUrl, ctx.pageUrl("Work two")],
  );
  await ctx.settle(2000);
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

  // 2. Every tab of "Work" is closed, as its sidebar does for a selection. A sidebar in a tab there would be one of them,
  // so the request comes from the scenario's page. Firefox asks, and closes no tab while it does.
  const tree = await ctx.call(driver, "tree.get", {windowId: workWindow});
  assert.equal(tree.length, 2);
  await send("close", "tab.close", {windowId: workWindow, tabIds: tree.map(node => node.id)});
  for (let i = 0; i < 100 && !prompts.length; i++) await ctx.settle(50);
  assert.equal(prompts.length, 1, "Firefox asks before it closes the window");
  await ctx.settle(600);
  assert.deepEqual(
    (await normalWindows()).find(win => win.id === workWindow)?.tabs,
    ["Draft", "Work two"],
    "no tab has closed while the page asks",
  );

  // 3. A tab opens in that window.
  await driver.evaluate(
    (windowId, url) => browser.tabs.create({windowId, url, active: false}),
    workWindow,
    ctx.pageUrl("Opened"),
  );
  await ctx.settle(1200);

  // 4. Park "Home", the only other window, from its sidebar. A blank window opens, as "Work" still goes.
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
  assert.deepEqual(during.find(win => win.id === workWindow).tabs, ["Draft", "Work two", "Opened"]);

  // 5. Leave page: the window closes, with the tab that opened in it. The blank window is left.
  await prompts[0].dialog.accept();
  for (let i = 0; i < 100 && (await normalWindows()).some(win => win.id === workWindow); i++) await ctx.settle(100);
  await ctx.settle(1500);
  const after = await normalWindows();
  log("after Leave", {close: await sent("close"), windows: after});
  assert.equal(after.length, 1, "Firefox has a window left");
  assert.equal(after[0].context, null);
  assert.equal(after[0].tabs.length, 1);
  assert.equal((await sent("close")).ok, true);

  assert.deepEqual(ctx.consoleErrors, []);
}
