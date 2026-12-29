// Save all contexts to a file and load them again, in Settings and from the palette, with the keyboard too (#487). Runs in
// Firefox and in Chrome, and with --locale pl. The file is caught where the page hands it to the browser; a real download
// and a real file dialog need the desktop (tests/desktop/contexts-file.mjs).
import {createServer} from "node:http";

const DAMAGED = {
  format: "context-tree-contexts",
  version: 1,
  containers: [{id: 1, name: "Bank", color: "green", icon: "dollar"}],
  contexts: [
    {
      name: "Reading",
      later: "a field of a later version",
      tabs: [
        {id: 1, title: "Good page", url: "https://example.com/good", container: 1},
        {id: 2, parent: 1, title: "Run me", url: "javascript:alert(1)"},
        {id: 3, parent: 2, title: "Child of it", url: "https://example.com/child"},
        {id: 4, title: "No address"},
      ],
    },
    {name: "<img src=x onerror=alert(1)> \u202Egnp.exe", note: "text only", tabs: []},
  ],
};

// A site that never answers.
async function silentSite() {
  const server = createServer(() => {});
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${server.address().port}/never`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

export default async function contextsFile(ctx) {
  const {assert, log} = ctx;
  const inChrome = !ctx.inFirefox;
  await ctx.openTab(ctx.pageUrl("Home page"));
  let page = await ctx.openExtensionPage("options.html#tabs", {width: 1000, height: 900});
  const message = (key, subs = []) => page.evaluate((k, s) => browser.i18n.getMessage(k, s), key, subs);
  const row = (id, parentId, title, extra = {}) => ({
    id,
    parentId,
    title,
    url: ctx.pageUrl(title),
    active: id === "1",
    pinned: false,
    folded: false,
    containerId: null,
    ...extra,
  });
  const work = [{id: "w", name: "Work", color: "blue", icon: "briefcase"}];
  await ctx.call(page, "context.import", {
    name: "Lisbon in May",
    ...(!inChrome && {containers: work, createContainers: true}),
    tabs: [
      row("1", null, "City guide", {folded: true}),
      row("2", "1", "Tile museum", inChrome ? {} : {containerId: "w"}),
      row("3", null, "Reading list", {group: true, url: undefined}),
    ],
  });
  await ctx.call(page, "context.import", {name: "Flat hunt", tabs: [row("1", null, "Two rooms")]});
  await ctx.call(page, "context.import", {name: "Kitchen", tabs: [row("1", null, "Oak worktops")]});
  const contexts = () => ctx.call(page, "context.list");
  const byName = async name => (await contexts()).find(context => context.name === name);
  await ctx.call(page, "context.note.set", {contextId: (await byName("Lisbon in May")).id, note: "Eight days 🇵🇹"});
  await ctx.call(page, "context.archive", {contextId: (await byName("Flat hunt")).id, note: "Done"});
  await ctx.call(page, "context.open", {contextId: (await byName("Kitchen")).id});
  await ctx.refocus(page);

  // Catches the text of each file, and lets the browser save it all the same.
  const catchFiles = () =>
    page.evaluate(() => {
      window.saved = [];
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = blob => {
        void blob.text().then(text => window.saved.push(text));
        return create(blob);
      };
    });
  const statusText = () => ctx.text(page, "#contexts-file-status");
  const until = async (label, check) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const value = await check();
      if (value) return value;
      await ctx.settle(100);
    }
    throw new Error(`Timed out: ${label} (${await statusText()})`);
  };
  const choose = (name, text) =>
    page.evaluate(
      (fileName, content) => {
        const files = new DataTransfer();
        files.items.add(new File([content], fileName, {type: "application/json"}));
        const input = document.querySelector("#contexts-file-input");
        input.files = files.files;
        input.dispatchEvent(new Event("change"));
      },
      name,
      text,
    );
  const preview = () => page.waitForSelector("#contexts-file-panel h3");
  const rows = () =>
    page.$$eval("#contexts-file-panel .context-choices label", labels =>
      labels.map(label => [
        label.querySelector("strong").textContent,
        label.querySelector(".description").textContent,
        label.querySelector("input").checked,
      ]),
    );
  const looks = async name => {
    for (const scheme of ["light", "dark"]) {
      await ctx.colorScheme(page, scheme);
      await ctx.shot(page, `${name}-${scheme}`);
    }
  };

  // ---- Save, with the keyboard
  await catchFiles();
  await looks("settings");
  await page.focus("#follow-moved-tabs");
  assert.match(String(await ctx.tab(page)), /#save-contexts/);
  await page.keyboard.press("Enter");
  const text = await until("the file", () => page.evaluate(() => window.saved[0]));
  await until("the result", async () => (await statusText()).includes("context-tree-"));
  assert.match(await ctx.focused(page), /#save-contexts/);
  log("saved", await statusText());
  await ctx.shot(page, "saved");
  const file = JSON.parse(text);
  assert.deepEqual(
    [file.contexts.map(({name}) => name), file.archive.map(({name}) => name)],
    [["Kitchen", "Lisbon in May"], ["Flat hunt"]],
  );
  assert.equal(file.contexts[1].note, "Eight days 🇵🇹");
  assert.equal(file.contexts[1].tabs[2].url, "context-tree:/group.html#Reading%20list");
  assert.deepEqual(file.contexts[1].tabs[1].container, inChrome ? undefined : 1);
  assert.doesNotMatch(text, /-extension:|Home page/);

  // ---- The same file again: all of it is here
  const here = await message("fileHere");
  const archivedHere = await message("fileHereArchived");
  await choose("context-tree-2026-08-01.json", text);
  await preview();
  assert.match(await ctx.focused(page), /h3/);
  const known = await rows();
  log("known", known);
  assert.deepEqual(
    known.map(([name, , checked]) => [name, checked]),
    [
      ["Kitchen", false],
      ["Lisbon in May", false],
      ["Flat hunt", false],
    ],
  );
  assert.ok(known[0][1].includes(here) && known[2][1].includes(archivedHere));
  assert.equal(await page.$eval("#contexts-file-panel button.primary", button => button.disabled), true);
  await ctx.shot(page, "already-here");

  // ---- Something changed since, and something is gone
  await ctx.call(page, "context.note.set", {contextId: (await byName("Lisbon in May")).id, note: "Nine days"});
  const [archived] = await ctx.call(page, "archive.list");
  await ctx.call(page, "archive.delete", {contextId: archived.id});
  const before = await page.evaluate(() => browser.storage.local.get(["contexts.v1", "archivedContexts.v1"]));
  await choose("context-tree-2026-08-01.json", text);
  await until("the new rows", async () => (await rows())[1]?.[2]);
  assert.deepEqual(
    (await rows()).map(([name, , checked]) => [name, checked]),
    [
      ["Kitchen", false],
      ["Lisbon in May", true],
      ["Flat hunt", true],
    ],
  );
  assert.ok((await rows())[1][1].includes("Lisbon in May (2)"));
  if (!inChrome)
    assert.match(await ctx.text(page, "#contexts-file-panel > p.description:not([hidden]) .named"), /^Work$/);
  await ctx.shot(page, "own-container");
  const windows = () => page.evaluate(async () => (await browser.windows.getAll()).length);
  const windowsBefore = await windows();
  // From the heading through the choices to Load, with the keyboard only.
  const keys = await ctx.tab(page, {times: 6});
  log("keys in the preview", keys);
  assert.match(String(keys[5]), /button/);
  await page.keyboard.press("Enter");
  await page.waitForSelector("#contexts-file-panel .actions button:only-child");
  assert.match(await ctx.focused(page), /#contexts-file-status/);
  log("loaded", await statusText());
  await looks("loaded");
  assert.deepEqual((await contexts()).map(({name}) => name).sort(), ["Kitchen", "Lisbon in May", "Lisbon in May (2)"]);
  assert.equal((await byName("Lisbon in May (2)")).windowId, null);
  assert.equal((await byName("Lisbon in May (2)")).note, "Eight days 🇵🇹");
  assert.equal((await ctx.call(page, "archive.list")).length, 1);
  assert.equal(await windows(), windowsBefore, "nothing opens");

  // ---- Undo
  await ctx.tab(page);
  await page.keyboard.press("Enter");
  const undone = await message("fileUndone");
  await until("undo", async () => (await statusText()) === undone);
  const after = await page.evaluate(() => browser.storage.local.get(["contexts.v1", "archivedContexts.v1"]));
  assert.deepEqual(after["archivedContexts.v1"], before["archivedContexts.v1"]);
  assert.deepEqual(Object.keys(after["contexts.v1"]).sort(), Object.keys(before["contexts.v1"]).sort());

  // ---- Undo is refused once one of them was opened
  await choose("context-tree-2026-08-01.json", text);
  await preview();
  await page.click("#contexts-file-panel button.primary");
  await page.waitForSelector("#contexts-file-panel .actions button:only-child");
  const second = await byName("Lisbon in May (2)");
  const {windowId} = await ctx.call(page, "context.open", {contextId: second.id});
  const tree = await ctx.call(page, "tree.get", {windowId});
  assert.deepEqual(
    tree.map(({title, parentId}) => [title, tree.findIndex(({id}) => id === parentId)]),
    [
      ["City guide", -1],
      ["Tile museum", 0],
      ["Reading list", -1],
    ],
  );
  await ctx.refocus(page);
  await page.click("#contexts-file-panel .actions button");
  const changed = await message("error_fileUndoChanged", ["Lisbon in May (2)"]);
  await until("the refusal", async () => (await statusText()) === changed);
  await ctx.shot(page, "undo-refused");
  assert.ok(await byName("Lisbon in May (2)"));

  // ---- A file made by someone else: entries that can't be loaded, a missing container, names that are only text
  await choose("from-a-friend.json", JSON.stringify(DAMAGED));
  await preview();
  await until("the problems", () => page.$("#contexts-file-panel details[open]"));
  const problems = await page.$$eval("#contexts-file-panel details li", items => items.map(item => item.textContent));
  log("problems", problems);
  assert.equal(problems.length, 2);
  assert.ok(problems[0].includes("Run me") && problems[1].includes("No address"));
  assert.equal(await page.$("#contexts-file-panel img"), null);
  const container = await page.$("#contexts-file-panel > label.check:not([hidden]) input");
  assert.equal(Boolean(container), !inChrome, "Chrome has no containers to make");
  if (container) {
    assert.equal(await container.evaluate(input => input.checked), false);
    await container.click();
  }
  await looks("damaged");
  const identities = () =>
    page.evaluate(async () => (await browser.contextualIdentities.query({})).map(({name}) => name));
  await page.click("#contexts-file-panel button.primary");
  await page.waitForSelector("#contexts-file-panel .actions button:only-child");
  assert.equal((await identities()).includes("Bank"), !inChrome);
  const reading = await ctx.call(page, "context.get", {contextId: (await byName("Reading")).id});
  assert.deepEqual(
    reading.tabs.map(({title, parentId}) => [title, reading.tabs.findIndex(({id}) => id === parentId)]),
    [
      ["Good page", -1],
      ["Child of it", 0],
    ],
  );
  await page.click("#contexts-file-panel .actions button");
  await until("undo", async () => (await statusText()) === undone);
  assert.equal((await identities()).includes("Bank"), false, "the new container is gone too");

  // ---- Loaded without its container, it is recognized. A page of another add-on from elsewhere is a saved page.
  const addon = "moz-extension://6b1c6f0a-6c0e-4b7e-9d0f-2f4c1f0b7a11/reader.html#page";
  const travel = {
    ...DAMAGED,
    contexts: [
      {
        name: "Reading later",
        tabs: [
          {id: 1, title: "Good page", url: ctx.pageUrl("Good page"), container: 1},
          {id: 2, title: "Reader", url: addon, selected: true},
        ],
      },
    ],
  };
  await choose("travel.json", JSON.stringify(travel));
  await until("the file", async () => (await rows())[0]?.[0] === "Reading later" && (await rows())[0][2]);
  await page.click("#contexts-file-panel button.primary");
  await page.waitForSelector("#contexts-file-panel .actions button:only-child");
  await choose("travel.json", JSON.stringify(travel));
  await until("it is here", async () => (await rows())[0]?.[2] === false);
  assert.ok((await rows())[0][1].includes(await message("fileHereWithoutContainers")));
  await ctx.shot(page, "loaded-before");
  const slim = await ctx.openExtensionPage("options.html#tabs", {width: 200, height: 900});
  const settings = page;
  page = slim;
  await page.waitForSelector("#contexts-file-input");
  await choose("travel.json", JSON.stringify(travel));
  await preview();
  await page.$eval("#contexts-file-panel", panel => panel.scrollIntoView());
  await ctx.shot(page, "loaded-before-200");
  const isWide = await page.$eval("#contexts-file-panel", panel => panel.scrollWidth > panel.clientWidth + 1);
  assert.equal(isWide, false);
  await page.close();
  page = settings;
  await ctx.refocus(page);
  const later = await ctx.call(page, "context.open", {contextId: (await byName("Reading later")).id});
  const addressOf = () =>
    page.evaluate(async open => (await browser.tabs.query({windowId: open, active: true}))[0].url, later.windowId);
  await until("the saved page", async () => (await addressOf()).includes("placeholder.html#"));
  assert.equal(new URLSearchParams((await addressOf()).split("#")[1]).get("url"), addon);
  assert.equal((await ctx.call(page, "tree.get", {windowId: later.windowId}))[1].url, addon);
  await ctx.refocus(page);

  // ---- A file can't start the background a second time, which would do everything twice
  const generated = "context-tree:/_generated_background_page.html";
  const trip = {
    name: "Trip ideas",
    tabs: [
      {id: 1, title: "Page", url: ctx.pageUrl("Page")},
      {id: 2, title: "Hotels", url: generated},
    ],
  };
  await choose("trip.json", JSON.stringify({format: DAMAGED.format, version: 1, contexts: [trip]}));
  await preview();
  assert.match(await ctx.text(page, "#contexts-file-panel li"), /Hotels/);
  await page.click("#contexts-file-panel button.primary");
  await page.waitForSelector("#contexts-file-panel .actions button:only-child");
  // The same address as in a context that was saved by an earlier version.
  const own = await page.evaluate(() => browser.runtime.getURL("_generated_background_page.html"));
  await ctx.call(page, "context.import", {name: "Hotels", tabs: [row("1", null, "Hotels", {url: own})]});
  for (const name of ["Trip ideas", "Hotels"])
    await ctx.call(page, "context.open", {contextId: (await byName(name)).id});
  await ctx.settle(1500);
  const ownTabs = await page.evaluate(async () => (await browser.tabs.query({})).map(({url}) => url));
  assert.deepEqual(
    ownTabs.filter(url => /-extension:.*generated_background/.test(url) && !url.includes("placeholder.html#")),
    [],
  );
  if (!inChrome) {
    const backgrounds = () =>
      browser.extension.getViews().filter(view => typeof view.saveOpenContexts === "function").length;
    assert.equal(await page.evaluate(backgrounds), 1);
  }

  // ---- A tab whose site has not answered is named, and not saved as an empty one
  const site = await silentSite();
  await ctx.call(page, "context.open", {contextId: (await byName("Kitchen")).id});
  await page.evaluate(
    async (windowId, url) => browser.tabs.create({windowId, url, active: false}),
    (await byName("Kitchen")).windowId,
    site.url,
  );
  await ctx.settle(1000);
  await ctx.refocus(page);
  const files = await page.evaluate(() => window.saved.length);
  await page.click("#save-contexts");
  await until("the next file", () => page.evaluate(count => window.saved.length > count, files));
  await page.waitForSelector("#contexts-file-panel li");
  log("still loading", await ctx.text(page, "#contexts-file-panel"));
  await looks("still-loading");
  // Chrome says where the tab is going, so its file has the address.
  assert.equal((await ctx.text(page, "#contexts-file-panel")).includes(site.url.replace("http://", "")), !inChrome);
  const kitchen = JSON.parse(await page.evaluate(() => window.saved.at(-1))).contexts.find(
    ({name}) => name === "Kitchen",
  );
  assert.ok(!kitchen.tabs.some(({url}) => url === "about:blank"));
  assert.equal(
    kitchen.tabs.some(({url}) => url === site.url),
    inChrome,
  );
  site.close();

  // ---- Files that can't be loaded at all
  const stored = () => page.evaluate(async () => JSON.stringify(await browser.storage.local.get("contexts.v1")));
  // The window that was opened above is still being saved.
  await ctx.settle(2000);
  const unchanged = await stored();
  for (const [name, content, code] of [
    ["holiday.jpg", "\u00ff\u00d8\u00ff\u00e0 JFIF", "fileNotContexts"],
    ["cut-off.json", text.slice(0, 700), "fileDamaged"],
    ["newer.json", JSON.stringify({...DAMAGED, version: 2}), "fileTooNew"],
    ["too-large.json", " ".repeat(50 * 1024 * 1024 + 1), "fileTooLarge"],
  ]) {
    await choose(name, content);
    const expected = await message(`error_${code}`);
    await until(name, async () => (await statusText()) === expected);
    assert.equal(await page.$eval("#contexts-file-panel", panel => panel.hidden), true);
    if (code === "fileDamaged") await looks("not-loaded");
  }
  assert.equal(await stored(), unchanged);

  // ---- 200 contexts with 12,000 tabs: the page goes on drawing
  const many = {
    format: "context-tree-contexts",
    version: 1,
    contexts: Array.from({length: 200}, (_, index) => ({
      name: `Context number ${index}`,
      tabs: Array.from({length: 60}, (_tab, at) => ({
        id: at + 1,
        ...(at % 5 && {parent: at}),
        title: `Page ${at} of ${index}, with a title of the usual length`,
        url: `https://example.com/${index}/${at}?with=some&more=text`,
        note: at % 10 ? undefined : "A short note",
      })),
    })),
  };
  await page.evaluate(() => {
    window.longest = 0;
    let last = performance.now();
    const tick = () => {
      window.longest = Math.max(window.longest, performance.now() - last);
      last = performance.now();
      window.ticking = setTimeout(tick, 5);
    };
    tick();
  });
  const started = Date.now();
  await choose("large.json", JSON.stringify(many));
  await until("200 rows", async () => (await rows()).length === 200);
  const previewed = Date.now();
  await ctx.shot(page, "large");
  await page.click("#contexts-file-panel button.primary");
  await page.waitForSelector("#contexts-file-panel .actions button:only-child");
  const longest = await page.evaluate(() => {
    clearTimeout(window.ticking);
    return Math.round(window.longest);
  });
  log("12,000 tabs", {preview: previewed - started, load: Date.now() - previewed, longest});
  assert.equal((await contexts()).filter(({name}) => name.startsWith("Context number")).length, 200);
  assert.ok(longest < 3000, `the page stood still for ${longest} ms`);
  await page.click("#contexts-file-panel .actions button");
  await until("undo", async () => (await statusText()) === undone);

  // ---- Narrow, and with text at 200%
  await page.close();
  for (const [name, width, size] of [
    ["narrow", 420, ""],
    ["large-text", 1000, "200%"],
    ["narrow-large-text", 420, "200%"],
  ]) {
    page = await ctx.openExtensionPage("options.html#tabs", {width, height: 1100});
    await page.waitForSelector("#contexts-file-input");
    if (size) await page.evaluate(zoom => (document.body.style.zoom = zoom), size);
    await choose("a-rather-long-name-for-a-file-with-contexts-from-my-old-computer.json", JSON.stringify(DAMAGED));
    await preview();
    await page.$eval("#contexts-file", card => card.scrollIntoView());
    await ctx.shot(page, name);
    await page.$eval("#contexts-file-panel .actions:last-child", actions => actions.scrollIntoView({block: "end"}));
    await ctx.shot(page, `${name}-end`);
    const wide = await page.$$eval("#contexts-file, #contexts-file *", nodes =>
      nodes.filter(node => node.scrollWidth > node.clientWidth + 1 && node.clientWidth).map(node => node.className),
    );
    assert.deepEqual(wide, [], name);
    await page.close();
  }

  // ---- The palette's commands: one saves at once, the other leads to the button
  for (const [key, id] of [
    ["commandSaveContexts", "save-contexts"],
    ["commandLoadContexts", "load-contexts"],
  ]) {
    const palette = await ctx.openExtensionPage("contexts.html#commands", {width: 780, height: 580});
    await ctx.paletteLoaded(palette);
    await palette.type("#search", await palette.evaluate(name => browser.i18n.getMessage(name), key));
    await palette.waitForFunction(() => document.querySelectorAll("#results [role=option]").length === 1);
    await ctx.shot(palette, `palette-${id}`);
    await palette.keyboard.press("Enter").catch(() => {});
    const url = ctx.url(`options.html#${id}`);
    page = ctx.openedPage ? await ctx.openedPage(url) : await ctx.findPage(address => address === url);
    await page.waitForFunction(name => document.activeElement.id === name, {polling: 100}, id);
    if (id === "save-contexts") await until("the palette saves", async () => (await statusText()).includes(".json"));
    else assert.equal(await statusText(), "");
    await page.close();
  }
  assert.deepEqual(ctx.consoleErrors, []);
}
