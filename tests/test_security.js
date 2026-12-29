"use strict";

const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {test} = require("node:test");

const ROOT = join(__dirname, "..");

test("the signing script runs a locked web-ext, and installs and lints without AMO secrets", () => {
  const script = readFileSync(join(ROOT, "scripts", "sign.sh"), "utf8");
  const commands = script.split("\n").filter(line => !line.startsWith("#"));
  // npx takes the newest release of every package web-ext needs, also one published minutes ago.
  assert.ok(!commands.some(line => /\bnpx\b|\bnpm (--prefix \S+ )?(install|i|exec|x)\b/.test(line)));
  const secretless = /^env -u WEB_EXT_API_KEY -u WEB_EXT_API_SECRET /;
  const install = commands.filter(line => /\bnpm\b/.test(line));
  assert.equal(install.length, 1);
  assert.match(install[0], secretless);
  assert.match(install[0], / npm --prefix scripts\/web-ext ci --ignore-scripts\b/);
  assert.ok(commands.includes("web_ext=scripts/web-ext/node_modules/.bin/web-ext"));
  const runs = commands.filter(line => /"\$web_ext" /.test(line));
  assert.equal(runs.length, 2);
  assert.match(
    runs.find(line => / lint\b/.test(line)),
    secretless,
  );
  assert.doesNotMatch(script, /set -x|echo .*WEB_EXT_API_SECRET/);
});

test("the checks and the store build install web-ext from its lockfile", () => {
  for (const name of ["test.sh", "build-listed.sh"]) {
    const script = readFileSync(join(ROOT, "scripts", name), "utf8");
    assert.match(script, /^ *npm --prefix scripts\/web-ext ci --ignore-scripts /m, name);
    assert.doesNotMatch(script, /\bnpx\b|\bnpm (--prefix \S+ )?(install|i|exec|x)\b/, name);
  }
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

test("dependency updates do not skip the tests, and wait until a release is 7 days old", () => {
  const renovate = JSON.parse(readFileSync(join(ROOT, "renovate.json"), "utf8"));
  assert.equal(renovate.minimumReleaseAge, "7 days");
  assert.equal(renovate.internalChecksFilter, "strict");
  for (const rule of renovate.packageRules) assert.ok(!("minimumReleaseAge" in rule), rule.groupName);
  // config:recommended ignores each folder named tests, and two lockfiles are in one.
  assert.deepEqual(renovate.ignorePaths, ["**/node_modules/**"]);
  // Renovate gives npm the date itself, unless .npmrc sets an age, which the npm of the pinned Node.js ignores.
  const npmrc = execFileSync("git", ["ls-files", "*.npmrc"], {cwd: ROOT, encoding: "utf8"});
  assert.equal(npmrc, "");
  // For the packages that a dependency brings in: Renovate gives npm and Cargo the age, and uv reads it in pyproject.toml.
  // The setting in native-rs is for updates by hand, as Renovate does not run Cargo in that folder.
  assert.equal(renovate.minimumReleaseAgePackageManagerSync, true);
  assert.match(
    readFileSync(join(ROOT, "native-rs", ".cargo", "config.toml"), "utf8"),
    /^global-min-publish-age = "7 days"$/m,
  );
  assert.match(readFileSync(join(ROOT, "pyproject.toml"), "utf8"), /^exclude-newer = "7 days"$/m);
});
