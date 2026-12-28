#!/usr/bin/env node
// A real download of the file with all contexts, and a real file dialog that opens it (#487). Both belong to Firefox and
// the desktop, so tests/e2e/scenarios/contexts-file.mjs can't show them.
import {join} from "node:path";
import {REPO_ROOT, start} from "./desktop.mjs";

const outDir = join(REPO_ROOT, "tests/desktop/artifacts/contexts-file");
const desktop = await start({name: `file-${process.pid}`, extension: process.env.CT_EXTENSION_DIR});
const sleep = ms => new Promise(done => setTimeout(done, ms));
const shot = name => desktop.screenshot(join(outDir, `${name}.png`));
const palette = async command => {
  await desktop.key("alt+k");
  await desktop.waitFor({on: "Resize preview panel"});
  await sleep(1000);
  await desktop.type(command);
  await sleep(600);
  await desktop.key("Return");
};
// The container's clock is in UTC.
const name = `context-tree-${new Date().toISOString().slice(0, 10)}.json`;

try {
  await desktop.open("http://localhost:8000/alpha?title=Alpha");
  await desktop.waitFor({on: "Alpha", role: "page tab", state: "selected"});
  await desktop.click({on: "Name this window", role: "button"});
  await desktop.type("Research");
  await desktop.key("Return");
  await desktop.waitFor({on: "Rename context", role: "button"});

  await palette("Save all contexts");
  // Firefox's list of downloads opens over the page.
  await desktop.waitFor({on: "Show all downloads", role: "button"});
  await shot("saved");
  await desktop.key("Escape");
  await desktop.waitFor({on: "Save file", role: "button"});

  await palette("Load contexts");
  await desktop.waitFor({on: "Choose file…", role: "button", state: "focused"});
  await desktop.key("space");
  await sleep(3000);
  await shot("dialog");
  // GTK's dialog takes a path as soon as one is typed. Only the download can have put the file there.
  await desktop.type(`~/Downloads/${name}`);
  await sleep(500);
  await desktop.key("Return");
  await desktop.waitFor({on: "Load", role: "button"});
  await shot("preview");
  console.log("ok   the file is downloaded, and opens from the file dialog");
  // From the heading to the only context, which is here already and so has no tick, and to Load.
  await desktop.key("Tab", "space", "Tab", "Return");
  await desktop.waitFor({on: "Undo", role: "button"});
  await shot("loaded");
  await desktop.click({on: "Undo", role: "button"});
  await desktop.waitFor({on: "Undo", role: "button", count: 0});
  await shot("undone");
  console.log("ok   loading it and undoing that");
} catch (error) {
  await shot("failed").catch(() => {});
  console.error(`FAIL ${error.message}`);
  process.exitCode = 1;
} finally {
  await desktop.stop();
}
