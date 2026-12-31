#!/usr/bin/env node
// Runs one Chrome scenario: node tests/chrome/drive.mjs run scenario.mjs [--out DIR] [--locale CODE]
// It gets a fresh profile with the Chrome build of extension/ loaded. This is what runs in the container of
// `node tests/e2e/vm.mjs run --browser chrome`, whose image (tests/chrome/image) provides Chromium and a screen.
import {cpSync, existsSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {basename, join, resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {parseArgs} from "node:util";
import {build} from "../../chrome/build.mjs";
import {refuseOnMac} from "../e2e/guard.mjs";

const {
  values,
  positionals: [command, file],
} = parseArgs({allowPositionals: true, options: {out: {type: "string"}, locale: {type: "string"}}});
if (command !== "run" || !file) {
  console.error("Usage: node tests/chrome/drive.mjs run scenario.mjs [--out DIR] [--locale CODE]");
  process.exit(2);
}
try {
  refuseOnMac(`node tests/e2e/vm.mjs run --browser chrome ${file}`);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const {launch} = await import("./chrome.mjs");
const name = basename(file, ".mjs");
const outDir = resolve(values.out ?? join("tests/chrome/artifacts", name));
rmSync(outDir, {recursive: true, force: true});
const {default: scenario, launchOptions = {}} = await import(pathToFileURL(resolve(file)));
const extensionDir = build(mkdtempSync(join(tmpdir(), "ct-chrome-build-")));
// The image's Chromium has only English, so another locale's messages take the place of the default locale's, as in the
// Firefox harness.
if (values.locale) {
  const messages = join(extensionDir, "_locales", values.locale, "messages.json");
  if (!existsSync(messages)) {
    console.error(`No messages for locale "${values.locale}" in the Chrome build`);
    process.exit(1);
  }
  cpSync(messages, join(extensionDir, "_locales", "en", "messages.json"));
}
const ctx = await launch({extensionDir, outDir, locale: values.locale ?? null, ...launchOptions});
const report = {
  scenario: file,
  locale: values.locale ?? null,
  ok: true,
  error: null,
  consoleErrors: ctx.consoleErrors,
  steps: ctx.steps,
};
try {
  await scenario(ctx);
  console.log(`ok   ${file}`);
} catch (error) {
  report.ok = false;
  report.error = error.stack ?? String(error);
  console.log(`FAIL ${file}\n${report.error}`);
  try {
    ctx.screen("failure");
  } catch {}
} finally {
  writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await ctx.close();
}
console.log(`artifacts: ${outDir}`);
process.exit(report.ok ? 0 : 1);
