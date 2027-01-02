"use strict";

// Saves all contexts to a file, and loads contexts from one, for Settings (contexts-file-settings.js). Only the
// extension's own pages can ask for it: no request of the local API leads here.
//
// Loading adds contexts, parked or in the archive, in one write. It changes nothing that is there and opens nothing.
// Everything loaded gets new IDs, so it can't be taken for something that is open, saved, closed, or allowed to a tool.

// What the file holds of the add-on's storage.
async function savedContexts() {
  const [items, archived, usage, containers] = await Promise.all([
    contexts(),
    archivedContexts(),
    usageFor(CONTEXT_USAGE_KEY),
    browser.contextualIdentities.query({}),
  ]);
  return {items, archived, usage, containers};
}

// The tabs of open contexts whose address is still unknown after a moment, as {id, title, contextId}.
async function waitingTabs(open) {
  // The tabs that did not load in time are the ones this returns.
  const late = error => error?.code === "tabsNotLoaded" || reportUnlessGone("waitingTabs")(error);
  await Promise.all(open.map(({id}) => waitForAddresses(id).catch(late)));
  const contextIds = new Map(open.map(({id, contextId}) => [id, contextId]));
  const tabs = (await browser.tabs.query({})).filter(
    tab => contextIds.has(tab.windowId) && !removedTabIds.has(tab.id) && awaitsSite(tab) && !knownAddress(tab),
  );
  const nodes = await readTabNodes(tabs);
  return tabs.map((tab, index) => ({
    id: nodes[index]?.id ?? assignedTabId(tab.id, new Map()),
    title: tab.pendingUrl || tab.title || "",
    contextId: contextIds.get(tab.windowId),
  }));
}

// How many open windows without a name have something in them. None of it is in the file.
async function unnamedWindows(windows) {
  const unnamed = new Set(windows.flatMap(({id, contextId}) => (contextId ? [] : [id])));
  const own = browser.runtime.getURL("");
  const used = (await browser.tabs.query({})).filter(
    ({windowId, url}) => unnamed.has(windowId) && !NEW_TAB_URLS.has(url) && !url.startsWith(own),
  );
  return new Set(used.map(tab => tab.windowId)).size;
}

// The random addresses of other add-ons whose pages went into a file here. They tell which pages of a file are from this
// browser profile, so that nothing in the file has to.
const FILE_ADDONS_KEY = "fileAddons.v1";
const FILE_ADDONS_LIMIT = 200;

const contextTabs = (...lists) => lists.flat().flatMap(({tabs}) => tabs);
const addonHosts = tabs =>
  tabs.flatMap(({url, elsewhere}) => (isOtherAddonPage(url) && !elsewhere ? [new URL(url).hostname] : []));

async function knownAddons() {
  return (await browser.storage.local.get(FILE_ADDONS_KEY))[FILE_ADDONS_KEY] ?? [];
}

async function rememberAddons(tabs) {
  const hosts = new Set(addonHosts(tabs));
  if (!hosts.size) return;
  const known = await knownAddons();
  if (hosts.isSubsetOf(new Set(known))) return;
  const latest = [...known.filter(host => !hosts.has(host)), ...hosts].slice(-FILE_ADDONS_LIMIT);
  await browser.storage.local.set({[FILE_ADDONS_KEY]: latest});
}

// Marks the pages of other add-ons that are from another profile: those that never went into a file here, and whose add-on
// has no page here now.
async function markElsewhere(file, {items, archived}) {
  const tabs = contextTabs(file.contexts, file.archive).filter(({url}) => isOtherAddonPage(url));
  if (!tabs.length) return;
  const here = [...(await browser.tabs.query({})), ...contextTabs(Object.values(items), Object.values(archived))];
  const hosts = new Set([...(await knownAddons()), ...addonHosts(here)]);
  for (const node of tabs) if (!hosts.has(new URL(node.url).hostname)) node.elsewhere = true;
}

/** @returns {Promise<MethodResult<"contexts-file.create">>} */
async function createContextsFile() {
  const windows = await openWindows();
  const open = windows.filter(win => win.contextId);
  const waiting = await waitingTabs(open);
  // So that open contexts are in the file as they are now. A full disk must not keep the user from what is saved already.
  const isStale = await saveOpenContexts(open.map(({id}) => id)).then(
    () => false,
    reportUnlessGone("createContextsFile: save the open contexts", true),
  );
  const {items, archived, usage, containers} = await savedContexts();
  const waitingIds = new Set(waiting.map(({id}) => id));
  const file = await buildContextsFile({
    contexts: Object.values(items),
    archived: Object.values(archived),
    usage,
    containers,
    waiting: waitingIds,
    version: browser.runtime.getManifest().version,
  });
  let text = `${JSON.stringify(file, null, 2)}\n`;
  if (text.length > CONTEXTS_FILE.readableBytes || new Blob([text]).size > CONTEXTS_FILE.readableBytes) {
    text = JSON.stringify(file);
  }
  // Read again as if it was to be loaded, so that the user learns now if something of it would be missing then.
  let problems = {count: 0, list: []};
  let isTooLarge = false;
  try {
    ({problems} = await readContextsFile(parseContextsFile(text)));
  } catch (error) {
    if (error.code !== "fileTooLarge") throw error;
    isTooLarge = true;
  }
  // Without it, such a page is only a "Saved page" after loading.
  await rememberAddons(contextTabs(Object.values(items), Object.values(archived))).catch(
    reportUnlessGone("createContextsFile: remember the add-ons"),
  );
  // First, as the user can do something about them.
  const lost = addressProblems([...Object.values(items), ...Object.values(archived)], waiting);
  problems.count += lost.length;
  problems.list = [...lost, ...problems.list].slice(0, CONTEXTS_FILE.maxProblems);
  return {
    text,
    name: `context-tree-${analyticsDayKey(new Date())}.json`,
    contexts: file.contexts.length,
    archived: file.archive.length,
    tabs: tabCount([...file.contexts, ...file.archive]),
    unnamed: await unnamedWindows(windows),
    problems,
    isTooLarge,
    isStale,
  };
}

// The tabs that are not in the file because nobody knows their address yet, also those that no save has stored.
function addressProblems(saved, waiting) {
  const titles = new Map(waiting.map(({id, title}) => [id, title]));
  const names = new Map(saved.map(({id, name}) => [id, name]));
  const stored = new Set(saved.flatMap(({tabs}) => tabs.map(({id}) => id)));
  const lost = saved.flatMap(({name, tabs}) =>
    tabs
      .filter(node => lacksAddress(node, titles))
      .map(node => ({title: node.label || titles.get(node.id) || savedPageTitle(node) || "", context: name})),
  );
  const unstored = waiting
    .filter(({id, contextId}) => !stored.has(id) && names.has(contextId))
    .map(({title, contextId}) => ({title, context: names.get(contextId)}));
  return [...lost, ...unstored].map(({title, context}) => ({kind: "loading", title: cutText(title, 200), context}));
}

function tabCount(list) {
  return list.reduce((sum, {tabs}) => sum + tabs.length, 0);
}

// The container here of each one in the file: file ID -> cookie store ID. Two that look the same are taken in their order.
function matchContainers(listed, existing) {
  const free = [...existing];
  const matches = new Map();
  for (const container of listed) {
    const index = free.findIndex(item => containerKey(item) === containerKey(container));
    if (index >= 0) matches.set(container.id, free.splice(index, 1)[0].cookieStoreId);
  }
  return matches;
}

// Where each context of the file is already, unchanged: fingerprint -> [{name, place}].
async function contextsHere({items, archived, containers}) {
  const pause = pacer();
  const here = new Map();
  const listed = containers.map(({name, color, icon}, index) => ({id: index + 1, name, color, icon}));
  const containerIds = new Map(containers.map(({cookieStoreId}, index) => [cookieStoreId, index + 1]));
  for (const [place, list] of Object.entries({contexts: items, archive: archived})) {
    for (const context of Object.values(list)) {
      // Written and read once, so that both sides went the same way.
      const read = await readContext(
        fileContext(context, containerIds),
        new Set(containerIds.values()),
        () => {},
        pause,
      );
      if (read) {
        const key = contextFingerprint(read, listed);
        here.set(key, [...(here.get(key) ?? []), {name: read.name, place}]);
      }
      await pause();
    }
  }
  return here;
}

// A context loaded before can have got a number.
function isNameOrNumbered(name, original) {
  const number = / \(\d+\)$/.exec(name)?.[0];
  return name === original || (number && name === cutText(original, 80 - number.length) + number);
}

// What Settings shows before anything is loaded.
/** @param {MethodParams<"contexts-file.read">} params */
async function previewContextsFile({text}) {
  const file = await readContextsFile(parseContextsFile(text));
  const saved = await savedContexts();
  const [here, matches] = [await contextsHere(saved), matchContainers(file.containers, saved.containers)];
  // Without the containers that are missing here: loaded before, the tabs went into none.
  const known = file.containers.filter(({id}) => matches.has(id));
  const places = new Map(file.containers.map(({id}, index) => [id, index]));
  const newNames = freeNames(Object.values(saved.items).map(({name}) => name));
  const row = (context, isArchive) => {
    const {name, tabs} = context;
    const same = here.get(contextFingerprint(context, known))?.filter(other => isNameOrNumbered(other.name, name));
    const place = isArchive ? "archive" : "contexts";
    // As if what is ticked at first was loaded.
    const newName = isArchive || same?.length ? name : newNames(name);
    // The number of tabs by the container's place in the list: in the user's own containers, and in missing ones.
    const [existing, missing] = [{}, {}];
    for (const {container} of tabs) {
      if (container === null) continue;
      const counts = matches.has(container) ? existing : missing;
      counts[places.get(container)] = (counts[places.get(container)] ?? 0) + 1;
    }
    return {
      name,
      tabs: tabs.length,
      ...(same?.length && {here: (same.find(other => other.place === place) ?? same[0]).place}),
      ...(newName !== name && {newName}),
      ...(Object.keys(existing).length && {existing}),
      ...(Object.keys(missing).length && {missing}),
    };
  };
  return {
    savedAt: file.savedAt && new Date(file.savedAt).toISOString(),
    contexts: file.contexts.map(context => row(context, false)),
    archive: file.archive.map(context => row(context, true)),
    // The containers of the file, for `existing` and `missing`.
    containers: file.containers.map(({name}) => name),
    canCreateContainers: Boolean(browser.runtime.getBrowserInfo),
    problems: file.problems,
  };
}

// Firefox's own group IDs come from the clock and are far below these.
function newGroupId() {
  const [high, low] = crypto.getRandomValues(new Uint32Array(2));
  return 2 ** 52 + (high % 2 ** 20) * 2 ** 32 + low;
}

// The context as it is stored, with new IDs. `stores` has the cookie store of each container.
function storedContext(context, stores) {
  const ids = new Map(context.tabs.map(({id}) => [id, crypto.randomUUID()]));
  const groupIds = new Map(context.groups.map(({id}) => [id, newGroupId()]));
  return {
    id: crypto.randomUUID(),
    name: context.name,
    ...(context.note && {note: context.note}),
    ...(context.groups.length && {groups: context.groups.map(group => ({...group, id: groupIds.get(group.id)}))}),
    ...(context.savedAt && {savedAt: new Date(Math.min(context.savedAt, Date.now())).toISOString()}),
    tabs: context.tabs.map(({container, groupId, ...node}) => ({
      ...node,
      id: ids.get(node.id),
      parentId: ids.get(node.parentId) ?? null,
      cookieStoreId: stores.get(container) ?? NO_CONTAINER,
      ...(groupId && {groupId: groupIds.get(groupId)}),
    })),
  };
}

// Creates the containers of the file that these contexts need and that are missing here. Returns them as Firefox has them.
async function createMissingContainers(file, chosen, matches) {
  const used = new Set(chosen.flatMap(({tabs}) => tabs.map(node => node.container)));
  const keys = new Set(file.containers.filter(({id}) => used.has(id)).map(containerKey));
  const wanted = file.containers.filter(container => !matches.has(container.id) && keys.has(containerKey(container)));
  invariant(wanted.length <= CONTEXTS_FILE.maxNewContainers, "fileTooManyContainers");
  const created = [];
  for (const container of wanted) {
    const {name, color, icon} = container;
    try {
      const {cookieStoreId} = await browser.contextualIdentities.create({name, color, icon});
      created.push({cookieStoreId, name, color, icon});
      matches.set(container.id, cookieStoreId);
    } catch {
      await removeContainers(created);
      throw contextTreeError("fileContainer", name);
    }
  }
  return created;
}

async function removeContainers(containers) {
  for (const {cookieStoreId} of containers)
    await browser.contextualIdentities.remove(cookieStoreId).catch(reportUnlessGone("removeContainers"));
}

// Adds the chosen contexts of the file. `contexts` and `archive` are their places in the preview.
/** @param {MethodParams<"contexts-file.load">} params */
async function loadContextsFile({text, contexts: places, archive: archivePlaces, createContainers}) {
  const file = await readContextsFile(parseContextsFile(text));
  const choose = (list, indexes) => list.filter((_, index) => Array.isArray(indexes) && indexes.includes(index));
  const [chosen, chosenArchive] = [choose(file.contexts, places), choose(file.archive, archivePlaces)];
  const all = [...chosen, ...chosenArchive];
  invariant(all.length, "fileNothingChosen");
  const saved = await savedContexts();
  const {items, archived, usage, containers} = saved;
  await markElsewhere(file, saved);
  const matches = matchContainers(file.containers, containers);
  const created = createContainers === true ? await createMissingContainers(file, all, matches) : [];
  const [added, nextArchive, nextUsage] = [[], {...archived}, {...usage}];
  const loaded = {contexts: {}, archive: {}};
  const newNames = freeNames(Object.values(items).map(({name}) => name));
  for (const context of chosen) {
    const stored = storedContext({...context, name: newNames(context.name)}, matches);
    added.push(stored);
    if (context.lastUsedAt) nextUsage[stored.id] = context.lastUsedAt;
    loaded.contexts[stored.id] = await contextDigest(stored);
  }
  for (const context of chosenArchive) {
    const stored = {...storedContext(context, matches), archivedAt: context.archivedAt ?? Date.now()};
    nextArchive[stored.id] = stored;
    loaded.archive[stored.id] = await contextDigest(stored);
  }
  try {
    // One write, so that all of it is there or nothing.
    await storeContexts({saved: added, others: {[ARCHIVE_KEY]: nextArchive, [CONTEXT_USAGE_KEY]: nextUsage}});
  } catch {
    await removeContainers(created);
    throw contextTreeError("fileNotStored");
  }
  return {
    contexts: chosen.length,
    archived: chosenArchive.length,
    tabs: tabCount(all),
    problems: file.problems,
    undo: {...loaded, containers: created},
  };
}

// Chrome gives stored objects back with their fields in another order.
function contextDigest(context) {
  return tokenDigest(SchemaCheck.canonical(context));
}

// Takes away what loadContextsFile added, unless something of it is gone, open or changed since.
/** @param {MethodParams<"contexts-file.undo">} params */
async function undoContextsFile({contexts: loaded = {}, archive: loadedArchive = {}, containers = []}) {
  const {items, archived, usage} = await savedContexts();
  const open = new Set((await openWindows()).map(win => win.contextId));
  const removed = [];
  for (const [list, digests] of [
    [items, loaded],
    [archived, loadedArchive],
  ]) {
    for (const [id, digest] of Object.entries(digests)) {
      invariant(Object.hasOwn(list, id), "fileUndoGone");
      const isSame = !open.has(id) && (await contextDigest(list[id])) === digest;
      invariant(isSame, "fileUndoChanged", list[id].name);
      removed.push(list[id]);
    }
  }
  for (const {id} of removed) for (const list of [archived, usage]) delete list[id];
  await storeContexts({
    removed: removed.map(({id}) => id),
    others: {[ARCHIVE_KEY]: {...archived}, [CONTEXT_USAGE_KEY]: {...usage}},
  });
  for (const context of removed) Drafts.forgetContext(context);
  const unused = await unusedContainers(containers, [...Object.values(await contexts()), ...Object.values(archived)]);
  await removeContainers(unused);
  return {containersKept: containers.length - unused.length};
}

// Those that are as they were created and that no tab is in: open, saved, or in the browser's list of closed ones. The
// cookies of a container go with it.
async function unusedContainers(containers, saved) {
  if (!containers.length) return [];
  const [existing, open, closed] = await Promise.all([
    browser.contextualIdentities.query({}),
    browser.tabs.query({}),
    browser.sessions.getRecentlyClosed(),
  ]);
  const closedTabs = closed.flatMap(({tab, window}) => (tab ? [tab] : (window?.tabs ?? [])));
  const tabs = [...open, ...closedTabs, ...saved.flatMap(context => context.tabs)];
  const used = new Set(tabs.map(tab => tab.cookieStoreId));
  const same = new Set(existing.map(container => container.cookieStoreId + containerKey(container)));
  return containers.filter(
    container => !used.has(container.cookieStoreId) && same.has(container.cookieStoreId + containerKey(container)),
  );
}
