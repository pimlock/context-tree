"use strict";

const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {test} = require("node:test");

const release = require("../scripts/release.js");

const ROOT = join(__dirname, "..");
const SHA = "a".repeat(64);
const LINK = "https://github.com/pimlock/context-tree/releases/download/v0.5.0/context_tree-0.5.0.xpi";

test("release versions are plain X.Y.Z integers that Firefox accepts", () => {
  assert.deepEqual(release.parseVersion("1.20.3"), [1, 20, 3]);
  for (const bad of ["1.2", "1.2.3.4", "1.2.3-beta.1", "01.2.3", "v1.2.3", "1.2.x", ""]) {
    assert.throws(() => release.parseVersion(bad), /Invalid release version/, bad);
  }
  assert.equal(release.versionFromTag("v0.5.0"), "0.5.0");
  assert.throws(() => release.versionFromTag("0.5.0"), /vX\.Y\.Z/);
});

test("versions compare numerically, not as strings", () => {
  assert.equal(release.compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(release.compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(release.compareVersions("1.0.0", "1.0.1"), -1);
});

test("a release must be newer than every earlier release tag", () => {
  const tags = ["v0.3.0", "v0.10.0", "v0.4.0", "nightly", "v1.0.0-rc"];
  assert.equal(release.latestReleased(tags), "0.10.0");
  assert.throws(() => release.checkNewer("0.10.0", tags), /must be newer than the last release 0\.10\.0/);
  assert.throws(() => release.checkNewer("0.5.0", tags), /AMO refuses/);
  assert.doesNotThrow(() => release.checkNewer("0.10.1", tags));
  // The tag being released is excluded when verifying it.
  assert.doesNotThrow(() => release.checkNewer("0.10.0", tags, {except: "v0.10.0"}));
  assert.doesNotThrow(() => release.checkNewer("0.1.0", []));
});

test("main keeps the placeholder version and stamping rewrites only that line", () => {
  const text = readFileSync(join(ROOT, "extension", "manifest.json"), "utf8");
  assert.equal(JSON.parse(text).version, release.PLACEHOLDER_VERSION);
  const updated = release.setManifestVersion(text, "9.8.7");
  assert.equal(JSON.parse(updated).version, "9.8.7");
  assert.equal(updated.split("\n").length, text.split("\n").length);
  const changed = updated.split("\n").filter((line, index) => line !== text.split("\n")[index]);
  assert.deepEqual(changed, ['  "version": "9.8.7",']);
  assert.throws(() => release.setManifestVersion(text, "9.8"), /Invalid/);
});

test("signing refuses the placeholder version, and every release job stamps it first", () => {
  const sign = readFileSync(join(ROOT, "scripts", "sign.sh"), "utf8");
  assert.match(sign, /= "0\.0\.0" \]; then/);
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  const stamp = workflow.indexOf('release.js stamp "$TAG"', workflow.indexOf("\n  sign:"));
  assert.ok(stamp > 0 && stamp < workflow.indexOf("AMO_APPROVAL_TIMEOUT=0 scripts/sign.sh"));
  // Only the sign job stamps; the checks job tests the tagged commit, which keeps the placeholder.
  assert.equal(workflow.match(/release\.js stamp/g).length, 1);
});

test("updates.json gains the newest entry first and stays idempotent", () => {
  const before = JSON.stringify({
    addons: {
      "context-tree@pimlock.github.io": {updates: [{version: "0.4.0", update_link: "x", update_hash: "sha256:b"}]},
    },
  });
  const after = release.addUpdate(before, {version: "0.5.0", link: LINK, sha256: SHA});
  const updates = JSON.parse(after).addons["context-tree@pimlock.github.io"].updates;
  assert.deepEqual(updates[0], {version: "0.5.0", update_link: LINK, update_hash: `sha256:${SHA}`});
  assert.equal(updates[1].version, "0.4.0");
  assert.equal(release.addUpdate(after, {version: "0.5.0", link: LINK, sha256: SHA}), after);
  assert.throws(
    () => release.addUpdate(after, {version: "0.5.0", link: LINK, sha256: "c".repeat(64)}),
    /different package/,
  );
  assert.throws(() => release.addUpdate(before, {version: "0.5.0", link: LINK, sha256: "nothex"}), /SHA-256/);
  assert.throws(() => release.addUpdate(before, {version: "0.5.0", link: "http://x", sha256: SHA}), /https/);
  const info = "https://pimlock.github.io/context-tree/release-notes/0.6.0.html";
  const noted = release.addUpdate(after, {version: "0.6.0", link: LINK, sha256: SHA, info});
  const [first, ...older] = JSON.parse(noted).addons["context-tree@pimlock.github.io"].updates;
  assert.equal(first.update_info_url, info);
  assert.deepEqual(older, updates, "older entries stay as they are");
  assert.equal(release.addUpdate(noted, {version: "0.6.0", link: LINK, sha256: SHA, info}), noted);
  const fresh = JSON.parse(release.addUpdate("", {version: "0.5.0", link: LINK, sha256: SHA}));
  assert.equal(fresh.addons["context-tree@pimlock.github.io"].updates.length, 1);
});

test("the release notes are for one version, and a release of another one stops before its tag", () => {
  const text = "# 0.34.0\n\nNothing to do.\n\n## New\n- One\n";
  assert.equal(release.releaseNotes(text, "0.34.0"), "Nothing to do.\n\n## New\n- One");
  assert.throws(() => release.releaseNotes(text, "0.35.0"), /is for 0\.34\.0, not 0\.35\.0/);
  for (const bad of ["", "# 0.34.0\n\n", "Nothing to do.\n", "# Next\n\nNothing to do.\n"]) {
    assert.throws(() => release.releaseNotes(bad), /must start with|Invalid release version/, bad);
  }
  const script = readFileSync(join(ROOT, "scripts", "release.sh"), "utf8");
  const check = script.indexOf('release.js notes "v$version"');
  assert.ok(check > 0 && check < script.indexOf("git tag -a"));
});

test("release-notes.md can be shown by Firefox and by addons.mozilla.org", () => {
  const notes = release.releaseNotes(readFileSync(join(ROOT, "release-notes.md"), "utf8"));
  assert.doesNotThrow(() => release.notesPage(notes, "1.0.0"));
  assert.doesNotThrow(() => release.amoNotes(notes));
});

test("notes become a page for Firefox and Markdown without headings for addons.mozilla.org", () => {
  const notes =
    "Press **Alt+K** & `a <b> **c**`.\n\n## New\n- [Guide](https://example.com/a?b=1)\n- <script>x</script>";
  const page = release.notesPage(notes, "0.34.0");
  const body = page.slice(page.indexOf("<body>\n") + 7, page.indexOf("\n</body>"));
  assert.equal(
    body,
    `<p>Press <strong>Alt+K</strong> &#38; <code>a &#60;b&#62; **c**</code>.</p>
<h2>New</h2>
<ul>
<li><a href="https://example.com/a?b=1">Guide</a></li>
<li>&#60;script&#62;x&#60;/script&#62;</li>
</ul>`,
  );
  assert.match(release.amoNotes(notes), /\n\n\*\*New\*\*\n\n- \[Guide\]/);
  assert.throws(() => release.amoNotes("x".repeat(3000)), /takes 3000/);
  for (const line of ["### Small", "1. One", "  - Nested", "* Star", "> Quote", "| a |", "```"]) {
    assert.throws(() => release.notesPage(line, "0.34.0"), /one line each/, line);
  }
});

test("a release publishes its notes with updates.json, and publishing the docs keeps them", () => {
  const read = file => readFileSync(join(ROOT, ".github", "workflows", file), "utf8");
  const workflow = read("release.yml");
  const check = workflow.indexOf('release.js notes "$TAG"');
  assert.ok(check > 0 && check < workflow.indexOf("\n  sign:"), "missing notes stop the release before it is signed");
  assert.match(workflow, /--notes-file notes\.md --generate-notes/);
  assert.match(workflow, /git -C pages add updates\.json release-notes\n/);
  assert.match(read("docs.yml"), /! -name release-notes \\\n/);
});

test("the manifest keeps its update_url so signed builds keep updating", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "extension", "manifest.json"), "utf8"));
  assert.equal(
    manifest.browser_specific_settings.gecko.update_url,
    "https://pimlock.github.io/context-tree/updates.json",
  );
});

test("the add-on takes the docs address from the manifest's homepage_url alone", () => {
  const read = file => readFileSync(join(ROOT, file), "utf8");
  const {homepage_url: home} = JSON.parse(read("extension/manifest.json"));
  assert.equal(home, /^homepage = "(.+)"$/m.exec(read("native-rs/Cargo.toml"))[1]);
  // The API schema has its own ID, and Settings shows the install script's address (tests/test_host_commands.js).
  const others = readdirSync(join(ROOT, "extension"))
    .filter(file => /\.(js|html)$/.test(file) && !["api-schema.js", "host-commands.js"].includes(file))
    .filter(file => read(`extension/${file}`).includes(home));
  assert.deepEqual(others, []);
});

test("a listed build differs from the signed one only in update_url, which AMO refuses", () => {
  const text = readFileSync(join(ROOT, "extension", "manifest.json"), "utf8");
  const listed = release.listedManifest(text);
  const removed = text.split("\n").filter(line => !listed.split("\n").includes(line));
  assert.equal(removed.length, 1);
  assert.match(removed[0], /^ {6}"update_url": /);
  assert.equal(listed.split("\n").length, text.split("\n").length - 1);
  const {gecko} = JSON.parse(listed).browser_specific_settings;
  assert.equal(
    gecko.id,
    "context-tree@pimlock.github.io",
    "the same add-on, so storage and the native host carry over",
  );
  // Without one there is nothing to remove, which means the manifest changed shape.
  assert.throws(() => release.listedManifest(listed), /Could not remove update_url/);
});

test("the listed manifest is printed with the tag's version, and the checkout stays as it is", () => {
  const manifest = join(ROOT, "extension", "manifest.json");
  const before = readFileSync(manifest, "utf8");
  const run = (...args) =>
    execFileSync(process.execPath, [join(ROOT, "scripts", "release.js"), "listed-manifest", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  assert.equal(JSON.parse(run("v9.8.7")).version, "9.8.7");
  assert.equal(run(), release.listedManifest(before));
  assert.throws(() => run("9.8.7"));
  assert.equal(readFileSync(manifest, "utf8"), before);
});

test("nothing in the release path makes or uploads a listed build", () => {
  const sign = readFileSync(join(ROOT, "scripts", "sign.sh"), "utf8");
  assert.match(sign, /--channel unlisted/);
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  for (const text of [sign, workflow]) assert.doesNotMatch(text, /build-listed|listed-manifest|--channel listed/);
  const build = readFileSync(join(ROOT, "scripts", "build-listed.sh"), "utf8");
  assert.doesNotMatch(build, /web-ext sign|WEB_EXT_API|lint .*--self-hosted/);
});

test("the release workflow keeps AMO secrets and write access in separate jobs", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  const jobs = {};
  let current = null;
  for (const line of workflow.slice(workflow.indexOf("\njobs:\n")).split("\n")) {
    const match = /^ {2}([a-z-]+):$/.exec(line);
    if (match) current = match[1];
    else if (/^\S/.test(line)) current = null;
    if (current) jobs[current] = `${jobs[current] ?? ""}${line}\n`;
  }
  assert.deepEqual(Object.keys(jobs), ["checks", "sign", "publish", "bridge"]);
  // The binary and the cask follow the published extension, also when a later collect_only run publishes it.
  assert.match(jobs.bridge, /needs: publish\n/);
  assert.match(jobs.bridge, /if: always\(\) && needs\.publish\.result == 'success'/);
  const goreleaser = readFileSync(join(ROOT, "native-rs", ".goreleaser.yaml"), "utf8");
  assert.match(goreleaser, /^ {2}replace_existing_artifacts: true$/m, "a manual re-run replaces the binaries");
  // A newer tag can exist by the time AMO has approved this one, and its binary is still needed.
  assert.match(jobs.bridge, /release\.js tag-version "\$TAG"/);
  assert.doesNotMatch(jobs.bridge, /verify-tag/);
  assert.match(jobs.bridge, /concurrency:\n {6}group: release-binary\n {6}queue: max\n/);
  // The binary release holds the tap and Apple signing secrets, never AMO's.
  assert.match(jobs.bridge, /environment: release/);
  assert.doesNotMatch(jobs.bridge, /AMO_/);
  assert.doesNotMatch(jobs.sign, /HOMEBREW_TAP_TOKEN|MACOS_/);
  assert.match(workflow, /^permissions:\n {2}contents: read$/m);
  assert.match(jobs.sign, /environment: release/);
  assert.match(jobs.sign, /contents: read/);
  assert.doesNotMatch(jobs.sign, /write/);
  // Upload without waiting inside web-ext; amo.js waits, so a review hold ends the run cleanly.
  assert.match(jobs.sign, /AMO_APPROVAL_TIMEOUT=0 scripts\/sign\.sh/);
  assert.match(jobs.sign, /amo\.js collect "\$version" "\$out" --wait 600/);
  // Only an approved, downloaded file is published.
  assert.match(jobs.publish, /if: always\(\) && needs\.sign\.outputs\.status == 'public'/);
  assert.match(jobs.checks, /if: github\.ref_type == 'tag' && !inputs\.collect_only/);
  assert.match(jobs.sign, /never uploaded to AMO/);
  for (const name of ["checks", "publish"]) assert.doesNotMatch(jobs[name], /secrets\./, name);
  assert.match(jobs.publish, /contents: write/);
  // Third-party code in the release jobs is pinned to a commit.
  for (const use of workflow.match(/uses: \S+/g)) assert.match(use, /@[0-9a-f]{40}$/, use);
  assert.doesNotMatch(workflow, /set -x/);
});

test("no file uses the repository's old name, whose links do not reach this repository", () => {
  const files = execFileSync("git", ["grep", "-lIF", "firefox-context-tree"], {cwd: ROOT, encoding: "utf8"});
  assert.deepEqual(files.trim().split("\n"), ["CONTRIBUTING.md", "tests/test_release.js"]);
});

test("versions that wait for AMO are collected one at a time, and take turns", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "collect.yml"), "utf8");
  const [, block] = /- name: Find and dispatch\n {8}run: \|\n([\s\S]*)$/.exec(workflow);
  const folder = mkdtempSync(join(tmpdir(), "collect-"));
  const gh = `#!/bin/sh
case "$1 $2" in
  "release list") echo v1.0.0 ;;
  "run list") case "$6" in v1.1.0) echo "$FIRST" ;; *) echo "$SECOND" ;; esac ;;
  "workflow run") echo "START $5" ;;
  *) printf 'v1.2.0\\nv1.1.0\\nv1.0.0\\n' ;;
esac
`;
  writeFileSync(join(folder, "gh"), gh, {mode: 0o755});
  const env = {...process.env, PATH: `${folder}:${process.env.PATH}`, GITHUB_STEP_SUMMARY: "/dev/null"};
  // The last Release run of each of the two tags -> the tags that a check starts.
  const started = (first, second) =>
    execFileSync("bash", ["-e", "-c", block.replace(/^ {10}/gm, "")], {
      cwd: ROOT,
      encoding: "utf8",
      env: {...env, FIRST: first, SECOND: second},
    })
      .split("\n")
      .flatMap(line => (line.startsWith("START ") ? [line.slice(6)] : []));
  const at = hour => `2027-01-01T0${hour}:00:00Z`;
  const waited = hour => `completed ${at(hour)} success`;
  assert.deepEqual(started(waited(1), waited(2)), ["v1.1.0"]);
  assert.deepEqual(started(waited(3), waited(2)), ["v1.2.0"], "one in a long review does not hold up the next");
  assert.deepEqual(started(waited(3), waited(4)), ["v1.1.0"], "and has its turn again");
  assert.deepEqual(started(`in_progress ${at(3)} `, waited(2)), [], "nothing starts beside a running one");
  assert.deepEqual(
    started(`completed ${at(1)} failure`, waited(2)),
    ["v1.2.0"],
    "a rejected one does not hold up the next",
  );
  assert.deepEqual(started("", waited(2)), ["v1.2.0"]);
  assert.deepEqual(started("", `completed ${at(1)} failure`), []);
  rmSync(folder, {recursive: true});
});

test("the next version follows Conventional Commits since the last release", () => {
  assert.equal(release.bumpFromCommits(["fix: a", "chore: b", "Merge things (#3)"], "1.2.3"), "patch");
  assert.equal(release.bumpFromCommits(["fix: a", "feat(sidebar): b"], "1.2.3"), "minor");
  assert.equal(release.bumpFromCommits(["feat: a", "refactor!: drop v1 API"], "1.2.3"), "major");
  assert.equal(release.bumpFromCommits(["fix: a\n\nBREAKING CHANGE: new socket path"], "1.2.3"), "major");
  // Before 1.0.0, breaking changes bump the minor version.
  assert.equal(release.bumpFromCommits(["feat(api)!: rename methods"], "0.4.0"), "minor");
  // "feat" only counts in the subject line.
  assert.equal(release.bumpFromCommits(["fix: a\n\nfeat: mentioned in the body"], "1.2.3"), "patch");
  assert.equal(release.nextVersion("0.4.0", "patch"), "0.4.1");
  assert.equal(release.nextVersion("0.4.7", "minor"), "0.5.0");
  assert.equal(release.nextVersion("0.4.7", "major"), "1.0.0");
  assert.throws(() => release.nextVersion("0.4.7", "huge"), /Unknown bump/);
});

test("the tag workflow runs only on main, pushes only a tag, and dispatches the release with minimal permissions", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "tag.yml"), "utf8");
  assert.match(workflow, /^ {2}workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^ {2}(push|schedule|pull_request)/m);
  assert.match(workflow, /^permissions:\n {2}contents: read$/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /contents: write\n(\s+#.*\n)*\s+actions: write/);
  assert.doesNotMatch(workflow, /secrets\.|environment:/);
  assert.match(workflow, /scripts\/release\.sh "\$version" --push/);
  assert.match(workflow, /gh workflow run release\.yml --ref "v\$VERSION"/);
  for (const use of workflow.match(/uses: \S+/g)) assert.match(use, /@[0-9a-f]{40}$/, use);
  const script = readFileSync(join(ROOT, "scripts", "release.sh"), "utf8");
  assert.doesNotMatch(script, /git (commit|add)\b/);
  const pushes = script.split("\n").filter(line => /^\s*git push/.test(line));
  assert.deepEqual(
    pushes.map(line => line.trim()),
    ['git push origin "refs/tags/v$version"'],
  );
});

test("only tags newer than the latest GitHub Release await collection", () => {
  const tags = ["v0.4.0", "v0.5.0", "v0.6.0", "v0.7.0", "v0.6.1", "nightly"];
  assert.deepEqual(release.unreleasedTags(tags, ["v0.4.0", "v0.6.0"]), ["v0.6.1", "v0.7.0"]);
  assert.deepEqual(release.unreleasedTags(tags, ["v0.7.0"]), []);
  assert.deepEqual(release.unreleasedTags(["v0.1.0"], []), ["v0.1.0"]);
});

test("the collect workflow re-runs Release on held tags without touching AMO secrets", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "collect.yml"), "utf8");
  assert.match(workflow, /^ {2}schedule:\n {4}- cron: "[^"]+"$/m);
  assert.match(workflow, /^ {2}workflow_dispatch:/m);
  assert.match(workflow, /^permissions:\n {2}contents: read$/m);
  assert.doesNotMatch(workflow, /secrets\.|environment:|contents: write/);
  assert.match(workflow, /actions: write/);
  assert.match(workflow, /node scripts\/release\.js unreleased-tags/);
  assert.equal(workflow.match(/gh workflow run release\.yml --ref "\$tag" -f collect_only=true/g).length, 1);
  for (const use of workflow.match(/uses: \S+/g)) assert.match(use, /@[0-9a-f]{40}$/, use);
});

test("macOS builds leave header room for the release signature", () => {
  const goreleaser = readFileSync(join(ROOT, "native-rs", ".goreleaser.yaml"), "utf8");
  const cargo = readFileSync(join(ROOT, "native-rs", ".cargo", "config.toml"), "utf8");
  for (const target of goreleaser.match(/^ {6}- (\S+-apple-darwin)$/gm).map(line => line.trim().slice(2))) {
    const section = cargo.split(`[target.${target}]`)[1]?.split("\n[")[0] ?? "";
    assert.match(section, /link-arg=-Wl,-headerpad_max_install_names/, `${target} links with header padding`);
  }
});
