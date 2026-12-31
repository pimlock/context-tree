// The data shapes that cross files. They say what the scripts in extension/ rely on, and no more: a field that no
// annotated function reads may be missing here. docs/src/content/docs/reference/internal-api.mdx describes the
// methods that carry them, and GLOSSARY.md the words.

/** When the user last changed a tab's name, note and folding (edit-times.js). */
interface EditTimes {
  label?: number;
  note?: number;
  folded?: number;
}

/** What a tab stores about itself as its session value (tab-node-store.js): the metadata of its Tab node. */
interface TabNode {
  /** The stable ID, which a tab keeps when Firefox reopens it. Never the native tab ID. */
  id: string;
  parentId?: string | null;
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

/** A row of `tree.get`: an open tab with its node (windowTree in background.js). */
interface TreeTab extends TreeNodeFields {
  /** The native tab ID, which Firefox gives anew in each session. */
  tabId: number;
  /** The parent that the tree shows, which is open, or null at the top level. */
  parentId: string | null;
  title: string;
  pageTitle: string | null;
  url: string;
  pinned: boolean;
  active: boolean;
  cookieStoreId: string;
  /** This and the next four only when `tree.get` was asked for the tabs' appearance. */
  favIconUrl?: string | null;
  discarded?: boolean;
  muted?: boolean;
  audible?: boolean;
  /** The tab shows a group page (group.html), as Sidebery imports have them. */
  group?: boolean;
  newPage?: boolean;
}

/** A tab as a context saved it. It has a `tabId` only in a tree that mixes open and saved tabs. */
interface SavedTab extends TreeNodeFields {
  tabId?: number;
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
}

/** A context as the context store has it under `context.v1.<id>` (context-store.js). An archived one has `archivedAt`. */
interface SavedContext {
  id: string;
  name: string;
  note?: string;
  /** ISO 8601. A context that was loaded from a file without a time has none (contexts-file-store.js). */
  savedAt?: string;
  archivedAt?: string;
  tabs: SavedTab[];
  groups?: GroupRecord[];
  /** The window that the context was last saved from (withWindow in auto-save.js). */
  window?: {name: string; earlier?: string[]; savedAt: string; timesSince: number};
}

/** What `contextIndex.v1` holds: which contexts are saved, and what the store still has to tidy (context-store.js). */
interface ContextIndex {
  /** The version of what is stored. This version knows 1 and refuses an index with any other. */
  schema: number;
  /** The IDs of the saved contexts, in their order. Each has its context under `context.v1.<id>`. */
  ids: string[];
  /** IDs of removed contexts whose keys may still be stored. */
  removed?: string[];
  /** When the backup was made, in milliseconds. Gone once the backup is. */
  backupAt?: number;
  /** The SHA-256 of the value of `contexts.v1` that was moved, as hex, while that key is still there. */
  moved?: string;
  /**
   * The contexts of that value that are not the same as the stored one under their ID, as the store kept them as a
   * copy, under another name or in the backup: ID -> the SHA-256 of the old context with its keys sorted, as hex. `of`
   * is the `moved` that they were stored with, and they count only next to it. Gone when `moved` is.
   */
  kept?: {of: string; digests: Record<string, string>};
}

/** What `contextsBackup.v1` holds for 14 days after the move from `contexts.v1`. Nothing reads it. */
interface ContextsBackup {
  /** The value of `contexts.v1` when it was first moved: ID -> context, unless it was something else. */
  contexts?: unknown;
  /** The archive from before the move, if the move repaired a tree in it. */
  archived?: Record<string, SavedContext>;
  /** What a later `contexts.v1` held that is no context: such a whole value, or {ID: value}. */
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

/**
 * The `params` of a method of the internal API. Loose on purpose: any field of any type, until the internal API is a
 * table of typed methods.
 */
// biome-ignore lint/suspicious/noExplicitAny: loose on purpose, see above
type MethodParams = any;

/**
 * What the methods of the internal API give whose result is one of the shapes above. A page's `call(method, params)`
 * gives this, or throws the method's error.
 */
interface MethodResults {
  "tree.get": TreeTab[];
  "group.list": GroupRecord[];
  "context.get": SavedContext;
  "error.list": {total: number; errors: ReportedError[]};
}

/** The result of a method. Loose for one that `MethodResults` lacks, like `MethodParams`. */
// biome-ignore lint/suspicious/noExplicitAny: loose on purpose, see above
type MethodResult<Method extends string> = Method extends keyof MethodResults ? MethodResults[Method] : any;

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
