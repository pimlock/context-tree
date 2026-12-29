#!/usr/bin/env node
// Release helpers shared by scripts/release.sh and the release workflows.
// The git tag is the only source of the version. extension/manifest.json on main keeps the
// placeholder 0.0.0; the release workflow writes the tag's version into its own checkout before signing.
//   node scripts/release.js next-version [auto|patch|minor|major|preview] [COMMIT]
//                                                    # print the next version; auto reads Conventional Commits
//   node scripts/release.js verify-tag vX.Y.Z        # valid, and newer than every other release tag; a stable version
//                                                    # than every other stable one
//   node scripts/release.js verify-promotion vX.Y.Z.N
//                                                    # a preview that is newer than every stable version
//   node scripts/release.js tag-version vX.Y.Z       # print X.Y.Z, or fail if the tag is not a release tag
//   node scripts/release.js channel vX.Y.Z           # print stable, or preview for vX.Y.Z.N
//   RELEASED=... node scripts/release.js previous-tag vX.Y.Z
//                                                    # newline list in, the newest published version before it out, for
//                                                    # a stable version the newest stable one
//   node scripts/release.js stamp vX.Y.Z             # write the tag's version into extension/manifest.json, and for a
//                                                    # preview the address of its updates
//   TAGS=... RELEASED=... node scripts/release.js unreleased-tags
//                                                    # newline lists in, release tags that can still be published
//                                                    # out, oldest first
//   node scripts/release.js notes [--amo] [vX.Y.Z] [COMMIT]
//                                                    # print release-notes.md for GitHub, or in the Markdown that
//                                                    # addons.mozilla.org knows; fail if it is for another version
//   node scripts/release.js amo-metadata vX.Y.Z      # print what addons.mozilla.org gets with the version: its
//                                                    # release notes, and scripts/reviewer-notes.txt
//   node scripts/release.js add-update FILE X.Y.Z URL SHA256
//                                                    # prepend an entry to a Firefox updates.json, and write its
//                                                    # release notes next to it, as release-notes/X.Y.Z.html
// Stable versions are X.Y.Z. A preview is X.Y.Z.N: the last stable version and a counter, as Firefox versions cannot
// carry pre-release suffixes such as -beta. It is above that stable version and below every later one. AMO refuses to
// sign a version twice, so every release must be strictly newer.
"use strict";

const {execFileSync} = require("node:child_process");
const {mkdirSync, readFileSync, writeFileSync} = require("node:fs");
const {dirname, join} = require("node:path");

const ROOT = join(__dirname, "..");
const MANIFEST = join(ROOT, "extension", "manifest.json");
const NOTES = join(ROOT, "release-notes.md");
const REVIEWER_NOTES = join(ROOT, "scripts", "reviewer-notes.txt");
// What addons.mozilla.org accepts as the notes of a version.
const AMO_NOTES_LIMIT = 3000;
const ADDON_ID = "context-tree@pimlock.github.io";
const PLACEHOLDER_VERSION = "0.0.0";
// Versions uploaded to addons.mozilla.org by hand, which have no tag. It takes a number only once, and a listed version
// only above the last one it approved, so releases go on after these.
const uploadedByHand = ["v0.34.100", "v0.34.101"];
const VERSION_PATTERN = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:\.([1-9]\d{0,8}))?$/;
// Next to updates.json. Previews ask only here, so that nobody gets one who did not install one.
const PREVIEW_UPDATES = "updates-preview.json";

function parseVersion(version) {
  const match = VERSION_PATTERN.exec(String(version));
  if (!match) {
    throw new Error(
      `Invalid release version "${version}". Use X.Y.Z with plain integers, such as 1.2.3, or X.Y.Z.N for a preview.`,
    );
  }
  return match.slice(1).map(part => Number(part ?? 0));
}

const isPreview = version => parseVersion(version)[3] > 0;
const isStable = version => !isPreview(version);
// The stable version that a preview comes after.
const stableBase = version => parseVersion(version).slice(0, 3).join(".");

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 4; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function versionFromTag(tag) {
  const match = /^v(.+)$/.exec(String(tag));
  if (!match) throw new Error(`Release tag "${tag}" must look like vX.Y.Z.`);
  parseVersion(match[1]);
  return match[1];
}

// Returns the newest release version among tags that `counts`, ignoring tags that are not of a release.
function latestReleased(tags, {except, counts = () => true} = {}) {
  let latest = null;
  for (const tag of tags) {
    if (tag === except) continue;
    let version;
    try {
      version = versionFromTag(tag);
    } catch {
      continue;
    }
    if (!counts(version)) continue;
    if (latest === null || compareVersions(version, latest) > 0) latest = version;
  }
  return latest;
}

// A stable version can be older than previews of the next one: those can be tagged before its release is retried.
function checkNewer(version, tags, options) {
  const latest = latestReleased(tags, {...options, ...(isStable(version) && {counts: isStable})});
  if (latest !== null && compareVersions(version, latest) <= 0) {
    throw new Error(
      `Version ${version} must be newer than the last release ${latest}. AMO refuses to sign a version twice.`,
    );
  }
}

// Rewrites only the top-level "version" value so the manifest keeps its formatting.
function setManifestVersion(text, version) {
  parseVersion(version);
  const pattern = /^( {2}"version": )"[^"]*"/m;
  if (!pattern.test(text)) throw new Error('manifest.json has no top-level "version" field.');
  const updated = text.replace(pattern, `$1"${version}"`);
  if (JSON.parse(updated).version !== version) throw new Error("Could not update the manifest version.");
  return updated;
}

// The manifest of a preview: signed unlisted, so Firefox has to be told where its updates are.
function previewManifest(text) {
  const manifest = JSON.parse(text);
  const url = new URL(PREVIEW_UPDATES, manifest.homepage_url).href;
  // From another preview in the same checkout.
  if (manifest.browser_specific_settings.gecko.update_url === url) return text;
  const updated = text.replace(/^( {6})"id": "[^"]*",\n/m, `$&$1"update_url": "${url}",\n`);
  manifest.browser_specific_settings.gecko.update_url = url;
  const sorted = value => JSON.stringify(Object.entries(value.browser_specific_settings.gecko).sort());
  if (sorted(JSON.parse(updated)) !== sorted(manifest)) throw new Error("Could not add update_url to the manifest.");
  return updated;
}

// Release tags that can still be published, oldest first: newer than the newest published release. For a stable version,
// only stable ones count, as a preview can come out while it waits for its review. Older unpublished tags (for example a
// tag whose release failed and was superseded) are left alone.
function unreleasedTags(tags, released) {
  const pending = [];
  for (const tag of tags) {
    let version;
    try {
      version = versionFromTag(tag);
    } catch {
      continue;
    }
    const newest = latestReleased(released, isStable(version) ? {counts: isStable} : {});
    if (released.includes(tag) || (newest !== null && compareVersions(version, newest) <= 0)) continue;
    pending.push({tag, version});
  }
  return pending.sort((a, b) => compareVersions(a.version, b.version)).map(entry => entry.tag);
}

// The notes without their first line, which names the version they are for. Without a `version`, any will do.
function releaseNotes(text, version) {
  const [, heading, notes] = /^# (.*)\n([\s\S]*)$/.exec(text) ?? [];
  if (!notes?.trim()) throw new Error('release-notes.md must start with "# X.Y.Z" and have notes below it.');
  if (isPreview(heading)) throw new Error(`release-notes.md must be for a stable version, not ${heading}.`);
  if (version !== undefined && isPreview(version)) {
    if (compareVersions(heading, version) < 0) {
      throw new Error(
        `release-notes.md is still for ${heading}, which is out. Start the notes of the next version there and merge them first.`,
      );
    }
    return `This is a preview of ${heading}, which can still change.\n\n${notes.trim()}`;
  }
  if (version !== undefined && heading !== version) {
    throw new Error(
      `release-notes.md is for ${heading}, not ${version}. Write the notes for ${version} there and merge them first.`,
    );
  }
  return notes.trim();
}

// The notes as blocks of lines: {heading}, {items} and {text}. Each paragraph and item is one line.
function noteBlocks(notes) {
  const blocks = [];
  for (const line of notes.split("\n")) {
    if (!line.trim()) continue;
    if (line.startsWith("## ")) blocks.push({heading: line.slice(3)});
    else if (line.startsWith("- ")) {
      if (!blocks.at(-1)?.items) blocks.push({items: []});
      blocks.at(-1).items.push(line.slice(2));
    } else if (/^(\s|#|[*+>|]\s|\d+[.)]\s|```|---)/.test(line)) {
      throw new Error(`release-notes.md can have ## headings, - lists and paragraphs of one line each, not "${line}".`);
    } else blocks.push({text: line});
  }
  return blocks;
}

function noteHtml(text) {
  const escaped = text.replace(/[&<>"]/g, char => `&#${char.charCodeAt(0)};`);
  return escaped
    .split(/(`[^`]+`)/)
    .map(part =>
      /^`.+`$/.test(part)
        ? `<code>${part.slice(1, -1)}</code>`
        : part
            .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
            .replace(/\[([^\]]+)\]\((https:[^)\s]+)\)/g, '<a href="$2">$1</a>'),
    )
    .join("");
}

// The page that Firefox shows as Release Notes in its Add-ons Manager. Firefox keeps the headings, lists and links, and
// drops the title, scripts and styles.
function notesPage(notes, version) {
  const body = noteBlocks(notes).map(({heading, items, text}) => {
    if (heading) return `<h2>${noteHtml(heading)}</h2>`;
    if (items) return `<ul>\n${items.map(item => `<li>${noteHtml(item)}</li>\n`).join("")}</ul>`;
    return `<p>${noteHtml(text)}</p>`;
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Context Tree ${version}</title>
</head>
<body>
${body.join("\n")}
</body>
</html>
`;
}

// addons.mozilla.org's Markdown has no headings.
function amoNotes(notes) {
  const blocks = noteBlocks(notes).map(
    ({heading, items, text}) => text ?? (heading ? `**${heading}**` : items.map(item => `- ${item}`).join("\n")),
  );
  const result = `${blocks.join("\n\n")}\n`;
  if (result.length > AMO_NOTES_LIMIT) {
    throw new Error(`release-notes.md has ${result.length} characters; addons.mozilla.org takes ${AMO_NOTES_LIMIT}.`);
  }
  return result;
}

// What goes to addons.mozilla.org with a version, for web-ext's --amo-metadata. It keeps neither kind of notes from the
// version before. Context Tree is not for Firefox for Android.
function amoMetadata(notes, reviewerNotes) {
  return {
    version: {
      compatibility: ["firefox"],
      release_notes: {"en-US": amoNotes(notes)},
      approval_notes: reviewerNotes.trim(),
    },
  };
}

// The site of updates.json, which the docs share.
function notesUrl(version) {
  return new URL(`release-notes/${version}.html`, JSON.parse(readFileSync(MANIFEST, "utf8")).homepage_url).href;
}

function addUpdate(text, {version, link, sha256, info, addonId = ADDON_ID}) {
  parseVersion(version);
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("SHA-256 must be 64 lowercase hex characters.");
  if (!/^https:\/\//.test(link)) throw new Error("update_link must be an https URL.");
  const data = text.trim() ? JSON.parse(text) : {};
  data.addons ??= {};
  data.addons[addonId] ??= {};
  data.addons[addonId].updates ??= [];
  const updates = data.addons[addonId].updates;
  const existing = updates.find(entry => entry.version === version);
  if (existing) {
    // A re-run of the same release is a no-op; a different file under the same version is an error.
    if (existing.update_link === link && existing.update_hash === `sha256:${sha256}`) return text;
    throw new Error(`updates.json already lists version ${version} with a different package.`);
  }
  updates.unshift({
    version,
    update_link: link,
    update_hash: `sha256:${sha256}`,
    ...(info && {update_info_url: info}),
  });
  return `${JSON.stringify(data, null, 2)}\n`;
}

function gitTags() {
  return execFileSync("git", ["tag", "--list", "v*"], {cwd: ROOT, encoding: "utf8"}).split("\n").filter(Boolean);
}

const BUMPS = ["patch", "minor", "major"];

// Picks the bump from Conventional Commit messages: a breaking change is major, feat is minor,
// anything else is patch. Before 1.0.0 a breaking change bumps the minor version instead.
function bumpFromCommits(commits, current) {
  let bump = "patch";
  for (const message of commits) {
    const subject = message.split("\n")[0];
    if (/^\w+(\([^)]*\))?!:/.test(subject) || /^BREAKING[ -]CHANGE:/m.test(message)) {
      return parseVersion(current)[0] === 0 ? "minor" : "major";
    }
    if (/^feat(\([^)]*\))?:/.test(subject)) bump = "minor";
  }
  return bump;
}

function nextVersion(current, bump) {
  const [major, minor, patch] = parseVersion(current);
  switch (bump) {
    case "major":
      return `${major + 1}.0.0`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "patch":
      return `${major}.${minor}.${patch + 1}`;
    default:
      throw new Error(`Unknown bump "${bump}". Use auto, ${BUMPS.join(", ")}.`);
  }
}

// Commit messages since the given tag up to `commit`, or its whole history when there is no tag.
function commitsSince(tag, commit) {
  const range = tag ? [`${tag}..${commit}`] : [commit];
  const log = execFileSync("git", ["log", "--format=%B%x00", ...range], {cwd: ROOT, encoding: "utf8"});
  return log
    .split("\0")
    .map(message => message.trim())
    .filter(Boolean);
}

// The next preview after the newest version of all.
function nextPreview(tags) {
  const newest = latestReleased(tags) ?? PLACEHOLDER_VERSION;
  return `${stableBase(newest)}.${parseVersion(newest)[3] + 1}`;
}

function resolveNext(bump, commit = "HEAD") {
  if (!["auto", "preview", ...BUMPS].includes(bump))
    throw new Error(`Unknown bump "${bump}". Use auto, ${BUMPS.join(", ")} or preview.`);
  const counts = bump === "preview" ? undefined : isStable;
  const latest = latestReleased(gitTags(), {counts});
  const commits = commitsSince(latest === null ? null : `v${latest}`, commit);
  if (latest !== null && commits.length === 0) throw new Error(`No commits since v${latest}.`);
  const all = [...gitTags(), ...uploadedByHand];
  if (bump === "preview") return nextPreview(all);
  const current = latestReleased(all, {counts});
  return nextVersion(current, bump === "auto" ? bumpFromCommits(commits, current) : bump);
}

// The notes as they are in the checkout, or in a commit.
function readNotes(commit) {
  if (!commit) return readFileSync(NOTES, "utf8");
  return execFileSync("git", ["show", `${commit}:release-notes.md`], {cwd: ROOT, encoding: "utf8"});
}

// A preview from before the newest stable version would take back what that one brought.
function checkPromotion(version, tags) {
  if (!isPreview(version)) throw new Error(`${version} is not a preview. Use the tag of one, such as v1.2.3.4.`);
  const latest = latestReleased(tags, {counts: isStable});
  if (latest !== null && compareVersions(version, latest) <= 0) {
    throw new Error(`Preview ${version} is older than the last stable version ${latest}.`);
  }
}

const lines = value =>
  (value ?? "")
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean);

function main([command, ...args]) {
  switch (command) {
    case "verify-promotion": {
      const version = versionFromTag(args[0]);
      checkPromotion(version, [...gitTags(), ...uploadedByHand]);
      console.log(version);
      return;
    }
    case "channel": {
      console.log(isPreview(versionFromTag(args[0])) ? "preview" : "stable");
      return;
    }
    case "previous-tag": {
      const version = versionFromTag(args[0]);
      const counts = other => compareVersions(other, version) < 0 && (isPreview(version) || isStable(other));
      const previous = latestReleased(lines(process.env.RELEASED), {counts});
      if (previous !== null) console.log(`v${previous}`);
      return;
    }
    case "verify-tag": {
      const [tag] = args;
      const version = versionFromTag(tag);
      checkNewer(version, gitTags(), {except: tag});
      checkNewer(version, uploadedByHand);
      console.log(version);
      return;
    }
    case "tag-version": {
      console.log(versionFromTag(args[0]));
      return;
    }
    case "stamp": {
      const [tag] = args;
      const version = versionFromTag(tag);
      const text = setManifestVersion(readFileSync(MANIFEST, "utf8"), version);
      writeFileSync(MANIFEST, isPreview(version) ? previewManifest(text) : text);
      console.log(version);
      return;
    }
    case "notes": {
      const isAmo = args[0] === "--amo";
      const [tag, commit] = isAmo ? args.slice(1) : args;
      const notes = releaseNotes(readNotes(commit), tag && versionFromTag(tag));
      // Both forms are checked, so that a release does not stop later at the one it needs.
      const amo = amoNotes(notes);
      process.stdout.write(isAmo ? amo : `${notes}\n`);
      return;
    }
    case "amo-metadata": {
      const notes = releaseNotes(readFileSync(NOTES, "utf8"), versionFromTag(args[0]));
      console.log(JSON.stringify(amoMetadata(notes, readFileSync(REVIEWER_NOTES, "utf8")), null, 2));
      return;
    }
    case "add-update": {
      const [file, version, link, sha256] = args;
      const notes = releaseNotes(readFileSync(NOTES, "utf8"), version);
      let text = "";
      try {
        text = readFileSync(file, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      writeFileSync(file, addUpdate(text, {version, link, sha256, info: notesUrl(version)}));
      const page = join(dirname(file), "release-notes", `${version}.html`);
      mkdirSync(dirname(page), {recursive: true});
      writeFileSync(page, notesPage(notes, version));
      return;
    }
    case "unreleased-tags": {
      for (const tag of unreleasedTags(lines(process.env.TAGS), lines(process.env.RELEASED))) console.log(tag);
      return;
    }
    case "next-version": {
      console.log(resolveNext(args[0] ?? "auto", args[1]));
      return;
    }
    default:
      throw new Error(
        "Usage: release.js next-version [auto|patch|minor|major|preview] [COMMIT] | verify-tag vX.Y.Z | verify-promotion vX.Y.Z.N | tag-version vX.Y.Z | channel vX.Y.Z | previous-tag vX.Y.Z | stamp vX.Y.Z | unreleased-tags | notes [--amo] [vX.Y.Z] [COMMIT] | amo-metadata vX.Y.Z | add-update FILE X.Y.Z URL SHA256",
      );
  }
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`release: ${error.message}`);
    process.exit(1);
  }
}

module.exports = {
  PLACEHOLDER_VERSION,
  addUpdate,
  amoMetadata,
  amoNotes,
  bumpFromCommits,
  checkNewer,
  checkPromotion,
  compareVersions,
  isPreview,
  latestReleased,
  nextPreview,
  nextVersion,
  notesPage,
  parseVersion,
  previewManifest,
  releaseNotes,
  setManifestVersion,
  unreleasedTags,
  versionFromTag,
};
