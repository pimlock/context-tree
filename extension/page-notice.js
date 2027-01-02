"use strict";

// A page's notice: what keeps the page from showing its content, said where that content would be. A notice has a kind
// and a text. The element shows one line for each kind, and takes no room while it has none (`:empty` in the page's
// CSS).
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

// For a page that has no guard of its own against a press that was aimed at what was there before (the sidebar has
// holdAim, the palette holdMouse): the notice moves what is below it when it comes or goes. After `hold()`, a press of
// a mouse that has not moved since does nothing for NOTICE_SEEN_MS, counted from the frame that shows the change, and
// neither does what follows from that press. The keyboard, touch and screen readers are not held: a click without a
// press, such as Enter on a button, always counts.
const NOTICE_SEEN_MS = 600;
function createStillMouseGuard() {
  let until = 0;
  let place;
  let isIgnoring = false;
  window.addEventListener(
    "mousemove",
    event => {
      const now = `${event.screenX} ${event.screenY}`;
      // A move from before the change was drawn was not aimed at what is there now.
      if (now !== place && event.timeStamp >= until - NOTICE_SEEN_MS) until = 0;
      place = now;
    },
    true,
  );
  window.addEventListener(
    "mousedown",
    event => {
      isIgnoring = event.timeStamp < until;
      if (!isIgnoring) return;
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );
  for (const type of ["mouseup", "click", "dblclick", "auxclick", "contextmenu"]) {
    window.addEventListener(
      type,
      (/** @type {MouseEvent} */ event) => {
        if (!isIgnoring || (event.type === "click" && !event.detail)) return;
        event.preventDefault();
        event.stopPropagation();
      },
      true,
    );
  }
  return {
    hold() {
      until = Infinity;
      requestAnimationFrame(() => {
        until = performance.now() + NOTICE_SEEN_MS;
      });
    },
  };
}

// The notice of a page that shows nothing else about the saved contexts (Archive, Settings): `show` takes the error
// of a request that was refused because they can't be read, and nothing once a request for them works again. While
// the notice shows, `ask` runs every CONTEXTS_ASK_AGAIN_MS, so the page is back by itself.
/** @param {HTMLElement} element @param {() => unknown} ask */
function createContextsNotice(element, ask) {
  const notice = createPageNotice(element);
  const guard = createStillMouseGuard();
  let shown = "";
  let timer;
  return {
    isShown: () => Boolean(shown),
    /** @param {{message?: string} | null} [error] */
    show(error) {
      const text = error?.message ?? "";
      clearTimeout(timer);
      if (text) timer = setTimeout(ask, CONTEXTS_ASK_AGAIN_MS);
      if (text === shown) return;
      shown = text;
      guard.hold();
      notice.show("contexts", text);
    },
  };
}
