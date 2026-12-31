// After the extension refused a host as too old, it does not start one again by itself: Settings shows Try again below
// the switch. `setup` and `doctor` name that button as Settings does. `setup` replaces the registration and waits, and
// pressing the button connects the new host, so `setup` goes on to pair. The Chrome build runs this with Chromium.
import {chmodSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";

// A host that speaks only protocol 2, which the extension refuses from a host that lists its protocols.
const OLD_HOST = `#!${process.execPath}
const message = Buffer.from(JSON.stringify({type: "hello", protocols: [2], hostVersion: "0.0.1"}));
const length = Buffer.alloc(4);
length.writeUInt32LE(message.length);
process.stdout.write(Buffer.concat([length, message]));
process.stdin.resume();
`;

export default async function setupAfterOutdatedHost(ctx) {
  const {assert, log} = ctx;
  const registration = JSON.parse(readFileSync(ctx.hostManifest, "utf8"));
  const chromium = "allowed_origins" in registration;
  const browser = chromium ? ["--browser", "chromium"] : [];
  const name = chromium ? "Chromium" : "Firefox";
  const home = ctx.hostEnv?.HOME ?? join(ctx.bridgeDir, "home");
  // `setup` replaces only a registration that starts a Context Tree host: for Firefox the Python bridge's launcher, for
  // Chromium, which that bridge never served, another copy of the command.
  const old = chromium ? join(home, "old/context-tree") : join(home, ".context-tree/launch");
  mkdirSync(dirname(old), {recursive: true, mode: 0o700});
  writeFileSync(old, OLD_HOST);
  chmodSync(old, 0o755);
  if (!chromium) writeFileSync(join(home, ".context-tree/bridge.py"), "");
  writeFileSync(ctx.hostManifest, JSON.stringify({...registration, path: old}));

  const settings = await ctx.openExtensionPage("options.html#tools", {width: 1200, height: 900});
  const state = () => settings.evaluate(() => document.querySelector("#settings-main").dataset.bridge);
  const waitForState = value =>
    settings.waitForFunction(wanted => document.querySelector("#settings-main").dataset.bridge === wanted, {}, value);
  await waitForState("off");

  // Keyboard only: turn the connection on. The extension refuses the host and stays there.
  await settings.focus("#bridge-enabled");
  await settings.keyboard.press("Space");
  await waitForState("hostOutdated");
  const shown = await settings.evaluate(() => ({
    page: document.querySelector("#tools-title").textContent,
    label: document.querySelector("#bridge-heading").textContent,
    on: document.querySelector("#bridge-enabled").checked,
    button: document.querySelector("#bridge-connect").textContent,
    below:
      document.querySelector("#bridge-connect").getBoundingClientRect().top >
      document.querySelector("#bridge-enabled").getBoundingClientRect().bottom,
    retrying: /\d:\d\d/.test(document.querySelector("#bridge-state").textContent),
  }));
  log("Settings", shown);
  assert.deepEqual([shown.on, shown.below, shown.retrying], [true, true, false]);
  await ctx.shot(settings, "host-outdated");

  const problems = [];
  // The switch and the button, by the names this Settings page shows.
  const control = `turn on “${shown.label}” in Context Tree Settings → ${shown.page}`;
  const again = `press “${shown.button}” below it if it is already on`;
  // The commands speak English. In another language the place is all they share with the page: the button below.
  const english = (await settings.evaluate(() => document.documentElement.lang)) === "en";
  const names = (what, text) => {
    if (!english) return;
    for (const part of [control, again]) if (!text.includes(part)) problems.push(`${what} lacks: ${part}`);
    if (/reload the extension/.test(text)) problems.push(`${what} says to reload the extension`);
  };

  const doctor = await ctx.bridge("doctor", ...browser);
  log("doctor", doctor.stdout);
  names("doctor", doctor.stdout);

  // `setup` replaces the registration and waits. Nothing connects by itself, so it gives up.
  const gaveUp = await ctx.bridge("setup", ...browser, "--wait", "8");
  log("setup that nobody answers", gaveUp);
  assert.equal(gaveUp.status, 3, gaveUp.stderr);
  assert.equal(JSON.parse(readFileSync(ctx.hostManifest, "utf8")).path, registration.path, "the new registration");
  assert.equal(await state(), "hostOutdated");
  assert.match(gaveUp.stdout, new RegExp(`Waiting for ${name} to connect`));
  assert.match(gaveUp.stderr, new RegExp(`${name} is not connected yet`));
  names("setup while it waits", gaveUp.stdout);
  names("setup when it gives up", gaveUp.stderr);

  // Keyboard only: the button while `setup` waits again.
  const waiting = ctx.bridge("setup", ...browser, "--wait", "90");
  await ctx.settle(3000);
  assert.equal(await state(), "hostOutdated", "still nothing connects by itself");
  await settings.focus("#bridge-enabled");
  const stops = [];
  while (!stops.at(-1)?.startsWith("button#bridge-connect") && stops.length < 6)
    stops.push(...(await ctx.tab(settings)));
  log("focus from the switch", stops);
  assert.equal(stops.at(-1), `button#bridge-connect "${shown.button}"`);
  await settings.keyboard.press("Enter");
  await waitForState("connected");
  log("focus after the button", await ctx.focused(settings));
  assert.match(await ctx.focused(settings), /^input#bridge-enabled/, "the help is gone, so the switch has the focus");
  await ctx.shot(settings, "connected");

  const card = "#client-pairings .client-card";
  await settings.waitForSelector(card);
  await settings.$eval(card, element => element.scrollIntoView({block: "center"}));
  await settings.click(`${card} .client-scopes > label:first-child input`);
  await settings.click(`${card} .actions button.primary`);
  await ctx.answerFirefox(true);
  await settings.waitForFunction(selector => !document.querySelector(selector), {}, card);
  const paired = await waiting;
  log("setup after the button", paired);
  assert.equal(paired.status, 0, paired.stderr);
  assert.match(paired.stdout, /Paired cli/);
  names("setup while it waits again", paired.stdout);
  const fine = await ctx.bridge("doctor", ...browser);
  log("doctor after pairing", fine.stdout);
  assert.equal(fine.status, 0, fine.stdout);
  await ctx.shot(settings, "paired");

  assert.deepEqual(problems, []);
}
