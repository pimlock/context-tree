// Every tab of a window is closed, in Chrome, and the page of one asks whether to leave it (#587). Chrome gives no answer
// for that tab while its user has not left, so the build stops waiting after five seconds, with the prompt still open.
// The window can still go with that tab. So when the only other window is parked then, a blank one opens, and Chrome
// has a window left when the user leaves the page after all. The scenario's own page is in a popup window, which
// Context Tree does not count, so Chrome stays open whatever happens.
export default async function closeLastTabLeavePrompt(ctx) {
  const {assert, log} = ctx;
  const home = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 640});
  const homeWindow = await home.evaluate(async () => (await browser.windows.getCurrent()).id);
  const driverUrl = ctx.url("archive.html");
  await home.evaluate(url => browser.windows.create({type: "popup", url, width: 500, height: 400}), driverUrl);
  const driver = await ctx.findPage(url => url === driverUrl);
  await driver.waitForFunction(() => typeof browser !== "undefined" && document.readyState === "complete");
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
  const sent = async (label, ms) => {
    const state = () => driver.evaluate(name => window.sent[name], label);
    for (let waited = 0; waited < ms && (await state()).pending; waited += 100) await ctx.settle(100);
    return state();
  };

  // 1. Two windows with a context each: "Home", and "Work" with a page that warns before it closes.
  await ctx.call(driver, "context.bind", {windowId: homeWindow, name: "Home"});
  const urls = [ctx.pageUrl("Draft"), ctx.pageUrl("Work two")];
  const workWindow = await driver.evaluate(
    async list => (await browser.windows.create({url: list, focused: true})).id,
    urls,
  );
  await ctx.settle(2000);
  const {id: workId} = await ctx.call(driver, "context.bind", {windowId: workWindow, name: "Work"});
  const draft = (await ctx.browser.pages()).find(candidate => candidate.url() === urls[0]);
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
  // so the request comes from the scenario's page. Chrome asks, and after five seconds the close says what had closed.
  const tree = await ctx.call(driver, "tree.get", {windowId: workWindow});
  await send("close", "tab.close", {windowId: workWindow, tabIds: tree.map(node => node.id)});
  for (let i = 0; i < 100 && !prompts.length; i++) await ctx.settle(50);
  assert.equal(prompts.length, 1, "Chrome asks before it closes the tab");
  const closed = await sent("close", 8000);
  log("the close's answer, with the prompt still open", {closed, sinceThePrompt: Date.now() - prompts[0].at});
  assert.deepEqual(closed.result, {closed: 1}, "the other tab closed, and the one that asks is still open");
  assert.deepEqual((await normalWindows()).find(win => win.id === workWindow)?.tabs, ["Draft"]);

  // 3. Park "Home", the only other window, from its sidebar. A blank window opens, as "Work" can still go.
  await ctx.refocus(home);
  await home.waitForSelector("#park:not([disabled])");
  await home.click("#park");
  await home.waitForFunction(() => document.querySelector("#park-dialog").open);
  await home.click("#park-confirm");
  for (let i = 0; i < 100 && (await normalWindows()).some(win => win.id === homeWindow); i++) await ctx.settle(100);
  const during = await normalWindows();
  log("after the other window was parked, with the prompt still open", during);
  assert.deepEqual(
    during.map(win => win.context).sort(),
    [null, workId].sort(),
    "the window that asks, and a blank one",
  );

  // 4. Leave page: the tab closes, and its window with it. The blank window is left.
  await prompts[0].dialog.accept();
  for (let i = 0; i < 100 && (await normalWindows()).some(win => win.id === workWindow); i++) await ctx.settle(100);
  await ctx.settle(1500);
  const after = await normalWindows();
  log("after Leave", after);
  assert.equal(after.length, 1, "Chrome has a window left");
  assert.equal(after[0].context, null);

  assert.deepEqual(ctx.consoleErrors, []);
}
