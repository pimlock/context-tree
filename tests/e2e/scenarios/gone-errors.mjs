// What Firefox itself answers when a tab, a window, a group, a closed tab's entry or a container is gone, or when no
// page listens: the background takes exactly these messages for "it is gone" (GONE_ERRORS in errors.js), and reports
// any other.
export default async function goneErrors(ctx) {
  const {assert} = ctx;
  const page = await ctx.openExtensionPage("analytics.html");
  const seen = await page.evaluate(async () => {
    const background = browser.extension.getBackgroundPage();
    const [current] = await browser.tabs.query({active: true, currentWindow: true});
    const tab = await browser.tabs.create({url: "about:blank", active: false});
    await browser.tabs.remove(tab.id);
    const win = await browser.windows.create({url: "about:blank"});
    await browser.windows.remove(win.id);
    await browser.windows.update(current.windowId, {focused: true});
    const calls = {
      "tabs.get": () => browser.tabs.get(tab.id),
      "tabs.update": () => browser.tabs.update(tab.id, {active: true}),
      "tabs.remove": () => browser.tabs.remove(tab.id),
      "tabs.move": () => browser.tabs.move(tab.id, {index: 0}),
      "tabs.group": () => browser.tabs.group({tabIds: [tab.id]}),
      "sessions.getTabValue": () => browser.sessions.getTabValue(tab.id, "node"),
      "sessions.setTabValue": () => browser.sessions.setTabValue(tab.id, "node", {}),
      "sessions.removeTabValue": () => browser.sessions.removeTabValue(tab.id, "node"),
      "windows.get": () => browser.windows.get(win.id),
      "windows.update": () => browser.windows.update(win.id, {focused: true}),
      "windows.remove": () => browser.windows.remove(win.id),
      "tabs.create": () => browser.tabs.create({windowId: win.id}),
      "sessions.getWindowValue": () => browser.sessions.getWindowValue(win.id, "context"),
      "sessions.setWindowValue": () => browser.sessions.setWindowValue(win.id, "context", "none"),
      "sessions.removeWindowValue": () => browser.sessions.removeWindowValue(win.id, "context"),
      "tabGroups.get": () => browser.tabGroups.get(123456),
      "tabs.group into a group": () => browser.tabs.group({tabIds: [current.id], groupId: 123456}),
      "sessions.restore": () => browser.sessions.restore("999999"),
      "sessions.forgetClosedTab": () => browser.sessions.forgetClosedTab(current.windowId, "999999"),
      "sessions.forgetClosedWindow": () => browser.sessions.forgetClosedWindow("999999"),
      "contextualIdentities.remove": () => browser.contextualIdentities.remove("firefox-container-9999"),
      // A closed window has no tabs, which is no error.
      "tabs.query": () => browser.tabs.query({windowId: win.id}),
    };
    const answers = {};
    for (const [name, call] of Object.entries(calls)) {
      answers[name] = await call().then(
        value => ({value: Array.isArray(value) ? value.length : typeof value}),
        error => ({message: error.message, isGone: background.isGoneError(error)}),
      );
    }
    return {answers, ids: {tab: tab.id, window: win.id}};
  });
  ctx.log("answers", seen.answers);
  const gone = message => ({message, isGone: true});
  const tab = gone(`Invalid tab ID: ${seen.ids.tab}`);
  const win = gone(`Invalid window ID: ${seen.ids.window}`);
  assert.deepEqual(seen.answers, {
    "tabs.get": tab,
    "tabs.update": tab,
    "tabs.remove": tab,
    "tabs.move": tab,
    "tabs.group": tab,
    "sessions.getTabValue": tab,
    "sessions.setTabValue": tab,
    "sessions.removeTabValue": tab,
    "windows.get": win,
    "windows.update": win,
    "windows.remove": win,
    "tabs.create": win,
    "sessions.getWindowValue": win,
    "sessions.setWindowValue": win,
    "sessions.removeWindowValue": win,
    "tabGroups.get": gone("No group with id: 123456"),
    "tabs.group into a group": gone("No group with id: 123456"),
    "sessions.restore": gone("Could not restore object using sessionId 999999."),
    "sessions.forgetClosedTab": gone("Could not find closed tab using sessionId 999999."),
    "sessions.forgetClosedWindow": gone("Could not find closed window using sessionId 999999."),
    "contextualIdentities.remove": gone("Invalid contextual identity: firefox-container-9999"),
    "tabs.query": {value: 0},
  });

  // Firefox 163 has no answer to tabs.get while windows.create({tabId}) moves the tab: "An unexpected error occurred",
  // its text for any failure of its own code. The background asks then too (tabs.onAttached), and reports nothing.
  const moved = await page.evaluate(async () => {
    const tab = await browser.tabs.create({url: "about:blank", active: false});
    const answers = [];
    const ask = id =>
      browser.tabs.get(id).then(
        () => answers.push("answered"),
        error => answers.push(error.message),
      );
    browser.tabs.onAttached.addListener(ask);
    const {id} = await browser.windows.create({tabId: tab.id});
    await new Promise(done => setTimeout(done, 500));
    browser.tabs.onAttached.removeListener(ask);
    await browser.windows.remove(id);
    return answers;
  });
  ctx.log("tabs.get in tabs.onAttached", moved);
  assert.equal(moved.length, 1);
  assert.deepEqual(await ctx.reportedErrors(), {total: 0, errors: []});

  // The background tells its pages what changed, also when none is open: Firefox opened the sidebar when it installed
  // the extension, so that closes too. The code runs in the background's own page, since this one closes first.
  await page.evaluate(() => {
    const background = browser.extension.getBackgroundPage();
    const send = `setTimeout(() => {
      window.sentToNobody = browser.runtime.sendMessage({nobody: "listens"}).then(
        () => ({}),
        error => ({message: error.message, isGone: isGoneError(error)}),
      );
    }, 1000);`;
    new background.Function(send)();
  });
  await page.close();
  await ctx.inFirefox(`{
    for (const win of Services.wm.getEnumerator("navigator:browser")) win.SidebarController.hide();
    null;
  }`);
  await ctx.settle(1500);
  const again = await ctx.openExtensionPage("analytics.html");
  assert.deepEqual(
    await again.evaluate(() => browser.extension.getBackgroundPage().sentToNobody),
    gone("Could not establish connection. Receiving end does not exist."),
  );
}
