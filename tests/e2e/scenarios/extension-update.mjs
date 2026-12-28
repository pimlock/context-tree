// Firefox updates the extension while it runs, from a local update server (#421). With a group page open the update waits:
// the page stays, and a restart of Firefox installs the new version and brings the page back. With no page of the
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

    await quit();
    await start();
    await until("the restart installs the update", running, "1.1.0");
    await until("the page is back, once", async () => (await urls()).filter(url => url === group).length, 1);
    assert.equal(await inIt('gBrowser.tabs.filter(tab => tab.label === "Alpha").length'), 1, "with the other tab");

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
