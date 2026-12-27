"use strict";

// Saved pages that are newer than those in a window that is older than its context (see auto-save.js). Parking, switching
// and archiving the window would replace them, so the user is asked first, and can keep them.

// The start of a window's name (NAMES_KEY), which is enough to tell a few windows apart.
const originOf = name => name?.slice(0, 8);

// A saved page that changed since its tab was first saved has the window that it is from, `pageFrom`. Times can't tell that: a
// window can go on to a page right before it closes, too late to be saved, and an older one is looked at later. Data from
// before 0.34.0 don't have it, and nothing is asked about them. Nor about a changed page that `isFrom` doesn't know: the user
// parked an older window as it is, and nobody knows how old its pages are.
function withPageOrigins(tabs, savedTabs = [], name, isFrom = () => true) {
  const saved = new Map(savedTabs.map(node => [node.id, node]));
  return tabs.map(({pageFrom: _, ...node}) => {
    const known = saved.get(node.id);
    const isChanged = known && known.url !== node.url;
    const from = isChanged ? isFrom(node.id) && originOf(name) : known?.pageFrom;
    return from ? {...node, pageFrom: from} : node;
  });
}

// Stable IDs of the window's tabs in which the user went on to another page there, in a window that is older than its
// context. In the current window, that is so for every page that changed.
async function tabsGoneOn(windowId, context, tree) {
  if (!context.tabs?.length || (await isCurrentWindow(windowId, context))) return new Set(tree.map(({id}) => id));
  const gone = new Set();
  for (const {id, tabId, url} of tree) {
    const first = firstLooks.get(tabId);
    if (first && (await pageHash(first.salt, url)) !== first.page) gone.add(id);
  }
  return gone;
}

// Whether a saved page is surely later than the one that the tab with the same ID, `node`, shows: it is from another window
// than this one, whose names are `names`, the tab was used there after this window was, and the user has not gone on in
// this one since. In doubt it isn't: a wrong question is worse than none.
async function isNewerPage(saved, node, names) {
  // A tab that Firefox brings back is about:blank until its page loads.
  if (saved.url === node.url || isBlankTab(saved) || node.url === "about:blank") return false;
  if (!saved.pageFrom || names.some(name => originOf(name) === saved.pageFrom)) return false;
  const first = firstLooks.get(node.tabId) ?? (await readFirstLook(node.tabId).catch(() => null));
  const savedUse = saved.lastUsedAt ?? 0;
  if (first) return savedUse > first.usedAt && (await pageHash(first.salt, node.url)) === first.page;
  // No save has looked at the tab yet, or it is blank.
  return savedUse > (earlierUses.get(node.tabId) ?? node.lastUsedAt ?? 0);
}

async function namesOf(windowId) {
  const {names} = savedWindows.get(windowId) ?? {};
  return names ?? (await browser.sessions.getWindowValue(windowId, NAMES_KEY).catch(() => null)) ?? [];
}

// The saved tabs whose newer pages parking the window would replace. A page that another window of the context shows is no
// loss. Reads and changes nothing.
async function newerPages(windowId, context) {
  if (!context?.tabs?.length || returningWindows.has(windowId)) return [];
  // After a crash, a window counts as older until its pages have loaded, although it can be the current one.
  if (savedWindows.get(windowId)?.isUndecided || !(await isOlderWindow(windowId, context))) return [];
  const tree = new Map(withKnownAddresses(await windowTree(windowId, false, false)).map(node => [node.id, node]));
  const elsewhere = await tabsOf(await otherWindows(windowId, context.id));
  const names = await namesOf(windowId);
  const newer = [];
  for (const saved of context.tabs) {
    const node = tree.get(saved.id);
    if (node && !elsewhere.has(saved.id) && (await isNewerPage(saved, node, names))) newer.push(saved);
  }
  return newer;
}

const titlesOf = tabs => tabs.map(({id, title, url}) => ({id, title: title || url}));

// What a page asks before it parks the window: {drops, newerPages}, both as {id, title}.
async function parkingLoss(windowId, context) {
  const [drops, pages] = [await tabsParkingDrops(windowId, context), await newerPages(windowId, context)];
  return {drops: titlesOf(drops), newerPages: titlesOf(pages)};
}

// Throws unless the user agreed to lose what parking would take away: `drops` holds the stable IDs of the tabs that were
// shown, and `replaces` those of the pages. With `keeps`, nothing of an older window's context goes. Returns then what
// `capture` keeps: {tabs, pages}.
async function checkParkingLoss(windowId, context, {drops, replaces = [], keeps = false} = {}) {
  if (keeps && context?.tabs?.length && !returningWindows.has(windowId)) {
    if (!(await isCurrentWindow(windowId, context))) {
      const tabs = new Set((await tabsParkingDrops(windowId, context)).map(({id}) => id));
      return {tabs, pages: new Map((await newerPages(windowId, context)).map(node => [node.id, node]))};
    }
  }
  await checkParkingDrops(windowId, context, drops);
  const newer = (await newerPages(windowId, context)).filter(({id}) => !replaces.includes(id));
  invariant(!newer.length, "savedPagesNewer", String(newer.length));
  return null;
}

// The window's tabs with the newer pages that the user keeps, with the names and notes that belong to them.
function withKeptPages(tabs, {pages}, savedTime) {
  return tabs.map(node => {
    const saved = pages.get(node.id);
    if (!saved) return node;
    const {url, title, pageTitle, cookieStoreId, lastUsedAt, label, note} = withUserEdits(saved, node, savedTime);
    return {...node, url, title, pageTitle, cookieStoreId, lastUsedAt, label, note};
  });
}
