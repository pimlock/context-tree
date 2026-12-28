// Two windows of one context, and a third window in front. The newer window closes, which leaves saved tabs that are open
// nowhere. The user clicks Park, or opens Archive, in the older window, which gets the focus with that click: its sidebar
// hasn't read what would go yet, and does so behind the open question. No tab may go that the question didn't name.
export default async function parkQuestionOutOfDate(ctx) {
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
  const show = windowId =>
    ctx.inFirefox(`(async () => {
      const {ExtensionParent} = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
      const {SidebarController} = ExtensionParent.apiManager.global.windowTracker.getWindow(${windowId});
      if (!SidebarController.isOpen) await SidebarController.show([...SidebarController.sidebars.keys()].find(key => key.startsWith("context-tree")));
      return 1;
    })()`);
  const focus = id => control.evaluate(windowId => browser.windows.update(windowId, {focused: true}), id);
  const native = windowId => control.evaluate(id => browser.tabs.query({windowId: id}), windowId);
  const saved = async id => (await call("context.get", {contextId: id})).tabs.map(tab => tab.title);
  const inSidebar = (windowId, id) =>
    control.evaluate(
      (win, selector) => {
        const [view] = browser.extension.getViews({type: "sidebar", windowId: win});
        const node = view?.document.querySelector(selector);
        if (!node) return {hidden: true, text: ""};
        return {hidden: node.hidden || !node.checkVisibility(), text: node.innerText};
      },
      windowId,
      id,
    );
  const click = (windowId, selector) =>
    control.evaluate(
      (win, button) => {
        const [view] = browser.extension.getViews({type: "sidebar", windowId: win});
        view.document.querySelector(button).click();
      },
      windowId,
      selector,
    );

  const results = [];
  for (const kind of ["park", "archive"]) {
    const name = `Trip ${kind}`;
    const tabs = ["Map", "Hotels", "Trains"].map((title, index) => ({
      id: `${kind}-${index}`,
      title: `${name} ${title}`,
      url: ctx.pageUrl(`${name} ${title}`),
      parentId: null,
      active: index === 0,
      pinned: false,
      folded: false,
      containerId: null,
    }));
    const {id} = await call("context.import", {name, tabs});
    const {windowId: first} = await call("context.open", {contextId: id});
    await until("three tabs", async () => (await native(first)).length === 3);
    await ctx.settle(3000);
    await call("context.park", {windowId: first});
    const {windowId: newer} = await call("context.open", {contextId: id});
    await until("three tabs again", async () => (await native(newer)).length === 3);
    await control.evaluate(
      async (windowId, urls) => {
        for (const url of urls) await browser.tabs.create({windowId, url, active: false});
      },
      newer,
      [ctx.pageUrl(`${name} Weather`), ctx.pageUrl(`${name} Tickets`)],
    );
    await until("they are saved", async () => (await saved(id)).length === 5);
    const older = await control.evaluate(async () => {
      const {window} = (await browser.sessions.getRecentlyClosed()).find(item => item.window);
      return (await browser.sessions.restore(window.sessionId)).window.id;
    });
    await until("the older window", async () => (await native(older)).length === 3);
    await show(newer);
    await show(older);
    await until("both panels", async () => {
      await show(newer);
      await show(older);
      return (
        (await inSidebar(newer, "#context-name")).text === name &&
        (await inSidebar(older, "#context-name")).text === name
      );
    });
    await until("the older window says so", async () => !(await inSidebar(older, "#older-window")).hidden);
    await ctx.settle(3000);
    // The user works in a third window, and the newer window closes.
    await focus(home);
    await ctx.settle(1000);
    await control.evaluate(windowId => browser.windows.remove(windowId), newer);
    await ctx.settle(6000);
    const before = await saved(id);

    // One click in the older window: it gets the focus and the button is pressed.
    await focus(older);
    if (kind === "park") await click(older, "#park");
    else {
      await control.evaluate(win => {
        const [view] = browser.extension.getViews({type: "sidebar", windowId: win});
        view.showArchiveDialog();
      }, older);
    }
    await until("the question", async () => !(await inSidebar(older, `#${kind}-dialog`)).hidden);
    // The user reads it.
    await ctx.settle(2500);
    const question = await inSidebar(older, `#${kind}-dialog`);
    const loss = await inSidebar(older, `#${kind}-loss`);
    await click(older, `#${kind}-confirm`);
    await ctx.settle(4000);
    const isOpen = await control.evaluate(
      async windowId => (await browser.windows.getAll()).some(win => win.id === windowId),
      older,
    );
    const status = isOpen ? await inSidebar(older, "#status") : null;
    const again = isOpen ? await inSidebar(older, `#${kind}-loss`) : null;
    const after =
      kind === "park" || isOpen
        ? await saved(id)
        : (await call("archive.list")).find(context => context.id === id).tabs.map(tab => tab.title);
    const result = {
      kind,
      question: question.text.replace(/\s+/g, " "),
      lossShown: loss.hidden ? null : loss.text.replace(/\s+/g, " "),
      savedBefore: before,
      savedAfter: after,
      windowStillOpen: isOpen,
      status,
      askedAgain: again,
    };
    results.push(result);
    log(kind, result);
  }
  for (const {kind, lossShown, savedBefore, savedAfter} of results) {
    const lost = savedBefore.filter(title => !savedAfter.includes(title));
    assert.ok(lossShown || !lost.length, `${kind}: ${lost.join(", ")} went, and the question did not say so`);
  }
}
