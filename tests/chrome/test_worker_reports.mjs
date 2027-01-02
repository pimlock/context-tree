import assert from "node:assert/strict";
import {test} from "node:test";
import {listedLines, workerReports} from "./worker-reports.mjs";

const report = (where, error) => ({where, error, stack: null});
const line = (where, error) => `[background script] Context Tree: ${where}: ${error}`;

test("what a worker reported counts once: from the console, or from its list when the console did not show it", () => {
  const recorded = ["[sidebar.html] other", line("save", "TypeError: made up")];
  const reports = workerReports(recorded);
  const errors = [report("save", "TypeError: made up"), report("park", "Error: quiet")];
  assert.deepEqual(reports.add({total: 2, errors}), [line("park", "Error: quiet")]);
  assert.deepEqual(recorded, [
    "[sidebar.html] other",
    line("save", "TypeError: made up"),
    line("park", "Error: quiet"),
  ]);
});

test("a report of a worker that stopped is not taken for the same report of the next one", () => {
  // DevTools is not attached, so the console shows nothing.
  const recorded = [];
  const reports = workerReports(recorded);
  const errors = [report("save", "TypeError: made up")];
  reports.add({total: 1, errors});
  reports.stopped();
  reports.add({total: 1, errors});
  assert.deepEqual(recorded, [line("save", "TypeError: made up"), line("save", "TypeError: made up")]);

  // The next worker reported nothing, and the first one's report stays.
  reports.stopped();
  assert.deepEqual(reports.add({total: 0, errors: []}), []);
  assert.equal(recorded.length, 2);

  // With DevTools attached, the console has shown each worker's report.
  const shown = [line("save", "TypeError: made up")];
  const attached = workerReports(shown);
  attached.add({total: 1, errors});
  attached.stopped();
  shown.push(line("save", "TypeError: made up"));
  assert.deepEqual(attached.add({total: 1, errors}), []);
  assert.equal(shown.length, 2);
});

// An entry of Chrome's own list of the extension's errors, as Chromium 156 gives it (developerPrivate's runtimeErrors).
const listed = (id, message, more = {}) => ({
  id,
  message,
  severity: "ERROR",
  occurrences: 1,
  isServiceWorker: true,
  ...more,
});

test("Chrome's own list gives the worker's errors as the console does, each as often as it came", () => {
  const taken = new Map();
  const entries = [
    listed(0, "Context Tree: save: TypeError: made up", {occurrences: 2}),
    listed(1, "Uncaught RangeError: not caught"),
    listed(2, "Uncaught (in promise) Error: rejected"),
    listed(3, "plain text"),
    listed(4, "a warning", {severity: "WARN"}),
    listed(5, "the sidebar could not draw", {isServiceWorker: false}),
  ];
  assert.deepEqual(listedLines(entries, taken), [
    line("save", "TypeError: made up"),
    line("save", "TypeError: made up"),
    "[background script] uncaught: RangeError: not caught",
    "[background script] unhandled rejection: Error: rejected",
    "[background script] plain text",
  ]);
  assert.deepEqual(listedLines(entries, taken), [], "nothing twice");
  // The same error again, as from the worker that started after a stop, and a new one.
  entries[0].occurrences = 3;
  entries.push(listed(6, "Context Tree: park: Error: late"));
  assert.deepEqual(listedLines(entries, taken), [line("save", "TypeError: made up"), line("park", "Error: late")]);
});

test("without DevTools on the worker, a report counts once: Chrome's list has its line before the worker's own list is compared", () => {
  const recorded = [];
  const reports = workerReports(recorded);
  const taken = new Map();
  const errors = [report("save", "TypeError: made up")];
  const entry = listed(0, "Context Tree: save: TypeError: made up");
  // Before the harness stops the worker.
  recorded.push(...listedLines([entry], taken));
  assert.deepEqual(reports.add({total: 1, errors}), []);
  reports.stopped();
  // Chrome stopped the next worker by itself, after the same report, so no list of a worker has that one.
  entry.occurrences = 2;
  recorded.push(...listedLines([entry], taken));
  assert.deepEqual(reports.add({total: 0, errors: []}), []);
  assert.deepEqual(recorded, [line("save", "TypeError: made up"), line("save", "TypeError: made up")]);
});
