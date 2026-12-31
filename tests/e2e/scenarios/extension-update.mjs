// Firefox updates the extension while it runs, from a local update server (#421). With a group page open the update waits:
// the page stays, and a restart of Firefox installs the new version and brings the page back. The profile then has its
// contexts where versions before the context store kept them, all under "contexts.v1": the new version moves them, repairs
// an old tree, and keeps the window in its context. With no page of the
// extension open, the next update waits while a note is typed but not saved (#495), and is installed soon after that. The
// one after it is installed at once. Then the Add-ons Manager shows its release notes. It uses a Firefox of its own, with an installed
// package and a profile that outlives the restart, as the harness has a temporary add-on, which is never updated.
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {createServer} from "node:http";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import puppeteer from "puppeteer-core";

const {notesPage} = createRequire(import.meta.url)("../../../scripts/release.js");
const ID = "context-tree@pimlock.github.io";
const J = JSON.stringify;
const ADDONS = `ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs").AddonManager`;

export default async function extensionUpdate(ctx) {
  const {assert, log} = ctx;
  const folder = mkdtempSync(join(tmpdir(), "ct-update-"));
  let offered;
  const server = createServer((request, response) => {
    if (request.url === "/new.xpi") return response.end(readFileSync(join(folder, `${offered}.xpi`)));
    if (request.url === "/notes") return response.end(notesPage("Nothing to do.\n## New\n- **One** thing", offered));
    const site = `http://127.0.0.1:${server.address().port}`;
    const update = {version: offered, update_link: `${site}/new.xpi`, update_info_url: `${site}/notes`};
    return response.end(J({addons: {[ID]: {updates: [update]}}}));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));

  // The extension with this version, zipped by Firefox: the harness has nothing else for it.
  const pack = version =>
    ctx.inFirefox(`(async () => {
      const {FileUtils} = ChromeUtils.importESModule("resource://gre/modules/FileUtils.sys.mjs");
      const writer = Cc["@mozilla.org/zipwriter;1"].createInstance(Ci.nsIZipWriter);
      writer.open(new FileUtils.File(${J(join(folder, `${version}.xpi`))}), 0x02 | 0x08 | 0x20);
      const add = async (folder, prefix) => {
        for (const path of await IOUtils.getChildren(folder)) {
          const name = prefix + PathUtils.filename(path);
          if ((await IOUtils.stat(path)).type === "directory") await add(path, name + "/");
          else writer.addEntryFile(name, 0, new FileUtils.File(name === "manifest.json" ? manifest : path), false);
        }
      };
      const manifest = ${J(join(folder, `${version}.json`))};
      await add(${J(ctx.extensionDir)}, "");
      writer.close();
      return 1;
    })()`);
  const manifest = JSON.parse(readFileSync(join(ctx.extensionDir, "manifest.json"), "utf8"));
  const gecko = manifest.browser_specific_settings.gecko;
  gecko.update_url = `http://127.0.0.1:${server.address().port}/updates.json`;
  for (const version of ["1.0.0", "1.1.0", "1.2.0", "1.3.0"]) {
    writeFileSync(join(folder, `${version}.json`), J({...manifest, version}));
    await pack(version);
  }

  const profile = join(folder, "profile");
  mkdirSync(join(profile, "extensions"), {recursive: true});
  writeFileSync(join(profile, "extensions", `${ID}.xpi`), readFileSync(join(folder, "1.0.0.xpi")));
  let firefox;
  const start = async () => {
    firefox = await puppeteer.launch({
      browser: "firefox",
      executablePath: ctx.executablePath,
      headless: true,
      userDataDir: profile,
      env: {...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1"},
      extraPrefsFirefox: {
        "extensions.webextensions.uuids": J({[ID]: ctx.uuid}),
        "xpinstall.signatures.required": false,
        "extensions.checkUpdateSecurity": false,
        "extensions.autoDisableScopes": 0,
        "extensions.startupScanScopes": 15,
        // Restores the last session.
        "browser.startup.page": 3,
        "browser.warnOnQuit": false,
      },
    });
  };
  // Runs in the chrome scope of that Firefox.
  const inIt = async expression => {
    const {connection} = firefox;
    const {result: tree} = await connection.send("browsingContext.getTree", {"moz:scope": "chrome", maxDepth: 0});
    const target = {context: tree.contexts[0].context};
    const {result: reply} = await connection.send("script.evaluate", {expression, target, awaitPromise: true});
    if (reply.type === "exception") throw new Error(`In Firefox's chrome scope: ${reply.exceptionDetails.text}`);
    return reply.result.value;
  };
  // Runs in the tab that shows this page.
  const inPage = async (url, expression) => {
    const {connection} = firefox;
    const {result: tree} = await connection.send("browsingContext.getTree", {maxDepth: 0});
    const context = tree.contexts.find(item => item.url === url)?.context;
    if (!context) return "no such page";
    const target = {context};
    const {result: reply} = await connection.send("script.evaluate", {expression, target, awaitPromise: true});
    if (reply.type === "exception") throw new Error(`In ${url}: ${reply.exceptionDetails.text}`);
    return reply.result.value;
  };
  const quit = async () => {
    const child = firefox.process();
    const gone = new Promise(done => child.once("exit", done));
    void inIt("Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit); 1").catch(() => {});
    await gone;
  };
  const running = () =>
    inIt(`(() => {
      const extension = WebExtensionPolicy.getByID(${J(ID)})?.extension;
      return extension?.backgroundState === "running" ? extension.version : "none";
    })()`);
  const until = async (what, done, expected, seconds = 15) => {
    let actual;
    for (let i = 0; i < seconds * 10; i++) {
      actual = await done().catch(error => error.message);
      if (actual === expected) return;
      await sleep(100);
    }
    assert.equal(actual, expected, what);
  };
  const urls = async () =>
    JSON.parse(await inIt("JSON.stringify(gBrowser.tabs.map(tab => tab.linkedBrowser.currentURI.spec))"));
  const openTab = url => inIt(`gBrowser.addTrustedTab(${J(url)}); 1`);
  // What Firefox does with an update it finds in the background: "postponed" or "installed".
  const update = async version => {
    offered = version;
    return inIt(`(async () => {
      const addon = await ${ADDONS}.getAddonByID(${J(ID)});
      const install = await new Promise(done =>
        addon.findUpdates({
          onUpdateAvailable: (_addon, install) => done(install),
          onUpdateFinished: () => done(null),
        }, ${ADDONS}.UPDATE_WHEN_PERIODIC_UPDATE));
      if (!install) return "no update";
      return new Promise(done => {
        install.addListener({
          onInstallPostponed: () => setTimeout(() => done("postponed"), 4000),
          onInstallEnded: () => done("installed"),
          onInstallFailed: () => done("failed"),
        });
        install.install().catch(() => {});
      });
    })()`);
  };

  try {
    await start();
    await until("the first version runs", running, "1.0.0");
    const web = ctx.pageUrl("Alpha");
    const group = ctx.url("group.html#Research");
    await openTab(web);
    await openTab(group);
    await until("both pages load", async () => (await urls()).filter(url => [web, group].includes(url)).length, 2);
    await inIt(`window.groupTab = gBrowser.tabs.find(tab => tab.linkedBrowser.currentURI.spec === ${J(group)}); 1`);
    await sleep(2000);

    log("with a group page open", await update("1.1.0"));
    assert.equal(await running(), "1.0.0", "the update waits");
    assert.equal(await inIt("window.groupTab.isConnected && !window.groupTab.closing"), true, "the page stays open");

    // What an extension page gets from this code, which runs there.
    // A tab that Firefox brought back is not there for a moment while it loads.
    const inGroup = async body => {
      let reply;
      for (let attempt = 0; attempt < 100; attempt++) {
        reply = await inPage(group, `(async () => JSON.stringify(await (${body})()))()`);
        if (reply !== "no such page") break;
        await sleep(100);
      }
      assert.notEqual(reply, "no such page", "the group page is open");
      return JSON.parse(reply);
    };
    const call = (method, params) =>
      inGroup(`async () => {
        const reply = await browser.runtime.sendMessage({v: 1, method: ${J(method)}, params: ${J(params)}});
        if (!reply.ok) throw new Error(reply.error);
        return reply.result;
      }`);
    const node = (id, parentId, extra = {}) => ({
      id,
      parentId,
      title: id,
      url: ctx.pageUrl(id),
      active: false,
      pinned: false,
      folded: false,
      containerId: null,
      ...extra,
    });
    const windowId = await inGroup("async () => (await browser.windows.getCurrent()).id");
    const {id: tripId} = await call("context.bind", {windowId, name: "Trip"});
    const tabs = [node("Plan", null, {active: true}), node("Map", "Plan"), node("Tickets", "Map")];
    const {id: parkedId} = await call("context.import", {name: "Parked", tabs});
    // The profile of a version before the context store: one key with every context, and one of them with a pinned tab
    // under an unpinned one, which only versions before that rule saved.
    const old = await inGroup(`async () => {
      const {"contextIndex.v1": index} = await browser.storage.local.get("contextIndex.v1");
      const keys = index.ids.map(id => "context.v1." + id);
      const stored = await browser.storage.local.get(keys);
      const contexts = Object.fromEntries(index.ids.map(id => [id, stored["context.v1." + id]]));
      const tab = (id, parentId, pinned) => ({id, parentId, title: id, url: "https://example.com/" + id, pinned});
      contexts.damaged = {
        id: "damaged",
        name: "Damaged",
        savedAt: new Date().toISOString(),
        tabs: [tab("Work", null, false), tab("Mail", "Work", true), tab("Letter", "Mail", false)],
      };
      await browser.storage.local.set({"contexts.v1": contexts});
      await browser.storage.local.remove([...keys, "contextIndex.v1", "contextsBackup.v1"]);
      return contexts;
    }`);
    assert.deepEqual(Object.keys(old), [tripId, parkedId, "damaged"]);

    await quit();
    await start();
    await until("the restart installs the update", running, "1.1.0");
    await until("the page is back, once", async () => (await urls()).filter(url => url === group).length, 1);
    assert.equal(await inIt('gBrowser.tabs.filter(tab => tab.label === "Alpha").length'), 1, "with the other tab");

    // Firefox loads a tab that it brought back only when it is shown.
    await inIt(
      `gBrowser.selectedTab = gBrowser.tabs.find(tab => tab.linkedBrowser.currentURI.spec === ${J(group)}); 1`,
    );
    await until("the page loads", () => inPage(group, "document.readyState"), "complete");
    const moved = await inGroup(`async () => {
      const all = await browser.storage.local.get(null);
      const index = all["contextIndex.v1"];
      return {
        keys: Object.keys(all).filter(key => /^context(s|Index|sBackup)?\\.v1/.test(key)).sort(),
        ids: index.ids,
        schema: index.schema,
        backedUp: typeof index.backupAt,
        backup: all["contextsBackup.v1"],
        contexts: Object.fromEntries(index.ids.map(id => [id, all["context.v1." + id]])),
      };
    }`);
    log("the keys after the update", moved.keys);
    const keys = ["contextIndex.v1", "contextsBackup.v1", ...Object.keys(old).map(id => `context.v1.${id}`)].sort();
    assert.deepEqual(moved.keys, keys, "one key for each context, the index and the backup, and no contexts.v1");
    assert.deepEqual([moved.ids, moved.schema, moved.backedUp], [Object.keys(old), 1, "number"]);
    assert.deepEqual(moved.backup, {contexts: old}, "the backup is what the earlier version had");
    assert.deepEqual(moved.contexts[parkedId], old[parkedId], "a parked context is as it was");
    const shape = ({tabs}) =>
      tabs.map(({id, parentId, pinned}) => `${id}${pinned ? "*" : ""}${parentId ? `<${parentId}` : ""}`);
    assert.deepEqual(shape(old.damaged), ["Work", "Mail*<Work", "Letter<Mail"]);
    assert.deepEqual(shape(moved.contexts.damaged), ["Mail*", "Work", "Letter<Mail"], "the old tree is repaired");
    const list = await call("context.list", {});
    const restored = await inGroup("async () => (await browser.windows.getCurrent()).id");
    log(
      "the contexts after the update",
      list.map(({name, tabs, windowId: open}) => [name, tabs, open !== null]),
    );
    assert.deepEqual(
      list.map(({id, name, windowId: open}) => [id, name, open]),
      [
        [tripId, "Trip", restored],
        [parkedId, "Parked", null],
        ["damaged", "Damaged", null],
      ],
      "the window is still the one of its context",
    );
    assert.equal(list[1].tabs, 3);
    // The new version saves a change under the context's own key, and nothing else.
    await call("context.rename", {contextId: parkedId, name: "Parked for later"});
    const after = await inGroup(`async () => {
      const all = await browser.storage.local.get(null);
      return {name: all[${J(`context.v1.${parkedId}`)}].name, hasOld: "contexts.v1" in all};
    }`);
    assert.deepEqual(after, {name: "Parked for later", hasOld: false});
    // A contexts.v1 next to the new layout, as a version before leaves it when the user goes back to it: a context that
    // it changed, one that is as it is stored here, and a new one. The next version that starts must keep all of it.
    await inGroup(`async () => {
      const all = await browser.storage.local.get(null);
      const parked = all[${J(`context.v1.${parkedId}`)}];
      const changed = {...parked, name: "Parked", note: "Written in the version before"};
      const tab = {id: "f1", parentId: null, title: "F", url: "https://example.com/f", pinned: false};
      const fresh = {id: "fresh", name: "Trip", savedAt: new Date().toISOString(), tabs: [tab]};
      await browser.storage.local.set({"contexts.v1": {[parked.id]: changed, damaged: all["context.v1.damaged"], fresh}});
      return 1;
    }`);

    await inIt(`for (const tab of [...gBrowser.tabs]) {
      if (tab.linkedBrowser.currentURI.schemeIs("moz-extension")) gBrowser.removeTab(tab);
    }
    1`);
    await sleep(2000);

    // A note that is typed in the palette, which then closes. As the toolbar popup does, it leaves no page behind.
    const palette = ctx.url("contexts.html#commands");
    const closePalette = () =>
      inIt(`gBrowser.removeTab(gBrowser.tabs.find(tab => tab.linkedBrowser.currentURI.spec === ${J(palette)})); 1`);
    const openNote = async () => {
      await openTab(palette);
      await until("the palette", () => inPage(palette, "document.body.dataset.step ?? String(contextsLoaded)"), "true");
      await inPage(palette, `loadTabs().then(() => startNote(tabs.find(tab => tab.title === "Alpha"))); 1`);
      await until(
        "the note field",
        () => inPage(palette, "typeof document.querySelector('#note')?.oninput"),
        "function",
      );
      return inPage(palette, "document.querySelector('#note').value");
    };
    assert.equal(await openNote(), "");
    await inPage(
      palette,
      `document.querySelector("#note").value = "Call Ana";
      document.querySelector("#note").dispatchEvent(new Event("input")); 1`,
    );
    await sleep(500);
    await closePalette();
    await sleep(1000);
    log("with a note that is not saved", await update("1.2.0"));
    const version = await running();
    const kept = await openNote();
    log("the version and the note after it", [version, kept]);
    assert.deepEqual([version, kept], ["1.1.0", "Call Ana"], "the update waits, and the note is still there");
    await inPage(palette, "document.querySelector('#draft button:last-child').click(); 1");
    await until(
      "the note is dropped",
      () => inPage(palette, "browser.storage.session.get(null).then(items => Object.keys(items).length)"),
      0,
    );
    await closePalette();
    // Firefox offers a version only once, so the extension installs it by itself, within a minute.
    await until("the update is installed after that", running, "1.2.0", 80);
    await sleep(2000);
    await openTab(palette);
    await until("the palette", () => inPage(palette, "document.body.dataset.step ?? String(contextsLoaded)"), "true");
    const stored = JSON.parse(
      await inPage(
        palette,
        `(async () => {
          const all = await browser.storage.local.get(null);
          const saved = all["contextIndex.v1"].ids.map(id => all["context.v1." + id]);
          return JSON.stringify({
            hasOld: "contexts.v1" in all,
            contexts: saved.map(({id, name, note, tabs}) => [id, name, note ?? "", tabs.length]),
          });
        })()`,
      ),
    );
    await closePalette();
    await sleep(1000);
    log("after an update that found contexts.v1 again", stored);
    assert.equal(stored.hasOld, false);
    assert.deepEqual(stored.contexts.slice(1, 3), [
      [parkedId, "Parked for later", "", 3],
      ["damaged", "Damaged", "", 3],
    ]);
    const [copyId, ...copy] = stored.contexts[3];
    assert.deepEqual(copy, ["Parked", "Written in the version before", 3], "what was changed there is a copy");
    assert.ok(![tripId, parkedId, "damaged", "fresh"].includes(copyId), "with an ID of its own");
    assert.deepEqual(stored.contexts[4], ["fresh", "Trip (2)", "", 1], "a new one keeps its ID and gets a free name");
    assert.equal(stored.contexts.length, 5, "and what is the same is there once");
    log("with no page open and nothing typed", await update("1.3.0"));
    await until("the update is installed at once", running, "1.3.0");
    assert.equal(await inIt('gBrowser.tabs.filter(tab => tab.label === "Alpha").length'), 1, "the other tab stays");

    await inIt(`BrowserAddonUI.openAddonsMgr(${J(`addons://detail/${encodeURIComponent(ID)}`)}).then(() => 1)`);
    const notes = `gBrowser.selectedBrowser.contentDocument.querySelector("addon-details")`;
    await until(
      "the Release Notes tab is there",
      () => inIt(`${notes}.querySelector('[name="release-notes"]').hidden`),
      false,
    );
    await inIt(`${notes}.querySelector('[name="release-notes"]').click(); 1`);
    const shown = () => inIt(`${notes}.querySelector("update-release-notes").innerHTML.replace(/\\s+/g, " ").trim()`);
    const cleaned = "<p>Nothing to do.</p> <h2>New</h2> <ul> <li><strong>One</strong> thing</li> </ul>";
    await until("Firefox shows the notes", shown, cleaned);
  } finally {
    await quit().catch(() => {});
    server.close();
    server.closeAllConnections();
    rmSync(folder, {recursive: true, force: true, maxRetries: 5});
  }
}
