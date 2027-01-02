// After the extension refused a host as too old, it does not start one again by itself: Settings shows Try again below
// the switch, and its help names that button. `setup` and `doctor` name it as Settings does. `setup` replaces the
// registration and waits, and pressing the button connects the new host, so `setup` goes on to pair. The old host's
// reason for stopping stays in its status file, and once `setup` has registered the new host no command repeats its
// advice to update. The Chrome build runs this with Chromium.
import {chmodSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";

// What a host says when the extension is newer than it: the sentence of native-rs/src/host.rs, with this scenario's
// protocols and no browser's name.
const REASON =
  "Context Tree in the browser speaks protocol 3, newer than this host (protocol 2). Update the host (brew upgrade context-tree, or run install.sh again), then reconnect.";

// A host that speaks only protocol 2, which the extension no longer accepts. It leaves a reason without its version,
// as hosts up to 0.37.0 do.
const oldHost = status => `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(status)}, JSON.stringify({ok: false, message: ${JSON.stringify(REASON)}, at: Date.now()}));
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
  const status = (ctx.hostEnv?.CONTEXT_TREE_SOCKET ?? join(ctx.bridgeDir, "api.sock")).replace(/sock$/, "status");
  mkdirSync(dirname(old), {recursive: true, mode: 0o700});
  writeFileSync(old, oldHost(status));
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
    help: document.querySelector("#bridge-help-text").textContent,
    commands: [...document.querySelectorAll("#bridge-commands code")].map(code => code.textContent),
    helpAbove:
      document.querySelector("#bridge-help-text").getBoundingClientRect().bottom <=
      document.querySelector("#bridge-connect").getBoundingClientRect().top,
    below:
      document.querySelector("#bridge-connect").getBoundingClientRect().top >
      document.querySelector("#bridge-enabled").getBoundingClientRect().bottom,
    retrying: /\d:\d\d/.test(document.querySelector("#bridge-state").textContent),
  }));
  log("Settings", shown);
  assert.deepEqual([shown.on, shown.below, shown.retrying], [true, true, false]);
  // The help names the button below it as the button is labelled, in the language of the page.
  assert.ok(shown.button && shown.help.includes(shown.button), shown.help);
  assert.equal(shown.helpAbove, true);
  // "While the second one waits": that one is `setup`.
  assert.equal(shown.commands.length, 2);
  assert.match(shown.commands[1], / setup( --browser \w+)?$/);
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

  // The browser still starts the old host, so its reason may apply: doctor shows it, and says whose it is.
  const left = readFileSync(status, "utf8");
  assert.equal(JSON.parse(left).message, REASON);
  const doctor = await ctx.bridge("doctor", ...browser);
  log("doctor", doctor.stdout);
  names("doctor", doctor.stdout);
  assert.ok(doctor.stdout.includes(`was an older version, not this one`), doctor.stdout);
  assert.ok(doctor.stdout.includes(`and stopped: ${REASON}`), doctor.stdout);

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

  // `setup` left the old host's reason where it was. The browser starts the new host now, so no command repeats the
  // advice to update: each says how to connect instead.
  assert.equal(readFileSync(status, "utf8"), left, "setup leaves the status file");
  const after = {doctor: (await ctx.bridge("doctor", ...browser)).stdout};
  for (const command of ["contexts", "status"]) {
    const result = await ctx.bridge(command);
    assert.equal(result.status, 3, `${command}: ${result.stderr}`);
    after[command] = result.stderr;
  }
  log("after setup, before the button", after);
  for (const [command, text] of Object.entries(after)) {
    names(`${command} after setup`, text);
    if (/Update the host|newer than this host|brew upgrade/.test(text)) problems.push(`${command} repeats: ${text}`);
    if (!/was an older version, not this one/.test(text)) problems.push(`${command} does not say whose reason it was`);
    // No host runs, so no command knows the browser: plain `doctor`, which checks Firefox, and what to add otherwise.
    const ending = / doctor`\. For Google Chrome or Chromium, add `--browser chrome` or `--browser chromium`\.\n$/;
    if (command !== "doctor" && !ending.test(text)) problems.push(`${command} does not end with doctor`);
  }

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
