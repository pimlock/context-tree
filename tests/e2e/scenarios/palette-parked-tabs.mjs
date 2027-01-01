// The palette reads the tabs of parked contexts apart from those of the windows: all of them only when its results list
// them (Parked contexts on, in Tabs or All), after the open tabs are shown, and those of one context for its preview.
// Here the background holds those answers back, so that what the palette shows meanwhile can be looked at: it never says
// that nothing matches, a list that waits for them says so in its last line, and the highlight stays where the user took
// it when they arrive.
const SIZE = {width: 780, height: 580};
const OPEN = {all: true, includeNotes: true, includeUnnamed: true, parked: false};
const PARKED = {all: true, includeNotes: true, parked: "only"};

export default async function paletteParkedTabs(ctx) {
  const {assert, log} = ctx;
  const failures = [];
  const check = (name, actual, expected) => {
    log(name, actual);
    try {
      assert.deepEqual(actual, expected);
    } catch {
      failures.push({name, actual, expected});
    }
  };
  const until = async (what, done) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await done()) return;
      await ctx.settle(50);
    }
    throw new Error(`Timed out: ${what}`);
  };

  await ctx.openTab(ctx.pageUrl("Lisbon guide"));
  await ctx.openTab(ctx.pageUrl("Lisbon food"));
  const control = await ctx.openExtensionPage("options.html");
  const windowId = await control.evaluate(async () => (await browser.windows.getCurrent()).id);
  await ctx.call(control, "context.bind", {windowId, name: "Work"});
  const saved = (id, title, parentId = null) => ({
    id,
    parentId,
    title,
    url: ctx.pageUrl(title),
    containerId: null,
    active: id.endsWith("1"),
    pinned: false,
    folded: false,
  });
  const trip = await ctx.call(control, "context.import", {
    name: "Trip",
    tabs: [saved("t1", "Flight to Lisbon"), saved("t2", "Hotel in Baixa", "t1"), saved("t3", "Tram 28")],
  });
  await ctx.call(control, "context.import", {name: "Weekend", tabs: [saved("w1", "Long article")]});
  const loadingText = await control.evaluate(() => browser.i18n.getMessage("paletteLoadingTabs"));
  const noMatches = await control.evaluate(() => browser.i18n.getMessage("paletteNoMatches"));

  // The background notes what each palette asks for tabs, and holds back the answers with tabs of parked contexts while
  // `holds` is set.
  await control.evaluate(() => {
    const background = browser.extension.getBackgroundPage();
    const read = background.paletteTabs;
    background.asked = [];
    background.waiting = [];
    background.holds = false;
    background.paletteTabs = async params => {
      const {windowId: _asker, ...rest} = params;
      background.asked.push(rest);
      if (background.holds && (rest.parked === "only" || rest.contextId)) {
        await new Promise(resolve => background.waiting.push(resolve));
      }
      return read(params);
    };
  });
  const hold = value =>
    control.evaluate(holds => {
      const background = browser.extension.getBackgroundPage();
      background.holds = holds;
      background.asked = [];
    }, value);
  const asked = () => control.evaluate(() => structuredClone(browser.extension.getBackgroundPage().asked));
  const held = () => control.evaluate(() => browser.extension.getBackgroundPage().waiting.length);
  const release = () =>
    control.evaluate(() => {
      for (const answer of browser.extension.getBackgroundPage().waiting.splice(0)) answer();
    });
  const parkedOn = value =>
    control.evaluate(on => browser.storage.local.set({"searchIncludeSavedContexts.v1": on}), value);
  const open = async path => {
    const page = await ctx.openExtensionPage(path, SIZE);
    await ctx.paletteLoaded(page);
    await page.waitForSelector("#results > li");
    return page;
  };
  const state = page =>
    page.evaluate(() => {
      const results = document.querySelector("#results");
      return {
        labels: [...results.querySelectorAll("[role=option] .label")].map(label => label.textContent),
        lines: [...results.querySelectorAll(".empty")].map(line => line.textContent),
        last: results.lastElementChild?.className ?? null,
        highlighted: results.querySelector("[aria-selected=true] .label")?.textContent ?? null,
      };
    });
  const preview = page => ctx.text(page, "#preview");

  // ---- The toolbar button: the list of contexts, and the preview of a parked one
  await hold(true);
  let page = await open("contexts.html");
  await ctx.settle(300);
  check("the toolbar button asks for the tabs of the windows", await asked(), [OPEN]);
  check("and highlights the window's own context", (await state(page)).highlighted, "Work");
  assert.match(await preview(page), /Lisbon guide/);
  await page.evaluate(() => {
    window.rowsBefore = [...document.querySelectorAll("#results > li")];
  });
  await page.keyboard.press("ArrowDown");
  await until("the context's tabs are asked for", async () => (await held()) === 1);
  check("a parked context is highlighted", (await state(page)).highlighted, "Trip");
  assert.ok((await preview(page)).includes(loadingText), "its preview says that its tabs are loading");
  await ctx.shot(page, "preview-loading");
  await release();
  await until("the preview has the tabs", async () => !(await preview(page)).includes(loadingText));
  assert.match(await preview(page), /Flight to Lisbon[\s\S]*Tram 28/);
  check(
    "only the preview was drawn again",
    await page.evaluate(() =>
      [...document.querySelectorAll("#results > li")].every((row, index) => row === window.rowsBefore[index]),
    ),
    true,
  );
  check("and only that context's tabs were asked for", (await asked()).slice(1), [
    {contextId: trip.id, includeNotes: true},
  ]);
  assert.match(await ctx.focused(page), /^input#search/);
  await ctx.shot(page, "preview-loaded");
  await page.close();

  // ---- Tabs, with Parked contexts on: the open tabs first, then the parked ones
  await parkedOn(true);
  await hold(true);
  page = await open("contexts.html#tabs");
  await page.waitForSelector("#results [role=option]");
  await until("the parked tabs are asked for", async () => (await held()) === 1);
  let shown = await state(page);
  check("the open tabs are listed while the parked ones are on their way", shown.labels.includes("Lisbon guide"), true);
  check("no parked tab is listed yet", shown.labels.includes("Flight to Lisbon"), false);
  check("and the last line says that tabs are loading", [shown.lines, shown.last], [[loadingText], "empty"]);
  await ctx.shot(page, "open-tabs-while-parked-load");

  // A query with two open matches: the user goes to the second one, and stays there when the parked match arrives.
  await page.type("#search", "lisbon");
  await page.keyboard.press("ArrowDown");
  shown = await state(page);
  check("two open tabs match", shown.labels.length, 2);
  const chosen = shown.highlighted;
  check("the line is still there", shown.lines, [loadingText]);
  await ctx.shot(page, "highlight-before-parked");
  await release();
  await page.waitForSelector("#results [data-kind=saved]");
  await ctx.settle();
  shown = await state(page);
  check("the parked tab is found", shown.labels.includes("Flight to Lisbon"), true);
  check("the highlight stays on the chosen result", shown.highlighted, chosen);
  check("and nothing is loading any more", shown.lines, []);
  check("the palette asked for the open tabs, then for the parked ones", await asked(), [OPEN, PARKED]);
  assert.match(await ctx.focused(page), /^input#search/);
  await ctx.shot(page, "highlight-after-parked");
  await page.close();

  // ---- Parked contexts off: nothing of them is searched, and turning the source on asks for them once
  await parkedOn(false);
  await hold(false);
  page = await open("contexts.html#tabs");
  await page.waitForSelector("#results [role=option]");
  await page.type("#search", "flight");
  await ctx.settle();
  check("off, a parked tab is no match", (await state(page)).lines, [noMatches]);
  check("and nothing of a parked context was asked for", await asked(), [OPEN]);
  await page.keyboard.down("Control");
  await page.keyboard.press("p");
  await page.keyboard.up("Control");
  await page.waitForSelector("#results [data-kind=saved]");
  check("the key for Parked contexts finds it", (await state(page)).labels, ["Flight to Lisbon"]);
  await page.keyboard.down("Control");
  await page.keyboard.press("p");
  await page.keyboard.up("Control");
  await ctx.settle();
  await page.keyboard.down("Control");
  await page.keyboard.press("p");
  await page.keyboard.up("Control");
  await page.waitForSelector("#results [data-kind=saved]");
  check("they are asked for once", await asked(), [OPEN, PARKED]);
  await page.close();

  // ---- The real toolbar popup, on Tabs as the shortcut opens it
  await ctx.inFirefox(`Services.prefs.setBoolPref("extensions.openPopupWithoutUserGesture.enabled", true)`);
  await hold(false);
  await ctx.refocus(control);
  await control.evaluate(id => browser.extension.getBackgroundPage().openPalette(id, "tabs"), windowId);
  await ctx.paletteLoaded(control, {popup: true});
  const inPopup = (fn, ...args) =>
    control.evaluate(
      (source, values) => {
        const [popup] = browser.extension.getViews({type: "popup"});
        return new popup.Function("args", `return (${source})(...args)`)(values);
      },
      fn.toString(),
      args,
    );
  await inPopup(() => {
    const search = document.querySelector("#search");
    search.value = "tram";
    search.dispatchEvent(new Event("input"));
  });
  await until("the real popup finds the parked tab", () =>
    inPopup(() => document.querySelector("#results [data-kind=saved] .label")?.textContent === "Tram 28"),
  );
  check("the real popup asked as the palette in a tab does", await asked(), [OPEN, PARKED]);
  await inPopup(() => window.close());
  await ctx.settle(300);

  // ---- A query that only a parked tab matches, typed before its tabs are there
  await hold(true);
  page = await open("contexts.html#tabs");
  await page.type("#search", "flight");
  await until("the parked tabs are asked for", async () => (await held()) === 1);
  shown = await state(page);
  check("it says that tabs are loading, not that nothing matches", [shown.labels, shown.lines], [[], [loadingText]]);
  await ctx.shot(page, "typed-before-parked");
  // The answer that is held back holds the background's queue up, so the browser is asked.
  const windows = () => control.evaluate(async () => (await browser.windows.getAll()).length);
  const before = await windows();
  await page.keyboard.press("Enter");
  await ctx.settle();
  check("Enter has nothing to run yet", await windows(), before);
  await release();
  await page.waitForSelector("#results [data-kind=saved]");
  shown = await state(page);
  check(
    "the parked tab is found and highlighted",
    [shown.labels, shown.highlighted, shown.lines],
    [["Flight to Lisbon"], "Flight to Lisbon", []],
  );
  assert.match(await preview(page), /Flight to Lisbon[\s\S]*Hotel in Baixa/);
  await ctx.shot(page, "typed-found");
  await ctx.settle(300);
  await page.keyboard.press("Enter");
  await until(
    "Enter opens its context",
    async () => (await ctx.call(control, "context.list")).find(({id}) => id === trip.id).windowId !== null,
  );

  assert.deepEqual(failures, []);
}
