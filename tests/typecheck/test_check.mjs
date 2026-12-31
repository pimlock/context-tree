// The type check itself (scripts/typecheck/check.mjs): that it reads the same script lists as the browser, passes on
// the extension as it is, and fails on a copy with a known mistake. `scripts/test.sh types` runs this after it has
// installed TypeScript.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {basename, join} from "node:path";
import {after, test} from "node:test";
import {directiveProblems, pageElements, pageScripts, projects} from "../../scripts/typecheck/check.mjs";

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

// A copy of extension/ to break.
function extensionCopy() {
  const copy = mkdtempSync(join(tmpdir(), "ct-typecheck-test-"));
  copies.push(copy);
  cpSync(EXTENSION, join(copy, "extension"), {recursive: true});
  return join(copy, "extension");
}

test("the background project is the manifest's list, and each page's project its script tags, in order", () => {
  const all = projects(EXTENSION);
  const files = name => all.find(project => project.name === name).files.map(file => basename(file));
  const manifest = JSON.parse(readFileSync(join(EXTENSION, "manifest.json"), "utf8"));
  assert.deepEqual(files("background"), manifest.background.scripts);
  const pages = readdirSync(EXTENSION).filter(file => file.endsWith(".html"));
  assert.ok(pages.length >= 9);
  for (const page of pages) {
    const tags = [...readFileSync(join(EXTENSION, page), "utf8").matchAll(/<script src="([^"]+)" defer><\/script>/g)];
    assert.ok(tags.length > 0, page);
    assert.deepEqual(
      files(basename(page, ".html")),
      tags.map(([, file]) => file),
      page,
    );
  }
});

test("every script in extension/ is in a project, and every file that the Chrome build swaps in is in one too", () => {
  const all = projects(EXTENSION);
  const checked = new Set(all.flatMap(project => project.files));
  for (const file of readdirSync(EXTENSION).filter(name => name.endsWith(".js"))) {
    assert.ok(checked.has(join(EXTENSION, file)), file);
  }
  // What chrome/build.mjs copies over a script of the same name. The shim's own scripts call Chrome's API, and are not checked.
  const [, copied] = /for \(const file of \[([^\]]+)\]\)/.exec(readFileSync(join(ROOT, "chrome/build.mjs"), "utf8"));
  const swapped = [...copied.matchAll(/"([^"]+)"/g)]
    .map(([, file]) => file)
    .filter(file => existsSync(join(EXTENSION, file)));
  assert.ok(swapped.length >= 4);
  for (const file of swapped) assert.ok(checked.has(join(ROOT, "chrome", file)), file);
  const chrome = all.filter(project => project.name.startsWith("chrome-"));
  assert.deepEqual(chrome.map(project => project.name).sort(), [
    "chrome-background",
    "chrome-contexts",
    "chrome-options",
    "chrome-sidebar",
  ]);
  // Only the swapped files differ.
  for (const project of chrome) {
    const firefox = all.find(({name}) => `chrome-${name}` === project.name);
    assert.deepEqual(
      project.files.map(file => basename(file)),
      firefox.files.map(file => basename(file)),
    );
    assert.ok(project.files.some(file => file.startsWith(join(ROOT, "chrome"))));
  }
});

test("a page's scripts and the elements behind its IDs are read from its markup", () => {
  const html = `<head><script src="i18n.js" defer></script>
    <script defer src="page.js"></script></head>
    <body><input type="search" id="filter" placeholder="a > b"><dialog class="x" id="ask"></dialog>
    <svg id="icon"></svg><my-part id="part"></my-part><p id="filter">later</p><p data-id="no"></p></body>`;
  assert.deepEqual(pageScripts(html), ["i18n.js", "page.js"]);
  assert.equal(
    pageElements(html),
    [
      "// Made by scripts/typecheck/check.mjs from the page's markup.",
      "interface PageElements {",
      '  "filter": ElementOfTag<"input">;',
      '  "ask": ElementOfTag<"dialog">;',
      '  "icon": ElementOfTag<"svg">;',
      '  "part": ElementOfTag<"my-part">;',
      "}",
      "",
    ].join("\n"),
  );
});

test("comments that turn the check off are refused, except @ts-expect-error with its reason", () => {
  const dir = mkdtempSync(join(tmpdir(), "ct-typecheck-test-"));
  copies.push(dir);
  const file = join(dir, "page.js");
  writeFileSync(
    file,
    [
      "// @ts-nocheck",
      "// @ts-ignore",
      "// @ts-expect-error",
      "// @ts-expect-error todo",
      "// @ts-expect-error booleans subtract as 0 and 1",
      "const text = '@ts-ignore in a text is not a comment';",
      "/* @ts-ignore */",
      "/** @ts-ignore */",
      "/* @ts-expect-error */",
      "/* @ts-expect-error dates subtract as their times */",
      "/*",
      " * @ts-ignore */",
      "const later = 1; // @ts-ignore",
      "///@ts-ignore",
      "/* @ts-nocheck */",
    ].join("\n"),
  );
  assert.deepEqual(directiveProblems([file], basename), {
    problems: [
      "page.js(1): @ts-nocheck is not allowed",
      "page.js(2): @ts-ignore is not allowed",
      "page.js(3): @ts-expect-error needs its reason on the same line",
      "page.js(4): @ts-expect-error needs its reason on the same line",
      "page.js(7): @ts-ignore is not allowed",
      "page.js(8): @ts-ignore is not allowed",
      "page.js(9): @ts-expect-error needs its reason on the same line",
      "page.js(12): @ts-ignore is not allowed",
      "page.js(13): @ts-ignore is not allowed",
      "page.js(14): @ts-ignore is not allowed",
      "page.js(15): @ts-nocheck is not allowed",
    ],
    expected: 2,
  });
});

test("the extension as it is passes, in every project", () => {
  const {status, output} = check();
  assert.equal(status, 0, output);
  const [, count, names] = /^Type check passed: (\d+) projects \(([^)]+)\)/m.exec(output);
  assert.deepEqual(
    names.split(", "),
    projects(EXTENSION).map(project => project.name),
  );
  assert.ok(Number(count) >= 14);
});

test("an undeclared name fails in each place that loads the script, with file and line", () => {
  const extension = extensionCopy();
  // In the background only.
  appendFileSync(join(extension, "tab-tree.js"), "notDeclaredAnywhere();\n");
  // In the background, the sidebar and the palette.
  appendFileSync(join(extension, "drafts.js"), "alsoNotDeclared();\n");
  const {status, output} = check("--extension", extension, "background", "sidebar", "contexts", "tabs");
  assert.equal(status, 1, output);
  const treeLine = lines(join(extension, "tab-tree.js")) - 1;
  const draftsLine = lines(join(extension, "drafts.js")) - 1;
  assert.match(output, /^background: 2 errors in \d+ scripts$/m);
  assert.match(output, /^sidebar: 1 error in \d+ scripts$/m);
  assert.match(output, /^contexts: 1 error in \d+ scripts$/m);
  assert.ok(
    output.includes(`tab-tree.js(${treeLine},1): error TS2304: Cannot find name 'notDeclaredAnywhere'.`),
    output,
  );
  assert.equal(output.split(`drafts.js(${draftsLine},1): error TS2304: Cannot find name 'alsoNotDeclared'.`).length, 4);
  assert.doesNotMatch(output, /^tabs: /m);
  assert.match(output, /^Type check failed: 4 projects/m);
});

test("a name that only the background declares fails in a page, and a page's name fails in the background", () => {
  const extension = extensionCopy();
  // errors.js declares contextTreeError, and no page loads it. i18n.js declares t, and the background does not load it.
  appendFileSync(join(extension, "sidebar.js"), 'contextTreeError("apiVersion");\n');
  appendFileSync(join(extension, "background.js"), 't("sidebarSave");\n');
  const {status, output} = check("--extension", extension, "background", "sidebar");
  assert.equal(status, 1, output);
  const sidebarLine = lines(join(extension, "sidebar.js")) - 1;
  const backgroundLine = lines(join(extension, "background.js")) - 1;
  assert.match(output, /^sidebar: 1 error in \d+ scripts$/m);
  assert.match(output, /^background: 1 error in \d+ scripts$/m);
  assert.ok(
    output.includes(`sidebar.js(${sidebarLine},1): error TS2304: Cannot find name 'contextTreeError'.`),
    output,
  );
  assert.ok(output.includes(`background.js(${backgroundLine},1): error TS2304: Cannot find name 't'.`), output);
});

test("a top-level name that the DOM has too fails where the page's script declares it", () => {
  const extension = extensionCopy();
  // What contexts.js had until #563. The browser lets a script's `const` stand in front of `window.status`.
  appendFileSync(join(extension, "contexts.js"), 'const status = $("status");\n');
  appendFileSync(join(extension, "tabs-page.js"), "let name = 1;\n");
  appendFileSync(join(extension, "events.js"), "function status() {}\n");
  appendFileSync(join(extension, "group.js"), "class History {}\n");
  appendFileSync(join(extension, "archive-page.js"), "var status = document.body;\n");
  const pages = ["contexts", "chrome-contexts", "tabs", "events", "group", "archive"];
  const {status, output} = check("--extension", extension, ...pages);
  assert.equal(status, 1, output);
  for (const page of pages) assert.match(output, new RegExp(`^${page}: \\d+ errors? in \\d+ scripts$`, "m"));
  const palette = `contexts.js(${lines(join(extension, "contexts.js")) - 1},7): error TS2451: Cannot redeclare block-scoped variable 'status'.`;
  assert.equal(output.split(palette).length, 3, output);
  for (const [file, column, error] of [
    ["tabs-page.js", 5, "TS2451: Cannot redeclare block-scoped variable 'name'."],
    ["events.js", 10, "TS2300: Duplicate identifier 'status'."],
    ["group.js", 7, "TS2300: Duplicate identifier 'History'."],
    ["archive-page.js", 5, "TS2403: Subsequent variable declarations must have the same type."],
  ]) {
    const line = lines(join(extension, file)) - 1;
    assert.ok(output.includes(`${file}(${line},${column}): error ${error}`), `${file}: ${output}`);
  }
});

test("a name of the DOM that no script of the page declares is the DOM's: `status` is window.status, a string", () => {
  const extension = extensionCopy();
  // A browser reads both names from `window` here, and so does the check: no "Cannot find name". The line of a status
  // message is an element, so writing to one under the DOM's name fails. A text for `window.status` passes.
  appendFileSync(
    join(extension, "tabs-page.js"),
    ['status.textContent = "";', 'origin.textContent = "";', 'status = "Saved";', ""].join("\n"),
  );
  const {status, output} = check("--extension", extension, "tabs");
  assert.equal(status, 1, output);
  const first = lines(join(extension, "tabs-page.js")) - 3;
  assert.match(output, /^tabs: 2 errors in \d+ scripts$/m);
  for (const line of [first, first + 1]) {
    const found = `tabs-page.js(${line},8): error TS2339: Property 'textContent' does not exist on type 'string'.`;
    assert.ok(output.includes(found), output);
  }
});

test("a wrong property, a wrong argument and a wrong element fail", () => {
  const extension = extensionCopy();
  appendFileSync(
    join(extension, "sidebar.js"),
    [
      '$("filter").valeu = "";',
      '$("tree").value = "";',
      "browser.tabs.update(1, {activ: true});",
      "formatDate(1, {dateStyle: 5});",
      "",
    ].join("\n"),
  );
  const {status, output} = check("--extension", extension, "sidebar");
  assert.equal(status, 1, output);
  const first = lines(join(extension, "sidebar.js")) - 4;
  assert.match(output, /^sidebar: 4 errors in \d+ scripts$/m);
  assert.ok(
    output.includes(
      `sidebar.js(${first},13): error TS2551: Property 'valeu' does not exist on type 'HTMLInputElement'.`,
    ),
    output,
  );
  assert.ok(
    output.includes(
      `sidebar.js(${first + 1},11): error TS2339: Property 'value' does not exist on type 'HTMLUListElement'.`,
    ),
    output,
  );
  assert.match(output, new RegExp(`sidebar\\.js\\(${first + 2},\\d+\\): error TS2561: .*'activ' does not exist`));
  assert.match(output, new RegExp(`sidebar\\.js\\(${first + 3},\\d+\\): error TS2322: `));
});

test("a misspelled field of a saved context, a stored tab node and a tree row fails", () => {
  const extension = extensionCopy();
  appendFileSync(
    join(extension, "background.js"),
    [
      "async function misspelled() {",
      "  (await contexts()).some.tabz;",
      "  (await contexts()).some.tabs[0].ulr;",
      "  (await readTabNode({id: 1})).parentIdd;",
      "  (await windowTree(1))[0].tittle;",
      "}",
      "",
    ].join("\n"),
  );
  appendFileSync(
    join(extension, "sidebar.js"),
    [
      "async function misspelled() {",
      '  tabsById.get("some").pinnned;',
      "  lastTree[0].tittle;",
      '  (await call("tree.get"))[0].tittle;',
      "}",
      "",
    ].join("\n"),
  );
  appendFileSync(join(extension, "contexts.js"), 'call("tree.get").then(tree => tree[0].tittle);\n');
  const {status, output} = check("--extension", extension, "background", "sidebar", "contexts");
  assert.equal(status, 1, output);
  const background = lines(join(extension, "background.js")) - 6;
  const sidebar = lines(join(extension, "sidebar.js")) - 5;
  const palette = lines(join(extension, "contexts.js")) - 1;
  assert.match(output, /^background: 4 errors in \d+ scripts$/m);
  assert.match(output, /^sidebar: 3 errors in \d+ scripts$/m);
  assert.match(output, /^contexts: 1 error in \d+ scripts$/m);
  for (const [file, line, name, type] of [
    ["background.js", background + 1, "tabz", "SavedContext"],
    ["background.js", background + 2, "ulr", "SavedTab"],
    ["background.js", background + 3, "parentIdd", "TabNode"],
    ["background.js", background + 4, "tittle", "TreeTab"],
    ["sidebar.js", sidebar + 1, "pinnned", "TreeTab"],
    ["sidebar.js", sidebar + 2, "tittle", "TreeTab"],
    ["sidebar.js", sidebar + 3, "tittle", "TreeTab"],
    ["contexts.js", palette, "tittle", "TreeTab"],
  ]) {
    const found = new RegExp(
      `${file.replace(".", "\\.")}\\(${line},\\d+\\): error TS\\d+: Property '${name}' does not exist on type '${type}'\\.`,
    );
    assert.match(output, found);
  }
});

test("a script that nothing loads, and a comment that turns the check off, fail", () => {
  const extension = extensionCopy();
  writeFileSync(join(extension, "left-over.js"), '"use strict";\n');
  const unloaded = check("--extension", extension, "tabs");
  assert.equal(unloaded.status, 1, unloaded.output);
  assert.match(unloaded.output, /No page and no background list loads .*left-over\.js, so nothing checks it\./);

  rmSync(join(extension, "left-over.js"));
  // Each of these hides the error on the next line from TypeScript.
  const hidden = ["// @ts-ignore", "/* @ts-ignore */", "/** @ts-ignore */", "/* @ts-expect-error */"];
  appendFileSync(
    join(extension, "tabs-page.js"),
    hidden.map(comment => `${comment}\nnotDeclaredAnywhere();\n`).join(""),
  );
  const ignored = check("--extension", extension, "tabs");
  assert.equal(ignored.status, 1, ignored.output);
  assert.equal(ignored.output.match(/tabs-page\.js\(\d+\): @ts-ignore is not allowed/g).length, 3, ignored.output);
  assert.match(ignored.output, /tabs-page\.js\(\d+\): @ts-expect-error needs its reason on the same line/);
  assert.doesNotMatch(ignored.output, /error TS/);
});

test("a project that does not exist is refused", () => {
  const {status, output} = check("sidebars");
  assert.equal(status, 2, output);
  assert.match(output, /^Unknown project: sidebars \(there are background, /);
});
