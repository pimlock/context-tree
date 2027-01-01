"use strict";

// Saved pages that are newer than those in a window that is older than its context (see auto-save.js). Parking, switching
// and archiving the window would replace them, so the user is asked first, and can keep them.

// Window session value: {id, since}. `id` is eight random letters and digits that tell the window's pages from those of
// others, and `since` the last time that the window became its context's current one. While it is that, no other window
// changes a saved page, so a page that another one changed later is newer than what this window had. Both stay after a
// restart and when Firefox brings the window back, unlike its names (NAMES_KEY), of which every save by the user gives it a new
// one. A window that comes back twice, or in an older state after a crash, has the same `id`, and then nothing is asked. They
// say nothing about the user, as Firefox keeps them also when the add-on is removed.
// The window's record (window-records.js) has the value too, as `pageOrigin`.
const ORIGIN_KEY = "pageOrigin";

async function originOf(windowId) {
  if (!knownWindow(windowId)?.pageOrigin) {
    const stored = await browser.sessions
      .getWindowValue(windowId, ORIGIN_KEY)
      .catch(reportUnlessGone("originOf", null));
    const record = stored && windowRecord(windowId);
    if (record) record.pageOrigin = stored;
  }
  return knownWindow(windowId)?.pageOrigin ?? null;
}

// The same for the current window, which gets one. `isSaved`: the user has just saved it. Null if Firefox doesn't store it,
// as pages are not marked with a value that only this run knows.
async function currentOrigin(windowId, isSaved = false) {
  const known = await originOf(windowId);
  if (known && !isSaved) return known;
  const origin = {id: known?.id ?? crypto.randomUUID().slice(0, 8), since: Date.now()};
  try {
    await browser.sessions.setWindowValue(windowId, ORIGIN_KEY, origin);
  } catch (error) {
    if (!isGoneError(error)) reportFailure("currentOrigin", error);
    return known;
  }
  const record = windowRecord(windowId);
  if (record) record.pageOrigin = origin;
  return origin;
}

// A saved page that changed since its tab was first saved says where and when, in `pageFrom`: the window's `id` and the time.
// How late a tab was used can't tell which page is newer: a window can go on to a page right before it closes, too late to
// be saved, and the old one is looked at later. Data from 0.34.0 and before don't have it, and nothing is asked about them.
// Nor about a changed page that `isFrom` doesn't know: the user parked an older window as it is, and nobody knows how old
// its pages are.
/**
 * @param {SavedTab[]} tabs @param {SavedTab[]} [savedTabs] @param {{id: string}} [origin]
 * @param {(id: string) => boolean} [isFrom]
 */
function withPageOrigins(tabs, savedTabs = [], origin, isFrom = () => true) {
  const saved = new Map(savedTabs.map(node => [node.id, node]));
  const here = origin && `${origin.id} ${Date.now()}`;
  return tabs.map(({pageFrom: _, ...node}) => {
    const known = saved.get(node.id);
    const isChanged = known && known.url !== node.url;
    const from = isChanged ? isFrom(node.id) && here : known?.pageFrom;
    return from ? {...node, pageFrom: from} : node;
  });
}

// Whether another window changed the saved page after this one was the current one. Null if that is not known.
function isChangedElsewhere({pageFrom}, origin) {
  if (!pageFrom || !origin) return null;
  const [id, time] = pageFrom.split(" ");
  return id !== origin.id && Number(time) > origin.since;
}

// Whether the saved page is surely from before this window was last the current one. A window that 0.34.0 parked can't tell,
// and one that Firefox brought back in an older state after a crash can lack pages that it saved itself.
function isOlderPage({pageFrom}, origin) {
  return Boolean(pageFrom && origin) && Number(pageFrom.split(" ")[1]) <= origin.since;
}

// Stable IDs of the window's tabs that show a page which is newer than the saved one: that one is from before this window was
// the current one, or nobody changed it and the user went on here. In the current window, that is so for every page that
// changed.
async function tabsGoneOn(windowId, context, tree) {
  if (!context.tabs?.length || (await isCurrentWindow(windowId, context))) return new Set(tree.map(({id}) => id));
  const saved = new Map(context.tabs.map(node => [node.id, node]));
  const origin = await originOf(windowId);
  const gone = new Set();
  for (const {id, tabId, url} of tree) {
    const first = firstLooks.get(tabId);
    const isElsewhere = saved.has(id) ? isChangedElsewhere(saved.get(id), origin) : false;
    const hasGoneOn = first && (await pageHash(first.salt, url)) !== first.page;
    if (isElsewhere === false || (isElsewhere === null && hasGoneOn)) gone.add(id);
  }
  return gone;
}

// The context has the pages that the user didn't keep from these tabs of an older window now.
async function takeUnkeptPages(contextId, tree, {pages}) {
  for (const {id, tabId} of tree) {
    if (pages.has(id)) continue;
    await forgetFirstLook(tabId);
    sourcesOf(contextId).set(id, tabId);
  }
}

// The context's other windows that are current. There is one at most.
function currentWindowsBeside(windowId, contextId) {
  return [...windowRecords].flatMap(([id, {saved}]) =>
    id !== windowId && saved?.contextId === contextId && saved.isCurrent ? [id] : [],
  );
}

// The context now has pages from another window, so these are older ones, also when the user kept what was newer. The next
// save looks at their tabs, before the user goes on there (`takeFirstLook`).
function makeOlder(windowIds) {
  for (const id of windowIds) {
    if (savedWindow(id)) savedWindow(id).isCurrent = false;
    noteWindowChange(id);
  }
}

// Whether a saved page is surely later than the one that the tab with the same ID, `node`, shows: another window changed it
// after this one was the current one, and the user has not gone on in this one since. In doubt it isn't: a wrong question is
// worse than none.
async function isNewerPage(saved, node, origin) {
  // A tab that Firefox brings back is about:blank until its page loads.
  if (saved.url === node.url || isBlankTab(saved) || node.url === "about:blank") return false;
  if (!isChangedElsewhere(saved, origin)) return false;
  const first =
    firstLooks.get(node.tabId) ?? (await readFirstLook(node.tabId).catch(reportUnlessGone("isNewerPage", null)));
  // No page that changed by itself, in a tab that nobody looked at.
  const usedAt = first?.usedAt ?? earlierUses.get(node.tabId) ?? node.lastUsedAt ?? 0;
  if ((saved.lastUsedAt ?? 0) <= usedAt) return false;
  // Without a first look, no save has looked at the tab yet, or it is blank.
  return !first || (await pageHash(first.salt, node.url)) === first.page;
}

// The saved tabs whose newer pages parking the window would replace: {pages, isUnsure}. `isUnsure`: it would also replace
// pages that nobody knows the age of. A page that another window of the context shows is no loss. Reads and changes nothing.
async function newerPages(windowId, context) {
  const none = {pages: [], isUnsure: false};
  if (!context?.tabs?.length || returningWindow(windowId)) return none;
  // After a crash, a window counts as older until its pages have loaded, although it can be the current one.
  if (savedWindow(windowId)?.isUndecided || !(await isOlderWindow(windowId, context))) return none;
  const tree = new Map(withKnownAddresses(await windowTree(windowId, false, false)).map(node => [node.id, node]));
  const elsewhere = await tabsOf(await otherWindows(windowId, context.id));
  const origin = await originOf(windowId);
  const pages = [];
  let isUnsure = false;
  for (const saved of context.tabs) {
    const node = tree.get(saved.id);
    if (!node || elsewhere.has(saved.id)) continue;
    if (await isNewerPage(saved, node, origin)) pages.push(saved);
    else if (saved.url !== node.url && !isBlankTab(saved) && node.url !== "about:blank")
      isUnsure ||= !isOlderPage(saved, origin);
  }
  return {pages, isUnsure};
}

const titlesOf = tabs => tabs.map(({id, title, url}) => ({id, title: title || url}));

// What a page asks before it parks the window: {drops, newerPages}, both as {id, title}, and `mayReplacePages`, whether other
// pages can be newer too.
async function parkingLoss(windowId, context) {
  const drops = await tabsParkingDrops(windowId, context);
  const {pages, isUnsure} = await newerPages(windowId, context);
  return {drops: titlesOf(drops), newerPages: titlesOf(pages), mayReplacePages: isUnsure};
}

// Throws unless the user agreed to lose what parking would take away: `drops` holds the stable IDs of the tabs that were
// shown, and `replaces` those of the pages. With `keeps`, nothing of an older window's context goes. Returns then what
// `capture` keeps: {tabs, pages}.
/**
 * @param {number} windowId @param {SavedContext} context
 * @param {{drops?: string[], replaces?: string[], keeps?: boolean}} [agreed]
 */
async function checkParkingLoss(windowId, context, {drops, replaces = [], keeps = false} = {}) {
  if (keeps && context?.tabs?.length && !returningWindow(windowId)) {
    if (!(await isCurrentWindow(windowId, context))) {
      const tabs = new Set((await tabsParkingDrops(windowId, context)).map(({id}) => id));
      const {pages} = await newerPages(windowId, context);
      return {tabs, pages: new Map(pages.map(node => [node.id, node]))};
    }
  }
  await checkParkingDrops(windowId, context, drops);
  const newer = (await newerPages(windowId, context)).pages.filter(({id}) => !replaces.includes(id));
  invariant(!newer.length, "savedPagesNewer", String(newer.length));
  return null;
}

// The window's tabs with the newer pages that the user keeps, with the names and notes that belong to them, or
// that the user changed later here.
function withKeptPages(tabs, {pages}, context) {
  return tabs.map(node => {
    const saved = pages.get(node.id);
    if (!saved) return node;
    const kept = withEdits(saved, olderEdits(saved, node, context));
    const {url, title, pageTitle, cookieStoreId, lastUsedAt, label, note, folded, editedAt} = kept;
    return {...node, url, title, pageTitle, cookieStoreId, lastUsedAt, label, note, folded, editedAt};
  });
}
