// The question before archiving or parking is out of date, so the background refuses the answer and it is asked again, with
// one more of the saved tabs that would go (#515). A key that is still held, or a double press or click, must not answer
// that one too: nobody has read it yet. A press after a moment does. Both questions name more tabs than they list, so they
// are equally high, and the button stays under the mouse.
const LOST = 7;
export default async function askedAgain(ctx) {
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

  // A window that lacks saved tabs: an older one of its context, whose newer one is closed.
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
    Array.from({length: LOST}, (_, index) => ctx.pageUrl(`Later ${index + 1}`)),
  );
  await until("the new tabs are saved", async () => (await saved()) === 3 + LOST);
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
    // As Firefox on Linux can report held keys, which the harness marks as repeated.
    const unmark = event => {
      if (event.repeat) window.repeats++;
      if (window.isUnmarked) Object.defineProperty(event, "repeat", {value: false});
    };
    addEventListener("keydown", unmark, true);
    const real = window.call;
    window.call = (method, params) => {
      if (/^context\.(archive|park)$/.test(method)) window.answers.push(params.drops?.length ?? 0);
      return real(method, params);
    };
  });
  const isAsked = (kind, count) =>
    page.waitForFunction(
      (name, tabs) =>
        document.querySelector(`#${name}-dialog`).open &&
        document.querySelector(`#${name}-loss`).innerText.startsWith(`${tabs} saved tabs aren't open in this window.`),
      {timeout: 10000},
      kind,
      count,
    );
  // Opens the question as it is when the sidebar doesn't know yet of one tab that would go. In one step, as the sidebar can
  // refresh in between.
  const ask = async (kind, isUnmarked = false) => {
    await page.evaluate(`
      answers.length = 0;
      repeats = 0;
      isUnmarked = ${isUnmarked};
      savedContextLoss = parkLoss({...savedContextLoss, drops: savedContextLoss.drops.slice(0, ${LOST - 1})});
      void ${kind === "archive" ? "showArchiveDialog()" : "saveContext(true)"};
    `);
    await isAsked(kind, LOST - 1);
  };
  const press = async () => {
    await page.keyboard.down("Control");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Control");
  };
  const hold = async () => {
    await page.keyboard.down("Control");
    await page.keyboard.down("Enter");
    await ctx.settle(660);
    for (let i = 0; i < 60; i++) {
      await page.keyboard.down("Enter");
      await ctx.settle(30);
    }
    await page.keyboard.up("Enter");
    await page.keyboard.up("Control");
    assert.ok((await page.evaluate(() => window.repeats)) > 10, "the keys repeat");
  };
  const doublePress = async () => {
    await press();
    await isAsked("archive", LOST);
    await press();
  };
  const doubleClick = async kind => {
    const place = () =>
      page.$eval(`#${kind}-confirm`, button => {
        const box = button.getBoundingClientRect();
        return {x: Math.round(box.x + 6), y: Math.round(box.y + box.height / 2)};
      });
    const {x, y} = await place();
    await page.mouse.click(x, y);
    await isAsked(kind, LOST);
    assert.deepEqual(await place(), {x, y}, "the button is still under the mouse");
    await page.mouse.click(x, y);
  };
  const ways = [
    ["archive, held keys", "archive", hold],
    ["archive, held keys that aren't marked as repeated", "archive", hold, true],
    ["archive, a double press", "archive", doublePress],
    ["archive, a double click", "archive", doubleClick],
    ["park, a double click", "park", doubleClick],
  ];
  for (const [name, kind, answer, isUnmarked] of ways) {
    await ask(kind, isUnmarked);
    await answer(kind);
    await ctx.settle(2500);
    const result = {answers: await page.evaluate(() => window.answers), isOpen: await isOpen(older)};
    log(name, result);
    assert.deepEqual(result, {answers: [LOST - 1], isOpen: true}, `${name}: only the first question is answered`);
    await isAsked(kind, LOST);
    if (kind === "archive") {
      // A click puts the focus on the button.
      if (answer !== doubleClick) assert.match(await ctx.focused(page), /#archive-note/);
      assert.equal(await page.$eval("#archive-note", field => field.value), "", "the keys type nothing");
    }
    if (name.endsWith("double click")) await ctx.shot(page, `${kind}-asked-again`);
    await page.keyboard.press("Escape");
    await ctx.settle();
  }

  await ask("archive");
  await press();
  await isAsked("archive", LOST);
  await ctx.settle(1200);
  await press();
  await until("the window to close", async () => !(await isOpen(older)));
  const archived = (await call("archive.list")).find(({id}) => id === contextId);
  assert.equal(archived.tabs.length, 3, "the user has read it now");
}
