import assert from "node:assert/strict";
import {test} from "node:test";
import {workerReports} from "./worker-reports.mjs";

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
