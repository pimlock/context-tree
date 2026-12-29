// The question before archiving is out of date, so the background refuses the answer and it is asked again, with the saved
// tabs that would go (#515). A key that is still held, or a double press or click, must not answer that one too: nobody has
// read it yet. A press after a moment does.
export default async function archiveAskedAgain(ctx) {
  const {assert, log} = ctx;
  const control = await ctx.openExtensionPage("options.html");
  const home = await control.evaluate(async () => (await browser.windows.getCurrent()).id);
  const call = (method, params) => ctx.call(control, method, params);
  const until = async (what, check) => {
    for (let waited = 0; waited < 15000; waited += 100) {
      const value = await check();
      if (value) return value;
      await ctx.settle(100);
    }
    throw new Error(`Timed out: ${what}`);
  };
  const native = windowId => control.evaluate(id => browser.tabs.query({windowId: id}), windowId);
  const isOpen = windowId =>
    control.evaluate(async id => (await browser.windows.getAll()).some(win => win.id === id), windowId);

  // A window that lacks two saved tabs: an older one of its context, whose newer one is closed.
  const tabs = ["Map", "Hotels", "Trains"].map((title, index) => ({
    id: `trip-${index}`,
    title,
    url: ctx.pageUrl(title),
    parentId: null,
    active: index === 0,
    pinned: false,
    folded: false,
    containerId: null,
  }));
  const {id: contextId} = await call("context.import", {name: "Trip", tabs});
  const saved = async () => (await call("context.get", {contextId})).tabs.length;
  const {windowId: first} = await call("context.open", {contextId});
  await until("three tabs", async () => (await native(first)).length === 3);
  await ctx.settle(2500);
  await call("context.park", {windowId: first});
  const {windowId: newer} = await call("context.open", {contextId});
  await until("three tabs again", async () => (await native(newer)).length === 3);
  await control.evaluate(
    async (windowId, urls) => {
      for (const url of urls) await browser.tabs.create({windowId, url, active: false});
    },
    newer,
    [ctx.pageUrl("Weather"), ctx.pageUrl("Tickets")],
  );
  await until("five saved tabs", async () => (await saved()) === 5);
  await ctx.settle(1500);
  const older = await control.evaluate(async () => {
    const {window} = (await browser.sessions.getRecentlyClosed()).find(item => item.window);
    return (await browser.sessions.restore(window.sessionId)).window.id;
  });
  await until("the older window", async () => (await native(older)).length === 3);
  await ctx.settle(3000);
  await control.evaluate(id => browser.windows.remove(id), newer);
  await control.evaluate(id => browser.windows.update(id, {focused: true}), home);
  await ctx.settle(2000);

  // The older window's sidebar, in a tab, where the harness can press keys.
  const page = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 700});
  await page.evaluate(`windowId = ${older}`);
  await page.evaluate("render()");
  await page.waitForFunction(() => !document.querySelector("#older-window").hidden);
  await page.evaluate(() => {
    window.answers = [];
    window.repeats = 0;
    addEventListener("keydown", event => event.repeat && window.repeats++, true);
    const real = window.call;
    window.call = (method, params) => {
      if (method === "context.archive") window.answers.push(params.drops?.length ?? 0);
      return real(method, params);
    };
  });
  // Opens the question as it is when the sidebar doesn't know yet what would go.
  const askOutOfDate = async () => {
    // In one step, as the sidebar can refresh in between.
    await page.evaluate("answers.length = 0; savedContextLoss = parkLoss({}); showArchiveDialog()");
    assert.equal(await page.$eval("#archive-loss", box => box.hidden), true);
  };
  const askedAgain = () =>
    page.waitForFunction(() => {
      const isShown = document.querySelector("#archive-dialog").open && !document.querySelector("#archive-loss").hidden;
      return isShown;
    });
  const press = async () => {
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
  };
  const click = async () => {
    const {x, y} = await page.$eval("#archive-confirm", button => {
      const box = button.getBoundingClientRect();
      return {x: box.x + box.width / 2, y: box.y + box.height / 2};
    });
    return async () => page.mouse.click(x, y);
  };
  const ways = {
    "held keys": async () => {
      await page.keyboard.down("Control");
      await page.keyboard.down("Enter");
      await ctx.settle(400);
      for (let i = 0; i < 40; i++) {
        await page.keyboard.down("Enter");
        await ctx.settle(30);
      }
      await page.keyboard.up("Enter");
      await page.keyboard.up("Control");
      assert.ok((await page.evaluate(() => window.repeats)) > 10, "the keys repeat");
    },
    "a double press": async () => {
      await press();
      await askedAgain();
      await press();
    },
    "a double click": async () => {
      const again = await click();
      await again();
      await askedAgain();
      await again();
    },
  };
  const failures = [];
  for (const [name, answer] of Object.entries(ways)) {
    await askOutOfDate();
    await answer();
    await ctx.settle(2500);
    const result = {answers: await page.evaluate(() => window.answers), isOpen: await isOpen(older)};
    log(name, result);
    if (!result.isOpen || result.answers.length !== 1) {
      failures.push(name);
      break;
    }
    assert.match(await ctx.text(page, "#archive-loss"), /^2 saved tabs aren't open in this window\./);
    assert.match(await ctx.focused(page), /#archive-note/);
    assert.equal(await page.$eval("#archive-note", field => field.value), "", "the keys type nothing");
    if (name === "held keys") await ctx.shot(page, "asked-again");
    await page.keyboard.press("Escape");
  }
  assert.deepEqual(failures, [], "answered a question that nobody had read");

  await askOutOfDate();
  await press();
  await askedAgain();
  await ctx.settle(1000);
  await press();
  await until("the window to close", async () => !(await isOpen(older)));
  const archived = (await call("archive.list")).find(({id}) => id === contextId);
  assert.equal(archived.tabs.length, 3, "the user has read it now");
}
