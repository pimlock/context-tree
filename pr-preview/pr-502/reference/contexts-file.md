# The contexts file

> The format of the file that Context Tree saves all contexts to, for people who want to read or make one.

This page is for people who want to read or make such a file with a program of their own. To save and load one, see [Save your contexts to a file](https://pimlock.github.io/context-tree/pr-preview/pr-502/guides/save-to-file.md).

The file is JSON in UTF-8. This is version 1 of the format:

```json
{
  "format": "context-tree-contexts",
  "version": 1,
  "savedAt": "2026-08-01T09:30:00.000Z",
  "savedBy": "Context Tree 0.34.0",
  "containers": [
    {"id": 1, "name": "Travel", "color": "blue", "icon": "vacation"}
  ],
  "contexts": [
    {
      "name": "Lisbon in May",
      "note": "Eight days",
      "savedAt": "2026-07-31T20:15:00.000Z",
      "groups": [{"id": 1, "name": "Flights", "color": "orange"}],
      "tabs": [
        {"id": 1, "title": "City guide", "url": "https://example.com/lisbon", "selected": true},
        {"id": 2, "parent": 1, "title": "Museum", "url": "https://example.com/museum", "container": 1},
        {"id": 3, "title": "Morning flight", "url": "https://example.com/flight", "group": 1}
      ]
    }
  ],
  "archive": []
}
```

## Rules

- **Fields that a version doesn't know are ignored.** New fields can come without a new version.
- **The version goes up only when an older Context Tree would misread the file.** It then refuses the file and asks for an update. Every later Context Tree reads all earlier versions.
- **A field that has nothing to say is left out**, such as `note` without a note, or `pinned` for a tab that isn't.
- **IDs are whole numbers from 1.** They only connect things: those of tabs and groups within one context, those of containers in the whole file. What is loaded gets new IDs.
- **Times** are written as `2026-08-01T09:30:00.000Z`. When a name or note was last changed is not in the file: what is loaded has no older state to compare it with.
- **A file over 40 MB** is written without line breaks and spaces.
- **Texts** can have up to 10,000 characters, and addresses up to 2 million. A file can have up to 50 MB, 5,000 contexts and 50,000 tabs.

## The file

| Field | Needed | What it is |
| --- | --- | --- |
| `format` | Yes | Always `context-tree-contexts` |
| `version` | Yes | `1` |
| `savedAt`, `savedBy` | No | When the file was made, and by which version |
| `profile` | No | A mark that is different in each browser profile. It says nothing about you or your computer, and changes when Context Tree is installed again |
| `contexts` | Yes | Open, parked and empty contexts |
| `archive` | No | Archived contexts |
| `containers` | No | The containers of the tabs: `id`, `name`, `color` and `icon`, all needed |

## A context

| Field | Needed | What it is |
| --- | --- | --- |
| `name` | Yes | Has to show something. A name longer than 80 characters is cut off |
| `tabs` | Yes | The tabs in the order of the tab bar. Can be empty |
| `note` | No | The note of the context |
| `groups` | No | Its tab groups: `id` (needed), `name`, `color`, `collapsed` and `note` |
| `savedAt`, `lastUsedAt`, `archivedAt` | No | Times |

## A tab

| Field | Needed | What it is |
| --- | --- | --- |
| `id` | Yes | |
| `url` | Yes | The address. Context Tree's own pages are written as `context-tree:/group.html#Name`, as their real address is different in each browser |
| `parent` | No | The `id` of the tab it is under |
| `title` | No | The title of the page. Missing if it isn't known |
| `name` | No | The name that the user gave the tab |
| `note` | No | The note of the tab |
| `pinned`, `collapsed`, `selected` | No | `true` if it is |
| `savedPage` | No | `true` for a page of another add-on that is from another browser profile. It opens as a **Saved page** |
| `group`, `container` | No | The `id` of its tab group and container |
| `openedAt`, `lastViewedAt` | No | Times |

## Pages of other add-ons

Their addresses, such as `moz-extension://…/page.html`, are different in each browser profile. If `profile` isn't the mark of this one, such a page opens as a [**Saved page**](https://pimlock.github.io/context-tree/pr-preview/pr-502/guides/contexts.md#what-a-parked-context-keeps), unless a tab here has a page of the same add-on. Files from 0.34 have no `profile`.

## What Context Tree puts right

A tab whose data or address is wrong is left out, and Context Tree says so. Its child tabs move up. An address that starts with `javascript:` is always left out, and so is one of Context Tree's own that is none of its pages. Addresses that Firefox doesn't let add-ons open, such as files, are kept and open as a [**Saved page**](https://pimlock.github.io/context-tree/pr-preview/pr-502/guides/contexts.md#what-a-parked-context-keeps).

A tree that Firefox can't show is changed without a message: pinned tabs go first, the tabs of a group next to each other, and a tab whose parent is missing, in another group or in a loop goes to the next tab above that fits, or to the top level.
