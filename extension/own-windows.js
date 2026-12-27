"use strict";

// Closes the windows and blank tabs that Context Tree opened for itself, without anything that the user did in them.
// Only tabs are closed here, never a window as a whole: it closes with its last tab, and stays with one that the user has
// just opened, whatever the moment.

// Whether nobody has done anything with a blank tab. Just after it opens it loads for a moment, and so does an address
// that the user has typed there.
async function isUnusedBlank(tabId, waitMs = 1000) {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab) return false;
  if ((tab.status === "loading" || awaitsSite(tab)) && NEW_TAB_URLS.has(tab.url)) {
    if (waitMs <= 0) return false;
    await new Promise(resolve => setTimeout(resolve, ADDRESS_POLL_MS));
    return isUnusedBlank(tabId, waitMs - ADDRESS_POLL_MS);
  }
  const {label, note} = (await readTabNode(tab).catch(() => null)) ?? {};
  // Looked at last, right before it closes.
  const latest = await browser.tabs.get(tabId).catch(() => null);
  return latest !== null && isUntouchedBlank(latest, {url: latest.url, label, note});
}

// Closes a blank tab, unless it was used. Returns whether it is gone.
async function closeOwnBlank(tabId) {
  if (await isUnusedBlank(tabId)) await browser.tabs.remove(tabId).catch(() => {});
  return !(await browser.tabs.get(tabId).catch(() => null));
}

// Closes a window whose last tab has just closed, if it is still there: when browser.tabs.closeWindowWithLastTab is false,
// Firefox puts a new tab there instead. `before` holds the native IDs of the tabs that were there until then. Returns
// whether the window is gone.
async function closeEmptiedWindow(windowId, before) {
  const [tab, ...others] = await browser.tabs.query({windowId});
  if (!tab) return true;
  if (others.length) return false;
  if (!(await isUnusedBlank(tab.id))) return !before.has(tab.id) && closeNewTabPage(windowId, tab.id);
  if ((await browser.tabs.query({windowId})).length > 1) return false;
  await browser.windows.remove(windowId).catch(() => {});
  return true;
}

// Whether a tab shows a page of another extension, and nobody has done anything with it.
async function otherExtensionPage(tabId) {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab?.url.startsWith("moz-extension:") || tab.url.startsWith(browser.runtime.getURL(""))) return null;
  const {label, note} = (await readTabNode(tab).catch(() => null)) ?? {};
  return tab.pinned || tab.groupId > 0 || label || note ? null : tab.url;
}

// The same for a window whose new tab shows the new tab page of another extension. The user can also have opened a page of
// that extension, and nothing tells which page is the one for new tabs. So another new tab opens beside it to compare.
async function closeNewTabPage(windowId, tabId) {
  const url = await otherExtensionPage(tabId);
  if (!url) return false;
  const closedBefore = new Set((await browser.sessions.getRecentlyClosed()).map(closedSessionId));
  const sample = await browser.tabs.create({windowId, active: false});
  await untilNewTabShows(sample.id);
  const isUntouched = (await otherExtensionPage(tabId)) === url;
  // Looked at last. The user can have gone on meanwhile, in this tab or in one more.
  const isNewTab = tab => tab.url === url && !tab.pinned && [tabId, sample.id].includes(tab.id);
  const isClosing = isUntouched && (await browser.tabs.query({windowId})).every(isNewTab);
  if (isClosing) await browser.windows.remove(windowId).catch(() => {});
  else await browser.tabs.remove(sample.id).catch(() => {});
  // Firefox offers to reopen what has closed, unless it was blank.
  void forgetClosedPages(url, closedBefore).catch(() => {});
  return isClosing;
}

// At first a new tab is blank.
async function untilNewTabShows(tabId, waitMs = 1000) {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (tab?.url !== "about:blank" || waitMs <= 0) return;
  await new Promise(resolve => setTimeout(resolve, ADDRESS_POLL_MS));
  await untilNewTabShows(tabId, waitMs - ADDRESS_POLL_MS);
}

const closedSessionId = ({tab, window}) => (tab ?? window).sessionId;

// Takes what has closed since, with only the page `url` in it, out of Firefox's list. It comes there a little later.
async function forgetClosedPages(url, before, waitMs = 1000) {
  for (const entry of await browser.sessions.getRecentlyClosed()) {
    const {tab, window} = entry;
    if (before.has(closedSessionId(entry)) || !(window?.tabs ?? [tab]).every(page => page.url === url)) continue;
    if (window) await browser.sessions.forgetClosedWindow(window.sessionId);
    else await browser.sessions.forgetClosedTab(tab.windowId, tab.sessionId);
    return;
  }
  if (waitMs <= 0) return;
  await new Promise(resolve => setTimeout(resolve, ADDRESS_POLL_MS));
  await forgetClosedPages(url, before, waitMs - ADDRESS_POLL_MS);
}

// Takes back a window that was opened for something that failed: closes its blank tab `blankId` and the tabs that were
// opened in it, `pages`, which are still saved. With something of the user's in it, the window stays, without a context.
async function closeOwnWindow(windowId, {blankId, pages = []}) {
  // First, so that its tabs don't count as closed by the user.
  await browser.sessions.setWindowValue(windowId, WINDOW_KEY, "").catch(() => {});
  savedWindows.delete(windowId);
  returningWindows.delete(windowId);
  const here = new Set((await browser.tabs.query({windowId})).map(tab => tab.id));
  const closing = pages.filter(id => here.has(id));
  if (here.has(blankId) && (await isUnusedBlank(blankId))) closing.push(blankId);
  if (!closing.length) return;
  await browser.tabs.remove(closing);
  await closeEmptiedWindow(windowId, here);
}
