# Internal API

> The messages that Context Tree's own pages send to its background script, for people who work on its code.

This page is for people who work on Context Tree's code. Other programs can't use these methods. They use the [local API](https://pimlock.github.io/context-tree/pr-preview/pr-600/reference/api.md).

These methods are available only to Context Tree's own Firefox pages (sidebar, palette, settings). A failed call returns `{ok: false, error, code, params}`: `error` is the English message, and `code` and `params` identify it for translation (see `extension/errors.js`). The local socket returns only `error`.

The table below describes a part of them in words. Every method is in `METHODS` in `extension/background.js`, and `Methods` in `scripts/typecheck/types/shapes.d.ts` declares the parameters and the result of each one. `CONTRIBUTING.md` says how to add one.

| Method | Parameters |
| --- | --- |
| `window.list` | None |
| `context.list` | Optional `windowId`, the window that asks, and optional `others: "brief"`, which the sidebar sends. With it, only the context of that window comes with `older`, `drops`, `newerPages`, `mayReplacePages` and `archive`, and without `tabs`. Every other context comes with `id`, `name`, `note`, `tabs`, `windowId` and `lastUsedAt` only, so nothing is worked out about its window but the number of its tabs |
| `context.get` | `contextId` |
| `context.import` | `name`, `tabs`, optional `containers` and `createContainers`. A tab with a `label` can carry its page's own title in `pageTitle` |
| `contexts-file.create` | None. Returns the `text` and `name` of the [file with all contexts](https://pimlock.github.io/context-tree/pr-preview/pr-600/reference/contexts-file.md), what is in it, and `problems`: entries that couldn't be loaded from it again |
| `contexts-file.read` | `text`. Returns what is in the file, without storing anything: for each context its number of tabs, whether it is already `here` unchanged, the `newName` it would get, and how many tabs go into each `existing` and each `missing` container |
| `contexts-file.load` | `text`, `contexts` and `archive` (places in the lists of `contexts-file.read`), optional `createContainers`. Adds them in one write, with new IDs. Returns `undo` |
| `contexts-file.undo` | What `contexts-file.load` returned as `undo`. Fails if one of the contexts was opened or changed since |
| `context.bind` | `windowId`, `name`. In a window that is older than its context, it changes only the name |
| `context.create` | `name` — opens a new focused window saved as a context with that name |
| `context.rename` | `contextId`, `name` — renames an open or saved context without changing its tabs |
| `tree.get` | `windowId` |
| `context.save` | `windowId`, optional `drops`, `replaces` and `keeps` (see `context.park`) |
| `context.delete` | `contextId`, `expectedTabs` (saved tab count; context must be closed) |
| `context.park` | `windowId`, optional `name`, optional `drops`: IDs of saved tabs that may go. If others that the user didn't close would go, nothing happens and it fails with `savedTabsNotOpen`. Optional `replaces`: IDs of tabs whose newer saved pages may be replaced; without them it fails with `savedPagesNewer`. `keeps: true` keeps all of these instead. `context.list` lists them all as `drops` and `newerPages`, with `mayReplacePages` when other pages could be newer too, and for a context with several windows, those for archiving in `archive` |
| `context.open-missing` | `windowId`. Opens those tabs in the window |
| `context.open` | `contextId` |
| `context.switch` | Destination `contextId`, optional source `windowId` (defaults to last focused window), optional `drops`, `replaces` and `keeps` (see `context.park`) |
| `palette.tabs` | `windowId`, optional `all`, `recent`, `includeNotes`, `includeUnnamed`. With `all` or `recent`, optional `parked`: `false` leaves out the tabs of parked contexts, and `"only"` gives those alone. Optional `contextId`: only the tabs of that context, from its window or, when it is parked, as they are saved |
| `palette.groups` | None. The tab groups of every window and parked context, each with its `windowId` (`null` when parked) and `contextId` |
| `tab.closed.list` | None |
| `tab.closed.restore` | `sessionId` from `tab.closed.list`, or `latest: true` and `windowId` for the last tab closed in that window |
| `branch.undo` | None |
| `tab.note.get` | `tabId`, and `windowId` or `contextId` |
| `tab.note.set` | `tabId`, `note` (empty string clears), and `windowId` or `contextId` |
| `tab.name.set` | `tabId`, `name` (at most 200 characters; empty, the page title itself, or the URL while the page title is unknown, clears), and `windowId` or `contextId` |
| `tab.open` | `windowId`, `url`, optional `active`, and `parentId` or `afterId` (opens a sibling after that tab) |
| `tab.duplicate` | `windowId`, `tabIds` |
| `tab.move` | Source `windowId`, destination `contextId` or `newContextName` (opens a new context in a background window), `tabIds`, optional `includeDescendants` |
| `tab.unload`, `tab.reload` | `windowId`, `tabIds` |
| `tab.mute` | `windowId`, `tabIds`, `muted` |
| `tab.close` | `windowId` or `contextId`, `tabIds`, optional `includeFoldedBranches` or `includeDescendants` |
| `tab.focus` | `windowId`, `tabId` |
| `tab.copies` | `windowId`; the other tabs, open or in parked contexts, with the page of the current tab there, if that is a new tab on its first page. With `any: true`, of any current tab |
| `tab.copies.go` | `windowId`, `tabId`, `copy` (one of `tab.copies`). Goes to that tab, then closes `tabId`. Fails with `tabCopyGone` if it no longer has the page |
| `tab.copies.dismiss` | `windowId`, `tabId`; the tab no longer counts as new |
| `tab.previous` | `windowId`; shows the tab viewed before the current one there |
| `tab.pin` | `windowId`, `tabId` or `tabIds`, `pinned`. A pinned child leaves its unpinned branch with its own children |
| `tab.fold` | `windowId`, `tabId`, `folded` |
| `tab.place` | `windowId`, `tabId`, `targetId`, `position` (`before`, `after`, or `inside`). A pinned tab cannot go inside an unpinned one |
| `tab.reparent` | `windowId`, `tabId`, `parentId` or `null`. A pinned tab can only have a pinned parent |
| `error.list` | None. For tests: `total`, how many errors the background did not expect since it started, and `errors`, the newest 50 as `{where, error, stack}`. They are also in the console of the background page. Nothing of them is stored |

**Design references**

Sidebery's session-backed tree metadata and snapshots and Session Flow's open/parked window model informed the design (all source code here is written from scratch):

- [Sidebery tree restore](https://github.com/mbnuqw/sidebery/blob/v5.6.1/src/services/tabs.fg.ts#L597-L629)
- [Session Flow window actions](https://github.com/PaxIgnis/SessionFlow/blob/v0.2.0/src/services/background-tree-window-actions.ts#L472-L655)
- [Firefox Native Messaging (MDN)](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_messaging)
