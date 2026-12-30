// The palette finds tab groups by name and note, and goes to the first tab of the chosen one: in another window, also when
// the group is collapsed, and in a parked context (#512).
const SIZE = {width: 780, height: 580};

export default async function paletteGroups(ctx) {
  const {assert, log} = ctx;
  const sidebar = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 640});
  const windowId = await sidebar.evaluate(async () => (await browser.windows.getCurrent()).id);
  const call = (method, params = {}) => ctx.call(sidebar, method, {windowId, ...params});
  const until = async (what, expected, read) => {
    let last;
    for (let i = 0; i < 100; i++) {
      last = await read().catch(error => error.message);
      if (JSON.stringify(last) === JSON.stringify(expected)) return log(what, last);
      await ctx.settle(100);
    }
    assert.deepEqual(last, expected, what);
  };

  const ids = {};
  for (const title of ["Museum hours", "Tram map", "Bike rental", "Kitchen paint", "Lamp shops"]) {
    ids[title] = (await call("tab.open", {url: ctx.pageUrl(title), active: false})).id;
  }
  await until("pages loaded", true, async () => {
    const titles = (await call("tree.get")).map(tab => tab.title);
    return Object.keys(ids).every(title => titles.includes(title));
  });
  const lisbon = await call("group.create", {
    tabIds: [ids["Museum hours"], ids["Tram map"], ids["Bike rental"]],
    title: "Lisbon",
  });
  await call("group.note.set", {groupId: lisbon.id, note: "Book the museum by Friday"});
  await call("group.create", {tabIds: [ids["Lamp shops"]], title: "Flat", color: "red"});
  const {contextId, windowId: away} = await call("group.move", {groupId: lisbon.id, newContextName: "Holiday"});
  const [moved] = await call("group.list", {windowId: away});
  await call("group.update", {windowId: away, groupId: moved.id, collapsed: true});

  const openPalette = async scope => {
    await ctx.refocus(sidebar);
    const page = await ctx.openExtensionPage(`contexts.html#${scope}`, SIZE);
    await ctx.paletteLoaded(page);
    await page.waitForSelector("#results [role=option]");
    return page;
  };
  const search = async (page, query) => {
    await page.$eval("#search", field => field.select());
    await page.keyboard.type(query);
    await ctx.settle(200);
    return page.$$eval("#results [role=option]", rows =>
      rows.map(row => `${row.dataset.kind}: ${row.querySelector(".label").textContent}`),
    );
  };
  // What the group's window shows: its current tab, whether the group is collapsed, and whether the window is focused.
  const shown = async () => {
    const context = (await call("context.list")).find(item => item.id === contextId);
    const current = (await call("tree.get", {windowId: context.windowId})).find(tab => tab.active);
    const focused = await sidebar.evaluate(async id => (await browser.windows.get(id)).focused, context.windowId);
    return [current.title, focused];
  };

  let page = await openPalette("tabs");
  assert.ok(!(await search(page, " ")).some(row => row.startsWith("tab-group")), "no groups without a query");
  assert.deepEqual(await search(page, "flat"), ["tab-group: Flat"]);
  assert.deepEqual(await search(page, "friday"), ["tab-group: Lisbon"]);
  assert.equal((await search(page, "lisbon"))[0], "tab-group: Lisbon");
  for (const scheme of ["light", "dark"]) {
    await ctx.colorScheme(page, scheme);
    await ctx.shot(page, `group-${scheme}`);
  }
  // Another tab of the group is the current one, so that Enter has something to change.
  await call("tab.focus", {windowId: away, tabId: ids["Bike rental"]});
  await call("group.update", {windowId: away, groupId: moved.id, collapsed: true});
  await ctx.refocus(page);
  await page.keyboard.press("Enter");
  await until("Enter goes to the first tab in the other window", ["Museum hours", true], shown);
  log("the group afterwards", await call("group.list", {windowId: away}));

  // The → actions, in the group's window.
  const inAway = async () => {
    const [group] = await call("group.list", {windowId: away});
    const titles = (await call("tree.get", {windowId: away})).filter(tab => tab.groupId).map(tab => tab.title);
    return [group?.title, group?.color, titles.length];
  };
  const act = async (query, action, text) => {
    page = await openPalette("tabs");
    await search(page, query);
    await page.keyboard.press("ArrowRight");
    await page.waitForSelector("body[data-step=actions]");
    if (query === "lisbon") await ctx.shot(page, "group-actions");
    await search(page, action);
    await page.keyboard.press("Enter");
    await ctx.settle();
    if (!text) return;
    await search(page, text);
    await page.keyboard.press("Enter");
  };
  const label = key => sidebar.evaluate(`t(${JSON.stringify(key)})`);
  await act("lisbon", await label("groupRename"), "Porto");
  await until("renamed in the other window", ["Porto", "blue", 3], inAway);
  await act("porto", await label("groupChangeColor"), await label("groupColorRed"));
  await until("another color", ["Porto", "red", 3], inAway);
  await act("porto", await label("groupNewTab"));
  await until("a new tab in the group", ["Porto", "red", 4], inAway);
  await until("in the window in front", true, async () => (await shown())[1]);
  await act("porto", await label("groupRename"), "Lisbon");
  await until("its name again", ["Lisbon", "red", 4], inAway);

  page = await openPalette("tabs");
  await search(page, "flat");
  await page.keyboard.down("Control");
  await page.keyboard.press("KeyX");
  await page.keyboard.up("Control");
  await until("Ctrl+X closes a group", [], () => call("group.list"));
  await until("and the palette stays, without it", [], () => search(page, "flat"));
  await ctx.shot(page, "group-closed");
  await call("branch.undo");
  await until("Undo close branch brings it back", ["Flat"], async () =>
    (await call("group.list")).map(group => group.title),
  );

  await call("context.park", {windowId: away});
  page = await openPalette("all");
  assert.ok(!(await search(page, "lisbon")).includes("tab-group: Lisbon"), "a parked group needs Parked contexts");
  await page.click("#toggle-saved");
  assert.equal((await search(page, "lisbon"))[0], "tab-group: Lisbon");
  await ctx.shot(page, "parked-group");
  await page.keyboard.press("Enter");
  await until("Enter reopens the context at the group's first tab", ["Museum hours", true], shown);
}
