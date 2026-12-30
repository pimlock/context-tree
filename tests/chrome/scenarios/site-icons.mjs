// The sidebar and the palette show the icon that Chrome keeps of a site, and never ask the site for it. A page that changes
// its icon shows the new one.
import {createServer} from "node:http";

const icon = color =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${color}"/></svg>`;

export default async function siteIcons(ctx) {
  const {assert} = ctx;
  const asked = [];
  const server = createServer((request, response) => {
    const {pathname} = new URL(request.url, "http://localhost");
    const isIcon = pathname.endsWith(".svg");
    if (isIcon) asked.push(pathname);
    // Not cached, so that every use of the address asks again.
    response.writeHead(200, {"content-type": isIcon ? "image/svg+xml" : "text/html", "cache-control": "no-store"});
    if (isIcon) response.end(icon(pathname.slice(1, -4)));
    else response.end('<!doctype html><title>Shop</title><link rel="icon" type="image/svg+xml" href="/red.svg">');
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  try {
    const address = `http://127.0.0.1:${server.address().port}/shop?a=1&b=2#part`;
    const shop = await ctx.openTab(address);
    // The middle of the icon next to the tab's title, as [red, green, blue], or null while there is none.
    const shown = (page, row) =>
      page.evaluate(selector => {
        const own = [...document.querySelectorAll(selector)].find(item => item.textContent.includes("Shop"));
        const image = own?.querySelector(".site-icon.has-image img, .tree-icon > img");
        if (!image?.naturalWidth) return null;
        const context = Object.assign(document.createElement("canvas"), {width: 32, height: 32}).getContext("2d");
        // Only the extension's own images can be read.
        if (!image.src.startsWith(location.origin)) return {color: "unreadable", src: image.src};
        context.drawImage(image, 0, 0, 32, 32);
        return {color: [...context.getImageData(16, 16, 1, 1).data].slice(0, 3), src: image.src};
      }, row);
    const isColor = async (page, row, color, label) => {
      let last;
      for (let attempt = 0; attempt < 80; attempt++) {
        last = await shown(page, row);
        if (last && String(last.color) === String(color)) return ctx.log(label, last);
        await ctx.settle(100);
      }
      throw new Error(`${label}: ${JSON.stringify(last)}, asked: ${asked}`);
    };
    const [red, blue] = [
      [255, 0, 0],
      [0, 0, 255],
    ];
    await ctx.settle(1500);
    const before = asked.length;
    assert.ok(before > 0, "Chrome itself asked for the icon");

    const sidebar = await ctx.openExtensionPage("sidebar.html", {width: 360, height: 500});
    await isColor(sidebar, "[role=treeitem]", red, "sidebar");
    await ctx.shot(sidebar, "sidebar");
    const palette = await ctx.openExtensionPage("contexts.html", {width: 900, height: 600});
    await ctx.paletteLoaded(palette);
    await palette.keyboard.type("#Shop");
    await isColor(palette, ".tree-row", red, "palette");
    await ctx.shot(palette, "palette");
    assert.equal(asked.length, before, `no request for an icon: ${asked}`);

    await shop.evaluate(() => {
      document.querySelector("link").href = "/blue.svg";
    });
    await ctx.settle(1500);
    const changed = asked.length;
    await sidebar.bringToFront();
    await isColor(sidebar, "[role=treeitem]", blue, "changed icon");
    assert.equal(asked.length, changed, `no request for the new icon: ${asked}`);
    ctx.log("asked", asked);
    assert.deepEqual(ctx.consoleErrors, []);
  } finally {
    server.close();
  }
}
