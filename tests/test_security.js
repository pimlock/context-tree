"use strict";

const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const {readFileSync} = require("node:fs");
const {basename, dirname, join} = require("node:path");
const {test} = require("node:test");

const ROOT = join(__dirname, "..");

test("the signing script runs a locked web-ext, and installs and lints without AMO secrets", () => {
  const script = readFileSync(join(ROOT, "scripts", "sign.sh"), "utf8");
  const commands = script.split("\n").filter(line => !line.startsWith("#"));
  // npx takes the newest release of every package web-ext needs, also one published minutes ago.
  assert.ok(!commands.some(line => /\bnpx\b|\bnpm (install|i|exec|x)\b/.test(line)));
  const secretless = /^env -u WEB_EXT_API_KEY -u WEB_EXT_API_SECRET /;
  const install = commands.filter(line => /\bnpm\b/.test(line));
  assert.equal(install.length, 1);
  assert.match(install[0], secretless);
  assert.match(install[0], / npm --prefix scripts\/web-ext ci --ignore-scripts\b/);
  const runs = commands.filter(line => /"\$web_ext" /.test(line));
  assert.equal(runs.length, 2);
  assert.match(
    runs.find(line => / lint\b/.test(line)),
    secretless,
  );
  assert.doesNotMatch(script, /set -x|echo .*WEB_EXT_API_SECRET/);
});

test("web-ext has one version, in a lockfile with a checksum for each package", () => {
  const read = name => JSON.parse(readFileSync(join(ROOT, "scripts", "web-ext", name), "utf8"));
  const version = read("package.json").devDependencies["web-ext"];
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.doesNotMatch(readFileSync(join(ROOT, "mise.toml"), "utf8"), /npm:web-ext/);
  const {"": root, ...packages} = read("package-lock.json").packages;
  assert.equal(root.devDependencies["web-ext"], version);
  assert.equal(packages["node_modules/web-ext"].version, version);
  for (const [name, {resolved, integrity}] of Object.entries(packages)) {
    assert.match(resolved, /^https:\/\/registry\.npmjs\.org\//, name);
    assert.match(integrity, /^sha512-/, name);
  }
});

test("every lockfile gets updates, and only with releases that are at least 7 days old", () => {
  const files = execFileSync("git", ["ls-files", "*package-lock.json", "*Cargo.lock", "*uv.lock"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const config = readFileSync(join(ROOT, ".github", "dependabot.yml"), "utf8");
  const updates = config.split("  - package-ecosystem: ").slice(1);
  for (const update of updates) assert.match(update, /^ {4}cooldown: \{default-days: 7\}$/m);
  const ages = {
    "package-lock.json": ["npm", ".npmrc", /^min-release-age=7$/m],
    "Cargo.lock": ["cargo", ".cargo/config.toml", /^global-min-publish-age = "7 days"$/m],
    "uv.lock": ["uv", "pyproject.toml", /^exclude-newer = "7 days"$/m],
  };
  for (const file of files.trim().split("\n")) {
    const [ecosystem, settings, age] = ages[basename(file)];
    const folder = dirname(file);
    assert.match(readFileSync(join(ROOT, folder, settings), "utf8"), age, file);
    const update = updates.find(text => text.startsWith(`${ecosystem}\n`));
    const [, list] = /^ {4}director(?:y|ies): \[?([^\]\n]+)\]?$/m.exec(update);
    assert.ok(list.split(", ").includes(folder === "." ? "/" : `/${folder}`), file);
  }
});
