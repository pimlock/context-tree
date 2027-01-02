// The promises in the background's scripts that nobody waits for and that need no catch, as they cannot reject:
// script -> [the line that the place is on, or its start, and the reason]. check.mjs fails for a place that is not
// here (floating.mjs says what a place is), and for an entry here that has no place any more.
//
// A promise that can reject gets `.catch(reportUnlessGone(where))` from extension/errors.js instead. Read what the
// function awaits before adding it here: it belongs here only if every call in it that can fail has its own catch.
export const ALLOWED_FLOATING = {
  "move.js": [["setTimeout(async () => {", "awaits only hasLeavingTabs, whose one call to the browser has a catch"]],
  "undo.js": [
    [
      "void serialize(() => reopenedUnseen.delete(reopenedId));",
      "the job takes an ID out of a set, and the queue rejects only with what a job throws",
    ],
  ],
  "closed-places.js": [
    ["else void askTabOrder(windowId);", "askTabOrder is one try, and reports what is not about a closed window"],
    ["else void askTabOrder(newWindowId);", "askTabOrder is one try, as for the line above"],
  ],
  "tab-copies.js": [
    [
      "if (openerTabId !== undefined) void leaveOutDuplicate(tabId, url, openerTabId);",
      "its one call to the browser has a catch, and the rest compares two addresses",
    ],
  ],
  "shortcuts.js": [["void setPopup(`contexts.html#", "setPopup ends in a catch: the window is gone (SWALLOWS)"]],
  "background.js": [
    [
      'if (command === "previous-tab") void request({v: 1, method: "tab.previous", params: {windowId: tab.windowId}});',
      "request answers every error as a reply, and reports the ones that are no answer",
    ],
  ],
};
