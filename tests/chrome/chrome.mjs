// Drives the Chrome build in a real, headed Chromium (under Xvfb in tests/chrome/image) over CDP. Mirrors the ctx
// of tests/e2e/firefox.mjs where Chrome allows, and adds what Firefox's harness cannot reach: the real side panel,
// real presses of manifest shortcuts, and screenshots of the whole screen.
import assert from "node:assert/strict";
import {execFile, execFileSync, spawnSync} from "node:child_process";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import puppeteer from "puppeteer-core";
import {refuseOnMac} from "../e2e/guard.mjs";
import {paletteLoaded} from "../e2e/palette.mjs";
import {listedLines, workerReports} from "./worker-reports.mjs";

export const EXTENSION_ID = "dlnnjcldaipfcbliieliajbkgbbkhfpb";
const BINARY = resolve(import.meta.dirname, "../../native-rs/target/release/context-tree");
const sleep = ms => new Promise(done => setTimeout(done, ms));
/** How long Chromium gets to quit. */
const QUIT_MS = 30000;

async function startPageServer() {
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const title = url.searchParams.get("title") || decodeURIComponent(url.pathname.slice(1)) || "Page";
    const escaped = title.replace(/[&<>"]/g, char => `&#${char.charCodeAt(0)};`);
    const link = url.searchParams.get("link");
    const anchor = link ? `<a id="child" href="${link.replace(/"/g, "&quot;")}" target="_blank">open child</a>` : "";
    response.writeHead(200, {"content-type": "text/html; charset=utf-8"});
    response.end(`<!doctype html><title>${escaped}</title><h1>${escaped}</h1>${anchor}`);
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const {port} = server.address();
  return {
    server,
    pageUrl: (title, path = title.toLowerCase().replace(/\W+/g, "-"), extra = {}) => {
      const query = new URLSearchParams({title, ...extra});
      return `http://127.0.0.1:${port}/${path}?${query}`;
    },
  };
}

// Chromium reads the user's native messaging hosts from <user data dir>/NativeMessagingHosts on Linux.
function nativeHost(userDataDir, root) {
  const home = join(root, "home");
  mkdirSync(home, {recursive: true});
  const env = {HOME: home, CONTEXT_TREE_SOCKET: join(root, "api.sock")};
  const manifests = join(userDataDir, "NativeMessagingHosts");
  mkdirSync(manifests, {recursive: true});
  writeFileSync(
    join(manifests, "context_tree.json"),
    JSON.stringify({
      name: "context_tree",
      description: "Context Tree e2e host",
      path: BINARY,
      type: "stdio",
      allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
    }),
  );
  return {
    env,
    manifest: join(manifests, "context_tree.json"),
    run: (args, input) =>
      new Promise(done => {
        const child = execFile(BINARY, args, {env: {...process.env, ...env}}, (error, stdout, stderr) =>
          done({status: error ? (error.code ?? 1) : 0, stdout, stderr}),
        );
        // The command may exit before reading its input; the pipe's EPIPE would otherwise crash the whole run.
        child.stdin.on("error", error => {
          if (error.code !== "EPIPE") throw error;
        });
        child.stdin.end(input ?? "");
      }),
  };
}

// attachWorker: false leaves the service worker alone, as DevTools attached to it stops Chrome from stopping and
// restarting it normally. Its console is then not read. The run has the worker's errors from Chrome's own list of them
// instead (listedByChrome), and what the worker logs while Chromium quits is not read.
// keepWelcome: true leaves the Getting started page open, which a fresh install opens; ctx.welcome is that page.
// args: more switches for Chromium. plain: true hides its bars about switches and about being automated.
// locale: the language whose messages `extensionDir` has as its default ones, for ctx.locale.
export async function launch({
  extensionDir,
  outDir,
  locale = null,
  viewport = null,
  attachWorker = true,
  keepWelcome = false,
  args = [],
  plain = false,
} = {}) {
  refuseOnMac("node tests/e2e/vm.mjs run --browser chrome SCENARIO");
  const root = mkdtempSync(join(tmpdir(), "ct-chrome-"));
  // Chromium's default place in the temporary home, so `context-tree setup --browser chromium` registers with it.
  const userDataDir = join(root, "home", ".config", "chromium");
  mkdirSync(userDataDir, {recursive: true});
  // Developer mode from the start: only then does Chrome keep its own list of an extension's errors.
  if (!attachWorker) {
    mkdirSync(join(userDataDir, "Default"));
    const preferences = {extensions: {ui: {developer_mode: true}}};
    writeFileSync(join(userDataDir, "Default", "Preferences"), JSON.stringify(preferences));
  }
  const host = nativeHost(userDataDir, root);
  const start = ({fromStart = false, flags = []} = {}) =>
    puppeteer.launch({
      executablePath: process.env.CHROME_BIN ?? "/usr/bin/chromium",
      headless: false,
      pipe: true,
      enableExtensions: fromStart ? true : [extensionDir],
      userDataDir,
      defaultViewport: viewport,
      ...(!attachWorker && {targetFilter: target => target.type() !== "service_worker"}),
      env: {...process.env, ...host.env},
      ...(plain && {ignoreDefaultArgs: ["--enable-automation"]}),
      args: [
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-dev-shm-usage",
        "--window-position=0,0",
        "--window-size=1280,860",
        ...(plain ? ["--test-type"] : []),
        ...args,
        // Loads the extension as the browser starts, and not only once its windows are back.
        ...(fromStart ? [`--load-extension=${extensionDir}`] : []),
        ...flags,
      ],
    });
  let browser = await start();
  const pages = await startPageServer();
  const base = `chrome-extension://${EXTENSION_ID}/`;
  const consoleErrors = [];
  const expectedErrors = [];
  const reports = workerReports(consoleErrors);
  const steps = [];
  let quitting = null;
  let shotIndex = 0;
  mkdirSync(outDir, {recursive: true});

  // Records what a page or a worker logs with console.error, and its uncaught errors and unhandled rejections, each
  // once: `[page] message`, as the Firefox harness writes them. A page of the extension has its address now as `page`,
  // without the extension's own start, and the worker "background script".
  const watched = new WeakSet();
  // Those that can still log.
  const open = new Set();
  const watch = (source, label) => {
    if (watched.has(source)) return source;
    watched.add(source);
    open.add(source);
    const from = () => {
      if (label) return label;
      const url = source.url();
      return url.startsWith(base) ? url.slice(base.length) : url;
    };
    source.on("console", message => {
      if (message.type() === "error") consoleErrors.push(`[${from()}] ${message.text()}`);
    });
    source.on("exception", exception => {
      // Chrome's own words, "Uncaught" or "Uncaught (in promise)", say which of the two it is. They are also before the
      // error in its text, when the code that failed is the scenario's.
      const words = exception._rawExceptionDetails?.()?.text ?? exception.text();
      const kind = words.startsWith("Uncaught (in promise)") ? "unhandled rejection" : "uncaught";
      consoleErrors.push(`[${from()}] ${kind}: ${exception.text().replace(/^Uncaught (\(in promise\) )?/, "")}`);
    });
    source.once("close", () => open.delete(source));
    return source;
  };

  // Every page and worker of the extension is watched, also the ones that the extension opens or Chrome starts itself.
  const finding = new Set();
  const watchTarget = target => {
    if (!target.url().startsWith(base)) return;
    const isWorker = target.type() === "service_worker";
    if (isWorker ? !attachWorker : !["page", "other"].includes(target.type())) return;
    // For a tab, asPage() would make a second page, besides the one that Puppeteer gives everyone else. For the toolbar
    // popup, page() gives none.
    const source = isWorker ? target.worker() : target.page().then(page => page ?? target.asPage());
    const watching = source
      .then(found => found && watch(found, isWorker ? "background script" : undefined))
      // The page can be gone already.
      .catch(() => {})
      .finally(() => finding.delete(watching));
    finding.add(watching);
  };
  const watchTargets = () => {
    browser.on("targetcreated", watchTarget);
    browser.on("targetchanged", watchTarget);
    for (const target of browser.targets()) watchTarget(target);
  };
  watchTargets();

  // For a worker that DevTools is not attached to: the lines of its errors that Chrome has listed since the last call.
  // Chrome keeps that list, the one behind "Errors" on chrome://extensions, for as long as it runs, also over a stop of
  // the worker, and with it what the worker did not catch. The page that is asked for it is a hidden target of DevTools:
  // no tab, so no scenario sees it among its tabs, windows or closed tabs.
  let extensionsPage = null;
  let listed = new Map();
  const listedByChrome = async () => {
    if (!extensionsPage) {
      const devtools = await browser.target().createCDPSession();
      const {targetId} = await devtools.send("Target.createTarget", {url: "chrome://extensions", hidden: true});
      const target = await browser.waitForTarget(found => found._targetId === targetId, {timeout: 10000});
      extensionsPage = await target.asPage();
      await extensionsPage.waitForFunction(() => Boolean(globalThis.chrome?.developerPrivate));
    }
    const read = () =>
      extensionsPage.evaluate(
        async id => (await globalThis.chrome.developerPrivate.getExtensionInfo(id)).runtimeErrors,
        EXTENSION_ID,
      );
    // An error reaches the list a moment after the worker logged it, so two looks have to agree.
    let entries = await read();
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await sleep(50);
      const again = await read();
      const isSame = JSON.stringify(again) === JSON.stringify(entries);
      entries = again;
      if (isSame) break;
    }
    return listedLines(entries, listed);
  };
  // The next browser has a list of its own.
  const forgetListed = () => {
    extensionsPage = null;
    listed = new Map();
  };

  let worker = null;
  if (attachWorker) {
    const workerTarget = await browser.waitForTarget(
      target => target.type() === "service_worker" && target.url().startsWith(base),
      {timeout: 15000},
    );
    worker = watch(await workerTarget.worker(), "background script");
  }

  const findPage = async (predicate, timeout = 10000) => {
    const target = await browser.waitForTarget(target => predicate(target.url()), {timeout});
    return watch(await target.asPage());
  };

  const welcome = await findPage(url => url === `${base}options.html#welcome`);
  // Closed while it loads, it can leave every later page of the extension without its messages.
  await welcome.waitForSelector("#welcome-steps details[open]");
  if (!keepWelcome) await welcome.close();

  const session = {
    browser,
    worker,
    welcome: keepWelcome ? welcome : null,
    base,
    locale,
    assert,
    /**
     * `console.error`, uncaught errors and unhandled rejections: `[page] message`, from the extension's own pages and
     * its service worker, which is "background script" as in Firefox, and from the web pages openTab opened.
     */
    consoleErrors,

    /**
     * Names errors this scenario causes on purpose, each exactly as in consoleErrors. The run fails on every error that
     * is not expected, and on every expected one that did not happen.
     */
    expectErrors: (...messages) => expectedErrors.push(...messages),
    expectedErrors,

    /** Waits until consoleErrors has every error that a page or the worker has logged so far. */
    async flushConsoleErrors() {
      await Promise.all(finding);
      // Chrome sends what a page logged before its answer to a later question. A page that does not answer is gone, or
      // waits for an answer itself.
      const answers = [...open].map(source =>
        Promise.race([source.evaluate(() => true), sleep(2000)])
          .catch(() => false)
          .then(answered => answered || open.delete(source)),
      );
      await Promise.all(answers);
    },

    /**
     * The errors that the worker reported since it started, as it answers error.list: `{total, errors}`. Asked from
     * `from` or another page of the extension that is open, or else from a new one, unless `opensPage` is false.
     */
    async reportedErrors({from, opensPage = true} = {}) {
      const ask = page => page.evaluate(() => browser.runtime.sendMessage({v: 1, method: "error.list"}));
      // Not browser.pages(), which waits for an answer from every tab, also from one whose site does not answer.
      const others = [...open].filter(page => page !== from && "isClosed" in page && page.url().startsWith(base));
      let reply;
      for (const page of from ? [from, ...others] : others) {
        // The page can be closing, or still loading.
        reply = await ask(page).catch(() => undefined);
        if (reply) break;
      }
      if (!reply) {
        if (!opensPage) throw new Error("No open page of the extension says what the worker reported. Keep one open.");
        const page = await session.openExtensionPage("analytics.html");
        reply = await ask(page);
        await page.close();
      }
      if (reply.ok) return reply.result;
      throw new Error(`error.list: ${reply.error}`);
    },

    /**
     * Adds to consoleErrors what the worker reported and the console did not show, and returns the worker's list. The
     * list is in the worker's memory, so the run reads it at its end, and right before it stops a worker. Without
     * DevTools on the worker, what Chrome has listed of the worker's errors is added first, in the place of the console.
     */
    async addReportedErrors(options) {
      const reported = await session.reportedErrors(options);
      await session.flushConsoleErrors();
      if (!attachWorker) consoleErrors.push(...(await listedByChrome()));
      reports.add(reported);
      return reported;
    },
    steps,
    outDir,
    url: path => base + path.replace(/^\//, ""),
    pageUrl: pages.pageUrl,
    hostManifest: host.manifest,
    hostEnv: host.env,
    bridge: (...args) => host.run(args),
    bridgeWithInput: (input, ...args) => host.run(args, input),
    log(step, data) {
      steps.push({step, data});
      console.log(`  · ${step}${data === undefined ? "" : `: ${JSON.stringify(data)}`}`);
    },

    async openTab(url) {
      const page = watch(await browser.newPage(), url);
      await page.goto(url, {waitUntil: "load"}).catch(() => {});
      return page;
    },

    async openExtensionPage(path, {width, height} = {}) {
      const page = watch(await browser.newPage());
      if (width && height) await page.setViewport({width, height});
      await page.goto(session.url(path), {waitUntil: "load"});
      return page;
    },

    findPage,

    paletteLoaded,

    async call(page, method, params = {}) {
      const reply = await page.evaluate(
        (m, p) => browser.runtime.sendMessage({v: 1, method: m, params: p}),
        method,
        params,
      );
      if (!reply?.ok) throw new Error(`${method}: ${reply?.error ?? "no reply"}`);
      return reply.result;
    },

    /**
     * The saved contexts as the extension stores them, ID -> context: each under a key of its own, listed by
     * "contextIndex.v1" (extension/context-store.js).
     */
    savedContexts(page) {
      return page.evaluate(async () => {
        const {"contextIndex.v1": index} = await browser.storage.local.get("contextIndex.v1");
        const ids = index?.ids ?? [];
        const stored = await browser.storage.local.get(ids.map(id => `context.v1.${id}`));
        return Object.fromEntries(ids.map(id => [id, stored[`context.v1.${id}`]]));
      });
    },

    /**
     * Saves contexts as no request does, for setup. `change` gets a copy of the saved contexts, ID -> context, and
     * changes, adds or deletes in it. The worker's context store stores the result, as the worker keeps the contexts in
     * memory and would not see a write to storage. Not for a scenario with attachWorker: false.
     */
    async changeSaved(page, change) {
      const before = await this.savedContexts(page);
      const after = structuredClone(before);
      await change(after);
      const isChanged = id => JSON.stringify(after[id]) !== JSON.stringify(before[id]);
      const saved = Object.keys(after)
        .filter(isChanged)
        .map(id => after[id]);
      const removed = Object.keys(before).filter(id => !Object.hasOwn(after, id));
      // biome-ignore lint/correctness/noUndeclaredVariables: a function of the worker, where this runs.
      await worker.evaluate(stored => storeContexts(stored), {saved, removed});
    },

    async shot(page, name) {
      shotIndex += 1;
      const path = join(outDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`);
      await page.screenshot({path});
      return path;
    },

    /** The whole X screen, with Chromium's own UI: the toolbar, the side panel, popups. */
    screen(name) {
      shotIndex += 1;
      const path = join(outDir, `${String(shotIndex).padStart(2, "0")}-${name}.png`);
      execFileSync("maim", [path]);
      return path;
    },

    /** Presses keys on the focused Chromium window, as a person would (X11 key names, e.g. ctrl+shift+comma). */
    xkey(keys) {
      // Searching finds any of the browser's windows, so it is only for when none of them has focus.
      const focused = spawnSync("xdotool", ["getactivewindow", "getwindowname"], {encoding: "utf8"}).stdout;
      if (!/ Chromium$/.test(focused.trim())) {
        execFileSync("xdotool", ["search", "--onlyvisible", "--class", "chromium", "windowactivate", "--sync"]);
      }
      execFileSync("xdotool", ["key", "--clearmodifiers", keys]);
    },

    async text(page, selector = "body") {
      return page.$eval(selector, element => element.innerText);
    },

    async settle(ms = 300) {
      await sleep(ms);
    },

    async focused(page) {
      return page.evaluate(() => {
        const element = document.activeElement;
        if (!element || element === document.body) return "body";
        const id = element.id ? `#${element.id}` : "";
        const role = element.getAttribute("role") ? `[role=${element.getAttribute("role")}]` : "";
        const label = (element.getAttribute("aria-label") ?? element.textContent ?? element.value ?? "").trim();
        return `${element.tagName.toLowerCase()}${id}${role} "${label.slice(0, 40)}"`;
      });
    },

    async tab(page, {shift = false, times = 1} = {}) {
      const trail = [];
      for (let i = 0; i < times; i += 1) {
        if (shift) await page.keyboard.down("Shift");
        await page.keyboard.press("Tab");
        if (shift) await page.keyboard.up("Shift");
        trail.push(await session.focused(page));
      }
      return trail;
    },

    async contextMenu(page, selector) {
      const element = typeof selector === "string" ? await page.$(selector) : selector;
      await element.click({button: "right"});
    },

    async colorScheme(page, scheme) {
      await page.emulateMediaFeatures([{name: "prefers-color-scheme", value: scheme}]);
      await page.waitForFunction(value => matchMedia(`(prefers-color-scheme: ${value})`).matches, {}, scheme);
    },

    /** Firefox asks the user before a tool is paired; Chrome has no such question. */
    async answerFirefox() {
      return "";
    },

    /**
     * Stops the extension's service worker, as Chrome does after 30 s idle; the next event starts it again. What the
     * worker reported until now is added to consoleErrors first, as its list goes with it.
     */
    async stopServiceWorker(page) {
      // A new tab to ask from would be one more tab for the scenario.
      await session.addReportedErrors({from: page, opensPage: false});
      const cdp = await page.createCDPSession();
      await cdp.send("ServiceWorker.enable");
      await cdp.send("ServiceWorker.stopAllWorkers");
      await cdp.detach();
      reports.stopped();
    },

    /**
     * Quits Chromium, starts it again with the same profile and opens an extension page. Only for a scenario with
     * attachWorker: false. `restore` brings the open windows back, as "Continue where you left off" does.
     * With `crash`, Chromium is killed instead, and the windows come back as after a click on Restore. What the worker
     * reported until now is added to consoleErrors first.
     */
    async restart(path, {restore = false, crash = false} = {}) {
      await session.addReportedErrors({opensPage: false});
      reports.stopped();
      if (crash) {
        const child = browser.process();
        const gone = new Promise(done => child.once("exit", done));
        child.kill("SIGKILL");
        await gone;
        const file = join(userDataDir, "Default", "Preferences");
        const preferences = JSON.parse(readFileSync(file, "utf8"));
        preferences.profile.exit_type = "Normal";
        writeFileSync(file, JSON.stringify(preferences));
      } else await browser.close();
      open.clear();
      forgetListed();
      browser = await start(restore ? {fromStart: true, flags: ["--restore-last-session"]} : {});
      session.browser = browser;
      watchTargets();
      const page = watch(await browser.newPage());
      // Until Chromium has loaded the extension, it blocks its pages. A second tab would end up among the closed ones.
      for (let attempt = 1; ; attempt += 1) {
        try {
          await page.goto(session.url(path), {waitUntil: "load"});
          return page;
        } catch (error) {
          if (attempt === 50 || !error.message.includes("ERR_BLOCKED_BY_CLIENT")) throw error;
          await sleep(100);
        }
      }
    },

    async refocus(page) {
      await page.evaluate(async () => {
        const tab = await browser.tabs.getCurrent();
        await browser.windows.update(tab.windowId, {focused: true});
        await browser.tabs.update(tab.id, {active: true});
      });
      await page.bringToFront();
      await sleep(200);
    },

    /**
     * Quits Chromium and waits until it is gone: as the harness does at the end of every run, by DevTools, or with
     * `menu` as a user does, by Exit in Chromium's menu. Adds to consoleErrors what the worker reported until then,
     * and returns its list. What the pages and the worker log while Chromium quits is recorded too, the worker's only
     * with DevTools on it. Nothing can be asked of the browser afterwards; a second call returns the same list.
     */
    async quit({menu = false} = {}) {
      quitting ??= (async () => {
        const reported = await session.addReportedErrors();
        const child = browser.process();
        const gone = new Promise(done => child.once("exit", () => done(true)));
        if (menu) {
          session.xkey("alt+f");
          await sleep(500);
          session.xkey("x");
        } else await browser.close();
        if (!(await Promise.race([gone, sleep(QUIT_MS)]))) throw new Error("Chromium did not quit.");
        // What Chromium sent before it went is still on its way to the listeners.
        await sleep(300);
        return reported;
      })();
      return quitting;
    },

    async close() {
      await browser.close().catch(() => {});
      pages.server.close();
      rmSync(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
    },
  };
  return session;
}
