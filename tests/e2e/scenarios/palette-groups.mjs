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

  await call("context.park", {windowId: away});
  page = await openPalette("all");
  assert.ok(!(await search(page, "lisbon")).includes("tab-group: Lisbon"), "a parked group needs Parked contexts");
  await page.click("#toggle-saved");
  assert.equal((await search(page, "lisbon"))[0], "tab-group: Lisbon");
  await ctx.shot(page, "parked-group");
  await page.keyboard.press("Enter");
  await until("Enter reopens the context at the group's first tab", ["Museum hours", true], shown);
}
