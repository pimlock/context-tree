"use strict";

const WINDOW_KEY = "context";
const COMMAND_USAGE_KEY = "paletteCommandUsage.v1";
const CONTEXT_USAGE_KEY = "contextUsage.v1";
const HOST = "context_tree";
const CLOSED_TAB_LIMIT = 50;
const CLOSED_PARENTS_KEY = "closedTabParents.v1";
const CLOSED_PARENT_LIMIT = 200;
// Window session value of a window that parking Firefox's last one made, so that Firefox stays open: the stable ID of its
// blank tab.
const SPARE_WINDOW_KEY = "spareWindow";
const NEW_TAB_POSITION_KEY = "newTabPosition.v1";
const OPENED_TAB_URLS = new Set(["about:newtab", "about:blank"]);
// Pages that hold nothing of the user's: those of a new tab, and Firefox's start page, also when the homepage is blank.
const NEW_TAB_URLS = new Set([...OPENED_TAB_URLS, "about:home", "chrome://browser/content/blanktab.html"]);
const WINDOW_CLOSE_WAIT_MS = 5000;
// How much of that a close spends in the queue. A window without a leave prompt is gone by then, so nothing comes between
// its save and its close: in Firefox 163, one with 400 tabs took 90 ms.
const WINDOW_CLOSE_QUEUE_MS = 250;
const GROUP_RENAME_WAIT_MS = 2000;
const GROUP_RENAME_POLL_MS = 20;
/** @type {Promise<unknown>} */
let pending = Promise.resolve();
let nativePort;
let nativeConnection;
let bridgeConnected = false;
const openingTimes = new Map();
// Windows that stayed open after a park saved their tabs: window ID -> context name. The palette shows the notice the
// next time it opens in that window.
const stillOpenNotices = new Map();
// Stable ID of a closed tab -> its parent when it closed, oldest first. A tab whose parent is closed shows under the
// nearest open ancestor, and its stored parent stays, so it goes back under the parent if Firefox reopens it.
const closedParents = new Map();
const closedParentsLoaded = browser.storage.local
  .get(CLOSED_PARENTS_KEY)
  .then(values => {
    const newer = [...closedParents];
    closedParents.clear();
    for (const [id, parentId] of [...(values[CLOSED_PARENTS_KEY] ?? []), ...newer]) {
      closedParents.delete(id);
      closedParents.set(id, parentId);
    }
  })
  .catch(reportUnlessGone("start: read the closed parents"));
// How long after its creation an unloaded tab is still taken for a new one when Firefox reports it.
const NEW_UNLOADED_TAB_MS = 5000;
const SHORTCUT_SCOPES = new Map([
  ["open-command-palette", "commands"],
  ["search-tabs", "tabs"],
]);

// Takes the place at the end of the queue for the job with the turn `own`, and runs `action` when that turn comes.
/**
 * @template Result @param {QueueTurn} own @param {(turn: QueueTurn) => Result | Promise<Result>} action
 * @returns {Promise<Result>}
 */
function queueTurn(own, action) {
  const before = pending;
  pending = new Promise(resolve => {
    own.end = () => {
      own.hasTurn = false;
      resolve(undefined);
    };
  });
  return before.then(() => {
    own.hasTurn = true;
    return action(own);
  });
}

// Runs the jobs one at a time, in the order in which they come. A job gets its turn, which only it can hand to
// `outsideQueue`.
/** @template Result @param {(turn: QueueTurn) => Result | Promise<Result>} action @returns {Promise<Result>} */
function serialize(action) {
  /** @type {QueueTurn} */
  const own = {};
  const work = queueTurn(own, action);
  const end = () => {
    own.isDone = true;
    // A turn that the job has given away, or that waits to come back, is ended by `outsideQueue`.
    if (own.hasTurn) own.end();
  };
  work.then(end, end);
  return work;
}

// For the job that has the queue's turn: lets the jobs behind it run until `wait` settles, and then takes a turn again,
// behind those that have come meanwhile. Anything can have changed by then, so only a job that has done nothing yet, or
// one that keeps others away from what it is in the middle of (waitForClose), may wait like this. It gives its own turn,
// so it cannot end another job's.
/** @template Result @param {QueueTurn} turn @param {Promise<Result>} wait @returns {Promise<Result>} */
async function outsideQueue(turn, wait) {
  if (!turn?.hasTurn) throw new Error("Only the job that has the queue's turn can wait outside the queue.");
  turn.end();
  try {
    return await wait;
  } finally {
    await queueTurn(turn, () => {});
    // The job has ended without waiting for this, so nothing else gives the turn back.
    if (turn.isDone) turn.end();
  }
}

// What a page sent -> the turn of the job that answers it: the `params` of a request for a method, and the message of
// one that Settings sends about tools. So what closes a window, or runs a batch, far down from there has the turn of its
// own job, and of no other.
/** @type {WeakMap<object, QueueTurn>} */
const turns = new WeakMap();

// Windows that a page's request is closing, or closes tabs of, and that a page keeps open, while the request waits
// outside the queue for the answer to the leave prompt (waitForClose): window ID -> {contextId, going, ended, putOff}.
// `contextId` is null for a window without a context, which is no context that a request names, so such a window
// stands for no other one. `going` has the windows that the request closes: this one, and for an archive the context's
// other ones; when it closes tabs, this one if they are all of its tabs, and none otherwise (removeTabs). `tabIds` then
// has the native IDs of those tabs: the window also goes with them if no other tab is left in it when they close
// (mayGo). `ended` resolves when the request has the queue's turn again, and `putOff` has the windows whose save waits
// for that. Not in the windows' records
// (window-records.js): an entry also stands for the window's context, and has to last until the request goes on, which
// is after the window has gone.
/**
 * @type {Map<number, {contextId: string | null, going: number[], tabIds?: Set<number>, ended: Promise<void>,
 *   putOff: Set<number>}>}
 */
const slowCloses = new Map();

// Whether the window is one that a request has asked Firefox to close, so that it can be gone once its user answers a
// page's leave prompt: one that such a request closes, or one that stayed open when the wait for it ended, with the
// prompt still there (`closePending` of its record).
/** @param {number} windowId */
function isGoing(windowId) {
  for (const {going} of slowCloses.values()) if (going.includes(windowId)) return true;
  return knownWindow(windowId)?.closePending === true;
}

// Whether the window can be gone once its user answers a page's leave prompt: one that is going, or one that has no
// other tabs left than those that a request is closing, or has stopped waiting for (`closingTabs` of its record), as it
// goes with the last of them. That is asked of Firefox now, as the user can close the window's other tabs while a page
// asks, or open one. A window that is going stays so whatever opens in it: Firefox closes it whole (removeTabs).
// Whoever counts the windows that Firefox has left must not count it.
/** @param {number} windowId */
async function mayGo(windowId) {
  if (isGoing(windowId)) return true;
  const closing = new Set([...(slowCloses.get(windowId)?.tabIds ?? []), ...(knownWindow(windowId)?.closingTabs ?? [])]);
  if (!closing.size) return false;
  const left = (await browser.tabs.query({windowId})).filter(tab => !removedTabIds.has(tab.id));
  return left.every(tab => closing.has(tab.id));
}

// Those of the windows that Firefox has left whatever the pages that ask are answered.
/** @template {{id?: number}} Win @param {Win[]} windows @returns {Promise<Win[]>} */
async function windowsThatStay(windows) {
  const staying = [];
  for (const win of windows) if (!(await mayGo(win.id))) staying.push(win);
  return staying;
}

// Waits for a window that is asked to close and is still open, until `wait` settles. A page's request gives its `turn`
// and lets the jobs behind it run meanwhile, so the other windows go on working while this one asks whether to leave
// its page. Until the request has the queue's turn again, the window is as the close left it, with its tabs out of their
// groups: nothing saves it or another window of its context (putsOffSave in auto-save.js), no request that is about them
// starts, nor does a tool's batch or an update (afterSlowCloses), and what is done for reopened tabs leaves the window
// out (placeReopened). Without a turn the caller keeps the queue while it waits, as before: a tool's batch does, as
// nothing may come between its steps. `going`: see `slowCloses`. The same holds while tabs of the window close and one
// of them asks (removeTabs), with their native IDs as `tabIds`.
/**
 * @template Result
 * @param {QueueTurn | undefined} turn @param {number} windowId @param {string | null | undefined} contextId
 * @param {number[]} going @param {Promise<Result>} wait for a window, resolves with whether it has closed
 * @param {Set<number>} [tabIds]
 * @returns {Promise<Result>}
 */
async function waitForClose(turn, windowId, contextId, going, wait, tabIds) {
  if (!turn) return wait;
  let end;
  const ended = new Promise(resolve => {
    end = resolve;
  });
  const close = {contextId: contextId ?? null, going, tabIds, ended, putOff: new Set()};
  slowCloses.set(windowId, close);
  try {
    return await outsideQueue(turn, wait);
  } finally {
    slowCloses.delete(windowId);
    // What was left out for the window meanwhile: a tab that was reopened in it gets its group and its place, and a
    // window that waits for its pages is saved. Queued before the requests that waited go on, which so find the window
    // as it will stay.
    placeReopened({parents: true});
    end();
    // A window that has closed meanwhile has nothing to save.
    const open = await browser.windows.getAll().catch(reportUnlessGone("waitForClose: look for the windows", []));
    for (const {id} of open) if (close.putOff.has(id)) noteWindowChange(id);
  }
}

// The windows and contexts that a page's request is about, as {windowIds, contextIds}, or null for a request that can
// act on any window: Firefox reopens a closed tab in the window that it closed in, Undo close branch brings the latest
// branch back where it was, and a switch without a window is for the one in front. A request that names neither a
// closing window nor its context runs, also when the same page sent one before it that waits: the two then run in the
// other order.
/** @param {{method?: string, params?: any}} message */
function namedByRequest({method, params}) {
  const {windowId, contextId, targetWindowId, copy, record, latest} = params ?? {};
  const isAnywhere =
    (method === "tab.closed.restore" && latest !== true) ||
    (method === "branch.undo" && !record) ||
    (method === "context.switch" && windowId === undefined);
  if (isAnywhere) return null;
  return {
    windowIds: [windowId, targetWindowId, copy?.windowId, record?.windowId].filter(Number.isInteger),
    contextIds: [contextId, copy?.contextId, record?.contextId].filter(id => typeof id === "string"),
  };
}

// For a job of the queue that has done nothing yet, with its `turn`: waits, outside the queue, for the windows that
// close slowly and that it is about, by what `named` has (namedByRequest), also as another window of their context.
// Without `named`, for all of them. So it starts once the request that closes them has gone on, as it did when that
// request kept the turn. The requests that wait run in the order in which they came.
/** @param {QueueTurn} turn @param {{windowIds: number[], contextIds: string[]} | null} [named] */
async function afterSlowCloses(turn, named) {
  while (slowCloses.size) {
    const contextIds = new Set(named?.contextIds);
    for (const id of named?.windowIds ?? []) contextIds.add(await contextIdOf(id));
    const isNamed = ([windowId, {contextId}]) => named.windowIds.includes(windowId) || contextIds.has(contextId);
    const waits = named ? [...slowCloses].filter(isNamed) : [...slowCloses];
    if (!waits.length) return;
    await outsideQueue(turn, Promise.all(waits.map(([, {ended}]) => ended)));
  }
}

// Closes tabs of one window. A page of one can ask whether to leave it, and tabs.remove then settles once the user has
// answered, also after "Stay on page", with that tab still open. So this wait needs no limit of its own, unlike a
// window's (closeCapturedWindow): the caller goes on when the answer is there, and looks at what closed. Only the start
// of the wait holds the queue up. After WINDOW_CLOSE_QUEUE_MS, in which tabs that do not ask are gone, a page's request
// lets the jobs behind it run (waitForClose). Until it has the turn again, the window is as the caller left it for the
// close, with the closing tabs out of their groups and nothing recorded about the close yet, and it is kept from
// everything else as a closing window is.
// What Firefox does meanwhile depends on the call (Tabbrowser.sys.mjs and ext-tabs.js at FIREFOX_163_0b2_RELEASE):
// - Several tabs that are all of the window's tabs (`closesWindow`): Firefox closes the window instead (removeTabs,
//   "closing all tabs can be considered equivalent to closing the window"). No tab closes while a page asks, none has
//   closed after "Stay on page", and after "Leave page" the window is gone with every tab in it, also one that opened
//   meanwhile. So the window counts as going from the start.
// - Otherwise Firefox closes the tabs that do not ask at once, but the one that the window shows, which it closes last,
//   after the answers. Whether the window goes with the last of them is looked at only then (#isLastTabInWindow in
//   removeTab): it does if no other tab is left, whatever was there at the start. So that is asked when it matters
//   (mayGo, by the closing tabs' IDs).
// Chrome closes tab by tab (TabsRemoveFunction in tabs_api.cc), and a window with its last tab. It does not tell that
// its user stayed, so there the build's own tabs.remove ends the wait (chrome/), and answers with {closed}, which
// settles when the tabs are gone after all. The prompt can still be open then, so the tabs are noted as `closingTabs`
// of the window's record until that: the window still goes with the last of them (mayGo).
/**
 * @param {number | number[]} tabIds @param {number} windowId
 * @param {{turn?: QueueTurn, closesWindow?: boolean}} [how]
 */
async function removeTabs(tabIds, windowId, {turn, closesWindow = false} = {}) {
  const ids = [tabIds].flat();
  const removal = /** @type {Promise<{closed: Promise<unknown>} | void>} */ (browser.tabs.remove(tabIds));
  const removed = removal.then(unanswered => ({unanswered}));
  let timer;
  const early = new Promise(resolve => {
    timer = setTimeout(() => resolve(null), WINDOW_CLOSE_QUEUE_MS);
  });
  let answer;
  try {
    answer = await Promise.race([removed, early]);
    if (!answer) {
      const contextId = turn && (await contextIdOf(windowId));
      answer = await waitForClose(turn, windowId, contextId, closesWindow ? [windowId] : [], removed, new Set(ids));
    }
  } finally {
    clearTimeout(timer);
  }
  const record = answer.unanswered && windowRecord(windowId);
  if (!record) return;
  record.closingTabs ??= new Set();
  for (const id of ids) record.closingTabs.add(id);
  const settled = () => {
    for (const id of ids) knownWindow(windowId)?.closingTabs?.delete(id);
  };
  answer.unanswered.closed.then(settled, settled);
}

// ID -> what is remembered of its use, without a prototype: a context can have any text as its ID (ownById).
async function usageFor(key) {
  return ownById((await browser.storage.local.get(key))[key]);
}

async function rememberContextUse(contextId, time) {
  if (!contextId) return;
  const usage = await usageFor(CONTEXT_USAGE_KEY);
  // A time in the future is from before the clock was changed.
  if (time > (usage[contextId] ?? 0) || usage[contextId] > Date.now()) {
    await browser.storage.local.set({[CONTEXT_USAGE_KEY]: {...usage, [contextId]: time}});
  }
}

/** @param {string} id @returns {Promise<CommandUse>} */
async function rememberPaletteCommand(id) {
  invariant(typeof id === "string" && /^[a-z-]{1,32}$/.test(id), "invalidCommandId");
  const usage = await usageFor(COMMAND_USAGE_KEY);
  const usageEntry = {count: (usage[id]?.count ?? 0) + 1, lastUsedAt: Date.now()};
  await browser.storage.local.set({[COMMAND_USAGE_KEY]: {...usage, [id]: usageEntry}});
  if (id === "search-tabs") await recordAnalytics("search-tabs");
  return usageEntry;
}

/** @returns {Promise<OpenWindow[]>} */
async function openWindows() {
  const [windows, items] = await Promise.all([browser.windows.getAll({windowTypes: ["normal"]}), contexts()]);
  return Promise.all(
    windows
      .filter(win => !win.incognito)
      .map(async win => {
        const id = /** @type {string} */ (await browser.sessions.getWindowValue(win.id, WINDOW_KEY));
        return {id: win.id, focused: win.focused, contextId: id && Object.hasOwn(items, id) ? id : null};
      }),
  );
}

// The open windows for work on their open tabs, which needs no saved context. While the saved contexts can't be read
// (contextsIfRead), nothing more is known of a window: it can have a context or none.
/** @returns {Promise<{id: number, focused: boolean}[]>} */
async function tabWindows() {
  const windows = await browser.windows.getAll({windowTypes: ["normal"]});
  return windows.filter(win => !win.incognito).map(win => ({id: win.id, focused: win.focused}));
}

// A tab can close between tabs.query and reading or writing its session value, and a closing
// tab can stay in tabs.query results for a moment. Skip that tab and retry with a fresh list.
/**
 * @overload
 * @param {number} windowId @param {true} appearance @param {boolean} [persist]
 * @returns {Promise<ShownTreeTab[]>}
 */
/**
 * @overload
 * @param {number} windowId @param {boolean} [appearance] @param {boolean} [persist]
 * @returns {Promise<TreeTab[]>}
 */
/** @param {number} windowId @param {boolean} [appearance] @param {boolean} [persist] */
async function windowTree(windowId, appearance = false, persist = true) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await readWindowTree(windowId, appearance, persist);
    } catch (error) {
      const match = /^Invalid tab ID: (\d+)/.exec(error?.message ?? "");
      if (attempt >= 3 || !match) throw error;
      removedTabIds.add(Number(match[1]));
    }
  }
}

let closedParentsSaveQueued = false;

function rememberClosedParent(id, parentId) {
  closedParents.delete(id);
  closedParents.set(id, parentId ?? null);
  if (closedParentsSaveQueued) return;
  closedParentsSaveQueued = true;
  // At once, in case the background stops before its turn: nothing else knows where the closed tab's children go then.
  void closedParentsLoaded.then(storeClosedParents).catch(reportUnlessGone("rememberClosedParent: store"));
  void serialize(() => {
    closedParentsSaveQueued = false;
    return saveClosedParents();
  }).catch(reportUnlessGone("rememberClosedParent"));
}

const storeClosedParents = () => browser.storage.local.set({[CLOSED_PARENTS_KEY]: [...closedParents]});

// Keeps the closed parents that an open tab's stored parent leads to, and the most recent others, which closed tabs
// that Firefox can reopen may still lead to.
async function saveClosedParents() {
  await closedParentsLoaded;
  const tabs = (await browser.tabs.query({})).filter(tab => !tab.incognito && !removedTabIds.has(tab.id));
  const kept = new Set();
  for (const value of await readTabNodes(tabs)) {
    for (let id = value?.parentId; closedParents.has(id) && !kept.has(id); id = closedParents.get(id)) kept.add(id);
  }
  const others = [...closedParents.keys()].filter(id => !kept.has(id));
  for (const id of others.slice(0, Math.max(0, others.length - CLOSED_PARENT_LIMIT))) closedParents.delete(id);
  await storeClosedParents();
}

// Native IDs of open tabs that were closed before and have been placed since, while another tab still needs the closed one.
const placedTabs = new Set();

// A closed tab that is back goes where the tree shows it, also when its parent has moved since, and gets its children
// back; it takes them along in Firefox's tab strip too, so that the strip keeps the tree's order. Each closed tab is
// handled once, when it is first seen open again.
async function placeReopenedParents() {
  await closedParentsLoaded;
  if (!closedParents.size) return;
  const tabs = (await browser.tabs.query({})).filter(tab => !tab.incognito && !removedTabIds.has(tab.id));
  const nodes = await readTabNodes(tabs);
  // In a window that a page keeps from closing, they are placed once it has its groups back (waitForClose).
  const isBack = (tab, i) =>
    closedParents.has(nodes[i]?.id) && !placedTabs.has(tab.id) && !slowCloses.has(tab.windowId);
  const back = tabs.filter(isBack);
  if (!back.length) return;
  const needed = closedParentsNeeded(tabs, nodes);
  for (const windowId of new Set(back.map(tab => tab.windowId))) {
    const isBack = new Set(back.map(tab => tab.id));
    const reopened = (await windowTree(windowId)).filter(node => isBack.has(node.tabId));
    for (const node of reopened) {
      const isNeeded = needed.has(node.id);
      if (isNeeded) placedTabs.add(node.tabId);
      else closedParents.delete(node.id);
      // Another window's copy of the tab says nothing about the parent that it got in this one.
      const change = movedClosedTabs.get(node.id);
      if (!change || (isNeeded && change.windowId !== windowId)) continue;
      movedClosedTabs.delete(node.id);
      await writeTabNode(node.tabId, {...node, parentId: change.parentId});
    }
    // A window that Firefox does not change must not stop the others.
    if (reopened.length)
      await gatherBranches(windowId, new Set(reopened.map(node => node.id))).catch(
        reportUnlessGone("placeReopenedParents"),
      );
  }
  await saveClosedParents();
}

// The closed tabs that a tab is stored below and that are not open in its own window. An older window can have its own
// copy of them, which says nothing about this one.
function closedParentsNeeded(tabs, nodes) {
  const needed = new Set();
  const windows = Map.groupBy([...tabs.keys()], index => tabs[index].windowId);
  for (const indexes of windows.values()) {
    const stored = new Map(
      indexes.flatMap(index => (nodes[index]?.id ? [[nodes[index].id, nodes[index].parentId]] : [])),
    );
    for (const id of stored.keys()) {
      for (const above of storedAbove(id, stored)) if (!stored.has(above)) needed.add(above);
    }
  }
  return needed;
}

// Moves the tabs with their branches in Firefox's tab strip to where the tree shows them.
async function gatherBranches(windowId, ids) {
  const tree = await windowTree(windowId);
  const moving = withSplits(tree, ids);
  const desired = gatherOrder(tree, new Set(tree.filter(tab => ids.has(tab.id)).map(tab => tab.id)));
  if (!desired.some((tab, index) => tab !== tree[index])) return;
  await reorderTabs(
    windowId,
    tree,
    desired,
    tree.filter(tab => moving.has(tab.id)),
  );
}

// Tabs whose place in the tree changed without a command of Context Tree: pinned or unpinned in Firefox, or stored below
// a tab that left its place, usually because it closed. Window ID -> their native IDs, and the IDs of the tabs that left.
// Many of them wait for one check, which takes them out, so they are not in the windows' records (window-records.js).
// The check moves tabs, so it waits like a request for the window while a page keeps the window, or a tab of it, from
// closing (waitForClose): the tabs that such a close has closed are gathered when it has recorded what closed.
const strays = new Map();

/** @param {number} windowId @param {{tabId?: number, leftId?: string}} stray */
function gatherStrays(windowId, {tabId, leftId}) {
  let waiting = strays.get(windowId);
  if (!waiting) {
    waiting = {tabIds: new Set(), leftIds: new Set()};
    strays.set(windowId, waiting);
    void serialize(async turn => {
      await afterSlowCloses(turn, {windowIds: [windowId], contextIds: []});
      strays.delete(windowId);
      const tree = await windowTree(windowId);
      const stored = await readTabNodes(tree.map(tab => ({id: tab.tabId, windowId})));
      const parents = new Map(tree.map((tab, index) => [tab.id, stored[index]?.parentId]));
      const ids = tree.filter(
        tab => waiting.tabIds.has(tab.tabId) || !waiting.leftIds.isDisjointFrom(storedAbove(tab.id, parents)),
      );
      if (!ids.length) return;
      await gatherBranches(windowId, new Set(ids.map(tab => tab.id)));
      // They can have another parent now, also when none of them had to move.
      noteWindowChange(windowId);
    }).catch(reportUnlessGone("gatherStrays"));
  }
  if (tabId !== undefined) waiting.tabIds.add(tabId);
  if (leftId !== undefined) waiting.leftIds.add(leftId);
}

// Closed tabs whose stored parent changed after they closed. Closed ID -> its parent, and the window where it changed.
const movedClosedTabs = new Map();

// Every tab that the stored parents lead to from `id` up, open or closed.
function storedAbove(id, stored) {
  const above = new Set();
  for (let current = id; current && !above.has(current); ) {
    above.add(current);
    current = stored.has(current) ? stored.get(current) : closedParents.get(current);
  }
  return above;
}

// A tab can be stored under one of the `moved` tabs that a group's edge hides, and show under an ancestor of it. When the
// moved tab gets another parent, every other tab keeps the place it had in the tree `before`: a tab that moved along its
// parent among the moved tabs, and one that stayed its nearest ancestor that stayed, unless it now shows under a moved
// tab. When it is stored under a closed tab, that one gets the parent instead, if this is right for every tab below it,
// so that it takes its children back when it reopens.
async function keepShownParents(windowId, before, moved) {
  const shown = new Map(before.map(tab => [tab.id, tab.parentId]));
  const parents = new Map(
    before.map(({id, parentId}) => {
      let parent = parentId;
      if (!moved.has(id)) while (moved.has(parent)) parent = shown.get(parent);
      return [id, parent ?? null];
    }),
  );
  // Giving one tab its parent back can take another one from the tabs that are stored below it.
  for (let round = 0; round < 5; round++) if (!(await restoreParents(windowId, parents, moved))) return;
}

// One round of keepShownParents. Returns whether it changed something.
async function restoreParents(windowId, parents, moved) {
  // The move can make a loop of stored parents. The first read breaks it, and the second one shows what that changed.
  await windowTree(windowId);
  const tree = await windowTree(windowId);
  const staying = tree.filter(tab => {
    const parentId = parents.get(tab.id);
    if (parentId === undefined || tab.parentId === parentId) return false;
    return moved.has(tab.id) ? moved.has(parentId) : !moved.has(tab.parentId);
  });
  if (!staying.length) return false;
  const stored = await readTabNodes(tree.map(tab => ({id: tab.tabId, windowId})));
  // The closed tabs right above each tab, from its stored parent up.
  const closedAbove = new Map(
    tree.map((tab, index) => {
      const above = new Set();
      let id = stored[index]?.parentId;
      // A tab that is open again can still be in closedParents for a moment.
      while (closedParents.has(id) && !parents.has(id) && !above.has(id)) {
        above.add(id);
        id = closedParents.get(id);
      }
      return [tab.id, above];
    }),
  );
  for (const tab of staying) {
    const parentId = parents.get(tab.id);
    const top = [...closedAbove.get(tab.id)].at(-1);
    const below = tree.filter(other => closedAbove.get(other.id).has(top));
    if (moved.has(closedParents.get(top)) && below.every(other => parents.get(other.id) === parentId)) {
      rememberClosedParent(top, parentId);
      movedClosedTabs.set(top, {windowId, parentId});
    } else if (closedParents.get(top) !== parentId) {
      await writeOpenTabNode({...tab, parentId});
    }
  }
  return true;
}

async function readWindowTree(windowId, appearance, persist) {
  await closedParentsLoaded;
  const win = await browser.windows.get(windowId);
  invariant(!win.incognito, "privateWindow");
  const tabs = (await browser.tabs.query({windowId})).filter(tab => !removedTabIds.has(tab.id));
  noteTabOrder(windowId, tabs);
  const stored = await readTabNodes(tabs);
  // Stable ID -> native ID of the tab that has it.
  const allIds = new Map();
  // Stable ID -> native ID of the tab that had it first. A copy, or a reopened tab, can be anywhere in the strip.
  const owners = new Map();
  tabs.forEach(({id}, index) => {
    const own = stored[index]?.id;
    if (own) owners.set(own, Math.min(id, owners.get(own) ?? id));
  });
  const nodes = tabs.map((tab, index) => {
    let value = stored[index];
    const isOwn = value?.id && owners.get(value.id) === tab.id;
    // A copy that Firefox made just now. Two tabs with one ID can also come back together with their window.
    if (value?.id && !isOwn && openingTimes.has(tab.id) && !openingTimes.has(owners.get(value.id))) {
      value = copiedNode(value, openingTimes.get(tab.id));
    }
    const id = isOwn ? value.id : assignedTabId(tab.id, allIds);
    allIds.set(id, tab.id);
    return tabMetadata({
      id,
      parentId: value?.parentId ?? null,
      folded: value?.folded ?? false,
      label: value?.label,
      note: value?.note,
      editedAt: value?.editedAt,
      openedAt: Object.hasOwn(value ?? {}, "openedAt") ? value.openedAt : openingTimes.get(tab.id),
      lastUsedAt: Object.hasOwn(value ?? {}, "lastUsedAt")
        ? value.lastUsedAt
        : tab.active || !openingTimes.has(tab.id)
          ? tab.lastAccessed
          : null,
    });
  });
  const byNativeId = new Map(tabs.map((tab, i) => [tab.id, nodes[i]]));
  const byId = new Map(nodes.map(node => [node.id, node]));
  const groupIds = new Map(tabs.map((tab, i) => [nodes[i].id, tab.groupId > 0 ? tab.groupId : null]));
  const pinnedIds = new Set(tabs.flatMap((tab, i) => (tab.pinned ? [nodes[i].id] : [])));
  // The parent the tree shows: the stored one, or its nearest ancestor that is open, in the same Firefox tab group, and
  // pinned when the tab is. A tab that leaves the group, is unpinned, or whose closed parent comes back, rejoins the
  // stored one.
  function shownParent(node) {
    const seen = new Set();
    let current = node?.parentId;
    const fits = id =>
      byId.has(id) && groupIds.get(id) === groupIds.get(node.id) && (pinnedIds.has(id) || !pinnedIds.has(node.id));
    while (current && !fits(current)) {
      if (seen.has(current)) return null;
      seen.add(current);
      current = byId.has(current) ? byId.get(current).parentId : closedParents.get(current);
    }
    return current ?? null;
  }
  function wouldCycle(id, parentId) {
    const seen = new Set([id]);
    for (let current = parentId; current; current = shownParent(byId.get(current))) {
      if (seen.has(current)) return true;
      seen.add(current);
    }
    return false;
  }
  tabs.forEach((tab, i) => {
    if (!stored[i]) nodes[i].parentId = byNativeId.get(tab.openerTabId)?.id ?? null;
  });
  // A parent missing from the window stays stored: a closed parent comes back with the same ID when Firefox
  // reopens it or Undo close branch restores it, and its children rejoin it.
  const parents = nodes.map(shownParent);
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    const node = nodes[i];
    if (parents[i] && wouldCycle(node.id, parents[i])) {
      node.parentId = null;
      parents[i] = null;
      // The tabs that were stored below it may now show elsewhere.
      if (persist) gatherStrays(windowId, {tabId: tab.id, leftId: node.id});
    }
    const previous = stored[i];
    if (
      persist &&
      (previous?.id !== node.id ||
        previous.parentId !== node.parentId ||
        previous.folded !== node.folded ||
        previous.openedAt !== node.openedAt ||
        previous.lastUsedAt !== node.lastUsedAt ||
        previous.note !== node.note)
    ) {
      await writeTabNode(tab.id, node);
    }
  }
  const tree = tabs.map((tab, index) => {
    learnPageTitle(tab);
    if (tab.pendingUrl) forgetReplacedAddress(tab);
    const url = treeUrl(tab.url);
    const placeholder = placeholderTarget(tab.url);
    // A placeholder without a title stands for a tab titled with its URL, also before the placeholder page loads.
    const shownTitle =
      groupPageName(tab.url) || placeholder?.title || placeholder?.url || tab.title || url || "New tab";
    // An unloaded tab opened before its page title was known is titled with its exact URL. The shortened address
    // that Firefox gives a page that loaded without a title counts as that page's title.
    const pageTitle = tab.discarded && isUrlTitle(shownTitle, url) ? null : shownTitle;
    return {
      ...nodes[index],
      parentId: parents[index],
      tabId: tab.id,
      title: nodes[index].label || pageTitle || url,
      pageTitle,
      url,
      ...(placeholder && isOtherAddonPage(url) && {elsewhere: true}),
      pinned: tab.pinned,
      ...(appearance && {
        favIconUrl: tab.favIconUrl ?? null,
        discarded: tab.discarded,
        muted: tab.mutedInfo?.muted === true,
        audible: tab.audible === true,
        group: isGroupPage(tab.url),
        ...(hasNewPage(tab.id) && {newPage: true}),
      }),
      active: tab.active,
      cookieStoreId: tab.cookieStoreId,
      ...(tab.groupId > 0 && {groupId: tab.groupId}),
      // Firefox before 149 has no split views.
      ...(tab.splitViewId > 0 && {splitId: tab.splitViewId}),
    };
  });
  await learnSavedTitles(tree);
  // A tab that Firefox duplicated has the stored ID of the other one until it gets its own.
  tree.forEach(({id, tabId}, index) => {
    const from = stored[index]?.id;
    if (from && from !== id) copyPageTitle(tree.find(node => node.id === from)?.tabId, tabId);
  });
  return appearance ? withEarlierTitles(tree) : tree;
}

// Whether a title is only the tab's URL, in any spelling that leads to the same address.
function isUrlTitle(title, url) {
  return title === url || (URL.canParse(title) && URL.canParse(url) && new URL(title).href === new URL(url).href);
}

// The page title of a saved tab, whose `title` is its name when it has one, or null when it is unknown. Tabs saved
// before names existed and some imported tabs have no `pageTitle`. Their `title` is the page title, unless it equals
// the label: older saved tabs stored the label as the title, and Sidebery imports a custom title as both. A title
// that is only the URL counts as unknown. Callers fall back to the URL, never to `title`, which can be the name.
function savedPageTitle(node) {
  const title =
    groupPageName(node.url) || node.pageTitle || (node.label && node.title === node.label ? null : node.title);
  return title && !isUrlTitle(title, node.url) ? title : null;
}

function groupUrl() {
  return browser.runtime.getURL("group.html");
}

function isGroupPage(url) {
  return typeof url === "string" && url.startsWith(groupUrl() + "#");
}

// A name cut in the middle of an emoji has half a character, which cannot be encoded as it is.
function groupPageUrl(name) {
  return `${groupUrl()}#${encodeURIComponent(name.toWellFormed())}`;
}

// The name in a group page's URL, which the page shows as its heading and title, or null when there is none.
function groupPageName(url) {
  if (!isGroupPage(url)) return null;
  try {
    return decodeURIComponent(url.slice(groupUrl().length + 1)) || null;
  } catch {
    return null;
  }
}

// Gives an open group page its new name without a new entry in the tab's history. Firefox shows about:blank for a
// moment when the tab was unloaded, so this waits for the new URL: a park right after it then saves that one.
async function renameGroupTab(tabId, name) {
  await browser.tabs.update(tabId, {url: groupPageUrl(name), loadReplace: true});
  for (let waited = 0; groupPageName((await browser.tabs.get(tabId)).url) !== name; waited += GROUP_RENAME_POLL_MS) {
    if (waited >= GROUP_RENAME_WAIT_MS) return false;
    await new Promise(resolve => setTimeout(resolve, GROUP_RENAME_POLL_MS));
  }
  return true;
}

// The pages of Context Tree that a tab can show: every .html file of the extension. Firefox also has _generated_background_page.html, which would start the
// background a second time: every request then runs twice.
const OWN_PAGES = new Set(
  ["analytics", "archive", "contexts", "events", "group", "options", "placeholder", "sidebar", "tabs"].map(
    name => `${name}.html`,
  ),
);

function canReopen(url) {
  if (typeof url !== "string") return false;
  if (url === "about:blank" || url === "about:newtab") return true;
  try {
    const {protocol, hostname, pathname} = new URL(url);
    if (!hostname) return false;
    if (["http:", "https:"].includes(protocol)) return true;
    // Opened from here, a page of any extension runs, also one that websites cannot open. Firefox gives each extension a
    // random address, which an imported context cannot know. In Chrome the address is public, so only own pages open.
    const own = new URL(placeholderPage());
    if (protocol === own.protocol && hostname === own.hostname) return OWN_PAGES.has(pathname.replace(/^\/+/, ""));
    // The background page of another add-on would start its background a second time.
    const isBackground = /^\/+_generated_background_page\.html$/i.test(decodeURIComponent(pathname));
    return protocol === own.protocol && protocol === "moz-extension:" && !isBackground;
  } catch {
    return false;
  }
}

// What a saved address of Settings can name: its pages. The palette and other pages also link to parts of them.
// Such a tab opens again at the page, and not at the control.
const SETTINGS_PAGES = new Set(["#home", "#appearance", "#tabs", "#search", "#shortcuts", "#tools", "#welcome"]);
const SETTINGS_LINKS = new Map([
  ["#action-heading", "#tools"],
  ["#approval-screen", "#tools"],
  ["#approve-everything", "#tools"],
  ["#clients-heading", "#tools"],
  ["#data-consent", "#tools"],
  ["#data-consent-allow", "#tools"],
  ["#save-contexts", "#tabs"],
  ["#load-contexts", "#tabs"],
]);

// The address at which a saved or imported tab with a page of Context Tree opens again: that page, with a fragment only
// for a page of Settings, the name of a group page and the site in Your tabs, which these pages only show. Any other
// address stays as it is.
function ownPageUrl(url) {
  const {protocol, hostname, pathname, hash} = new URL(url);
  const own = new URL(placeholderPage());
  if (protocol !== own.protocol || hostname !== own.hostname) return url;
  let kept = "";
  if (pathname === "/group.html" || pathname === "/tabs.html") kept = hash;
  else if (pathname === "/options.html") kept = SETTINGS_PAGES.has(hash) ? hash : (SETTINGS_LINKS.get(hash) ?? "");
  return `${browser.runtime.getURL("")}${pathname.replace(/^\/+/, "")}${kept}`;
}

function placeholderPage() {
  return browser.runtime.getURL("placeholder.html");
}

// Whether an address is a page of another add-on in Firefox, which has a random part that each browser profile makes anew.
function isOtherAddonPage(url) {
  if (!url?.startsWith("moz-extension:") || !URL.canParse(url)) return false;
  return new URL(url).hostname !== new URL(placeholderPage()).hostname;
}

// Firefox refuses to open privileged pages such as about:preferences or file:// URLs from an
// extension, so those tabs reopen as a placeholder page that carries the original URL and title. So does
// a page of another add-on that is from another browser profile (`elsewhere`), where its address meant something.
function openableUrl(node) {
  const isElsewhere = node.elsewhere && isOtherAddonPage(node.url);
  if (canReopen(node.url) && !isElsewhere) return ownPageUrl(node.url);
  return `${placeholderPage()}#${new URLSearchParams({url: node.url ?? "", title: savedPageTitle(node) ?? ""})}`;
}

function placeholderTarget(url) {
  const prefix = placeholderPage() + "#";
  if (typeof url !== "string" || !url.startsWith(prefix)) return null;
  const params = new URLSearchParams(url.slice(prefix.length));
  return {url: params.get("url") ?? "", title: params.get("title") ?? ""};
}

function treeUrl(url) {
  return placeholderTarget(url)?.url ?? url;
}

/** @param {Record<string, SavedContext>} items @param {string} id */
function contextById(items, id) {
  invariant(Object.hasOwn(items, id), "contextNotFound");
  return items[id];
}

// Reads a context's tab tree from wherever it lives: an open context from its bound window,
// a parked context from its saved tabs. Without a context ID, reads the given window, named or not.
// Returns {items, context, windowId, tabs}; windowId is null exactly when the context is parked.
// persist = false reads the window without writing repaired tab metadata.
/** @param {{contextId?: string, windowId?: number}} target */
async function contextTabTree({contextId, windowId}, persist = true) {
  if (!contextId) {
    invariant(Number.isInteger(windowId), "contextOrWindowId");
    return {items: null, context: null, windowId, tabs: await windowTree(windowId, false, persist)};
  }
  const items = await contexts();
  const context = contextById(items, contextId);
  const live = (await openWindows()).find(win => win.contextId === context.id);
  return {
    items,
    context,
    windowId: live?.id ?? null,
    tabs: live ? await windowTree(live.id, false, persist) : context.tabs,
  };
}

// Every saved context as the palette lists it: where it is open, how many tabs it has, and what parking or archiving it
// would lose. With `others: "brief"`, as a sidebar shows them: only the context of the window that asks comes with all of
// that, but without the number of its tabs, which that window shows itself. Every other one comes as a list to pick one
// from shows it (ContextChoice): nothing goes through its saved tabs or asks what its window would lose, and only the
// windows of those that are open are asked for their tabs, to count them.
/**
 * @overload
 * @param {MethodParams<"context.list"> & VariantParams<"context.list">} params
 * @returns {Promise<VariantResult<"context.list">>}
 */
/**
 * @overload
 * @param {MethodParams<"context.list">} params
 * @returns {Promise<ContextRow[]>}
 */
/** @param {MethodParams<"context.list">} params */
async function contextRows(params) {
  const isBrief = params.others === "brief";
  const [windows, items, usage, allTabs] = await Promise.all([
    openWindows(),
    contexts(),
    usageFor(CONTEXT_USAGE_KEY),
    isBrief ? null : browser.tabs.query({}),
  ]);
  // Of several windows with the same context, the one that asks counts.
  const inOrder = [...windows.filter(win => win.id === params.windowId), ...windows];
  const windowOf = id => inOrder.find(win => win.contextId === id)?.id ?? null;
  const isWhole = windowId => !isBrief || (windowId !== null && windowId === params.windowId);
  const counted = windows.filter(({id, contextId}) => contextId && windowOf(contextId) === id && !isWhole(id));
  // One of them can have closed since.
  const tabsOfWindow = ({id}) => browser.tabs.query({windowId: id}).catch(reportUnlessGone("contextRows", []));
  const openTabs = allTabs ?? (await Promise.all(counted.map(tabsOfWindow))).flat();
  // An open context counts the tabs in its window, as its preview lists them; a parked one its saved tabs.
  const liveCount = id => openTabs.filter(tab => tab.windowId === id && !removedTabIds.has(tab.id)).length;
  return await Promise.all(
    Object.values(items).map(async saved => {
      const {tabs, ...context} = saved;
      const windowId = windowOf(context.id);
      const count = () => (windowId === null ? tabs.length : liveCount(windowId));
      const listed = {note: context.note ?? "", windowId, lastUsedAt: usage[context.id] ?? latestTabUse(saved)};
      if (!isWhole(windowId)) return {id: context.id, name: context.name, ...listed, tabs: count()};
      return {
        ...context,
        ...listed,
        ...(!isBrief && {tabs: count()}),
        older: windowId !== null && (await isOlderWindow(windowId, saved)),
        ...(windowId === null
          ? {drops: [], newerPages: [], mayReplacePages: false}
          : await parkingLoss(windowId, saved)),
        archive: await archivePlan(windows, saved, params.windowId),
      };
    }),
  );
}

// A window's tabs and groups as its context should hold them: without the unused blank tab of an empty context, and with
// one active tab. `tree` is every tab.
async function liveContext(windowId) {
  const tree = await windowTree(windowId);
  const unused = await unusedBlankTab(windowId, tree);
  const used = unused ? pruneTree(tree, id => id !== unused.id) : tree;
  const activeId = (used.find(tab => tab.active) ?? used[0])?.id;
  const live = {
    tabs: used.map(tab => ({...tab, active: tab.id === activeId})),
    groups: used.some(tab => tab.groupId) ? await withGroupTimes(windowId, await windowGroups(windowId)) : [],
  };
  return {tree, live};
}

// The context with its window's tabs, as saved by the user: without the mark of auto-saved tabs (see auto-save.js).
// `keep` is what the user keeps of a context that is newer than its window (see newer-pages.js). The window then stays the
// older one, also when a page keeps it open.
/**
 * @param {Omit<SavedContext, "tabs"> & {tabs?: SavedTab[]}} context @param {number} windowId
 * @param {{isAuto?: boolean, keep?: {tabs: Set<StableTabId>, pages: Map<StableTabId, SavedTab>} | null}} [how]
 * @returns {Promise<Captured>}
 */
async function capture(context, windowId, {isAuto = false, keep = null} = {}) {
  // An older window can lack names and notes that the context has.
  if (context.tabs?.length && !isAuto && !returningWindow(windowId)) {
    if (!(await isCurrentWindow(windowId, context))) await keepNewerEdits(windowId, context, {keepsText: true});
  }
  const {tree, live} = await liveContext(windowId);
  const {tabs: marked, groups} = await completeReturnedTree(windowId, context, live);
  const tabs = marked.map(({autoSaved: _, ...node}) => node);
  const {groups: _, ...rest} = context;
  let snapshot = {
    ...rest,
    ...(groups.length && {groups}),
    savedAt: new Date().toISOString(),
    tabs,
  };
  if (keep) snapshot.tabs = withKeptPages(tabs, keep, context);
  if (!isAuto) snapshot = await withTabsElsewhere(windowId, context, snapshot, keep?.tabs);
  const goneOn = await tabsGoneOn(windowId, context, tree);
  // Before the window gets its name, after which it must not close.
  const origin = keep ? await originOf(windowId) : await currentOrigin(windowId, true);
  // Kept tabs and pages are as they were saved, so they stay from where they are.
  snapshot.tabs = withPageOrigins(snapshot.tabs, context.tabs, origin, id => goneOn.has(id));
  const others = currentWindowsBeside(windowId, context.id);
  if (!keep) await followWindow(windowId, context, tree, {isAuto});
  else await takeUnkeptPages(context.id, tree, keep);
  makeOlder(others);
  return {snapshot, browserTabs: tree, summary: {saved: true, tabs: snapshot.tabs.length}};
}

// `turn`: that of a page's request, which lets other jobs run while a page keeps the window open (waitForClose).
// `going`: the windows that the request closes, when there are more than this one.
/**
 * @param {number} windowId @param {any[]} original @param {{id: string, name: string}} context
 * @param {{isArchive?: boolean, turn?: QueueTurn, going?: number[]}} [how]
 */
async function closeCapturedWindow(
  windowId,
  original,
  {id: contextId, name},
  {isArchive = false, turn, going = [windowId]} = {},
) {
  // Firefox still lists a tab that was already closing when the tabs were saved.
  const openTabs = async () => (await browser.tabs.query({windowId})).filter(tab => !removedTabIds.has(tab.id));
  const current = await openTabs();
  const same =
    current.length === original.length &&
    current.every(
      (tab, i) =>
        tab.id === original[i].tabId &&
        // A tab whose address was known all along may have started to load in the meantime.
        [original[i].url, withKnownAddresses([original[i]])[0].url].includes(treeUrl(tab.url)) &&
        tab.pinned === original[i].pinned &&
        tab.active === original[i].active &&
        tab.cookieStoreId === original[i].cookieStoreId,
    );
  invariant(same, "tabsChangedWhileSaving");
  // The palette in this window closes, so it does not cover the page's leave prompt.
  browser.runtime
    .sendMessage(/** @satisfies {Broadcast} */ ({windowClosing: windowId}))
    .catch(reportUnlessGone("closeCapturedWindow: tell the pages"));
  const groups = await dissolveGroups(windowId, original);
  await rememberClosedGroups(groups, original);
  const regroup = async () => {
    if (!groups.length) return;
    await applyGroups(windowId, original, groups).catch(reportUnlessGone("closeCapturedWindow: group the tabs again"));
    await forgetClosedGroupTabs(new Set(original.map(tab => tab.id))).catch(
      reportUnlessGone("closeCapturedWindow: forget the closed groups"),
    );
  };
  // The groups took a moment, in which the user can have opened a tab. Only that counts: a palette in a tab has just
  // closed, and the unloaded tab that Firefox then shows has no address at first.
  const known = new Set(original.map(node => node.tabId));
  if (!(await openTabs()).every(tab => known.has(tab.id))) {
    await regroup();
    throw contextTreeError("tabsChangedWhileSaving");
  }
  // While a page's leave prompt is open, windows.remove waits for the answer, and after "Stay on page" it never
  // settles, so the wait is bounded. A later "Leave" still closes the window, and the context, already saved, is then
  // parked. Only the start of the wait holds the queue up (waitForClose).
  const timers = [];
  const after = ms => new Promise(resolve => timers.push(setTimeout(() => resolve(false), ms)));
  let isRemoved = false;
  const removed = browser.windows.remove(windowId).then(() => {
    isRemoved = true;
    return true;
  });
  const [early, late] = [after(WINDOW_CLOSE_QUEUE_MS), after(WINDOW_CLOSE_WAIT_MS)];
  let closed;
  try {
    closed =
      (await Promise.race([removed, early])) ||
      (await waitForClose(turn, windowId, contextId, going, Promise.race([removed, late]))) ||
      // The user can have chosen to leave after the wait ended, while the request waited for the queue's turn again.
      isRemoved ||
      hasClosed(windowId);
  } catch (error) {
    await regroup();
    throw error;
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
  if (!closed) {
    // Firefox has not answered windows.remove: the prompt can still be open, and the window goes if its user chooses to
    // leave, whenever that is. After "Stay on page" Firefox never answers, so the mark stays until the window closes.
    const record = windowRecord(windowId);
    if (record) record.closePending = true;
    const settled = () => {
      const known = knownWindow(windowId);
      if (known) known.closePending = false;
    };
    removed.then(settled, settled);
    await regroup();
    const notice = {name, ...(isArchive && {isArchive})};
    // It can have closed while its tabs were grouped again, and then nothing would drop the notice.
    if (!hasClosed(windowId)) stillOpenNotices.set(windowId, notice);
    browser.runtime
      .sendMessage(/** @satisfies {Broadcast} */ ({windowStillOpen: windowId, ...notice}))
      .catch(reportUnlessGone("closeCapturedWindow: tell the pages it stayed"));
  }
  if (isArchive) invariant(closed, "windowNotArchived", tabNames(original.filter(tab => tab.active)));
  invariant(closed, "windowNotClosed");
}

// The notice that a window stayed open, for the palette that opens in it next. It is given once.
/** @param {MethodParams<"palette.notice">} params */
function takeStillOpenNotice(params) {
  const notice = stillOpenNotices.get(params.windowId);
  stillOpenNotices.delete(params.windowId);
  return notice ?? null;
}

function boundWindow(windows, windowId) {
  const window = windows.find(win => win.id === windowId);
  invariant(window?.contextId, "unnamedWindow");
  return window;
}

async function createContextTab(node, windowId, index) {
  const options = {
    windowId,
    index,
    active: false,
    pinned: node.pinned,
  };
  if (node.url !== "about:newtab") options.url = openableUrl(node);
  if (!node.active && !node.pinned && /^https?:/.test(node.url)) {
    options.discarded = true;
    // A page title that is not known yet shows the URL until the page loads, so it is never taken for the name.
    options.title = savedPageTitle(node) ?? node.url;
  }
  if (node.cookieStoreId) options.cookieStoreId = node.cookieStoreId;
  const tab = await createInContainer(options);
  givenTabs.add(tab.id);
  // The page may fail to load before Firefox knows its title.
  seedPageTitle(tab.id, node.url, savedPageTitle(node));
  try {
    await writeTabNode(tab.id, node);
    return tab;
  } catch (error) {
    // A tab that turns out to be a download closes at once. It must not keep a whole context from opening.
    if (await tabClosed({tabId: tab.id})) return tab;
    await browser.tabs.remove(tab.id).catch(reportUnlessGone("createContextTab: close the tab"));
    throw error;
  }
}

// Opens a context's saved tabs in a new window, or a blank tab when it has none. `keepFocus` leaves the window that is in
// front there. Without it, a new window comes to the front, whatever `focus` is.
async function openContext(context, windows, focus = true, keepFocus = false) {
  const existing = context.id && windows.find(win => win.contextId === context.id);
  if (existing) {
    if (focus) await browser.windows.update(existing.id, {focused: true});
    return existing.id;
  }

  const created = await openBlankWindow(!keepFocus);
  const opened = [];
  let placeholder;
  try {
    [placeholder] = await browser.tabs.query({windowId: created.id});
    if (context.tabs.length) {
      let selected;
      const members = [];
      for (const [index, node] of context.tabs.entries()) {
        const tab = await createContextTab(node, created.id, index + 1);
        if (node.active) selected = tab.id;
        members.push({tabId: tab.id, groupId: node.groupId});
        opened.push({id: node.id, tabId: tab.id});
      }
      if (context.groups?.length) await applyGroups(created.id, members, context.groups);
      await forgetClosedGroupTabs(new Set(context.tabs.map(node => node.id)));
      if (selected !== undefined) {
        await browser.tabs.update(selected, {active: true}).catch(async error => {
          if (!(await tabClosed({tabId: selected}))) throw error;
        });
      }
      // Firefox still lists a tab that is closing.
      const left = (await browser.tabs.query({windowId: created.id})).filter(tab => !removedTabIds.has(tab.id));
      if (left.length > 1) await closeOwnBlank(placeholder.id);
    }
    if (context.id) {
      await followWindow(created.id, context, opened, {isOpened: true});
      await browser.sessions.setWindowValue(created.id, WINDOW_KEY, context.id);
      const items = await contexts();
      if (Object.hasOwn(items, context.id)) {
        // If this fails, the next auto-save does it.
        await saveContext(items[context.id]).catch(reportUnlessGone("openContext: save the window's name"));
      }
    }
    if (!context.tabs.length) {
      const [blank] = await windowTree(created.id);
      await browser.sessions.setWindowValue(created.id, BLANK_TAB_KEY, blank.id);
    }
    return created.id;
  } catch (error) {
    const pages = opened.map(({tabId}) => tabId);
    await closeOwnWindow(created.id, {blankId: placeholder?.id, pages}).catch(
      reportUnlessGone("openContext: close it"),
    );
    throw error;
  }
}

// Opens a context that the user goes on with. The spare window that parking the last one left behind is not needed then.
async function reopenContext(context, windows, focus) {
  const windowId = await openContext(context, windows, focus);
  for (const win of await openWindows()) {
    if (win.id !== windowId && !win.contextId)
      await closeUnusedSpare(win.id).catch(reportUnlessGone("reopenContext: close the spare window"));
  }
  return windowId;
}

// Opens the saved tabs that parking the window would lose, in that window: each in its branch, and the others at the end.
/** @param {number} windowId */
async function openMissingTabs(windowId) {
  const win = boundWindow(await openWindows(), windowId);
  const context = contextById(await contexts(), win.contextId);
  await isCurrentWindow(windowId, context);
  const missing = await tabsParkingDrops(windowId, context);
  await closedTabsLeft(windowId);
  const members = [];
  for (const node of missing) {
    const tabs = await browser.tabs.query({windowId});
    const index = node.pinned ? tabs.filter(tab => tab.pinned).length : tabs.length;
    const {id} = await createContextTab({...node, active: false}, windowId, index);
    members.push({tabId: id, groupId: node.groupId});
  }
  if (members.some(({groupId}) => groupId)) await applyGroups(windowId, members, context.groups ?? []);
  await gatherBranches(windowId, new Set(missing.map(node => node.id))).catch(reportUnlessGone("openMissingTabs"));
  return {opened: missing.length};
}

async function markSpareWindow(windowId) {
  const [tab] = await windowTree(windowId);
  if (tab) await browser.sessions.setWindowValue(windowId, SPARE_WINDOW_KEY, tab.id);
}

// Closes the window if parking made it and nothing was opened in it since. Tabs that were closed in a window can't be
// reopened once it is gone.
async function closeUnusedSpare(windowId) {
  const blankId = await browser.sessions.getWindowValue(windowId, SPARE_WINDOW_KEY);
  if (!blankId) return;
  const [tab, ...others] = await browser.tabs.query({windowId});
  if (others.length) return;
  const [node] = await windowTree(windowId);
  if (node?.id !== blankId || (await closedTabSessions(windowId)).length) return;
  if (await closeOwnBlank(tab.id)) await closeEmptiedWindow(windowId, new Set([tab.id]), true);
}

async function forgetContexts(removed) {
  const usage = await usageFor(CONTEXT_USAGE_KEY);
  for (const {id} of removed) delete usage[id];
  await storeContexts({removed: removed.map(({id}) => id), others: {[CONTEXT_USAGE_KEY]: {...usage}}});
  for (const context of removed) Drafts.forgetContext(context);
  await forgetEmptiedContexts(item => removed.some(({id}) => id === item.contextId));
}

function checkNewName(items, name) {
  const used = usedName(
    items.map(item => item.name),
    name,
  );
  if (used === undefined) return;
  invariant(!isEqualName(used, name), "nameInUse");
  throw contextTreeError("nameLooksUsed", name, used);
}

function namedContext(items, window, input) {
  const given = typeof input === "string" ? input.trim() : "";
  const context = items[window.contextId];
  // A context keeps the name it has. Another one can look the same: names were compared only by their case before.
  if (context && context.name.trim() === given) return context;
  const name = withoutHiddenText(given).trim();
  invariant(name && name.length <= 80, "nameLength");
  checkNewName(
    Object.values(items).filter(item => item !== context),
    name,
  );
  return {...context, id: window.contextId ?? crypto.randomUUID(), name};
}

/** @param {MethodParams<"context.rename">} params */
async function renameContext(params) {
  const items = await contexts();
  const context = contextById(items, params.contextId);
  const {name} = namedContext(items, {contextId: context.id}, params.name);
  await saveContext({...context, name});
  return {id: context.id, name};
}

/** @param {MethodParams<"context.delete">} params */
async function deleteContext(params) {
  const [items, windows] = await Promise.all([contexts(), openWindows()]);
  const context = contextById(items, params.contextId);
  invariant(!windows.some(win => win.contextId === context.id), "deleteOpenContext");
  invariant(context.tabs.length === params.expectedTabs, "savedTabCountChanged");
  await forgetContexts([context]);
  return {id: context.id};
}

// Waits for the window's addresses before it is parked or switched away from. The user can close it meanwhile, so an
// auto-save comes first. Returns the contexts, read again after that.
async function contextsAfterWait(windowId, items) {
  let waited = false;
  await waitForAddresses(windowId, undefined, async () => {
    waited = true;
    await saveOpenContexts([windowId]).catch(reportUnlessGone("contextsAfterWait"));
  });
  return waited ? contexts() : items;
}

// Firefox quits without any window, so a blank one opens when the windows `closing` are the last that stay.
/** @param {number[]} closing */
async function openSpareWindow(closing) {
  // A window that a page keeps from closing goes when its user chooses to leave the page, so it does not count: during
  // the wait for the answer, and after it for as long as the window is open, as Firefox does not tell when the user
  // stays (mayGo). If the user stays on the page, or has stayed, the blank window is left next to that one, as it is
  // after any park that a page stopped.
  const others = (await openWindows()).filter(win => !closing.includes(win.id));
  if ((await windowsThatStay(others)).length) return null;
  const blank = await browser.windows.create({url: "about:blank"});
  await markSpareWindow(blank.id).catch(reportUnlessGone("openSpareWindow"));
  return blank;
}

/** @param {ParkingAgreement} [agreed] @param {QueueTurn} [turn] */
async function park(named, window, before, agreed, turn) {
  const items = await contextsAfterWait(window.id, before);
  const context = {...named, ...items[named.id], name: named.name};
  const keep = await checkParkingLoss(window.id, context, agreed);
  const {snapshot, browserTabs, summary} = await capture(context, window.id, {keep});
  await saveContext(snapshot);
  if (window.contextId !== context.id) {
    await browser.sessions.setWindowValue(window.id, WINDOW_KEY, context.id);
  }
  const blank = await openSpareWindow([window.id]);
  try {
    await closeCapturedWindow(window.id, browserTabs, context, {turn});
  } catch (error) {
    // The window may still close when the user answers its page's prompt, so keep Firefox's spare window then.
    if (blank && error.code !== "windowNotClosed")
      await closeUnusedSpare(blank.id).catch(reportUnlessGone("park: close the spare window"));
    throw error;
  }
  return {id: snapshot.id, ...summary};
}

// Names a window, which saves it as a context.
/** @param {MethodParams<"context.bind">} params @returns {Promise<MethodResult<"context.bind">>} */
async function bindContext(params) {
  const items = await contexts();
  const windows = await openWindows();
  const win = windows.find(item => item.id === params.windowId);
  invariant(win, "windowNotFound");
  const context = namedContext(items, win, params.name);
  // Saving an older window would replace what its context has. It only gets the name.
  if (context.tabs?.length && !(await isCurrentWindow(win.id, context))) {
    await saveContext(context);
    return {id: context.id, name: context.name, saved: true, tabs: context.tabs.length};
  }
  const {snapshot, summary} = await capture(context, win.id);
  await saveContext(snapshot);
  await browser.sessions.setWindowValue(win.id, WINDOW_KEY, snapshot.id);
  if (win.focused) await rememberContextUse(snapshot.id, Date.now());
  return {id: snapshot.id, name: snapshot.name, ...summary};
}

// Opens a new window that is saved as a context with the given name.
/** @param {MethodParams<"context.create">} params */
async function createContext(params) {
  const items = await contexts();
  const context = {...namedContext(items, {}, params.name), tabs: []};
  const created = await browser.windows.create({focused: true});
  const [first] = await browser.tabs.query({windowId: created.id});
  try {
    await browser.sessions.setWindowValue(created.id, WINDOW_KEY, context.id);
    const [start, ...others] = await windowTree(created.id);
    if (start && !others.length && isBlankTab(start)) {
      await browser.sessions.setWindowValue(created.id, BLANK_TAB_KEY, start.id);
    }
    const {snapshot} = await capture(context, created.id);
    await saveContext(snapshot);
  } catch (error) {
    await closeOwnWindow(created.id, {blankId: first?.id}).catch(reportUnlessGone("context.create: close it"));
    throw error;
  }
  await rememberContextUse(context.id, Date.now());
  return {id: context.id, name: context.name, windowId: created.id};
}

/** @param {MethodParams<"context.park">} params @param {QueueTurn} [turn] */
async function parkContext(params, turn) {
  const items = await contexts();
  const windows = await openWindows();
  const win = windows.find(item => item.id === params.windowId);
  invariant(win, "windowNotFound");
  if (params.contextId !== undefined) {
    invariant(win.contextId === params.contextId, "windowContextChanged");
  }
  if (params.name === undefined) boundWindow(windows, win.id);
  const context = params.name === undefined ? contextById(items, win.contextId) : namedContext(items, win, params.name);
  return await park(context, win, items, params, turn);
}

// Saves the window's context. "context.switch" then opens another context and closes this window.
/**
 * @overload
 * @param {MethodParams<"context.save">} params @param {"context.save"} method
 * @returns {Promise<MethodResult<"context.save">>}
 */
/**
 * @overload
 * @param {MethodParams<"context.switch">} params @param {"context.switch"} method @param {QueueTurn} [turn]
 * @returns {Promise<MethodResult<"context.switch">>}
 */
/**
 * @param {{windowId?: number, contextId?: string} & ParkingAgreement} params
 * @param {"context.save" | "context.switch"} method @param {QueueTurn} [turn]
 */
async function saveOrSwitchContext(params, method, turn) {
  let items = await contexts();
  const windows = await openWindows();
  const windowId =
    params.windowId ??
    (method === "context.switch" ? (await browser.windows.getLastFocused({windowTypes: ["normal"]})).id : undefined);
  const win = boundWindow(windows, windowId);
  if (method === "context.switch" && params.contextId !== win.contextId) {
    items = await contextsAfterWait(win.id, items);
  }
  const context = contextById(items, win.contextId);
  const isParking = method === "context.save" || params.contextId !== win.contextId;
  const keep = isParking ? await checkParkingLoss(win.id, context, params) : null;
  const {snapshot: captured, browserTabs, summary} = await capture(context, win.id, {keep});
  // The window can close while the other context opens. The context is saved with its name all the same.
  const snapshot = withWindow(captured);
  if (method === "context.save") {
    await saveContext(snapshot);
    return {id: context.id, ...summary};
  }
  const target = contextById(items, params.contextId);
  const targetWindowId = await openContext(target, windows);
  await saveContext(snapshot);
  if (targetWindowId !== win.id) {
    // The target window is in front, so the leave prompt that kept this window open could go unseen. A window
    // that had focus during the wait was seen, and the user may have moved on, so it stays where it is.
    let seen = false;
    const watch = focused => {
      if (focused === win.id) seen = true;
    };
    browser.windows.onFocusChanged.addListener(watch);
    try {
      await closeCapturedWindow(win.id, browserTabs, context, {turn});
    } catch (error) {
      if (error.code === "windowNotClosed" && !seen) {
        await browser.windows.update(win.id, {focused: true}).catch(reportUnlessGone("context.switch: show it"));
      }
      throw error;
    } finally {
      browser.windows.onFocusChanged.removeListener(watch);
    }
  }
  return {windowId: targetWindowId, ...summary};
}

/** @param {MethodParams<"context.open">} params */
async function reopenSavedContext(params) {
  const context = contextById(await contexts(), params.contextId);
  return {windowId: await reopenContext(context, await openWindows())};
}

// The node with its stored parent, which can be a closed tab that is not in the tree (see
// readWindowTree), so that writing other fields does not detach the node from it.
async function withStoredParent(node, windowId) {
  if (removedTabIds.has(node.tabId)) return {...node, parentId: closedParents.get(node.id) ?? node.parentId};
  const stored = await readTabNode({id: node.tabId, windowId});
  return {...node, parentId: stored?.parentId ?? node.parentId};
}

async function modifyTab(params, changes) {
  const tree = await windowTree(params.windowId);
  const node = tree.find(tab => tab.id === params.tabId);
  invariant(node, "tabMissing");
  await writeTabNode(node.tabId, {...(await withStoredParent(node, params.windowId)), ...changes(tree, node)});
}

/** @param {MethodParams<"tab.fold">} params */
async function foldTab(params) {
  invariant(typeof params.folded === "boolean", "foldedBoolean");
  await modifyTab(params, () => ({folded: params.folded}));
  return {};
}

// Gives the tab the parent that `changes` returns, and moves it there in the strip with its branch.
async function reparentTab({windowId, tabId}, changes) {
  const before = await windowTree(windowId);
  await modifyTab({windowId, tabId}, changes);
  await keepShownParents(windowId, before, new Set([tabId, ...descendantIds(before, [tabId])]));
  await gatherBranches(windowId, new Set([tabId]));
}

/** @param {MethodParams<"tab.reparent">} params */
async function reparentUnder(params) {
  await reparentTab(params, (tree, node) => {
    const parentId = params.parentId ?? null;
    const byId = new Map(tree.map(tab => [tab.id, tab]));
    validateParent(byId, node.id, parentId);
    validatePinnedParent(node, byId.get(parentId));
    invariant(!parentId || byId.get(parentId).groupId === node.groupId, "actionAcrossGroups");
    return {parentId};
  });
  return {};
}

/**
 * @overload
 * @param {number} windowId @param {StableTabId[]} tabIds @param {true} appearance
 * @returns {Promise<ShownTreeTab[]>}
 */
/**
 * @overload
 * @param {number} windowId @param {StableTabId[]} tabIds @param {boolean} [appearance]
 * @returns {Promise<TreeTab[]>}
 */
/** @param {number} windowId @param {StableTabId[]} tabIds @param {boolean} [appearance] */
async function liveTabTargets(windowId, tabIds, appearance = false) {
  invariant(Array.isArray(tabIds) && tabIds.length && tabIds.every(id => typeof id === "string"), "tabIdList");
  const byId = new Map((await windowTree(windowId, appearance)).map(tab => [tab.id, tab]));
  const targets = [...new Set(tabIds)].map(id => byId.get(id));
  invariant(targets.every(Boolean), "selectedTabMissing");
  return targets;
}

/** @param {MethodParams<"tab.focus">} params */
async function showTab(params) {
  const node = (await windowTree(params.windowId)).find(tab => tab.id === params.tabId);
  invariant(node, "tabMissing");
  await browser.tabs.update(node.tabId, {active: true});
  return {};
}

/** @param {MethodParams<"tab.pin">} params */
async function pinTabs(params) {
  invariant(typeof params.pinned === "boolean", "pinnedBoolean");
  const targets = await liveTabTargets(params.windowId, params.tabIds ?? [params.tabId]);
  for (const tab of targets) {
    if (tab.pinned === params.pinned) continue;
    await browser.tabs.update(tab.tabId, {pinned: params.pinned}).catch(async error => {
      if (!(await tabClosed(tab))) throw error;
    });
  }
  await gatherBranches(params.windowId, new Set(targets.map(tab => tab.id)));
  return {};
}

// Where a sibling right after the tab, or with "inside" its last child, goes in Firefox's tab strip: past the tab's whole
// branch, in its group.
function indexAfterBranch(tree, node, position = "after") {
  const end = Math.max(placementIndex(tree, node.id, position), tree.filter(tab => tab.pinned).length);
  return groupSlot(tree, end, node.groupId);
}

/** @param {MethodParams<"tab.duplicate">} params */
async function duplicateTabs({windowId, tabIds}) {
  const targets = await liveTabTargets(windowId, tabIds);
  for (const [position, source] of targets.entries()) {
    await closedTabsLeft(windowId);
    // Firefox keeps the copy in the source's group, and does not pin it.
    const tree = await windowTree(windowId);
    const copy = await browser.tabs.duplicate(source.tabId, {
      active: position === targets.length - 1,
      index: indexAfterBranch(tree, source),
    });
    givenTabs.add(copy.id);
    copyPageTitle(source.tabId, copy.id);
    const id = crypto.randomUUID();
    try {
      await writeTabNode(copy.id, {
        ...source,
        id,
        folded: false,
        lastUsedAt: null,
        openedAt: openingTimes.get(copy.id) ?? Date.now(),
      });
    } catch (error) {
      await browser.tabs.remove(copy.id).catch(reportUnlessGone("duplicateTabs: close the copy"));
      throw error;
    }
    if (tree.some(tab => tab.pinned)) await gatherBranches(windowId, new Set([id]));
  }
  return {duplicated: targets.length};
}

// Opens a new tab under a parent, or as the next sibling of a tab, with its branch between them.
/** @param {MethodParams<"tab.open">} params */
async function openTab(params) {
  await closedTabsLeft(params.windowId);
  const tree = await windowTree(params.windowId);
  invariant(canReopen(params.url), "unsupportedUrl");
  const previous = tree.find(node => node.id === params.afterId);
  invariant(!params.afterId || previous, "tabMissing");
  const parentId = previous ? previous.parentId : params.parentId;
  const parent = tree.find(node => node.id === parentId);
  invariant(!parentId || parent, "parentNotFound");
  const options = {windowId: params.windowId, active: params.active !== false};
  if (params.containerId !== undefined) {
    invariant(await containerExists(params.containerId), "containerMissing");
    options.cookieStoreId = params.containerId;
  }
  const anchor = previous ?? parent;
  const groupId = anchor?.groupId;
  if (anchor) options.index = indexAfterBranch(tree, anchor, previous ? "after" : "inside");
  if (params.url !== "about:newtab") options.url = openableUrl(params);
  if (parent) options.openerTabId = parent.tabId;
  const tab = await browser.tabs.create(options);
  rememberAddress(tab.id, options.url);
  const id = crypto.randomUUID();
  await writeTabNode(tab.id, {
    id,
    parentId: parent?.id ?? null,
    folded: false,
    openedAt: openingTimes.get(tab.id) ?? Date.now(),
  });
  if (tree.some(node => node.groupId)) {
    await applyGroups(params.windowId, [{tabId: tab.id, groupId}], await windowGroups(params.windowId));
  }
  if (!previous && parent?.folded) {
    await writeTabNode(parent.tabId, {...(await withStoredParent(parent, params.windowId)), folded: false});
  }
  if (tree.some(node => node.pinned)) await gatherBranches(params.windowId, new Set([id]));
  return /** @type {MethodResult<"tab.open">} */ ({id, tabId: tab.id});
}

// Places a tab with its branch beside a target tab, or beside or inside a Firefox tab group.
/** @param {MethodParams<"tab.place">} params */
async function placeTab({windowId, tabId, targetId, targetGroupId, position}) {
  invariant(["before", "after", "inside"].includes(position), "invalidPlacement");
  if (targetGroupId !== undefined) return placeTabAtGroup({windowId, tabId, targetGroupId, position});
  const tree = await windowTree(windowId);
  const byId = new Map(tree.map(tab => [tab.id, tab]));
  const node = byId.get(tabId);
  const target = byId.get(targetId);
  invariant(node && target, "placementTabMissing");
  validateParent(byId, tabId, targetId);
  if (position === "inside") validatePinnedParent(node, target);
  const parentId = allowedParent(byId, node, position === "inside" ? targetId : target.parentId);

  // Firefox's tab strip follows the tree: the tab moves with its branch to just before the target,
  // or after the target's branch ("after" as its next sibling, "inside" as its last child).
  // The other tab of a split view comes along with its branch, unless the tab goes to that tab or into its branch.
  const both = withSplits(tree, [node.id]);
  const isApart = !both.has(targetId);
  const ids = isApart ? both : new Set([node.id, ...descendantIds(tree, [node.id])]);
  const block = tree.filter(tab => ids.has(tab.id) && tab.pinned === node.pinned);
  const rest = tree.filter(tab => !block.includes(tab));
  const pinned = rest.filter(tab => tab.pinned).length;
  const at = placementIndex(rest, target.id, position);
  // The branch joins the target's Firefox tab group, or leaves its own when the target has none.
  const groupId = node.pinned ? undefined : target.groupId;
  const index = groupSlot(rest, node.pinned ? Math.min(at, pinned) : Math.max(at, pinned), groupId);
  const desired = [...rest.slice(0, index), ...block.map(tab => ({...tab, groupId})), ...rest.slice(index)];
  await reorderTabs(windowId, tree, desired, block);
  // Reordering a tab among the children of its closed parent keeps that parent, so they all go back under it when
  // it reopens.
  const storedParent = (await withStoredParent(node, windowId)).parentId;
  const reordered =
    position !== "inside" &&
    parentId === node.parentId &&
    (await withStoredParent(target, windowId)).parentId === storedParent;
  const reparented = !reordered && storedParent !== parentId;
  if (reparented) await writeMovedParent(windowId, node, parentId);
  const placed = isApart
    ? await placeSplitPartner(windowId, tree, node, reordered ? storedParent : parentId)
    : new Set([node.id, ...descendantIds(tree, [node.id])]);
  if (reparented || node.groupId !== groupId) await keepShownParents(windowId, tree, placed);
  if (position === "inside" && target.folded) {
    await writeOpenTabNode({...(await withStoredParent(target, windowId)), folded: false});
  }
  // In another group, or in none, the tab can find children that a group's edge kept apart from it. The children of
  // pinned tabs come after every pinned tab, in the order of their parents.
  if (node.groupId !== groupId || tree.some(tab => tab.pinned)) await gatherMoved(windowId, node, placed);
  return {};
}

// Stores a tab's node, unless the tab has closed. Returns whether it is open.
async function writeOpenTabNode(node) {
  try {
    await writeTabNode(node.tabId, node);
    return true;
  } catch (error) {
    if (await tabClosed(node)) return false;
    throw error;
  }
}

// Gives a tab that moved its new parent. If it closed meanwhile, it gets the parent when it reopens.
async function writeMovedParent(windowId, node, parentId) {
  if (await writeOpenTabNode({...node, parentId})) return;
  rememberClosedParent(node.id, parentId);
  movedClosedTabs.set(node.id, {windowId, parentId});
}

// Gathers the branch of a tab that moved, or, if that one closed meanwhile, the tabs that moved with it.
async function gatherMoved(windowId, node, placed) {
  await gatherBranches(windowId, (await tabClosed(node)) ? placed : new Set([node.id]));
}

// After a tab moved, gives the other tab of its split view the same stored parent, which can be closed, if both showed
// the same one before. Otherwise that one keeps its own: it only comes along in the strip. Returns the IDs of the tabs
// that changed their place in the tree, with their branches.
async function placeSplitPartner(windowId, tree, node, parentId) {
  const partner = splitPartner(tree, node);
  const isSibling = partner && partner.parentId === node.parentId;
  // A group's edge can hide the stored parent, which would come back when the tab leaves the group.
  if (isSibling && (await withStoredParent(partner, windowId)).parentId !== parentId) {
    await writeMovedParent(windowId, partner, parentId);
  }
  const placed = isSibling ? [node.id, partner.id] : [node.id];
  return new Set([...placed, ...descendantIds(tree, placed)]);
}

// `undoable`, which no page sends: Undo close branch brings the tabs back also when they are no branch.
// `turn`: that of a page's request, which lets other jobs run while a page of a closing tab asks (removeTabs).
//
// The tabs of a window, asked for by the window, close also while the saved contexts can't be read (contextsIfRead).
// Such a close is about the open tabs alone, to its end, also when the contexts are read while a page asks whether to
// leave it. What it then does without:
// - The tabs are recorded as this session knows them: a page that failed to load has its own title only if it is known
//   from this session, and not from the saved tab (closingTabs). No window waits for its tabs then (returningWindow),
//   as only a save makes it wait.
// - A branch that is the whole window does not empty the window's context, and no record of an emptied context is
//   made: the context keeps what it has saved, as after any other close of all tabs.
// - The record for an undo has the context's ID from the window's value, as always, and no time of a save, so an undo
//   after the window has gone takes the context as changed since and opens the tabs next to its saved ones.
// Everything else needs no saved context: the closed parents and places, the closed groups and the tabs that the user
// closed in the window (CLOSED_KEY in auto-save.js) are noted as for any close, most of it when Firefox reports it.
// A tab of a parked context, and any tab that is asked for by its context, is found through the saved contexts, so
// that stays refused.
/**
 * @param {MethodParams<"tab.close"> & {undoable?: boolean}} params @param {QueueTurn} [turn]
 * @returns {Promise<MethodResult<"tab.close">>}
 */
async function closeTabs(params, turn) {
  invariant(Array.isArray(params.tabIds) && params.tabIds.every(id => typeof id === "string"), "tabIdList");
  const ids = new Set(params.tabIds);
  const {context, windowId: liveId, tabs} = await contextTabTree(params);
  const parked = liveId === null;
  const contextId = parked
    ? context.id
    : /** @type {string} */ (await browser.sessions.getWindowValue(liveId, WINDOW_KEY));
  const saved = parked ? null : await contextsIfRead();
  const isUnread = Boolean(saved?.refusal);
  const known = parked ? {tabs} : await closingTabs(liveId, tabs, saved.items?.[contextId]);
  const tree = known.tabs;
  const branchRoots =
    params.includeDescendants === true
      ? new Set(ids)
      : new Set(
          tree.filter(tab => params.includeFoldedBranches === true && tab.folded && ids.has(tab.id)).map(tab => tab.id),
        );
  const descendants = descendantIds(tree, branchRoots);
  for (const id of descendants) ids.add(id);
  const targets = tree.filter(tab => ids.has(tab.id));
  if (!targets.length) return {closed: 0};

  if (parked) {
    const {remaining} = partitionTree(tree, [...ids], false);
    const activeId = remaining.find(tab => tab.active)?.id ?? remaining[0]?.id;
    const {groups: saved, ...rest} = context;
    const groups = groupsOf(remaining, saved);
    await saveContext({
      ...rest,
      ...(groups.length && {groups}),
      tabs: remaining.map(tab => ({...tab, active: tab.id === activeId})),
      savedAt: new Date().toISOString(),
    });
    await forgetUnopenedTabs(ids);
    return {closed: targets.length};
  }

  const undoable = params.undoable === true;
  const branchTabs = targets.filter(tab => undoable || branchRoots.has(tab.id) || descendants.has(tab.id));
  const canUndo = undoable || descendants.size > 0;
  const groups = targets.some(tab => tab.groupId) ? [...known.groups, ...(await windowGroups(liveId))] : [];
  const unused = await unusedBlankTab(liveId, tree);
  const recorded = canUndo || params.record === true;
  const earlier = recorded ? new Set((await closedTabSessions(liveId)).map(tab => tab.sessionId)) : null;
  const earlierWindows = canUndo ? new Set(await closedWindowSessions()) : null;
  const closedBefore = closedWindowCount();
  for (const tab of targets) rememberClosedParent(tab.id, (await withStoredParent(tab, liveId)).parentId);

  const dissolved = targets.some(tab => tab.groupId) ? await dissolveGroups(liveId, targets) : [];
  await removeTabs(
    targets.map(tab => tab.tabId),
    liveId,
    {turn, closesWindow: targets.length > 1 && targets.length === tree.length},
  );
  const live = await browser.windows.get(liveId).catch(reportUnlessGone("closeTabs: look for the window", null));
  const remaining = new Set(live ? (await browser.tabs.query({windowId: liveId})).map(tab => tab.id) : []);
  const closed = new Set(targets.filter(tab => !remaining.has(tab.tabId)).map(tab => tab.id));
  // Children of a closed pinned tab.
  if (remaining.size && targets.some(tab => tab.pinned)) {
    const {remaining: left} = partitionTree(tree, [...closed], false);
    await gatherBranches(liveId, orphans(tree, left)).catch(reportUnlessGone("closeTabs: gather the children"));
  }
  await rememberClosedGroups(
    dissolved,
    targets.filter(tab => closed.has(tab.id)),
  );
  // Only closing a branch that is the whole window, which Undo close branch covers, empties the context. After any other
  // close, also of a group, the saved tabs can be the only copy, so they stay.
  const covered = descendants.size > 0 && targets.length === tree.length;
  const empties = Boolean(contextId) && !remaining.size && covered && !isUnread;
  const id = crypto.randomUUID();
  const record = async tabs => {
    const back = tabs.filter(tab => closed.has(tab.id) && tab !== unused);
    // While a page asked, another window can have closed. Firefox lists that one as closed too, and nothing tells the
    // two apart, so the record then names no closed window.
    const othersClosed = closedWindowCount() - closedBefore - (hasClosed(liveId) ? 1 : 0);
    const windowsBefore = live || othersClosed > 0 ? null : earlierWindows;
    return back.length
      ? closeRecord(
          id,
          canUndo,
          liveId,
          contextId,
          tree,
          back,
          closed,
          earlier,
          windowsBefore,
          groups,
          empties,
          isUnread,
        )
      : null;
  };
  // Undo also makes Firefox forget the closed window, so it brings back every tab that closed with it.
  const branch = canUndo && (await record(remaining.size ? branchTabs : targets));
  if (branch) await browser.storage.local.set({[BRANCH_UNDO_KEY]: branch});
  // After the records, which follow the group when tabs that stayed make it again.
  if (dissolved.length && closed.size < targets.length) {
    await applyGroups(
      liveId,
      targets.filter(tab => !closed.has(tab.id)),
      dissolved,
    );
  }
  if (empties) {
    const live = tree.filter(tab => tab !== unused);
    await emptyContext(contextId, live, groups, known.gone);
  }
  // The caller keeps this record of everything that closed, and can undo with it.
  return {closed: closed.size, ...(params.record === true && {record: await record(targets)})};
}

/** @param {MethodParams<"tab.unload">} params */
async function unloadTabs({windowId, tabIds}) {
  invariant(Array.isArray(tabIds) && tabIds.every(id => typeof id === "string"), "tabIdList");
  const selection = new Set(tabIds);
  const tree = await windowTree(windowId, true);
  const targets = tree.filter(tab => selection.has(tab.id) && !tab.active && !tab.discarded);
  if (!targets.length) return {unloaded: 0, skipped: selection.size};

  await browser.tabs.discard(targets.map(tab => tab.tabId));
  // By their stable IDs: Chrome gives a tab that it unloads a new native ID.
  const discarded = new Set((await windowTree(windowId, true)).filter(tab => tab.discarded).map(tab => tab.id));
  const unloaded = targets.filter(tab => discarded.has(tab.id)).length;
  return {unloaded, skipped: selection.size - unloaded};
}

/** @param {MethodParams<"tab.reload">} params */
async function reloadTabs({windowId, tabIds}) {
  const targets = await liveTabTargets(windowId, tabIds);
  for (const tab of targets) await browser.tabs.reload(tab.tabId);
  return {reloaded: targets.length};
}

/** @param {MethodParams<"tab.mute">} params */
async function muteTabs({windowId, tabIds, muted}) {
  invariant(typeof muted === "boolean", "mutedBoolean");
  const targets = (await liveTabTargets(windowId, tabIds, true)).filter(tab => tab.muted !== muted);
  for (const tab of targets) await browser.tabs.update(tab.tabId, {muted});
  return {changed: targets.length};
}

/** @param {MethodParams<"palette.tabs">} params */
async function paletteTabs(params) {
  const windowId = params.windowId;
  const [recent, includeNotes, includeUnnamed] = [params.recent, params.includeNotes, params.includeUnnamed].map(
    value => value === true,
  );
  const all = params.all === true || recent;
  // The open tabs alone, of this window or with `parked: false` of every window, are listed also while the saved
  // contexts can't be read. Each row then says so (`contextUnknown`), and names no context: its window can have one.
  const opensOnly = typeof params.contextId !== "string" && (!all || params.parked === false);
  const {items, refusal} = opensOnly ? await contextsIfRead() : {items: await contexts()};
  /** @type {OpenWindow[]} */
  const windows = refusal ? (await tabWindows()).map(win => ({...win, contextId: null})) : await openWindows();
  const current = windows.find(win => win.id === windowId);
  invariant(current, "windowNotFound");
  // `parked` splits the list in two: the tabs of the windows, and those of the parked contexts, which take far longer to
  // send than anything else here. `contextId` asks for one context alone.
  const one = typeof params.contextId === "string" ? contextById(items, params.contextId) : null;
  const sources = one
    ? [{contextId: one.id, id: [current, ...windows].find(win => win.contextId === one.id)?.id ?? null}]
    : all
      ? [
          ...(params.parked === "only"
            ? []
            : windows.filter(win => includeUnnamed || win.contextId || win === current || refusal)),
          ...(params.parked === false
            ? []
            : Object.values(items)
                .filter(context => !windows.some(win => win.contextId === context.id))
                .map(context => ({contextId: context.id, id: null}))),
        ]
      : [current];
  const groups = await Promise.all(
    sources.map(async ({id, contextId}) => {
      const context = items?.[contextId];
      /** @type {(SavedTab & Partial<ShownTreeTab>)[]} */
      const tabs = id === null ? context.tabs : await windowTree(id, true);
      return tabs.map(
        ({
          id: tabId,
          parentId,
          title,
          url,
          active,
          pinned,
          favIconUrl,
          lastUsedAt,
          note,
          openedAt,
          discarded,
          muted,
          audible,
          label,
          pageTitle,
          folded,
          groupId,
          splitId,
          cookieStoreId,
          failed,
        }) => ({
          tabId,
          parentId: parentId ?? null,
          title: label || title,
          pageTitle: id === null ? savedPageTitle({title, label, pageTitle, url}) : pageTitle,
          label: label || null,
          url,
          active,
          pinned: pinned === true,
          folded: folded === true,
          group: isGroupPage(url),
          favIconUrl: favIconUrl ?? null,
          lastUsedAt,
          openedAt,
          discarded: id !== null && discarded,
          muted: id !== null && muted,
          audible: id !== null && audible,
          ...(failed && {failed}),
          windowId: id,
          contextId,
          ...(groupId && {groupId}),
          ...(splitId && {splitId}),
          ...(cookieStoreId && {cookieStoreId}),
          contextName: context?.name ?? null,
          ...(refusal && {contextUnknown: /** @type {const} */ (true)}),
          ...(includeNotes ? {note: note ?? ""} : {}),
        }),
      );
    }),
  );
  const tabs = groups.flat();
  if (!recent) return tabs;
  return tabs.filter(tab => tab.lastUsedAt > 0).sort((a, b) => compareUses(a.lastUsedAt, b.lastUsedAt));
}

// The tab groups of every window and parked context. `windowId` and `contextId` are those of their tabs in paletteTabs:
// while the saved contexts can't be read, only the groups of the windows, without a context, as their tabs are listed.
/** @returns {Promise<PaletteGroup[]>} */
async function paletteGroups() {
  const {items, refusal} = await contextsIfRead();
  /** @type {OpenWindow[]} */
  const windows = refusal ? (await tabWindows()).map(win => ({...win, contextId: null})) : await openWindows();
  const open = await Promise.all(
    windows.map(async ({id: windowId, contextId}) =>
      (await windowGroups(windowId)).map(group => ({...group, windowId, contextId})),
    ),
  );
  const parked = Object.values(items ?? {})
    .filter(context => !windows.some(win => win.contextId === context.id))
    .flatMap(({id: contextId, groups = []}) =>
      groups.map(group => ({...groupRecord(group, group.note), windowId: null, contextId})),
    );
  return [...open.flat(), ...parked];
}

/** @returns {Promise<ClosedTab[]>} */
async function recentlyClosedTabs() {
  const sessions = await browser.sessions.getRecentlyClosed({});
  return sessions
    .filter(({tab}) => tab?.sessionId && !tab.incognito)
    .sort((a, b) => b.lastModified - a.lastModified)
    .slice(0, CLOSED_TAB_LIMIT)
    .map(({lastModified, tab: {sessionId, title, url}}) => ({
      sessionId,
      title: title || url || "Untitled tab",
      url: url ?? null,
      closedAt: lastModified,
    }));
}

// Closed windows are skipped: they hold whole contexts, not a tab of this one. Of tabs closed in the same millisecond,
// the one that closed last has the highest session ID: Firefox lists it last, while Chrome, which knows only the
// second, lists it first. In Chrome, any window can reopen a tab whose window is gone, which has window 0. The window's own
// tabs come before those.
async function latestClosedTab(windowId) {
  const closed = (await browser.sessions.getRecentlyClosed({}))
    .filter(({tab}) => tab?.sessionId && !tab.incognito && [windowId, 0].includes(tab.windowId))
    .sort(
      (a, b) =>
        // @ts-expect-error booleans subtract as 0 and 1
        (b.tab.windowId === windowId) - (a.tab.windowId === windowId) ||
        b.lastModified - a.lastModified ||
        // @ts-expect-error session IDs are strings, which this subtracts as numbers
        b.tab.sessionId - a.tab.sessionId,
    );
  invariant(closed.length, "noClosedTab");
  return {lastModified: closed[0].lastModified, ...closed[0].tab};
}

/** @param {string} sessionId @param {number} [windowId] @returns {Promise<{windowId: number, tabId: NativeTabId}>} */
async function restoreClosedTab(sessionId, windowId) {
  invariant(typeof sessionId === "string" && sessionId, "closedSessionId");
  const sessions = await browser.sessions.getRecentlyClosed({});
  const matches = sessions.filter(({tab, window}) => tab?.sessionId === sessionId || window?.sessionId === sessionId);
  invariant(matches.length === 1 && matches[0].tab && !matches[0].tab.incognito, "closedTabUnavailable");
  const closed = matches[0].tab;
  // Chrome reopens a tab whose window is gone in any window, which can be another context's, so the Chrome build
  // brings it to the one that asked. An auto-save waits for this request, so it never stores the tab in that other context.
  const {tab} = await (closed.windowIsGone && windowId !== undefined
    ? browser.sessions.restore(sessionId, windowId)
    : browser.sessions.restore(sessionId));
  givenTabs.add(tab.id);
  // Firefox gives the tab its node back, Chrome forgets it.
  if (closed.nodeIsLost)
    await rejoinSavedTab(tab.id, tab.windowId, closed).catch(
      reportUnlessGone("restoreClosedTab: give the tab its place"),
    );
  await browser.windows.update(tab.windowId, {focused: true});
  return {windowId: tab.windowId, tabId: /** @type {NativeTabId} */ (tab.id)};
}

// A reopened tab without a node is the saved tab of the window's context with its address and title, if exactly one such
// tab isn't open. It gets its place, name and note back, and is not saved a second time.
/** @param {number} tabId @param {number} windowId @param {browser.tabs.Tab} closed */
async function rejoinSavedTab(tabId, windowId, {url, title}) {
  if ((await readTabNode({id: tabId, windowId}))?.id) return;
  const contextId = /** @type {string} */ (await browser.sessions.getWindowValue(windowId, WINDOW_KEY));
  const order = (contextId && (await contexts())[contextId]?.tabs) || [];
  const open = await openTabNodeIds();
  const same = order.filter(node => node.url === url && savedPageTitle(node) === title && !open.has(node.id));
  if (same.length !== 1) return;
  await writeLostNode(tabId, same[0]);
  await placeBack(windowId, {order, tabs: same}, new Set([same[0].id]));
}

// A tab counts as viewed until it closes when it was the current one.
const CURRENT_WHEN_CLOSED_MS = 500;

// Reopens the tab closed last in the window. Firefox shows every tab that it reopens, so when this one was not the
// current one as it closed, the tab the user views is shown again.
/** @param {number} windowId */
async function reopenLatestTab(windowId) {
  const {sessionId, lastModified, lastAccessed} = await latestClosedTab(windowId);
  const [viewed] = await browser.tabs.query({windowId, active: true});
  const {tabId, ...result} = await restoreClosedTab(sessionId, windowId);
  if (viewed && lastModified - lastAccessed > CURRENT_WHEN_CLOSED_MS) await showViewedAgain(viewed, tabId);
  return result;
}

/** @param {MethodParams<"tab.closed.restore">} params */
function reopenClosed(params) {
  return params.latest === true
    ? reopenLatestTab(params.windowId)
    : restoreClosedTab(params.sessionId, params.windowId);
}

// Shows the tab viewed before the current one, in the same window only, like Firefox's Ctrl+Tab. Two tabs have the same
// time when one was left as the other was shown, so Firefox's own time decides between them.
/** @param {number} windowId */
async function showPreviousTab(windowId) {
  const tree = await windowTree(windowId);
  const native = new Map((await browser.tabs.query({windowId})).map(tab => [tab.id, tab]));
  const accessed = tab => native.get(tab.tabId).lastAccessed ?? 0;
  const order = new Map([...views].map((id, index) => [id, index]));
  const place = tab => order.get(tab.id) ?? -1;
  const [previous] = tree
    .filter(tab => !tab.active && tab.lastUsedAt > 0 && native.has(tab.tabId) && !native.get(tab.tabId).hidden)
    .sort((a, b) => place(b) - place(a) || compareUses(a.lastUsedAt, b.lastUsedAt) || accessed(b) - accessed(a));
  invariant(previous, "noPreviousTab");
  await browser.tabs.update(previous.tabId, {active: true});
  return {};
}

/** @param {MethodParams<"tab.reveal">} target */
async function revealTab({windowId, contextId, tabId}) {
  // A tab that is asked for by its window needs no saved context.
  const windows = contextId ? await openWindows() : [];
  const context = contextId ? contextById(await contexts(), contextId) : null;
  const existing = context
    ? windows.find(win => win.contextId === contextId)
    : (await tabWindows()).find(win => win.id === windowId);
  if (!existing) {
    invariant(
      context?.tabs.some(tab => tab.id === tabId),
      "tabMissing",
    );
  }
  const id = existing?.id ?? (await reopenContext(context, windows, false));
  const tab = (await windowTree(id)).find(item => item.id === tabId);
  invariant(tab, "tabMissing");
  await browser.tabs.update(tab.tabId, {active: true});
  await browser.windows.update(id, {focused: true});
  return {windowId: id};
}

// Reads one tab of an open or parked context and, if `changes` is given, stores its fields changed by it.
/**
 * @param {MethodParams<"tab.note.get">} target
 * @param {false | ((tab: TreeTab | SavedTab, parked: boolean) => Partial<SavedTab> | Promise<Partial<SavedTab>>)} [changes]
 */
async function editTabNode({windowId, contextId, tabId}, changes) {
  const {context, windowId: liveId, tabs} = await contextTabTree({contextId, windowId});
  const tab = tabs.find(node => node.id === tabId);
  invariant(tab, "tabMissing");
  if (!changes) return tab;
  const parked = liveId === null;
  const changed = await changes(parked ? tab : withEarlierTitles([tab])[0], parked);
  if (parked) {
    const withTimes = node => ({...node, editedAt: editTimes(tab, node)});
    const edited = tabs.map(node => (node === tab ? withTimes({...node, ...changed}) : node));
    await saveContext({...context, tabs: edited, savedAt: new Date().toISOString()});
  } else {
    await writeTabNode(tab.tabId, {...(await withStoredParent(tab, liveId)), ...changed});
    checkReturnedContexts();
  }
  return tab;
}

// A tab is one of a window, or of a context, which can be parked.
/** @template {{contextId?: string, windowId?: number}} Params @param {Params} params */
function inContextOrWindow(params) {
  invariant(params.contextId || Number.isInteger(params.windowId), "contextOrWindow");
  return params;
}

/** @param {MethodParams<"tab.note.get"> & {note?: string}} params @param {boolean} writing */
async function tabNote(params, writing) {
  const {note} = params;
  if (writing) {
    invariant(typeof note === "string" && note.length <= 10000, "noteLength");
  }
  const tab = await editTabNode(params, writing && (() => ({note})));
  return {note: writing ? note : (tab.note ?? "")};
}

/** @param {MethodParams<"context.note.get"> & {note?: string}} params @param {boolean} writing */
async function contextNote(params, writing) {
  const {note} = params;
  if (writing) {
    invariant(typeof note === "string" && note.length <= 10000, "noteLength");
  }
  const items = await contexts();
  const context = contextById(items, params.contextId);
  if (!writing) return {note: context.note ?? ""};
  const {note: _, ...rest} = context;
  await saveContext(note ? {...rest, note} : rest);
  return {note};
}

// A blank name, or the page title itself (the URL while it is unknown), removes the name so the tab follows its page
// title again. A group page's name is its page title, so renaming one changes the page, and it cannot be blank.
/** @param {MethodParams<"tab.name.set">} params */
async function nameTab(params) {
  invariant(typeof params.name === "string", "tabNameLength");
  let name = params.name.trim().toWellFormed();
  await editTabNode(params, async (tab, parked) => {
    const pageTitle = parked ? savedPageTitle(tab) : tab.pageTitle;
    const isPageTitle = pageTitle ? name === pageTitle : isUrlTitle(name, tab.url);
    // Page titles and imported names can be longer than a new name may be.
    invariant(name.length <= 200 || isPageTitle || name === tab.label, "tabNameLength");
    if (isGroupPage(tab.url)) {
      invariant(name, "groupPageNameRequired");
      if (parked) return {url: groupPageUrl(name), label: null, title: name, pageTitle: name};
      const renamed = groupPageName(tab.url) === name || (await renameGroupTab(tab.tabId, name));
      return {label: renamed ? null : name};
    }
    if (isPageTitle) name = "";
    if (!parked) return {label: name || null};
    // A parked tab has no window to read its page title from, so its saved title follows the name. Without a known
    // page title, a removed name leaves the URL until the tab is opened again.
    return {label: name || null, title: name || pageTitle || tab.url, ...(pageTitle && {pageTitle})};
  });
  return {name};
}

// Every open tab outside private windows, for the "Your tabs" page: where it is, what it shows, and when it opened.
/** @returns {Promise<OverviewTab[]>} */
async function openTabOverview() {
  const tabs = (await browser.tabs.query({})).filter(tab => !tab.incognito && !removedTabIds.has(tab.id));
  const stored = await readTabNodes(tabs);
  tabs.forEach(learnPageTitle);
  const pages = tabs.map((tab, index) => ({id: stored[index]?.id, tabId: tab.id, url: tab.url, pageTitle: tab.title}));
  await learnSavedTitles(pages);
  const titles = withEarlierTitles(pages.map(page => ({...page, title: page.pageTitle})));
  return tabs.map((tab, index) => ({
    windowId: tab.windowId,
    url: tab.url,
    title: titles[index].title,
    ...(titles[index].failed && {failed: true}),
    discarded: tab.discarded === true,
    openedAt:
      (Object.hasOwn(stored[index] ?? {}, "openedAt") ? stored[index].openedAt : openingTimes.get(tab.id)) ?? null,
  }));
}

/** @param {MoveDestination} destination */
async function followsMovedTabs({follow, targetWindowId}) {
  if (typeof follow === "boolean") return follow;
  const preferences = await browser.storage.local.get("followMovedTabs.v1");
  return targetWindowId === undefined && preferences["followMovedTabs.v1"] === true;
}

// The internal API: every method that the extension's own pages can call, and what answers it. Each gets the `params`
// of the request, and returns the result or throws the error that the page gets. `Methods` in
// scripts/typecheck/types/shapes.d.ts declares the parameters and the result of each one, which these functions and
// the pages' calls are checked against. CONTRIBUTING.md says how to add a method.
/** @type {MethodHandlers} */
const METHODS = {
  "window.list": () => openWindows(),
  "context.list": params => contextRows(params),
  "context.get": async params => contextById(await contexts(), params.contextId),
  "context.create": params => createContext(params),
  "context.bind": params => bindContext(params),
  "context.rename": params => renameContext(params),
  "context.note.get": params => contextNote(params, false),
  "context.note.set": params => contextNote(params, true),
  "context.save": params => saveOrSwitchContext(params, "context.save"),
  "context.switch": params => saveOrSwitchContext(params, "context.switch", turns.get(params)),
  "context.park": params => parkContext(params, turns.get(params)),
  "context.open": params => reopenSavedContext(params),
  "context.open-missing": params => openMissingTabs(params.windowId),
  "context.delete": params => deleteContext(params),
  "context.archive": params => archiveContext(params, turns.get(params)),
  "context.import": params => importContext(params),
  "contexts-file.create": () => createContextsFile(),
  "contexts-file.read": params => previewContextsFile(params),
  "contexts-file.load": params => loadContextsFile(params),
  "contexts-file.undo": params => undoContextsFile(params),
  "archive.list": () => listArchive(),
  "archive.restore": params => restoreArchived(params),
  "archive.delete": params => deleteArchived(params),
  "archive.tab.open": params => openArchivedTab(params),
  "tree.get": params => windowTree(params.windowId, params.appearance === true),
  "tab.overview": () => openTabOverview(),
  "tab.open": params => openTab(params),
  "tab.focus": params => showTab(params),
  "tab.previous": params => showPreviousTab(params.windowId),
  "tab.reveal": params => revealTab(params),
  "tab.close": params => closeTabs(params, turns.get(params)),
  "tab.closed.list": () => recentlyClosedTabs(),
  "tab.closed.restore": params => reopenClosed(params),
  "branch.undo": params => undoClosedBranch(params.record),
  "tab.duplicate": params => duplicateTabs(params),
  "tab.reopen-in-container": params => reopenInContainer(params, turns.get(params)),
  "tab.unload": params => unloadTabs(params),
  "tab.reload": params => reloadTabs(params),
  "tab.mute": params => muteTabs(params),
  "tab.pin": params => pinTabs(params),
  "tab.fold": params => foldTab(params),
  "tab.place": params => placeTab(params),
  "tab.reparent": params => reparentUnder(params),
  "tab.move": async params => withoutUnusedBlank(await moveTabs(params, await followsMovedTabs(params))),
  "tab.name.set": params => nameTab(inContextOrWindow(params)),
  "tab.note.get": params => tabNote(inContextOrWindow(params), false),
  "tab.note.set": params => tabNote(inContextOrWindow(params), true),
  "tab.copies": params => currentTabCopies(params),
  "tab.copies.go": params => goToTabCopy(params, turns.get(params)),
  "tab.copies.dismiss": params => dismissTabCopies(params),
  "group.list": params => windowGroups(params.windowId),
  "group.create": params => createGroup(params),
  "group.add": params => addToGroup(params),
  "group.remove": params => removeFromGroup(params),
  "group.update": params => updateGroup(params),
  "group.ungroup": params => ungroup(params),
  "group.close": params => closeGroup(params, turns.get(params)),
  "group.place": params => placeGroup(params),
  "group.move": async params => withoutUnusedBlank(await moveGroup(params, await followsMovedTabs(params))),
  "group.note.get": params => groupNote(params, false),
  "group.note.set": params => groupNote(params, true),
  "palette.tabs": params => paletteTabs(params),
  "palette.groups": () => paletteGroups(),
  "palette.usage": () => usageFor(COMMAND_USAGE_KEY),
  "palette.command-used": params => rememberPaletteCommand(params.commandId),
  "palette.notice": params => takeStillOpenNotice(params),
  "container.lost": params => takeLostContainers(params.windowId),
  "first-run.set": params => setFirstRun(params),
  "error.list": () => ({total: reportedErrorCount, errors: [...reportedErrors]}),
};

// What a page sent, of which nothing is checked yet.
/** @param {{v?: number, method?: string, params?: object}} [message] */
async function dispatch({v, method, params = {}} = {}) {
  invariant(v === 1, "apiVersion");
  invariant(typeof method === "string" && Object.hasOwn(METHODS, method), "unknownMethod");
  return await METHODS[method](params);
}

// Answers a request for a method, one at a time, with the envelope that every page gets: the result, or the error.
/** @param {PageMessage} message @returns {Promise<Reply>} */
function request(message) {
  return serialize(async turn => {
    try {
      await afterSlowCloses(turn, namedByRequest(message ?? {}));
      if (message?.params && typeof message.params === "object") turns.set(message.params, turn);
      const result = await dispatch(message);
      await recordAnalytics(message.method);
      await noteFirstRunRequest(message.method, message.params ?? {}, result).catch(
        reportUnlessGone("request: note the first run"),
      );
      return {ok: true, result};
    } catch (error) {
      // An error with a code is an answer. Any other one is ours, or the browser's, and the page gets it all the same.
      if (!isRefusal(error) && !isGoneError(error)) reportFailure(`request ${message?.method}`, error);
      return errorReply(error);
    }
  });
}

const BRIDGE_KEY = "bridge.v1";
const BRIDGE_RETRY_SECONDS = [1, 2, 5, 10, 30];
// States in which trying again cannot help until the user updates one side.
const BRIDGE_FINAL_STATES = new Set(["hostOutdated", "extensionOutdated"]);
/** @type {BridgeState} */
let bridgeState = {state: "off"};
let bridgeRetry;
let bridgeFailures = 0;
// The command that starts the host that last said hello, if it told.
let bridgeProgram;
// How often the connection was turned off. Whatever waits for something meanwhile compares it before it goes on.
let bridgeOffs = 0;
let bridgeSaved = Promise.resolve();
// Ends the attempt to connect that is in progress, for the one who waits for its result.
let stopConnecting;

/** @param {BridgeState} state */
function setBridgeState(state) {
  bridgeState = bridgeProgram ? {...state, program: bridgeProgram} : state;
  bridgeConnected = state.state === "connected";
  browser.runtime.sendMessage(/** @satisfies {Broadcast} */ ({bridgeState})).catch(reportUnlessGone("setBridgeState"));
}

// A failed connection: the reply for whoever asked, and the state Settings shows.
function bridgeFailure(state, reply) {
  return {state, reply};
}

// Firefox reports a missing manifest and one that does not list this extension's ID with the same
// terse error, so spell out both causes and the fix.
function bridgeError(message) {
  if (!message?.includes("No such native application")) return bridgeFailure("failed", {ok: false, error: message});
  // Installing the host puts it in the default folder.
  bridgeProgram = undefined;
  return bridgeFailure(
    "notInstalled",
    errorReply(
      contextTreeError("hostNotFound", HOST_MANIFEST, browser.runtime.id, HOST_INSTALL, HOST_SETUP, HOST_DOCTOR),
    ),
  );
}

async function bridgeEnabled() {
  // What is stored may be about to be replaced.
  await bridgeSaved.catch(() => {});
  return (await browser.storage.local.get(BRIDGE_KEY))[BRIDGE_KEY]?.enabled;
}

// Saves one after the other, so that the user's last choice is the one that stays.
function saveBridgeEnabled(enabled) {
  const save = () => browser.storage.local.set({[BRIDGE_KEY]: {enabled}});
  bridgeSaved = bridgeSaved.then(save, save);
  return bridgeSaved;
}

// After a failed start or a lost host, tries again with a growing delay while the connection is on.
async function scheduleBridgeRetry(state) {
  clearTimeout(bridgeRetry);
  bridgeRetry = undefined;
  const offs = bridgeOffs;
  const enabled = await bridgeEnabled();
  if (offs !== bridgeOffs || nativePort) return;
  // Another failed attempt may have set one meanwhile.
  clearTimeout(bridgeRetry);
  if (BRIDGE_FINAL_STATES.has(state.state) || enabled !== true) return setBridgeState(state);
  const seconds = BRIDGE_RETRY_SECONDS[Math.min(bridgeFailures, BRIDGE_RETRY_SECONDS.length - 1)];
  bridgeFailures++;
  setBridgeState({...state, retryAt: Date.now() + seconds * 1000});
  bridgeRetry = setTimeout(() => {
    bridgeRetry = undefined;
    connectBridge().catch(reportUnlessGone("scheduleBridgeRetry"));
  }, seconds * 1000);
}

function connectBridge() {
  if (nativePort) return nativeConnection;
  clearTimeout(bridgeRetry);
  bridgeRetry = undefined;

  let port;
  try {
    port = browser.runtime.connectNative(HOST);
  } catch (error) {
    const {state, reply} = bridgeError(error.message);
    void scheduleBridgeRetry({state, error: reply.error, code: reply.code, params: reply.params}).catch(
      reportUnlessGone("connectBridge: try again later"),
    );
    return Promise.resolve(reply);
  }

  nativePort = port;
  setBridgeState({state: "starting"});
  nativeConnection = new Promise(resolve => {
    let ready = false;
    let protocol;
    stopConnecting = () => {
      clearTimeout(timeout);
      resolve({ok: true});
    };
    const timeout = setTimeout(() => {
      fail(
        bridgeFailure(
          "failed",
          errorReply(contextTreeError("hostDidNotStart", hostCommand(HOST_DOCTOR, bridgeProgram))),
        ),
      );
      port.disconnect();
    }, 6000);

    function disconnected() {
      clearTimeout(timeout);
      if (nativePort === port) {
        nativePort = undefined;
        nativeConnection = undefined;
        bridgeConnected = false;
        if (protocol === API_PROTOCOL)
          void apiDisconnected().catch(reportUnlessGone("connectBridge: cancel for the lost host"));
      }
    }

    function fail({state, reply}) {
      const current = nativePort === port;
      disconnected();
      resolve(reply);
      if (current)
        void scheduleBridgeRetry({state, error: reply.error, code: reply.code, params: reply.params}).catch(
          reportUnlessGone("connectBridge: try again after a failure"),
        );
    }

    function incompatible(protocols) {
      port.postMessage({type: "incompatible", protocols: [API_PROTOCOL]});
      const newer = protocols.some(value => typeof value === "number" && value > API_PROTOCOL);
      fail(
        newer
          ? bridgeFailure("extensionOutdated", errorReply(contextTreeError("extensionOutdated")))
          : bridgeFailure("hostOutdated", errorReply(contextTreeError("hostOutdated", HOST_UPDATE, HOST_SETUP))),
      );
      port.disconnect();
    }

    port.onDisconnect.addListener(() => {
      if (nativePort !== port) return;
      fail(
        port.error?.message
          ? bridgeError(port.error.message)
          : bridgeFailure("failed", errorReply(contextTreeError("hostDisconnected"))),
      );
    });
    const onMessage = async message => {
      if (nativePort !== port) return;
      if (message?.type === "hello" && !ready) {
        bridgeProgram = hostProgram(message.program);
        if (Array.isArray(message.protocols)) {
          if (!message.protocols.includes(API_PROTOCOL)) return incompatible(message.protocols);
          protocol = API_PROTOCOL;
          port.postMessage({
            type: "accept",
            protocol: API_PROTOCOL,
            extensionVersion: browser.runtime.getManifest().version,
          });
          return;
        }
        // A host from before protocol 3, such as the Python bridge, names one protocol and no list.
        return incompatible([message.protocol]);
      }
      if (message?.type === "error" && !ready) {
        bridgeProgram ??= hostProgramInSentence(message.error);
        const reply = hostErrorReply(message, hostCommand(HOST_DOCTOR, bridgeProgram));
        fail(bridgeFailure(reply.code === "hostAlreadyRunning" ? "anotherHost" : "failed", reply));
        port.disconnect();
        return;
      }
      if (message?.type === "ready" && !ready) {
        if (protocol !== API_PROTOCOL || message.protocol !== API_PROTOCOL) {
          fail(bridgeFailure("hostOutdated", errorReply(contextTreeError("hostOutdated", HOST_UPDATE, HOST_SETUP))));
          port.disconnect();
          return;
        }
        clearTimeout(timeout);
        ready = true;
        bridgeFailures = 0;
        setBridgeState({state: "connected", protocol});
        resolve({ok: true});
        return;
      }
      if (!ready) return;
      if (!apiTicket(message?.ticket)) return;
      if (message.type === "cancel")
        return void apiCancel(message.ticket).catch(reportUnlessGone("port.onMessage: cancel"));
      if (message.type !== "request") return;
      const send = frame => {
        if (nativePort === port) port.postMessage(frame);
      };
      const response = await apiRequest(message.request, message.ticket, progress =>
        send({type: "progress", ticket: message.ticket, progress}),
      );
      if (response) send({type: "response", ticket: message.ticket, response});
    };
    port.onMessage.addListener(message => onMessage(message).catch(reportUnlessGone("port.onMessage")));
  });
  return nativeConnection;
}

// The user's Connect: the connection stays on, and reconnects by itself, until the user disconnects.
async function enableBridge() {
  const offs = bridgeOffs;
  await saveBridgeEnabled(true);
  if (offs !== bridgeOffs) return {ok: true};
  bridgeFailures = 0;
  return connectBridge();
}

// Turns everything off before it waits for anything, so nothing in progress can go on.
async function disableBridge() {
  bridgeOffs++;
  clearTimeout(bridgeRetry);
  bridgeRetry = undefined;
  const port = nativePort;
  nativePort = undefined;
  nativeConnection = undefined;
  setBridgeState({state: "off"});
  if (port) {
    stopConnecting();
    port.disconnect();
  }
  await Promise.all([saveBridgeEnabled(false), port && apiDisconnected()]);
  return {ok: true};
}

// Starts the host only for someone who turned the connection on. Whoever paired a tool did, but older versions that
// connected by themselves did not always store it.
async function startBridge() {
  const offs = bridgeOffs;
  const enabled = await bridgeEnabled();
  const wanted = enabled ?? (await DataConsent.status()).paired;
  if (!wanted || offs !== bridgeOffs) return;
  return enabled ? connectBridge() : enableBridge();
}

async function newTabPosition() {
  const value = (await browser.storage.local.get(NEW_TAB_POSITION_KEY))[NEW_TAB_POSITION_KEY];
  return value === "child" || value === "below" ? value : "root";
}

// An unloaded tab that Firefox reopens, alone or with its window, was last viewed before it closed, while a new one
// counts as viewed when it is created. The reopened one keeps the times stored for it, or has none.
function isReopenedUnloaded(tab) {
  return tab.discarded && Date.now() - tab.lastAccessed > NEW_UNLOADED_TAB_MS;
}

// The new tab's metadata. A copy that Firefox made of another tab in the window has the other one's, so it gets its own
// before anything can move it to another window. Tabs of a returned window can have the IDs of tabs in other windows.
async function newTabNode(tab, windowId, openedBefore) {
  const stored = await readTabNode(tab);
  if (copySources.has(tab.id)) {
    copyPageTitle(copySources.get(tab.id), tab.id);
    copySources.delete(tab.id);
    return stored;
  }
  if (!stored?.id || !isStoredElsewhere(tab.id, stored.id)) return stored;
  const others = (await browser.tabs.query({windowId})).filter(({id}) => openedBefore(id) && !removedTabIds.has(id));
  const source = others[(await readTabNodes(others)).findIndex(node => node?.id === stored.id)];
  if (!source) return stored;
  copyPageTitle(source.id, tab.id);
  const own = copiedNode(stored, openingTimes.get(tab.id));
  await writeTabNode(tab.id, own);
  return own;
}

// Native ID of each undecided new tab -> {openedAt, value}, with the value that Firefox gave it since.
const newTabs = new Map();
const NEW_TAB_WAIT_MS = 10000;

const isUndecided = tabId => undecidedTabs.has(tabId) || overdueTabs.has(tabId);

// Asks whether Firefox has given an undecided new tab the value of the tab it copied. Firefox restores a reopened tab in
// one go, and only a copy waits for a page. So it is a copy, wherever the original is now, also when that has closed and
// can still come back. The ID that the copy was first shown and saved with stays. It replaces the original's in Firefox at
// once, as the copy can close and come back before settleNewTab has its turn.
async function askNewTabValue(tabId) {
  // Firefox has no answer for a tab that is moving. storeCachedTabNode asks again after the move.
  const isWaiting = () => isUndecided(tabId) && !movedTabs.has(tabId);
  if (!isWaiting()) return;
  const stored = await askStoredNode(tabId).catch(reportUnlessGone("askNewTabValue"));
  const value = /** @type {TabNode | undefined} */ (stored);
  const known = newTabs.get(tabId);
  if (!isWaiting() || !value?.id || known.value || value.id === cachedTabNode(tabId)?.id) return;
  known.value = value;
  givenTabs.add(tabId);
  await replaceStoredNode(tabId, mergedCopy(tabId));
}

// What Firefox gave a copy, and what the copy got here meanwhile, from the user or from a read, which comes first.
function mergedCopy(tabId) {
  const {openedAt, value} = newTabs.get(tabId);
  const cached = cachedTabNode(tabId);
  const own = {...copiedNode(value, openedAt), id: cached?.id ?? assignedTabId(tabId, new Map())};
  if (!cached) return own;
  return {
    ...own,
    parentId: cached.parentId ?? own.parentId,
    folded: cached.folded,
    label: cached.label ?? own.label,
    note: cached.note || own.note,
    editedAt: own.editedAt || cached.editedAt ? {...own.editedAt, ...cached.editedAt} : undefined,
    lastUsedAt: cached.lastUsedAt ?? own.lastUsedAt,
  };
}

// Stores an undecided new tab's node once Firefox has given it a value. With `isLast`, nothing more is expected.
async function settleNewTab(tabId, isLast = false) {
  await askNewTabValue(tabId);
  if (!isUndecided(tabId) || movedTabs.has(tabId)) return;
  const {value} = newTabs.get(tabId);
  if (!value && !isLast) return;
  const node = value ? mergedCopy(tabId) : cachedTabNode(tabId);
  const source = value && cachedTabWithId(value.id);
  if (source !== undefined) copyPageTitle(source, tabId);
  undecidedTabs.delete(tabId);
  overdueTabs.delete(tabId);
  newTabs.delete(tabId);
  if (node) await writeTabNode(tabId, node);
}

// What is written for an undecided tab is stored after a while, in case that Firefox never gets an answer.
async function storeOverdueTab(tabId) {
  if (!undecidedTabs.delete(tabId)) return;
  overdueTabs.add(tabId);
  const cached = cachedTabNode(tabId);
  if (cached && !movedTabs.has(tabId)) await writeTabNode(tabId, cached);
}

browser.tabs.onUpdated.addListener(
  (tabId, _changes, {url}) => {
    if (!isUndecided(tabId)) return;
    void askNewTabValue(tabId).catch(reportUnlessGone("tabs.onUpdated: ask for the value"));
    // Firefox gives a copy its value before the page's address. The empty page before that can be complete much earlier.
    const isLast = url !== "about:blank";
    void serialize(() => settleNewTab(tabId, isLast)).catch(reportUnlessGone("tabs.onUpdated: settle the new tab"));
  },
  {properties: ["title", "status", "url"]},
);

// Tabs that open within this time can come back together with their window, and are then no copies of each other.
const TOGETHER_MS = 200;

browser.tabs.onCreated.addListener(tab => {
  if (tab.incognito || isReopenedUnloaded(tab)) return;
  const now = Date.now();
  const opening = new Set([...openingTimes].flatMap(([id, time]) => (now - time < TOGETHER_MS ? [id] : [])));
  const previousTabId = tab.previousTabId ?? knownWindow(tab.windowId)?.activeTabId;
  const record = tab.active && windowRecord(tab.windowId);
  if (record) record.activeTabId = tab.id;
  openingTimes.set(tab.id, Date.now());
  const openedBefore = id => id < tab.id && !opening.has(id);
  readNewTabNode(tab, openedBefore);
  if (undecidedTabs.has(tab.id)) {
    newTabs.set(tab.id, {openedAt: now, value: null});
    setTimeout(() => {
      void serialize(async () => {
        await settleNewTab(tab.id);
        await storeOverdueTab(tab.id);
      }).catch(reportUnlessGone("tabs.onCreated: settle the new tab"));
    }, NEW_TAB_WAIT_MS);
  }
  void serialize(async () => {
    try {
      const current = await browser.tabs.get(tab.id);
      let stored = await newTabNode(current, tab.windowId, openedBefore);
      if (stored?.id) stored = await takeBackId(current, stored);
      await closedParentsLoaded;
      if (closedParents.has(stored?.id)) placeReopened({parents: true});
      const tree = !Object.hasOwn(stored ?? {}, "openedAt") ? await windowTree(current.windowId) : null;
      if (
        !stored &&
        !tab.pinned &&
        !current.pinned &&
        tab.openerTabId === undefined &&
        current.openerTabId === undefined &&
        tab.active === true &&
        !tab.discarded &&
        OPENED_TAB_URLS.has(tab.url) &&
        OPENED_TAB_URLS.has(current.url) &&
        previousTabId !== undefined &&
        previousTabId !== current.id
      ) {
        const mode = await newTabPosition();
        if (mode === "child" || mode === "below") {
          const nodes = tree ?? (await windowTree(current.windowId));
          const created = nodes.find(node => node.tabId === current.id);
          const target = nodes.find(node => node.tabId === previousTabId);
          if (created && target) {
            await placeTab({
              windowId: current.windowId,
              tabId: created.id,
              targetId: target.id,
              position: mode === "child" ? "inside" : "after",
            });
          }
        }
      }
      // A page opened from a pinned tab goes after the children of the pinned tabs before it.
      const created = tree?.find(node => node.tabId === current.id);
      if (created?.parentId && tree.find(node => node.id === created.parentId)?.pinned) {
        await gatherBranches(current.windowId, new Set([created.id]));
      }
      // A link gives its tab an opener. A tab that Context Tree or the browser opened again has none, and a stored node.
      const isNew = !stored || tab.openerTabId !== undefined;
      if (isNew && firstRunWaiting.has("child") && (await readTabNode(current))?.parentId) await noteFirstRun("child");
    } finally {
      openingTimes.delete(tab.id);
    }
  }).catch(reportUnlessGone("tabs.onCreated"));
});

// Stable IDs of the tabs viewed since the background started, latest last. Unlike the times, their order stays right when
// the computer's clock changes.
const views = new Set();
const VIEW_LIMIT = 5000;

function noteView(id) {
  views.delete(id);
  views.add(id);
  if (views.size > VIEW_LIMIT) views.delete(views.values().next().value);
}

function recordTabUse(windowId, tabId, lastUsedAt = Date.now()) {
  if (windowId === browser.windows.WINDOW_ID_NONE) return;
  void serialize(async () => {
    const window = await browser.windows.get(windowId);
    if (window.incognito) return;
    if (tabId === undefined && window.type === "normal") {
      await rememberContextUse(await browser.sessions.getWindowValue(windowId, WINDOW_KEY), lastUsedAt);
    }
    if (!window.focused) return;
    const tab =
      tabId === undefined
        ? (await browser.tabs.query({windowId, active: true}))[0]
        : // Firefox has no answer for a tab that is on its way to a new window.
          await browser.tabs.get(tabId).catch(error => {
            if (!isFirefoxFailure(error)) throw error;
          });
    if (!tab || tab.windowId !== windowId || reopenedUnseen.has(tab.id)) return;
    let node = await readTabNode(tab);
    if (!node?.id) node = (await windowTree(windowId)).find(item => item.tabId === tab.id);
    if (node) noteView(node.id);
    // A time in the future is from before the clock was changed.
    if (node && (lastUsedAt > (node.lastUsedAt ?? 0) || node.lastUsedAt > Date.now())) {
      if (!earlierUses.has(tab.id)) earlierUses.set(tab.id, node.lastUsedAt);
      await writeTabNode(tab.id, {...node, lastUsedAt});
    }
  }).catch(reportUnlessGone("recordTabUse"));
}

// The tab being left was viewed until now, so it is recorded too, right before the one that is shown.
browser.tabs.onActivated.addListener(({windowId, tabId, previousTabId}) => {
  const record = windowRecord(windowId);
  if (record) record.activeTabId = tabId;
  const now = Date.now();
  if (previousTabId !== undefined) recordTabUse(windowId, previousTabId, now - 1);
  recordTabUse(windowId, tabId, now);
});
browser.windows.onFocusChanged.addListener(windowId => recordTabUse(windowId));

browser.commands.onCommand.addListener((command, tab) => {
  if (tab?.windowId === undefined) return;
  if (command === "previous-tab")
    void request({v: 1, method: "tab.previous", params: {windowId: tab.windowId}}).catch(
      reportUnlessGone("commands.onCommand: previous tab"),
    );
  const scope = SHORTCUT_SCOPES.get(command);
  if (!scope) return;
  // Firefox opens the popup only in the window that is in front, and not while another add-on's popup is open there.
  openPalette(tab.windowId, scope).catch(() => {});
});

browser.windows.onRemoved.addListener(forgetWindowTabNodes);
browser.windows.onRemoved.addListener(windowId => stillOpenNotices.delete(windowId));
browser.tabs.onUpdated.addListener(
  (_tabId, changes, tab) => {
    // Only its icon tells that a page failed to load, and that its title is Firefox's.
    const loads = changes.url || changes.title || changes.favIconUrl || changes.status === "complete";
    const better = loads || changes.groupId !== undefined;
    if (better && returningWindow(tab.windowId)) checkReturnedContexts();
  },
  {properties: ["favIconUrl", "groupId", "status", "title", "url"]},
);
browser.tabGroups.onUpdated.addListener(({windowId}) => {
  if (returningWindow(windowId)) checkReturnedContexts();
});
browser.tabs.onRemoved.addListener((tabId, {windowId, isWindowClosing}) => {
  const record = knownWindow(windowId);
  if (record?.activeTabId === tabId) record.activeTabId = undefined;
  removedTabIds.add(tabId);
  const node = closingTabNode(tabId);
  if (!isWindowClosing) rememberClosedPlace(windowId, tabId, node);
  if (node?.id && !isWindowClosing) {
    rememberClosedParent(node.id, node.parentId);
    noteReturnedTabClosed(windowId, node.id);
    gatherStrays(windowId, {leftId: node.id});
  }
  rememberClosedTab(tabId, node?.id, isWindowClosing);
  forgetAddress(tabId);
  forgetTabNode(tabId);
  newTabs.delete(tabId);
  placedTabs.delete(tabId);
  forgetPageTitle(tabId);
});
// While a page loads, its tab can still have the title of the page before it, until Firefox reports a new one.
browser.tabs.onUpdated.addListener(
  (_tabId, changes, tab) => {
    if (changes.title || changes.favIconUrl || changes.status === "complete") rememberPageTitle(tab);
  },
  {properties: ["title", "favIconUrl", "status"]},
);
// The blank tab of an empty context that went to a page is used, also when it is back on the blank page before anything
// reads the window.
/** @param {browser.tabs.Tab} tab */
async function noteBlankTabUsed({id, windowId}) {
  const blankId = await browser.sessions.getWindowValue(windowId, BLANK_TAB_KEY);
  if (blankId && (await readTabNode({id, windowId}))?.id === blankId) {
    await browser.sessions.removeWindowValue(windowId, BLANK_TAB_KEY);
  }
}

browser.tabs.onAttached.addListener((tabId, {newWindowId}) => {
  // At once, in case the background stops. In a new window that comes too early, and finishTabNodeMove does it again.
  if (!arrival?.moving.has(tabId)) storeMovedValues([tabId]);
  void finishTabNodeMove(tabId, newWindowId).catch(reportUnlessGone("tabs.onAttached: finish the move"));
});
browser.tabs.onAttached.addListener(tabId => {
  tabGroupIds.delete(tabId);
  // Firefox has no answer while windows.create({tabId}) moves the tab.
  browser.tabs.get(tabId).then(noteTabGroup, error => {
    if (!isFirefoxFailure(error)) reportUnlessGone("tabs.onAttached")(error);
  });
});
browser.tabs.onUpdated.addListener(
  (tabId, changes, tab) => {
    if (changes.url && !tab.incognito && !NEW_TAB_URLS.has(changes.url))
      void noteBlankTabUsed(tab).catch(reportUnlessGone("tabs.onUpdated: a blank tab was used"));
    if (changes.url && !BLANK_URL.test(changes.url)) forgetAddress(tabId);
    else if (changes.title) forgetReplacedAddress(tab);
  },
  {properties: ["title", "url"]},
);
browser.tabs.onUpdated.addListener(
  (tabId, changes, tab) => {
    if (changes.pinned !== undefined && !tab.incognito) gatherStrays(tab.windowId, {tabId});
  },
  {properties: ["pinned"]},
);
browser.tabs.onCreated.addListener(noteTabGroup);
browser.tabs.onUpdated.addListener((_tabId, _changes, tab) => noteTabGroup(tab), {properties: ["groupId"]});
void browser.tabs
  .query({})
  .then(tabs => {
    for (const tab of tabs) if (!tab.incognito && !tabGroupIds.has(tab.id)) noteTabGroup(tab);
  })
  .catch(reportUnlessGone("start: note the tab groups"));
browser.tabs.onDetached.addListener((tabId, info) => {
  const record = info && knownWindow(info.oldWindowId);
  if (record?.activeTabId === tabId) record.activeTabId = undefined;
  startTabNodeMove(tabId, info.oldWindowId);
});

// At most one check for reopened tabs waits in the queue, however many tabs open or close at once. A window that a page
// keeps from closing is left out of its steps that group or move tabs, as its tabs are out of their groups then, and the
// check runs again for it when that is over (waitForClose). So a tab that was reopened there ends where it would have
// if the check had waited for the close.
let reopenCheck = null;

/** @param {{parents?: boolean, created?: browser.tabs.Tab}} reopened */
function placeReopened({parents, created}) {
  if (!reopenCheck) {
    reopenCheck = {parents: false, created: []};
    void serialize(async () => {
      const check = reopenCheck;
      reopenCheck = null;
      await groupArrivedTabs().catch(reportUnlessGone("placeReopened: group arrived tabs"));
      await ungroupReopenedTabs().catch(reportUnlessGone("placeReopened: ungroup reopened tabs"));
      // Groups first: a tab that joins a group goes to its edge, and is then placed among the group's tabs.
      await regroupReopenedTabs().catch(reportUnlessGone("placeReopened: regroup reopened tabs"));
      await placeReopenedTabs().catch(reportUnlessGone("placeReopened: place reopened tabs"));
      await placeClosedTabs().catch(reportUnlessGone("placeReopened: place closed tabs"));
      await saveReturnedBranches().catch(reportUnlessGone("placeReopened: save returned branches"));
      await saveReturnedContexts().catch(reportUnlessGone("placeReopened: save returned contexts"));
      const parentIsBack = await reopensClosedParent(check.created);
      if (check.parents || parentIsBack) await placeReopenedParents();
    }).catch(reportUnlessGone("placeReopened"));
  }
  reopenCheck.parents ||= parents;
  if (created) reopenCheck.created.push(created);
}

// Also fills the cache for these tabs, which nothing else may read before one of them moves to another window.
async function reopensClosedParent(tabs) {
  await closedParentsLoaded;
  const open = tabs.filter(tab => !removedTabIds.has(tab.id));
  const nodes = await Promise.all(open.map(tab => readTabNode(tab).catch(reportUnlessGone("reopensClosedParent"))));
  return nodes.some(value => closedParents.has(value?.id));
}

browser.sessions.onChanged.addListener(() => {
  void serialize(forgetLateWindows).catch(reportUnlessGone("sessions.onChanged: forget late windows"));
  forgetClosedApprovalScreen().catch(reportUnlessGone("sessions.onChanged: the approval screen"));
  placeReopened({parents: true});
});
// After Firefox's Reopen Closed Window, sessions.onChanged can arrive before the reopened window's tabs can be read,
// so the closed branch is checked again as its tabs are created, and the closed parents when one of them is back.
// The tabs.onCreated listener that records opening times checks the tabs it reads; this one reads the discarded tabs,
// as that one skips those that were reopened.
browser.tabs.onCreated.addListener(tab => {
  if (!tab.incognito) placeReopened({parents: false, created: tab.discarded ? tab : undefined});
});

// Settings changes what tools may do without asking. Turning that off counts from now, before the save has its turn.
/** @param {PageMessage} message */
function saveActionSettings(message) {
  if (message.actionSettings === "revoke-window") requestActionWindowRevocation(message.windowId);
  const save = () => actionSettings(message);
  const turnsOff = message.actionSettings === "set-policy" && message.enabled === false;
  return reviewResult(turnsOff ? turnActionPolicyOff(message.policyId, save) : save);
}

// Who may send a kind of message: `may` tells for a sender. Where a rule `refuses`, any other sender gets an error.
// Without that, its message is tried as the kinds that follow.
/** @type {Record<"anyPage" | "eventLog" | "settings" | "anyoneButEventLog", PageSenderRule>} */
const SENDERS = {
  anyPage: {may: sender => sender.isOwn},
  // It reads the history of what tools did.
  eventLog: {may: sender => sender.isOwn && sender.isEventLog},
  // Settings alone approves what tools ask for, and changes what they may do.
  settings: {may: sender => sender.isOwn && sender.isSettings, refuses: true},
  // The event log sends nothing else. As it was: nothing here asks whether the extension sent the message.
  anyoneButEventLog: {may: sender => !sender.isEventLog, refuses: true},
};

// Every kind of message that a page sends the background (`PageMessage` in scripts/typecheck/types/shapes.d.ts), in the
// order in which a message is tried: `is` recognises the kind, `from` says who may send it, and `run` answers. A message
// is of the first kind that it is and that its sender may send. tests/test_message_senders.js has the answer for every
// kind and sender.
/** @type {PageMessageKind[]} */
const PAGE_MESSAGES = [
  {
    is: message => message?.approvalScreen === "open",
    from: SENDERS.anyPage,
    run: () => openApprovalScreen().then(() => ({ok: true}), errorReply),
  },
  // Outside the queue, as it is asked while the tab reopens (keep-keyboard.js).
  {
    is: message => Number.isInteger(message?.stableIdOf),
    from: SENDERS.anyPage,
    run: message =>
      readTabNode({id: message.stableIdOf}).then(node => node?.id ?? null, reportUnlessGone("stableIdOf", null)),
  },
  {
    is: message => message?.approvalScreen === "waiting",
    from: SENDERS.anyPage,
    run: () => pendingApprovals().then(({length}) => ({ok: true, result: length}), errorReply),
  },
  {
    is: message => message?.actionSettings === "history",
    from: SENDERS.eventLog,
    run: () => actionSettings({actionSettings: "history"}).then(result => ({ok: true, result}), errorReply),
  },
  {is: message => message?.actionSettings, from: SENDERS.settings, run: message => saveActionSettings(message)},
  {
    is: message => message?.apiSettings,
    from: SENDERS.settings,
    run: message =>
      changeApiSettings(message, () =>
        reviewResult(turn => {
          turns.set(message, turn);
          return apiSettings(message);
        }),
      ),
  },
  {is: message => message?.bridge === "connect", from: SENDERS.anyoneButEventLog, run: () => enableBridge()},
  {is: message => message?.bridge === "disconnect", from: SENDERS.anyoneButEventLog, run: () => disableBridge()},
  {
    is: message => message?.bridge === "status",
    from: SENDERS.anyoneButEventLog,
    run: () => Promise.resolve({ok: true, connected: bridgeConnected, bridge: bridgeState}),
  },
  // Everything else is a request for a method of the internal API, or gets its error.
  {is: () => true, from: SENDERS.anyoneButEventLog, run: message => request(message)},
];

// Answers a message from one of the extension's pages. A page is known by its address without the fragment, and is one
// of the extension's own when Firefox says that the extension sent the message.
/** @param {PageMessage} message @param {browser.runtime.MessageSender} from */
function routeMessage(message, from) {
  const page = from.url?.split("#")[0];
  const sender = {
    isOwn: from.id === browser.runtime.id,
    isSettings: page === browser.runtime.getURL("options.html"),
    isEventLog: page === browser.runtime.getURL("events.html"),
  };
  for (const kind of PAGE_MESSAGES) {
    if (!kind.is(message)) continue;
    if (kind.from.may(sender)) return kind.run(message);
    if (!kind.from.refuses) continue;
    // The event log gets the same answer to everything that it may not send. Anyone else is refused what Settings sends.
    const error = sender.isEventLog ? contextTreeError("eventLogReadOnly") : contextTreeError("approveInSettings");
    return Promise.resolve(errorReply(error));
  }
}

browser.runtime.onMessage.addListener(routeMessage);
void serialize(loadFirstRun).catch(reportUnlessGone("start: first run"));
void serialize(removeProtocol2Data)
  .then(() => serialize(recoverApiActions))
  .then(() => serialize(migrateActionPolicy))
  .then(startBridge)
  .catch(reportUnlessGone("start: recover actions and the bridge"));
// The tabs that are open when the background starts were placed before it stopped.
async function rememberPlacedTabs() {
  await closedParentsLoaded;
  const tabs = (await browser.tabs.query({})).filter(tab => !tab.incognito);
  const nodes = await readTabNodes(tabs);
  tabs.forEach((tab, index) => {
    if (closedParents.has(nodes[index]?.id)) placedTabs.add(tab.id);
  });
}

void serialize(async () => {
  await loadTabNodes();
  await rememberPlacedTabs();
  await groupArrivedTabs().catch(reportUnlessGone("start: group arrived tabs"));
})
  .then(gatherPinnedChildren)
  .catch(reportUnlessGone("start: tab nodes"));

// A window that was open before pinned tabs moved out of unpinned branches can have their children in another order.
async function gatherPinnedChildren() {
  const pinned = (await browser.tabs.query({pinned: true})).filter(tab => tab.pinned && !tab.incognito);
  for (const {id, windowId} of pinned) {
    const parentId = (await readTabNode({id, windowId}))?.parentId;
    if (!parentId) continue;
    const parent = (await windowTree(windowId, false, false)).find(tab => tab.id === parentId);
    if (parent && !parent.pinned) gatherStrays(windowId, {tabId: id});
  }
}
void browser.tabs
  .query({active: true})
  .then(tabs => {
    for (const tab of tabs) {
      if (tab.incognito || knownWindow(tab.windowId)?.activeTabId !== undefined) continue;
      const record = windowRecord(tab.windowId);
      if (record) record.activeTabId = tab.id;
    }
  })
  .catch(reportUnlessGone("start: note the active tabs"));

// When Firefox replaces the running extension, it closes the tabs that show the extension's pages, such as group pages
// and Settings, and clears storage.session. So an update waits while one is open, or while a name or note is typed but not
// saved, which is no draft any more after a day. The next start of Firefox installs it too, and brings the pages back. Any
// other update is installed at once, but not in the middle of a request or a save, which wait in the same queue, nor
// while a request waits outside of it for a window to close. Firefox offers a version only once, so this looks again by
// itself.
const UPDATE_INSTALL_MS = 2000;
const UPDATE_RETRY_MS = 60000;
let updateRetry;

function offerUpdate() {
  clearTimeout(updateRetry);
  void serialize(installUpdate).catch(reportUnlessGone("offerUpdate"));
}

async function mustUpdateWait() {
  const own = browser.runtime.getURL("");
  return (await browser.tabs.query({})).some(({url}) => url?.startsWith(own)) || (await Drafts.exist());
}

/** @param {QueueTurn} turn */
async function installUpdate(turn) {
  await afterSlowCloses(turn);
  if (await mustUpdateWait().catch(reportUnlessGone("installUpdate", true))) {
    updateRetry = setTimeout(offerUpdate, UPDATE_RETRY_MS);
    return;
  }
  browser.runtime.reload();
  // Nothing else starts until Firefox stops this version.
  await new Promise(resolve => setTimeout(resolve, UPDATE_INSTALL_MS));
}

// Firefox lets the running version decide only when it listens for this. Chrome, which has no getBrowserInfo, updates the
// extension as before.
if (browser.runtime.getBrowserInfo) {
  browser.runtime.onUpdateAvailable.addListener(offerUpdate);
}
