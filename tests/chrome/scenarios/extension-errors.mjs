// ctx.consoleErrors has every console.error, uncaught error and unhandled rejection of the extension's pages and of its
// service worker, once each, under the names that the Firefox harness gives them (tests/e2e/scenarios/extension-errors.mjs).
// The run fails on each that a scenario did not name. The errors are injected into the unchanged pages.
export default async function extensionErrors(ctx) {
  const {assert} = ctx;
  const expect = (source, marker) =>
    ctx.expectErrors(
      `[${source}] ${marker} console Error: reason`,
      `[${source}] uncaught: TypeError: ${marker} thrown`,
      `[${source}] unhandled rejection: Error: ${marker} rejected`,
    );
  const check = async () => {
    await ctx.flushConsoleErrors();
    assert.deepEqual([...ctx.consoleErrors].sort(), [...ctx.expectedErrors].sort());
  };
  const fail = (source, marker) =>
    source.evaluate(name => {
      console.error(`${name} console`, new Error("reason"));
      Promise.reject(new Error(`${name} rejected`));
      setTimeout(() => {
        throw new TypeError(`${name} thrown`);
      });
      // Until the timeout above has run.
      return new Promise(done => setTimeout(done));
    }, marker);

  await ctx.flushConsoleErrors();
  assert.deepEqual(ctx.consoleErrors, [], "starting the extension reports nothing");

  const settings = await ctx.openExtensionPage("options.html#tools");
  await fail(settings, "page");
  expect("options.html#tools", "page");
  await check();

  await fail(ctx.worker, "worker");
  expect("background script", "worker");
  await check();

  // Errors of the extension's own code, which Chrome hands over in another way than those of the scenario's.
  await ctx.worker.evaluate(() => {
    setTimeout(globalThis.invariant, 0, false, "nameLength");
    void globalThis.dispatch({v: 2});
    return new Promise(done => setTimeout(done));
  });
  ctx.expectErrors(
    "[background script] uncaught: Error: Use a name between 1 and 80 characters.",
    "[background script] unhandled rejection: Error: Expected API version 1.",
  );
  await check();

  // A page that the extension opens, and that the scenario gets from no function of the harness.
  const own = ctx.url("tabs.html#own");
  const opened = ctx.browser.waitForTarget(target => target.url() === own);
  await settings.evaluate(url => browser.tabs.create({url, active: false}), own);
  await fail(await (await opened).page(), "own tab");
  expect("tabs.html#own", "own tab");
  await check();

  // The real toolbar popup.
  await ctx.refocus(settings);
  const shown = ctx.browser.waitForTarget(target => target.url() === ctx.url("contexts.html#commands"));
  ctx.xkey("alt+k");
  const palette = await (await shown).asPage();
  await ctx.paletteLoaded(palette);
  await fail(palette, "popup");
  expect("contexts.html#commands", "popup");
  await check();
  await palette.keyboard.press("Escape").catch(() => {});

  // A web page's errors are recorded too, under its address.
  const url = ctx.pageUrl("Web page");
  const web = await ctx.openTab(url);
  await web.evaluate(() => console.error("from the web page"));
  ctx.expectErrors(`[${url}] from the web page`);
  await check();

  // What the worker reports as unexpected (errors.js) counts once: from the console, and from the worker's own list
  // when the console did not show it. The run compares the second one after this scenario has ended.
  const report = (where, quiet) =>
    ctx.worker.evaluate(
      (place, isQuiet) => {
        const {error} = console;
        if (isQuiet) console.error = () => {};
        globalThis.reportUnlessGone(place)(new Error("Invalid tab ID: 12"));
        globalThis.reportUnlessGone(place)(new TypeError("made up"));
        console.error = error;
      },
      where,
      quiet,
    );
  await report("in the console", false);
  ctx.expectErrors("[background script] Context Tree: in the console: TypeError: made up");
  await check();
  await report("only in the list", true);
  assert.deepEqual(
    (await ctx.reportedErrors()).errors.map(({where, error}) => [where, error]),
    [
      ["in the console", "TypeError: made up"],
      ["only in the list", "TypeError: made up"],
    ],
  );
  ctx.expectErrors("[background script] Context Tree: only in the list: TypeError: made up");
}
