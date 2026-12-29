"use strict";

const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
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

test("the locked web-ext is the release the checks run, and each of its packages has a checksum", () => {
  const read = name => JSON.parse(readFileSync(join(ROOT, "scripts", "web-ext", name), "utf8"));
  const version = read("package.json").devDependencies["web-ext"];
  const [, checked] = /^"npm:web-ext" = "(.+)"$/m.exec(readFileSync(join(ROOT, "mise.toml"), "utf8"));
  assert.equal(version, checked);
  const {"": root, ...packages} = read("package-lock.json").packages;
  assert.equal(root.devDependencies["web-ext"], version);
  assert.equal(packages["node_modules/web-ext"].version, version);
  for (const [name, {resolved, integrity}] of Object.entries(packages)) {
    assert.match(resolved, /^https:\/\/registry\.npmjs\.org\//, name);
    assert.match(integrity, /^sha512-/, name);
  }
});
