"use strict";

// The file with all contexts: how a stored context is written there, and how a file is read. Users read about the format
// in docs/src/content/docs/reference/contexts-file.mdx. Reads and writes no browser state. Settings uses only the limits.
//
// The format can grow: a reader ignores fields that it doesn't know, so a new optional field needs no new version. The
// version goes up only when an older Context Tree would misread the file, and every later one has to read all versions
// (tests/fixtures).
//
// A file is untrusted, also when it looks like ours. What is read is built anew from known fields that match the schema.
// IDs in a file only connect its own tabs, groups and containers: whatever is loaded gets new ones (contexts-file-store.js).

const CONTEXTS_FILE = Object.freeze({
  format: "context-tree-contexts",
  version: 1,
  maxBytes: 50 * 1024 * 1024,
  maxContexts: 5000,
  maxTabs: 50000,
  // Walks down a tree call themselves once for each level. No tree that someone made is this deep.
  maxLevels: 1000,
  // A file longer than this is written without line breaks and spaces, which leaves room up to the limit: whatever was
  // loaded can be saved and loaded again.
  readableBytes: 40 * 1024 * 1024,
  // Each object and list takes memory, also one that no version of the format has.
  maxNesting: 100,
  maxObjects: 1000000,
  // How many missing containers one click can create.
  maxNewContainers: 100,
  // How many of the entries that can't be loaded are listed.
  maxProblems: 100,
});

const FILE_ID = {type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER};
const FILE_TEXT = {type: "string", maxLength: 10000};
const FILE_TIME = {
  type: "string",
  maxLength: 40,
  pattern: "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d+)?(Z|[+-]\\d\\d:\\d\\d)$",
};
const CONTEXTS_FILE_SCHEMA = {
  $defs: {
    File: {
      type: "object",
      required: ["contexts"],
      properties: {
        contexts: {type: "array"},
        archive: {type: "array"},
        containers: {type: "array"},
      },
    },
    Container: {
      type: "object",
      required: ["id", "name", "color", "icon"],
      properties: {
        id: FILE_ID,
        name: {type: "string", minLength: 1, maxLength: 1000},
        color: {type: "string", minLength: 1, maxLength: 100},
        icon: {type: "string", minLength: 1, maxLength: 100},
      },
    },
    // Its tabs and groups are checked one by one, so that one with an error does not take the others along.
    Context: {
      type: "object",
      required: ["name", "tabs"],
      properties: {
        name: {type: "string", minLength: 1, maxLength: 1000},
        note: FILE_TEXT,
        savedAt: FILE_TIME,
        lastUsedAt: FILE_TIME,
        archivedAt: FILE_TIME,
        groups: {type: "array"},
        tabs: {type: "array"},
      },
    },
    Group: {
      type: "object",
      required: ["id"],
      properties: {
        id: FILE_ID,
        name: FILE_TEXT,
        color: {type: "string", maxLength: 100},
        collapsed: {type: "boolean"},
        note: FILE_TEXT,
      },
    },
    Tab: {
      type: "object",
      required: ["id", "url"],
      properties: {
        id: FILE_ID,
        parent: FILE_ID,
        title: FILE_TEXT,
        name: FILE_TEXT,
        url: {type: "string", maxLength: 2000000},
        note: FILE_TEXT,
        pinned: {type: "boolean"},
        collapsed: {type: "boolean"},
        selected: {type: "boolean"},
        group: FILE_ID,
        container: FILE_ID,
        openedAt: FILE_TIME,
        lastViewedAt: FILE_TIME,
        savedPage: {type: "boolean"},
      },
    },
  },
};

// Lets everything else run after each 30 ms of work: the extension's pages share one thread with the background.
function pacer() {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < 30) return;
    await new Promise(resolve => setTimeout(resolve));
    since = performance.now();
  };
}

// The object without the fields that say nothing.
function withoutEmpty(fields) {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== false),
  );
}

// ---------- Writing ----------
function fileTime(time) {
  const date = new Date(time ?? Number.NaN);
  return date.getTime() > 0 && date.getFullYear() < 9999 ? date.toISOString() : undefined;
}

// A page of Context Tree has another address in each browser profile. In the file it is context-tree:/PAGE.
function fileUrl(url) {
  if (!URL.canParse(url ?? "")) return url ?? "";
  const root = browser.runtime.getURL("");
  const address = ownPageUrl(url);
  return address.startsWith(root) ? `context-tree:/${address.slice(root.length)}` : url;
}

// Whether a saved tab is blank, or has no address as in Chrome, only because its site had not answered. `waiting` has the
// IDs of tabs that wait now. Such a tab is not written, as an empty tab in its place would look right.
function lacksAddress(node, waiting) {
  if (!node.url) return true;
  return BLANK_URL.test(node.url) && (waiting.has(node.id) || ADDRESS_TITLE.test(savedPageTitle(node) ?? ""));
}

// A stored context as it is in the file. `containerIds` has the file's ID of each container.
function fileContext(saved, containerIds, {lastUsedAt, waiting = new Set()} = {}) {
  const lost = new Set(saved.tabs.flatMap(node => (lacksAddress(node, waiting) ? [node.id] : [])));
  const context = lost.size ? {...saved, tabs: pruneTree(saved.tabs, id => !lost.has(id))} : saved;
  const groups = groupsOf(context.tabs, context.groups);
  const groupIds = new Map(groups.map((group, index) => [group.id, index + 1]));
  const tabIds = new Map(context.tabs.map((node, index) => [node.id, index + 1]));
  return withoutEmpty({
    name: context.name,
    note: context.note || undefined,
    savedAt: fileTime(context.savedAt),
    lastUsedAt: fileTime(lastUsedAt),
    archivedAt: fileTime(context.archivedAt),
    groups: groups.length
      ? groups.map(({title, color, collapsed, note}, index) =>
          withoutEmpty({id: index + 1, name: title ?? "", color, collapsed, note: note || undefined}),
        )
      : undefined,
    tabs: context.tabs.map((node, index) =>
      withoutEmpty({
        id: index + 1,
        parent: tabIds.get(node.parentId),
        title: savedPageTitle(node) ?? undefined,
        name: node.label || undefined,
        url: fileUrl(node.url),
        note: node.note || undefined,
        pinned: node.pinned,
        collapsed: node.folded,
        selected: node.active,
        group: groupIds.get(node.groupId),
        container: containerIds.get(node.cookieStoreId),
        openedAt: fileTime(node.openedAt),
        lastViewedAt: fileTime(node.lastUsedAt),
        savedPage: node.elsewhere,
      }),
    ),
  });
}

const containerKey = ({name, color, icon}) => JSON.stringify([name, color, icon]);

// Everything for the file. `containers` are the browser's. Two that look the same are both in it, also when only one of
// them has tabs: their order then tells which is which.
async function buildContextsFile({contexts: items, archived, usage, containers, waiting, version}) {
  const pause = pacer();
  const all = [...items, ...archived];
  const used = new Set(all.flatMap(({tabs}) => tabs.map(node => node.cookieStoreId)));
  const keys = new Set(containers.filter(({cookieStoreId}) => used.has(cookieStoreId)).map(containerKey));
  const listed = containers.filter(container => keys.has(containerKey(container)));
  const containerIds = new Map(listed.map(({cookieStoreId}, index) => [cookieStoreId, index + 1]));
  const write = async list => {
    const written = [];
    for (const context of list) {
      written.push(fileContext(context, containerIds, {lastUsedAt: usage[context.id], waiting}));
      await pause();
    }
    return written;
  };
  // Not in the order of the storage, which can differ after loading.
  const byName = (a, b) => a.name.localeCompare(b.name, "en") || (a.name < b.name ? -1 : 1);
  return {
    format: CONTEXTS_FILE.format,
    version: CONTEXTS_FILE.version,
    savedAt: new Date().toISOString(),
    savedBy: `Context Tree ${version}`,
    containers: listed.map(({name, color, icon}, index) => ({id: index + 1, name, color, icon})),
    contexts: await write([...items].sort(byName)),
    archive: await write([...archived].sort((a, b) => b.archivedAt - a.archivedAt || byName(a, b))),
  };
}

// ---------- Reading ----------
function readTime(text) {
  const time = Date.parse(text ?? "");
  return time > 0 ? time : null;
}

// The address that a tab from the file gets, or null when it can't be loaded. A page that the browser doesn't let add-ons
// open is kept, as in every saved context: it opens as a "Saved page".
function readUrl(url) {
  const root = browser.runtime.getURL("");
  const own = /^context-tree:\/*(.*)$/is.exec(url);
  if (own) {
    const address = root + own[1];
    return URL.canParse(address) && canReopen(address) ? ownPageUrl(address) : null;
  }
  // An address that would run a script is none that a tab can have.
  if (!URL.canParse(url) || new URL(url).protocol === "javascript:") return null;
  // A tab whose "Saved page" would have too long an address would keep its whole context from opening.
  if (!URL.canParse(openableUrl({url}))) return null;
  // Firefox opens only this spelling, and only this one is recognized as a page of another add-on.
  return isOtherAddonPage(new URL(url).href) ? new URL(url).href : ownPageUrl(url);
}

// Whether the text has more in it, or deeper, than any file with contexts. JSON.parse can need gigabytes for that.
function isOverfull(text) {
  let depth = 0;
  let objects = 0;
  let inText = false;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (inText) {
      if (code === 92) index++;
      else if (code === 34) inText = false;
    } else if (code === 34) inText = true;
    else if (code === 91 || code === 123) {
      if (++depth > CONTEXTS_FILE.maxNesting || ++objects > CONTEXTS_FILE.maxObjects) return true;
    } else if (code === 93 || code === 125) depth--;
  }
  return false;
}

// The file as an object, checked as a whole. Throws an error that says what is wrong with it.
function parseContextsFile(text) {
  invariant(typeof text === "string", "fileNotContexts");
  invariant(text.length <= CONTEXTS_FILE.maxBytes, "fileTooLarge");
  let file;
  try {
    if (isOverfull(text)) throw new Error("Overfull");
    file = JSON.parse(text.replace(/^\ufeff/, ""));
  } catch {
    const isOurs = text.slice(0, 1000).includes(`"${CONTEXTS_FILE.format}"`);
    invariant(!isOurs, "fileDamaged");
    throw contextTreeError("fileNotContexts");
  }
  invariant(file?.format === CONTEXTS_FILE.format, "fileNotContexts");
  invariant(Number.isInteger(file.version) && file.version >= 1, "fileDamaged");
  invariant(file.version <= CONTEXTS_FILE.version, "fileTooNew");
  invariant(!SchemaCheck.errors(CONTEXTS_FILE_SCHEMA, "File", file).length, "fileDamaged");
  const {contexts: items, archive = [], containers = []} = file;
  const all = [...items, ...archive];
  const tabs = all.reduce((sum, context) => sum + (Array.isArray(context?.tabs) ? context.tabs.length : 0), 0);
  invariant(
    all.length <= CONTEXTS_FILE.maxContexts &&
      containers.length <= CONTEXTS_FILE.maxContexts &&
      tabs <= CONTEXTS_FILE.maxTabs,
    "fileTooLarge",
  );
  return {savedAt: readTime(file.savedAt), contexts: items, archive, containers};
}

// Reads the contexts of the file one by one. Returns {savedAt, containers, contexts, archive, problems}, with the contexts
// as readContext returns them.
async function readContextsFile(file) {
  const pause = pacer();
  const problems = {count: 0, list: []};
  const note = problem => {
    problems.count++;
    if (problems.list.length < CONTEXTS_FILE.maxProblems) problems.list.push(problem);
  };
  const containers = [];
  const containerIds = new Set();
  for (const container of file.containers) {
    const isRight = !SchemaCheck.errors(CONTEXTS_FILE_SCHEMA, "Container", container).length;
    if (!isRight || containerIds.has(container.id)) {
      note({kind: "container"});
      continue;
    }
    containerIds.add(container.id);
    const {id, name, color, icon} = container;
    containers.push({id, name, color, icon});
  }
  const read = async list => {
    const contexts = [];
    for (const raw of list) {
      const context = await readContext(raw, containerIds, note, pause);
      if (context) contexts.push(context);
      await pause();
    }
    return contexts;
  };
  const contexts = await read(file.contexts);
  return {
    savedAt: file.savedAt,

    containers,
    contexts,
    archive: await read(file.archive),
    problems,
  };
}

// The name as the user could have given it, or "" when nothing of it shows.
function readName(name) {
  const plain = cutText(withoutHiddenText(name).trim(), 80).trim();
  return nameKey(plain) ? plain : "";
}

const problemText = text => (typeof text === "string" ? cutText(text, 200) : "");

// One context of the file, or null. Its tabs have the names of stored ones, but still the numbers of the file as IDs.
async function readContext(raw, containerIds, note, pause) {
  const name = typeof raw?.name === "string" ? readName(raw.name) : "";
  if (!name || SchemaCheck.errors(CONTEXTS_FILE_SCHEMA, "Context", raw).length) {
    note({kind: "context", context: nameKey(problemText(raw?.name)) && problemText(raw.name)});
    return null;
  }
  const groups = readGroups(raw.groups ?? [], () => note({kind: "group", context: name}));
  const nodes = new Map();
  const failed = new Set();
  for (const tab of raw.tabs) {
    const fail = kind => note({kind, title: problemText(tab?.name || tab?.title || tab?.url), context: name});
    const errors = SchemaCheck.errors(CONTEXTS_FILE_SCHEMA, "Tab", tab);
    const id = tab?.id;
    if (nodes.has(id) || errors.some(({path}) => path === "" || path === "/id")) {
      fail("damaged");
      continue;
    }
    const url = errors.length ? null : readUrl(tab.url);
    if (url === null) {
      fail(!errors.length ? "address" : errors.every(({keyword}) => keyword === "maxLength") ? "long" : "damaged");
      failed.add(id);
      // Its child tabs go where they would if it was closed.
      nodes.set(id, {id, parentId: Number.isInteger(tab.parent) ? tab.parent : null});
    } else {
      nodes.set(id, readTab(tab, url, groups, containerIds));
    }
    await pause();
  }
  const tabs = settledFileTree([...nodes.values()], failed);
  const lastUsedAt = readTime(raw.lastUsedAt);
  const archivedAt = readTime(raw.archivedAt);
  return {
    name,
    note: raw.note ?? "",
    savedAt: readTime(raw.savedAt),
    ...(lastUsedAt && {lastUsedAt}),
    ...(archivedAt && {archivedAt}),
    groups: groupsOf(tabs, [...groups.values()]),
    tabs,
  };
}

function readGroups(list, fail) {
  const groups = new Map();
  for (const group of list) {
    if (SchemaCheck.errors(CONTEXTS_FILE_SCHEMA, "Group", group).length || groups.has(group.id)) {
      fail();
      continue;
    }
    // A later Firefox can have more colors.
    const color = GROUP_COLORS.has(group.color) ? group.color : "grey";
    groups.set(group.id, groupRecord({id: group.id, title: group.name, color, collapsed: group.collapsed}, group.note));
  }
  return groups;
}

function readTab(tab, url, groups, containerIds) {
  const label = tab.name || null;
  const pageTitle = tab.title || null;
  return {
    id: tab.id,
    parentId: tab.parent ?? null,
    title: label ?? pageTitle ?? url,
    label,
    pageTitle,
    url,
    note: tab.note ?? "",
    pinned: tab.pinned === true,
    folded: tab.collapsed === true,
    active: tab.selected === true,
    openedAt: readTime(tab.openedAt),
    lastUsedAt: readTime(tab.lastViewedAt),
    container: containerIds.has(tab.container) ? tab.container : null,
    ...(tab.savedPage === true && isOtherAddonPage(url) && {elsewhere: true}),
    ...(tab.pinned !== true && groups.has(tab.group) && {groupId: tab.group}),
  };
}

// A tree that Firefox can show, from nodes that can say anything: without the tabs that `failed`, without loops and very
// deep branches, with pinned tabs first and only under pinned ones, and each group in one piece with trees of its own. A
// tree that is right already stays as it is.
function settledFileTree(nodes, failed) {
  const known = new Set(nodes.map(({id}) => id));
  const isParent = ({id, parentId}) => known.has(parentId) && parentId !== id;
  const linked = nodes.map(node => (isParent(node) ? node : {...node, parentId: null}));
  const tree = flattened(pruneTree(linked, id => !failed.has(id)));
  const byId = new Map(tree.map(node => [node.id, node]));
  const fits = (node, parent) => parent.groupId === node.groupId && (parent.pinned || !node.pinned);
  const settled = tree.map(node => {
    let parent = byId.get(node.parentId);
    while (parent && !fits(node, parent)) parent = byId.get(parent.parentId);
    return {...node, parentId: parent?.id ?? null};
  });
  const strip = [...settled.filter(node => node.pinned), ...settled.filter(node => !node.pinned)];
  const whole = [...Map.groupBy(strip, node => node.groupId ?? node).values()].flat();
  const activeId = whole.find(node => node.active)?.id;
  return settlePinned(whole.map(node => ({...node, active: node.id === activeId})));
}

// The tree with at most `maxLevels` levels. Deeper tabs go beside their parents. It has no loops.
function flattened(tree) {
  const byId = new Map(tree.map(node => [node.id, node]));
  const levels = new Map();
  const parents = new Map();
  for (const node of tree) {
    const path = [];
    for (let at = node; at && !levels.has(at.id); at = byId.get(at.parentId)) path.push(at);
    for (const {id, parentId} of path.reverse()) {
      const isTooDeep = levels.get(parentId) === CONTEXTS_FILE.maxLevels;
      const parent = isTooDeep ? parents.get(parentId) : parentId;
      parents.set(id, parent);
      levels.set(id, (levels.get(parent) ?? 0) + 1);
    }
  }
  return tree.map(node => ({...node, parentId: parents.get(node.id)}));
}

// What tells whether two contexts are the same to the user: everything but the name, the times, and which tab is
// selected, which change with every look at a tab. Tabs of Settings don't count, as the palette opens one in the window to
// save or load a file. `containers` are the ones that the IDs in its tabs mean. Any other ID counts as no container.
function contextFingerprint({note, groups, tabs: all}, containers) {
  const settings = browser.runtime.getURL("options.html");
  const own = new Set(
    all.flatMap(node => (node.url.startsWith(settings) && !node.label && !node.note ? [node.id] : [])),
  );
  const tabs = own.size ? pruneTree(all, id => !own.has(id)) : all;
  const tabPlaces = new Map(tabs.map(({id}, index) => [id, index]));
  const groupPlaces = new Map(groups.map(({id}, index) => [id, index]));
  const keys = new Map(containers.map(container => [container.id, containerKey(container)]));
  return JSON.stringify([
    note,
    groups.map(({title, color, collapsed, note: text}) => [title, color, collapsed, text]),
    tabs.map(node => [
      tabPlaces.get(node.parentId) ?? null,
      node.url,
      node.label,
      node.pageTitle,
      node.note,
      node.pinned,
      node.folded,
      groupPlaces.get(node.groupId) ?? null,
      keys.get(node.container) ?? null,
    ]),
  ]);
}
