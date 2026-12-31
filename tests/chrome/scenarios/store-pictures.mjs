// The images of the Chrome Web Store listing: five 1280×800 pictures of real Chromium windows with the real side panel
// and toolbar popup, and the two promotional images. The contexts and sites are the made-up ones of the Firefox pictures
// (tests/e2e/pictures). What else the listing needs is in chrome/store-listing.md.
//
//   node tests/e2e/vm.mjs run --browser chrome store-pictures
import {execFileSync} from "node:child_process";
import {readFileSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {FLAT, PARKED, REPORT, savedContext, TRIP} from "../../e2e/pictures/data.mjs";
import {startSites, urlOf} from "../../e2e/pictures/pages.mjs";

const SIZE = {width: 1280, height: 800};
const ALL = [TRIP, FLAT, REPORT, ...PARKED];
const sites = await startSites(new Map(ALL.flatMap(({tabs}) => tabs.map(tab => [urlOf(tab), tab.title]))));

// Without this, text is in DejaVu Sans, which is much wider than what people have on their computers.
const fonts = join(tmpdir(), "store-pictures-fonts.conf");
writeFileSync(
  fonts,
  `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><include>/etc/fonts/fonts.conf</include>${[
    "system-ui",
    "sans-serif",
    "sans",
  ]
    .map(
      name =>
        `<match target="pattern"><test name="family"><string>${name}</string></test><edit name="family" mode="prepend" binding="strong"><string>Liberation Sans</string></edit></match>`,
    )
    .join("")}</fontconfig>`,
);
process.env.FONTCONFIG_FILE = fonts;

export const launchOptions = {
  plain: true,
  args: [`--proxy-server=127.0.0.1:${sites.port}`, `--ignore-certificate-errors-spki-list=${sites.keyHash}`],
};

export default async function storePictures(ctx) {
  try {
    await takePictures(ctx);
  } finally {
    sites.close();
  }
}

async function takePictures(ctx) {
  const {assert} = ctx;
  const until = async (what, done) => {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      if (await done()) return;
      await ctx.settle(100);
    }
    throw new Error(`Timed out: ${what}`);
  };
  // maim's images have transparency, which the store refuses, so a page draws them again at the end.
  const screens = {};
  const picture = name => {
    screens[name] = execFileSync("maim", ["-u", "-g", `${SIZE.width}x${SIZE.height}+0+0`]).toString("base64");
  };
  const store = (page, key, value) => page.evaluate(items => browser.storage.local.set(items), {[key]: value});

  const control = await ctx.openExtensionPage("options.html");
  const now = Date.now();
  await ctx.changeSaved(control, saved => {
    for (const item of ALL) saved[item.id] = savedContext(item, now, urlOf);
  });
  await store(control, "firstRun.v1", {done: ["name", "child"]});

  const windows = {};
  const panels = {};
  const focus = async id => {
    await control.evaluate(windowId => browser.windows.update(windowId, {focused: true}), id);
    await ctx.settle(600);
  };
  for (const context of [REPORT, FLAT, TRIP]) {
    const {windowId} = await ctx.call(control, "context.open", {contextId: context.id});
    windows[context.id] = windowId;
    await control.evaluate(
      (id, size) => browser.windows.update(id, {left: 0, top: 0, ...size, state: "normal"}),
      windowId,
      SIZE,
    );
    await until(`${context.name} to load`, () =>
      control.evaluate(
        async (id, count) => {
          const tabs = await browser.tabs.query({windowId: id});
          return tabs.length === count && tabs.every(tab => tab.status === "complete" && tab.favIconUrl);
        },
        windowId,
        context.tabs.length,
      ),
    );
    await focus(windowId);
    const known = new Set(ctx.browser.targets());
    const isPanel = target => !known.has(target) && target.url() === ctx.url("sidebar.html");
    for (let attempt = 0; !panels[context.id]; attempt += 1) {
      assert.ok(attempt < 3, `the side panel of ${context.name} opens`);
      ctx.xkey("alt+shift+s");
      const target = await ctx.browser.waitForTarget(isPanel, {timeout: 5000}).catch(() => null);
      panels[context.id] = await target?.asPage();
    }
    await panels[context.id].waitForFunction(
      title => document.querySelector("#tree")?.innerText.includes(title),
      {},
      context.tabs.at(-1).title,
    );
  }
  await ctx.settle(1500);

  const openPalette = async (id, keys) => {
    const used = Date.now();
    await store(control, "contextUsage.v1", {[TRIP.id]: used, [FLAT.id]: used - 1000, [REPORT.id]: used - 2000});
    await focus(id);
    const opened = ctx.browser.waitForTarget(target => target.url().startsWith(ctx.url("contexts.html")));
    ctx.xkey(keys);
    const palette = await (await opened).asPage();
    await ctx.paletteLoaded(palette);
    // Most computers show scrollbars only while something scrolls.
    await palette.addStyleTag({content: "* {scrollbar-width: none}"});
    await ctx.settle(600);
    return palette;
  };
  const closePalette = async palette => {
    await palette.evaluate(() => window.close()).catch(() => {});
    await until("the palette to close", () => palette.isClosed());
  };

  await focus(windows.trip);
  await ctx.settle(800);
  picture("1-tabs-as-a-tree");

  let palette = await openPalette(windows.flat, "alt+j");
  const selected = () => palette.$eval("#results [aria-selected=true] .label", label => label.textContent);
  for (let presses = 0; (await selected()) !== PARKED[0].name; presses += 1) {
    assert.ok(presses < 20, `the palette lists “${PARKED[0].name}”`);
    await palette.keyboard.press("ArrowDown");
    await ctx.settle(100);
  }
  await ctx.settle(500);
  picture("3-put-away-and-back");
  await closePalette(palette);

  palette = await openPalette(windows.trip, "alt+j");
  await palette.click("#scope-all");
  await palette.click("#toggle-saved");
  await palette.click("#search");
  await palette.keyboard.type("garden");
  await ctx.settle(1000);
  picture("4-find-anything");
  await palette.click("#toggle-saved");
  await closePalette(palette);

  await store(control, "sidebarAlwaysShowNotes.v1", true);
  await control.evaluate(async id => {
    const tab = (await browser.tabs.query({windowId: id})).find(({title}) => title.startsWith("Alfama apartment"));
    await browser.tabs.update(tab.id, {active: true});
  }, windows.trip);
  await focus(windows.trip);
  await ctx.settle(1000);
  picture("5-notes-and-groups");
  await store(control, "sidebarAlwaysShowNotes.v1", false);

  // The other pictures are drawn by a page, which must not become a tab of a context.
  const sides = [];
  for (const {id} of [TRIP, FLAT, REPORT]) {
    await focus(windows[id]);
    sides.push(`data:image/png;base64,${await panels[id].screenshot({encoding: "base64"})}`);
  }
  await ctx.refocus(control);
  const canvas = await ctx.openTab("about:blank");
  const draw = async (name, {width, height}, body, look = "") => {
    await canvas.setViewport({width, height});
    await canvas.setContent(`<style>
      body{margin:0;width:${width}px;height:${height}px;overflow:hidden;display:flex;align-items:center;
        justify-content:space-evenly;background:linear-gradient(135deg,#d5efe4,#f3efd2)}
      .panel{border-radius:14px;box-shadow:0 10px 30px #143c324d;height:700px;width:380px;object-fit:cover;object-position:top}
      body.promo{background:linear-gradient(135deg,#0f5b4a,#23876a 55%,#74bb2c)}
      .tree{display:grid;gap:var(--gap)}
      .tree i{display:block;height:var(--row);border-radius:99px;background:#ffffffd9;width:calc(var(--row)*var(--w));
        margin-left:calc(var(--row)*1.6*var(--d))}
      .tree i:nth-child(3n+2){background:#c8f06a}.tree i:nth-child(4){background:#ffd566}
    </style>${body}`);
    await canvas.evaluate(name => (document.body.className = name), look);
    await canvas.evaluate(() => Promise.all([...document.images].map(image => image.decode())));
    await canvas.screenshot({path: join(ctx.outDir, `${name}.png`)});
  };
  for (const [name, image] of Object.entries(screens)) {
    await draw(name, SIZE, `<img src="data:image/png;base64,${image}">`);
  }
  await draw("2-a-context-for-each-task", SIZE, sides.map(side => `<img class="panel" src="${side}">`).join(""));

  const svg = readFileSync(resolve(import.meta.dirname, "../../../extension/icon.svg")).toString("base64");
  const promo = (
    icon,
    row,
  ) => `<div style="background:#fff;border-radius:26%;padding:${icon * 0.12}px;line-height:0;box-shadow:0 8px 30px #0004">
    <img width="${icon}" height="${icon}" src="data:image/svg+xml;base64,${svg}"></div>
    <div class="tree" style="--row:${row}px;--gap:${row * 0.7}px">${[
      [0, 8],
      [1, 7],
      [2, 6],
      [1, 8],
      [0, 7],
      [1, 6],
    ]
      .map(([depth, width]) => `<i style="--d:${depth};--w:${width}"></i>`)
      .join("")}</div>`;
  await draw("promo-small-440x280", {width: 440, height: 280}, promo(130, 17), "promo");
  await draw("promo-marquee-1400x560", {width: 1400, height: 560}, promo(270, 36), "promo");
}
