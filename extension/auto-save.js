"use strict";

// Saves open contexts by themselves: after a change in a window that is bound to a context, its tabs are saved into it.
//
// A saved tab that isn't open stays saved, in its place, so a window that is closing or coming back, and shows only some
// of its tabs, never leaves the context with less than it had. An auto-save drops a tab only when it moved to another
// context's window and is saved there, or when the user closed it, its window is still open, and nothing but an auto-save
// had saved it. Parking, switching, moving tabs and approved batches save the window as it is (`capture`), and the tabs
// they save stay until the next such save.
//
// A saved tab that only an auto-save had saved has `autoSaved: true`. Without it, as in contexts saved before auto-save
// existed, the tab counts as saved by the user.
//
// A context has at most one current window: the one it was last opened in, or that the user last saved. Firefox can bring
// back other windows of it, which are older. What the context has saved wins over them, whatever the field: an auto-save
// takes a saved tab's data only from the open tab that they came from (`sourceTabs`). An older window adds the tabs that
// the context does not have, and the names, notes and folding that the user changes in it, unless the current window has
// that tab open too. The rest waits until the user saves or parks that window.
//
// A window whose context has no saved tabs is saved by returned-windows.js. Requests, parking and moving run in the
// background's queue, and so does an auto-save, which therefore never sees one of them half-way. A park that waits for the
// answer to a page's leave prompt lets the queue go on, and puts off the saves of its window and context (`putsOffSave`).

// A burst of changes is saved once, when it has been quiet for this long, or has lasted for AUTO_SAVE_BURST_MS.
const AUTO_SAVE_QUIET_MS = 500;
const AUTO_SAVE_BURST_MS = 5000;
// A page can change its title all the time, and the user can switch tabs all the time. Alone, such changes wait this
// long, as Firefox's own session store does.
const AUTO_SAVE_MINOR_MS = 15000;

// A write stores all tabs of a context, and one with 12,000 tabs took about half a second. After a slow save the next one
// waits this many times as long, up to AUTO_SAVE_BURST_MS, so that saving never takes up the background's time.
const AUTO_SAVE_REST = 10;

// What is known about one window is in its record (window-records.js), where a comment says what each field holds:
// `isClosing`, `isNew`, `closedInWindow`, `userClosedTabs`, `droppableTabs` and `saved`. The collections here that are by
// a window's ID say why they are not there.

// The windows with a change to save. Not in the records: a save takes all of them out at once. A window that has closed
// can come in, and goes with the next save.
const changedWindows = new Set();
// Window session value: stable IDs of saved tabs that the user closed in the window or dragged out of it. A saved tab that
// is neither open nor in this list is one that Firefox did not bring back, or that another window saved. Firefox stores the
// list with the window's tabs, so after a crash the two still belong together. Both can be from before a tab was opened
// again, so the context keeps the time of that with the tab, as `reopenedAt`, and a second value has the times of the
// closes: {stable ID: time}. 0.32 knows only the list, so its format stays.
const CLOSED_KEY = "closedTabs";
const CLOSED_TIMES_KEY = "closedTabTimes";
// How many of them are kept in a window without a context (`userClosedTabs` of its record).
const UNBOUND_CLOSED_LIMIT = 200;
// Window ID -> stable IDs of tabs that Firefox moved from it to another window. A tab that is only open elsewhere can be a
// copy, which Firefox makes with the same stable ID. Not in the records: when a tab closes that left two windows, the
// one that comes first here gets it (tabs.onRemoved), and the records are in another order.
const movedTabIds = new Map();
// Window session value: the same list, so that a tab leaves the context also when the background stops, or Firefox crashes,
// before that is saved. Firefox stores it with the window's tabs.
const MOVED_KEY = "movedTabs";
// Window ID -> a promise that ends when the stored list is in `movedTabIds`. Beside that map, as both go together.
const movedTabsRead = new Map();
// Context ID -> those of its window that has closed since, and that the context still has saved -> a promise of how it had
// them saved then (see `savedStates`). What the user has changed in one there since would be lost with it, so that one stays.
// No window of the context has to be open to save that they are gone. If the background stops before that, they stay saved.
const tabsLeftBehind = new Map();
// Native tab ID -> {page, salt, pinned, usedAt}: how a tab of an older window was when a save first looked at it, for a tab
// that the context has from elsewhere. Auto-saves leave its page alone, so this tells what the user changed there since. It
// is stored with the tab, and so holds after a restart. `usedAt` is its last use until then, without the one of a window
// that comes back and shows its tab. `page` is a hash of the address (`pageHash`): Firefox keeps the value after the tab
// has gone to another page and after the add-on is removed, and no address may be left there.
const firstLooks = new Map();
// Context ID -> stable ID of a saved tab -> native ID of the open tab that its data come from.
const sourceTabs = new Map();
// Window session value: the names of the window, at most two. A context stores the name of its current window with the
// `savedAt` it had then, as `window: {name, savedAt}`, in the same write as its tabs. So a window is current if the context
// has one of its names, and nothing else changed the context since.
//
// Firefox can lose the last seconds of a window's values, after a crash or when a window closes, so auto-saves leave the
// name alone. A window gets a new name only when it becomes the current one, or when the user saves it: what Firefox then
// has of it from before counts as older. The new name is stored first, next to the one that still counts, so that the window is
// the current one whichever of the two the context has.
//
// Firefox can crash before it has stored the new name. The context therefore also has the last few names that its window
// had before, as `window.earlier`. A window that has only one of those is the current one if saving it would change nothing
// (`isSavedAsItIs`), and otherwise an older one.
const NAMES_KEY = "contextWindow";
const EARLIER_NAMES = 5;
// Native tab ID -> when a tab was last used before the background first recorded a use of it. A window that comes back
// shows its tabs, which says nothing about how old it is.
const earlierUses = new Map();
// The first save after the background starts looks at the windows that are open then.
let isFirstSave = true;
// Native tab ID -> when Firefox last reported a new address for it.
const addressTimes = new Map();
// Native IDs of tabs with a new address whose title has not come yet.
const untitledTabs = new Set();
let changesSince = null;
let autoSaveDue = Infinity;
let autoSaveRestsUntil = 0;
let autoSaveTimer;
let autoSaveTimerAt = Infinity;

// What a save decided about the window (`saved` of its record), or undefined before one has looked at it.
function savedWindow(windowId) {
  return knownWindow(windowId)?.saved;
}

// For a save that nobody asked for, here or in returned-windows.js: whether the window must stay as it is saved, because
// a page keeps it, or another window of its context, from closing (`waitForClose` in background.js). It is saved once that
// is over.
/** @param {number} windowId @param {string | null} contextId */
function putsOffSave(windowId, contextId) {
  let isPutOff = false;
  for (const [id, close] of slowCloses) {
    if (id !== windowId && close.contextId !== contextId) continue;
    close.putOff.add(windowId);
    isPutOff = true;
  }
  return isPutOff;
}

// A minor change is saved after `wait` at the latest.
function noteWindowChange(windowId, minor = false, wait = AUTO_SAVE_MINOR_MS) {
  if (!Number.isInteger(windowId) || windowId < 0 || knownWindow(windowId)?.isClosing) return;
  changedWindows.add(windowId);
  const now = Date.now();
  if (minor) {
    autoSaveDue = Math.min(autoSaveDue, now + wait);
  } else {
    changesSince ??= now;
    const due = Math.min(now + AUTO_SAVE_QUIET_MS, changesSince + AUTO_SAVE_BURST_MS);
    autoSaveDue = Math.max(due, Math.min(autoSaveRestsUntil, now + AUTO_SAVE_BURST_MS));
  }
  scheduleAutoSave();
}

// A later change does not set the timer again. When the timer ends, it waits for the rest.
function scheduleAutoSave() {
  if (autoSaveTimerAt <= autoSaveDue) return;
  clearTimeout(autoSaveTimer);
  const due = autoSaveDue;
  autoSaveTimerAt = due;
  autoSaveTimer = setTimeout(
    () => {
      autoSaveTimerAt = Infinity;
      void serialize(() => saveChangedWindows(due)).catch(reportUnlessGone("auto-save"));
    },
    Math.max(0, due - Date.now()),
  );
}

async function saveChangedWindows(due) {
  if (autoSaveDue > due) return scheduleAutoSave();
  const windowIds = [...changedWindows];
  changedWindows.clear();
  changesSince = null;
  autoSaveDue = Infinity;
  const started = Date.now();
  try {
    const isWritten = await saveOpenContexts(windowIds);
    // Without a write it was slow only because the computer is busy, and waiting would leave a new page unsaved for longer.
    if (isWritten) autoSaveRestsUntil = Date.now() + (Date.now() - started) * AUTO_SAVE_REST;
  } catch (error) {
    if (!isGoneError(error)) reportFailure("saveChangedWindows", error);
    // For example a full disk. The windows are saved with a later change, or tried again after a while.
    for (const id of windowIds) noteWindowChange(id, true);
  }
}

function closedByUser(windowId) {
  if (!knownWindow(windowId)?.userClosedTabs) {
    const value = key => browser.sessions.getWindowValue(windowId, key).catch(reportUnlessGone("closedByUser", null));
    const read = ([ids, times]) => ({
      times: new Map((ids ?? []).map(id => [id, times?.[id] ?? 0])),
      isKept: Array.isArray(ids),
    });
    const closed = Promise.all([value(CLOSED_KEY), value(CLOSED_TIMES_KEY)]).then(read);
    const record = windowRecord(windowId);
    // The window has closed: what is read of it is not kept.
    if (!record) return closed;
    record.userClosedTabs = closed;
  }
  return knownWindow(windowId).userClosedTabs;
}

// The stable IDs of the tabs that went from the window to another one.
async function tabsMovedFrom(windowId) {
  // Nothing is kept for a window that has closed, and its stored list can no longer be read.
  if (hasClosed(windowId)) return new Set();
  if (!movedTabIds.has(windowId)) movedTabIds.set(windowId, new Set());
  const moved = movedTabIds.get(windowId);
  if (!movedTabsRead.has(windowId)) {
    const read = browser.sessions.getWindowValue(windowId, MOVED_KEY).catch(reportUnlessGone("tabsMovedFrom", null));
    movedTabsRead.set(
      windowId,
      read.then(ids => {
        for (const id of ids ?? []) moved.add(id);
      }),
    );
  }
  await movedTabsRead.get(windowId);
  return moved;
}

async function storeMovedTabs(windowId) {
  const moved = await tabsMovedFrom(windowId);
  await browser.sessions.setWindowValue(windowId, MOVED_KEY, [...moved]).catch(reportUnlessGone("storeMovedTabs"));
}

// Context Tree is about to move these tabs ({id, tabId}) out of a window of the context, in several steps. One that is
// still there counts as there.
async function noteTabsLeave(windowId, contextId, tabs) {
  const sources = sourcesOf(contextId);
  const moved = await tabsMovedFrom(windowId);
  for (const {id, tabId} of tabs) if (!sources.has(id) || sources.get(id) === tabId) moved.add(id);
  await storeMovedTabs(windowId);
}

// The window is closing.
function keepMovedTabs(windowId) {
  const contextId = savedWindow(windowId)?.contextId;
  const moved = movedTabIds.get(windowId);
  if (contextId && moved?.size) {
    if (!tabsLeftBehind.has(contextId)) tabsLeftBehind.set(contextId, new Map());
    const left = tabsLeftBehind.get(contextId);
    const ids = new Set(moved);
    const states = contexts().then(
      items => savedStates(items[contextId], ids),
      error => {
        reportFailure("keepMovedTabs", error);
        return savedStates(null, ids);
      },
    );
    for (const id of moved) left.set(id, states);
    // The other contexts can have them already, and nothing else would ask for a save then.
    for (const [id, {saved}] of windowRecords) if (saved && id !== windowId) noteWindowChange(id);
  }
  movedTabIds.delete(windowId);
  movedTabsRead.delete(windowId);
}

// How a context has these tabs saved, with all that the user can change in them there: `tabs` has the data, the group and
// the child tabs of each by its ID, and `order` the IDs of all its tabs.
function savedStates(context, ids) {
  const tabs = context?.tabs ?? [];
  const stateOf = ({active: _, ...node}) => ({
    data: JSON.stringify([node, context.groups?.find(group => group.id === node.groupId) ?? null]),
    children: new Set(tabs.flatMap(({id, parentId}) => (parentId === node.id ? [id] : []))),
  });
  return {
    tabs: new Map(tabs.flatMap(node => (ids.has(node.id) ? [[node.id, stateOf(node)]] : []))),
    order: tabs.map(({id}) => id),
  };
}

// Whether the user left a saved tab as it was. Tabs that are gone since don't count, nor do new ones except under it.
function isUntouched(id, before, now) {
  const [old, own] = [before.tabs.get(id), now.tabs.get(id)];
  if (!own || old?.data !== own.data || [...own.children].some(child => !old.children.has(child))) return false;
  const [known, left] = [new Set(before.order), new Set(now.order)];
  const placeIn = (order, others) => order.slice(0, order.indexOf(id)).filter(other => others.has(other));
  return placeIn(before.order, left).sort().join() === placeIn(now.order, known).sort().join();
}

// The user opened the context with these tabs, or saved them in it, since they left its window. They belong to it again.
function keepLeftTabs(contextId, tabs) {
  const left = tabsLeftBehind.get(contextId);
  if (left) for (const {id} of tabs) left.delete(id);
}

// Takes the tabs that left a window before it closed out of its context, once another context has them. As that is not a
// save of the context, its time stays, and with it which window is its current one. `savedIds` are those of the tabs that are
// being saved: only then can another context have got one. Returns whether anything changed.
async function dropTabsLeftBehind(items, open, live, savedIds) {
  let changed = false;
  for (const [contextId, left] of tabsLeftBehind) {
    const context = items[contextId];
    if (!context?.tabs.some(({id}) => left.has(id))) {
      tabsLeftBehind.delete(contextId);
      continue;
    }
    // Reading all windows takes long, and the tabs can stay like this for days.
    if (![...left.keys()].some(id => savedIds.has(id))) continue;
    const now = savedStates(context, left);
    for (const [id, states] of left) if (!isUntouched(id, await states, now)) left.delete(id);
    // Another window of the context can show the tab too.
    const here = await tabsOf(await otherWindows(null, contextId));
    const gone = new Set();
    for (const id of left.keys()) {
      if (!here.has(id) && (await open.savedElsewhere(id, contextId, items, live))) gone.add(id);
    }
    if (!gone.size) continue;
    const tabs = pruneTree(context.tabs, id => !gone.has(id));
    const activeId = (tabs.find(node => node.active) ?? tabs[0])?.id;
    const {groups: saved, ...rest} = context;
    const groups = groupsOf(tabs, saved);
    items[contextId] = {
      ...rest,
      ...(groups.length && {groups}),
      tabs: tabs.map(node => ({...node, active: node.id === activeId})),
    };
    const states = Promise.resolve(savedStates(items[contextId], left));
    for (const id of left.keys()) left.set(id, states);
    changed = true;
  }
  return changed;
}

// After a save: a window that was not part of it, as only the `saved` ones were, can have lost tabs to a context that has
// them now.
async function saveMovedTabs(saved = []) {
  if (![...movedTabIds].some(([windowId, moved]) => moved.size && !saved.includes(windowId))) return;
  const items = await contexts();
  const open = openTabFinder();
  for (const [windowId, moved] of movedTabIds) {
    if (saved.includes(windowId) || returningWindow(windowId)) continue;
    const contextId = moved.size && (await contextIdOf(windowId));
    if (!contextId || !Object.hasOwn(items, contextId)) continue;
    for (const {id} of items[contextId].tabs) {
      if (!moved.has(id) || !(await open.savedElsewhere(id, contextId, items, []))) continue;
      noteWindowChange(windowId);
      break;
    }
  }
}

function isClosedByUser({times}, {id, reopenedAt}) {
  return times.has(id) && times.get(id) >= (reopenedAt ?? 0);
}

async function storeClosedByUser(windowId, {times}) {
  const store = (key, value) =>
    browser.sessions.setWindowValue(windowId, key, value).catch(reportUnlessGone("storeClosedByUser"));
  await Promise.all([store(CLOSED_KEY, [...times.keys()]), store(CLOSED_TIMES_KEY, Object.fromEntries(times))]);
}

// Tabs that close together are written once.
async function noteClosedByUser(windowId, id) {
  const time = Date.now();
  const closed = await closedByUser(windowId);
  // The latest close comes last, also of a tab that closed before.
  closed.times.delete(id);
  closed.times.set(id, time);
  if (closed.isWriting) return;
  closed.isWriting = true;
  const isBound = await contextIdOf(windowId);
  closed.isWriting = false;
  if (isBound) return storeClosedByUser(windowId, closed);
  // No save drops them while the window has no context. It can be about to get one, so the last ones stay.
  for (const old of closed.times.keys()) {
    if (closed.times.size <= UNBOUND_CLOSED_LIMIT) break;
    closed.times.delete(old);
  }
}

// After a save: only tabs that are still saved count. A window that had no list gets one. Nobody knows about the tabs that
// it lacks by then, so they count as closed.
async function updateClosedByUser(windowId, saved, open) {
  const closed = await closedByUser(windowId);
  const ids = new Set(saved.map(node => node.id));
  const gone = [...closed.times.keys()].filter(id => !ids.has(id));
  if (closed.isKept && !gone.length) return;
  for (const id of gone) closed.times.delete(id);
  if (!closed.isKept) for (const id of ids) if (!open.has(id)) closed.times.set(id, Date.now());
  closed.isKept = true;
  await storeClosedByUser(windowId, closed);
}

// The saved tabs, with the time for those that the user had closed in the window and that were open there again when it was
// read, at `readAt`. A tab that has closed since then is closed.
async function withReopened(windowId, tabs, open, readAt) {
  const closed = await closedByUser(windowId);
  return tabs.map(node =>
    open.has(node.id) && isClosedByUser(closed, node) && closed.times.get(node.id) < readAt
      ? {...node, reopenedAt: readAt}
      : node,
  );
}

async function contextIdOf(windowId) {
  const stored = await browser.sessions.getWindowValue(windowId, WINDOW_KEY).catch(reportUnlessGone("contextIdOf"));
  return /** @type {string | undefined} */ (stored);
}

// Returns whether it stored anything.
async function saveOpenContexts(windowIds) {
  const isFirst = isFirstSave;
  isFirstSave = false;
  const bound = [];
  for (const {id, incognito} of await browser.windows.getAll({windowTypes: ["normal"]})) {
    if (incognito || !windowIds.includes(id)) continue;
    const contextId = await contextIdOf(id);
    if (contextId && !putsOffSave(id, contextId)) bound.push({windowId: id, contextId});
  }
  if (!bound.length) return false;
  const stored = await contexts();
  const items = ownById(stored);
  const live = [];
  let empty = false;
  for (const {windowId, contextId} of bound) {
    if (!Object.hasOwn(items, contextId)) continue;
    if (returningWindow(windowId) || !items[contextId].tabs.length) {
      // In an empty context, the user can have pinned or folded the blank tab since, and nothing else saves that. A window
      // that returns to its pages is looked at when they load, which takes too many reads to do it with every auto-save.
      if (items[contextId].tabs.every(isBlankTab)) empty = true;
      continue;
    }
    // It can have closed since the windows were listed, and then nothing is noted.
    if (knownWindow(windowId)?.isNew === undefined && !hasClosed(windowId)) {
      windowRecord(windowId).isNew = true;
      setTimeout(() => {
        const record = knownWindow(windowId);
        if (record?.isNew === undefined) return;
        record.isNew = false;
        noteWindowChange(windowId);
      }, RETURNED_WINDOW_WAIT_MS);
    }
    const known = savedWindow(windowId);
    if (known?.contextId !== contextId || known.isUndecided) await compareWindow(windowId, items[contextId], isFirst);
    try {
      const readAt = Date.now();
      const {tabs, groups} = (await liveContext(windowId)).live;
      if (tabs.length) live.push({windowId, contextId, tabs, groups, readAt});
    } catch (error) {
      if (!isGoneError(error)) reportFailure("saveOpenContexts: read a window", error);
      // It closed meanwhile, or it changes too fast to be read.
      noteWindowChange(windowId, true);
    }
  }
  let changed = false;
  const open = openTabFinder();
  const savedByUser = userSavedIds(items);
  const handled = [];
  for (const window of live) {
    const context = items[window.contextId];
    const closed = new Set(knownWindow(window.windowId)?.closedInWindow);
    const moved = await tabsMovedFrom(window.windowId);
    // The window closed since it was read. Its context keeps what it had.
    if (!savedWindow(window.windowId)) continue;
    const next = await withLiveTabs(context, window, {
      isElsewhere: async id => moved.has(id) && (await open.savedElsewhere(id, window.contextId, items, live)),
      isClosed: async id => closed.has(id) && !(await open.isOpen(id)),
      savedByUser,
    });
    const here = new Set(window.tabs.map(node => node.id));
    if (savedWindow(window.windowId)?.isCurrent)
      next.tabs = await withReopened(window.windowId, next.tabs, here, window.readAt);
    handled.push({windowId: window.windowId, closed});
    const record = windowRecord(window.windowId);
    if (record) record.droppableTabs = new Set(next.tabs.flatMap(node => (isDroppable(node) ? [node.id] : [])));
    if (sameSaved(next, context)) continue;
    items[context.id] = next;
    changed = true;
  }
  for (const contextId of new Set(live.map(window => window.contextId))) {
    const marked = withWindow(items[contextId]);
    const [before, now] = [items[contextId].window, marked.window];
    if (before?.name === now?.name && before?.savedAt === now?.savedAt) continue;
    items[contextId] = marked;
    changed = true;
  }
  // Looking for tabs that left another context takes reading everything again, so only when one of them was just saved here.
  const savedIds = new Set(live.flatMap(({contextId}) => items[contextId].tabs.map(node => node.id)));
  if (await dropTabsLeftBehind(items, open, live, savedIds)) changed = true;
  if (changed) {
    for (const {windowId} of live) {
      // Its tabs disappeared while they were read. The context keeps what it had. The other windows are read again.
      const isOpen =
        !knownWindow(windowId)?.isClosing &&
        (await browser.windows.get(windowId).catch(reportUnlessGone("saveOpenContexts: look for the window", null)));
      if (!isOpen) {
        for (const other of live) if (other.windowId !== windowId) noteWindowChange(other.windowId);
        return false;
      }
    }
    await storeContexts({saved: Object.values(items).filter(context => context !== stored[context.id])});
  }
  for (const {windowId, closed} of handled) for (const id of closed) knownWindow(windowId)?.closedInWindow?.delete(id);
  for (const {windowId, contextId, tabs} of live) {
    const saved = new Set(items[contextId].tabs.map(node => node.id));
    const here = new Set(tabs.map(node => node.id));
    const moved = await tabsMovedFrom(windowId);
    const settled = [...moved].filter(id => !saved.has(id) || here.has(id));
    for (const id of settled) moved.delete(id);
    if (settled.length) await storeMovedTabs(windowId);
    await updateClosedByUser(windowId, items[contextId].tabs, here);
  }
  if (empty) await saveReturnedContexts();
  const hasArrived = ([windowId, moved]) => !windowIds.includes(windowId) && [...moved].some(id => savedIds.has(id));
  if ([...movedTabIds].some(hasArrived)) await saveMovedTabs(windowIds);
  return changed;
}

// Decides whether a window that was not saved before, in this run of the background, is its context's current one.
async function compareWindow(windowId, context, isFirst) {
  const known = await browser.sessions
    .getWindowValue(windowId, NAMES_KEY)
    .catch(reportUnlessGone("compareWindow: read the names", null));
  const names = known ?? [];
  const {window} = context;
  const isNamed = Boolean(window) && window.savedAt === context.savedAt;
  let isSame = isNamed && names.includes(window.name);
  // No name tells when 0.30.0 or an earlier version saved the context, or opened this window, also after going back to it.
  if (!known || (!window && names.length)) {
    isSame = (await isOnlyWindow(windowId, context.id)) && (await isUpToDate(windowId, context, isFirst));
  }
  const isAsSaved = isSame || (await isCurrentAfterCrash(windowId, context, names));
  isSame = isAsSaved === true;
  const isCurrent = isSame && !currentWindow(context.id);
  const wasUndecided = savedWindow(windowId)?.isUndecided;
  const {earlier = []} = isCurrent && window ? window : {};
  const record = windowRecord(windowId);
  // The window has closed, so there is nothing to decide. The callers find that no save has looked at it.
  if (!record) return;
  record.saved = {
    contextId: context.id,
    isCurrent,
    name: names.at(-1),
    names,
    earlier,
    isUndecided: isAsSaved === null,
  };
  if (isCurrent && wasUndecided) for (const {tabId} of await windowTree(windowId)) await forgetFirstLook(tabId);
  // Its context was saved since, for example when the user changed a tab in it that had left this window. So that one stays.
  if (!isCurrent && isAsSaved === false) {
    const moved = await tabsMovedFrom(windowId);
    if (moved.size) {
      moved.clear();
      await storeMovedTabs(windowId);
    }
  }
  if (isCurrent && !names.length) await nameWindow(windowId, []);
  // Firefox can bring back a window twice, for example with Restore Previous Session. Only one of them keeps the name. A
  // window without any that is an older one stays that: an empty list says so.
  if (!isCurrent && (isSame || !known))
    await browser.sessions
      .setWindowValue(windowId, NAMES_KEY, [])
      .catch(reportUnlessGone("compareWindow: store the names"));
  // Firefox can have crashed before it stored the last changes. Since 0.31.0 a context has a name for its window, and is
  // saved right after each change, so without a time it is not the older one.
  if (!isCurrent || !context.tabs?.length) return;
  await keepNewerEdits(windowId, context, {keepsText: Boolean(window), isSameTab: true});
  await keepNewerGroups(windowId, context, await windowTree(windowId)).catch(
    reportUnlessGone("compareWindow: keep newer groups"),
  );
}

// Gives the window's tabs the names, notes and folding that the context has for them, where those are newer.
async function keepNewerEdits(windowId, context, options) {
  const saved = new Map(context.tabs.map(node => [node.id, node]));
  const since = timesSince(context);
  for (const node of await windowTree(windowId)) {
    if (!saved.has(node.id)) continue;
    const newer = newerEdits(saved.get(node.id), node, {prefers: "live", since, ...options});
    const isSame = field =>
      editedValue(newer, field) === editedValue(node, field) && editTime(newer, field) === editTime(node, field);
    if (USER_FIELDS.every(isSame)) continue;
    await writeOpenTabNode({...(await withStoredParent(node, windowId)), ...newer});
  }
}

// Whether a window that lacks its context's name is the current one all the same, because Firefox crashed before it had
// stored that name. Null if that is not known until its pages have loaded.
async function isCurrentAfterCrash(windowId, context, names) {
  const {window} = context;
  if (!window?.earlier?.some(name => names.includes(name)) || window.savedAt !== context.savedAt) return false;
  return (await isOnlyWindow(windowId, context.id)) && (await isSavedAsItIs(windowId, context));
}

// Whether the context has the window's tabs just as they are, and besides them only tabs that the user closed there. Null if
// it does so far, but Firefox does not show every page yet.
async function isSavedAsItIs(windowId, context) {
  const {live} = await liveContext(windowId);
  const open = new Set(live.tabs.map(node => node.id));
  const closed = await closedByUser(windowId);
  if (!context.tabs.every(node => open.has(node.id) || isClosedByUser(closed, node))) return false;
  const known = pruneTree(context.tabs, id => open.has(id));
  if (known.length !== live.tabs.length) return false;
  const state = (node, groups = []) => {
    const {title, color, note} = groups.find(group => group.id === node.groupId) ?? {};
    return JSON.stringify([
      node.id,
      node.parentId ?? null,
      node.label ?? null,
      node.note ?? "",
      node.pinned === true,
      node.folded === true,
      node.cookieStoreId ?? NO_CONTAINER,
      node.groupId ? [title, color, note ?? ""] : null,
    ]);
  };
  let isLoading = false;
  for (const [index, node] of storedTabs(live.tabs, context.tabs).entries()) {
    // The current window gets newer names, notes and folding from its context (`keepNewerEdits`), so those don't count. The
    // times of these changes don't either.
    const options = {prefers: "live", keepsText: true, isSameTab: true, since: timesSince(context)};
    const repaired = {...node, ...newerEdits(known[index], node, options)};
    if (state(repaired, live.groups) !== state(known[index], context.groups)) return false;
    if (node.url === known[index].url) continue;
    if (node.url !== "about:blank") return false;
    isLoading = true;
  }
  return isLoading ? null : true;
}

async function isOnlyWindow(windowId, contextId) {
  for (const {id, incognito} of await browser.windows.getAll({windowTypes: ["normal"]})) {
    if (id !== windowId && !incognito && (await contextIdOf(id)) === contextId) return false;
  }
  return true;
}

// Whether a window is as late as its context, when neither has a name that tells. It is older if the context was opened
// and saved in another window after it closed, which leaves a saved tab that was used later than in this window. While a
// window is closed, the user can also name a saved tab or change its note. So in a window that was not open when the
// background started, those must be as they are saved.
async function isUpToDate(windowId, context, isFirst) {
  if (!context.tabs?.length) return isFirst;
  const open = new Map(
    (await windowTree(windowId)).map(node => {
      const lastUsedAt = (earlierUses.has(node.tabId) ? earlierUses.get(node.tabId) : node.lastUsedAt) ?? 0;
      return [node.id, {...node, lastUsedAt}];
    }),
  );
  const latest = Math.max(0, ...[...open.values()].map(node => node.lastUsedAt));
  return context.tabs.every(saved => {
    const node = open.get(saved.id);
    if ((saved.lastUsedAt ?? 0) > (node?.lastUsedAt ?? latest)) return false;
    return isFirst || !node || ["label", "note"].every(field => !saved[field] || saved[field] === node[field]);
  });
}

// Whether only the new tabs of the window are saved, because its context was saved after it. Reads and changes nothing, so
// it also tells this before a save has looked at the window.
async function isOlderWindow(windowId, context) {
  // Without a name, as when an earlier version saved the context, nothing tells which of the two is older.
  const {window} = context;
  if (!context.tabs.length || !window) return false;
  const known = savedWindow(windowId);
  const isKnown = known?.contextId === context.id;
  const names = isKnown
    ? known.names
    : await browser.sessions.getWindowValue(windowId, NAMES_KEY).catch(reportUnlessGone("isOlderWindow", null));
  // 0.30.0 can have opened the window, after going back to it. It then has no name, and can be the newer one.
  if (!names?.length) return false;
  if (isKnown) return !known.isCurrent;
  if (window.savedAt !== context.savedAt || currentWindow(context.id)) return true;
  return !names.includes(window.name) && !(await isCurrentAfterCrash(windowId, context, names));
}

// The saved tabs that parking the window would take out of its context although the user didn't close them. In a window that
// isn't the current one, that is every saved tab that isn't open in it. In the current one, it is a tab that Firefox did
// not bring back after a crash, or that another window saved. An empty tab, or one that is open elsewhere, is no loss there.
// Reads and changes nothing. Before a save has looked at the window, this can miss tabs.
async function tabsParkingDrops(windowId, context) {
  if (!context?.tabs?.length || returningWindow(windowId)) return [];
  const known = savedWindow(windowId);
  const isKnown = known?.contextId === context.id;
  if (!isKnown && !(await isOlderWindow(windowId, context))) return [];
  const tabs = (await browser.tabs.query({windowId})).filter(tab => !removedTabIds.has(tab.id));
  const here = new Set((await readTabNodes(tabs)).map(node => node?.id));
  let lost = context.tabs.filter(node => !here.has(node.id) && !isEmptyTab(node));
  if (!lost.length) return lost;
  // The context keeps those (`withTabsElsewhere`).
  const others = await otherWindows(windowId, context.id);
  const elsewhere = await tabsOf(others);
  lost = lost.filter(({id}) => !elsewhere.has(id));
  if (!isKnown || !known.isCurrent) return lost;
  // Without a list, nobody knows. 0.31.0 also kept a tab that the user dragged to another window and closed there.
  const closed = await closedByUser(windowId);
  if (!closed.isKept) return [];
  const open = await openTabNodeIds();
  // The user can also have closed a tab in another window of the context, where no save has noticed it yet.
  const lists = [closed, ...(await Promise.all(others.map(closedByUser)))];
  return lost.filter(node => !lists.some(list => isClosedByUser(list, node)) && !open.has(node.id));
}

// What a page says about archiving an open context that has several windows, or undefined. Reads and changes nothing.
async function archivePlan(windows, context, windowId) {
  const own = windows.filter(win => win.contextId === context.id);
  if (own.length < 2) return undefined;
  const isCurrent = ({id}) => savedWindow(id)?.contextId === context.id && savedWindow(id).isCurrent;
  const main = own.find(isCurrent) ?? own.find(win => win.id === windowId) ?? own[0];
  return {windows: own.length, windowId: main.id, ...(await parkingLoss(main.id, context))};
}

// The IDs of the context's other open windows.
async function otherWindows(windowId, contextId) {
  return (await openWindows()).flatMap(win => (win.id !== windowId && win.contextId === contextId ? [win.id] : []));
}

// Stable IDs of the tabs that these windows show.
async function tabsOf(windowIds) {
  return windowIds.length ? openTabNodeIds(new Set(windowIds)) : new Set();
}

// What the user saves of a window, `snapshot`, together with the context's saved tabs that another open window of it still
// shows, or that the user keeps. They stay as they were saved, at their places.
async function withTabsElsewhere(windowId, context, snapshot, keep = new Set()) {
  if (!context.tabs?.length) return snapshot;
  const here = new Set(snapshot.tabs.map(node => node.id));
  const elsewhere = await tabsOf(await otherWindows(windowId, context.id));
  const kept = new Set(
    context.tabs.flatMap(({id}) => ((elsewhere.has(id) || keep.has(id)) && !here.has(id) ? [id] : [])),
  );
  if (!kept.size) return snapshot;
  const gone = new Set(context.tabs.flatMap(({id}) => (kept.has(id) ? [] : [id])));
  // The window can have the context's groups under other IDs, and its own selected tab counts.
  const known = followGroups(context.tabs, new Map(snapshot.tabs.map(node => [node.id, node])));
  const merged = withoutTabIds(withMissingTabs(snapshot.tabs, known, gone, kept));
  const activeId = (merged.find(node => node.active && here.has(node.id)) ?? merged.find(node => node.active))?.id;
  const tabs = merged.map(node => ({...node, active: node.id === activeId}));
  const groups = groupsOf(tabs, [...(snapshot.groups ?? []), ...(context.groups ?? [])]);
  const {groups: _, ...rest} = snapshot;
  return {...rest, ...(groups.length && {groups}), tabs};
}

// The tabs of a snapshot of the context's current window, which had `inMain`, together with what is later in another window
// of it, `tree`, that is about to close too. A tab that both have gets the newer name, note and folding, and in doubt keeps
// one that only the other window has. `since` is of the context as it was before (see `timesSince`).
async function withLaterChanges(tabs, inMain, tree, since) {
  const live = new Map(storedTabs(tree, tabs).map(node => [node.id, node]));
  const merge = async node => {
    const other = live.get(node.id);
    if (!other) return node;
    const options = {prefers: "saved", keepsText: true, since};
    const next = withEdits(node, newerEdits(node, other, options));
    if (inMain.has(node.id)) return next;
    // A tab that only this window has. As in a merge: what changed only here since a save first looked at it counts, and
    // what changed only where the saved data are from. If both changed, the later use decides. Without a first look, the
    // saved data are this tab's own.
    const first = firstLooks.get(other.tabId);
    if (!first) return next;
    const savedUse = node.lastUsedAt ?? 0;
    // It can already have been ahead of what was saved, for example when the background stopped before it was saved.
    const wasAhead = first.usedAt >= savedUse;
    const counts = (here, saved, before) =>
      here !== saved && (wasAhead || (here !== before && (saved === before || (other.lastUsedAt ?? 0) >= savedUse)));
    const [here, saved] = await Promise.all([other.url, node.url].map(url => pageHash(first.salt, url)));
    if (!isBlankTab(other) && counts(here, saved, first.page)) {
      const {url, pageTitle, cookieStoreId} = other;
      Object.assign(next, {url, pageTitle, cookieStoreId, title: next.label || pageTitle || url});
    }
    if (counts(other.pinned === true, node.pinned === true, first.pinned)) {
      next.pinned = other.pinned === true;
      // Firefox has no pinned tabs in groups.
      if (next.pinned) delete next.groupId;
    }
    return next;
  };
  return Promise.all(tabs.map(merge));
}

// Throws unless the user agreed to lose each of those tabs: `agreed` holds the stable IDs of the ones that were shown.
async function checkParkingDrops(windowId, context, agreed = []) {
  if (!context?.tabs?.length || returningWindow(windowId)) return;
  await isCurrentWindow(windowId, context);
  const lost = (await tabsParkingDrops(windowId, context)).filter(({id}) => !agreed.includes(id));
  invariant(!lost.length, "savedTabsNotOpen", String(lost.length));
}

// Also looks at a window that no save has looked at yet.
async function isCurrentWindow(windowId, context) {
  if (savedWindow(windowId)?.contextId !== context.id) await compareWindow(windowId, context, isFirstSave);
  // It can have closed meanwhile.
  invariant(savedWindow(windowId), "windowNotFound");
  return savedWindow(windowId).isCurrent;
}

function currentWindow(contextId) {
  for (const {saved} of windowRecords.values()) if (saved?.contextId === contextId && saved.isCurrent) return saved;
}

async function nameWindow(windowId, names) {
  const name = crypto.randomUUID();
  Object.assign(savedWindow(windowId), {name, names: [...names, name]});
  await browser.sessions.setWindowValue(windowId, NAMES_KEY, [...names, name]).catch(reportUnlessGone("nameWindow"));
}

// The context with the name of its current window, for the write that saves it. Without an open one it keeps the last
// name, which no longer counts once `savedAt` changes.
function withWindow(context) {
  const {name, earlier = []} = currentWindow(context.id) ?? {};
  if (!name) return context;
  const {savedAt, window: before} = context;
  // What this version saved last had it, or it was the last save without times.
  const since = before?.timesSince ?? (Date.parse(before?.savedAt ?? savedAt) || 0);
  return {...context, window: {name, ...(earlier.length && {earlier}), savedAt, timesSince: since}};
}

// The window becomes the context's current one: the context was opened in it (`isOpened`), or is being saved with its
// `tabs` ({id, tabId}) as they are. `isAuto`: the user did not ask for that save.
async function followWindow(windowId, context, tabs, {isOpened = false, isAuto = false} = {}) {
  if (!isOpened && savedWindow(windowId)?.contextId !== context.id) {
    await compareWindow(windowId, context, isFirstSave);
  }
  const before = savedWindow(windowId);
  const wasCurrent = before?.contextId === context.id && before.isCurrent;
  // The context has these tabs' own data from now on. Before the window gets its name, after which it must not close.
  for (const {tabId} of tabs) await forgetFirstLook(tabId);
  let {name, names = [], earlier = []} = before ?? {};
  if (!wasCurrent || !isAuto || !name) {
    // The name that still counts is the one the context has. After a save that failed, the window's last one is newer.
    const isSaved = context.window && context.window.savedAt === context.savedAt;
    // It is another window's when this one became the current one only in such a save.
    const isOwn = isOpened || names.includes(context.window?.name);
    const counting = isSaved ? isOwn && context.window.name : name;
    name = crypto.randomUUID();
    names = (isOpened || wasCurrent) && counting ? [counting, name] : [name];
    earlier = wasCurrent && !isOpened && counting ? [...earlier, counting].slice(-EARLIER_NAMES) : [];
    // Fails when the window has closed meanwhile, and then nothing is saved. The context would otherwise have a name that
    // the window doesn't, so that the window would count as older when it comes back.
    await browser.sessions.setWindowValue(windowId, NAMES_KEY, names);
  }
  // It has closed meanwhile, also when its name could still be stored: nothing is saved then either, for the same reason.
  const record = windowRecord(windowId);
  invariant(record, "windowNotFound");
  for (const {saved} of windowRecords.values()) if (saved?.contextId === context.id) saved.isCurrent = false;
  record.saved = {contextId: context.id, isCurrent: true, name, names, earlier};
  for (const {id, tabId} of tabs) sourcesOf(context.id).set(id, tabId);
  keepLeftTabs(context.id, tabs);
  if (!returningWindow(windowId)) noteWindowChange(windowId);
}

// Mixed into the hashes of addresses. It is only in the add-on's own storage, so nobody can try out addresses with what
// Firefox keeps.
const PAGE_SECRET_KEY = "pageSecret.v1";
let pageSecret;

async function loadPageSecret() {
  const {[PAGE_SECRET_KEY]: stored} = await browser.storage.local.get(PAGE_SECRET_KEY);
  if (stored) return stored;
  const secret = crypto.randomUUID();
  await browser.storage.local.set({[PAGE_SECRET_KEY]: secret});
  return secret;
}

// Tells whether a tab shows the same page as before. The random `salt` is stored with the hash.
async function pageHash(salt, url) {
  pageSecret ??= loadPageSecret().catch(error => {
    pageSecret = undefined;
    throw error;
  });
  return tokenDigest(JSON.stringify([await pageSecret, salt, url]));
}

async function takeFirstLook(node) {
  const {tabId} = node;
  // A tab that Firefox brings back is blank until its page loads.
  if (firstLooks.has(tabId) || isBlankTab(node)) return;
  const stored = await readFirstLook(tabId).catch(reportUnlessGone("takeFirstLook: read", null));
  const usedAt = earlierUses.get(tabId) ?? node.lastUsedAt ?? 0;
  const salt = crypto.randomUUID();
  const look = stored ?? {page: await pageHash(salt, node.url), salt, pinned: node.pinned === true, usedAt};
  firstLooks.set(tabId, look);
  if (!stored) await writeFirstLook(tabId, look).catch(reportUnlessGone("takeFirstLook: write"));
}

async function forgetFirstLook(tabId) {
  if (firstLooks.delete(tabId)) await writeFirstLook(tabId, null).catch(reportUnlessGone("forgetFirstLook"));
}

function sourcesOf(contextId) {
  if (!sourceTabs.has(contextId)) sourceTabs.set(contextId, new Map());
  return sourceTabs.get(contextId);
}

// Another tab takes the place of a tab, with its stable ID.
function replaceSource(id, tabId, newTabId) {
  for (const sources of sourceTabs.values()) if (sources.get(id) === tabId) sources.set(id, newTabId);
}

// Whether the context that the window belongs to has the tab's data from this very tab.
function isSource(windowId, id, tabId) {
  return id !== undefined && sourceTabs.get(savedWindow(windowId)?.contextId)?.get(id) === tabId;
}

// A blank tab that was saved before its site had answered isn't empty: its title is the address.
function isEmptyTab(node) {
  return isBlankTab(node) && !ADDRESS_TITLE.test(node.title ?? "");
}

// Nothing is lost with an empty tab that the user closes, whoever saved it.
function isDroppable(node) {
  return node.autoSaved === true || isEmptyTab(node);
}

function userSavedIds(items) {
  return new Set(
    Object.values(items).flatMap(({tabs}) => tabs.flatMap(node => (node.autoSaved === true ? [] : [node.id]))),
  );
}

// The tabs as an auto-save stores them. A tab keeps the mark it has in `known`, the tabs saved before, latest first. A new
// one is marked, unless it comes from another context where the user saved it. So is a page that opened in a tab that was
// empty when the user saved it.
function markAutoSaved(tabs, known, savedByUser = new Set()) {
  const before = new Map();
  for (const node of known) if (!before.has(node.id)) before.set(node.id, node);
  return tabs.map(({autoSaved: _, ...node}) => {
    const saved = before.get(node.id);
    if (saved?.reopenedAt) node.reopenedAt = saved.reopenedAt;
    const marked = saved
      ? saved.autoSaved === true || (isEmptyTab(saved) && !isBlankTab(node))
      : !savedByUser.has(node.id);
    return marked ? {...node, autoSaved: true} : node;
  });
}

// The context with the tabs of its window, and with the saved tabs that aren't open there, except those that are saved
// in another context (`isElsewhere`) and droppable ones that the user closed (`isClosed`).
async function withLiveTabs(context, window, {isElsewhere, isClosed, savedByUser, changed = {}}) {
  const {windowId, tabs: tree, groups} = window;
  const {isCurrent} = savedWindow(windowId);
  const sources = sourcesOf(context.id);
  const saved = new Map(context.tabs.map(node => [node.id, node]));
  for (const {id, tabId} of tree) if (!saved.has(id) || (isCurrent && !sources.has(id))) sources.set(id, tabId);
  const here = new Set(tree.map(node => node.id));
  const gone = new Set();
  for (const node of context.tabs) {
    if (here.has(node.id)) continue;
    if ((isDroppable(node) && (await isClosed(node.id))) || (await isElsewhere(node.id))) gone.add(node.id);
  }
  for (const node of tree) if (sources.get(node.id) !== node.tabId) await takeFirstLook(node);
  const live = storedTabs(
    tree,
    context.tabs.filter(node => here.has(node.id)),
  ).map(node => {
    const source = sources.get(node.id);
    if (source === node.tabId) return node;
    const known = {...saved.get(node.id), tabId: node.tabId};
    for (const field of changed[node.id] ?? []) {
      known[field] = node[field];
      const time = editTime(node, field);
      if (time) known.editedAt = {...known.editedAt, [field]: time};
    }
    // While the tab is also open where its data come from, that one counts.
    return source === undefined ? withEdits(known, olderEdits(known, node, context)) : known;
  });
  const merged = isCurrent ? currentTree(context, windowId, live, gone) : olderTree(context, tree, live, gone);
  const marked = markAutoSaved(withoutTabIds(merged), context.tabs, savedByUser);
  const tabs = isCurrent ? withPageOrigins(marked, context.tabs, await currentOrigin(windowId)) : marked;
  const known = isCurrent ? [...(context.groups ?? []), ...groups] : [...groups, ...(context.groups ?? [])];
  const kept = groupsOf(tabs, known);
  const {groups: _, ...rest} = context;
  return {...rest, ...(kept.length && {groups: kept}), savedAt: new Date().toISOString(), tabs};
}

// The context after a move, or a change by a tool, in its window, as it should be saved: only that change, next to what an
// auto-save would do. So saved tabs that aren't open stay, and an older window changes nothing else. `removed` holds the
// tabs ({id, tabId}) that left the window, `added` the stable IDs of those that came to it, and `changed` the changed
// fields by stable ID.
/**
 * @param {SavedContext} context @param {number} windowId
 * @param {{removed?: {id: string, tabId: number}[], added?: string[], changed?: Record<string, string[]>}} [change]
 */
async function captureChange(context, windowId, {removed = [], added = [], changed} = {}) {
  if (!context.tabs.length || returningWindow(windowId)) return (await capture(context, windowId)).snapshot;
  if (savedWindow(windowId)?.contextId !== context.id) await compareWindow(windowId, context, isFirstSave);
  const {tree, live} = await liveContext(windowId);
  // It can have closed meanwhile.
  invariant(savedWindow(windowId), "windowNotFound");
  // A tab that the context has from another open tab with the same ID, in its current window, doesn't leave it.
  const sources = sourcesOf(context.id);
  const leaves = ({id, tabId}) => !sources.has(id) || sources.get(id) === tabId;
  const gone = new Set(removed.filter(leaves).map(node => node.id));
  const came = new Set(added);
  for (const {id, tabId} of tree) if (came.has(id)) sources.set(id, tabId);
  let snapshot;
  if (live.tabs.length) {
    snapshot = await withLiveTabs(
      context,
      {windowId, ...live},
      {
        isElsewhere: async id => gone.has(id),
        isClosed: async () => false,
        savedByUser: came,
        changed,
      },
    );
    snapshot.tabs = snapshot.tabs.map(({autoSaved, ...node}) =>
      autoSaved && !came.has(node.id) ? {...node, autoSaved} : node,
    );
  } else {
    const tabs = pruneTree(context.tabs, id => !gone.has(id));
    snapshot = {...context, tabs, savedAt: new Date().toISOString()};
  }
  invariant(savedWindow(windowId), "windowNotFound");
  if (savedWindow(windowId).isCurrent) await followWindow(windowId, context, tree);
  return snapshot;
}

// The tabs of a window that some are about to leave. In an older window, they get the name, note and folding that the
// context has for them. A tab that is also open where the context's data come from keeps its own.
async function withNewerFields(tabs, context, windowId) {
  const isNew = savedWindow(windowId)?.contextId !== context.id;
  const sources = sourcesOf(context.id);
  // The first look can have changed them.
  if (await isCurrentWindow(windowId, context)) return isNew ? windowTree(windowId) : tabs;
  const saved = new Map(context.tabs.map(node => [node.id, node]));
  return tabs.map(node => {
    if (!saved.has(node.id) || sources.has(node.id)) return node;
    return {...node, ...olderEdits(saved.get(node.id), node, context)};
  });
}

// What the user changed in this other tab of the same ID, in an older window, since it was changed where the saved data are
// from.
function olderEdits(known, node, context) {
  return newerEdits(known, node, {prefers: "saved", since: timesSince(context)});
}

// The saved tab with such edits.
/** @param {SavedTab} saved @param {Partial<SavedTab>} edits @returns {SavedTab} */
function withEdits({editedAt: _, ...known}, {editedAt, ...edits}) {
  const title = edits.label || (known.label ? savedPageTitle(known) || known.url : known.title);
  return {...known, ...edits, title, ...(editedAt && {editedAt})};
}

// The current window's tabs in their order, with the saved ones that aren't open at their places.
function currentTree(context, windowId, live, gone) {
  const isNew = knownWindow(windowId)?.isNew;
  const here = new Set(live.map(node => node.id));
  const merged = returnedTree(live, context.tabs, {
    gone,
    unopened: new Set(context.tabs.flatMap(({id}) => (here.has(id) ? [] : [id]))),
    settled: () => true,
    groupSettled: () => !isNew,
  });
  if (isNew) return merged;
  const activeId = (live.find(node => node.active) ?? live[0]).id;
  return merged.map(node => ({...node, active: node.id === activeId}));
}

// The saved tabs in their order, with the older window's own tabs next to the tabs they are beside there.
function olderTree(context, tree, live, gone) {
  const liveById = new Map(live.map(node => [node.id, node]));
  const saved = new Map(context.tabs.map(node => [node.id, node]));
  // The window can have the context's groups under other IDs.
  const groupIds = new Map();
  for (const {id, groupId} of tree) {
    const known = saved.get(id)?.groupId;
    if (groupId && known) groupIds.set(groupId, known);
  }
  const own = node => ({
    ...node,
    active: saved.get(node.id)?.active === true,
    ...(groupIds.has(node.groupId) && {groupId: groupIds.get(node.groupId)}),
  });
  const kept = context.tabs.map(node => (liveById.has(node.id) ? own(liveById.get(node.id)) : node));
  const added = live.filter(node => !saved.has(node.id)).map(own);
  const merged = restoredTree(
    {order: live, tabs: added, links: []},
    pruneTree(kept, id => !gone.has(id)),
  );
  const activeId = (merged.find(node => node.active) ?? merged[0]).id;
  const linked = merged.map(node => ({...node, active: node.id === activeId}));
  return [...linked.filter(node => node.pinned), ...linked.filter(node => !node.pinned)];
}

// Tells whether a tab that a context has saved is open in another context's window, and saved in that context now or
// with this save. Windows and tabs are read only when it is first asked.
function openTabFinder() {
  let read;
  const load = async () => {
    const tabs = (await browser.tabs.query({})).filter(tab => !tab.incognito && !removedTabIds.has(tab.id));
    const nodes = await readTabNodes(tabs);
    const contextIds = new Map();
    for (const id of new Set(tabs.map(tab => tab.windowId))) contextIds.set(id, await contextIdOf(id));
    return new Map(tabs.map((tab, index) => [nodes[index]?.id, contextIds.get(tab.windowId)]));
  };
  const saved = new Map();
  return {
    async isOpen(id) {
      read ??= load();
      return (await read).has(id);
    },
    async savedElsewhere(id, contextId, items, live) {
      read ??= load();
      const other = (await read).get(id);
      if (!other || other === contextId || !Object.hasOwn(items, other)) return false;
      if (!saved.has(other)) {
        const windows = live.filter(window => window.contextId === other);
        saved.set(other, new Set([items[other], ...windows].flatMap(({tabs}) => tabs.map(node => node.id))));
      }
      return saved.get(other).has(id);
    },
  };
}

watchTabNodes((tabId, windowId) => {
  if (windowId !== undefined) return noteWindowChange(windowId);
  browser.tabs.get(tabId).then(tab => noteWindowChange(tab.windowId), reportUnlessGone("watchTabNodes"));
});
browser.tabs.onCreated.addListener(tab => {
  const record = knownWindow(tab.windowId);
  if (record) record.isClosing = false;
  if (!tab.incognito) noteWindowChange(tab.windowId);
});
browser.tabs.onUpdated.addListener(
  (tabId, changes, tab) => {
    if (tab.incognito) return;
    if (changes.url) {
      // A page can change its own address all the time, such as a map or a long article.
      const last = addressTimes.get(tabId);
      addressTimes.set(tabId, Date.now());
      if (tab.status === "complete" && Date.now() - last < AUTO_SAVE_BURST_MS) {
        return noteWindowChange(tab.windowId, true, AUTO_SAVE_BURST_MS);
      }
      untitledTabs.add(tabId);
    }
    const titled = changes.title && !isAddressTitle(changes.title, tab.url) && untitledTabs.delete(tabId);
    const major =
      titled ||
      changes.url ||
      changes.status === "complete" ||
      changes.pinned !== undefined ||
      changes.groupId !== undefined ||
      // Only its icon tells that a page failed to load, and that its title is Firefox's.
      ERROR_PAGE_ICONS.has(changes.favIconUrl);
    if (major || changes.title) noteWindowChange(tab.windowId, !major);
  },
  {properties: ["favIconUrl", "groupId", "pinned", "status", "title", "url"]},
);
browser.tabs.onMoved.addListener((_tabId, {windowId}) => noteWindowChange(windowId));
browser.tabs.onActivated.addListener(({windowId}) => noteWindowChange(windowId, true));
browser.tabs.onDetached.addListener((tabId, info) => {
  if (!info) return;
  const {oldWindowId} = info;
  const id = closingTabNode(tabId)?.id;
  // Right after the background starts, nobody knows yet where the context has its data from.
  if (id && !hasClosed(oldWindowId) && (isSource(oldWindowId, id, tabId) || !savedWindow(oldWindowId))) {
    if (!movedTabIds.has(oldWindowId)) movedTabIds.set(oldWindowId, new Set());
    const moved = movedTabIds.get(oldWindowId);
    if (!moved.has(id)) {
      moved.add(id);
      void storeMovedTabs(oldWindowId).catch(reportUnlessGone("tabs.onDetached: store the moved tabs"));
    }
  }
  if (id) void noteClosedByUser(oldWindowId, id).catch(reportUnlessGone("tabs.onDetached: note the tab as closed"));
  noteWindowChange(oldWindowId);
});
browser.tabs.onAttached.addListener((tabId, {newWindowId}) => {
  if (movedTabIds.get(newWindowId)?.delete(closingTabNode(tabId)?.id))
    void storeMovedTabs(newWindowId).catch(reportUnlessGone("tabs.onAttached: store the moved tabs"));
  noteWindowChange(newWindowId);
});
browser.tabGroups.onUpdated.addListener(({windowId}) => noteWindowChange(windowId));
browser.tabGroups.onMoved.addListener(({windowId}) => noteWindowChange(windowId));
browser.tabs.onRemoved.addListener((tabId, {windowId, isWindowClosing}) => {
  untitledTabs.delete(tabId);
  earlierUses.delete(tabId);
  firstLooks.delete(tabId);
  addressTimes.delete(tabId);
  const id = closingTabNode(tabId)?.id;
  // The window whose context has the tab's data: its own, or the one that the user dragged it out of.
  const from = isSource(windowId, id, tabId)
    ? windowId
    : [...movedTabIds.keys()].find(other => movedTabIds.get(other).has(id) && isSource(other, id, tabId));
  for (const sources of sourceTabs.values()) if (sources.get(id) === tabId) sources.delete(id);
  if (id && !isWindowClosing)
    void noteClosedByUser(windowId, id).catch(reportUnlessGone("tabs.onRemoved: note the tab as closed"));
  if (isWindowClosing) {
    const record = windowRecord(windowId);
    if (record) record.isClosing = true;
    changedWindows.delete(windowId);
    keepMovedTabs(windowId);
    if (!record) return;
    record.saved = undefined;
    record.closedInWindow = undefined;
    return;
  }
  if (from === undefined) return;
  const record = windowRecord(from);
  if (!record) return;
  record.closedInWindow ??= new Set();
  record.closedInWindow.add(id);
  if (record.droppableTabs?.has(id)) noteWindowChange(from);
});
// The one place where a window's record goes (window-records.js), with all that the scripts keep in it.
browser.windows.onRemoved.addListener(windowId => {
  changedWindows.delete(windowId);
  keepMovedTabs(windowId);
  forgetWindow(windowId);
});
// Changes that a background that stopped did not save.
browser.windows.getAll({windowTypes: ["normal"]}).then(windows => {
  for (const {id, incognito} of windows) if (!incognito) noteWindowChange(id);
}, reportUnlessGone("start: note the windows"));
