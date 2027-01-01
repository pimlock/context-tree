// What Chromium itself answers when a tab, a window, a group or a closed tab's entry is gone, or when no page listens:
// the background takes exactly these messages for "it is gone" (GONE_ERRORS in errors.js), and reports any other.
// Session values go through chrome/compat.js, which gives them Firefox's messages.
export default async function goneErrors(ctx) {
  const {assert} = ctx;
  const seen = await ctx.worker.evaluate(async () => {
    const tab = await browser.tabs.create({url: "about:blank"});
    await browser.tabs.remove(tab.id);
    const win = await browser.windows.create({url: "about:blank"});
    await browser.windows.remove(win.id);
    const calls = {
      "tabs.get": () => browser.tabs.get(tab.id),
      "tabs.update": () => browser.tabs.update(tab.id, {active: true}),
      "tabs.remove": () => browser.tabs.remove(tab.id),
      "tabs.move": () => browser.tabs.move(tab.id, {index: 0}),
      "tabs.group": () => browser.tabs.group({tabIds: [tab.id]}),
      "sessions.setTabValue": () => browser.sessions.setTabValue(tab.id, "node", {}),
      "windows.get": () => browser.windows.get(win.id),
      "windows.update": () => browser.windows.update(win.id, {focused: true}),
      "windows.remove": () => browser.windows.remove(win.id),
      "tabs.create": () => browser.tabs.create({windowId: win.id}),
      "sessions.getWindowValue": () => browser.sessions.getWindowValue(win.id, "context"),
      "tabGroups.get": () => browser.tabGroups.get(123456),
      "sessions.restore": () => browser.sessions.restore("999999"),
      "runtime.sendMessage": () => browser.runtime.sendMessage({nobody: "listens"}),
    };
    const answers = {};
    for (const [name, call] of Object.entries(calls)) {
      answers[name] = await call().then(
        () => ({}),
        error => ({message: error.message, isGone: globalThis.isGoneError(error)}),
      );
    }
    return {answers, ids: {tab: tab.id, window: win.id}};
  });
  ctx.log("answers", seen.answers);
  const gone = message => ({message, isGone: true});
  const tab = gone(`No tab with id: ${seen.ids.tab}.`);
  const win = gone(`No window with id: ${seen.ids.window}.`);
  assert.deepEqual(seen.answers, {
    "tabs.get": tab,
    "tabs.update": tab,
    "tabs.remove": tab,
    "tabs.move": tab,
    "tabs.group": tab,
    "sessions.setTabValue": gone(`Invalid tab ID: ${seen.ids.tab}`),
    "windows.get": win,
    "windows.update": win,
    "windows.remove": win,
    "tabs.create": win,
    "sessions.getWindowValue": gone(`Invalid window ID: ${seen.ids.window}`),
    "tabGroups.get": gone("No group with id: 123456."),
    "sessions.restore": gone('Invalid session id: "999999".'),
    "runtime.sendMessage": gone("Could not establish connection. Receiving end does not exist."),
  });

  // What the worker reports as unexpected reaches the run's list of console errors, and the worker's own list.
  const list = await ctx.worker.evaluate(() => {
    globalThis.reportUnlessGone("gone-errors")(new TypeError("made up"));
    return globalThis.request({v: 1, method: "error.list"});
  });
  assert.deepEqual(
    list.result.errors.map(({where, error}) => [where, error]),
    [["gone-errors", "TypeError: made up"]],
  );
  for (let tries = 0; !ctx.consoleErrors.length && tries < 50; tries++) await ctx.settle(100);
  assert.deepEqual(ctx.consoleErrors, ["[service worker] Context Tree: gone-errors: TypeError: made up"]);
}
