#!/usr/bin/env node
// Type-checks the extension's plain scripts with TypeScript (allowJs, checkJs, noEmit). Nothing is built: the browser
// loads the same files as before.
//
// The extension has no modules. Scripts that load together share one global scope, so each place that loads scripts
// is a TypeScript project of its own, made here from what the browser reads: `background.scripts` in manifest.json,
// and the script tags of each HTML page. A name that a page's script uses and no script of that page declares is an
// error there, also when the background declares it. The Chrome build swaps a few files (chrome/*.js), so every
// project with such a file is checked a second time with Chrome's. The scripts that only the Chrome build has
// (compat.js, session-copy.js) call Chrome's own API and are not checked.
//
// Declarations are in types/, outside extension/, so nothing new ships: types/*.d.ts for every project, and
// types/<project>/*.d.ts for one.
//
// TypeScript and the types of Firefox's API are in package.json here, locked. The first run installs them, and so
// does the first one after package-lock.json changed.
//
//   node scripts/typecheck/check.mjs                  # every project
//   node scripts/typecheck/check.mjs sidebar tabs     # only these
//   node scripts/typecheck/check.mjs --list           # the projects and their files
//   node scripts/typecheck/check.mjs --extension DIR  # another copy of extension/ (tests/typecheck uses it)
import {spawn, spawnSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {basename, dirname, join, relative, resolve} from "node:path";
import {fileURLToPath} from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const typesDir = join(here, "types");
const chromeDir = join(root, "chrome");
const tsc = join(here, "node_modules", ".bin", "tsc");

const compilerOptions = {
  allowJs: true,
  checkJs: true,
  noEmit: true,
  strict: false,
  target: "esnext",
  lib: ["esnext", "dom", "dom.iterable"],
  // Only the packages that types/ names: none is picked up because it happens to be installed.
  types: [],
  // The declarations in types/ are checked as well, so a name with a typo there is an error and not `any`.
  skipLibCheck: false,
  // TypeScript takes node_modules/@typescript/lib-dom for its own DOM types: see ownDomTypes.
  libReplacement: true,
};

// Installs what package-lock.json names, unless that is what is installed. Returns TypeScript's version.
function installed() {
  const lock = readFileSync(join(here, "package-lock.json"), "utf8");
  const stamp = join(here, "node_modules", ".installed-lock.json");
  if (!existsSync(stamp) || readFileSync(stamp, "utf8") !== lock) {
    const args = ["ci", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund", "--loglevel", "error"];
    const {status, error} = spawnSync("npm", args, {cwd: here, stdio: ["ignore", "ignore", "inherit"]});
    if (status !== 0) throw new Error(`npm ci failed in scripts/typecheck${error ? `: ${error.message}` : ""}`);
    writeFileSync(stamp, lock);
  }
  return JSON.parse(readFileSync(join(here, "node_modules", "typescript", "package.json"), "utf8")).version;
}

// Globals of the DOM types that a page's script declares itself: contexts.js has `const status`. A browser lets a
// script's own `const` stand in front of `window.status`, and TypeScript calls it a redeclaration. Without the DOM's
// declaration, a script that reads the name and has not declared it fails the check, as it should.
const OWN_GLOBALS = ["status"];

// TypeScript's DOM types without those globals, as a package where it looks for a replacement.
function ownDomTypes(work) {
  const lib = join(here, "node_modules", "@typescript", `typescript-${process.platform}-${process.arch}`, "lib");
  let types = readFileSync(join(lib, "lib.dom.d.ts"), "utf8");
  for (const name of OWN_GLOBALS) {
    const declaration = new RegExp(`^declare var ${name}: .*;$`, "m");
    if (!declaration.test(types)) throw new Error(`TypeScript's DOM types declare no global ${name} any more`);
    types = types.replace(declaration, "");
  }
  const dir = join(work, "node_modules", "@typescript", "lib-dom");
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, "index.d.ts"), types);
  writeFileSync(join(dir, "package.json"), JSON.stringify({name: "@typescript/lib-dom", types: "index.d.ts"}));
}

// The scripts of a page, in the order of its script tags.
export function pageScripts(html) {
  return [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(match => match[1]);
}

// Declares the element behind each ID in a page's markup, by its tag, so that `$("name").value` is checked against
// the element that the page has. Other IDs, such as those of elements that a script creates, stay HTMLElement.
export function pageElements(html) {
  const ids = new Map();
  for (const [, tag, id] of html.matchAll(/<([a-zA-Z][\w-]*)\b(?:[^<>"']|"[^"]*"|'[^']*')*?\sid="([^"]*)"/g)) {
    if (!ids.has(id)) ids.set(id, tag.toLowerCase());
  }
  return [
    "// Made by scripts/typecheck/check.mjs from the page's markup.",
    "interface PageElements {",
    ...[...ids].map(([id, tag]) => `  ${JSON.stringify(id)}: ElementOfTag<${JSON.stringify(tag)}>;`),
    "}",
    "",
  ].join("\n");
}

// The files of the Chrome build that take the place of one in extension/ (chrome/build.mjs copies them over it).
function chromeFiles(extensionDir) {
  return readdirSync(chromeDir).filter(file => file.endsWith(".js") && existsSync(join(extensionDir, file)));
}

// One project for each place that loads scripts: {name, page, files}, with absolute paths in load order. `types`
// names its folder in types/. Those of the Chrome build come after the others, as `chrome-<name>`.
export function projects(extensionDir) {
  const manifest = JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8"));
  const found = [{name: "background", scripts: manifest.background.scripts}];
  for (const page of readdirSync(extensionDir).sort()) {
    if (!page.endsWith(".html")) continue;
    const scripts = pageScripts(readFileSync(join(extensionDir, page), "utf8"));
    if (scripts.length) found.push({name: basename(page, ".html"), page: join(extensionDir, page), scripts});
  }
  const swapped = chromeFiles(extensionDir);
  const firefox = found.map(({scripts, ...project}) => ({
    ...project,
    types: project.name,
    files: scripts.map(file => join(extensionDir, file)),
  }));
  const chrome = found
    .filter(({scripts}) => scripts.some(file => swapped.includes(file)))
    .map(({name, scripts, ...project}) => ({
      ...project,
      name: `chrome-${name}`,
      types: name,
      files: scripts.map(file => join(swapped.includes(file) ? chromeDir : extensionDir, file)),
    }));
  return [...firefox, ...chrome];
}

// A comment that TypeScript obeys starts with the directive: after `//`, after `/*` or `/**`, or on the last line of a
// longer block comment. This also finds one on any other line of a block comment, which TypeScript ignores.
const DIRECTIVE = /(?:\/\/+|\/\*+|^[\s*]*)\s*@ts-(nocheck|ignore|expect-error)\b(.*)$/;

// The rules for the comments that turn the check off. Returns the problems, and counts every @ts-expect-error.
export function directiveProblems(files, shown = file => file) {
  const problems = [];
  let expected = 0;
  for (const file of files) {
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, index) => {
        const [, directive, rest = ""] = DIRECTIVE.exec(line) ?? [];
        if (!directive) return;
        const reason = rest.replace(/\*\/.*$/, "").trim();
        const where = `${shown(file)}(${index + 1})`;
        if (directive !== "expect-error") problems.push(`${where}: @ts-${directive} is not allowed`);
        else if (reason.length < 10) problems.push(`${where}: @ts-expect-error needs its reason on the same line`);
        else expected++;
      });
  }
  return {problems, expected};
}

function declarations(name) {
  const list = dir =>
    (existsSync(dir) ? readdirSync(dir).sort() : [])
      .filter(file => file.endsWith(".d.ts"))
      .map(file => join(dir, file));
  return [...list(typesDir), ...list(join(typesDir, name))];
}

function run(command, args) {
  return new Promise(done => {
    const child = spawn(command, args, {cwd: root, stdio: ["ignore", "pipe", "pipe"]});
    let output = "";
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    child.on("error", error => done({status: 127, output: String(error)}));
    child.on("close", status => done({status, output}));
  });
}

async function main(argv) {
  const started = performance.now();
  let extensionDir = join(root, "extension");
  let list = false;
  const only = [];
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--extension") extensionDir = resolve(argv[++index]);
    else if (argv[index] === "--list") list = true;
    else if (argv[index].startsWith("-")) throw new Error(`Unknown option: ${argv[index]}`);
    else only.push(argv[index]);
  }
  const all = projects(extensionDir);
  const unknown = only.filter(name => !all.some(project => project.name === name));
  if (unknown.length) {
    throw new Error(`Unknown project: ${unknown.join(", ")} (there are ${all.map(({name}) => name).join(", ")})`);
  }
  const chosen = only.length ? all.filter(project => only.includes(project.name)) : all;
  const shown = file => relative(root, file);

  if (list) {
    for (const {name, files} of chosen) console.log(`${name}: ${files.map(shown).join(" ")}`);
    return 0;
  }
  const version = installed();

  // A script that nothing loads would go unchecked without anyone noticing.
  const loaded = new Set(all.flatMap(project => project.files));
  const unloaded = readdirSync(extensionDir)
    .filter(file => file.endsWith(".js") && !loaded.has(join(extensionDir, file)))
    .map(file => shown(join(extensionDir, file)));
  if (unloaded.length) {
    console.error(`No page and no background list loads ${unloaded.join(", ")}, so nothing checks it.`);
    return 1;
  }
  const {problems, expected} = directiveProblems([...new Set(chosen.flatMap(project => project.files))], shown);

  const work = mkdtempSync(join(tmpdir(), "ct-typecheck-"));
  try {
    ownDomTypes(work);
    const results = await Promise.all(
      chosen.map(async ({name, types, page, files}) => {
        const dir = join(work, name);
        mkdirSync(dir);
        const elements = join(dir, "page-elements.d.ts");
        writeFileSync(elements, pageElements(page ? readFileSync(page, "utf8") : ""));
        const config = {compilerOptions, files: [...declarations(types), elements, ...files]};
        writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(config, null, 2));
        return {name, files, ...(await run(tsc, ["--project", dir, "--pretty", "false"]))};
      }),
    );
    let failed = problems.length;
    for (const problem of problems) console.log(problem);
    for (const {name, files, status, output} of results) {
      if (status === 0) continue;
      failed++;
      const lines = output.split("\n").filter(Boolean);
      const errors = lines.filter(line => /: error TS\d+: /.test(line)).length;
      console.log(`${name}: ${errors} ${errors === 1 ? "error" : "errors"} in ${files.length} scripts`);
      for (const line of lines) console.log(`  ${line}`);
    }
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    const scripts = new Set(chosen.flatMap(project => project.files)).size;
    const count = `${chosen.length} ${chosen.length === 1 ? "project" : "projects"}`;
    const summary = `${count} (${chosen.map(({name}) => name).join(", ")}), ${scripts} scripts, ${expected} @ts-expect-error, TypeScript ${version}, ${seconds} s`;
    console.log(failed ? `Type check failed: ${summary}` : `Type check passed: ${summary}`);
    return failed ? 1 : 0;
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    status => process.exit(status),
    error => {
      console.error(error.message);
      process.exit(2);
    },
  );
}
