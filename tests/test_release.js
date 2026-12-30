"use strict";

const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const {cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {test} = require("node:test");

const release = require("../scripts/release.js");

const ROOT = join(__dirname, "..");
const SHA = "a".repeat(64);
const LINK = "https://github.com/pimlock/context-tree/releases/download/v0.5.0/context_tree-0.5.0.xpi";

test("release versions are plain X.Y.Z integers that Firefox accepts", () => {
  assert.deepEqual(release.parseVersion("1.20.3"), [1, 20, 3, 0]);
  assert.deepEqual(release.parseVersion("1.20.3.4"), [1, 20, 3, 4]);
  for (const bad of ["1.2", "1.2.3.0", "1.2.3.4.5", "1.2.3-beta.1", "01.2.3", "v1.2.3", "1.2.x", ""]) {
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

test("a preview is above the stable version it follows, and below every later one", () => {
  assert.equal(release.compareVersions("0.35.0.1", "0.35.0"), 1);
  assert.equal(release.compareVersions("0.35.0.10", "0.35.0.9"), 1);
  assert.equal(release.compareVersions("0.35.0.10", "0.35.1"), -1);
  assert.deepEqual(["0.35.0", "0.35.0.1"].map(release.isPreview), [false, true]);
  assert.equal(release.nextPreview(["v0.34.0.3", "v0.35.0"]), "0.35.0.1");
  assert.equal(release.nextPreview(["v0.35.0", "v0.35.0.9", "v0.35.0.10"]), "0.35.0.11");
});

test("only a preview from after the last stable version can be promoted", () => {
  const tags = ["v0.35.0", "v0.35.0.2", "v0.36.0"];
  assert.doesNotThrow(() => release.checkPromotion("0.36.0.1", tags));
  assert.throws(() => release.checkPromotion("0.35.0.2", tags), /older than the last stable version 0\.36\.0/);
  assert.throws(() => release.checkPromotion("0.36.0", tags), /not a preview/);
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
  assert.throws(() => release.checkNewer("0.35.0.1", ["v0.36.0"]), /newer than the last release 0\.36\.0/);
  assert.throws(() => release.checkNewer("0.35.0.1", ["v0.35.0.2"]), /newer than the last release 0\.35\.0\.2/);
  // A failed release can be run again after a preview of the next version is tagged.
  assert.doesNotThrow(() => release.checkNewer("0.36.0", ["v0.35.0", "v0.36.0", "v0.36.0.1"], {except: "v0.36.0"}));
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

test("only a preview gets an update_url, of an address where no other version looks", () => {
  const text = readFileSync(join(ROOT, "extension", "manifest.json"), "utf8");
  const preview = release.previewManifest(text);
  const added = preview.split("\n").filter(line => !text.split("\n").includes(line));
  assert.deepEqual(added, ['      "update_url": "https://pimlock.github.io/context-tree/updates-preview.json",']);
  assert.equal(release.previewManifest(preview), preview, "also for a second preview in one checkout");
  const {update_url: _, ...gecko} = JSON.parse(preview).browser_specific_settings.gecko;
  assert.deepEqual(gecko, JSON.parse(text).browser_specific_settings.gecko);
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

test("a preview has the notes of the next stable version, and says what it is", () => {
  const text = "# 0.36.0\n\n## New\n- One\n";
  assert.equal(
    release.releaseNotes(text, "0.35.0.2"),
    "This is a preview of 0.36.0, which can still change.\n\n## New\n- One",
  );
  assert.throws(() => release.releaseNotes(text, "0.36.0.1"), /still for 0\.36\.0, which is out/);
  assert.throws(() => release.releaseNotes("# 0.35.0.2\n\nOne\n"), /must be for a stable version/);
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
  assert.match(workflow, /git -C pages add "\$updates" release-notes\n/);
  for (const kept of ["updates.json", "updates-preview.json", "release-notes"]) {
    assert.ok(read("docs.yml").includes(`! -name ${kept} \\\n`), kept);
  }
});

test("the manifest has no update_url, so Firefox updates the add-on from addons.mozilla.org", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "extension", "manifest.json"), "utf8"));
  const {gecko} = manifest.browser_specific_settings;
  assert.equal(gecko.update_url, undefined);
  assert.equal(
    gecko.id,
    "context-tree@pimlock.github.io",
    "the same add-on, so storage and the native host carry over",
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

test("a release goes to the store with its release notes and the notes for the reviewer", () => {
  const sign = readFileSync(join(ROOT, "scripts", "sign.sh"), "utf8");
  assert.match(sign, /--channel listed --amo-metadata "\$metadata"/);
  assert.doesNotMatch(sign, /upload-source-code/);
  const reviewer = readFileSync(join(ROOT, "scripts", "reviewer-notes.txt"), "utf8");
  const {version} = release.amoMetadata("Nothing to do.\n\n## New\n- One", reviewer);
  assert.deepEqual(version.release_notes, {"en-US": "Nothing to do.\n\n**New**\n\n- One\n"});
  assert.equal(version.approval_notes, reviewer.trim());
  assert.deepEqual(version.compatibility, ["firefox"]);
  // What addons.mozilla.org takes. A form there counts each line break as two characters.
  assert.ok(reviewer.trim().replaceAll("\n", "\r\n").length <= 3000);
});

test("no file of the package is generated, so addons.mozilla.org needs no source code with it", () => {
  const files = execFileSync("git", ["ls-files", "extension"], {cwd: ROOT, encoding: "utf8"}).trim().split("\n");
  const generated = files.filter(file =>
    /generated (from|by)|do not edit/i.test(readFileSync(join(ROOT, file), "utf8")),
  );
  assert.deepEqual(generated, []);
});

test("releases go on after the versions that were uploaded to the store by hand", () => {
  const run = (...args) =>
    execFileSync(process.execPath, [join(ROOT, "scripts", "release.js"), ...args], {encoding: "utf8", stdio: "pipe"});
  assert.throws(() => run("verify-tag", "v0.34.101"), /must be newer than the last release/);
  const next = run("next-version", "patch").trim();
  assert.equal(release.compareVersions(next, "0.34.101"), 1);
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
  assert.match(jobs.bridge, /needs: \[sign, publish\]\n/);
  assert.match(
    jobs.bridge,
    /if: always\(\) && needs\.publish\.result == 'success' && needs\.sign\.outputs\.channel == 'stable'/,
  );
  // install.sh, the Alfred guide and the install page use GitHub's latest release.
  assert.match(jobs.publish, /"\$CHANNEL" = preview \]; then\n.*--prerelease --latest=false\)/);
  assert.match(jobs.publish, /"\$CHANNEL" = preview \]; then\n\s+updates=updates-preview\.json/);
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
  assert.match(workflow, /set -o pipefail\n/, "a failed release.sh ends the job");
  assert.match(workflow, /scripts\/release\.sh "\$BUMP" \$\{FROM:\+--from "\$FROM"\} --push/);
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

test("a stable version that waits for its review is still collected after a newer preview is out", () => {
  const released = ["v0.35.0", "v0.36.0.1"];
  assert.deepEqual(release.unreleasedTags(["v0.35.0", "v0.36.0", "v0.36.0.1", "v0.36.0.2"], released), [
    "v0.36.0",
    "v0.36.0.2",
  ]);
  assert.deepEqual(release.unreleasedTags(["v0.35.0.1"], ["v0.36.0"]), [], "a preview that is no longer ahead");
});

test("GitHub lists the changes since the last published version, for a stable one since the last stable one", () => {
  const RELEASED = "v1.0.0\nv1.0.0.1\nv1.0.0.2\nv1.1.0";
  const previous = tag =>
    execFileSync(process.execPath, [join(ROOT, "scripts", "release.js"), "previous-tag", tag], {
      encoding: "utf8",
      env: {...process.env, RELEASED},
    }).trim();
  assert.deepEqual(["v1.0.0", "v1.0.0.2", "v1.1.0", "v1.1.0.1"].map(previous), ["", "v1.0.0.1", "v1.0.0", "v1.1.0"]);
  assert.equal(previous("v1.1.2"), "v1.1.0", "Mozilla rejected 1.1.1");
});

test("release.sh tags previews and promotes one by tagging its commit", () => {
  const folder = mkdtempSync(join(tmpdir(), "release-"));
  const work = join(folder, "work");
  const env = {...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1"};
  for (const role of ["AUTHOR", "COMMITTER"]) {
    Object.assign(env, {[`GIT_${role}_NAME`]: "Test", [`GIT_${role}_EMAIL`]: "test@example.com"});
  }
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
  const run = (command, ...args) =>
    execFileSync(command, args, {cwd: work, encoding: "utf8", env, stdio: "pipe"}).trim();
  const git = (...args) => run("git", ...args);
  const commit = (message, notes) => {
    writeFileSync(join(work, "release-notes.md"), `# ${notes}\n\n- ${message}\n`);
    git("add", "-A");
    git("commit", "-qm", message);
    git("push", "-q", "origin", "main");
  };
  const release = (...args) => run("bash", "scripts/release.sh", ...args);
  const at = ref => git("rev-parse", `${ref}^{commit}`);
  try {
    execFileSync("git", ["init", "-q", "--bare", join(folder, "origin")], {env});
    mkdirSync(join(work, "scripts"), {recursive: true});
    for (const file of ["release.js", "release.sh"]) cpSync(join(ROOT, "scripts", file), join(work, "scripts", file));
    git("init", "-q", "-b", "main");
    git("remote", "add", "origin", join(folder, "origin"));
    commit("feat: one", "1.0.0");
    release("1.0.0", "--push");
    assert.throws(() => release("preview"), /No commits since v1\.0\.0/);
    commit("fix: old notes", "1.0.0");
    assert.throws(() => release("preview"), /still for 1\.0\.0/);
    commit("feat: two", "1.1.0");
    assert.match(release("preview", "--push"), /^Releasing 1\.0\.0\.1$/m);
    commit("fix: three", "1.1.0");
    assert.match(release("preview", "--push"), /^Releasing 1\.0\.0\.2$/m);
    commit("feat!: not in a preview yet", "2.0.0");

    assert.throws(() => release("preview", "--from", "v1.0.0.2"), /only for a stable version/);
    assert.throws(() => release("auto", "--from", "v1.0.0.7"), /There is no tag v1\.0\.0\.7/);
    git("checkout", "-q", "--detach", "v1.0.0.1");
    git("commit", "-q", "--allow-empty", "-m", "fix: elsewhere");
    git("tag", "v1.0.0.3");
    git("checkout", "-q", "main");
    assert.throws(() => release("auto", "--from", "v1.0.0.3"), /v1\.0\.0\.3 is not on main/);
    git("tag", "-d", "v1.0.0.3");
    assert.match(
      release("auto", "--from", "v1.0.0.2", "--push"),
      /^Releasing 1\.1\.0, the same commit as v1\.0\.0\.2$/m,
    );
    assert.equal(at("v1.1.0"), at("v1.0.0.2"));
    assert.match(git("ls-remote", "origin", "refs/tags/v1.1.0"), /v1\.1\.0/);
    assert.throws(() => release("auto", "--from", "v1.0.0.1"), /older than the last stable version 1\.1\.0/);

    assert.match(release("preview"), /^Releasing 1\.1\.0\.1$/m);
    assert.equal(at("v1.1.0.1"), at("main"));
  } finally {
    rmSync(folder, {recursive: true});
  }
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
