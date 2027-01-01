// The service worker keeps what it reported only in memory (error.list in extension/errors.js), so a list ends with its
// worker. The harness reads the list before it stops the worker or quits Chromium, and once more as the run ends.
import {addReported} from "../e2e/extension-errors.mjs";

/**
 * Adds to `recorded`, the run's console errors, what each worker reported and the console did not show. The console
 * shows nothing of a worker that DevTools is not attached to.
 */
export function workerReports(recorded) {
  // Where the lines of the worker that runs now begin. Those before are of workers that are gone, and account for none
  // of this worker's reports.
  let from = 0;
  return {
    /** `reported` is the running worker's answer to error.list, read once in its life. Returns the lines it added. */
    add(reported) {
      const added = addReported(recorded.slice(from), reported);
      recorded.push(...added);
      return added;
    },
    /** The worker has stopped: the next list is another worker's. */
    stopped() {
      from = recorded.length;
    },
  };
}
