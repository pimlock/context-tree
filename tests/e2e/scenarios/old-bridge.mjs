// Protocol 2 of the local API is gone. What the Python bridge left in Firefox is removed when the extension starts, while
// the event log keeps its entries. The bridge itself is refused: Settings says by itself that the host is too old and how
// to update it, nothing answers the bridge's requests, and the installed host connects again.
import {chmodSync, existsSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";

const EXTENSION_ID = "context-tree@pimlock.github.io";
const SCRIPT = "curl -fsSL https://pimlock.github.io/context-tree/install.sh | sh";
const UPDATE = {
  linux: [SCRIPT, "~/.local/bin/context-tree setup"],
  mac: ["brew upgrade context-tree", "context-tree setup"],
};
const DIGEST = "d".repeat(64);

// The Python bridge's side of protocol 2: `hello` with one protocol, then `ready` and requests with an id. It writes
// down every frame that Firefox sends.
const bridge = received => `#!/usr/bin/env python3
import json, struct, sys
def send(message):
    data = json.dumps(message).encode()
    sys.stdout.buffer.write(struct.pack("=I", len(data)) + data)
    sys.stdout.buffer.flush()
with open(${JSON.stringify(received)}, "a") as log:
    log.write("started\\n")
    log.flush()
    send({"type": "hello", "protocol": 2})
    send({"type": "ready", "protocol": 2})
    send({"id": "1", "request": {"v": 2, "method": "review.pair", "digest": "${"a".repeat(64)}"}})
    send({"id": "2", "request": {"v": 2, "method": "review.tabs", "token": "${"a".repeat(64)}"}})
    while True:
        header = sys.stdin.buffer.read(4)
        if len(header) < 4:
            break
        log.write(sys.stdin.buffer.read(struct.unpack("=I", header)[0]).decode() + "\\n")
        log.flush()
`;

// What protocol 2 stored: a read-only grant and a pairing request, its last action request, an earlier receipt, and a
// five-minute window for one tool.
function stored(pageUrl) {
  const tabs = [{id: "t1", title: "Merged pull request", url: pageUrl}];
  const context = {id: "c1", name: "PR reviews", tabs: []};
  return {
    "reviewAccess.v1": {
      grant: {digest: DIGEST, contextIds: [], allContexts: true, includeNotes: true, includeSaved: true},
      pending: {digest: "e".repeat(64), expiresAt: Date.now() + 600000},
    },
    "actionAccess.v1": {
      id: "a".repeat(32),
      digest: DIGEST,
      state: "succeeded",
      createdAt: "2026-02-01T10:00:00.000Z",
      approvedAt: "2026-02-01T10:01:00.000Z",
      startedAt: "2026-02-01T10:02:00.000Z",
      finishedAt: "2026-02-01T10:02:01.000Z",
      expiresAt: Date.now() + 600000,
      snapshots: [{...context, note: "", windowId: 1}],
      steps: [{operation: {type: "close", contextId: "c1", tabIds: ["t1"]}, tabs, before: [context], after: [context]}],
      lost: [],
      completed: 1,
    },
    "actionReceipts.v1": [
      {
        id: "9".repeat(32),
        digest: DIGEST,
        state: "failed",
        expiresAt: 1,
        completed: 1,
        total: 2,
        operations: [{type: "move", context: "PR reviews", tabs: 2, destination: "Trip"}],
        approvedAt: "2026-01-01T10:00:00.000Z",
        startedAt: "2026-01-01T10:00:01.000Z",
        finishedAt: "2026-01-01T10:00:02.000Z",
        approvalMode: "window",
        approvalScope: "client",
        error: "Automatic approval expired or was revoked. Request fresh approval.",
        errorCode: "windowExpired",
        errorParams: [],
      },
    ],
    "actionWindow.v1": {id: "1".repeat(32), digest: DIGEST, expiresAt: Date.now() + 300000},
  };
}

export default async function oldBridge(ctx) {
  const {assert, log} = ctx;
  const manifest = ctx.hostManifest;
  const registration = readFileSync(manifest, "utf8");
  const waitForState = (page, state) =>
    page.waitForFunction(value => document.querySelector("#settings-main").dataset.bridge === value, {}, state);
  const keys = ["reviewAccess.v1", "actionAccess.v1", "actionWindow.v1", "actionReceipts.v1"];
  const read = page => page.evaluate(names => browser.storage.local.get(names), keys);

  // 1. An update from a version that served protocol 2: its data is there when the extension starts, and the bridge is
  // the registered host. Up to 0.30.0 the connection was on without a stored choice.
  let settings = await ctx.openExtensionPage("options.html#tools", {width: 1200, height: 900});
  await waitForState(settings, "off");
  const before = stored(ctx.pageUrl("Merged pull request"));
  await settings.evaluate(async data => {
    await browser.storage.local.remove("bridge.v1");
    await browser.storage.local.set(data);
  }, before);
  const received = join(ctx.bridgeDir, "bridge-received.log");
  const host = join(ctx.bridgeDir, "bridge.py");
  writeFileSync(host, bridge(received));
  chmodSync(host, 0o755);
  writeFileSync(manifest, JSON.stringify({...JSON.parse(registration), path: host}));
  await ctx.flushConsoleErrors();
  await ctx.inFirefox(`(async () => {
    const {AddonManager} = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
    const addon = await AddonManager.getAddonByID("${EXTENSION_ID}");
    await addon.disable();
    await addon.enable();
    return 1;
  })()`);
  await ctx.settle(1500);

  const events = await ctx.openExtensionPage("events.html", {width: 1000, height: 800});
  await events.waitForFunction(() => document.querySelectorAll("#events-list .event").length === 2);
  const after = await read(events);
  log("stored after the start", after);
  for (const key of keys.slice(0, 3)) assert.equal(after[key], undefined, key);
  assert.doesNotMatch(JSON.stringify(after), /d{64}|e{64}/, "no digest of a protocol 2 token is left");
  assert.deepEqual(
    after["actionReceipts.v1"].map(({id, state, completed, total}) => [id[0], state, completed, total]),
    [
      ["9", "failed", 1, 2],
      ["a", "succeeded", 1, 1],
    ],
  );
  await events.$$eval("#events-list .event", items => {
    for (const item of items) item.open = true;
  });
  const rows = await events.$$eval("#events-list .event", items => items.map(item => item.innerText));
  log("event log", rows);
  assert.match(rows[0], /Succeeded/);
  assert.match(rows[0], /PR reviews/);
  assert.match(rows[1], /Failed/);
  assert.match(rows[1], /Automatic approval expired or was revoked/);
  assert.match(rows[1], /Trip/);
  await ctx.shot(events, "event-log");
  await events.close();

  // 2. The start tried the host once, without a click, and Settings says what is wrong.
  settings = await ctx.openExtensionPage("options.html#tools", {width: 1200, height: 900});
  await waitForState(settings, "hostOutdated");
  assert.equal(await settings.$eval("#bridge-enabled", input => input.checked), true);
  assert.deepEqual(await settings.evaluate(async () => (await browser.storage.local.get("bridge.v1"))["bridge.v1"]), {
    enabled: true,
  });
  assert.equal(
    await settings.evaluate(() => document.querySelectorAll('[id^="review-"], #action-approve, #action-reject').length),
    0,
    "Settings has no section for the grant of protocol 2, and no card for its request",
  );
  assert.equal(await settings.$eval("#action-window", row => row.hidden), true, "its window approves nothing");
  const platform = await settings.evaluate(() => navigator.platform);
  const expected = platform.startsWith("Linux") ? UPDATE.linux : UPDATE.mac;
  const commands = await settings.$$eval("#bridge-commands code", items => items.map(item => item.textContent));
  const message = await ctx.text(settings, "#bridge-state");
  const help = await ctx.text(settings, "#bridge-help");
  log("host outdated", {platform, commands, message, help});
  assert.deepEqual(commands, expected);
  for (const command of expected) assert.ok(message.includes(`\`${command}\``), message);
  assert.match(message, await settings.evaluate(() => new RegExp(browser.i18n.getMessage("bridgeStateHostOutdated"))));
  assert.equal(await settings.$eval("#bridge-help", block => block.checkVisibility()), true);
  // The help names the button below it as the button is labelled.
  const button = await ctx.text(settings, "#bridge-connect");
  assert.ok(button && (await ctx.text(settings, "#bridge-help-text")).includes(button), help);
  assert.equal(await settings.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await settings.$eval("#bridge-help", block => block.scrollIntoView({block: "center"}));
  await ctx.shot(settings, "host-outdated");
  await ctx.colorScheme(settings, "light");
  await ctx.shot(settings, "host-outdated-light");
  await ctx.colorScheme(settings, "dark");

  // Keyboard only: from the switch to the first Copy button, and on to Try again.
  await settings.focus("#bridge-enabled");
  const stops = await ctx.tab(settings, {times: 3});
  log("focus after the switch", stops);
  assert.match(stops[0], /^button/);
  assert.match(stops[2], /button#bridge-connect/);

  // 3. The bridge was told why, and none of its requests was answered or changed anything.
  await ctx.settle(500);
  assert.equal(existsSync(received), true, "Firefox started the bridge");
  const frames = readFileSync(received, "utf8").trim().split("\n");
  log("what the bridge received", frames);
  assert.equal(frames[0], "started");
  assert.deepEqual(frames.slice(1).map(JSON.parse), [{type: "incompatible", protocols: [3]}]);
  assert.equal((await read(settings))["reviewAccess.v1"], undefined, "no pairing request was stored");
  assert.equal(await settings.evaluate(() => document.querySelectorAll("#client-pairings > *").length), 0);

  // 4. After `context-tree setup`, the installed host connects.
  writeFileSync(manifest, registration);
  await settings.keyboard.press("Enter");
  await waitForState(settings, "connected");
  const unpaired = await ctx.bridge("contexts");
  log("the installed host", unpaired);
  assert.equal(unpaired.status, 5, "it answers, and an unpaired client reads nothing");
  await ctx.shot(settings, "connected");
}
