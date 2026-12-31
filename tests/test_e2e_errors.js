"use strict";

const assert = require("node:assert/strict");
const {test} = require("node:test");

test("a browser scenario accounts for each console error by its exact page and message", async () => {
  const {compareErrors} = await import("./e2e/extension-errors.mjs");
  const recorded = [
    "[options.html] uncaught: Error: broken (options.js:12)",
    "[options.html] uncaught: Error: broken (options.js:12)",
    "[tabs.html] no place",
  ];
  assert.deepEqual(compareErrors(recorded, []), {unexpected: recorded, missing: []});
  assert.deepEqual(compareErrors(recorded, ["[options.html] uncaught: Error: broken", "[tabs.html] no place"]), {
    unexpected: [recorded[1]],
    missing: [],
  });
  assert.deepEqual(compareErrors(recorded.slice(2), ["[tabs.html] no", "[tabs.html] no place (tabs.js:1)"]), {
    unexpected: [recorded[2]],
    missing: ["[tabs.html] no", "[tabs.html] no place (tabs.js:1)"],
  });
});

test("what the background reported is added once, unless the console has shown it already", async () => {
  const {addReported, compareErrors} = await import("./e2e/extension-errors.mjs");
  const report = (where, error) => ({where, error, stack: null});
  const line = "[background script] Context Tree: tabs.onCreated: TypeError: tab is undefined";
  const recorded = ["[sidebar.html] other", `${line} (errors.js:290)`];
  const errors = [report("tabs.onCreated", "TypeError: tab is undefined")];
  assert.deepEqual(addReported(recorded, {total: 1, errors}), []);
  assert.equal(recorded.length, 2);
  // Twice in the list, once in the console.
  assert.deepEqual(addReported(recorded, {total: 2, errors: [...errors, ...errors]}), [line]);
  assert.deepEqual(recorded, ["[sidebar.html] other", `${line} (errors.js:290)`, line]);
  assert.deepEqual(compareErrors(recorded, ["[sidebar.html] other", line]).unexpected, [line]);

  // A report that only looks like another one is not the same.
  const other = ["[background script] Context Tree: tabs.onCreated: TypeError: tab is undefined, really"];
  assert.deepEqual(addReported(other, {total: 1, errors}), [line]);

  // The list keeps the newest 50. Those before them count when the console did not show them either.
  const many = Array.from({length: 3}, (_, index) => report("job", `Error: ${index}`));
  const console = ["[background script] Context Tree: job: Error: earlier (errors.js:290)"];
  assert.deepEqual(addReported(console, {total: 4, errors: many}).length, 3);
  assert.equal(
    addReported([], {total: 5, errors: many}).at(-1),
    "[background script] Context Tree: 2 more errors, which are in neither the list nor the console",
  );
  assert.deepEqual(addReported([], {total: 0, errors: []}), []);
});
