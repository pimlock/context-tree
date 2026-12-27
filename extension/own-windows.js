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
// Firefox puts a blank tab there instead. Returns whether the window is gone.
async function closeEmptiedWindow(windowId) {
  const [tab, ...others] = await browser.tabs.query({windowId});
  if (!tab) return true;
  if (others.length || !(await isUnusedBlank(tab.id))) return false;
  if ((await browser.tabs.query({windowId})).length > 1) return false;
  await browser.windows.remove(windowId).catch(() => {});
  return true;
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
  await closeEmptiedWindow(windowId);
}
