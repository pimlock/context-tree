// Once Chrome is quitting, it answers every call of an extension with "The browser is shutting down.", while its windows
// close one by one and the worker still gets their events. The worker takes that answer for something that is gone: it
// reports nothing, and no promise of it rejects without a catch (#571). Here a user quits, with Exit in Chromium's menu,
// two windows open. Every other scenario ends with the quit that DevTools asks for, and fails on such a line too.
export default async function quit(ctx) {
  const {assert} = ctx;
  const sidebar = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 700});
  await sidebar.waitForSelector("#tree [role=treeitem]");
  await sidebar.click("#rename");
  await sidebar.type("#name", "Research");
  await sidebar.keyboard.press("Enter");
  await sidebar.waitForFunction(() => document.querySelector("#context-name").textContent === "Research");
  await ctx.openTab(ctx.pageUrl("Alpha"));
  await ctx.openTab(ctx.pageUrl("Beta"));
  // A second window, with a tab group: what the worker looks at again when Chrome's list of closed windows changes.
  await ctx.worker.evaluate(async url => {
    const win = await browser.windows.create({url});
    const tab = await browser.tabs.create({windowId: win.id, url: `${url}&second`});
    await browser.tabs.group({tabIds: [tab.id], createProperties: {windowId: win.id}});
  }, ctx.pageUrl("Gamma"));
  await ctx.settle(1500);
  await ctx.refocus(sidebar);
  await ctx.flushConsoleErrors();
  assert.deepEqual(ctx.consoleErrors, [], "nothing before the quit");

  await ctx.quit({menu: true});
  assert.notEqual(ctx.browser.process().exitCode, null, "Chromium is gone");
  ctx.log("logged while Chromium quit", ctx.consoleErrors);
  assert.deepEqual(ctx.consoleErrors, [], "nothing while Chromium quit");
}
