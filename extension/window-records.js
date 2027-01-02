"use strict";

// What the background knows about each open window, in one record per window. Each field belongs to the script that is
// named above it, and keeps the meaning that it had as a map of its own.
//
// `windowRecord` is the only place that makes a record, the first time something is noted about the window. `forgetWindow`
// is the only place that drops one, and only the listener for windows.onRemoved in auto-save.js calls it. So what a
// field holds goes with its window, and a new field needs no listener of its own.
//
// A read never makes a record: `knownWindow` gives undefined for a window that nothing was noted about. The window can
// close during any call to Firefox, so a record is looked up again after each wait and never kept across one.
//
// Work that was under way when a window closed can come to note something about it afterwards, and the browser reports
// a closed window only once, so nothing would drop that again. `windowRecord` therefore makes no record for a window
// that has closed, and gives undefined: nothing is noted then. `hasClosed` tells the same to the collections by window ID
// that are not in the records.
//
// All of it is lost when the background stops, which Chrome does to its worker after about 30 seconds without work. A
// field that is read from a value of the window (`sessions.getWindowValue`) is read again then; the others start empty.

/** @type {Map<number, WindowRecord>} */
const windowRecords = new Map();

// The IDs of the windows that closed last, oldest first. Neither Firefox nor Chrome gives the ID of a closed window to
// another one before the browser quits: a window that comes back has a new one. Only work that was under way at the
// close asks about such an ID, so the ones that closed long ago can go, and so can all of them when the background stops:
// that work ends with it.
/** @type {Set<number>} */
const closedWindowIds = new Set();
const CLOSED_WINDOW_LIMIT = 1000;
// How many windows the browser has reported as gone since the background started.
let closedWindows = 0;

/** That number, for work that asks later whether a window has closed since. */
function closedWindowCount() {
  return closedWindows;
}

/**
 * Whether the browser has reported that the window is gone.
 * @param {number} windowId
 */
function hasClosed(windowId) {
  return closedWindowIds.has(windowId);
}

/**
 * The record of a window that something was noted about, without making one.
 * @param {number} windowId
 */
function knownWindow(windowId) {
  return windowRecords.get(windowId);
}

/**
 * The window's record, which is made now if nothing was noted about the window yet. Undefined for a window that has
 * closed.
 * @param {number} windowId
 * @returns {WindowRecord | undefined}
 */
function windowRecord(windowId) {
  let record = windowRecords.get(windowId);
  if (!record && !hasClosed(windowId)) {
    record = {
      // auto-save.js

      // Its tabs are closing with it, until Firefox reports that the window is gone.
      isClosing: false,
      // Whether it is still new, for a window bound to a context. Firefox or Context Tree can still be putting a new
      // window's tabs and groups back, and after the background starts that can be so for every window. It is new for
      // RETURNED_WINDOW_WAIT_MS after it is first saved.
      isNew: undefined,
      // Stable IDs of its tabs that closed while it stayed open, also those that the user had dragged to another
      // window. They wait here for the next auto-save: if the window closes first, or the background stops, nobody knows
      // whether the user meant to close these tabs, and they stay saved.
      closedInWindow: undefined,
      // A promise of {times, isKept}, from the window's values CLOSED_KEY and CLOSED_TIMES_KEY. `times`: stable ID ->
      // time. `isKept`: the window has such a list, so it can be relied on.
      userClosedTabs: undefined,
      // Stable IDs of the saved tabs that an auto-save drops when the user closes them. Closing any other tab changes
      // nothing to save.
      droppableTabs: undefined,
      // Once a save has looked at the window: {contextId, isCurrent, name, names, earlier, isUndecided}. `names` are those
      // of NAMES_KEY, and `name` is the last of them. `earlier` are the ones before. `isUndecided`: it counts as an older
      // window until its pages are known.
      saved: undefined,

      // returned-windows.js

      // While the window waits for its tabs to come back: {contextId, owner, waiting, ended, closed, grouped, unopened,
      // emptied, savedAt, retry}. `owner` says that the context's saved tabs are this window's. `waiting` is false while
      // the window shows no page yet, which can take any time and saves nothing new. `closed` holds the stable IDs of
      // tabs the user closed since, `grouped` those that have been in a Firefox tab group since, and `unopened` those of
      // saved tabs that are not expected in the window. `emptied` is the record that the next save uses up.
      returning: undefined,

      // newer-pages.js

      // The window's value ORIGIN_KEY.
      pageOrigin: undefined,

      // tab-groups.js

      // The window has no value ARRIVING_GROUPS_KEY from before that is still to look at. False for every window when the
      // background starts, and later for those that come back.
      isGrouped: false,
      // A promise of the window's value GROUP_TIMES_KEY.
      groupTimes: undefined,

      // tab-containers.js

      // How many saved tabs opened there without their container, because it was deleted in Firefox.
      lostContainers: undefined,

      // background.js

      // The native ID of the tab that the window shows.
      activeTabId: undefined,
      // A request asked Firefox to close the window, a page of it asked its user whether to leave, and the wait for the
      // answer ended with the window open (closeCapturedWindow). Firefox still closes it if the user chooses to leave,
      // and tells nobody if the user stays. So it is true until the window closes, and is not told apart from a window
      // whose user stayed (isGoing).
      closePending: false,
      // Native IDs of tabs that a request asked the browser to close and that the browser stopped waiting for, as the
      // Chrome build does while a page still asks whether to leave (removeTabs). A window with no other tabs left goes
      // with them (mayGo). They go from here when the browser says that the tabs are gone.
      closingTabs: undefined,
    };
    windowRecords.set(windowId, record);
  }
  return record;
}

/**
 * The window has closed.
 * @param {number} windowId
 */
function forgetWindow(windowId) {
  windowRecords.delete(windowId);
  closedWindowIds.add(windowId);
  closedWindows++;
  for (const oldest of closedWindowIds) {
    if (closedWindowIds.size <= CLOSED_WINDOW_LIMIT) break;
    closedWindowIds.delete(oldest);
  }
}
