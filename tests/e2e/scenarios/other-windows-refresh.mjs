// A tab that closes refreshes the sidebar of its own window, and not those of other windows, which wait in the same queue.
// They catch up when they get the focus: "Move to…" shows how many tabs the other contexts have by then.
export default async function otherWindowsRefresh(ctx) {
  const {assert, log} = ctx;
  const control = await ctx.openExtensionPage("options.html");
  const until = async (what, check) => {
    for (let waited = 0; waited < 10000; waited += 100) {
      const value = await check();
      if (value) return value;
      await ctx.settle(100);
    }
    throw new Error(`Timed out: ${what}`);
  };
  const windows = {};
  for (const name of ["Alpha", "Beta", "Gamma"]) {
    const tabs = Array.from({length: 5}, (_, index) => ({
      id: `${name}-${index}`,
      title: `${name} ${index}`,
      url: ctx.pageUrl(`${name} ${index}`),
      parentId: null,
      active: index === 0,
      pinned: false,
      folded: false,
      containerId: null,
    }));
    const {id: contextId} = await ctx.call(control, "context.import", {name, tabs});
    const {windowId} = await ctx.call(control, "context.open", {contextId});
    windows[name] = windowId;
    await ctx.inFirefox(`(async () => {
      const {ExtensionParent} = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
      const {SidebarController} = ExtensionParent.apiManager.global.windowTracker.getWindow(${windowId});
      await SidebarController.show([...SidebarController.sidebars.keys()].find(key => key.startsWith("context-tree")));
      return 1;
    })()`);
  }
  // Runs in the window's sidebar panel.
  const inSidebar = (name, fn, ...args) =>
    control.evaluate(
      (windowId, source, values) => {
        const [view] = browser.extension.getViews({type: "sidebar", windowId});
        return view && new view.Function("args", `return (${source})(...args)`)(values);
      },
      windows[name],
      fn.toString(),
      args,
    );
  const rows = name => inSidebar(name, () => document.querySelectorAll("#tree [role=treeitem]").length);
  const refreshes = async () => {
    const counts = {};
    for (const name of Object.keys(windows)) counts[name] = await inSidebar(name, () => window.refreshCount);
    return counts;
  };
  const focus = name => control.evaluate(id => browser.windows.update(id, {focused: true}), windows[name]);
  const closeLast = name =>
    control.evaluate(async windowId => {
      const tabs = await browser.tabs.query({windowId});
      await browser.tabs.remove(tabs.at(-1).id);
    }, windows[name]);
  // Opens the dialog from the menu of the first row, and reads the line of a context.
  const moveLine = (name, target) =>
    inSidebar(
      name,
      context => {
        const row = document.querySelector("#tree [role=treeitem]");
        row.dispatchEvent(new MouseEvent("contextmenu", {bubbles: true, cancelable: true}));
        [...document.querySelectorAll("[role=menuitem]")].find(item => /^Move tab to/.test(item.textContent)).click();
        const line = [...document.querySelectorAll("#move-context li")].find(item => item.innerText.includes(context));
        const text = line.innerText.replace(/\s+/g, " ").trim();
        document.getElementById("move-dialog").close();
        return text;
      },
      target,
    );

  for (const name of Object.keys(windows)) await until(`${name}'s tree`, async () => (await rows(name)) === 5);
  await focus("Alpha");
  // The auto-saves after the windows opened.
  await ctx.settle(6000);
  for (const name of Object.keys(windows)) {
    await inSidebar(name, () => {
      window.refreshCount = 0;
      const shown = window.render;
      window.render = () => {
        window.refreshCount++;
        return shown();
      };
    });
  }

  await closeLast("Alpha");
  await until("the row to go", async () => (await rows("Alpha")) === 4);
  await ctx.settle(2000);
  const afterClose = await refreshes();
  log("refreshes after a tab closed in Alpha", afterClose);
  assert.ok(afterClose.Alpha >= 1);
  assert.deepEqual([afterClose.Beta, afterClose.Gamma], [0, 0], "the other windows kept out of the queue");

  await focus("Beta");
  await until("Beta to catch up", async () => (await refreshes()).Beta > 0);
  await ctx.settle();
  const line = await moveLine("Beta", "Alpha");
  log("Alpha in Beta's Move to", line);
  assert.match(line, /4 tabs/);
  assert.equal((await refreshes()).Gamma, 0);

  // A tool or a page can close a tab of a window that does not have the focus.
  await closeLast("Gamma");
  await until("Gamma's row to go", async () => (await rows("Gamma")) === 4);
  const gamma = (await ctx.call(control, "context.list")).find(context => context.name === "Gamma");
  await ctx.call(control, "context.rename", {contextId: gamma.id, name: "Gamma renamed"});
  await until("Gamma's new name", () =>
    inSidebar("Gamma", () => document.getElementById("context-name").textContent === "Gamma renamed"),
  );
}
