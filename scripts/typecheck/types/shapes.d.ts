// The data shapes that cross files. They say what the scripts in extension/ rely on, and no more: a field that no
// annotated function reads may be missing here. docs/src/content/docs/reference/internal-api.mdx describes the
// methods that carry them, and GLOSSARY.md the words.

/** When the user last changed a tab's name, note and folding (edit-times.js). */
interface EditTimes {
  label?: number;
  note?: number;
  folded?: number;
}

/**
 * The stable ID of a tab, which Context Tree gives it and which it keeps when Firefox reopens it and when its context is
 * parked: a UUID as a rule. A row of `tree.get` has it as `id`. A row of `palette.tabs`, a copy of `tab.copies` and the
 * parameters of the methods have it as `tabId`, the name that a row of `tree.get` uses for Firefox's ID.
 *
 * The mark is only for the type check: a text is no stable ID by itself, and Firefox's ID never is one. Where a script
 * reads one from the page, such as from `dataset`, a cast in JSDoc says so. A new `crypto.randomUUID()` passes for one
 * (dom.d.ts).
 */
type StableTabId = string & {readonly __id: "stable"};

/**
 * Firefox's ID of an open tab (`tabs.Tab.id`), which it gives anew in each session. A row of `tree.get` has it as `tabId`,
 * and so do `tab.open` and, without `latest`, `tab.closed.restore` in their results, and the broadcast `tabNodeChanged`.
 */
type NativeTabId = number & {readonly __id: "Firefox"};

/** What a tab stores about itself as its session value (tab-node-store.js): the metadata of its Tab node. */
interface TabNode {
  /** The stable ID, which a tab keeps when Firefox reopens it. Never the native tab ID. */
  id: StableTabId;
  parentId?: StableTabId | null;
  folded?: boolean;
  /** The name the user gave the tab, or null. */
  label?: string | null;
  note?: string;
  openedAt?: number | null;
  lastUsedAt?: number | null;
  editedAt?: EditTimes;
}

/** What tabs of every kind have besides their node: a row of `tree.get` and a tab that a context saved. */
interface TreeNodeFields extends TabNode {
  /** What a row shows: the name, else the page title, else the address. */
  title?: string;
  /** The page's own title, or null while it is unknown. */
  pageTitle?: string | null;
  url?: string;
  pinned?: boolean;
  active?: boolean;
  cookieStoreId?: string;
  /** Firefox's ID of the tab's group while its window is open; in a saved context, the `id` of one of its `groups`. */
  groupId?: number;
  /** Firefox's ID of the tab's split view. */
  splitId?: number;
  /** A placeholder page stands for a page of another add-on. */
  elsewhere?: boolean;
  /** The page did not load, and the title is an earlier one. */
  failed?: boolean;
}

/**
 * A row of `tree.get`: an open tab with its node (windowTree in background.js). Here `id` is the stable ID and `tabId` is
 * Firefox's, unlike in a row of `palette.tabs` and in the parameters of the methods, where `tabId` is the stable ID.
 */
interface TreeTab extends TreeNodeFields {
  /** The native tab ID, which Firefox gives anew in each session. */
  tabId: NativeTabId;
  /** The parent that the tree shows, which is open, or null at the top level. */
  parentId: StableTabId | null;
  title: string;
  pageTitle: string | null;
  url: string;
  pinned: boolean;
  active: boolean;
  cookieStoreId: string;
}

/** A row of `tree.get` with `appearance: true`: also what the tab looks like, which the sidebar shows. */
interface ShownTreeTab extends TreeTab {
  favIconUrl: string | null;
  discarded: boolean;
  muted: boolean;
  audible: boolean;
  /** The tab shows a group page (group.html), as Sidebery imports have them. */
  group: boolean;
  /** The tab is new and on its first page, so it can be a copy of another one (tab-copies.js). Never false. */
  newPage?: true;
}

/**
 * A row that the sidebar's tree shows, in display order, for the keyboard (`treeItems` in sidebar.js, tree-nav.js): a
 * tab, with its stable ID, or a tab group, with the ID of its row (groupRowId in group-actions.js).
 */
interface TreeItem {
  id: string;
  /** 1 at the top. */
  level: number;
  /** It has rows below it. */
  expandable: boolean;
  expanded: boolean;
  /** What type-ahead finds it by. */
  label: string;
  pinned: boolean;
}

/** A tab as a context saved it. It has a `tabId` only in a tree that mixes open and saved tabs. */
interface SavedTab extends TreeNodeFields {
  tabId?: NativeTabId;
  /** Only an auto-save has saved the tab (auto-save.js). */
  autoSaved?: boolean;
  /** Of a page that changed since its tab was first saved: the window's ID and the time, as one text (newer-pages.js). */
  pageFrom?: string;
}

/** A tab group as a context saves it and as `tree.get` lists it (groupRecord in tab-groups.js). */
interface GroupRecord {
  id: number;
  title: string;
  color: browser.tabGroups.Color;
  collapsed: boolean;
  note: string;
  /** In a saved context: when the user last named the group, in milliseconds (withGroupTimes in tab-groups.js). */
  titledAt?: number;
}

/**
 * A context as the context store has it under `context.v1.<id>` (context-store.js). An archived one has `archivedAt`.
 * The store keeps none without a `name` that is text, and none with a tab that is no object (`isSound`).
 */
interface SavedContext {
  id: string;
  name: string;
  note?: string;
  /** ISO 8601. A context that was loaded from a file without a time has none (contexts-file-store.js). */
  savedAt?: string;
  /** When it was archived, in milliseconds (archiveContext in archive.js). */
  archivedAt?: number;
  tabs: SavedTab[];
  groups?: GroupRecord[];
  /**
   * The window that the context was last saved from (withWindow in auto-save.js). `timesSince` is missing in what an
   * earlier version saved (timesSince in edit-times.js).
   */
  window?: {name: string; earlier?: string[]; savedAt: string; timesSince?: number};
}

/** What a save decided about a window of a context (compareWindow and followWindow in auto-save.js). */
interface SavedWindow {
  contextId: string;
  /** The window is the one that its context was last opened or saved in. */
  isCurrent: boolean;
  /** The last of `names`. */
  name?: string;
  /** The window's names (NAMES_KEY in auto-save.js), at most two. */
  names: string[];
  /** The names that the context's window had before. */
  earlier: string[];
  /** It counts as an older window until its pages are known. */
  isUndecided?: boolean;
}

/** The saved tabs that the user closed in a window or dragged out of it (closedByUser in auto-save.js). */
interface UserClosedTabs {
  /** Stable ID -> when it closed, the latest close last. */
  times: Map<StableTabId, number>;
  /** The window has such a list, so it can be relied on. */
  isKept: boolean;
  /** A write of the list is waiting to know whether the window has a context. */
  isWriting?: boolean;
}

/** What a context had when closing a branch emptied it (EMPTIED_CONTEXTS_KEY in returned-windows.js). */
interface EmptiedContext {
  contextId: string;
  /** Stable IDs of the tabs that its window had. */
  branch: StableTabId[];
  /** Stable IDs of those of `tabs` that were open in another window of the context. */
  others: StableTabId[];
  tabs: SavedTab[];
  groups: GroupRecord[];
}

/** A window that waits for its tabs to come back (waitForWindow in returned-windows.js). */
interface ReturningWindow {
  contextId: string;
  /** The context's saved tabs are this window's. */
  owner: boolean;
  /** False while the window shows no page yet. */
  waiting: boolean;
  /** The wait is over, and the next save is the last one. */
  ended: boolean;
  /** Stable IDs of the tabs that the user closed since. */
  closed: Set<StableTabId>;
  /** Stable IDs of the tabs that have been in a tab group since. */
  grouped: Set<StableTabId>;
  /** Stable IDs of saved tabs that are not expected in the window. */
  unopened: Set<StableTabId>;
  /** The record that the next save uses up. */
  emptied: EmptiedContext | null;
  /** When the window was last saved, in milliseconds. */
  savedAt: number;
  /** A save waits for RETURNED_WINDOW_SAVE_MS to pass. */
  retry: boolean;
}

/**
 * What the background knows about one open window (window-records.js, which says what each field holds). A field is
 * undefined until its script notes something.
 */
interface WindowRecord {
  isClosing: boolean;
  isNew: boolean | undefined;
  closedInWindow: Set<StableTabId> | undefined;
  userClosedTabs: Promise<UserClosedTabs> | undefined;
  droppableTabs: Set<StableTabId> | undefined;
  saved: SavedWindow | undefined;
  returning: ReturningWindow | undefined;
  /** The window's `id`, and when it last became its context's current one (ORIGIN_KEY in newer-pages.js). */
  pageOrigin: {id: string; since: number} | undefined;
  isGrouped: boolean;
  /** Group ID -> when the group last got its name (GROUP_TIMES_KEY in tab-groups.js). */
  groupTimes: Promise<Record<string, number>> | undefined;
  lostContainers: number | undefined;
  /** As Firefox's events give it, so a plain number and not a `NativeTabId`. */
  activeTabId: number | undefined;
  /** Firefox was asked to close it and has not, and still does if a page's user chooses to leave (`isGoing`). */
  closePending: boolean;
  /** Native IDs of tabs whose close the browser has stopped waiting for, which can still close (`mayGo`). */
  closingTabs: Set<number> | undefined;
}

/** What `contextIndex.v1` holds: which contexts are saved, and what the store still has to tidy (context-store.js). */
interface ContextIndex {
  /** The version of what is stored. This version knows 1 and refuses an index with any other. */
  schema: number;
  /** The IDs of the saved contexts, in their order. Each has its context under `context.v1.<id>`. */
  ids: string[];
  /** IDs of removed contexts whose keys may still be stored. */
  removed?: string[];
  /** When the backup was made or last got a value under `later`, in milliseconds. Gone once the backup is. */
  backupAt?: number;
  /** The SHA-256 of the value of `contexts.v1` that was moved, as hex, while that key is still there. */
  moved?: string;
  /**
   * The contexts of that value that are not the same as the stored one under their ID, as the store kept them as a
   * copy, under another name or in the backup: ID -> the SHA-256 of the old context with its keys sorted, as hex. Of one
   * that is stored without something worth keeping (`keptOf`), it is that of `{cut: context}`. `of` is the `moved` that
   * they were stored with, and they count only next to it. Gone when `moved` is.
   */
  kept?: {of: string; digests: Record<string, string>};
}

/**
 * What `contextsBackup.v1` holds for 14 days after the move from `contexts.v1`, or after it last got a value under
 * `later`. Nothing reads it.
 */
interface ContextsBackup {
  /**
   * The value of `contexts.v1` when it was first moved: ID -> context, unless it was something else. Not there in a
   * backup that was made only for `later`.
   */
  contexts?: unknown;
  /** The archive from before the move, if the move repaired a tree in it. */
  archived?: Record<string, SavedContext>;
  /**
   * What a later `contexts.v1` held that is no context: such a whole value, or {ID: value}. And, as {ID: value}, what
   * the index listed that is no context. A context that is stored without something worth keeping (`keptOf`: a tab that
   * is no tab, a name that is no text) is here as it was, as {ID: context}, from a later `contexts.v1` or from the index.
   */
  later?: unknown[];
}

/** What one write of the context store changes (storeContexts in context-store.js). */
interface ContextsChange {
  /** Contexts to store: new ones after those that are there. */
  saved?: SavedContext[];
  /** IDs of contexts to forget. */
  removed?: string[];
  /** Other keys of storage.local that change in the same write. */
  others?: Record<string, unknown>;
}

/** An open window that is not private (openWindows in background.js). */
interface OpenWindow {
  id: number;
  focused: boolean;
  /** The context that the window shows, or null for a window without a name. */
  contextId: string | null;
}

/** A saved tab that parking a window would take from its context: `title` is what its row shows, or its address. */
interface LostTab {
  id: StableTabId;
  title: string;
}

/** What parking a window would take from its context (parkingLoss in newer-pages.js). */
interface ParkingLoss {
  /** The saved tabs that the user did not close and that would go. */
  drops: LostTab[];
  /** The saved tabs whose newer pages would be replaced. */
  newerPages: LostTab[];
  /** Other pages can be newer too, and nobody knows. */
  mayReplacePages: boolean;
}

/**
 * What the user agreed to lose when a window is parked, saved or archived (checkParkingLoss in newer-pages.js): the tabs
 * of `drops` and the pages of `replaces`, as `context.list` listed them. With `keeps`, nothing of the context goes.
 */
interface ParkingAgreement {
  drops?: StableTabId[];
  replaces?: StableTabId[];
  keeps?: boolean;
}

/** What archiving an open context with several windows does (archivePlan in auto-save.js). */
interface ArchivePlan extends ParkingLoss {
  /** How many windows show the context. */
  windows: number;
  /** The one that is saved, to which the loss applies. */
  windowId: number;
}

/** A row of `context.list`: a saved context without its tabs, with what the palette shows of it. */
interface ContextRow extends Omit<SavedContext, "tabs" | "note">, ParkingLoss {
  note: string;
  /** How many tabs it has: those of its window when it is open, as its preview lists them, else the saved ones. */
  tabs: number;
  /** Its window, or null when it is parked. Of several windows, the one that asked. */
  windowId: number | null;
  /** The window is older than what is saved, so only its new tabs are saved (isOlderWindow in auto-save.js). */
  older: boolean;
  /** Only for an open context with several windows. */
  archive?: ArchivePlan;
  /** When it was last used, in milliseconds, or 0. */
  lastUsedAt: number;
}

/**
 * A context as a list to pick one from shows it, such as "Move to…" in the sidebar: what `context.list` says of a
 * context without going through its saved tabs or asking what its window would lose.
 */
type ContextChoice = Pick<ContextRow, "id" | "name" | "note" | "tabs" | "windowId" | "lastUsedAt">;

/**
 * A row of `context.list` with `others: "brief"`, as a sidebar shows the contexts. The context of the window that
 * asks has all of a `ContextRow` but `tabs`, as that window shows its tabs itself. Every other context has what a
 * `ContextChoice` has, and nothing else.
 */
interface BriefContextRow
  extends Omit<ContextChoice, "tabs">,
    Partial<Omit<ContextRow, Exclude<keyof ContextChoice, "tabs">>> {}

/** What `capture` in background.js returns: a window's tabs as its context, saved by nobody yet. */
interface Captured {
  /** The context with the window's tabs and groups. */
  snapshot: SavedContext;
  /** Every tab of the window as it was read, also the unused blank one that the snapshot leaves out. */
  browserTabs: TreeTab[];
  summary: SaveSummary;
}

/** What a method that saved a window says about it. */
interface SaveSummary {
  saved: true;
  /** How many tabs the context has now. */
  tabs: number;
}

/**
 * A row of `palette.tabs`: a tab of an open window or of a parked context. Here `tabId` is the stable ID, which a row of
 * `tree.get` has as `id`, and there is no field with Firefox's ID.
 */
interface PaletteTab {
  /** The stable ID. */
  tabId: StableTabId;
  parentId: StableTabId | null;
  /** The name, else the page title, else the address. */
  title: string;
  pageTitle: string | null;
  /** The name the user gave the tab, or null. */
  label: string | null;
  url: string;
  /** A saved tab can lack it. */
  active?: boolean;
  pinned: boolean;
  folded: boolean;
  /** The tab shows a group page (group.html). */
  group: boolean;
  /** Always null for a parked tab. */
  favIconUrl: string | null;
  lastUsedAt?: number | null;
  openedAt?: number | null;
  /** This and the next two are false for a parked tab. */
  discarded: boolean;
  muted: boolean;
  audible: boolean;
  failed?: boolean;
  /** The tab's window, or null for a tab of a parked context. */
  windowId: number | null;
  /** The context of the window, null in a window without a name. */
  contextId: string | null;
  contextName: string | null;
  /**
   * The saved contexts can't be read, so `contextId` and `contextName` are null whatever the window has: it is not
   * known to have no name. Only rows of open tabs come like this.
   */
  contextUnknown?: true;
  groupId?: number;
  splitId?: number;
  cookieStoreId?: string;
  /** Only with `includeNotes`. */
  note?: string;
}

/** A row of `palette.groups`: a tab group, with the `windowId` and `contextId` that its tabs have in `palette.tabs`. */
interface PaletteGroup extends GroupRecord {
  windowId: number | null;
  contextId: string | null;
}

/** A row of `tab.closed.list`: a tab that Firefox can reopen. */
interface ClosedTab {
  sessionId: string;
  title: string;
  url: string | null;
  /** In milliseconds. */
  closedAt: number;
}

/** A row of `tab.overview`: an open tab for the "Your tabs" page (openTabOverview in background.js). */
interface OverviewTab {
  windowId: number;
  url: string;
  title: string;
  failed?: true;
  discarded: boolean;
  openedAt: number | null;
}

/** Another tab with the same page, as `tab.copies` lists it (copiesOf in tab-copies.js). */
interface TabCopy {
  /** The stable ID. */
  tabId: StableTabId;
  /** Its window, or null for a tab of a parked context. */
  windowId: number | null;
  contextId: string | null;
  contextName: string | null;
  parentTitle: string | null;
  lastUsedAt: number | null;
}

/**
 * What brings closed tabs back (closeRecord in undo.js): `tab.close` and `group.close` return it with `record: true`,
 * and `branch.undo` takes it. A page keeps it and gives it back as it is.
 */
interface CloseRecord {
  id: string;
  /** Undo close branch brings it back too. */
  branch: boolean;
  windowId: number;
  contextId: string | null;
  savedAt: string | null;
  /** The whole tree as it was. */
  order: {id: StableTabId; parentId: StableTabId | null; pinned: boolean}[];
  /** The tabs that closed. */
  tabs: SavedTab[];
  links: {id: StableTabId; parentId: StableTabId | null; promotedParent?: StableTabId | null}[];
  groups: GroupRecord[];
  /** Firefox's entries for the closed tabs. */
  sessions: string[];
  windowSession: string | null;
  earlierWindows?: string[];
  emptied: boolean;
  /** The tabs that are back at their places (placeReopenedTabs in undo.js). */
  placed?: StableTabId[];
}

/** Where tabs or a group go in a window: beside a tab or a group, or as a tab's last child or a group's last tab. */
type Placement = "before" | "after" | "inside";

/** Where `tab.move` and `group.move` take tabs: exactly one of the first three. */
interface MoveDestination {
  /** A saved context, open or parked. */
  contextId?: string;
  /** A new context with this name, which opens in a window of its own. */
  newContextName?: string;
  /** An open window, named or not. */
  targetWindowId?: number;
  /** In the destination: the tab that they go beside or under. */
  targetId?: StableTabId;
  /** In the destination: the group that they go beside or into. */
  targetGroupId?: number;
  position?: Placement;
  /** Whether the destination's window comes to the front. Without it, the user's setting decides. */
  follow?: boolean;
}

/** What `tab.move` and `group.move` return. */
interface MoveResult {
  moved: number;
  /** The destination's context, or null for a window without a name. */
  contextId: string | null;
  /** The destination's window. */
  windowId: number;
}

/** A tab of `context.import`, as the Sidebery importer makes it. `id` and `parentId` are the importer's own. */
interface ImportedTab {
  id: string;
  parentId: string | null;
  title: string;
  /** Required unless `group`. */
  url?: string;
  label?: string;
  pageTitle?: string;
  /** A group page: `title` is its name. */
  group?: boolean;
  /** The `id` of one of `containers`, or null. */
  containerId: string | null;
  active: boolean;
  pinned: boolean;
  folded: boolean;
}

/** A container that `context.import` looks for by its name, color and icon. */
interface ImportedContainer {
  id: string;
  name: string;
  color: string;
  icon: string;
}

/** What could not be read from, or would be missing in, the file with all contexts (contexts-file.js). */
interface FileProblems {
  count: number;
  /** The first ones. */
  list: {
    kind: "container" | "context" | "group" | "damaged" | "address" | "long" | "loading";
    title?: string;
    context?: string;
  }[];
}

/** A context of the file as `contexts-file.read` shows it before anything is loaded. */
interface FileContextRow {
  name: string;
  tabs: number;
  /** It is here already, unchanged: where. */
  here?: "contexts" | "archive";
  /** The name it would get, when its own is taken. */
  newName?: string;
  /** How many of its tabs go into each container: the container's place in `containers` -> the number. */
  existing?: Record<number, number>;
  /** The same for the containers that are missing here. */
  missing?: Record<number, number>;
}

/** What `contexts-file.load` added, for `contexts-file.undo`: each ID with a digest of the context as it was stored. */
interface FileUndo {
  contexts: Record<string, string>;
  archive: Record<string, string>;
  /** The containers that the load created. */
  containers: {cookieStoreId: string; name: string; color: string; icon: string}[];
}

/** An archived context as `archive.list` has it. */
interface ArchiveRow {
  id: string;
  name: string;
  note: string;
  /** In milliseconds. */
  archivedAt: number;
  tabs: {id: StableTabId; parentId: StableTabId | null; title: string; url: string; note: string}[];
}

/** How often a command of the palette was used (rememberPaletteCommand in background.js). */
interface CommandUse {
  count: number;
  lastUsedAt: number;
}

/**
 * An object without fields: the `params` of a method that takes none, and the result of one that has nothing to say,
 * which is `{}` on the wire. Not `{}`, which in TypeScript is any value but null and undefined, so that a number or an
 * object with any fields would pass for it.
 */
type Empty = Record<string, never>;

/**
 * The internal API: each method with its `params` and its `result`. `METHODS` in background.js has the function behind
 * each one, and tests/typecheck/test_check.mjs fails when the two differ. A page's `call(method, params)` is checked
 * against this, and so is each function there. docs/src/content/docs/reference/internal-api.mdx describes the methods
 * in words.
 *
 * In `params`, `tabId`, `tabIds`, `parentId`, `afterId` and `targetId` are stable IDs. `variant` is for a method whose
 * result depends on its parameters: `[the parameters, the result with them]`.
 */
interface Methods {
  // ---- Windows and contexts
  "window.list": {params: Empty; result: OpenWindow[]};
  /**
   * `windowId`: the window that asks, which counts for a context with several windows. `others: "brief"`: what a
   * sidebar shows, for which only that window's context is looked at closely (`BriefContextRow`).
   */
  "context.list": {
    params: {windowId?: number; others?: "brief"};
    result: ContextRow[];
    variant: [{others: "brief"}, BriefContextRow[]];
  };
  "context.get": {params: {contextId: string}; result: SavedContext};
  /** Opens a new window in front, saved as a context with this name. */
  "context.create": {params: {name: string}; result: {id: string; name: string; windowId: number}};
  /** Names a window. An older window than its context only gets the name. */
  "context.bind": {params: {windowId: number; name: string}; result: {id: string; name: string} & SaveSummary};
  "context.rename": {params: {contextId: string; name: string}; result: {id: string; name: string}};
  "context.note.get": {params: {contextId: string}; result: {note: string}};
  /** An empty note removes it. */
  "context.note.set": {params: {contextId: string; note: string}; result: {note: string}};
  "context.save": {params: {windowId: number} & ParkingAgreement; result: {id: string} & SaveSummary};
  /** Saves the window, opens the context `contextId` and closes the window. Without `windowId`, the window in front. */
  "context.switch": {
    params: {contextId: string; windowId?: number} & ParkingAgreement;
    result: {windowId: number} & SaveSummary;
  };
  /** `contextId`: the context that the page takes the window to have. `name`: names a window without a name first. */
  "context.park": {
    params: {windowId: number; contextId?: string; name?: string} & ParkingAgreement;
    result: {id: string} & SaveSummary;
  };
  "context.open": {params: {contextId: string}; result: {windowId: number}};
  /** Opens the saved tabs in the window that parking it would lose. */
  "context.open-missing": {params: {windowId: number}; result: {opened: number}};
  /** `expectedTabs`: how many saved tabs the page showed. The context must be parked. */
  "context.delete": {params: {contextId: string; expectedTabs: number}; result: {id: string}};
  /** `windowId`: the window that asks. `note` replaces the context's note. */
  "context.archive": {
    params: {contextId: string; windowId?: number; note?: string} & ParkingAgreement;
    result: {id: string; name: string; tabs: number};
  };
  "context.import": {
    params: {name: string; tabs: ImportedTab[]; containers?: ImportedContainer[]; createContainers?: boolean};
    result: {id: string; name: string; tabs: number; containers: number};
  };

  // ---- The file with all contexts
  "contexts-file.create": {
    params: Empty;
    result: {
      text: string;
      /** The name of the file. */
      name: string;
      contexts: number;
      archived: number;
      tabs: number;
      /** How many windows without a name have something in them, which is not in the file. */
      unnamed: number;
      problems: FileProblems;
      isTooLarge: boolean;
      /** The open contexts could not be saved first. */
      isStale: boolean;
    };
  };
  "contexts-file.read": {
    params: {text: string};
    result: {
      /** ISO 8601, or what the file has when that is no time. */
      savedAt: string | null;
      contexts: FileContextRow[];
      archive: FileContextRow[];
      /** The names of the file's containers. */
      containers: string[];
      canCreateContainers: boolean;
      problems: FileProblems;
    };
  };
  /**
   * `contexts` and `archive`: the places of the chosen ones in the lists of `contexts-file.read`. A list that is missing
   * chooses none.
   */
  "contexts-file.load": {
    params: {text: string; contexts?: number[]; archive?: number[]; createContainers?: boolean};
    result: {contexts: number; archived: number; tabs: number; problems: FileProblems; undo: FileUndo};
  };
  "contexts-file.undo": {params: Partial<FileUndo>; result: {containersKept: number}};

  // ---- The archive
  "archive.list": {params: Empty; result: ArchiveRow[]};
  "archive.restore": {params: {contextId: string; open?: boolean}; result: {id: string; name: string}};
  "archive.delete": {params: {contextId: string}; result: {id: string}};
  /** Opens the page of an archived tab in a new tab of the window. */
  "archive.tab.open": {params: {contextId: string; tabId: StableTabId; windowId: number}; result: Empty};

  // ---- The tabs of a window
  "tree.get": {
    params: {windowId: number; appearance?: boolean};
    result: TreeTab[];
    variant: [{appearance: true}, ShownTreeTab[]];
  };
  "tab.overview": {params: Empty; result: OverviewTab[]};
  /**
   * Opens a tab as the last child of `parentId`, or as the next sibling of `afterId`. The result has both IDs: `id` is the
   * stable one, and `tabId` is Firefox's.
   */
  "tab.open": {
    params: {
      windowId: number;
      url: string;
      parentId?: StableTabId | null;
      afterId?: StableTabId;
      active?: boolean;
      /** The cookie store of a container. */
      containerId?: string;
    };
    result: {id: StableTabId; tabId: NativeTabId};
  };
  "tab.focus": {params: {windowId: number; tabId: StableTabId}; result: Empty};
  /** Shows the tab that was viewed before the current one. */
  "tab.previous": {params: {windowId: number}; result: Empty};
  /** Shows a tab of an open window, or of a context, which opens for it. */
  "tab.reveal": {params: {windowId?: number; contextId?: string; tabId: StableTabId}; result: {windowId: number}};
  /**
   * Closes tabs of a window, or removes saved tabs of the parked context `contextId`. `includeFoldedBranches`: also the
   * branch of each one that is folded. `record`: the result has what `branch.undo` needs.
   */
  "tab.close": {
    params: {
      windowId?: number;
      contextId?: string;
      tabIds: StableTabId[];
      includeDescendants?: boolean;
      includeFoldedBranches?: boolean;
      record?: boolean;
    };
    result: {closed: number; record?: CloseRecord | null};
  };
  "tab.closed.list": {params: Empty; result: ClosedTab[]};
  /**
   * Reopens the closed tab `sessionId`, or with `latest` the one that closed last in the window. Without `latest`, the
   * result has Firefox's ID of the tab as `tabId`.
   */
  "tab.closed.restore": {
    params: {sessionId?: string; latest?: boolean; windowId?: number};
    result: {windowId: number; tabId?: NativeTabId};
  };
  /** Without `record`, brings back the branch that closed last. */
  "branch.undo": {params: {record?: CloseRecord}; result: {windowId: number; restored: number}};
  "tab.duplicate": {params: {windowId: number; tabIds: StableTabId[]}; result: {duplicated: number}};
  /** `containerId`: the cookie store of the container. `loading`: how many still wait for their site, and stayed. */
  "tab.reopen-in-container": {
    params: {windowId: number; tabIds: StableTabId[]; containerId: string};
    result: {reopened: number; loading: number};
  };
  "tab.unload": {params: {windowId: number; tabIds: StableTabId[]}; result: {unloaded: number; skipped: number}};
  "tab.reload": {params: {windowId: number; tabIds: StableTabId[]}; result: {reloaded: number}};
  "tab.mute": {params: {windowId: number; tabIds: StableTabId[]; muted: boolean}; result: {changed: number}};
  /** `tabIds`, or `tabId` for one. */
  "tab.pin": {
    params: {windowId: number; tabId?: StableTabId; tabIds?: StableTabId[]; pinned: boolean};
    result: Empty;
  };
  "tab.fold": {params: {windowId: number; tabId: StableTabId; folded: boolean}; result: Empty};
  /** Places a tab with its branch beside or under the tab `targetId`, or beside or into the group `targetGroupId`. */
  "tab.place": {
    params: {
      windowId: number;
      tabId: StableTabId;
      targetId?: StableTabId;
      targetGroupId?: number;
      position: Placement;
    };
    result: Empty;
  };
  "tab.reparent": {params: {windowId: number; tabId: StableTabId; parentId?: StableTabId | null}; result: Empty};
  "tab.move": {
    params: {windowId: number; tabIds: StableTabId[]; includeDescendants?: boolean} & MoveDestination;
    result: MoveResult;
  };
  /** A tab of the window, or of the context `contextId`, open or parked. The result has the name as it was given. */
  "tab.name.set": {
    params: {windowId?: number; contextId?: string; tabId: StableTabId; name: string};
    result: {name: string};
  };
  "tab.note.get": {params: {windowId?: number; contextId?: string; tabId: StableTabId}; result: {note: string}};
  "tab.note.set": {
    params: {windowId?: number; contextId?: string; tabId: StableTabId; note: string};
    result: {note: string};
  };
  /**
   * The other tabs with the page of the window's current tab, if that is a new tab on its first page, or with `any`. The
   * result's `tabId` is the stable ID of the current tab, or null when the window has none.
   */
  "tab.copies": {params: {windowId: number; any?: boolean}; result: {tabId: StableTabId | null; copies: TabCopy[]}};
  /** Goes to a copy that `tab.copies` listed, then closes the tab. */
  "tab.copies.go": {
    params: {windowId: number; tabId: StableTabId; copy: TabCopy};
    result: {windowId: number; closed: number; record?: CloseRecord | null};
  };
  "tab.copies.dismiss": {params: {windowId: number; tabId: StableTabId}; result: Empty};

  // ---- Firefox's tab groups
  "group.list": {params: {windowId: number}; result: GroupRecord[]};
  "group.create": {
    params: {
      windowId: number;
      tabIds: StableTabId[];
      includeDescendants?: boolean;
      title?: string;
      color?: browser.tabGroups.Color;
    };
    result: GroupRecord & {added: number};
  };
  "group.add": {
    params: {windowId: number; groupId: number; tabIds: StableTabId[]; includeDescendants?: boolean};
    result: {added: number};
  };
  "group.remove": {
    params: {windowId: number; tabIds: StableTabId[]; includeDescendants?: boolean};
    result: {removed: number};
  };
  "group.update": {
    params: {windowId: number; groupId: number; title?: string; color?: browser.tabGroups.Color; collapsed?: boolean};
    result: GroupRecord;
  };
  "group.ungroup": {params: {windowId: number; groupId: number}; result: {removed: number}};
  "group.close": {
    params: {windowId: number; groupId: number; record?: boolean};
    result: {closed: number; record?: CloseRecord | null};
  };
  /** Moves a whole group within its window, before or after a tab's branch or another group. */
  "group.place": {
    params: {
      windowId: number;
      groupId: number;
      targetId?: StableTabId;
      targetGroupId?: number;
      position: "before" | "after";
    };
    result: Empty;
  };
  "group.move": {params: {windowId: number; groupId: number} & MoveDestination; result: MoveResult};
  "group.note.get": {params: {windowId: number; groupId: number}; result: {note: string}};
  "group.note.set": {params: {windowId: number; groupId: number; note: string}; result: {note: string}};

  // ---- The palette
  /**
   * `all`: also the other windows and the parked contexts. `recent`: all of those, only the viewed ones, latest first.
   * `parked`, with either: `false` leaves the tabs of the parked contexts out, and `"only"` gives them alone, in the
   * order in which they follow the others without it. `contextId`: of all those, only the tabs of that context, which
   * are those of its window, or the saved ones when it is parked.
   */
  "palette.tabs": {
    params: {
      windowId: number;
      all?: boolean;
      recent?: boolean;
      parked?: false | "only";
      contextId?: string;
      includeNotes?: boolean;
      includeUnnamed?: boolean;
    };
    result: PaletteTab[];
  };
  "palette.groups": {params: Empty; result: PaletteGroup[]};
  /** The command's ID -> how often it was used. */
  "palette.usage": {params: Empty; result: Record<string, CommandUse>};
  "palette.command-used": {params: {commandId: string}; result: CommandUse};
  /** That the window stayed open after a park saved its tabs, once: the context's name. Else null. */
  "palette.notice": {params: {windowId: number}; result: {name: string; isArchive?: true} | null};

  // ---- The rest
  /** How many tabs of the window lost their container since the last call. */
  "container.lost": {params: {windowId: number}; result: {tabs: number}};
  /** The getting-started steps: `shown` shows or hides them, `tabs` checks the step that nothing can notice. */
  "first-run.set": {params: {shown?: boolean; tabs?: boolean}; result: Empty};
  /** For tests: the errors that the background did not expect since it started. */
  "error.list": {params: Empty; result: {total: number; errors: ReportedError[]}};
}

type MethodName = keyof Methods;

/** The `params` of a method of the internal API. */
type MethodParams<Method extends MethodName> = Methods[Method]["params"];

/** What a method of the internal API gives. A page's `call(method, params)` gives this, or throws the method's error. */
type MethodResult<Method extends MethodName> = Methods[Method]["result"];

/** The table of the internal API (`METHODS` in background.js): a function for every method, and for nothing else. */
type MethodHandlers = {
  [Method in MethodName]: (params: MethodParams<Method>) => MethodResult<Method> | Promise<MethodResult<Method>>;
};

/**
 * A job's turn in the background's queue (`serialize` in background.js). The job gets it, and gives it to
 * `outsideQueue` to let the jobs behind it run while it waits.
 */
interface QueueTurn {
  /** Lets the job behind this one start. Set while the job waits for, or has, the turn. */
  end?: () => void;
  hasTurn?: boolean;
  /** The job has ended. */
  isDone?: boolean;
}

/** The methods whose result depends on their parameters. */
type VariantMethod = {
  [Method in MethodName]: Methods[Method] extends {variant: unknown[]} ? Method : never;
}[MethodName];

/** The parameters with which such a method gives its other result, and that result. */
type VariantParams<Method extends VariantMethod> = Methods[Method]["variant"][0];
type VariantResult<Method extends VariantMethod> = Methods[Method]["variant"][1];

/** The methods that a page can call without parameters. */
type BareMethod = {[Method in MethodName]: {} extends MethodParams<Method> ? Method : never}[MethodName];

/**
 * The `params` that the sidebar and the palette give their own `call`, which adds the page's `windowId` to each request.
 * A page can still name another window.
 */
type WindowParams<Method extends MethodName> = Method extends MethodName
  ? MethodParams<Method> extends Empty
    ? {windowId?: number}
    : Omit<MethodParams<Method>, "windowId"> & {windowId?: number}
  : never;

/** The methods that the sidebar and the palette can call without parameters, as their `call` adds the window. */
type WindowBareMethod = {[Method in MethodName]: {} extends WindowParams<Method> ? Method : never}[MethodName];

/** `call(method, params)` of a page that sends the parameters as they are: gives the result, or throws the error. */
interface MethodCall {
  <Method extends BareMethod>(method: Method, params?: MethodParams<Method>): Promise<MethodResult<Method>>;
  <Method extends MethodName>(method: Method, params: MethodParams<Method>): Promise<MethodResult<Method>>;
}

/** A request for a method, as a page sends it to the background. */
type MethodRequest = {[Method in MethodName]: {v: 1; method: Method; params?: MethodParams<Method>}}[MethodName];

// ---- What the pages and the background say to each other besides the methods

/**
 * A union whose members are told apart by the key they have: each also has the keys of the others, as undefined, so a
 * script can ask `message.windowClosing` of any of them.
 */
type OneOf<Shape, All = Shape> = Shape extends unknown
  ? Shape & {[Key in Exclude<All extends unknown ? keyof All : never, keyof Shape>]?: undefined}
  : never;

/** What a paired tool may read and change (clientScopes in api-v3.js). */
interface ClientScopes {
  allContexts: boolean;
  /** The contexts it has, when not all. */
  contextIds?: string[];
  notes: boolean;
  parked: boolean;
  write: boolean;
}

/** A kind of step in what a tool asks for (ACTION_TYPES in action-access.js). */
type ActionType = "move" | "close" | "note" | "reparent" | "create";

/**
 * What Settings asks about what every tool may do without asking (actionSettings in action-access.js): each action with
 * the other fields of its message. The event log sends `history` too. `revoke-window` and `set-policy` name the grant or
 * the policy that the page showed.
 */
interface ActionSettingsActions {
  "window-status": Empty;
  "approve-window": {scope: "all-clients"};
  "revoke-window": {windowId: string};
  policy: Empty;
  "set-policy": {enabled: boolean; policyId?: string | null};
  history: Empty;
}

/** A message with `actionSettings`: the action, and its fields beside it. */
type ActionSettingsMessage = {
  [Action in keyof ActionSettingsActions]: ActionSettingsActions[Action] extends Empty
    ? {actionSettings: Action}
    : {actionSettings: Action} & ActionSettingsActions[Action];
}[keyof ActionSettingsActions];

/** What Settings asks about the paired tools and their requests (apiSettings in api-v3.js), in the same way. */
interface ApiSettingsActions {
  status: Empty;
  "approve-action": {actionId: string};
  "reject-action": {actionId: string};
  "approve-pairing": {clientId: string; scopes: ClientScopes; autoApprove?: ActionType[]};
  "reject-pairing": {clientId: string};
  "update-client": {clientId: string; scopes: ClientScopes; autoApprove?: ActionType[]};
  "revoke-client": {clientId: string};
}

/** A message with `apiSettings`: the action, and its fields beside it. */
type ApiSettingsMessage = {
  [Action in keyof ApiSettingsActions]: ApiSettingsActions[Action] extends Empty
    ? {apiSettings: Action}
    : {apiSettings: Action} & ApiSettingsActions[Action];
}[keyof ApiSettingsActions];

/**
 * A message from one of the extension's pages to the background. Each kind is known by its key, and `PAGE_MESSAGES` in
 * background.js says for each which pages may send it; tests/test_message_senders.js holds it to that.
 *
 * - `v`, `method`, `params`: a method of the internal API (`Methods`). Its reply is a `Reply` with the result.
 * - `approvalScreen`: opens the approval screen (`{ok: true}`), or asks how many requests of tools wait for the user
 *   (`{ok: true, result: number}`).
 * - `stableIdOf`: asks for the stable ID of the tab with this ID of Firefox's. The reply is the ID, or null.
 * - `actionSettings`, `apiSettings`: see above. The reply is a `Reply`.
 * - `bridge`: turns the connection to the native host on or off (`{ok: true}`, or why not), or asks for its state
 *   (`BridgeStatus`).
 */
type PageMessage = OneOf<
  | MethodRequest
  | {approvalScreen: "open" | "waiting"}
  | {stableIdOf: number}
  | ActionSettingsMessage
  | ApiSettingsMessage
  | {bridge: "connect" | "disconnect" | "status"}
>;

/** The connection to the native host, as Settings shows it (setBridgeState in background.js). */
interface BridgeState {
  state:
    | "off"
    | "starting"
    | "connected"
    | "failed"
    | "notInstalled"
    | "anotherHost"
    | "hostOutdated"
    | "extensionOutdated";
  /** The command that starts the host, if it told. */
  program?: string;
  protocol?: number;
  /** Why it failed, as in an `ErrorReply`. */
  error?: string;
  code?: string;
  params?: (string | number)[];
  /** When it tries again, in milliseconds. */
  retryAt?: number;
}

/** The reply to `{bridge: "status"}`. */
interface BridgeStatus {
  ok: true;
  connected: boolean;
  bridge: BridgeState;
}

/**
 * What the background tells every page that listens, each known by its key. A page's listener also gets what the other
 * pages send to the background (`PageMessage`), which has none of these keys.
 *
 * - `windowClosing`: this window is about to close after a park, so the palette in it closes.
 * - `windowStillOpen`: this window stayed open after a park saved it as the context `name`.
 * - `waitingForTabs`: a request waits for the addresses of this window's tabs.
 * - `tabNodeChanged`: the name, note, parent or folding of the tab with this ID of Firefox's was written.
 * - `containersLost`: a tab of this window opened without its container, which is gone.
 * - `bridgeState`: the connection to the native host changed.
 * - `approvalsWaiting`: how many requests of tools wait for the user now.
 */
type Broadcast = OneOf<
  | {windowClosing: number}
  | {windowStillOpen: number; name: string; isArchive?: true}
  | {waitingForTabs: number}
  | {tabNodeChanged: number}
  | {containersLost: number}
  | {bridgeState: BridgeState}
  | {approvalsWaiting: number}
>;

/** Who sent a message, as `routeMessage` in background.js reads Firefox's sender. */
interface PageSender {
  /** Firefox says that this extension sent it. */
  isOwn: boolean;
  /** Its page is Settings (options.html), by the address without the fragment. */
  isSettings: boolean;
  /** Its page is the event log (events.html). */
  isEventLog: boolean;
}

/** Who may send a kind of message (`SENDERS` in background.js). */
interface PageSenderRule {
  may(sender: PageSender): boolean;
  /** Any other sender gets an error. Without it, the message is tried as the kinds that follow. */
  refuses?: true;
}

/** A kind of `PageMessage` in `PAGE_MESSAGES` of background.js. */
interface PageMessageKind {
  /** Whether a message is of this kind. */
  is(message: PageMessage): unknown;
  from: PageSenderRule;
  run(message: PageMessage): Promise<unknown>;
}

/** A failed reply. One with a known reason carries `code` and `params` (errors.js), which the pages translate. */
interface ErrorReply {
  ok: false;
  error: string;
  code?: string;
  params?: (string | number)[];
}

/** The envelope of every reply to the extension's own pages. */
type Reply<Result = unknown> = {ok: true; result: Result} | ErrorReply;

/**
 * What a `catch` gets: as a rule an Error, one of ours with a `code` (ContextTreeError). Anything can be thrown, so each
 * field is looked at before it is used.
 */
type Thrown = {message?: unknown; code?: unknown; stack?: unknown; toString?: unknown} | null | undefined;

/** An error that the background did not expect (reportFailure in errors.js): what failed, the error's text and its stack. */
interface ReportedError {
  where: string;
  error: string;
  stack: string | null;
}

/** An error with a stable code and the values of its message (contextTreeError in errors.js). */
interface ContextTreeError extends Error {
  code: string;
  params: (string | number)[];
}
