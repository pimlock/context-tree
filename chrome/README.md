# Chrome build (experimental)

The Firefox extension in `extension/` also runs in Chrome. The Chrome version is built from the same files and is not
a fork. `chrome/build.mjs` writes `dist/chrome` with these changes:

- **Manifest V3** (`chromeManifest`): the background becomes a service worker (`background-sw.js`) that loads the same
  classic scripts with `importScripts`. `sidebar_action` becomes `side_panel` and `browser_action` becomes `action`.
  The icons are rendered to PNG with `rsvg-convert`, because Chrome does not accept SVG icons. A public `key` fixes the
  extension ID to `dlnnjcldaipfcbliieliajbkgbbkhfpb`, which the native host allows.
- **`host-commands.js` and `messages.json`** replace the extension's install help for the native host: the install
  script, `setup` and `doctor` with the running browser's `--browser`, its manifest folder, and texts that do not name
  Firefox (see [Native host](#native-host)). `messages.json` also replaces the other texts that name
  Firefox. The build puts its English errors into `errors.js` too, for the command and tools. The errors that only
  the Chrome build has are there as well (see [What the shim refuses](#what-the-shim-refuses)).
- **`keep-keyboard.js`** does nothing after a close. Chrome never says which tab was current before, so a close can't be told from any other switch.
- **`menu-keys.js`** replaces the table of keys that Firefox's menus take, so Settings shows no hint about them, and the palette shows every key.
- **`site-icons.js`** shows the copy that Chrome keeps of a site's icon (`_favicon/`, with the `favicon` permission). Chrome
  gives tabs only the icon's web address, and showing that would ask the site for it.
- **`compat.js`** runs before every other script, in each page and in the worker. It defines `browser` on top of
  `chrome` and fills these gaps:

  | Firefox | Chrome stand-in |
  | --- | --- |
  | `sessions.get/setWindowValue`, `get/setTabValue` | `storage.session`, checked against live IDs and cleared on close; `session-copy.js` keeps a copy for restarts |
  | an unloaded tab keeps its ID | Chrome gives it a new one; `replaced-tabs.js` moves the tab's values there, and what the extension's scripts keep by the ID ([A tab that Chrome unloads](#a-tab-that-chrome-unloads)) |
  | `runtime.onMessage` returning a promise | `sendResponse`; a rejection becomes an error for the sender |
  | `port.error` on native disconnect | copied from `runtime.lastError`; Chrome's "not found" and "forbidden" become Firefox's one message for both |
  | `sidebarAction.toggle` | `sidePanel.open` for the page's window (it can only open the panel) |
  | `browserAction.setPopup({windowId})` | `action.setPopup` applied globally for the moment the palette opens |
  | `_execute_sidebar_action` shortcut | a `toggle-sidebar` command (Alt+Shift+S, Control+Command+S on macOS) that opens the side panel |
  | `previous-tab` shortcut (Alt+U, Control+Command+U on macOS) | no suggested key, since Chrome takes at most four; Settings says that the user can set one |
  | `commands.getAll` | Chrome's `_execute_action` and `toggle-sidebar` reported under their Firefox names |
  | `extension.getViews({type: "sidebar"})` | the `sidebar.html` view whose window matches |
  | `tabs.create({discarded, title, cookieStoreId})` | those properties are dropped |
  | a new tab (Ctrl+T) has no opener | its opener is left out, so it is not a child tab; Settings' place for new tabs works |
  | `tabs.duplicate` with `index` and `active` | duplicated, then unpinned, moved, and the viewed tab shown again |
  | `tabs.onUpdated` filter, `tabs.discard([ids])` | filtered and looped in the shim |
  | `windows.remove` answers when the window is gone, and never if the user stays on a page that asks whether to leave | Chrome answers at once, with the prompt still open; the shim answers when Chrome reports the window as closed |
  | `tabs.remove` answers when the user has answered a page's leave prompt, also with "stay" | Chrome answers only when the tabs are gone, so never if the user stays; the shim stops waiting after 5 seconds and answers with `{closed}`, Chrome's own answer; until that one comes, a window with no other tabs left counts as one that can still close |
  | `tabs.move` keeps a split view together | none: `splitViewId` is hidden, so split tabs move one by one, have no icon, and Chrome separates them |
  | `sessions.getRecentlyClosed` | capped at Chrome's 25 entries; `lastModified` converted from seconds to milliseconds, `lastAccessed` and blank tabs left out; the worker notes in which window each tab closed |
  | `sessions.restore` of a tab whose window is gone | Chrome picks any window; the shim moves the tab to the one that asked, and refuses a window that takes no tabs, such as a popup |
  | tab group IDs that survive a restart | none: a group's note is lost when Chrome restarts, unless its context was parked |
  | `contextualIdentities` | `query` finds no container, and `create` refuses |
  | `forgetClosedTab/Window` | no-ops |
  | `runtime.getBrowserInfo` | none, so Getting started leaves out the step about Firefox's own tab bar |

The extension's own code changed in only one way, a bug that Chrome exposed. Chrome's storage gives objects back with
their keys in alphabetical order. The stale-snapshot checks in `api-v3.js` and `action-access.js` compared stored
snapshots with `JSON.stringify`, so every approved CLI or agent action was rejected as stale. Both checks now ignore
key order, and `tests/helpers/firefox.js` gained `sortsStoredKeys` to test this. The native host (`native-rs`) also
recognizes Chrome's launch arguments (`chrome-extension://<id>/`).

### A tab that Chrome unloads

Chrome gives a tab a new ID when it unloads it: for `tabs.discard`, which **Unload tab** calls, and when it unloads a tab
by itself, as Memory Saver does. Only `tabs.onReplaced` tells, with the old ID and the new one. The tab neither closes nor
opens, and keeps its window, index, group, opener and pin. A tab that loads again keeps the ID that it has. In Firefox an
unloaded tab keeps its ID, so the extension's scripts know a tab by it, and no event of Firefox's says what this one
says. `replaced-tabs.js`, which only the worker loads, therefore moves to the new ID what is kept by the old one:

- **The tab's values**, in `storage.session`: its stable ID, parent, name, note and folding. Whoever asks for the values of
  the new ID waits until they are there, so the tab is never read as a new one. They move in the queue of
  `session-copy.js`, and so after it has given values back to the old ID.
- **What the extension's scripts have in memory**, such as the cache of those values, the page's last title and the
  tab's group. These collections are named in `replaced-tabs.js`. `tests/chrome/test_replaced_tabs.mjs` fails for a
  collection of a background script that is neither there nor in the test's list of those that need nothing, so add a
  new one that is by a tab's native ID to `followReplacedTab`.
- **What `compat.js` itself notes by the ID**: the new-tab pages.

A command that is under way for a tab when Chrome unloads it still has the old ID, and fails for that tab as for one
that closed. `tabs.discard` of `compat.js` also takes the new ID from Chrome's answer, in case the event comes later.

With the feature `WebContentsDiscard` a tab keeps its ID, and none of this runs. Chromium has it off on desktop and
tries it out there (`content/public/common/content_features.cc`, `testing/variations/fieldtrial_testing_config.json`);
the scenario `unload-tab-same-id` runs with it. The sources are named in `replaced-tabs.js`.

### What the shim refuses

When Chrome cannot do what a call asks for, `compat.js` refuses it the way the extension refuses: with an error that
has a stable `code`. Its table `REFUSALS` has each code with the English text, which tools get. The build adds these
codes to `ERROR_MESSAGES` in `errors.js`, and their `error_<code>` messages, from `messages.json`, to each language. So
a page shows the text in its language, and the worker does not report it as an error it did not expect
([Errors in the background](../CONTRIBUTING.md#architecture--testing-notes)). Firefox ships none of this.

| Code | When |
| --- | --- |
| `closedTabNormalWindow` | a window that takes no tabs, such as a popup, asks to reopen a closed tab whose window is gone |
| `containersUnavailable` | `contextualIdentities.create`, for an import that asks to create its missing containers |

To add one, give it a code and the English text in `REFUSALS`, throw `refusal("code")`, and add `error_<code>` to every
language in `messages.json`. The tests in `tests/chrome` fail when one of these is missing or says something else in
English, and when `compat.js` makes an error without a code. Any other error is Chrome's own or a failure: the shim
passes it on as it is, so that the worker reports it. Two are Firefox's messages for a window or tab that is gone,
which the session values need (`GONE_ERRORS` in `errors.js`): they take the place of Chrome's message for the same
thing, and of no other failure.

### What the shim goes on after

In a few places `compat.js`, `session-copy.js` and `replaced-tabs.js` go on after a call that failed: a closed tab's
values are not forgotten, a tab that was reopened in the wrong window is not closed again, the copy of the session
values is not saved, the values of an unloaded tab are not moved to its new ID. Such a failure is reported as the
worker's own scripts report theirs, with `reportUnlessGone` of `errors.js`
([Errors in the background](../CONTRIBUTING.md#architecture--testing-notes)): nothing when it says that a tab or a
window is gone or that Chrome is quitting ("The browser is shutting down.", its answer to every call then), and
anything else in the console and in `error.list`, as `compat.js: <what>`, `session-copy.js: <what>` or
`replaced-tabs.js: <what>`. `compat.js` loads before `errors.js`, so it looks the function up when a call has failed
(`unlessGone`), and hands it to the other two. A page has no `errors.js`. Of these places it runs only the one that asks for its own window,
and a failure there goes to the page's console.

Three places report nothing on purpose. The queue of the session copy goes on after a task that failed, whose failure
goes to whoever queued it. `tabs.discard` leaves out a tab that Chrome does not unload ("Cannot discard tab with id:
N."), as Firefox does. A Toggle sidebar shortcut in a window without a tab, such as DevTools, is only a warning in
the console. `tests/chrome/test_compat.mjs` fails for a new catch that goes on after any error, and for a promise
that nobody waits for without a catch.

## Native host

Install the command as [the docs describe](../docs/src/content/docs/integrations/cli-and-read-only.mdx), then register
it with your browser and pair. Settings shows the command for the browser it runs in:

```sh
context-tree setup --browser chrome     # Google Chrome
context-tree setup --browser chromium   # Chromium
```

On Linux, Settings gives the install script the browser too, so that it registers only that one:

```sh
curl -fsSL https://pimlock.github.io/context-tree/install.sh | sh -s -- --browser chrome   # or chromium
```

After the install script, use `~/.local/bin/context-tree`. If the command rejects `--browser`, it is older than the
option: update it, or build it from this checkout with `cargo build --release` in `native-rs/`.

Without `--browser`, `setup` and `doctor` mean Firefox. Each browser reads
[its own folder](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging#native-messaging-host-location),
so each has its own value, and `setup` writes only the file of the browser you name:

| | macOS | Linux |
| --- | --- | --- |
| Google Chrome | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/context_tree.json` | `~/.config/google-chrome/NativeMessagingHosts/context_tree.json` |
| Chromium | `~/Library/Application Support/Chromium/NativeMessagingHosts/context_tree.json` | `~/.config/chromium/NativeMessagingHosts/context_tree.json` |

On Linux, `CHROME_CONFIG_HOME` or `XDG_CONFIG_HOME` replaces `~/.config`, as it does for the browser.

`setup` waits for the browser. When Settings says that it found no host, its help gives the two commands for your
browser: while the second one, `setup`, waits, choose **Try again** below them.

Run `setup` again to repair the registration, add `--remove` to remove it, and use
`context-tree doctor --browser chrome` (or `chromium`) to check it. A manifest you wrote by hand is replaced if it
starts a program named `context-tree`; `setup` leaves one that starts anything else, such as a wrapper script.

While the browser is not connected, no command knows which browser you use. An error of `contexts` or `status` then
points at `context-tree doctor`, which checks Firefox, and says to add `--browser chrome` or `--browser chromium`.

When Settings says that the local host needs a newer Context Tree, update the extension on `chrome://extensions`. It
connects by itself once it is updated: nothing is left to press.

## Keeping Firefox unaffected

Firefox ships `extension/` as it is, with no build step. The Chrome build only reads it, and everything Chrome-specific
lives in `chrome/` and `tests/chrome/`. Firefox's own checks enforce this:

- `tests/test_firefox_source.js` (in `scripts/test.sh js`) fails if anything in `extension/` calls `chrome.*`, loads
  `compat.js` or `background-sw.js`, or holds files only the Chrome build adds, or if the manifest stops being
  Firefox's Manifest V2.
- `scripts/test.sh lint` builds the add-on with `web-ext build` and fails unless the package holds exactly the files
  git tracks in `extension/`.

The Chrome checks run apart from Firefox's: `scripts/test.sh` runs them only when asked, and CI runs them in their own
workflow, `.github/workflows/chrome.yml`, so a Chrome failure never fails Firefox's CI.

## Testing

```sh
scripts/test.sh chrome                                # unit tests for build.mjs and compat.js, then a build
scripts/test.sh chrome-e2e                            # every scenario, in Chromium in a Linux container
node tests/e2e/vm.mjs run --browser chrome lifecycle  # one scenario: a name from tests/chrome/scenarios, or a path
```

`node chrome/build.mjs --out DIR` replaces DIR, so it refuses a folder that is neither empty nor an earlier build.

The scenarios run in the same place and by the same rules as
[the Firefox ones](../CONTRIBUTING.md#end-to-end-checks-in-real-firefox): on macOS in the Colima VM `ct-test`, never on
the Mac itself, in a container of their own with this checkout, uncommitted changes included. Firefox and Chrome runs
share the two places for a browser, so a run that says `Waiting` continues by itself. `--out DIR`, `--repeat N` and
`--locale CODE` work as for Firefox; `--jobs`, `--extension` and `--pref` don't. The image's Chromium has only English,
so `--locale pl` puts the Polish messages in the place of the default ones, and `ctx.locale` is `"pl"`.

`tests/chrome/image` contains Debian's Chromium, Xvfb and openbox. Chromium runs headed, so the real side panel, the
action popup and the manifest shortcuts all work. The image uses Chromium because Google Chrome has no arm64 Linux
build. The first run builds it, which takes about a minute and 1.6 GB of the VM's disk. `node tests/e2e/vm.mjs clean`
also removes its old versions. Screenshots and `report.json` files go to `tests/chrome/artifacts/`.

`tests/chrome/chrome.mjs` provides the same `ctx` as the Firefox harness, so Firefox scenarios run unchanged. It also
adds `screen()` (a capture of the whole X screen), `xkey()` (real key presses), `findPage()`,
`stopServiceWorker()`, `restart()` and `quit()`. A scenario can export `launchOptions = {attachWorker: false}` to keep DevTools off the worker.
DevTools attached to the worker stops Chrome from restarting it.

A run fails on an error that its scenario did not name with `ctx.expectErrors`, as in the Firefox harness, and on a
named one that did not happen. It ends by quitting Chromium, and what is logged meanwhile counts too.
`ctx.consoleErrors` has these lines, each once:

- `console.error`, uncaught errors and unhandled rejections of every page of the extension, also the toolbar popup, the
  side panel and the pages that the extension opens itself: `[sidebar.html] …`, `[options.html#tools] uncaught: TypeError: …`.
- The same for the service worker, as `[background script] …`, the name it has in the Firefox harness, so that one
  scenario can name a line for both browsers.
- What the worker reported as unexpected (`error.list`) and the console did not show, as
  `[background script] Context Tree: <where>: <error>`.

The worker keeps its reports only in memory, so the list ends with the worker. The run reads it as it ends, and
`stopServiceWorker()` and `restart()` read it before they stop the worker, so a report from before such a stop counts.

With `attachWorker: false` the worker's console is not read. The run takes the worker's lines from Chrome's own list
of the extension's errors instead, the one behind **Errors** on `chrome://extensions`
(`chrome.developerPrivate.getExtensionInfo(id).runtimeErrors`), at the same moments as the worker's list. Chrome
keeps that list only in developer mode, which such a run turns on in the profile before Chromium starts. The list
has what the worker logged with `console.error` and what it did not catch, with no DevTools attached, and keeps it
over a stop of the worker, also one that Chrome makes by itself after 30 seconds without work. It is empty again
after a restart of Chromium, so `restart()` reads it first. The harness asks from a `chrome://extensions` page that
is a hidden target of DevTools: it is no tab, and is not among the tabs, windows and closed tabs that a scenario
counts. Chrome keeps at most 100 entries for an extension (`kMaxErrorsPerExtension`). What the worker logs while
Chromium quits is read only with DevTools on the worker: nothing can be asked of a browser that is gone.

| Scenario | Covers |
| --- | --- |
| `firefox-smoke` | sidebar rename, filter keyboard, palette search, light/dark |
| `firefox-park-context` | park from palette and sidebar, name step, Switch |
| `firefox-palette-tab-results` | tab results, closed branches, sound rows |
| `firefox-palette-groups` | tab groups in the palette: Enter goes to the first tab, in another window and in a parked context |
| `firefox-undo-keeps-history` | Ctrl+Z after closing one tab: history, name, note, place and group come back |
| `firefox-reopen-keeps-page` | Ctrl+Z brings a tab back with its typed text and scroll position, and it does not count as viewed |
| `firefox-closed-windows` | a window that closes while the worker saves it, or while the windows of empty contexts are saved, leaves nothing by its ID in the worker's memory, and no window goes on waiting for its tabs |
| `firefox-bridge-v3` | native messaging: pair, read, apply with approval, auto-approval, open parked, Alfred |
| `extension-errors` | the run's list of errors has each error of a page, the popup and the worker once, and what the worker reported |
| `gone-errors` | what Chromium answers for a tab, window, group or closed tab that is gone counts as gone, and so does a tab that it does not unload for `tabs.discard`; any other failure is reported, also one that `compat.js` goes on after |
| `quit` | a user quits with two windows open, by Exit in Chromium's menu: the worker reports nothing and leaves no rejection without a catch |
| `refusals` | what `compat.js` refuses shows in the page's language (`--locale pl`), and the worker reports none of it |
| `host-not-found` | Settings' help when Chrome finds no host, or one that does not allow the extension, which names **Try again** as the button below it is labelled, and when the host fails; when the extension is too old for the host, it names Chrome's extensions page; `setup --browser chromium` connects it, and `doctor` names Chromium |
| `firefox-extension-outdated` | a host that is too new for the extension: Settings says to update the extension and names no control, and **Try again** gets the same answer; once the extension starts again, as after an update, it connects by itself; while no host runs, `contexts` says what to add to `doctor` for Chrome and Chromium |
| `firefox-setup-after-outdated-host` | after the extension refused a host as too old, Settings' help names **Try again**, and `setup --browser chromium` and `doctor` name the switch and that button as Settings shows them; once `setup` has registered the new host, no command repeats the old host's advice to update; pressing the button connects the new host, and `setup` pairs |
| `sidebar-tree` | opener nesting, row click, close, real side panel from the palette |
| `new-tab` | Ctrl+T opens a top-level tab, a link a child; Settings' place for new tabs, also after a worker stop |
| `duplicate-tab` | Duplicate tab from the sidebar and the palette: after the branch, unpinned, in the group, and a selection |
| `unload-tab` | a tab that is unloaded gets a new ID and stays the tab that it was: Unload tab from the sidebar, for one tab and a selection, and from the palette, and Chrome's own unloading (`chrome://discards`) leave its name, note, branch, folding, group and pin, the status line counts it, its context has it saved once, and so it is for a worker that starts anew |
| `unload-tab-same-id` | the same in a Chromium that keeps the ID of an unloaded tab (`WebContentsDiscard`) |
| `firefox-other-tabs-with-page` | a new tab whose page another tab has: the note in the sidebar, its menu, going to an open and a saved one |
| `reopen-closed-tab` | Reopen closed tab from the sidebar and the palette brings back the last closed tab, at its place |
| `reopen-own-window` | Reopen closed tab leaves tabs of another open window alone, also when tabs of both closed at once |
| `reopen-after-opening` | after a saved context was opened, Reopen closed tab skips the blank tab that its window started with |
| `restart-keeps-tree` | contexts, trees, names and notes after restarts, a crash, a reload of the extension and Reopen Closed Window; windows that look alike are left alone |
| `reopen-after-restart` | a closed tab whose window is gone comes back in the window that asked, also as its saved tab with its note |
| `firefox-own-addresses` | an imported context opens any address of the extension's own pages; Space and Enter then use no control that it names |
| `reopen-own-pages` | a reopened context opens Settings and a group page again, not the placeholder |
| `site-icons` | the sidebar and the palette show Chrome's own copy of a site's icon, also after it changed, without asking the site |
| `store-pictures` | takes the images of the store listing ([`store-listing.md`](store-listing.md)) |
| `sidebar-shortcut` | real Alt+Shift+S opens the side panel; Settings and the palette show the keys |
| `lifecycle` | binding survives a worker restart, real Alt+K opens the popup, park and reopen |

## Limitations

### Data

- **After a restart, windows are recognized by their pages.** Chrome gives windows and tabs new IDs when it brings them
  back, so `session-copy.js` compares them with its copy, by address, title and order. A window that shares less than half
  of its pages with the copy, or that could be either of two, comes back without its name, notes and tree. Its context is
  still saved, and can be opened next to it. The same goes for a reload of the extension and for Reopen Closed Window.
- **Windows come back only if Chrome brings them back,** with "Continue where you left off", Restore after a crash, or
  Reopen Closed Window. Changes of about the last second before a crash can be missing.
- **The copy is in the profile.** It has hashes of addresses and titles instead of the texts, and the values as they are,
  with names and notes. It covers all open windows, and up to 25 that closed in the last 7 days.
- **No containers.** `cookieStoreId` is absent, the container icons and commands do not show, and Sidebery imports drop container assignments.
- **Recently closed holds at most 25 entries,** Chrome's limit, so undo and closed branches reach less far back than
  in Firefox.
- **Reopen closed tab can skip a tab.** Chrome does not say in which window a tab closed, so the worker notes it. When a
  tab closes in the same moment as another window, or as a tab of another window that Chrome does not list as closed,
  nobody can tell whose it was. A new-tab page is such a tab, but the worker leaves out those that it saw open. While any
  of the windows the tab may be from is open, the command skips it and brings back an older one; the palette's search
  still finds it. A tab whose window is gone, for example after a restart, can be reopened in every window, after that
  window's own tabs. It goes to the window that asked, and is saved in that window's context. The reopened tab is always shown, also when it was not the current one as it closed.
- **A reopened tab is a new tab.** It gets a new ID, so its name, note and place in the tree are lost. Only a tab that is
  still saved in the window's context gets them back: the extension finds it by its address and title, if exactly one such
  saved tab isn't open. When the title has changed since, the context has the tab twice. Chrome's own Ctrl+Shift+T looks
  for no saved tab.
- **The note about another tab with the page can go away early, or show for a reopened tab.** Which tabs are new is known only
  until Chrome stops the worker, and Chrome's own Ctrl+Shift+T and Duplicate open tabs that look new.
- **A tab that is unloaded before its site answered has no address.** Chrome then gives neither an address nor where the
  tab was going. Its row keeps its name and note, and the context keeps the address that it had saved.
- **Closed items cannot be forgotten.** `forgetClosedTab/Window` do nothing, so the approval popup and branches that
  were undone stay in Chrome's recently closed list and its History menu.
- **Pages that failed to load are not marked.** Context Tree knows them by the icon of Firefox's error pages, and Chrome's have
  none. The tab shows Chrome's title, and tools don't get `failed`.

### Windows, panel and palette

- **Tabs reopen loaded.** Chrome cannot create a discarded tab, so reopening a large context loads every tab. One
  option is to discard each tab after it is created.
- **An address opened with Alt+Enter makes a child tab.** Chrome reports it like a link opened from the page.
- **Copies show for a moment.** Chrome shows every copy that Duplicate tab makes, so of several, the earlier ones flash
  by and count as just viewed.
- **The side panel cannot be closed or retitled from the extension.** Toggle sidebar and its shortcut only open it,
  and `setTitle` is a no-op, so the panel's title never shows the context's name.
- **Toggle sidebar may do nothing right after a page opens.** A page learns its window ID asynchronously, and
  `sidePanel.open` must run inside the key press or click, so it cannot wait for it.
- **The palette popup is set for all windows at once.** Chrome sets the action popup per tab or globally, not per
  window, so opening the palette in two windows at the same moment can show the wrong scope in one of them.

### Wording and setup

- **Every browser is called Chrome** in the pages, also Chromium. The command and the MCP server name the browser that
  runs the host. Texts about what only Firefox has stay in `extension/_locales` and never show here;
  `tests/chrome/test_wording.mjs` lists them, and fails when any other text names Firefox.
- **Only Context Tree's own extension pages are reopened,** such as Settings. Those of other extensions show the
  placeholder. Chrome would open and run them, and their addresses are the same for everyone, so an imported context could
  start something in another extension. In Firefox each installation has a random address.
- **`--browser` knows only the stable Google Chrome and Chromium.** Other Chrome channels, Chrome for Testing and other
  browsers built on Chromium read other folders. Settings shows Google Chrome's command there; copy the file it writes to
  the browser's own `NativeMessagingHosts` folder.
- **One native host at a time.** Firefox's and Chrome's hosts share `~/.context-tree/api.sock` and its lock, so only
  the browser that starts first gets the CLI. The other's bridge reports that another host is running. Setting
  `CONTEXT_TREE_SOCKET` in a wrapper script for one of them keeps them apart; `setup` cannot do this yet.
- **The native host allows two extension IDs:** the store's `hpdomopjhoclgoocnieamaakbfghnoho`, and the unpacked
  build's `dlnnjcldaipfcbliieliajbkgbbkhfpb`. Chrome treats them as two extensions with separate data.

### Distribution

- **Chrome Web Store:** not published yet. `node chrome/build.mjs --store X.Y.Z` makes the package to upload,
  `dist/context-tree-X.Y.Z-chrome.zip`, without the `key`. The store gives the extension another ID, which the native host does
  not allow yet, so the command and tools can't connect to a copy from the store. Chrome treats that copy as another
  extension, so contexts move to it only through a file.
- **Unpinned build inputs:** `rsvg-convert` comes from the system, and the test image uses floating Debian and Rust
  tags.

### Not yet verified

- **Service worker idle.** When the native host is installed, its port keeps the worker alive, so most users never
  hit worker restarts. Without the host, Chrome stops the worker after 30 s idle, and the in-memory caches are
  rebuilt on the next event. `lifecycle` covers this case. Timers that wait for approvals or deadlines do not survive
  a worker stop; long idle periods mid-operation are not tested.
- **macOS shortcut labels.** The palette and Settings show shortcuts as Chrome reports them; this was checked only on
  Linux.
