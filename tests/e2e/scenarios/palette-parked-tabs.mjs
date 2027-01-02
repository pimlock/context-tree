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
  const weekend = await ctx.call(control, "context.import", {name: "Weekend", tabs: [saved("w1", "Long article")]});
  for (let n = 1; n <= 6; n++) {
    const tabs = [
      saved(`z${n}1`, `Zoo ${n} gate`),
      saved(`z${n}2`, `Zoo ${n} map`, `z${n}1`),
      saved(`z${n}3`, `Zoo ${n} cafe`),
    ];
    await ctx.call(control, "context.import", {name: `Zoo ${n}`, tabs});
  }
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
  // Notes each frame that the page draws: the height of the preview, where the results are, and whether the preview has
  // its tree, or the line about it, which shows only after a moment.
  const record = page =>
    page.evaluate(() => {
      window.drawn = [];
      const note = () => {
        const box = document.querySelector("#preview");
        const line = box.querySelector(".awaited");
        const list = document.querySelector("#results").getBoundingClientRect();
        window.drawn.push({
          at: Math.round(performance.now()),
          preview: Math.round(box.getBoundingClientRect().height),
          results: `${Math.round(list.top)} to ${Math.round(list.bottom)}`,
          row: document.querySelector("#results [aria-selected=true] .label")?.textContent ?? null,
          tree: Boolean(box.querySelector(".tree")),
          line: line ? getComputedStyle(line).visibility : null,
        });
        window.recording = requestAnimationFrame(note);
      };
      note();
    });
  const frames = page =>
    page.evaluate(() => {
      cancelAnimationFrame(window.recording);
      return window.drawn;
    });
  // What moved in the frames: every height of the preview, and how many places the results had.
  const moved = drawn => ({
    preview: [...new Set(drawn.map(frame => frame.preview))],
    results: new Set(drawn.map(frame => frame.results)).size,
  });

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
  await record(page);
  await ctx.settle(100);
  await page.keyboard.press("ArrowDown");
  await until("the context's tabs are asked for", async () => (await held()) === 1);
  check("a parked context is highlighted", (await state(page)).highlighted, "Trip");
  await until("its preview says that its tabs are loading", async () => (await preview(page)).includes(loadingText));
  await ctx.shot(page, "preview-loading");
  await release();
  await until("the preview has the tabs", async () => !(await preview(page)).includes(loadingText));
  assert.match(await preview(page), /Flight to Lisbon[\s\S]*Tram 28/);
  await ctx.settle(100);
  let drawn = await frames(page);
  check("the preview and the results keep their heights while a context's tabs are read", moved(drawn), {
    preview: [180],
    results: 1,
  });
  const waiting = drawn.filter(frame => frame.row === "Trip" && !frame.tree);
  check(
    "the line about loading shows only after a moment",
    [waiting[0].line, waiting.at(-1).line, waiting.find(frame => frame.line === "visible")?.at - waiting[0].at >= 150],
    ["hidden", "visible", true],
  );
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

  // Down through the parked contexts as a held key goes, and up again: nothing but the preview's tree changes.
  await hold(false);
  await record(page);
  for (const key of ["ArrowDown", "ArrowUp"]) {
    for (let press = 0; press < 7; press++) {
      await page.keyboard.press(key);
      await ctx.settle(30);
    }
    await ctx.settle(300);
  }
  drawn = await frames(page);
  log("frames while going through parked contexts", {
    frames: drawn.length,
    withoutTree: drawn.filter(frame => !frame.tree).length,
    withLine: drawn.filter(frame => frame.line === "visible").length,
  });
  check("going through parked contexts moves nothing", moved(drawn), {preview: [180], results: 1});
  check("each of them was asked for once", (await asked()).filter(params => params.contextId).length, 7);
  await page.close();

  // A preview that the user made smaller, and a small window, in which the preview gives way to the results.
  for (const [name, stored, size] of [
    ["a resized preview", 120, SIZE],
    ["a small window", null, {width: 420, height: 380}],
  ]) {
    await control.evaluate(height => browser.storage.local.set({"palettePreviewHeight.v1": height}), stored);
    await hold(true);
    page = await ctx.openExtensionPage("contexts.html", size);
    await ctx.paletteLoaded(page);
    await page.waitForSelector("#preview .tree");
    await record(page);
    await ctx.settle(100);
    await page.keyboard.press("ArrowDown");
    await until("the context's tabs are asked for", async () => (await held()) === 1);
    await ctx.settle(300);
    await release();
    await page.waitForSelector("#preview .tree");
    await ctx.settle(100);
    drawn = await frames(page);
    const {preview: heights, results: places} = moved(drawn);
    log(name, {heights, frames: drawn.length, withoutTree: drawn.filter(frame => !frame.tree).length});
    check(`${name} keeps its height too`, [heights.length, places], [1, 1]);
    if (stored) check("which is the one that was chosen", heights, [stored]);
    await page.close();
  }
  await control.evaluate(() => browser.storage.local.remove("palettePreviewHeight.v1"));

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

  // ---- All, with Parked contexts on: the header of the Tabs group says that tabs are loading, and nothing moves
  await hold(true);
  page = await open("contexts.html#all");
  await until("the parked tabs are asked for", async () => (await held()) === 1);
  const layout = () =>
    page.evaluate(() => {
      const list = document.querySelector("#results").getBoundingClientRect();
      const [, header] = document.querySelectorAll("#results .group");
      const box = header.getBoundingClientRect();
      return {
        tabs: header.querySelector(".group-more").textContent,
        inView: box.top >= list.top && box.bottom <= list.bottom,
        lines: document.querySelectorAll("#results .empty").length,
        rows: [...document.querySelectorAll("#results > li")].map(row => Math.round(row.getBoundingClientRect().top)),
        labels: [...document.querySelectorAll("#results [role=option] .label")].map(label => label.textContent),
      };
    });
  const waitingAll = await layout();
  check(
    "All says it in the header of its Tabs group, in view, without a line",
    [waitingAll.tabs, waitingAll.inView, waitingAll.lines],
    [loadingText, true, 0],
  );
  await ctx.shot(page, "all-while-parked-load");
  await release();
  await until("the header has the count", async () => (await layout()).tabs !== loadingText);
  const loadedAll = await layout();
  check(
    "when they are there, every row is where it was",
    [loadedAll.rows, loadedAll.labels],
    [waitingAll.rows, waitingAll.labels],
  );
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

  // ---- A parked context is opened, and another deleted, while the palette stays open: their tabs were parked when it
  // read the open tabs, and are not when it reads the parked ones
  const gone = await ctx.call(control, "context.import", {name: "Gone soon", tabs: [saved("g1", "Old receipt")]});
  await parkedOn(true);
  await hold(false);
  page = await open("contexts.html");
  await page.evaluate(() => {
    window.copied = [];
    navigator.clipboard.writeText = async text => {
      window.copied.push(text);
    };
    window.close = () => {};
  });
  const {windowId: weekendWindow} = await ctx.call(control, "context.open", {contextId: weekend.id});
  await until(
    "Weekend is open",
    async () => (await ctx.call(control, "tree.get", {windowId: weekendWindow})).length === 1,
  );
  await ctx.call(control, "context.delete", {contextId: gone.id, expectedTabs: 1});
  await ctx.refocus(page);
  await page.type("#search", "#article");
  await page.waitForSelector("#results [role=option]");
  check("Tabs finds the tab of the context that was opened meanwhile", (await state(page)).labels, ["Long article"]);
  check("after all tabs were read again, in one answer", await asked(), [
    OPEN,
    PARKED,
    {all: true, includeNotes: true, includeUnnamed: true},
  ]);
  const copyAll = await control.evaluate(() => browser.i18n.getMessage("paletteCopyAllMarkdown"));
  const copyOf = async name => {
    await page.$eval("#search", field => {
      field.value = "";
      field.dispatchEvent(new Event("input"));
    });
    await page.type("#search", `@${name}`);
    await ctx.settle();
    const tree = await page.evaluate(() =>
      [...document.querySelectorAll("#preview .tree-title")].map(row => row.textContent),
    );
    await page.keyboard.press("ArrowRight");
    await page.type("#search", copyAll);
    await page.keyboard.press("Enter");
    await ctx.settle();
    const copied = await page.evaluate(() => window.copied.splice(0));
    return {tree, copied, status: await ctx.text(page, "#status")};
  };
  const opened = await copyOf("weekend");
  check(
    "its preview has its tab, and its links are copied",
    [opened.tree, opened.copied.length, opened.copied[0]?.includes("Long article")],
    [["Long article"], 1, true],
  );
  await page.keyboard.press("Escape");
  const deleted = await copyOf("gone");
  check(
    "for the context that was deleted, nothing is written",
    [deleted.tree, deleted.copied, deleted.status],
    [[], [], await control.evaluate(() => browser.i18n.getMessage("paletteNoLinks"))],
  );
  await ctx.shot(page, "deleted-elsewhere-nothing-copied");
  await page.close();
  await ctx.call(control, "context.park", {windowId: weekendWindow, contextId: weekend.id});
  await ctx.refocus(control);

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
