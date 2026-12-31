"use strict";

// A page's notice: what keeps the page from showing its content, said where that content would be. A notice has a kind
// and a text. The element shows one line for each kind, and nothing of it shows while it has none (`:empty` in the
// page's CSS).
//
// The element is a live region (role="status" in the page's HTML), as the status line is. A screen reader reads a
// notice when it comes and says nothing when it goes, and the focus stays where it is. A text that is shown already is
// left alone, so asking again and getting the same answer is not read out a second time.

// How long a page waits before it asks again for saved contexts that were refused. The background tries a failed start
// again for whoever asks 10 seconds after it (CONTEXTS_RETRY_MS in context-store.js).
const CONTEXTS_ASK_AGAIN_MS = 5000;

// Whether a failed request says that the saved contexts can't be read. The background has isContextsRefusal in
// errors.js for it, which pages don't load.
/** @param {{code?: unknown} | null | undefined} error */
const refusesContexts = error => error?.code === "contextsNotRead" || error?.code === "contextsNewer";

/** @param {HTMLElement} element */
function createPageNotice(element) {
  /** @type {Map<string, HTMLElement>} */
  const lines = new Map();
  return {
    // Shows `text` as the notice of this kind, in place of its earlier text. Without a text, that notice goes.
    /** @param {string} kind @param {string} [text] */
    show(kind, text = "") {
      const line = lines.get(kind);
      if (!text) {
        line?.remove();
        lines.delete(kind);
      } else if (!line) {
        const added = document.createElement("p");
        added.textContent = text;
        lines.set(kind, added);
        element.append(added);
      } else if (line.textContent !== text) {
        line.textContent = text;
      }
    },
  };
}
