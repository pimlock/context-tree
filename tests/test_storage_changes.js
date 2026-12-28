"use strict";

// storage-changes.js: Firefox copies all changes, with every context in them, for each listener. So each page has one.

const assert = require("node:assert/strict");
const {readdirSync} = require("node:fs");
const {join} = require("node:path");
const {test} = require("node:test");
const {createFirefox, FakeEvent, loadBackground, loadScript, source} = require("./helpers/firefox");

const scripts = readdirSync(join(__dirname, "..", "extension")).filter(file => file.endsWith(".js"));

test("only storage-changes.js listens to the storage, and every page that watches it has the script", () => {
  const listening = scripts.filter(file => /onChanged\.addListener/.test(source(file)) && /storage/.test(source(file)));
  assert.deepEqual(
    listening.filter(file => /storage(\.\w+)?\.onChanged\.addListener/.test(source(file))),
    ["storage-changes.js"],
  );
  for (const page of readdirSync(join(__dirname, "..", "extension")).filter(file => file.endsWith(".html"))) {
    const files = [...source(page).matchAll(/<script src="([^"]+)"/g)].map(([, file]) => file);
    const isWatching = files.some(file => file !== "storage-changes.js" && source(file).includes("watchStorage("));
    assert.equal(files.includes("storage-changes.js"), isWatching, page);
    if (isWatching) assert.equal(files[1], "storage-changes.js", `${page} needs it before the others`);
  }
});

test("the background has one listener, and each watcher gets every change, also after one that fails", () => {
  const firefox = createFirefox();
  loadBackground(firefox);
  assert.equal(firefox.events.storage.onChanged.listeners.length, 1);
  const onChanged = new FakeEvent();
  const errors = [];
  const {run, sandbox} = loadScript([], {
    browser: {storage: {onChanged}},
    console: {error: error => errors.push(error)},
  });
  sandbox.seen = [];
  run("watchStorage(() => { throw new Error('one'); }); watchStorage((changes, area) => seen.push([changes.a, area]))");
  onChanged.fire({a: 1}, "local");
  assert.equal(onChanged.listeners.length, 1);
  assert.deepEqual([structuredClone(sandbox.seen), errors.length], [[[1, "local"]], 1]);
});
