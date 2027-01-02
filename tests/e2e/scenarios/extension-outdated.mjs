// What Settings says about connecting again in two states, and what is true of it. Without a registration, the help is
// above the two commands and Try again: Chrome's names that button as it is labelled, and Firefox's names none, as it
// says that Firefox connects by itself. Then a host that speaks only a protocol this extension does not know yet:
// Settings says to update the extension and names no control, because nothing is left to press after the update. The
// extension does not try again by itself meanwhile, and Try again gets the same answer. Once the extension starts
// again, as it does when an update is installed, it connects by itself. No scenario can build an extension that speaks
// a newer protocol, so the host is replaced by one that speaks this extension's, and `runtime.reload()`, which is how
// the extension installs an update, starts the extension again. While no host runs, `contexts` says what to add to
// `doctor` for Chrome or Chromium, and `doctor` for the browser of this run checks that browser's registration. The
// Chrome build runs this with Chromium.
import {chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";

const NEWER_HOST = `#!${process.execPath}
const message = Buffer.from(JSON.stringify({type: "hello", protocols: [4], hostVersion: "9.0.0"}));
const length = Buffer.alloc(4);
length.writeUInt32LE(message.length);
process.stdout.write(Buffer.concat([length, message]));
process.stdin.resume();
`;

export default async function extensionOutdated(ctx) {
  const {assert, log} = ctx;
  const registration = JSON.parse(readFileSync(ctx.hostManifest, "utf8"));
  const chromium = "allowed_origins" in registration;
  const browser = chromium ? ["--browser", "chromium"] : [];
  const name = chromium ? "Chromium" : "Firefox";
  const home = ctx.hostEnv?.HOME ?? join(ctx.bridgeDir, "home");
  const newer = join(home, "newer/context-tree");
  mkdirSync(dirname(newer), {recursive: true, mode: 0o700});
  writeFileSync(newer, NEWER_HOST);
  chmodSync(newer, 0o755);
  rmSync(ctx.hostManifest);

  // A tab that is no page of the extension: the window stays when the extension's pages close.
  await ctx.openTab(ctx.pageUrl("Kept"));
  const settings = await ctx.openExtensionPage("options.html#tools", {width: 1200, height: 900});
  const state = page => page.evaluate(() => document.querySelector("#settings-main").dataset.bridge);
  const waitForState = (page, value) =>
    page.waitForFunction(wanted => document.querySelector("#settings-main").dataset.bridge === wanted, {}, value);
  await waitForState(settings, "off");

  // Keyboard only: turn the connection on. The browser finds no host.
  await settings.focus("#bridge-enabled");
  await settings.keyboard.press("Space");
  await waitForState(settings, "notInstalled");
  const install = await settings.evaluate(() => ({
    help: document.querySelector("#bridge-help-text").textContent,
    button: document.querySelector("#bridge-connect").textContent,
    quotes: {en: "“”", pl: "„”"}[document.documentElement.lang],
    commands: [...document.querySelectorAll("#bridge-commands code")].map(code => code.textContent),
    order: ["#bridge-help-text", "#bridge-commands", "#bridge-connect"].map(
      part => document.querySelector(part).getBoundingClientRect().top,
    ),
    fits: document.documentElement.scrollWidth <= innerWidth,
  }));
  log("no host", install);
  const quoted = `${install.quotes[0]}${install.button}${install.quotes[1]}`;
  assert.equal(install.help.includes(quoted), chromium, install.help);
  assert.equal(install.help.toLowerCase().includes(install.button.toLowerCase()), chromium, install.help);
  // "While the second one waits": that one is `setup`, and the button is below both.
  assert.equal(install.commands.length, 2);
  assert.match(install.commands[1], / setup( --browser \w+)?$/);
  assert.ok(install.order[0] < install.order[1] && install.order[1] < install.order[2] && install.fits, install.order);
  await ctx.shot(settings, "no-host");

  // A host that is too new is registered. Keyboard only: Try again. The extension refuses the host and stays there.
  writeFileSync(ctx.hostManifest, JSON.stringify({...registration, path: newer}));
  await settings.focus("#bridge-connect");
  await settings.keyboard.press("Enter");
  await waitForState(settings, "extensionOutdated");
  const read = () =>
    settings.evaluate(() => ({
      on: document.querySelector("#bridge-enabled").checked,
      said: document.querySelector("#bridge-state").textContent,
      message: browser.i18n.getMessage("error_extensionOutdated"),
      button: document.querySelector("#bridge-connect").textContent,
      // What the help shows besides the button.
      help: [...document.querySelector("#bridge-help").children]
        .filter(item => item.checkVisibility() && item.id !== "bridge-connect")
        .map(item => item.id),
      below:
        document.querySelector("#bridge-connect").getBoundingClientRect().top >=
        document.querySelector("#bridge-state").getBoundingClientRect().bottom,
      fits: document.documentElement.scrollWidth <= innerWidth,
    }));
  const shown = await read();
  log("Settings", shown);
  // The error is all that Settings says: nothing about another attempt, and no help above the button.
  assert.equal(shown.said, shown.message);
  assert.deepEqual([shown.on, shown.help, shown.below, shown.fits], [true, [], true, true]);
  // It names no control, and not the button below it either.
  assert.ok(shown.button && !shown.said.toLowerCase().includes(shown.button.toLowerCase()), shown.said);
  assert.doesNotMatch(shown.said, /connect again|połącz ponownie/i);
  assert.equal(/Firefo(x|ks)/.test(shown.said), !chromium, shown.said);
  await ctx.shot(settings, "extension-outdated");

  // While no host runs, no command knows the browser: `contexts` says what to add to `doctor` for the others.
  const contexts = await ctx.bridge("contexts");
  log("contexts", contexts);
  assert.equal(contexts.status, 3, contexts.stdout);
  const hint =
    /If it still fails, run `(\S+ doctor)`\. For Google Chrome or Chromium, add `--browser chrome` or `--browser chromium`\.\n$/;
  assert.match(contexts.stderr, hint);
  // Followed for this browser, it checks the registration this browser reads.
  const doctor = await ctx.bridge("doctor", ...browser);
  log(`doctor ${browser.join(" ")}`, doctor.stdout);
  assert.ok(doctor.stdout.includes(`${ctx.hostManifest} starts ${newer}`), doctor.stdout);
  assert.ok(doctor.stdout.includes(`No host is running. Start ${name} with Context Tree.`), doctor.stdout);

  // Keyboard only: the button is next after the switch. It gets the same answer, and nothing tries again by itself.
  await settings.focus("#bridge-enabled");
  await ctx.tab(settings);
  assert.equal(await settings.evaluate(() => document.activeElement.id), "bridge-connect", await ctx.focused(settings));
  await settings.keyboard.press("Enter");
  await sleep(3000);
  const again = await read();
  log("after Try again", {state: await state(settings), focused: await ctx.focused(settings), ...again});
  assert.equal(await state(settings), "extensionOutdated");
  assert.equal(again.said, shown.message, "no time of another attempt");
  assert.equal(await settings.evaluate(() => document.activeElement.id), "bridge-connect", "the focus stays");

  // What the update changes: the extension and the host now share a protocol. Then the extension starts again, and
  // its pages close. Nobody opens one or presses anything until the host runs.
  writeFileSync(ctx.hostManifest, JSON.stringify(registration));
  await settings.evaluate(() => void setTimeout(() => browser.runtime.reload(), 100));
  let connected;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await sleep(500);
    connected = await ctx.bridge("doctor", ...browser);
    if (/Host is running/.test(connected.stdout)) break;
  }
  log("doctor after the extension started again", connected.stdout);
  assert.match(connected.stdout, /Host is running \(PID \d+\)/);
  assert.match(connected.stdout, new RegExp(`Context Tree \\S+ in ${name} speaks protocol 3`));

  const after = await ctx.openExtensionPage("options.html#tools", {width: 1200, height: 900});
  await waitForState(after, "connected");
  const now = await after.evaluate(async () => ({
    on: document.querySelector("#bridge-enabled").checked,
    help: document.querySelector("#bridge-help").hidden,
    said: document.querySelector("#bridge-state").textContent,
    pages: (await browser.tabs.query({})).filter(tab => tab.url.startsWith(location.origin)).length,
  }));
  log("Settings after the extension started again", now);
  assert.deepEqual([now.on, now.help], [true, true]);
  assert.equal(now.pages, 1, "the page that showed the error closed with the old extension");
  await ctx.shot(after, "connected-by-itself");
}
