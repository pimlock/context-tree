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
    ["sidebar.js", sidebar + 1, "pinnned", "ShownTreeTab"],
    ["sidebar.js", sidebar + 2, "tittle", "ShownTreeTab"],
    ["sidebar.js", sidebar + 3, "tittle", "TreeTab"],
    ["contexts.js", palette, "tittle", "TreeTab"],
  ]) {
    const found = new RegExp(
      `${file.replace(".", "\\.")}\\(${line},\\d+\\): error TS\\d+: Property '${name}' does not exist on type '${type}'\\.`,
    );
    assert.match(output, found);
  }
});

// The names of the methods in the table of background.js, and those that shapes.d.ts declares.
function methodNames(extension = EXTENSION) {
  const background = readFileSync(join(extension, "background.js"), "utf8");
  const [, table] = /\nconst METHODS = \{\n([\s\S]*?)\n\};\n/.exec(background);
  const shapes = readFileSync(join(ROOT, "scripts/typecheck/types/shapes.d.ts"), "utf8");
  const [, declared] = /\ninterface Methods \{\n([\s\S]*?)\n\}\n/.exec(shapes);
  const names = text => [...text.matchAll(/^ {2}"([^"]+)": /gm)].map(([, name]) => name);
  return {table: names(table), declared: names(declared)};
}

test("the table of the internal API and its declarations name the same methods, each once", () => {
  const {table, declared} = methodNames();
  assert.ok(table.length >= 69);
  assert.equal(new Set(table).size, table.length);
  assert.equal(new Set(declared).size, declared.length);
  assert.deepEqual([...table].sort(), [...declared].sort());
  // Each one is a line of its own that names what answers it, so the table reads as the list of the API.
  const background = readFileSync(join(EXTENSION, "background.js"), "utf8");
  const [, lines] = /\nconst METHODS = \{\n([\s\S]*?)\n\};\n/.exec(background);
  assert.equal(lines.split("\n").length, table.length);
});

test("a method that only the table has, or only the declarations have, fails", () => {
  const line = '  "tab.previous": params => showPreviousTab(params.windowId),\n';
  const changed = to => {
    const extension = extensionCopy();
    const file = join(extension, "background.js");
    const source = readFileSync(file, "utf8");
    assert.equal(source.split(line).length, 2);
    writeFileSync(file, source.replace(line, to));
    const {status, output} = check("--extension", extension, "background");
    assert.equal(status, 1, output);
    assert.match(output, /^background: 1 error in \d+ scripts$/m);
    return output;
  };
  assert.match(
    changed(line.replace("tab.previous", "tab.following")),
    /background\.js\(\d+,3\): error TS2353: .*'"tab\.following"' does not exist in type 'MethodHandlers'/,
  );
  assert.match(
    changed(""),
    /background\.js\(\d+,7\): error TS2741: Property '"tab\.previous"' is missing in type .* 'MethodHandlers'/,
  );
});

test("a function of the table that reads a parameter the method lacks, or returns another result, fails", () => {
  const extension = extensionCopy();
  const file = join(extension, "background.js");
  const source = readFileSync(file, "utf8");
  const changes = [
    [
      '"tab.previous": params => showPreviousTab(params.windowId),',
      '"tab.previous": params => showPreviousTab(params.tabId),',
    ],
    ['"tab.mute": params => muteTabs(params),', '"tab.mute": params => muteTabs(params).then(({changed}) => changed),'],
    ['"tab.focus": params => showTab(params),', '"tab.focus": params => showTab({...params, tabId: 1}),'],
    [
      "  await browser.tabs.update(node.tabId, {active: true});\n  return {};",
      "  await browser.tabs.update(node.id, {active: params.active});\n  return {};",
    ],
    // A method without a result gives an object without fields, and nothing else passes for that.
    ['"tab.fold": params => foldTab(params),', '"tab.fold": params => 5,'],
    [
      '"tab.pin": params => pinTabs(params),',
      '"tab.pin": params => pinTabs(params).then(() => ({pinned: params.pinned})),',
    ],
  ];
  let changed = source;
  for (const [from, to] of changes) {
    assert.equal(changed.split(from).length, 2, from);
    changed = changed.replace(from, to);
  }
  writeFileSync(file, changed);
  const {status, output} = check("--extension", extension, "background");
  assert.equal(status, 1, output);
  assert.match(output, /^background: 7 errors in \d+ scripts$/m);
  assert.match(output, /error TS2322: Type 'number' is not assignable to type 'Empty \| Promise<Empty>'/);
  assert.match(output, /Type '\{ pinned: boolean; \}' is not assignable to type 'Empty'/);
  assert.match(output, /error TS2339: Property 'tabId' does not exist on type '\{ windowId: number; \}'/);
  assert.match(output, /error TS2322: Type 'Promise<number \| \{ changed: number; \}>' is not assignable to type/);
  assert.match(output, /error TS2322: Type 'number' is not assignable to type 'StableTabId'/);
  // In the function behind a method: Firefox's ID wants a number, and the method has no such parameter.
  assert.match(output, /error TS2345: Argument of type 'StableTabId' is not assignable to parameter of type 'number'/);
  assert.match(
    output,
    /error TS2339: Property 'active' does not exist on type '\{ windowId: number; tabId: StableTabId; \}'/,
  );
});

test("a page that calls a method that is not declared, or a declared one in a wrong way, fails", () => {
  const extension = extensionCopy();
  const wrong = [
    "async function wrongCalls() {",
    '  await call("tab.destroy", {tabId: lastTree[0].id});',
    '  await call("tab.pin");',
    '  await call("tab.pin", {tabId: lastTree[0].id, pinned: "yes"});',
    '  await call("tab.pin", {tabId: lastTree[0].id, pinned: true, quietly: true});',
    // Firefox's ID where the stable one belongs, and a text that is no ID by itself.
    '  await call("tab.pin", {tabId: lastTree[0].tabId, pinned: true});',
    '  await call("tab.pin", {tabId: "a", pinned: true});',
    '  (await call("tab.open", {url: "about:blank"})).windowId;',
    // Without `appearance`, a row does not promise what the tab looks like.
    '  (await call("tree.get", {appearance: true}))[0].favIconUrl.length;',
    "  /** @type {ShownTreeTab[]} */",
    '  const rows = await call("tree.get");',
    "}",
    "",
  ];
  appendFileSync(join(extension, "sidebar.js"), wrong.join("\n"));
  appendFileSync(
    join(extension, "contexts.js"),
    [
      "async function wrongCalls() {",
      // In a row of palette.tabs `tabId` is the stable ID, and it has no `id`.
      '  const [tab] = await call("palette.tabs", {all: true});',
      '  await call("tab.focus", {tabId: tab.tabId});',
      '  await call("tab.focus", {tabId: tab.id});',
      '  (await call("context.list"))[0].tabs.length;',
      "}",
      "",
    ].join("\n"),
  );
  appendFileSync(
    join(extension, "archive-page.js"),
    'call("archive.list").then(([context]) => call("archive.restore", {id: context.id, open: context.note}));\n',
  );
  appendFileSync(join(extension, "welcome.js"), "changeWelcome({shown: 1});\nchangeWelcome({hidden: true});\n");
  const {status, output} = check("--extension", extension, "sidebar", "contexts", "archive", "options");
  assert.equal(status, 1, output);
  const first = lines(join(extension, "sidebar.js")) - wrong.length + 1;
  const at = (offset, code, text) =>
    assert.ok(
      new RegExp(`sidebar\\.js\\(${first + offset},\\d+\\): error ${code}: ${text}`).test(output),
      `${offset} ${code} ${text}\n${output}`,
    );
  assert.match(output, /^sidebar: 8 errors in \d+ scripts$/m);
  at(1, "TS2769", "No overload matches this call");
  assert.match(output, /Argument of type '"tab\.destroy"' is not assignable to parameter of type 'keyof Methods'/);
  at(2, "TS2345", "Argument of type '\"tab\\.pin\"' is not assignable to parameter of type 'WindowBareMethod'");
  at(3, "TS2769", "No overload matches this call");
  assert.match(output, /Type 'string' is not assignable to type 'boolean'/);
  at(4, "TS2769", "No overload matches this call");
  assert.match(output, /Object literal may only specify known properties, and 'quietly' does not exist in type/);
  at(5, "TS2769", "No overload matches this call");
  assert.match(output, /Type 'NativeTabId' is not assignable to type 'StableTabId'/);
  at(6, "TS2769", "No overload matches this call");
  assert.match(output, /Type 'string' is not assignable to type 'StableTabId'/);
  at(7, "TS2339", "Property 'windowId' does not exist on type '\\{ id: StableTabId; tabId: NativeTabId; \\}'");
  at(10, "TS2322", "Type 'TreeTab\\[\\]' is not assignable to type 'ShownTreeTab\\[\\]'");
  assert.match(output, /^contexts: 2 errors in \d+ scripts$/m);
  assert.match(output, /contexts\.js\(\d+,\d+\): error TS2339: Property 'id' does not exist on type 'PaletteTab'/);
  assert.match(output, /contexts\.js\(\d+,\d+\): error TS2339: Property 'length' does not exist on type 'number'/);
  assert.match(output, /^archive: 1 error in \d+ scripts$/m);
  assert.match(output, /archive-page\.js\(\d+,\d+\): error TS2769: No overload matches this call/);
  assert.match(output, /^options: 2 errors in \d+ scripts$/m);
  assert.match(output, /welcome\.js\(\d+,\d+\): error TS2322: Type 'number' is not assignable to type 'boolean'/);
  assert.match(output, /welcome\.js\(\d+,\d+\): error TS2353: .*'hidden' does not exist in type/);
});

test("what a page asks for when it opens keeps its type where a refused answer is left out (#556)", () => {
  // The sidebar and the palette go on without an answer that was refused because the saved contexts can't be read. What
  // stands in for it must not make the other answers `any`.
  const extension = extensionCopy();
  const insert = (file, before, probes) => {
    const path = join(extension, file);
    const source = readFileSync(path, "utf8");
    assert.equal(source.split(before).length, 2, `${file} has this line once: ${before}`);
    writeFileSync(path, source.replace(before, `${probes.join("\n")}\n${before}`));
  };
  insert("sidebar.js", "  showContextsRefusal(refusal);\n  if (contexts) {", [
    "  contexts[0].nopeA;",
    "  tree[0].nopeB;",
    "  groups[0].nopeC;",
  ]);
  insert("contexts.js", "  showContextsRefusal(refusal);\n  groups = open.map", ["  items[0].nopeE;"]);
  const {status, output} = check("--extension", extension, "sidebar", "contexts");
  assert.equal(status, 1, output);
  assert.match(output, /^sidebar: 3 errors in \d+ scripts$/m);
  assert.match(
    output,
    /sidebar\.js\(\d+,\d+\): error TS2339: Property 'nopeA' does not exist on type 'BriefContextRow'/,
  );
  assert.match(output, /sidebar\.js\(\d+,\d+\): error TS2339: Property 'nopeB' does not exist on type 'ShownTreeTab'/);
  assert.match(output, /sidebar\.js\(\d+,\d+\): error TS2339: Property 'nopeC' does not exist on type 'GroupRecord'/);
  assert.match(output, /^contexts: 1 error in \d+ scripts$/m);
  assert.match(output, /contexts\.js\(\d+,\d+\): error TS2339: Property 'nopeE' does not exist on type 'ContextRow'/);
});

test("a method or an action without parameters takes none, and no other value either", () => {
  const extension = extensionCopy();
  // The sidebar's `call` adds the window to every request, so that one may be named.
  const sidebar = ['call("window.list");', 'call("window.list", {windowId: 3});', 'call("window.list", {all: true});'];
  const archive = ['call("archive.list", {});', 'call("archive.list", {all: true});', 'call("archive.list", 5);'];
  const settings = [
    'callActionSettings("policy");',
    'callActionSettings("policy", 5);',
    'callActionSettings("approve-window", {scope: "everyone"});',
  ];
  appendFileSync(join(extension, "sidebar.js"), `${sidebar.join("\n")}\n`);
  appendFileSync(join(extension, "archive-page.js"), `${archive.join("\n")}\n`);
  appendFileSync(join(extension, "action-settings.js"), `${settings.join("\n")}\n`);
  const {status, output} = check("--extension", extension, "sidebar", "archive", "options");
  assert.equal(status, 1, output);
  const line = (file, offset) => lines(join(extension, file)) - 3 + offset;
  assert.match(output, /^sidebar: 1 error in \d+ scripts$/m);
  assert.match(output, new RegExp(`sidebar\\.js\\(${line("sidebar.js", 2)},\\d+\\): error TS2769: `));
  assert.match(output, /'all' does not exist in type '\{ windowId\?: number; \}'/);
  assert.match(output, /^archive: 2 errors in \d+ scripts$/m);
  assert.match(output, new RegExp(`archive-page\\.js\\(${line("archive-page.js", 1)},\\d+\\): error TS2769: `));
  assert.match(output, new RegExp(`archive-page\\.js\\(${line("archive-page.js", 2)},\\d+\\): error TS2769: `));
  assert.match(output, /Argument of type 'number' is not assignable to parameter of type 'Empty'/);
  assert.match(output, /^options: 2 errors in \d+ scripts$/m);
  assert.match(
    output,
    new RegExp(
      `action-settings\\.js\\(${line("action-settings.js", 1)},\\d+\\): error TS2345: Argument of type 'number'`,
    ),
  );
  assert.match(
    output,
    new RegExp(`action-settings\\.js\\(${line("action-settings.js", 2)},\\d+\\): error TS2322: Type '"everyone"'`),
  );
});

test("a message or a broadcast that is not declared fails where it is sent, and where it is read", () => {
  const extension = extensionCopy();
  appendFileSync(
    join(extension, "background.js"),
    [
      "browser.runtime.sendMessage(/** @satisfies {Broadcast} */ ({windowClosed: 1}));",
      'browser.runtime.sendMessage(/** @satisfies {Broadcast} */ ({windowClosing: "1"}));',
      "",
    ].join("\n"),
  );
  appendFileSync(
    join(extension, "events.js"),
    [
      'browser.runtime.sendMessage(/** @satisfies {PageMessage} */ ({actionSettings: "set-policy"}));',
      'browser.runtime.sendMessage(/** @satisfies {PageMessage} */ ({approvalScreen: "close"}));',
      "browser.runtime.onMessage.addListener((/** @type {Broadcast} */ message) => message.windowClosed);",
      "",
    ].join("\n"),
  );
  const {status, output} = check("--extension", extension, "background", "events");
  assert.equal(status, 1, output);
  assert.match(output, /^background: 2 errors in \d+ scripts$/m);
  assert.match(output, /^events: 3 errors in \d+ scripts$/m);
  assert.match(output, /background\.js\(\d+,\d+\): error TS2353: .*'windowClosed' does not exist in type/);
  assert.match(output, /background\.js\(\d+,\d+\): error TS2322: Type 'string' is not assignable to type 'number'/);
  assert.match(output, /events\.js\(\d+,\d+\): error TS1360: .* does not satisfy the expected type 'PageMessage'/);
  assert.match(output, /Property 'enabled' is missing in type/);
  assert.match(output, /events\.js\(\d+,\d+\): error TS2322: Type '"close"' is not assignable to type/);
  assert.match(output, /events\.js\(\d+,\d+\): error TS2339: Property 'windowClosed' does not exist on type/);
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
