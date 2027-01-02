"use strict";

// Chrome gives a tab a new ID when it unloads it: for tabs.discard, and when it unloads a tab by itself, as Memory Saver
// does. The tab gets new contents, and a tab's ID is that of its contents. Only tabs.onReplaced tells, with both IDs:
// the tab neither closes nor opens, and keeps its window, index, group, opener and pin. In Firefox an unloaded tab keeps
// its ID, so the extension's scripts know a tab by it, and there is no event to give them in the place of this one. So
// the worker moves what is kept by the old ID to the new one: the tab's values in storage.session, and what the
// extension's scripts have in memory.
//
// Chromium, main at 27f0a221 of github.com/chromium/chromium: TabLifecycleUnit::FinishDiscard in
// chrome/browser/resource_coordinator/tab_lifecycle_unit.cc makes the new contents, and TabsEventRouter::
// OnWebContentsReplaced in chrome/browser/extensions/api/tabs/tabs_event_router.cc sends the one event.
// PageDiscarder::DiscardPageNode in chrome/browser/performance_manager/mechanisms/page_discarder.cc, for Chrome's own
// unloading, ends in the same place. With the feature WebContentsDiscard the contents stay, and so does the ID
// (FinishDiscardAndPreserveWebContents): content/public/common/content_features.cc has it off for desktop, and
// testing/variations/fieldtrial_testing_config.json tries it there. Nothing here runs then.

// What the extension's scripts keep by a tab's native ID while the worker runs, which Chrome stops after about 30
// seconds without work: all of it is made again from the tabs and their values. They share the worker's scope with this
// file, and are loaded after it. tests/chrome/test_replaced_tabs.mjs fails for a collection of theirs that is neither
// here nor in its list of those that need nothing.
function followReplacedTab(added, removed) {
  // Without the extension's scripts, as in a test of compat.js alone.
  if (typeof tabNodeCache === "undefined") return;
  const rename = ids => {
    if (ids.delete(removed)) ids.add(added);
  };
  const rekey = byId => {
    if (!byId.has(removed)) return;
    byId.set(added, byId.get(removed));
    byId.delete(removed);
  };
  for (const ids of [undecidedTabs, overdueTabs, givenTabs, reopenedUnseen, untitledTabs, placedTabs]) rename(ids);
  for (const byId of [
    tabNodeCache,
    assignedTabIds,
    copySources,
    movedTabs,
    pageTitles,
    tabGroupIds,
    openedAddresses,
    newWindowIds,
    firstLooks,
    earlierUses,
    addressTimes,
    newPages,
    newTabs,
  ]) {
    rekey(byId);
  }
  for (const [copy, source] of copySources) if (source === removed) copySources.set(copy, added);
  for (const sources of sourceTabs.values()) {
    for (const [id, tabId] of sources) if (tabId === removed) sources.set(id, added);
  }
  for (const {tabIds} of strays.values()) rename(tabIds);
  for (const {tabIds} of slowCloses.values()) if (tabIds) rename(tabIds);
  if (arrival) rename(arrival.moving);
  for (const place of closedPlaces.values()) {
    for (const item of [...place.open, ...place.order]) if (item.tabId === removed) item.tabId = added;
    rename(place.moved);
  }
  for (const record of windowRecords.values()) {
    if (record.activeTabId === removed) record.activeTabId = added;
    if (record.closingTabs) rename(record.closingTabs);
  }
  // What was written for a new tab that could still be a copy is only in memory, and the timer that stores it knows the
  // tab by its old ID (tabs.onCreated in background.js). Chrome gives no tab a value, so nothing more is expected.
  if (isUndecided(added)) {
    void serialize(() => settleNewTab(added, true)).catch(reportUnlessGone("replaced-tabs.js: settle the new tab"));
  }
}

// `unlessGone(where)` is compat.js's: the catch of a task that nobody waits for. `copy` is session-copy.js's, which gives
// values back to tabs by their IDs in its queue: the values move in the same queue, and so after it has given them to
// the old ID.
// biome-ignore lint/correctness/noUnusedVariables: compat.js, loaded after this one, uses it.
function replacedTabs(chrome, prefix, unlessGone, copy) {
  // New ID -> a promise that ends when the tab's values are under it.
  const arriving = new Map();
  // New IDs of the open tabs that were replaced, as the event and the answer of tabs.discard both tell of one.
  const known = new Set();
  let queue = Promise.resolve();
  const inTurn = task => {
    if (copy) return copy.inTurn(task);
    queue = queue.then(task, task);
    return queue;
  };

  // The values of the old ID take the place of any that the new one has: nobody knew the tab by it before.
  async function carry(added, removed) {
    const from = `${prefix}tab.${removed}.`;
    const stored = await chrome.storage.session.get(null);
    const names = Object.keys(stored).filter(name => name.startsWith(from));
    if (!names.length) return;
    const moved = names.map(name => [`${prefix}tab.${added}.${name.slice(from.length)}`, stored[name]]);
    // In this order: when the worker ends between the two, the tab has its values, and the old ones are in nobody's way.
    await chrome.storage.session.set(Object.fromEntries(moved));
    await chrome.storage.session.remove(names);
    copy?.saveSoon();
  }

  function replace(added, removed) {
    if (known.has(added)) return;
    known.delete(removed);
    known.add(added);
    const moved = inTurn(() => carry(added, removed))
      .catch(unlessGone("replaced-tabs.js: move the tab's values to its new ID"))
      .finally(() => {
        if (arriving.get(added) === moved) arriving.delete(added);
      });
    // Before anything else runs, so that whoever asks for the new tab's values waits for them.
    arriving.set(added, moved);
    try {
      followReplacedTab(added, removed);
    } catch (error) {
      unlessGone("replaced-tabs.js: follow the tab in the extension's memory")(error);
    }
  }
  chrome.tabs.onReplaced.addListener(replace);
  chrome.tabs.onRemoved.addListener(id => known.delete(id));

  return {
    replace,
    // Until then, the values of a tab that has just got this ID are still under its old one.
    arrived: id => arriving.get(id),
  };
}
