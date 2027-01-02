#!/usr/bin/env node
// Runs one Chrome scenario: node tests/chrome/drive.mjs run scenario.mjs [--out DIR] [--locale CODE]
// It gets a fresh profile with the Chrome build of extension/ loaded. This is what runs in the container of
// `node tests/e2e/vm.mjs run --browser chrome`, whose image (tests/chrome/image) provides Chromium and a screen.
// Throwing fails the run, and so does an error in the console of a page or of the service worker, or one that the
// worker reported (error.list), that the scenario did not pass to ctx.expectErrors. The run ends by quitting Chromium,
// and what is logged meanwhile counts too.
import {cpSync, existsSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {basename, join, resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {parseArgs} from "node:util";
import {build} from "../../chrome/build.mjs";
import {compareErrors} from "../e2e/extension-errors.mjs";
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
  // What the worker reported, also if the console did not show it, and then what is logged while Chromium quits.
  report.reportedErrors = await ctx.quit();
  const {unexpected, missing} = compareErrors(ctx.consoleErrors, ctx.expectedErrors);
  if (unexpected.length) throw new Error(`Unexpected errors in the console:\n${unexpected.join("\n")}`);
  if (missing.length) throw new Error(`Expected errors that did not happen:\n${missing.join("\n")}`);
} catch (error) {
  report.ok = false;
  report.error = error.stack ?? String(error);
  await ctx.flushConsoleErrors().catch(() => {});
  try {
    ctx.screen("failure");
  } catch {}
} finally {
  writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  for (const line of ctx.consoleErrors) console.log(`console error ${line}`);
  await ctx.close();
}
console.log(report.ok ? `ok   ${file}` : `FAIL ${file}\n${report.error}`);
console.log(`artifacts: ${outDir}`);
process.exit(report.ok ? 0 : 1);
