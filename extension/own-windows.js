"use strict";

// Closes the windows and blank tabs that Context Tree opened for itself, without anything that the user did in them.
// Only tabs are closed here, never a window as a whole: it closes with its last tab, and stays with one that the user has
// just opened, whatever the moment.

// Whether nobody has done anything with a blank tab. Just after it opens it loads for a moment, and so does an address
// that the user has typed there.
async function isUnusedBlank(tabId, waitMs = 1000) {
  const tab = await browser.tabs.get(tabId).catch(reportUnlessGone("isUnusedBlank", null));
  if (!tab) return false;
  if ((tab.status === "loading" || awaitsSite(tab)) && NEW_TAB_URLS.has(tab.url)) {
    if (waitMs <= 0) return false;
    await new Promise(resolve => setTimeout(resolve, ADDRESS_POLL_MS));
    return isUnusedBlank(tabId, waitMs - ADDRESS_POLL_MS);
  }
  const {label, note} = (await readTabNode(tab).catch(reportUnlessGone("isUnusedBlank: read the node", null))) ?? {};
  // Looked at last, right before it closes.
  const latest = await browser.tabs.get(tabId).catch(reportUnlessGone("isUnusedBlank: look again", null));
  return latest !== null && isUntouchedBlank(latest, {url: latest.url, label, note});
}

// Closes a blank tab, unless it was used. Returns whether it is gone.
async function closeOwnBlank(tabId) {
  if (await isUnusedBlank(tabId)) await browser.tabs.remove(tabId).catch(reportUnlessGone("closeOwnBlank"));
  return !(await browser.tabs.get(tabId).catch(reportUnlessGone("closeOwnBlank: look for the tab", null)));
}

// Closes a window whose last tab has just closed, if it is still there: when browser.tabs.closeWindowWithLastTab is false,
// Firefox puts a new tab there instead. `before` holds the native IDs of the tabs that were there until then. Returns
// whether the window is gone. With `canWait`, it can also close later.
async function closeEmptiedWindow(windowId, before, canWait = false) {
  const [tab, ...others] = await browser.tabs.query({windowId});
  if (!tab) return true;
  if (others.length) return false;
  if (!(await isUnusedBlank(tab.id))) return !before.has(tab.id) && closeNewTabPage(windowId, tab.id, canWait);
  if ((await browser.tabs.query({windowId})).length > 1) return false;
  await browser.windows.remove(windowId).catch(reportUnlessGone("closeEmptiedWindow"));
  return true;
}

// The tabs with these IDs, in that order, if the window has no others and nobody has done anything with them. Otherwise null.
async function untouchedTabs(windowId, ids) {
  const [tabId] = ids;
  const {label, note} = (await readTabNode({id: tabId, windowId}).catch(reportUnlessGone("untouchedTabs", null))) ?? {};
  const tabs = new Map((await browser.tabs.query({windowId})).map(tab => [tab.id, tab]));
  const isTouched = tab => !tab || tab.pinned || tab.groupId > 0;
  const found = ids.map(id => tabs.get(id));
  return label || note || tabs.size !== ids.length || found.some(isTouched) ? null : found;
}

// Whether `page` is where new tabs go, by the addresses of others. Extensions can put something behind the # that is
// different each time. What is there can also name one of their other pages, so then two new tabs have to differ too, and
// each needs a digit there, as a time or a random value has.
function isNewTabPage(page, samples) {
  if (samples.includes(page)) return true;
  const addresses = [page, ...samples];
  const isVarying = url => /^moz-extension:[^#]*#.*\d/.test(url);
  const [base, ...bases] = addresses.map(url => url.split("#")[0]);
  const isSamePage = bases.every(other => other === base) && addresses.every(isVarying);
  return isSamePage && samples.length > 1 && new Set(addresses).size === addresses.length;
}

// The same for a window whose new tab shows a page that another extension has for new tabs: its own, or a site that it goes
// on to. The user can also have opened a page there, and nothing tells them apart. So other new tabs open beside it to
// compare. In doubt the window stays.
//
// A request waits two seconds for the pages. With `canWait`, the comparison goes on after that while they load, for a
// minute at most, and the window closes then, unless the user has been in it.
async function closeNewTabPage(windowId, tabId, canWait) {
  const closedBefore = new Set((await browser.sessions.getRecentlyClosed()).map(closedSessionId));
  const opened = [];
  const open = async options => {
    const tab = await browser.tabs
      .create({windowId, active: false, ...options})
      .catch(reportUnlessGone("closeNewTabPage: open a tab", null));
    if (tab) opened.push(tab.id);
    return tab?.id;
  };
  const look = () => untouchedTabs(windowId, [tabId, ...opened]);
  // A page that still loads can also be an address that the user has typed.
  const isShown = tab => tab.status === "complete" && tab.url !== "about:blank";
  // The page that new tabs show, if this one does too.
  const compare = async (waitMs, pollMs, isUnseen = async () => true) => {
    for (let waited = 0; waited < waitMs; waited += pollMs) {
      const tabs = (await isUnseen()) && (await look());
      if (!tabs) return undefined;
      if (tabs.every(isShown)) {
        const [url, ...samples] = tabs.map(tab => tab.url);
        if (isNewTabPage(url, samples)) return url;
        // Firefox's own new tab page doesn't go on to another one.
        if (samples.some(sample => NEW_TAB_URLS.has(sample))) return undefined;
        if (samples.length === 1 && url.split("#")[0] === samples[0].split("#")[0]) await open();
      }
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
    return undefined;
  };
  const close = page => closeComparedTabs(windowId, tabId, {page, opened, open, look, isShown, closedBefore});
  if (!(await open())) return false;
  const page = await compare(2000, ADDRESS_POLL_MS);
  const isLoading = canWait && page === undefined && (await look())?.some(tab => !isShown(tab));
  if (!isLoading) return close(page);
  const isUnseen = async () => (await focusedWindowId()) !== windowId;
  void compare(60000, 500, isUnseen)
    .then(found => serialize(async () => close((await isUnseen()) ? found : undefined)))
    .catch(reportUnlessGone("closeNewTabPage: after the pages loaded"));
  return false;
}

// Closes the window if its new tab shows `page`, as the tabs do that were opened to compare, `opened`. Otherwise only
// those. Returns whether the window is gone.
async function closeComparedTabs(windowId, tabId, {page, opened, open, look, isShown, closedBefore}) {
  const pages = [...opened];
  if (page !== undefined) {
    // Firefox lists a closed window, and drops its oldest one for that, unless only a blank tab is left in it.
    const blankId = await open({url: "about:blank"});
    const tab = blankId && (await look())?.[0];
    if (tab?.url === page && isShown(tab)) {
      pages.unshift(tabId);
      await browser.tabs.remove(pages).catch(reportUnlessGone("closeComparedTabs: close the pages"));
      const isUnused = await isUnusedBlank(blankId);
      const [last, ...others] = await browser.tabs.query({windowId});
      if (isUnused && !others.length && isUntouchedBlank(last, last)) {
        await browser.windows.remove(windowId).catch(reportUnlessGone("closeComparedTabs: close the window"));
        return true;
      }
    }
  }
  const left = (await browser.tabs.query({windowId})).filter(({id}) => id !== tabId && opened.includes(id));
  // The user has come between. Firefox offers to reopen pages that have closed.
  const urls = new Set(left.map(({url}) => url).concat(page ?? []));
  for (const {id} of left) {
    if (pages.includes(id)) await browser.tabs.remove(id).catch(reportUnlessGone("closeComparedTabs: close a page"));
    else if ((await browser.tabs.query({windowId})).length > 1) await closeOwnBlank(id);
  }
  void forgetClosedPages(windowId, urls, closedBefore).catch(reportUnlessGone("closeComparedTabs: forget pages"));
  return false;
}

/** @param {browser.sessions.Session} session */
const closedSessionId = ({tab, window}) => (tab ?? window).sessionId;

// Takes the pages of ours that have closed since in a window out of Firefox's list. They come there a little later.
async function forgetClosedPages(windowId, urls, before, waitMs = 500) {
  for (const entry of await browser.sessions.getRecentlyClosed()) {
    const {tab} = entry;
    const isOurs = tab?.windowId === windowId && urls.has(tab.url) && !before.has(closedSessionId(entry));
    if (isOurs) await browser.sessions.forgetClosedTab(windowId, tab.sessionId);
  }
  if (waitMs <= 0) return;
  await new Promise(resolve => setTimeout(resolve, ADDRESS_POLL_MS));
  await forgetClosedPages(windowId, urls, before, waitMs - ADDRESS_POLL_MS);
}

// Takes back a window that was opened for something that failed: closes its blank tab `blankId` and the tabs that were
// opened in it, `pages`, which are still saved. With something of the user's in it, the window stays, without a context.
/** @param {number} windowId @param {{blankId?: number, pages?: number[]}} own */
async function closeOwnWindow(windowId, {blankId, pages = []}) {
  // First, so that its tabs don't count as closed by the user.
  await browser.sessions.setWindowValue(windowId, WINDOW_KEY, "").catch(reportUnlessGone("closeOwnWindow: unbind"));
  const record = knownWindow(windowId);
  if (record) record.saved = undefined;
  endWindowWait(windowId);
  const here = new Set((await browser.tabs.query({windowId})).map(tab => tab.id));
  const closing = pages.filter(id => here.has(id));
  if (here.has(blankId) && (await isUnusedBlank(blankId))) closing.push(blankId);
  if (!closing.length) return;
  await browser.tabs.remove(closing);
  await closeEmptiedWindow(windowId, here);
}
