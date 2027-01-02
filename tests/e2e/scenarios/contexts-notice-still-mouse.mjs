// When the saved contexts are read again, the notice of the sidebar and of the palette goes by itself, and all that is
// below it moves up under a mouse that rests (#556). A press right after that, without a move, must not act on what came
// under the mouse: in the sidebar the × of another tab, in the palette another command. Once the user has had the time to
// see what is there, the same press works.
//
// Settings has the same notice above every page (#583), and the guard of page-notice.js: the switch that comes under the
// mouse is not turned by such a press.
//
// The store refuses as in contexts-not-read.mjs: the index gets a schema that this version does not know, and the
// extension starts again. That is done once for each of the pages, as the mouse can rest in one tab only.
const ID = "context-tree@pimlock.github.io";
const INDEX = "contextIndex.v1";
// For how long a press counts only for what was there before (SEEN_AFTER in sidebar.js and contexts.js).
const SEEN_AFTER = 600;
const TITLES = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"];

export default async function contextsNoticeStillMouse(ctx) {
  const {assert, log} = ctx;
  const until = async (what, check, seconds = 15) => {
    const started = Date.now();
    let last;
    while (Date.now() - started < seconds * 1000) {
      last = await check().catch(error => `failed: ${error.message}`);
      if (last === true) return;
      await ctx.settle(100);
    }
    throw new Error(`Timed out after ${seconds} s: ${what} (${JSON.stringify(last)})`);
  };
  const setSchema = (page, schema) =>
    page.evaluate(
      async (key, value) => {
        const {[key]: index} = await browser.storage.local.get(key);
        await browser.storage.local.set({[key]: {...index, schema: value}});
      },
      INDEX,
      schema,
    );
  // Makes the store refuse, and returns a page of the extension that can make it work again.
  const refuse = async page => {
    await setSchema(page, 2);
    await ctx.inFirefox(`(async () => {
      const {AddonManager} = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
      const addon = await AddonManager.getAddonByID(${JSON.stringify(ID)});
      await addon.reload();
      return 1;
    })()`);
    const helper = await ctx.openExtensionPage("analytics.html");
    await until("the extension runs again", async () => {
      const reply = await helper.evaluate(() => browser.runtime.sendMessage({v: 1, method: "error.list"}));
      return reply?.ok === true;
    });
    return helper;
  };
  const hasNotice = page => page.evaluate(() => document.getElementById("page-notice").innerText.trim() !== "");
  // Resolves in the page at the moment its notice goes, with the time of that moment.
  const noticeGone = page =>
    page.evaluate(
      () =>
        new Promise(resolve => {
          const notice = document.getElementById("page-notice");
          new MutationObserver((_changes, observer) => {
            if (notice.childNodes.length) return;
            observer.disconnect();
            resolve(performance.now());
          }).observe(notice, {childList: true});
        }),
    );
  // Notes when the page gets a press, to tell how long after the notice it came.
  const watchPresses = page =>
    page.evaluate(() => {
      window.pressedAt = [];
      window.addEventListener("mousedown", event => window.pressedAt.push(event.timeStamp), true);
    });
  // A press and a release where the mouse is, as soon as the notice is gone. Returns how long after that it came.
  const pressWhenGone = async page => {
    const gone = noticeGone(page);
    await setSchema(page, 1);
    const goneAt = await gone;
    await page.mouse.down();
    await page.mouse.up();
    const [pressedAt] = await page.evaluate(() => window.pressedAt);
    const after = Math.round(pressedAt - goneAt);
    // A slower press would say nothing about the guard.
    assert.ok(after < SEEN_AFTER - 100, `the press came ${after} ms after the notice went, too late for this check`);
    return after;
  };
  const openTabs = page =>
    page.evaluate(async () =>
      (await browser.tabs.query({currentWindow: true})).map(tab => [tab.title, tab.pinned, tab.mutedInfo.muted]),
    );

  for (const title of TITLES) await ctx.openTab(ctx.pageUrl(title));
  const setup = await ctx.openExtensionPage("options.html");
  const windowId = await setup.evaluate(async () => (await browser.windows.getCurrent()).id);
  await ctx.call(setup, "context.bind", {windowId, name: "Lisbon in May"});

  // ---- The sidebar: the mouse rests on the × of "Charlie".
  let helper = await refuse(setup);
  const sidebar = await ctx.openExtensionPage("sidebar.html", {width: 300, height: 640});
  await until("the sidebar has its notice", () => hasNotice(sidebar));
  const rowTitles = () =>
    sidebar.evaluate(() =>
      [...document.querySelectorAll("#tree [role=treeitem] .tab-title")].map(row => row.textContent),
    );
  await until("the sidebar lists the tabs", async () => {
    const rows = await rowTitles();
    return TITLES.every(title => rows.includes(title));
  });
  await ctx.refocus(sidebar);
  await watchPresses(sidebar);
  const closeOf = title =>
    sidebar.evaluate(wanted => {
      const row = [...document.querySelectorAll("#tree [role=treeitem]")].find(
        item => item.querySelector(".tab-title")?.textContent === wanted,
      );
      const {left, top, width, height} = row.querySelector(".close-tab").getBoundingClientRect();
      return {x: left + width / 2, y: top + height / 2};
    }, title);
  const underMouse = (page, place) =>
    page.evaluate(({x, y}) => {
      const element = document.elementFromPoint(x, y);
      const row = element?.closest("[role=treeitem], .option");
      const title = row?.querySelector(".tab-title, .label")?.textContent ?? "nothing";
      return `${title} / ${element?.closest("button")?.className ?? element?.tagName.toLowerCase()}`;
    }, place);
  // The × shows once the mouse is on the row.
  let place = await closeOf("Charlie");
  await sidebar.mouse.move(place.x - 40, place.y);
  place = await closeOf("Charlie");
  await sidebar.mouse.move(place.x, place.y, {steps: 5});
  await ctx.settle(SEEN_AFTER + 300);
  assert.equal(await underMouse(sidebar, place), "Charlie / close-tab");
  const headerHeight = () => sidebar.evaluate(() => document.getElementById("sidebar-header").offsetHeight);
  const header = [await headerHeight()];
  await ctx.shot(sidebar, "sidebar-mouse-on-charlie");

  let after = await pressWhenGone(sidebar);
  header.push(await headerHeight());
  const came = await underMouse(sidebar, place);
  log("sidebar: the header's height with and without the notice, and what came under the mouse", [...header, came]);
  log("sidebar: the press came after ms", after);
  assert.ok(header[1] < header[0], "the rows moved up");
  assert.notEqual(came, "Charlie / close-tab");
  assert.match(came, / \/ close-tab$/, "another tab's × is under the mouse, so the check means something");
  await ctx.settle(SEEN_AFTER + 400);
  assert.deepEqual(
    (await rowTitles()).filter(title => TITLES.includes(title)),
    TITLES,
    "the press closed no tab",
  );
  await ctx.shot(sidebar, "sidebar-nothing-closed");

  // The same press a moment later is meant for what is there now.
  const [aimed] = (await underMouse(sidebar, place)).split(" / ");
  await sidebar.mouse.down();
  await sidebar.mouse.up();
  await until("the tab under the mouse closes", async () => !(await rowTitles()).includes(aimed));
  const left = TITLES.filter(title => title !== aimed);
  assert.deepEqual(
    (await rowTitles()).filter(title => TITLES.includes(title)),
    left,
  );
  await sidebar.close();

  // ---- The palette: the mouse rests on its first command.
  helper = await refuse(helper);
  const palette = await ctx.openExtensionPage("contexts.html#commands", {width: 900, height: 600});
  await ctx.paletteLoaded(palette);
  await until("the palette has its notice", () => hasNotice(palette));
  await until("the palette lists its commands", () =>
    palette.evaluate(() => document.querySelectorAll("#results [role=option]").length > 5),
  );
  await watchPresses(palette);
  const firstRow = () =>
    palette.evaluate(() => {
      const {left, top, width, height} = document.querySelector("#results [role=option]").getBoundingClientRect();
      return {x: left + width / 2, y: top + height / 2};
    });
  place = await firstRow();
  await palette.mouse.move(place.x - 40, place.y + 2);
  await palette.mouse.move(place.x, place.y, {steps: 5});
  await ctx.settle(SEEN_AFTER + 300);
  const rested = await underMouse(palette, place);
  const resultsTop = () => palette.evaluate(() => document.getElementById("results").getBoundingClientRect().top);
  const tops = [await resultsTop()];
  const before = await openTabs(palette);
  await ctx.shot(palette, "palette-mouse-on-first-command");

  after = await pressWhenGone(palette);
  tops.push(await resultsTop());
  log("palette: the top of the results with and without the notice", tops);
  log("palette: under the mouse before and after", [rested, await underMouse(palette, place)]);
  log("palette: the press came after ms", after);
  assert.ok(tops[1] < tops[0], "the results moved up");
  await ctx.settle(SEEN_AFTER + 400);
  const state = () =>
    palette.evaluate(() => ({
      step: document.body.dataset.step ?? null,
      status: document.getElementById("status").textContent,
      search: document.getElementById("search").value,
    }));
  assert.deepEqual(await state(), {step: null, status: "", search: ""}, "the press ran no command");
  assert.deepEqual(await openTabs(palette), before, "and changed no tab");
  await ctx.shot(palette, "palette-nothing-ran");

  // The same press a moment later runs the command that is under the mouse now.
  const command = await underMouse(palette, place);
  assert.doesNotMatch(command, /^nothing/, "a command is under the mouse");
  await palette.mouse.down();
  await palette.mouse.up();
  await until(`"${command}" ran`, async () => {
    // A command that is done closes the palette; others open a step, or change a tab.
    const now = await state().catch(() => "closed");
    if (now === "closed" || now.step !== null || now.status !== "") return true;
    return JSON.stringify(await openTabs(helper)) !== JSON.stringify(before);
  });
  log("palette: the later press ran", command);

  // ---- Settings: the mouse rests where a switch of Appearance will be once the notice is gone.
  helper = await refuse(helper);
  const settings = await ctx.openExtensionPage("options.html#appearance", {width: 1000, height: 800});
  await until("Settings has its notice", () => hasNotice(settings));
  await until("the switches work", () => settings.evaluate(() => !document.getElementById("show-tab-age").disabled));
  await watchPresses(settings);
  const switchPlace = () =>
    settings.evaluate(() => {
      const {left, top, width, height} = document.getElementById("show-tab-age").getBoundingClientRect();
      return {x: left + width / 2, y: top + height / 2};
    });
  // How far everything below the notice moves up when it goes: its height and the room below it.
  const shift = await settings.evaluate(() => {
    const top = id => document.getElementById(id).getBoundingClientRect().top;
    return top("appearance") - top("page-notice");
  });
  const withNotice = await switchPlace();
  place = {x: withNotice.x, y: withNotice.y - shift};
  await settings.mouse.move(place.x - 40, place.y + 2);
  await settings.mouse.move(place.x, place.y, {steps: 5});
  await ctx.settle(SEEN_AFTER + 300);
  const switches = () =>
    settings.evaluate(() =>
      [...document.querySelectorAll("#appearance input[type=checkbox]")].map(input => [input.id, input.checked]),
    );
  const atMouse = () =>
    settings.evaluate(
      ({x, y}) => document.elementFromPoint(x, y)?.closest("label")?.querySelector("input")?.id ?? null,
      place,
    );
  const restedOn = await atMouse();
  const switchesBefore = await switches();
  await ctx.shot(settings, "settings-mouse-above-switch");
  after = await pressWhenGone(settings);
  const cameUnder = await atMouse();
  log("settings: under the mouse with and without the notice", [restedOn, cameUnder]);
  log("settings: the press came after ms", after);
  assert.equal(cameUnder, "show-tab-age", "the switch came under the mouse, so the check means something");
  assert.notEqual(restedOn, cameUnder);
  await ctx.settle(SEEN_AFTER + 400);
  assert.deepEqual(await switches(), switchesBefore, "the press turned no switch");
  await ctx.shot(settings, "settings-nothing-turned");
  // The same press a moment later turns it.
  await settings.mouse.down();
  await settings.mouse.up();
  await until("the switch under the mouse is turned", async () => {
    const now = Object.fromEntries(await switches());
    return now[cameUnder] !== Object.fromEntries(switchesBefore)[cameUnder];
  });
}
