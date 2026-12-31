"use strict";

// Owns the saved contexts in storage.local: every read and every write of them goes through this module.
//
// Layout: each context is stored under a key of its own, CONTEXT_KEY_PREFIX followed by its ID. CONTEXT_INDEX_KEY holds
// {schema, ids, removed?, backupAt?}: the version of what is stored, and the IDs in the order of the contexts. So saving
// a context writes that context only, and storage.onChanged tells the pages which one changed.
//
// Memory: the contexts are read once, when the background starts, and stay in memory. A read is answered from there. A
// write stores first and changes the memory only after the browser accepted it, so a failed write leaves both as they
// were. Chrome stops its service worker after 30 seconds without work: nothing here outlives that but what is stored.
//
// What contexts() returns is frozen. A caller builds a new context and hands it to saveContext or storeContexts, which
// keep a copy of their own. Changing a context in place throws, in every script, as they are all in strict mode.
//
// Writes: one write is one storage.local.set call, with the index and the keys of other modules (`others`) that must
// change together with the contexts. Such a call stores all of its keys or none: Firefox makes it in one IndexedDB
// transaction (ExtensionStorageLocalIDB.set in toolkit/components/extensions/ExtensionStorageIDB.sys.mjs), or, where it
// still keeps an add-on's storage in a JSON file, writes that whole file at once (ExtensionStorage.sys.mjs), and Chrome
// makes it in one LevelDB batch (LeveldbValueStore::Set in components/value_store/leveldb_value_store.cc). set can't
// remove a key, so the key of a removed context goes in a second call. The index lists it as `removed` from the first
// call on, and the next start removes what a crash between the two left behind. The next write of anything stores the
// index without it.
//
// Every stored tree is settled (settlePinned): the move from contexts.v1 did that once for what was stored, and each
// write does it for the context it stores. Reads repair nothing.

const CONTEXT_INDEX_KEY = "contextIndex.v1";
const CONTEXT_KEY_PREFIX = "context.v1.";
// Where an earlier version stored all contexts as one value, ID -> context.
const OLD_CONTEXTS_KEY = "contexts.v1";
// {contexts, archived?}: what OLD_CONTEXTS_KEY held when it was moved, and the archive if the move repaired a tree in it.
// Nothing reads it. It is removed at the first start 14 days after the move or later.
const CONTEXTS_BACKUP_KEY = "contextsBackup.v1";
const CONTEXTS_BACKUP_MS = 14 * 24 * 60 * 60 * 1000;
// 1: one key for each context, and no tree with a loop of parents or a pinned tab under an unpinned one.
const CONTEXT_SCHEMA = 1;

// ID -> context, in the order of the index. Frozen, with all that is in it.
let storedContexts = Object.freeze({});
let contextIndex = {schema: CONTEXT_SCHEMA, ids: []};
// IDs of removed contexts whose keys may still be stored.
let leftContextKeys = new Set();
let contextsLoading;
// The writes, one after the other.
let contextWrites = Promise.resolve();

const contextKey = id => CONTEXT_KEY_PREFIX + id;

function frozenDeep(value) {
  if (!value || typeof value !== "object") return value;
  for (const item of Object.values(value)) frozenDeep(item);
  return Object.freeze(value);
}

function settledContext(context) {
  if (!Array.isArray(context?.tabs)) return context;
  const tabs = settlePinned(context.tabs);
  return tabs === context.tabs ? context : {...context, tabs};
}

// The contexts under these IDs, as stored. One that the index lists but that has no value is left out.
async function readStoredContexts(ids) {
  const values = ids.length ? await browser.storage.local.get(ids.map(contextKey)) : {};
  return Object.fromEntries(
    ids.flatMap(id => (Object.hasOwn(values, contextKey(id)) ? [[id, values[contextKey(id)]]] : [])),
  );
}

// Stores what OLD_CONTEXTS_KEY holds in the new layout, in one write, and returns the new index. The old key stays: its
// caller removes it once the new layout was read back.
//
// Without an index, this is the move from an earlier version. With one, it is the rest of a move that a crash stopped
// before the old key was removed, or what an earlier version stored after the user went back to it. Then the contexts of
// the new layout stay as they are, and only those with other IDs are added, under names that are free.
async function moveOldContexts(index, old) {
  const entries = Object.entries(old && typeof old === "object" ? old : {});
  const known = index ? await readStoredContexts(index.ids) : {};
  const freeName = freeNames(Object.values(known).map(context => context.name));
  const values = {};
  const ids = [...(index?.ids ?? [])];
  for (const [id, context] of entries) {
    if (Object.hasOwn(known, id)) continue;
    const settled = settledContext(context);
    const isRenamed = index && typeof settled?.name === "string";
    values[contextKey(id)] = isRenamed ? {...settled, name: freeName(settled.name)} : settled;
    if (!ids.includes(id)) ids.push(id);
  }
  const archived = (await browser.storage.local.get(ARCHIVE_KEY))[ARCHIVE_KEY];
  const settledArchive = Object.fromEntries(
    Object.entries(archived ?? {}).map(([id, context]) => [id, settledContext(context)]),
  );
  const archiveChanged = Object.keys(settledArchive).some(id => settledArchive[id] !== archived[id]);
  if (archiveChanged) values[ARCHIVE_KEY] = settledArchive;
  const backsUp = index?.backupAt === undefined && (entries.length > 0 || archiveChanged);
  if (backsUp) values[CONTEXTS_BACKUP_KEY] = {contexts: old, ...(archiveChanged && {archived})};
  const moved = {
    ...index,
    schema: CONTEXT_SCHEMA,
    ids,
    ...(backsUp && {backupAt: Date.now()}),
  };
  if (!index || Object.keys(values).length) {
    await browser.storage.local.set({...values, [CONTEXT_INDEX_KEY]: moved});
  }
  return moved;
}

// Removes what is left from earlier: the keys of removed contexts, after a crash, and the backup once it is old enough.
// Returns the index without what it removed.
async function tidyContextKeys(index) {
  const {removed, backupAt, ...rest} = index;
  const isOld = backupAt !== undefined && Date.now() - backupAt >= CONTEXTS_BACKUP_MS;
  if (!removed && !isOld) return index;
  const keys = (removed ?? []).filter(id => !index.ids.includes(id)).map(contextKey);
  if (isOld) keys.push(CONTEXTS_BACKUP_KEY);
  if (keys.length) await browser.storage.local.remove(keys);
  const tidy = {...rest, ...(backupAt !== undefined && !isOld && {backupAt})};
  await browser.storage.local.set({[CONTEXT_INDEX_KEY]: tidy});
  return tidy;
}

async function loadContexts() {
  const start = await browser.storage.local.get([CONTEXT_INDEX_KEY, OLD_CONTEXTS_KEY]);
  const hasOld = Object.hasOwn(start, OLD_CONTEXTS_KEY);
  let index = start[CONTEXT_INDEX_KEY];
  if (hasOld) index = await moveOldContexts(index, start[OLD_CONTEXTS_KEY]);
  index ??= {schema: CONTEXT_SCHEMA, ids: []};
  const items = await readStoredContexts(index.ids);
  const missing = index.ids.filter(id => !Object.hasOwn(items, id));
  if (hasOld) {
    // Only when the browser gives back every context of the new layout.
    if (missing.length) throw new Error("Context Tree could not move the saved contexts to their new place.");
    await browser.storage.local.remove(OLD_CONTEXTS_KEY);
  } else if (missing.length) {
    console.error("Context Tree: the saved contexts have no value for", missing);
  }
  // What is left can wait for the next start.
  index = await tidyContextKeys(index).catch(() => index);
  storedContexts = frozenDeep(items);
  contextIndex = index;
  leftContextKeys = new Set(index.removed);
}

// Resolves once the contexts are in memory. A start that failed is tried again by whoever asks next.
function contextsLoaded() {
  contextsLoading ??= loadContexts().catch(error => {
    contextsLoading = undefined;
    throw error;
  });
  return contextsLoading;
}

// The saved contexts, ID -> context, as they are once every write that has started is done. Frozen: see above.
async function contexts() {
  await contextsLoaded();
  await contextWrites;
  return storedContexts;
}

// Stores the `saved` contexts, new ones after those that are there, and forgets those with the `removed` IDs. `others`
// holds other keys of storage.local that change in the same write.
function storeContexts({saved = [], removed = [], others = {}}) {
  const work = contextWrites.then(async () => {
    await contextsLoaded();
    const next = {...storedContexts};
    const values = {...others};
    const left = new Set(leftContextKeys);
    for (const context of saved) {
      if (typeof context?.id !== "string" || !context.id) throw new TypeError("A saved context needs an ID.");
      const stored = frozenDeep(structuredClone(settledContext(context)));
      next[stored.id] = stored;
      values[contextKey(stored.id)] = stored;
      left.delete(stored.id);
    }
    const leaving = removed.filter(id => Object.hasOwn(next, id));
    for (const id of leaving) {
      delete next[id];
      left.add(id);
    }
    const {removed: _, ...rest} = contextIndex;
    const index = {...rest, ids: Object.keys(next), ...(left.size && {removed: [...left]})};
    if (JSON.stringify(index) !== JSON.stringify(contextIndex)) values[CONTEXT_INDEX_KEY] = index;
    if (!Object.keys(values).length) return;
    await browser.storage.local.set(values);
    storedContexts = Object.freeze(next);
    contextIndex = index;
    leftContextKeys = left;
    if (!leaving.length) return;
    // The contexts are gone from the index. If their keys stay, the next start removes them.
    await browser.storage.local.remove(leaving.map(contextKey)).then(
      () => {
        for (const id of leaving) leftContextKeys.delete(id);
      },
      () => {},
    );
  });
  contextWrites = work.catch(() => {});
  return work;
}

// Saves one context, with the name of its current window.
async function saveContext(context) {
  await storeContexts({saved: [withWindow(context)]});
}

void contextsLoaded().catch(() => {});
