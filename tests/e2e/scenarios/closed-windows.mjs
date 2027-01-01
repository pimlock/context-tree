// A window can close while the background is at work for it: while an auto-save reads it or stores its context, or
// while the windows of empty contexts are saved. What that work goes on to do notes nothing about the window any more,
// and starts no wait for its tabs, as the browser reports a closed window only once and nothing would drop that
// again (#579). The close is the browser's own. When it happens is arranged inside the background, by a wrapper around
// one of its functions, as no scenario can close a window at such a moment from outside. The background waits for each
// of these functions, and none of them counts on the window being open when it starts.

/* biome-ignore-all lint/correctness/noUndeclaredVariables: names of the background, where these functions run. */

// What the background keeps by the window's ID.
function keptFor(id) {
  const record = knownWindow(id);
  const fields = Object.entries(record ?? {}).flatMap(([name, value]) =>
    value === undefined || value === false ? [] : [`record.${name}`],
  );
  const others = {
    changedWindows,
    movedTabIds,
    movedTabsRead,
    closedPlaces,
    passedWindows,
    strays,
    stillOpenNotices,
    slowCloses,
  };
  return [
    ...(record ? ["record"] : []),
    ...fields,
    ...Object.entries(others).flatMap(([name, kept]) => (kept.has(id) ? [name] : [])),
    ...(isGoing(id) ? ["going"] : []),
  ];
}

// The next time the background calls its function `name` for `watched`, a window or a context that is stored, the window
// `closing` closes first, and the function goes on once the background has heard of it.
function closeAt(name, closing, watched) {
  const real = globalThis[name];
  if (typeof real !== "function") throw new Error(`The background has no function ${name}`);
  globalThis.closedAt = null;
  globalThis[name] = function (...args) {
    const isStored = args[0]?.saved?.some?.(context => context.id === watched);
    const isNow = isStored || args[0] === watched;
    if (!isNow) return real.apply(this, args);
    globalThis[name] = real;
    const heard = new Promise(resolve => {
      const listener = id => {
        if (id !== closing) return;
        browser.windows.onRemoved.removeListener(listener);
        resolve();
      };
      // After the background's own listeners, so it has dropped what it knew of the window.
      browser.windows.onRemoved.addListener(listener);
    });
    return browser.windows
      .remove(closing)
      .then(() => heard)
      .then(() => {
        globalThis.closedAt = name;
        return real.apply(this, args);
      });
  };
}

export default async function closedWindows(ctx) {
  const {assert, log} = ctx;
  const isChrome = Boolean(ctx.worker);
  const page = await ctx.openExtensionPage(isChrome ? "sidebar.html" : "analytics.html", {width: 360, height: 600});
  // Runs a function in the background's own scope: its page in Firefox, its worker in Chrome.
  const inBackground = (run, ...args) =>
    isChrome
      ? ctx.worker.evaluate(run, ...args)
      : page.evaluate(
          (source, values) => {
            const background = browser.extension.getBackgroundPage();
            return new background.Function(`return (${source})(...arguments)`)(...values);
          },
          run.toString(),
          args,
        );
  const until = async (what, check) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (await check()) return;
      await ctx.settle(100);
    }
    throw new Error(`Timed out: ${what}`);
  };
  const isOpen = id =>
    page.evaluate(async windowId => (await browser.windows.getAll()).some(win => win.id === windowId), id);
  const closedBy = async name => {
    await until(`the window closes in ${name}`, async () => (await inBackground(() => globalThis.closedAt)) === name);
  };
  const closed = {};
  // A window with two pages that is a context's, and saved.
  const contextIds = new Map();
  const openContext = async name => {
    const id = await page.evaluate(
      async urls => (await browser.windows.create({url: urls, focused: false})).id,
      [ctx.pageUrl(`${name} A`), ctx.pageUrl(`${name} B`)],
    );
    await until("the pages load", () =>
      page.evaluate(async windowId => {
        const tabs = await browser.tabs.query({windowId});
        return tabs.length === 2 && tabs.every(tab => tab.status === "complete" && tab.url !== "about:blank");
      }, id),
    );
    const context = await ctx.call(page, "context.bind", {windowId: id, name: `Closes when ${name}`});
    contextIds.set(id, context.id);
    // The save that follows is over.
    await until("the window is saved", async () => !(await inBackground(keptFor, id)).includes("changedWindows"));
    await ctx.settle(700);
    return id;
  };

  // Two empty contexts in their windows. The first one gets a page, so the background saves the windows of empty contexts
  // one after the other. The second one closes when it is at the first.
  const first = await ctx.call(page, "context.create", {name: "Empty one"});
  const second = await ctx.call(page, "context.create", {name: "Empty two"});
  await ctx.settle(1000);
  // Chrome has saved the new-tab page that each of them opened with.
  await ctx.changeSaved(page, saved => {
    for (const {id} of [first, second]) saved[id].tabs = [];
  });
  await inBackground(closeAt, "saveReturnedWindow", second.windowId, first.windowId);
  await page.evaluate(
    async (windowId, url) => {
      const [tab] = await browser.tabs.query({windowId});
      await browser.tabs.update(tab.id, {url});
    },
    first.windowId,
    ctx.pageUrl("Page of the first"),
  );
  await closedBy("saveReturnedWindow");
  closed["the windows of empty contexts are saved"] = second.windowId;

  // A window of a context gets one more tab, so an auto-save comes half a second later. The window closes while that
  // save is at one of its steps for it.
  const steps = {
    "an auto-save reads its tabs": "liveContext",
    "an auto-save reads the list of the tabs that left it": "tabsMovedFrom",
    "an auto-save stores its context": "storeContexts",
    "an auto-save brings its list of closed tabs up to date": "updateClosedByUser",
  };
  for (const [when, name] of Object.entries(steps)) {
    const id = await openContext(name);
    await inBackground(closeAt, name, id, name === "storeContexts" ? contextIds.get(id) : id);
    await page.evaluate(windowId => browser.tabs.create({windowId, active: false}), id);
    await closedBy(name);
    assert.equal(await isOpen(id), false);
    closed[`${when} (${name})`] = id;
  }

  // The user's own ways of closing a window of a context that go through its tabs: the last tabs close, or the last tab
  // moves to another window. The background hears of the tabs first, and is still at work for them when the window goes.
  const ways = {
    "its tabs close": windowId =>
      page.evaluate(
        async id => browser.tabs.remove((await browser.tabs.query({windowId: id})).map(tab => tab.id)),
        windowId,
      ),
    "its last tab moves to another window": windowId =>
      page.evaluate(
        async (id, to) => {
          const [kept, ...others] = await browser.tabs.query({windowId: id});
          await browser.tabs.remove(others.map(tab => tab.id));
          await browser.tabs.move(kept.id, {windowId: to, index: -1});
        },
        windowId,
        first.windowId,
      ),
  };
  for (const [when, close] of Object.entries(ways)) {
    const id = await openContext(when);
    await close(id);
    await until("the window closes", async () => !(await isOpen(id)));
    closed[when] = id;
  }

  // What was under way has ended, and so has the wait of the first window, ten seconds after its page came.
  await until("the first window no longer waits for its tabs", async () => {
    const watch = await inBackground(id => Boolean(returningWindow(id)), first.windowId);
    return !watch;
  });
  await ctx.settle(1500);
  const left = {};
  for (const [when, id] of Object.entries(closed)) {
    // A window with a change is among those until the next auto-save, which takes all of them out.
    const kept = (await inBackground(keptFor, id)).filter(name => name !== "changedWindows");
    if (kept.length) left[when] = kept;
  }
  const waits = await inBackground(() => hasReturningWindows());
  log("windows that closed while the background was at work for them", Object.keys(closed));
  log("left by the ID of a closed window", left);
  log("a window still waits for its tabs", waits);
  assert.deepEqual(left, {});
  assert.equal(waits, false, "no window waits for its tabs");
  for (const id of Object.values(closed)) assert.equal(await inBackground(windowId => hasClosed(windowId), id), true);
  assert.equal(await isOpen(first.windowId), true, "the first window is open");
}
