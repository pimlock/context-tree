"use strict";

// Archived contexts: put away for later, out of the palette, Move to… and every client's reach. They have a storage key
// of their own, so whatever works with contexts() leaves them out. Only the Archive page (archive.html) reads them.

const ARCHIVE_KEY = "archivedContexts.v1";

// ID -> context, without a prototype: a read by ID finds only a context that is archived (ownById).
async function archivedContexts() {
  // The move from an earlier version's storage repairs old trees here too.
  await contextsLoaded();
  return ownById((await browser.storage.local.get(ARCHIVE_KEY))[ARCHIVE_KEY]);
}

// Whether the ID is a name of what every object has, such as "constructor". Firefox gives back no key of a stored object
// with such a name (163), so the archive, which is one object by ID, can't hold a context under it.
const isInheritedName = id => id in Object.prototype;

function archivedById(items, id) {
  invariant(Object.hasOwn(items, id), "archivedContextNotFound");
  return items[id];
}

// The window that a context is archived as, and the others that show it: its current one, whichever window asks. If none
// is surely the current one, the one that asks (`windowId`) counts.
async function archivedWindows(context, windowId) {
  const windows = (await openWindows()).filter(win => win.contextId === context.id);
  let main = windows.find(win => win.id === windowId) ?? windows[0];
  if (windows.length > 1 && context.tabs.length) {
    for (const win of windows) if (await isCurrentWindow(win.id, context)) main = win;
  }
  return {main, others: windows.filter(win => win !== main)};
}

async function checkArchiveLoss(contextId, windowId, agreed) {
  const context = contextById(await contexts(), contextId);
  const {main} = await archivedWindows(context, windowId);
  if (main) await checkParkingLoss(main.id, context, agreed);
}

// Saves what all windows of the context show, together, and then closes them: the main one last.
/** @param {QueueTurn} [turn] */
async function closeArchivedWindows(contextId, {main, others}, agreed, turn) {
  const windows = [main, ...others];
  for (const {id} of windows) await waitForAddresses(id);
  const since = timesSince(contextById(await contexts(), contextId));
  // The context gets what the other windows have, also from the last moment.
  await saveOpenContexts(windows.map(win => win.id));
  const items = await contexts();
  const context = contextById(items, contextId);
  const keep = await checkParkingLoss(main.id, context, agreed);
  const {snapshot, browserTabs} = await capture(context, main.id, {keep});
  const saved = new Set(snapshot.tabs.map(node => node.id));
  const inMain = new Set(browserTabs.map(node => node.id));
  const closing = [];
  for (const {id} of others) {
    const tree = await windowTree(id);
    invariant(!tree.some(node => !saved.has(node.id) && !isEmptyTab(node)), "tabsChangedWhileSaving");
    snapshot.tabs = await withLaterChanges(snapshot.tabs, inMain, tree, since);
    closing.push([id, tree]);
  }
  const groups = groupsOf(snapshot.tabs, snapshot.groups);
  if (groups.length) snapshot.groups = groups;
  else delete snapshot.groups;
  await saveContext(snapshot);
  closing.push([main.id, browserTabs]);
  // All of them go, also those that still wait for the one before them.
  const going = closing.map(([id]) => id);
  const spare = await openSpareWindow(going);
  for (const [id, tree] of closing) {
    try {
      await closeCapturedWindow(id, tree, context, {isArchive: true, turn, going});
    } catch (error) {
      // A page's question can keep the window open. It comes to the front, so that the user sees the question.
      if (error.code === "windowNotArchived")
        await browser.windows.update(id, {focused: true}).catch(reportUnlessGone("archive: show the window"));
      else if (spare) await closeUnusedSpare(spare.id).catch(reportUnlessGone("archive: close the spare window"));
      throw error;
    }
  }
}

// Saves an open context and closes its windows first. If one stays open, the context is not archived. `note` replaces the
// context's note, and stays also when a window does.
/** @param {MethodParams<"context.archive">} params @param {QueueTurn} [turn] */
async function archiveContext({contextId, windowId, note, ...agreed}, turn) {
  await checkArchiveLoss(contextId, windowId, agreed);
  if (note !== undefined) await contextNote({contextId, note}, true);
  const windows = await archivedWindows(contextById(await contexts(), contextId), windowId);
  if (windows.main) await closeArchivedWindows(contextId, windows, agreed, turn);
  const [{[contextId]: context}, archived, usage] = await Promise.all([
    contexts(),
    archivedContexts(),
    usageFor(CONTEXT_USAGE_KEY),
  ]);
  delete usage[contextId];
  // An ID is in one place only. Should the archive hold another context under this one, as after going back to a version
  // that kept contexts elsewhere, that one stays archived under new IDs.
  const {archivedAt: _, ...kept} = archived[contextId] ?? {};
  const other = archived[contextId] && !sameContent(kept, context) && contextCopy(archived[contextId], kept.name);
  // Under another ID if the archive can't hold its own.
  const going = isInheritedName(contextId) ? {...context, id: crypto.randomUUID()} : context;
  // One write, so that the context is never in both places or in neither.
  await storeContexts({
    removed: [contextId],
    others: {
      [ARCHIVE_KEY]: {
        ...archived,
        ...(other && {[other.id]: other}),
        [going.id]: {...going, archivedAt: Date.now()},
      },
      [CONTEXT_USAGE_KEY]: {...usage},
    },
  });
  return {id: going.id, name: context.name, tabs: context.tabs.length};
}

// The archive is not the store's, so nothing has made its contexts sound: an entry that is no context is not listed, one
// without a name is listed under the name that the store gives such a context, and what is no tab is left out. All of
// it stays stored.
/** @returns {Promise<ArchiveRow[]>} */
async function listArchive() {
  return Object.values(await archivedContexts())
    .filter(isContext)
    .sort((a, b) => b.archivedAt - a.archivedAt)
    .map(({id, name, note, archivedAt, tabs}) => ({
      id,
      name: typeof name === "string" ? name : namelessName(),
      note: note ?? "",
      archivedAt,
      tabs: tabs.filter(isTab).map(tab => ({
        id: tab.id,
        parentId: tab.parentId ?? null,
        title: tab.label || tab.title || tab.url,
        url: tab.url,
        note: tab.note ?? "",
      })),
    }));
}

// Gives each name a free one: itself, or "Name (2)" and so on when one of `names`, or one given before, looks the same.
function freeNames(names) {
  const taken = new Set(names.map(nameKey));
  // Where to go on counting, so that many equal names don't start over each time.
  const numbers = new Map();
  return name => {
    const key = nameKey(name);
    let free = name;
    let number = numbers.get(key) ?? 2;
    for (; taken.has(nameKey(free)); number++) {
      const suffix = ` (${number})`;
      free = cutText(name, 80 - suffix.length) + suffix;
    }
    numbers.set(key, number);
    taken.add(nameKey(free));
    return free;
  };
}

function freeName(items, name) {
  return freeNames(Object.values(items).map(item => item.name))(name);
}

// Makes the context a parked one again, and opens it if asked.
/** @param {MethodParams<"archive.restore">} params */
async function restoreArchived({contextId, open}) {
  const [items, archived] = await Promise.all([contexts(), archivedContexts()]);
  const {archivedAt: _, ...entry} = archivedById(archived, contextId);
  // As the store keeps a context: without what is no tab, and under a name. One that would lose something worth keeping
  // by that is refused as it is, like an entry that is no context, and stays archived.
  const {kept, isCut} = keptOf(entry);
  const context = typeof kept.name === "string" ? kept : {...kept, name: namelessName()};
  checkStorable(isCut ? entry : context);
  // An ID is in one place only. Should a context be saved under this one, as after going back to a version that kept
  // contexts elsewhere, that one stays as it is, with its windows: the archived one is restored under new IDs, or, if the
  // two are the same, only leaves the archive.
  const saved = items[contextId];
  const isSaved = saved !== undefined && sameContent(saved, context);
  // Firefox can have reopened the window that had this context. It must not take the archived tabs' place.
  for (const win of saved ? [] : await browser.windows.getAll({windowTypes: ["normal"]})) {
    if ((await browser.sessions.getWindowValue(win.id, WINDOW_KEY)) === contextId) {
      await browser.sessions.setWindowValue(win.id, WINDOW_KEY, "");
    }
  }
  const name = freeName(items, context.name);
  const restored = isSaved ? saved : saved ? contextCopy(context, name) : {...context, name};
  keepLeftTabs(restored.id, restored.tabs);
  delete archived[contextId];
  await storeContexts({saved: isSaved ? [] : [restored], others: {[ARCHIVE_KEY]: {...archived}}});
  await rememberContextUse(restored.id, Date.now());
  if (open === true) await reopenContext(restored, await openWindows());
  return {id: restored.id, name: restored.name};
}

/** @param {MethodParams<"archive.delete">} params */
async function deleteArchived({contextId}) {
  const archived = await archivedContexts();
  archivedById(archived, contextId);
  delete archived[contextId];
  await browser.storage.local.set({[ARCHIVE_KEY]: {...archived}});
  return {id: contextId};
}

// Opens one archived tab's page in a new tab. The archive keeps the tab.
/** @param {MethodParams<"archive.tab.open">} params */
async function openArchivedTab({contextId, tabId, windowId}) {
  const context = archivedById(await archivedContexts(), contextId);
  const node = context.tabs.find(tab => tab?.id === tabId);
  invariant(node, "tabMissing");
  await createInContainer({
    windowId,
    active: true,
    ...(node.url !== "about:newtab" && {url: openableUrl(node)}),
    ...(node.cookieStoreId && {cookieStoreId: node.cookieStoreId}),
  });
  return {};
}
