// The part of the type check that finds the background's promises that nobody waits for and that have no catch
// (scripts/typecheck/floating.mjs, and the list of those that cannot reject in floating-allowed.mjs).
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {after, test} from "node:test";
import {floatingProblems} from "../../scripts/typecheck/check.mjs";
import {ALLOWED_FLOATING} from "../../scripts/typecheck/floating-allowed.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const EXTENSION = join(ROOT, "extension");
const lines = file => readFileSync(file, "utf8").split("\n").length;

function check(...args) {
  const {status, stdout, stderr} = spawnSync(process.execPath, [join(ROOT, "scripts/typecheck/check.mjs"), ...args], {
    encoding: "utf8",
  });
  return {status, output: stdout + stderr};
}

const copies = [];
after(() => {
  for (const copy of copies) rmSync(copy, {recursive: true, force: true});
});

// A copy of extension/ to change.
function extensionCopy() {
  const copy = mkdtempSync(join(tmpdir(), "ct-typecheck-test-"));
  copies.push(copy);
  cpSync(EXTENSION, join(copy, "extension"), {recursive: true});
  return join(copy, "extension");
}

// The places that the check prints for a script, as [line, column, kind].
function printed(output, script) {
  const place = new RegExp(
    `${script.replace(".", "\\.")}\\((\\d+),(\\d+)\\): a promise that nobody waits for has no catch \\(([^)]+)\\): `,
    "g",
  );
  return [...output.matchAll(place)].map(([, line, column, kind]) => [Number(line), Number(column), kind]);
}

const entries = Object.values(ALLOWED_FLOATING).flat();

test("the background's scripts as they are have no such promise outside the list, in both builds", () => {
  const {status, output} = check("background", "chrome-background");
  assert.equal(status, 0, output);
  assert.match(
    output,
    new RegExp(`^Type check passed: 2 projects .*, ${entries.length} listed promises without a catch, `, "m"),
  );
  assert.ok(entries.length >= 7);
  for (const [text, reason] of entries) {
    assert.ok(text.length >= 10 && reason.length >= 10, `${text}: each entry has the line and the reason`);
  }
});

// Each line goes at the end of background.js. The kind is what the check calls the place, and the column where the
// promise starts. Without a kind, the line is no place.
const LINES = [
  // A deliberate one, and the same with a catch.
  ["void browser.tabs.query({});", "void", 6],
  ['void browser.tabs.query({}).catch(reportUnlessGone("test"));'],
  ["browser.tabs.query({});", "statement", 1],
  ['browser.tabs.query({}).then(() => {}, reportUnlessGone("test"));'],
  ['browser.tabs.query({}).then(() => {}, reportUnlessGone("test")).finally(() => {});'],
  ["browser.tabs.query({}).then(() => {});", "statement", 1],
  ["browser.tabs.query({}).finally(() => {});", "statement", 1],
  // Behind a condition.
  ["if (reportedErrorCount) void contexts();", "void", 30],
  ["reportedErrorCount && contexts();", "statement", 23],
  ['reportedErrorCount ? contexts() : contexts().catch(reportUnlessGone("test"));', "statement", 22],
  // Kept, awaited or returned: somebody has it.
  ["const keptPromise = contexts();"],
  ["async function waitsForContexts() { await contexts(); return contexts(); }"],
  // A function without `async` that returns no promise is none, whatever it calls.
  ["function startsNothing() { return 5; }"],
  ["startsNothing();"],
  // An async function that is called on the spot.
  ["(async () => { await contexts(); })();", "statement", 1],
  ['(async () => { try { await contexts(); } catch (error) { reportFailure("test", error); } })();'],
  // A listener: the browser takes nothing from it.
  ["browser.tabs.onCreated.addListener(async tab => { await browser.tabs.get(tab.id); });", "async callback", 36],
  ["browser.tabs.onCreated.addListener(tab => browser.tabs.get(tab.id));", "returned by a callback", 43],
  ['browser.tabs.onCreated.addListener(tab => browser.tabs.get(tab.id).catch(reportUnlessGone("test")));'],
  [
    "browser.tabs.onCreated.addListener(tab => { if (tab.id) return browser.tabs.get(tab.id); });",
    "returned by a callback",
    64,
  ],
  ["browser.tabs.onCreated.addListener(tab => void browser.tabs.get(tab.id));", "void", 48],
  ["browser.tabs.onCreated.addListener(waitsForContexts);", "callback by its name", 36],
  ["browser.tabs.onCreated.addListener(startsNothing);"],
  [
    'browser.tabs.onCreated.addListener(async tab => { try { await browser.tabs.get(tab.id); } catch (error) { reportFailure("test", error); } });',
  ],
  // The browser gives the page that asked what this one rejects with, and its type says that it may return a promise.
  ["browser.runtime.onMessage.addListener(async () => true);"],
  // Other callers that take nothing.
  ["setTimeout(async () => { await contexts(); }, 1);", "async callback", 12],
  ["setTimeout(waitsForContexts, 1);", "callback by its name", 12],
  ["setTimeout(() => contexts(), 1);", "returned by a callback", 18],
  ["[1].forEach(async () => { await contexts(); });", "async callback", 13],
  ["const made = new Promise(async resolve => resolve(await contexts()));", "async callback", 26],
  // Callers that take the promise.
  ["const mapped = Promise.all([1].map(async () => contexts()));"],
  ['serialize(async () => { await contexts(); }).catch(reportUnlessGone("test"));'],
  ["const later = contexts().then(async () => { await contexts(); });"],
  ['contexts().catch(reportUnlessGone("test")).finally(async () => { await contexts(); });'],
  // A listener of an event without a type counts as one of the browser's. Nothing else without a type is found.
  ["const untyped = /** @type {any} */ (null);"],
  ["untyped.onMessage.addListener(async () => { await contexts(); });", "async callback", 31],
  ["untyped.whenever(async () => { await contexts(); });"],
  ["untyped.start();"],
  // A field that is declared to return nothing.
  ["const holder = {/** @type {() => void} */ done: () => {}};"],
  ["holder.done = async () => { await contexts(); };", "async function for a field", 15],
  ["holder.done = () => contexts();", "returned by a function for a field", 21],
];

test("a promise without a catch in a background script fails with its file and line, and one with a catch passes", () => {
  const extension = extensionCopy();
  const file = join(extension, "background.js");
  const first = lines(file);
  appendFileSync(file, `${LINES.map(([line]) => line).join("\n")}\n`);
  // Pages show or log their own failures, and are not looked at.
  appendFileSync(join(extension, "sidebar.js"), "void browser.tabs.query({});\n");
  const {status, output} = check("--extension", extension, "background", "sidebar");
  assert.equal(status, 1, output);
  assert.doesNotMatch(output, /error TS\d+/, "every line passes the type check itself");
  assert.deepEqual(
    printed(output, "background.js"),
    LINES.flatMap(([, kind, column], index) => (kind ? [[first + index, column, kind]] : [])),
  );
  assert.deepEqual(printed(output, "sidebar.js"), []);
  assert.equal(printed(output, "[\\w-]+.js").length, LINES.filter(([, kind]) => kind).length, "and no other script");
  assert.match(
    output,
    /End it with \.catch\(reportUnlessGone\(where\)\) from errors\.js, or list it in scripts\/typecheck\/floating-allowed\.mjs/,
  );
  assert.doesNotMatch(output, /Remove the entry/);
  assert.match(output, /^Type check failed: 2 projects/m);
});

test("the line of a place is where it starts, also in the middle of a script and behind a comment", () => {
  const extension = extensionCopy();
  const file = join(extension, "tab-copies.js");
  const source = readFileSync(file, "utf8");
  const before = "function hasNewPage(tabId) {\n";
  assert.equal(source.split(before).length, 2);
  writeFileSync(file, source.replace(before, `${before}  // Nobody waits for it.\n  void browser.tabs.get(tabId);\n`));
  const {status, output} = check("--extension", extension, "background", "chrome-background");
  assert.equal(status, 1, output);
  const line = source.slice(0, source.indexOf(before)).split("\n").length + 2;
  // Once, though both builds load the script.
  assert.deepEqual(printed(output, "tab-copies.js"), [[line, 8, "void"]]);
  assert.ok(
    output.includes(
      `tab-copies.js(${line},8): a promise that nobody waits for has no catch (void): void browser.tabs.get(tabId);`,
    ),
  );
});

test("an entry of the list whose place has a catch by now, or is gone, fails", () => {
  const extension = extensionCopy();
  const change = (script, from, to) => {
    const file = join(extension, script);
    const source = readFileSync(file, "utf8");
    assert.equal(source.split(from).length, 2, from);
    writeFileSync(file, source.replace(from, to));
  };
  const duplicate = "void leaveOutDuplicate(tabId, url, openerTabId);";
  change("tab-copies.js", duplicate, duplicate.replace(";", '.catch(reportUnlessGone("test"));'));
  change("closed-places.js", "else void askTabOrder(newWindowId);", "");
  const {status, output} = check("--extension", extension, "background");
  assert.equal(status, 1, output);
  assert.deepEqual(printed(output, "[\\w-]+.js"), []);
  const stale = output.split("\n").filter(line => line.includes("Remove the entry."));
  assert.deepEqual(stale, [
    "scripts/typecheck/floating-allowed.mjs: closed-places.js has no promise without a catch at `else void askTabOrder(newWindowId);` any more. Remove the entry.",
    "scripts/typecheck/floating-allowed.mjs: tab-copies.js has no promise without a catch at `if (openerTabId !== undefined) void leaveOutDuplicate(tabId, url, openerTabId);` any more. Remove the entry.",
  ]);
  assert.match(output, new RegExp(`, ${entries.length - 2} listed promises without a catch, `));
});

test("an entry of the list allows one place of its script, by the start of its line", () => {
  const place = (file, text) => ({file, line: 1, column: 1, text, kind: "void"});
  const named = file => file.replace("/copy/", "");
  const allowed = {
    "one.js": [
      ["void start(", "cannot reject"],
      ["void other();", "cannot reject"],
    ],
    "two.js": [["void late();", "cannot reject"]],
    "unchecked.js": [["void elsewhere();", "cannot reject"]],
  };
  const places = [
    place("/copy/one.js", "void start(1);"),
    place("/copy/one.js", "void start(2);"),
    place("/copy/one.js", "if (now) void start(3);"),
    place("/copy/two.js", "void start(4);"),
  ];
  const {problems, stale, allowed: count} = floatingProblems(places, allowed, named, ["/copy/one.js", "/copy/two.js"]);
  assert.deepEqual(
    problems.map(({text}) => text),
    ["void start(2);", "if (now) void start(3);", "void start(4);"],
  );
  // Left over, in the scripts that were checked: a run for other projects says nothing about the rest of the list.
  assert.deepEqual(stale, [
    {script: "one.js", text: "void other();"},
    {script: "two.js", text: "void late();"},
  ]);
  assert.equal(count, 1);
});

test("the list names scripts that the background loads", () => {
  const manifest = JSON.parse(readFileSync(join(EXTENSION, "manifest.json"), "utf8"));
  for (const script of Object.keys(ALLOWED_FLOATING)) {
    assert.ok(manifest.background.scripts.includes(script) || script.startsWith("chrome/"), script);
  }
});
