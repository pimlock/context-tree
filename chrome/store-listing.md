# Chrome Web Store listing

What to put into each field of the [developer dashboard](https://chrome.google.com/webstore/devconsole). Update this file
when the listing or the permissions change.

## Before submitting for review

- **The `context-tree` command** must allow the ID that the store gave the extension, or the paragraph about AI agents is
  not true. Leave that paragraph out until a release does.
- **The privacy page** must be live with its Chrome section.

## Store listing

**Title and summary** come from the package (`extension/_locales`).

**Description:**

```text
Context Tree shows your tabs as a tree in Chrome's side panel, and gives each task a named window that you can put away and open again.

A WINDOW FOR EACH TASK
Name a window, such as a trip or a report. When you are done for today, park it: its tabs are saved and the window closes. Open it again later, and your tabs are back, in the same tree.

TABS THAT REMEMBER WHERE THEY CAME FROM
A link you open in a new tab appears under its page, so you see how you got there. Collapse what you don't need now, move a whole branch, or close it at once, and undo that if you change your mind. Chrome's tab groups are part of the tree.

NOTES FOR LATER
Write down why you kept a tab, give it a shorter name, and see how long it has been open.

ONE SEARCH FOR EVERYTHING
The command palette finds open and saved tabs, windows and recently closed tabs, and bookmarks if you allow it. It also runs almost every command, all from the keyboard.

PRIVATE BY DESIGN
No account, no ads, no tracking. Your tabs, names and notes stay in Chrome on your computer. Context Tree can't read or change the pages you visit.

WORKS WITH AI AGENTS, IF YOU WANT (macOS and Linux)
Install the separate context-tree command, and an agent on your computer can help you tidy up. It reads only the windows you allow, and asks you before it changes your tabs, unless you choose to let it work without asking. Nothing is connected until you set it up.

GOOD TO KNOW
To get your open windows back after a restart, choose "Continue where you left off" in Chrome's settings, under "On startup". Context Tree then gives them their names, notes and trees again. If two windows have the same pages, it can't tell which is which, so park what matters to you.

Free and open source (Apache 2.0), in English and Polish.
Help: https://pimlock.github.io/context-tree/
```

| Field | Value |
| --- | --- |
| Category | Workflow & Planning (or Tools) |
| Language | English |
| Homepage URL | `https://pimlock.github.io/context-tree/` |
| Support URL | `https://github.com/pimlock/context-tree/issues` |
| Mature content | No |

**Images:** `node tests/e2e/vm.mjs run --browser chrome store-pictures` makes them in
`tests/chrome/artifacts/store-pictures/`. Look at each one before you upload it.

| Field | File |
| --- | --- |
| Store icon, 128×128 | `icons/icon-128.png` in the package |
| Screenshots, 1280×800 | `1-…png` to `5-…png`, in this order |
| Small promo tile, 440×280 | `promo-small-440x280.png` |
| Marquee promo tile, 1400×560 | `promo-marquee-1400x560.png` |

## Privacy practices

**Single purpose:**

```text
Organize the user's browser tabs: show them as a tree in the side panel, and save and reopen named windows of tabs.
```

**Permission justifications.** The dashboard asks only about the permissions in the uploaded package.

| Permission | Justification |
| --- | --- |
| `tabs` | Reads the titles and addresses of open tabs to show them as a tree in the side panel, to search them, and to save a named window's tabs so that the user can close the window and reopen it later. |
| `sessions` | Lists and restores recently closed tabs and windows, so that the user can find them in the search and undo closing tabs. |
| `storage` | Saves the user's named windows, tab names, notes, tree structure and settings on the user's computer. |
| `unlimitedStorage` | Users can save many windows with hundreds of tabs and notes each, which can exceed the default storage limit. Losing them would lose the user's work. |
| `tabGroups` | Shows Chrome's tab groups in the tree, lets the user create, rename and recolor them there, and restores them when a saved window is reopened. |
| `sidePanel` | The tab tree, the main interface of the extension, is shown in the side panel. |
| `favicon` | Shows each site's icon next to its tab from Chrome's own copy, without a request to the site. |
| `clipboardWrite` | Copies the links of tabs when the user chooses a copy command. The extension never reads the clipboard. |
| `nativeMessaging` | Optional feature: connects to the open-source context-tree command, which the user installs separately, so that command-line tools and AI agents on the same computer can help organize tabs. The user turns the connection on and approves each tool. Without that program, nothing is connected. |
| `bookmarks` (optional) | Requested only when the user turns on bookmark search. Bookmarks are searched on the user's computer and are not stored or changed. |

**Remote code:** No, I am not using remote code.

**Data usage:** select **Web history**, and nothing else. The extension stores the titles and addresses of tabs. They stay
on the user's computer, but Google's policy also covers data that is only handled there, and an approved tool can read
them. Then confirm all three statements: the data is not sold, not used for anything unrelated to the single purpose, and
not used to judge credit.

**Privacy policy URL:** `https://pimlock.github.io/context-tree/help/privacy/`

## Distribution

Free, all regions. **Unlisted** for the first version: only people with the link find it. It can become public later.
