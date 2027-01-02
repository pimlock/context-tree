"use strict";

// Other tabs with the page that a new tab opened. The sidebar and the palette offer to go to one and close the new tab.
// Only the first page of a new tab counts, so a tab that goes on to another page never asks. Nothing is looked up until the
// user views such a tab.

// A link can lead through other addresses before the page that it is for. Those that come this soon after the first one are
// part of opening the tab.
const REDIRECT_MS = 5000;
// Native ID of a tab that opened since the background started -> {url, until, openerTabId}: its first page, or null before that, and
// until when another address replaces it. The tab leaves the map when it goes on to another page. With `isAlone`, no other tab
// had the page when the user came to it, and it is not looked up again.
const newPages = new Map();

// Pages of the browser and of add-ons don't count, such as the one that an empty new tab shows.
const COPY_URL = /^(https?|file):/;

function noteNewPage(tabId, url) {
  const page = newPages.get(tabId);
  if (!page || page.url === url) return;
  const {openerTabId} = page;
  if (!page.url) {
    if (!COPY_URL.test(url)) return;
    newPages.set(tabId, {url, until: Date.now() + REDIRECT_MS});
    if (openerTabId !== undefined) void leaveOutDuplicate(tabId, url, openerTabId);
  } else if (COPY_URL.test(url) && Date.now() <= page.until) newPages.set(tabId, {url, until: page.until});
  else newPages.delete(tabId);
}

// Firefox's own Duplicate Tab makes the copied tab the opener. It gives the copy the other tab's stored value only once the
// page answers, and while that works, the background has stored one of its own before. So the address tells. A link from
// a page to itself looks the same, and there the user knows where the page is.
async function leaveOutDuplicate(tabId, url, openerTabId) {
  const opener = await browser.tabs.get(openerTabId).catch(reportUnlessGone("leaveOutDuplicate", null));
  if (opener && treeUrl(opener.url) === url && newPages.has(tabId)) givenTabs.add(tabId);
}

function hasNewPage(tabId) {
  const page = newPages.get(tabId);
  return Boolean(page?.url) && !page.isAlone && !givenTabs.has(tabId);
}

browser.tabs.onCreated.addListener(tab => {
  if (tab.incognito || isReopenedUnloaded(tab)) return;
  newPages.set(tab.id, {url: null, until: 0, openerTabId: tab.openerTabId});
  noteNewPage(tab.id, tab.url);
});
browser.tabs.onUpdated.addListener(
  (tabId, changes) => {
    if (changes.url) noteNewPage(tabId, changes.url);
  },
  {properties: ["url"]},
);
browser.tabs.onRemoved.addListener(tabId => newPages.delete(tabId));

// The other tabs with the page of a tab of the tree, open or saved in a parked context: those of its window first, then the
// other open ones, and the latest viewed first in each. A page in another container can be another account's, so it is not
// the same.
async function copiesOf(tab) {
  if (!COPY_URL.test(tab.url)) return [];
  const container = tab.cookieStoreId ?? NO_CONTAINER;
  const isCopy = (url, cookieStoreId) => url === tab.url && (cookieStoreId ?? NO_CONTAINER) === container;
  const [windows, items, open] = await Promise.all([openWindows(), contexts(), browser.tabs.query({})]);
  const others = open.filter(({id}) => id !== tab.tabId && !removedTabIds.has(id));
  const windowIds = new Set(
    others.filter(({url, cookieStoreId}) => isCopy(treeUrl(url), cookieStoreId)).map(({windowId}) => windowId),
  );
  const describe = (tree, windowId, contextId) =>
    tree
      .filter(node => (windowId === null || node.tabId !== tab.tabId) && isCopy(node.url, node.cookieStoreId))
      .map(node => ({
        tabId: node.id,
        windowId,
        contextId,
        contextName: items[contextId]?.name ?? null,
        parentTitle: tree.find(({id}) => id === node.parentId)?.title ?? null,
        lastUsedAt: node.lastUsedAt ?? null,
      }));
  const copies = [];
  for (const {id, contextId} of windows) {
    if (windowIds.has(id)) copies.push(...describe(await windowTree(id), id, contextId));
  }
  for (const context of Object.values(items)) {
    if (!windows.some(win => win.contextId === context.id)) copies.push(...describe(context.tabs, null, context.id));
  }
  const place = ({windowId}) => (windowId === null ? 2 : windowId === tab.windowId ? 0 : 1);
  return copies.sort((a, b) => place(a) - place(b) || compareUses(a.lastUsedAt, b.lastUsedAt));
}

// The copies of the window's current tab, if that is a new one or `any` is set.
/** @param {MethodParams<"tab.copies">} params */
async function currentTabCopies({windowId, any}) {
  const tab = (await windowTree(windowId)).find(node => node.active);
  if (!tab || !(any === true || hasNewPage(tab.tabId))) return {tabId: tab?.id ?? null, copies: []};
  const page = newPages.get(tab.tabId);
  const copies = await copiesOf({...tab, windowId});
  // It can have gone on to another page meanwhile.
  if (page && !copies.length && page.url === tab.url) page.isAlone = true;
  return {tabId: tab.id, copies};
}

/** @param {MethodParams<"tab.copies.dismiss">} params */
async function dismissTabCopies({windowId, tabId}) {
  const tab = (await windowTree(windowId)).find(node => node.id === tabId);
  if (tab) newPages.delete(tab.tabId);
  return {};
}

// Goes to a copy and then closes the tab. The copy can have gone on to another page or closed since it was listed, and then
// the tab is the only one with the page, so it stays.
/** @param {MethodParams<"tab.copies.go">} params @param {QueueTurn} [turn] */
async function goToTabCopy({windowId, tabId, copy}, turn) {
  const tab = (await windowTree(windowId)).find(node => node.id === tabId);
  invariant(tab, "tabMissing");
  const copies = (await copiesOf({...tab, windowId})).filter(other => other.tabId === copy?.tabId);
  // A context that was parked can be open by now.
  const found =
    copies.find(other => other.windowId === copy.windowId && other.contextId === copy.contextId) ??
    copies.find(other => other.contextId && other.contextId === copy.contextId);
  invariant(found, "tabCopyGone");
  const target = found.windowId === null ? {contextId: found.contextId} : {windowId: found.windowId};
  const shown = await revealTab({...target, tabId: found.tabId});
  const {closed, record} = await closeTabs({windowId, tabIds: [tabId], record: true}, turn);
  return {...shown, closed, record};
}
