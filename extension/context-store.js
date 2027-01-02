"use strict";

// Owns the saved contexts in storage.local: every read and every write of them goes through this module.
//
// Layout: each context is stored under a key of its own, CONTEXT_KEY_PREFIX followed by its ID. CONTEXT_INDEX_KEY holds
// {schema, ids, removed?, backupAt?, moved?, kept?}: the version of what is stored, and the IDs in the order of the
// contexts. So saving a context writes that context only, and storage.onChanged tells the pages which one changed.
//
// Memory: the contexts are read once, when the background starts, and stay in memory. A read is answered from there. A
// write stores first and changes the memory only after the browser accepted it, so a failed write leaves both as they
// were. Chrome stops its service worker after 30 seconds without work: nothing here outlives that but what is stored.
//
// What contexts() returns is frozen. A caller builds a new context and hands it to saveContext or storeContexts, which
// keep a copy of their own. Changing a context in place throws, in every script, as they are all in strict mode.
//
// What a list of all contexts says of each one from its tabs is worked out once, where the context is frozen
// (frozenContext), and kept for that frozen object: latestTabUse. Such a context never changes, so what is kept for it
// can't differ from it, and a write or a start puts another object in its place, with its own.
//
// Writes: one write is one storage.local.set call, with the index and the keys of other modules (`others`) that must
// change together with the contexts. Such a call stores all of its keys or none: Firefox makes it in one IndexedDB
// transaction (ExtensionStorageLocalIDB.set in toolkit/components/extensions/ExtensionStorageIDB.sys.mjs), or, where it
// still keeps an add-on's storage in a JSON file, writes that whole file at once (ExtensionStorage.sys.mjs), and Chrome
// makes it in one LevelDB batch (LeveldbValueStore::Set in components/value_store/leveldb_value_store.cc). set can't
// remove a key, so the key of a removed context goes in a second call. The index lists it as `removed` from the first
// call on, and the next start removes what a crash between the two left behind. The next write of anything stores the
// index without it. A start that finds an ID of the index without a value removes no such key that still holds a
// context: it lists the context again (relistLeftContexts).
//
// Every stored tree is settled (settlePinned): the move from contexts.v1 did that once for what was stored, and each
// write does it for the context it stores. Reads repair nothing.
//
// Every stored context has a name that is text, and a list of tabs in which every tab is an object (isSound). The rest
// of the extension counts on both. No release stores anything else, so what is not like that was put there by hand or by
// a fault. The move and the start keep of such a context all that they can (keptOf): it gets a name if it has none, and
// loses what is no tab. If that leaves out more than nothing at all, the context as it was is in the backup: in the old
// value there, or else under `later`. A write refuses such a context (checkStorable).
//
// IDs: a context can have any text as its ID, also a name of what every object has, such as "constructor" or
// "__proto__". So the contexts in memory are an object without a prototype: a read by ID (items[id], id in items) finds
// only a context that is stored, in every script. A copy of them is made with ownById to keep that, unless it is read
// by no ID that was not put into it.
//
// When the contexts can't be read at the start, nothing here works, and nothing is written: every request fails with
// contextsNotRead, or with contextsNewer for an index of a schema that this version does not know. What is stored stays
// as it is. CONTRIBUTING.md says what a user then sees and how to restore from the backup by hand.

const CONTEXT_INDEX_KEY = "contextIndex.v1";
const CONTEXT_KEY_PREFIX = "context.v1.";
// Where an earlier version stored all contexts as one value, ID -> context.
const OLD_CONTEXTS_KEY = "contexts.v1";
// {contexts?, archived?, later?}: what OLD_CONTEXTS_KEY held when it was first moved, the archive if the move repaired a
// tree in it, and whatever OLD_CONTEXTS_KEY held later that is no context: such a whole value, or {ID: value} for one
// under an ID. `later` also has, in the same form, what the index listed that is no context. Nothing reads it. It is
// removed 14 days after it was made or last got a value under `later`, at a start or with a write.
const CONTEXTS_BACKUP_KEY = "contextsBackup.v1";
const CONTEXTS_BACKUP_MS = 14 * 24 * 60 * 60 * 1000;
// 1: one key for each context, and no tree with a loop of parents or a pinned tab under an unpinned one. A version that
// stores another schema must be told apart by this one, so an index with any other number is refused.
const CONTEXT_SCHEMA = 1;
// How long after a start that failed the next request waits before it tries again. Each try can read and write all
// contexts.
const CONTEXTS_RETRY_MS = 10000;

/** ID -> context, in the order of the index. Frozen, with all that is in it. @type {Record<string, SavedContext>} */
let storedContexts = Object.freeze({});
/** @type {ContextIndex} */
let contextIndex = {schema: CONTEXT_SCHEMA, ids: []};
/** IDs of removed contexts whose keys may still be stored. @type {Set<string>} */
let leftContextKeys = new Set();
/** @type {Promise<void> | undefined} */
let contextsLoading;
/** The last start that failed. @type {{error: Error, at: number} | undefined} */
let contextsFailure;
/** The writes, one after the other. @type {Promise<void>} */
let contextWrites = Promise.resolve();
/** A context in memory -> when one of its tabs was last used (latestTabUse). @type {WeakMap<SavedContext, number>} */
const latestTabUses = new WeakMap();

/** @param {string} id */
const contextKey = id => CONTEXT_KEY_PREFIX + id;
/** @param {unknown} value */
const isPlainObject = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/**
 * Whether the store lists the value as a context: an object with a list of tabs. With anything else in their place, the
 * requests that go through all contexts fail, and so every page that lists them.
 * @param {unknown} value
 * @returns {value is SavedContext}
 */
const isContext = value => isPlainObject(value) && Array.isArray(/** @type {{tabs?: unknown}} */ (value).tabs);

/**
 * Whether the store keeps the value as a saved tab: an object. Anything else has no ID and nothing else of a tab, so
 * no tab is its child, and the rules for a tree fail on it (withoutLoops in tab-tree.js).
 * @param {unknown} value
 * @returns {value is SavedTab}
 */
const isTab = value => isPlainObject(value);
/**
 * Whether the value is a context whose tabs are all tabs, so that its tree can be walked.
 * @param {unknown} value
 * @returns {value is SavedContext}
 */
const hasTree = value => isContext(value) && value.tabs.every(isTab);
/**
 * Whether the store keeps the value as a context, as it is: the names are compared and sorted as text everywhere.
 * @param {unknown} value
 * @returns {value is SavedContext}
 */
const isSound = value => hasTree(value) && typeof value.name === "string";
/** Nothing at all is not worth keeping in the backup. @param {unknown} value */
const isNothing = value => value === undefined || value === null;
/** What a context without a name is called, in the language of the browser. */
const namelessName = () => browser.i18n.getMessage("fileUnnamed") || "Without a name";

/**
 * A copy of an ID -> value map without a prototype, so that a read by ID finds only what the map holds, and never what
 * every object has under a name such as "constructor".
 * @template Value
 * @param {Record<string, Value>} [items]
 * @returns {Record<string, Value>}
 */
function ownById(items) {
  return Object.assign(Object.create(null), items);
}

/** @template Value @param {Value} value @returns {Value} */
function frozenDeep(value) {
  if (!value || typeof value !== "object") return value;
  for (const item of Object.values(value)) frozenDeep(item);
  return Object.freeze(value);
}

/** @param {SavedTab[]} tabs */
const latestUseOf = tabs => tabs.reduce((latest, tab) => Math.max(latest, tab?.lastUsedAt ?? 0), 0);

/**
 * The context as the memory keeps it: frozen, and with what latestTabUse says of it, which takes one more pass over
 * its tabs here, where freezing them takes one already.
 * @param {SavedContext} context
 * @returns {SavedContext}
 */
function frozenContext(context) {
  const frozen = frozenDeep(context);
  latestTabUses.set(frozen, latestUseOf(frozen.tabs));
  return frozen;
}

/**
 * When a tab of the context was last used, in milliseconds, or 0. For a context as contexts() gives it, this goes
 * through no tab: a list of all contexts asks it for each one.
 * @param {SavedContext} context
 * @returns {number}
 */
function latestTabUse(context) {
  return latestTabUses.get(context) ?? latestUseOf(context.tabs);
}

/**
 * The context without what an earlier version could save wrongly in its tree. A value whose tree can't be walked, as
 * the archive can hold one, stays as it is.
 * @param {SavedContext} context
 */
function settledContext(context) {
  if (!hasTree(context)) return context;
  const tabs = settlePinned(context.tabs);
  return tabs === context.tabs ? context : {...context, tabs};
}

/**
 * What the store keeps of a value of contexts.v1 or of a stored one: of a context, all but what is no tab in its list
 * of tabs, with its tree settled. What is left out has no ID, so no tab is under it. `isCut` says that something is
 * left out or replaced that is worth keeping: a tab that is no tab, or a name that is no text, unless it is nothing at
 * all. The name itself is given by the caller, who knows which names are free.
 * @param {unknown} value
 * @returns {{kept: any, isCut: boolean}}
 */
function keptOf(value) {
  if (!isContext(value)) return {kept: value, isCut: false};
  const tabs = value.tabs.filter(isTab);
  const isCut =
    value.tabs.some(tab => !isTab(tab) && !isNothing(tab)) ||
    (typeof value.name !== "string" && !isNothing(value.name));
  return {kept: settledContext(tabs.length === value.tabs.length ? value : {...value, tabs}), isCut};
}

/**
 * Chrome gives stored objects back with their keys sorted, so two values are compared without their order.
 * @param {unknown} value
 * @returns {unknown}
 */
function withSortedKeys(value) {
  if (Array.isArray(value)) return value.map(withSortedKeys);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map(key => [key, withSortedKeys(value[key])]),
  );
}

/** @param {unknown} one @param {unknown} other @returns {boolean} */
const sameContent = (one, other) => JSON.stringify(withSortedKeys(one)) === JSON.stringify(withSortedKeys(other));

/** The SHA-256 of the value as JSON, as hex. @param {unknown} value @returns {Promise<string>} */
async function contentDigest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value) ?? ""));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The context once more, for a context that is stored already under its ID: with new IDs for itself, its tabs and its
 * groups, as a loaded contexts file gets them, so that nothing takes the two for the same. It names no window. What is
 * no tab in its list of tabs, as the archive can hold it, stays in its place.
 * @param {SavedContext} context
 * @param {string} name
 * @returns {SavedContext}
 */
function contextCopy({window: _, ...context}, name) {
  const tabs = Array.isArray(context.tabs) ? context.tabs : [];
  const groups = Array.isArray(context.groups) ? context.groups : [];
  const tabIds = new Map(tabs.filter(isTab).map(tab => [tab.id, crypto.randomUUID()]));
  const groupIds = new Map(groups.map(group => [group.id, newGroupId()]));
  return {
    ...context,
    id: crypto.randomUUID(),
    name,
    ...(Array.isArray(context.groups) && {groups: groups.map(group => ({...group, id: groupIds.get(group.id)}))}),
    ...(Array.isArray(context.tabs) && {
      tabs: tabs.map(tab =>
        isTab(tab)
          ? {
              ...tab,
              id: tabIds.get(tab.id),
              parentId: tabIds.get(tab.parentId) ?? null,
              ...(groupIds.has(tab.groupId) && {groupId: groupIds.get(tab.groupId)}),
            }
          : tab,
      ),
    }),
  };
}

/**
 * The contexts under these IDs, as stored. One that the index lists but that has no value is left out.
 * @param {string[]} ids
 * @returns {Promise<Record<string, SavedContext>>}
 */
async function readStoredContexts(ids) {
  const values = ids.length ? await browser.storage.local.get(ids.map(contextKey)) : {};
  return ownById(
    Object.fromEntries(
      ids.flatMap(id => (Object.hasOwn(values, contextKey(id)) ? [[id, values[contextKey(id)]]] : [])),
    ),
  );
}

/**
 * The context under the name of the `stored` value if it has no name itself: then the two don't differ by their names.
 * @param {SavedContext} context
 * @param {{name?: string} | null} stored Whatever the store has under the ID.
 */
const withNameOf = (context, stored) =>
  isContext(context) && isNothing(context.name) ? {...context, name: stored?.name} : context;

// What a start reports when it stored contexts otherwise than they were, with their IDs.
const NOT_SOUND = "Contexts were stored without what is no tab, or under a name for lack of one";

// Stores what OLD_CONTEXTS_KEY holds in the new layout, in one write, and returns the new index. The old key stays: its
// caller removes it once the new layout was read back.
//
// Without an index, this is the move from an earlier version. With one, the old key is what a crash or a failed removal
// left of that move, or what an earlier version stored after the user went back to it. Nothing that it holds is dropped:
// - a context with an ID that the new layout does not have is added, under a name that is free;
// - a value that is no context (isContext) is stored as none. It stays in the backup: in the old value there, or else
//   under `later`;
// - a context is stored as the store keeps one (keptOf): without what is no tab, and under a name if it has none. If
//   that leaves out something worth keeping, the context as it was stays in the backup like a value that is no context,
//   and it is remembered by its digest, as it is never the same as what is stored;
// - a context that the new layout has under its ID, and that is the same there, is there already. One without a name is
//   the same as the stored one whatever that is called;
// - one that differs is added as a copy with new IDs, under a name that is free. The context of the new layout keeps its
//   ID, and so its windows.
// - a context of the new layout that the old value no longer holds, and that the archive has under its ID, was archived
//   by the earlier version. The archived one keeps the ID. The stored one goes if it is the same, and else stays as a copy
//   with new IDs, under a name that is free.
// The index then has the digest of the old value as `moved`. A start that finds the same value again, because the old
// key could not be removed, adds no copy a second time. For a start that finds another value, because the user went back
// to the earlier version in between, the index has as `kept` the digest of each old context that is not the same as the
// stored one under its ID, and so was kept as a copy, under another name, or in the backup. Such a context is kept again
// only when it has changed since, in more than the order of its keys.
/** @param {ContextIndex | undefined} index @param {unknown} old @returns {Promise<ContextIndex>} */
async function moveOldContexts(index, old) {
  const digest = await contentDigest(old);
  // What an earlier version stored is ID -> context. Whatever else a value of it is, is told apart below.
  const oldContexts = /** @type {Record<string, SavedContext>} */ (isPlainObject(old) ? old : {});
  const entries = Object.entries(oldContexts);
  const known = index ? await readStoredContexts(index.ids) : {};
  // The digests count only while every context of the index has its value: one that lost it is stored again.
  const isWhole = index?.ids.every(id => Object.hasOwn(known, id));
  // What the store keeps of each old value, in the order of `entries`.
  const keeps = entries.map(([, context]) => keptOf(context));
  // Not with a context that is stored without something worth keeping: a build before that rule moved it otherwise, and
  // such a context counts as kept only by its own digest.
  const isMoved = isWhole && index?.moved === digest && !keeps.some(({isCut}) => isCut);
  // And those of the old contexts only next to the digest that they were stored with: a version that does not know them
  // leaves them as they are when it moves another old value.
  const keptBefore = (isWhole && index?.kept?.of === index?.moved && index?.kept?.digests) || {};
  // By ID. Not a plain object, in which an ID such as "__proto__" would name what every object has.
  /** @type {Map<string, string>} */
  const kept = new Map();
  // At the first move every context keeps its name, and only one without a name gets one, which none of them has.
  const taken = Object.values(index ? known : oldContexts);
  const freeName = freeNames(taken.flatMap(item => (typeof item?.name === "string" ? [item.name] : [])));
  /** @param {SavedContext} context */
  const named = context => freeName(typeof context.name === "string" ? context.name : namelessName());
  // The IDs of the contexts that this start stores otherwise than the old value has them, for lack of a name or of tabs
  // that are tabs.
  const repaired = [];
  const values = {};
  // An ID without a value that the old value has no context for either is that of a copy, which is made again below.
  const isThere = id => Object.hasOwn(known, id) || entries.some(([oldId, old]) => oldId === id && isContext(old));
  const ids = (index?.ids ?? []).filter(isThere);
  const left = new Set(index?.removed);
  // What the old key holds that is no context, and so can't be stored as one.
  const later = isPlainObject(old) || old === undefined || old === null ? [] : [old];
  for (const [at, [id, context]] of entries.entries()) {
    const {kept: settled, isCut} = keeps[at];
    const isKnown = Object.hasOwn(known, id);
    const isRepaired = isContext(context) && !isSound(context);
    // What the digest is made of: the context as it is stored. One that is stored without something worth keeping is
    // remembered as it was, and not by the digest that a build before this rule made of it: that one stored it whole,
    // with what is no tab as if it was one.
    const whole = isCut ? {cut: context} : settled;
    if (!isKnown && isContext(settled)) {
      // Under its own ID. One that the index lists has lost its value, and gets it back as it was.
      const isNew = index && !ids.includes(id);
      const isNamed = isNew || typeof settled.name !== "string";
      const name = isNamed && named(settled);
      values[contextKey(id)] = isNamed ? {...settled, name} : settled;
      if (!ids.includes(id)) ids.push(id);
      if (isCut || (isNamed && name !== settled.name)) kept.set(id, await contentDigest(withSortedKeys(whole)));
      if (isCut) later.push({[id]: context});
      if (isRepaired) repaired.push(id);
    } else if (!isMoved && !(isKnown && !isCut && sameContent(withNameOf(settled, known[id]), known[id]))) {
      const one = await contentDigest(withSortedKeys(whole));
      kept.set(id, one);
      // Kept before, as it is now.
      if (Object.hasOwn(keptBefore, id) && keptBefore[id] === one) continue;
      if (isContext(settled)) {
        const copy = contextCopy(settled, named(settled));
        values[contextKey(copy.id)] = copy;
        ids.push(copy.id);
        if (isCut) later.push({[id]: context});
        if (isRepaired) repaired.push(id);
      } else if (settled !== undefined && settled !== null) later.push({[id]: settled});
    }
  }
  /** @type {Record<string, SavedContext> | undefined} */
  const archived = (await browser.storage.local.get(ARCHIVE_KEY))[ARCHIVE_KEY];
  const settledArchive = Object.fromEntries(
    Object.entries(archived ?? {}).map(([id, context]) => [id, settledContext(context)]),
  );
  const archiveChanged = Object.keys(settledArchive).some(id => settledArchive[id] !== archived[id]);
  if (archiveChanged) values[ARCHIVE_KEY] = settledArchive;
  for (const [id, stored] of Object.entries(isPlainObject(old) ? known : {})) {
    if (!Object.hasOwn(settledArchive, id) || !isPlainObject(settledArchive[id])) continue;
    // A stored value that is no context stays for unlistNoContexts, and a context that is not as the store keeps one
    // for repairContexts: both keep in the backup what a copy would leave out.
    if (Object.hasOwn(oldContexts, id) || !isSound(stored)) continue;
    const {archivedAt: _, ...archivedOne} = settledArchive[id];
    const copy = !sameContent(stored, archivedOne) && contextCopy(stored, named(stored));
    if (copy) values[contextKey(copy.id)] = copy;
    ids.splice(ids.indexOf(id), 1, ...(copy ? [copy.id] : []));
    left.add(id);
  }
  // Whatever the old key held is kept, also what is no context: only nothing at all, or an empty list, is not.
  const isWorthKeeping = old !== undefined && old !== null && !(isPlainObject(old) && !entries.length);
  const backsUp = index?.backupAt === undefined && (isWorthKeeping || archiveChanged);
  // Into a backup that is there already, whose 14 days then count from now: it may be due at this very start.
  const keepsLater = !backsUp && !isMoved && later.length > 0;
  if (backsUp) {
    /** @type {ContextsBackup} */
    const backup = {contexts: old, ...(archiveChanged && {archived})};
    values[CONTEXTS_BACKUP_KEY] = backup;
  } else if (keepsLater) {
    /** @type {ContextsBackup | undefined} */
    const backup = (await browser.storage.local.get(CONTEXTS_BACKUP_KEY))[CONTEXTS_BACKUP_KEY];
    /** @type {ContextsBackup} */
    const next = {...backup, later: [...(backup?.later ?? []), ...later]};
    values[CONTEXTS_BACKUP_KEY] = next;
  }
  const isListed = index && sameContent([ids, [...left]], [index.ids, index.removed ?? []]);
  if (isListed && !Object.keys(values).length) return index;
  const {kept: _kept, ...rest} = index ?? {schema: CONTEXT_SCHEMA, ids};
  // The same old value has the same contexts.
  const digests = isMoved ? keptBefore : Object.fromEntries(kept);
  const moved = {
    ...rest,
    schema: CONTEXT_SCHEMA,
    ids,
    ...(left.size && {removed: [...left]}),
    ...((backsUp || keepsLater) && {backupAt: Date.now()}),
    moved: digest,
    ...(Object.keys(digests).length && {kept: {of: digest, digests}}),
  };
  await browser.storage.local.set({...values, [CONTEXT_INDEX_KEY]: moved});
  if (repaired.length) reportFailure("start: read the saved contexts", new Error(`${NOT_SOUND}: ${repaired}`));
  return moved;
}

/**
 * Whether the backup is due to be removed, and from when its 14 days count. A time in the future is from a clock that
 * was ahead, so the days count from now.
 * @param {number | undefined} backupAt
 * @param {number} [now]
 * @returns {{since?: number, isOld?: boolean}}
 */
function backupAge(backupAt, now = Date.now()) {
  if (backupAt === undefined) return {};
  const since = Math.min(backupAt, now);
  return {since, isOld: now - since >= CONTEXTS_BACKUP_MS};
}

/**
 * Removes what is left from earlier: the keys of removed contexts, after a crash, the backup once it is old enough, and
 * the digests of the old value and of its contexts once its key is gone. Returns the index without what it removed.
 * @param {ContextIndex} index
 * @returns {Promise<ContextIndex>}
 */
async function tidyContextIndex(index) {
  const {removed, backupAt, moved, kept, ...rest} = index;
  const {since, isOld} = backupAge(backupAt);
  if (!removed && moved === undefined && kept === undefined && since === backupAt && !isOld) return index;
  const keys = (removed ?? []).filter(id => !index.ids.includes(id)).map(contextKey);
  if (isOld) keys.push(CONTEXTS_BACKUP_KEY);
  if (keys.length) await browser.storage.local.remove(keys);
  const tidy = {...rest, ...(since !== undefined && !isOld && {backupAt: since})};
  await browser.storage.local.set({[CONTEXT_INDEX_KEY]: tidy});
  return tidy;
}

/**
 * Takes out of the index what it lists that is no context (isContext), keeps it in the backup under `later`, for 14
 * days from now, and reports it. A version before this rule stored every value of contexts.v1 as a context. Their keys
 * go with the tidying. Returns the index as it is stored then.
 * @param {ContextIndex} index
 * @param {Record<string, SavedContext>} items
 * @returns {Promise<ContextIndex>}
 */
async function unlistNoContexts(index, items) {
  const odd = index.ids.filter(id => Object.hasOwn(items, id) && !isContext(items[id]));
  if (!odd.length) return index;
  const later = odd.filter(id => items[id] !== undefined && items[id] !== null).map(id => ({[id]: items[id]}));
  /** @type {ContextsBackup | undefined} */
  const backup = later.length ? (await browser.storage.local.get(CONTEXTS_BACKUP_KEY))[CONTEXTS_BACKUP_KEY] : undefined;
  const sound = {
    ...index,
    ids: index.ids.filter(id => !odd.includes(id)),
    removed: [...new Set([...(index.removed ?? []), ...odd])],
    ...(later.length && {backupAt: Date.now()}),
  };
  await browser.storage.local.set({
    ...(later.length && {[CONTEXTS_BACKUP_KEY]: {...backup, later: [...(backup?.later ?? []), ...later]}}),
    [CONTEXT_INDEX_KEY]: sound,
  });
  reportFailure("start: read the saved contexts", new Error(`The index listed values that are no context: ${odd}`));
  return sound;
}

/**
 * Stores the contexts of the index that are not as the store keeps them (isSound) as it does (keptOf), each under its
 * ID, in one write, and reports it. An earlier build of the store stored every context as it was. If that leaves out
 * something worth keeping, the context as it was goes to the backup under `later`, for 14 days from now. Changes
 * `items` to what is stored then, and returns the index as it is.
 * @param {ContextIndex} index
 * @param {Record<string, SavedContext>} items
 * @returns {Promise<ContextIndex>}
 */
async function repairContexts(index, items) {
  const odd = index.ids.filter(id => Object.hasOwn(items, id) && !isSound(items[id]));
  if (!odd.length) return index;
  const freeName = freeNames(Object.values(items).flatMap(item => (typeof item.name === "string" ? [item.name] : [])));
  const values = {};
  const later = [];
  for (const id of odd) {
    const {kept, isCut} = keptOf(items[id]);
    values[contextKey(id)] = typeof kept.name === "string" ? kept : {...kept, name: freeName(namelessName())};
    if (isCut) later.push({[id]: items[id]});
  }
  /** @type {ContextsBackup | undefined} */
  const backup = later.length ? (await browser.storage.local.get(CONTEXTS_BACKUP_KEY))[CONTEXTS_BACKUP_KEY] : undefined;
  const sound = later.length ? {...index, backupAt: Date.now()} : index;
  await browser.storage.local.set({
    ...values,
    ...(later.length && {
      [CONTEXTS_BACKUP_KEY]: {...backup, later: [...(backup?.later ?? []), ...later]},
      [CONTEXT_INDEX_KEY]: sound,
    }),
  });
  for (const id of odd) items[id] = values[contextKey(id)];
  reportFailure("start: read the saved contexts", new Error(`${NOT_SOUND}: ${odd}`));
  return sound;
}

/**
 * Lists again the contexts whose keys the index lists as removed and that are still stored, when an ID of the index has
 * no value. That ID can be the copy of such a context, which the start made when it found the context archived by an
 * earlier version, and which the browser did not store: then the key holds all that is left of what the user wrote,
 * and the tidying would remove it. Back in the index, the context is met again by the move, which makes the copy again,
 * and is read by the start. One that the archive has under its ID, and the same, is archived and stays out. Returns the
 * index as it is stored then.
 * @param {ContextIndex} index
 * @returns {Promise<ContextIndex>}
 */
async function relistLeftContexts(index) {
  const removed = (index.removed ?? []).filter(id => !index.ids.includes(id));
  if (!removed.length) return index;
  const stored = await readStoredContexts([...index.ids, ...removed]);
  if (index.ids.every(id => Object.hasOwn(stored, id))) return index;
  /** @type {Record<string, SavedContext>} */
  const archived = (await browser.storage.local.get(ARCHIVE_KEY))[ARCHIVE_KEY] ?? {};
  // Whatever the archive has under the ID: only the same context, but for when it was archived, counts.
  const isArchived = id =>
    Object.hasOwn(archived, id) && sameContent(stored[id], {...archived[id], archivedAt: undefined});
  // `stored` has no prototype, so a key without a value is no context.
  const back = removed.filter(id => isContext(stored[id]) && !isArchived(id));
  if (!back.length) return index;
  const {removed: _, ...rest} = index;
  const left = removed.filter(id => !back.includes(id));
  const listed = {...rest, ids: [...index.ids, ...back], ...(left.length && {removed: left})};
  await browser.storage.local.set({[CONTEXT_INDEX_KEY]: listed});
  reportFailure("start: read the saved contexts", new Error(`Contexts that were removed are listed again: ${back}`));
  return listed;
}

/** Reads the contexts into memory, after moving what an earlier version stored. @returns {Promise<void>} */
async function loadContexts() {
  const start = await browser.storage.local.get([CONTEXT_INDEX_KEY, OLD_CONTEXTS_KEY]);
  const hasOld = Object.hasOwn(start, OLD_CONTEXTS_KEY);
  /** @type {ContextIndex | undefined} */
  let index = start[CONTEXT_INDEX_KEY];
  // Before anything is written: a later version can store what this one would damage.
  if (index !== undefined && index?.schema !== CONTEXT_SCHEMA) throw contextTreeError("contextsNewer");
  // Before the move, which drops an ID without a value, and before the tidying, which removes the keys.
  if (index) index = await relistLeftContexts(index);
  if (hasOld) index = await moveOldContexts(index, start[OLD_CONTEXTS_KEY]);
  index ??= {schema: CONTEXT_SCHEMA, ids: []};
  const items = await readStoredContexts(index.ids);
  const missing = index.ids.filter(id => !Object.hasOwn(items, id));
  if (hasOld) {
    // Only when the browser gives back every context of the new layout.
    if (missing.length) throw new Error(`The browser stored no value for ${missing.length} of the moved contexts.`);
    await browser.storage.local.remove(OLD_CONTEXTS_KEY);
  } else if (missing.length) {
    reportFailure("start: read the saved contexts", new Error(`The index lists contexts without a value: ${missing}`));
  }
  // After the old key is gone: until then the store refuses to work, and the move would keep the value a second time.
  const sound = await unlistNoContexts(index, items);
  if (sound !== index) for (const id of Object.keys(items)) if (!sound.ids.includes(id)) delete items[id];
  index = await repairContexts(sound, items);
  // What is left can wait for the next start.
  index = await tidyContextIndex(index).catch(error => {
    reportFailure("start: tidy the index of the saved contexts", error);
    return index;
  });
  for (const context of Object.values(items)) frozenContext(context);
  storedContexts = Object.freeze(items);
  contextIndex = index;
  leftContextKeys = new Set(index.removed);
}

/**
 * Resolves once the contexts are in memory. A start that failed is tried again by whoever asks after CONTEXTS_RETRY_MS;
 * until then, and for whoever waited for it, it fails with an error that the pages have words for. The browser's own
 * error is reported once, and again only when a later try fails in another way: whatever fails with the error for the
 * pages is not reported (reportFailure in errors.js).
 * @returns {Promise<void>}
 */
function contextsLoaded() {
  if (contextsFailure && Math.abs(Date.now() - contextsFailure.at) < CONTEXTS_RETRY_MS) {
    return Promise.reject(contextsFailure.error);
  }
  contextsLoading ??= loadContexts().then(
    () => {
      contextsFailure = undefined;
    },
    cause => {
      contextsLoading = undefined;
      const isRefused = cause?.code === "contextsNewer";
      const isKnown = String(cause) === String(contextsFailure?.error.cause);
      if (!isRefused && !isKnown) reportFailure("start: read the saved contexts", cause);
      const error = isRefused ? cause : Object.assign(contextTreeError("contextsNotRead"), {cause});
      contextsFailure = {error, at: Date.now()};
      throw error;
    },
  );
  return contextsLoading;
}

/**
 * The saved contexts, ID -> context, as they are once every write that has started is done. Frozen: see above.
 * @returns {Promise<Record<string, SavedContext>>}
 */
async function contexts() {
  await contextsLoaded();
  await contextWrites;
  return storedContexts;
}

/**
 * The saved contexts as `items`, or the `refusal` while they can't be read: for work on open tabs, which goes on
 * without them. With the refusal nothing is known about any context: not what it has saved, and not that a window has
 * none. So such work saves, compares and changes nothing of a context, also when the contexts are read before it ends.
 * @returns {Promise<{items: Record<string, SavedContext>, refusal?: undefined} | {items: null, refusal: Error}>}
 */
async function contextsIfRead() {
  try {
    return {items: await contexts()};
  } catch (error) {
    if (!isContextsRefusal(error)) throw error;
    return {items: null, refusal: error};
  }
}

/**
 * Throws unless the store saves the value as a context, as it is.
 * @param {SavedContext} context
 */
function checkStorable(context) {
  if (typeof context?.id !== "string" || !context.id) throw new TypeError("A saved context needs an ID.");
  // The next start would take it out of the index.
  if (!isContext(context)) throw new TypeError("A saved context needs a list of tabs.");
  // The next start would store it otherwise (repairContexts).
  if (typeof context.name !== "string") throw new TypeError("A saved context needs a name.");
  if (!hasTree(context)) throw new TypeError("A saved tab is an object.");
}

/**
 * The index without its backup once that is 14 days old, after removing it. Costs a comparison until then.
 * @param {ContextIndex} index
 * @returns {Promise<ContextIndex>}
 */
async function withoutOldBackup(index) {
  const {since, isOld} = backupAge(index.backupAt);
  if (since === index.backupAt && !isOld) return index;
  if (!isOld) return {...index, backupAt: since};
  const {backupAt: _, ...rest} = index;
  return browser.storage.local.remove(CONTEXTS_BACKUP_KEY).then(
    () => rest,
    error => {
      reportFailure("storeContexts: remove the old backup", error);
      return index;
    },
  );
}

/**
 * Stores the `saved` contexts, new ones after those that are there, and forgets those with the `removed` IDs. `others`
 * holds other keys of storage.local that change in the same write.
 * @param {ContextsChange} change
 * @returns {Promise<void>}
 */
function storeContexts({saved = [], removed = [], others = {}}) {
  const work = contextWrites.then(async () => {
    await contextsLoaded();
    const next = ownById(storedContexts);
    const values = {...others};
    const left = new Set(leftContextKeys);
    for (const context of saved) {
      checkStorable(context);
      const stored = frozenContext(structuredClone(settledContext(context)));
      // As a key of its own, also for an ID such as "__proto__", which an assignment would not store as one.
      Object.defineProperty(next, stored.id, {value: stored, enumerable: true, writable: true, configurable: true});
      values[contextKey(stored.id)] = stored;
      left.delete(stored.id);
    }
    const leaving = removed.filter(id => Object.hasOwn(next, id));
    for (const id of leaving) {
      delete next[id];
      left.add(id);
    }
    // The digests of the old value go too: the store works only once the old key is gone.
    const {removed: _removed, moved: _moved, kept: _kept, ...rest} = await withoutOldBackup(contextIndex);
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
      error => reportFailure("storeContexts: remove the keys of removed contexts", error),
    );
  });
  contextWrites = work.catch(() => {});
  return work;
}

/** Saves one context, with the name of its current window. @param {SavedContext} context @returns {Promise<void>} */
async function saveContext(context) {
  await storeContexts({saved: [withWindow(context)]});
}

void contextsLoaded().catch(() => {});
