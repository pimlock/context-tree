// What only the Chrome build has: chrome/compat.js puts it on the `browser` it gives the extension's scripts, and
// chrome/README.md lists it. In Firefox these fields are missing and the extra arguments are ignored.

declare namespace browser.tabs {
  interface Tab {
    /** Chrome: where a tab that has no address yet is going. */
    pendingUrl?: string;
    /** On a created tab: the tab that was active before it, where Chrome's `openerTabId` says so. */
    previousTabId?: number;
    /** On a closed tab from `sessions.getRecentlyClosed`: its window is closed too. */
    windowIsGone?: boolean;
    /** On a closed tab from `sessions.getRecentlyClosed`: Chrome reopens it without the values of `sessions.setTabValue`. */
    nodeIsLost?: boolean;
  }
}

declare namespace browser.sessions {
  /** `windowId`: the window that asked. Chrome reopens a tab whose window is gone anywhere; the shim moves it there. */
  function restore(sessionId: string, windowId: number): Promise<Session>;
}

interface Navigator {
  /** Chrome only: https://developer.mozilla.org/docs/Web/API/Navigator/userAgentData */
  userAgentData?: {brands: {brand: string; version: string}[]};
}
