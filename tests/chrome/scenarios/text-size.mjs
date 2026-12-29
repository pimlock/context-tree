// Chrome makes the text of an extension's pages smaller, at the body (#491). Every page has the size that its styles set,
// so a setting's title is no smaller than the line below it.
import {readdirSync} from "node:fs";

const PAGES = readdirSync(new URL("../../../extension", import.meta.url)).filter(file => file.endsWith(".html"));

export default async function textSize(ctx) {
  const {assert} = ctx;
  const sizes = {};
  for (const path of PAGES) {
    const page = await ctx.openExtensionPage(path, {width: 1000, height: 800});
    const size = selector => page.evaluate(name => getComputedStyle(document.querySelector(name)).fontSize, selector);
    sizes[path] = [await size("html"), await size("body")];
    if (path !== "options.html") await page.close();
    else {
      await page.waitForSelector("#home-often .row strong");
      sizes.title = [await size("html"), await size("#home-often .row strong")];
      await page.waitForSelector("#home-tab-counts li");
      for (const scheme of ["light", "dark"]) {
        await ctx.colorScheme(page, scheme);
        await ctx.shot(page, `settings-${scheme}`);
      }
      await page.close();
    }
  }
  ctx.log("sizes of html and body", sizes);
  const smaller = Object.entries(sizes).filter(([, [root, body]]) => root !== body);
  assert.deepEqual(smaller, []);
}
