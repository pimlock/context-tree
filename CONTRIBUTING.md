# Contributing to Context Tree

## Prerequisites

- **Firefox** (for manual testing)
- **[mise](https://mise.jdx.dev/)**, which installs the rest at the versions in [`mise.toml`](mise.toml): Node.js, Python with uv, Rust with `rustfmt` and `clippy`, biome, actionlint and hk, plus zig, cargo-zigbuild and GoReleaser for release builds. CI and the release workflow use the same file.

```sh
mise install
```

Then run commands through mise (`mise exec -- scripts/test.sh`), or [activate it in your shell](https://mise.jdx.dev/getting-started.html#activate-mise) so the pinned tools are on `PATH` inside the checkout.

## Test in a temporary Firefox profile

This section is for a person who looks at the extension by hand. Agents don't run `web-ext run`, and run `scripts/try.sh` only when the user asks for it; their own checks run in [the Linux VM](#end-to-end-checks-in-real-firefox).

Run from the repository root:

```sh
mise exec -- npm --prefix scripts/web-ext ci --ignore-scripts   # once, and after an update of web-ext
mise exec -- web-ext run --source-dir extension
```

`web-ext` launches a separate Firefox window with the local extension loaded into a fresh profile, leaving your regular Firefox profile untouched. Saving a file under `extension/` reloads the add-on automatically; press **R** in the terminal to reload manually, or **Ctrl+C** to stop.

`web-ext` looks for release Firefox. With only Developer Edition installed, add `--firefox=deved`.

To keep your test contexts between runs, use the profile made for that:

```sh
scripts/try.sh                    # this checkout
scripts/try.sh ../other-worktree  # another checkout, same profile
```

It installs the checkout's extension in a separate Developer Edition or Nightly profile, next to your everyday Firefox. Quit and run it again after changing code. See `.agents/skills/try-extension/SKILL.md`.

If you prefer an existing test profile, open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and select `extension/manifest.json`.

### Manual smoke checklist

Open **Context Tree** from Firefox's sidebar menu and verify:

1. Click the pencil at the top of the sidebar and save a context name. Confirm both the sidebar and Firefox's sidebar header update. Rename it, press **Esc** while editing, and confirm the previous name stays. Click a tab row and press **/** to confirm search receives focus.
2. Open enough tabs to scroll. Right-click a tab → **Pin tab**, scroll down, and verify its shortcut stays pinned below the header. Right-click the shortcut → **Unpin tab**. Drag the sidebar as narrow as Firefox allows and confirm that pinned tabs and the actions of selection mode are icons with tooltips, that a top-level tab with a note that plays sound still shows about 12 characters of its title and its **×** in the default density, also while a scrollbar takes up width, and that no button label wraps in the rename, note and move dialogs. Switch to a tab whose row is out of view with **Ctrl+Tab** and confirm the list scrolls to it.
3. Visit two pages in one tab, right-click it → **Duplicate tab**, and press **Back** in the copy to verify history is preserved. Duplicate a tab with child tabs and verify that the copy sits after the last of them in Firefox's tab bar too.
4. Click **+ New tab** after the last row and verify it opens and selects a new tab.
5. Open the command palette (**Control+Command+K** / **Alt+K**) and try **New tab**, **New tab below**, **Reload tab**, **Mute tab**, **Reopen closed tab**, **Duplicate tab**, **Pin tab** then **Unpin tab** (only the one that applies is listed), **Rename this context**, **Park context** (in a named and an unnamed window; also click the sidebar's park button in an unnamed window, which asks for a name first), and **Select tabs in the sidebar** (both with a sidebar selection and with the active tab alone). With one tab selected in the sidebar, run **Add note…** and **Unload tab** and confirm they act on that tab, then run **Select visible tabs** and **Choose sidebar density…** and confirm the sidebar changes.
6. Right-click a tab → **Move tab to…**, type part of a context name, highlight the context with **Up** or **Down** if it is not highlighted already, press **Enter**, and confirm the tab moved. Reopen it, type a name that matches nothing, and confirm the only choice is **New context “…”** with that name. Type this context's own name instead, confirm **Move** is disabled when no other context matches, and close the dialog with **Esc**.
7. In **Settings → Shortcuts**, press the key shown for **Search tabs** and confirm the palette opens on **Tabs**; close it, click the toolbar button, and confirm it opens on **Contexts**. View two tabs, press **Control+Command+U** / **Alt+U** on a page and in a text field, and confirm it goes back and forth between them and types nothing.
8. In the palette, type `#` + query, press **→** on a tab, try **Move to…**, step back with **←**, and close it with **Esc**. Turn on **Parked contexts**, hover a parked tab's result, and confirm its **×** doesn't cover the age badge; click it and confirm the palette says "Removed 1 tab from “…”." with the context's name. Type `@`, press **→** on another context, and rename it.
9. Run **Toggle sidebar** from the palette with **Enter** and with the mouse, and confirm the sidebar hides and shows. Open Firefox's bookmarks sidebar, press **Control+Command+S** / **Alt+Shift+L**, and confirm Context Tree replaces it. Press the key again and confirm the sidebar hides.
10. Have a paired client propose a batch (`context-tree apply`). Confirm that the toolbar button shows **1** in every window, also when Firefox is full screen, and that hovering says a request is waiting. Click the button, then the line about the request, and confirm the approval screen opens. Reject the request and confirm the number goes away. Run **Approve action** in a named window. Confirm the approval screen opens in its own window, the sidebar of the named window shows no new tab, and running the command again focuses the same window. Run **Action event log**, click **Review pending actions**, and confirm it focuses that window too.
11. Press **Shift+F10** on a tab in a short window and confirm **End** scrolls the menu to **Reopen closed tab**. Close a tab, choose **Reopen closed tab**, and confirm it returns to its place in the tree. Right-click a parent → **Close branch**, choose **Reopen closed tab** until every tab is back, and confirm the branch is whole, in the same order in the sidebar and in Firefox's tab bar. Close the branch again, run **Undo close branch**, press **Ctrl+Shift+T** (**Command+Shift+T** on macOS), and confirm no tab of the branch opens a second time. Close a parent with **Ctrl+W** (**Command+W** on macOS), confirm its children move under its parent, then reopen it and confirm they go back under it, in the same order in the sidebar and in Firefox's tab bar. Close the parent again, move one child above the other with **Alt+Shift+Up** (**Option+Shift+Up** on macOS), reopen the parent, and confirm both go back under it in the new order. In a window whose tabs are one branch, **Close branch**, **Undo close branch**, press **Ctrl+Shift+N** (**Command+Shift+N** on macOS), and confirm no second copy of the window opens. Do it again in the other order (**Close branch**, **Ctrl+Shift+N**) and confirm the palette no longer lists **Undo close branch**. Focus the current tab's row, press **Delete** (**⌫** on a Mac), and confirm that **Command+Z** / **Ctrl+Z** brings the tab back without a click, and that the next arrow key moves in the list. Close the current tab from the palette and confirm that you can go on typing there.
12. Right-click a pinned tab → **Rename tab…**, save a short name, and confirm the row and the pinned shortcut show it and hovering shows the page title. Search the sidebar for a word of the page title, then choose **Use page title** in the dialog. If you have a group page imported from Sidebery, rename it and confirm its heading and Firefox's tab title change too. Play a video in a tab, confirm its row shows a speaker, click it, and confirm Firefox's tab strip shows the tab muted. Unmute it from the palette and confirm the sidebar's "Muted 1 tab." message goes away; any other message goes away by itself after about 8 seconds. Search `#` in the palette and confirm the playing tab's result shows the same speaker.
13. With the sidebar open, go to **Settings → Appearance**, pick **Compact**, then **Comfortable**, and turn on **Show lines between tabs**. Confirm the sidebar panel changes after each click without reopening it. Restore **Default** and turn the lines off. Click a tab with child tabs and confirm that they stay, click it again and confirm that they hide, and again that they show. Double-click such a tab from another tab and confirm that its child tabs stay. Change **Collapse button** and confirm that the site icons of top-level tabs stay in one column.
14. Add a note to a tab and to a nested tab. Turn on **Settings → Appearance → Always show notes** with the sidebar open and confirm both notes appear under their rows without note icons, and that the tab menu has no **Show note**. Make one note longer than three lines, click **more** and **less** under it, drag the sidebar narrower and wider, and confirm the control is there only when lines are hidden. Run **Hide all notes** from the palette and confirm the notes and their icons return to hidden. Add a context note with a web address, click the note button and confirm that the note opens under the toolbar, that clicking the address opens one new tab, and that **Hide context note** in the palette closes the note.
15. Turn off **Settings → Tabs and contexts → Ask before parking a context**. In a context window, type into a page that warns before closing (for example, a GitHub comment box), then click the sidebar's park button. Confirm Firefox asks before leaving the page and that, while it asks, the sidebar of another window still works. Choose **Stay on page**, and confirm the window stays open, the sidebar says the tabs were saved but the window is still open, and the sidebar and palette keep working. Turn the setting back on with **Ask before parking** in the palette.
16. Right-click a tab with children → **Add to new group…**, name it, and confirm that Firefox's tab bar shows the same group in the same color. Drag another tab onto the group's name and one to the group's bottom edge, and confirm that the whole group lights up first and that neither becomes a child. Drag one out just below the group, and drag the group's name past a tab. Rename and collapse the group from Firefox's tab bar and confirm the sidebar follows. Add a group note, run **Close group** and then **Undo close branch** from the palette, park and reopen the context, and confirm the group is back with its note each time.
17. Right-click a tab → **New tab in container…** → **Work** and confirm that the new tab has Work's icon in the sidebar and Work's color in Firefox's tab bar. Give a tab a note and a child, choose **Reopen in container…**, and confirm that it keeps its place, note, and child. Create a container in Firefox, park a context with a tab in it, delete the container, reopen the context, and confirm that the tab opens without a container and the sidebar says so.
18. In a new profile, install a signed build, or an `.xpi` in Developer Edition with `xpinstall.signatures.required` off. Confirm that **Getting started** opens once, that naming the window, opening a link in a new tab, dragging a tab and parking check their steps, and that a restart of Firefox does not open the page again. A temporary add-on (`web-ext run`, `about:debugging`) never opens it: use **Settings → Getting started → Show the steps**.
19. In a new profile, pair a tool (`context-tree pair test`) and click **Approve**. Confirm that Firefox asks about browsing activity and website content, that **Deny** leaves the request waiting and says why, and that **Allow** pairs the tool. Then turn both off under **Permissions and data** in Firefox's Add-ons Manager, and confirm that `context-tree contexts --client test` fails with an error that names Settings, and that **Allow in Firefox…** there makes it work again.
20. In **Settings → Tabs and contexts**, click **Save file** and confirm that a file named `context-tree-` with today's date is in the downloads, also with Firefox's **Always ask you where to save files** on. Click **Choose file…**, pick it, and confirm that everything is **already here**. Pick it in a new profile, tick **Create the missing container** if it is there, click **Load**, and confirm that the contexts are parked, open with their groups, notes and containers, and that **Undo** right after loading takes them away again.

> **Command palette rule:** When adding or changing any user-facing action in a menu, button, or other control, add or update an equivalent command in the command palette using the same underlying operation (see [`AGENTS.md`](AGENTS.md)).

## Automated checks

Run the full suite:

```sh
scripts/test.sh
```

Or run individual checks by name, e.g. `scripts/test.sh js python`:

| Check | Command | Requirements |
| --- | --- | --- |
| `js` | `node --test tests/*.js` | Node.js |
| `js-closing` (opt-in, CI runs it) | `CT_ANIMATED_CLOSES=1 node --test tests/*.js`: a tab that a test closes stays in the strip for a while, as with Firefox's closing animation | Node.js |
| `jslint` | `biome check --error-on-warnings` | biome |
| `types` | `node scripts/typecheck/check.mjs`, then its own tests in `tests/typecheck`. Installs the locked TypeScript from `scripts/typecheck` first. See [Type check](#type-check) | Node.js |
| `python` | `PYTHONPATH=bridge:tests uv run --locked python -m unittest discover -s tests` | Python, uv |
| `pylint` | `uv run ruff check`, `uv run ruff format --check`, `uv run mypy` | Python, uv |
| `lint` | `web-ext lint --self-hosted --source-dir extension`, then `scripts/build-listed.sh --check`. Installs the locked web-ext from `scripts/web-ext` first | Node.js |
| `rust` (opt-in) | `cargo fmt --check`, `cargo clippy`, `cargo test` and `cargo build --release` in `native-rs/`, then the Python contract, MCP, Alfred and install-script tests against the release binary | Rust, Python, uv |

All of them come from `mise.toml`.

`rust` is not part of the default run. The Python tests of the binary skip when `native-rs/target/release/context-tree` is missing, so run `scripts/test.sh rust` after changing `native-rs/`, `alfred/` or `scripts/install.sh`. CI runs it as its own job.

### Pre-commit hook

[`hk.pkl`](hk.pkl) configures fast staged-file lint and format checks using [hk](https://hk.jdx.dev/) and the pinned tools in `mise.toml`:

- JavaScript: `biome check --error-on-warnings` on staged files covered by `biome.json`
- Types: `node scripts/typecheck/check.mjs` when a script or page in `extension/`, a script in `chrome/` or the check itself is staged. It checks all of them, in about a second
- Python: `uv run --locked ruff check` and `uv run --locked ruff format --check` on staged `.py` files
- Rust: `cargo fmt --check` when `native-rs/` `.rs` files are staged

Install the git hook once per checkout (or pass `--global` on Git 2.54+ to enable `hk` across repositories):

```sh
mise exec -- hk install
```

`HK_MISE=1` in `mise.toml` configures the installed hook to invoke `mise x`, so the pinned tools are used even when `mise` is not activated in the shell. You can also run the same checks or apply safe fixes on demand:

```sh
mise exec -- hk check        # check modified files
mise exec -- hk check --all  # check all files
mise exec -- hk fix          # apply formatting and safe fixes
```

To skip the hook for a single commit, run `HK=0 git commit` (or `git commit --no-verify`).

### Type check

`node scripts/typecheck/check.mjs` checks every script in `extension/` with TypeScript (`allowJs`, `checkJs`, `noEmit`, without `strict`). Nothing is built: the extension ships the same plain files. The first run installs the locked TypeScript into `scripts/typecheck/node_modules`, and so does the first one after its lockfile changed.

```sh
node scripts/typecheck/check.mjs           # everything
node scripts/typecheck/check.mjs sidebar   # one project
node scripts/typecheck/check.mjs --list    # the projects and their scripts
```

- **Projects.** Scripts that load together share one global scope, so each place that loads scripts is a project of its own: the background, from `background.scripts` in `manifest.json`, and each page, from its script tags. A script that several of them load is checked in each. A name that a page's script uses has to come from a script of that page: `contextTreeError` is an error in the sidebar, which does not load `errors.js`, also inside a function that the sidebar never calls. Move such a function to a script that only the background loads, or load what it needs. The scripts that the Chrome build puts in the place of one in `extension/` (`chrome/site-icons.js` and the like) are checked in a second copy of each project that loads one, named `chrome-…`.
- **A new script** is checked once the manifest or a page loads it, and the check fails for a script that nothing loads. Where TypeScript cannot tell a type, say it in JSDoc on the function: `/** @param {TreeTab} tab */`. A parameter that is taken apart, as in `function place({tabId, targetId})`, requires every one of its fields from each caller, unless a `@param` says which are optional. Give a `@param` to each parameter before it too, as they are matched by position then.
- **Names that the browser has.** A page's scripts share their global scope with `window`, and the check uses TypeScript's own DOM types. So a top-level `const status`, `let name`, `class History` or `function status()` fails with "Cannot redeclare block-scoped variable" or "Duplicate identifier": pick another name, such as `statusLine` in `contexts.js`. A name that `window` has and no script of the page declares is the browser's: a bare `status` is `window.status`, a string, and fails only where a script uses it as something else. A top-level function named like one of the browser's functions (`function close() {}`) passes, and so does a `var` of the browser's type (`var status = ""`), so look out for those yourself.
- **Shapes that cross files** are in `scripts/typecheck/types/shapes.d.ts`: `TabNode`, `TreeTab`, `SavedTab`, `SavedContext`, `GroupRecord`, `Reply` and a few more. `readTabNode()`, `windowTree()` and `contexts()` in the background return them, so a misspelled field is an error. Add a field there when a script starts to rely on it. `Methods` declares the parameters and the result of every method of [the internal API](#the-internal-api), so a page's `call("tree.get")` gives rows whose fields are checked. What only one page has goes in `scripts/typecheck/types/<project>/`. Declarations never go in `extension/`, where they would ship.
- **Two IDs of a tab.** `StableTabId` is the ID that Context Tree gives a tab, a text, and `NativeTabId` is Firefox's, a number. A row of `tree.get` has them as `id` and `tabId`. A row of `palette.tabs` and the parameters of the methods have the stable one as `tabId`. The two types don't pass for each other, and a plain text or number passes for neither: where one is read from the page, such as from `dataset`, say which it is, `/** @type {StableTabId} */ (row.dataset.tabId)`. A new `crypto.randomUUID()` passes for a stable ID.
- **Elements.** `$("filter")` and `document.getElementById("filter")` have the type of the tag with that ID in the page's HTML, so `.value` needs an `<input id="filter">` there. For an element that is found another way, say what it is: `/** @type {HTMLElement} */ (menu.querySelector("button"))`. A handler that reads `event.target` as an element takes `/** @type {ElementEvent<MouseEvent>} */ event`. Biome's formatter moves a cast that is the first thing inside parentheses to the whole of their content, so don't start a parenthesis with one.
- **An API that Firefox has and the types don't.** The types of `browser` come from `@types/firefox-webext-browser`, which lags behind Firefox. Declare what is missing in `scripts/typecheck/types/firefox.d.ts`, in the namespace or interface that Firefox documents it in, with the Firefox version, and take it out when an update of the package brings it:

  ```ts
  declare namespace browser.tabs {
    interface Tab {
      /** The split view the tab is in. Firefox 149. */
      splitViewId?: number;
    }
  }
  ```

  What only the Chrome build's shim adds to `browser` goes in `chrome-build.d.ts` beside it.
- **Turning the check off.** `@ts-nocheck` and `@ts-ignore` fail the check, in a line comment and in a block comment. `// @ts-expect-error` needs its reason on the same line, and is for what TypeScript cannot follow, such as booleans that subtract in a sort. It is never for a name that TypeScript cannot find. The check prints how many there are.
- **Promises that nobody waits for.** In the background's scripts (the `background` and `chrome-background` projects), the check also fails for a promise whose value nobody takes and whose chain has no handler for a rejection, with the file and the line: `void save();`, `save();`, a listener or a `setTimeout` callback that is `async` or returns a promise, and the like. `scripts/typecheck/floating.mjs` finds them with the types of the same projects, and its first lines say which shapes it finds and which not. End such a promise with `.catch(reportUnlessGone("where"))` (see [Errors in the background](#architecture--testing-notes)). One that cannot reject, as every call in it that can fail has its own catch, goes in `scripts/typecheck/floating-allowed.mjs` with that reason, by the start of its line. An entry there whose place has got a catch or is gone fails the check too, as it would allow the next promise on a line that starts the same way. A listener that the browser waits for, such as that of `runtime.onMessage`, is no such place: the page that asked gets its rejection. Page scripts are not looked at: a page shows or logs its own failures.
- **Not checked.** `strict` is off, so a parameter without a type is `any`, and `null` and `undefined` pass for everything. The scripts that only the Chrome build has (`chrome/compat.js`, `chrome/session-copy.js`, `chrome/replaced-tabs.js`) are not checked, as they need the types of Chrome's own API. Nor are `tests/` and `scripts/`.

### The internal API

The extension's own pages ask the background with `browser.runtime.sendMessage({v: 1, method, params})` and get `{ok: true, result}` or `{ok: false, error, code, params}` (`Reply`). Two lists have every method:

- `METHODS` in `extension/background.js` is the table: one line for each method, with the function that answers it. `request()` runs them one at a time (see [the queue](#architecture--testing-notes)), counts the method for the analytics page and notes the getting-started steps by its name, and reports an error that nobody expected. A line calls its function by name when the request arrives, so a test or a scenario can still replace that function.
- `Methods` in `scripts/typecheck/types/shapes.d.ts` declares the `params` and the `result` of each one.

The type check holds them together. A method that only one of them has is an error, and so is a function of the table that reads a parameter that its method lacks or returns another result. In a page, `call("tab.pin", {tabId, pinned})` is checked for the name, the parameters and what the page does with the result. The `call` of the sidebar and of the palette adds the page's `windowId`, so those two leave it out (`WindowParams`). The archive page and Settings send the parameters as they are (`MethodCall`).

To add a method:

1. Declare it in `Methods`, with a comment for what its name does not say. A row or a result that more than one script reads gets an interface of its own, next to `PaletteTab` and `ContextRow`. A method without parameters, or with nothing to return, says `Empty`: any value passes for `{}`, so that would check nothing.
2. Write the function next to the code it belongs with, and annotate it: `/** @param {MethodParams<"tab.pin">} params */`. It gets what the page sent, which nothing has checked: refuse what is wrong with `invariant(condition, "errorCode")`, as the functions there do. A function that internal callers give more than a page may send says so in its own type (`closeTabs`).
3. Add the line to `METHODS`.
4. Test it through `request()` (`tests/helpers/firefox.js`), and describe it in `docs/src/content/docs/reference/internal-api.mdx`.

The other messages are declared the same way: `PageMessage` is what a page sends the background, each kind known by its key (`approvalScreen`, `stableIdOf`, `actionSettings`, `apiSettings`, `bridge`, or a request for a method), and `Broadcast` is what the background tells every page (`windowClosing`, `tabNodeChanged` and the like). A script says which one it sends, `sendMessage(/** @satisfies {Broadcast} */ ({windowClosing: windowId}))`, and a listener which one it reads, `(/** @type {Broadcast} */ message) => …`.

`PAGE_MESSAGES` in `background.js` lists the kinds of `PageMessage` with who may send each (`SENDERS`), and `routeMessage` answers a message by it. This is a security boundary: only Settings may approve what a tool asks for and change what tools may do, and the event log may only read their history. `tests/test_message_senders.js` sends every kind from every page of the extension and from senders that are not the extension, and compares each answer with `tests/fixtures/message-senders.json`, which holds the answers of the listener from before the list existed. An answer is the reply, what changed in storage and in the browser, and which functions of the background ran with which arguments, as what Settings' messages do first is only in memory: a refused sender has to have run nothing. A function that the routing starts to call goes on the test's list of those. A new kind, a new page or a changed rule fails the test until the file says what is meant: add the message or the sender to the test, run `CT_WRITE_SENDER_ANSWERS=1 node --test tests/test_message_senders.js`, which writes the file with the answers of the code as it is, and read the diff. Every answer in it that changed or is new has to be the one you mean.

### The native host (`context-tree`)

`native-rs/` is one Rust binary: the native messaging host Firefox starts, the command line, the MCP server (`context-tree mcp`, behind the default `mcp` feature) and the Alfred backend. Build it and register your build with Firefox:

```sh
(cd native-rs && cargo build --release)
native-rs/target/release/context-tree setup
native-rs/target/release/context-tree doctor
```

`setup` points Firefox at the binary it runs from, so run it again with the released binary (`context-tree setup`) to switch back. `tests/bridge_fixture.py` plays a fake extension over native messaging, so the contract tests need no Firefox.

The local API's schema is `api/v3.schema.json`, and `api/README.md` describes the transport. After editing the schema, regenerate the extension's copy and run the schema tests:

```sh
node scripts/api-schema.js
scripts/test.sh js python
```

Update `docs/src/content/docs/reference/api.mdx` when a method, field or error code changes, and `internal-api.mdx` beside it for the methods of the extension's own pages (see [The internal API](#the-internal-api)).

To build the Alfred workflow from a checkout, run `scripts/alfred.sh --open`. Releases attach the same `Firefox-Contexts.alfredworkflow`.

### End-to-end checks in real Firefox

`tests/e2e/` drives the unpacked extension in a headless Firefox with a fresh profile over WebDriver BiDi, and saves screenshots and console errors. Run it in a container:

```sh
node tests/e2e/vm.mjs doctor                               # what is missing
scripts/test.sh e2e                                        # smoke scenario
node tests/e2e/vm.mjs run path/to/scenario.mjs --out DIR
node tests/e2e/vm.mjs run --all                            # every scenario, close to an hour; CI runs them for you
scripts/test.sh e2e-all                                    # every scenario as CI runs them, here two at a time: a failed one runs once more
```

On macOS this needs Colima and the Docker command (`brew install colima docker`). `vm.mjs` creates and starts a Linux VM of its own, the Colima profile `ct-test` (up to 6 CPUs and 12 GB of memory, 40 GB of disk), and leaves your other Colima profiles, Docker context and containers alone. `colima stop ct-test` frees its memory. On Linux it uses the local Docker. The first run builds an image and the native host, which takes a few minutes; after that a short scenario takes about 5 seconds. Each run copies this checkout, with uncommitted changes, into a container of its own, so worktrees don't get in each other's way. At most two runs have a browser at the same time; others wait.

`--browser chrome` runs the scenarios of the experimental Chrome build in Chromium, in the same VM and by the same rules. See [`chrome/README.md`](chrome/README.md#testing).

Each change to an image's files leaves the old image, about 2 GB, in the VM. `node tests/e2e/vm.mjs clean` removes the old images of the harness, the Chrome scenarios and the desktop, and nothing else: it keeps this checkout's images, those a container uses, and every image of another project.

`e2e` and `e2e-all` are opt-in and not part of the default `scripts/test.sh` run. See `.agents/skills/verify-extension/SKILL.md` for writing scenarios.

**Every scenario runs in CI**, in the **Firefox scenarios** workflow (`.github/workflows/e2e.yml`): on each push to `main`, on demand, and on a pull request that changes what a scenario runs (`extension/`, `tests/e2e/`, `tests/vm/`, the pinned Firefox, the native host and the few scripts that scenarios call; the workflow lists the paths). So run locally only the scenarios your change needs, and leave the full set to the workflow: the VM is shared by all checkouts, and a full run keeps the others waiting. It runs `scripts/test.sh e2e-all` in the same container as on your computer, three scenarios at a time (`CT_MAX_FIREFOXES` in the workflow), and takes about 21 minutes: 2 to build the image and the native host and 19 for the scenarios, which take about 55 minutes one at a time. It is not a required check, so look at it before you merge.

- A scenario that fails is run once more. If it fails again, the run fails. If it then passes, the run passes, and the summary and a warning on the run name the scenario under **Passed only when run again**: treat that as a finding, not as noise. No scenario is left out.
- The run's summary lists each failed scenario with its error. The reports and screenshots of those runs, also of a first try that was run again (`<name>-try1`), are in the run's `firefox-scenarios` artifact for 7 days. They hold only what the scenarios made in the harness's fresh profile.
- `node tests/e2e/vm.mjs run … --retry N --summary FILE` does the same for any list of scenarios.

**No test starts Firefox on macOS.** Many launches in a row hang macOS's `launchservicesd`, and with it the whole Mac. `tests/e2e/drive.mjs` and `tests/perf/bench.mjs run`, which start Firefox on the computer they run on, are what runs inside the container and in CI, and they refuse to run on macOS. The VM can't show macOS shortcuts, fonts, or menus. For a check that needs those, prefer opening Firefox by hand (`scripts/try.sh` or `web-ext run`, which are for people and not affected). A person who really has to run a scenario on a Mac finds out how in `tests/e2e/guard.mjs`.

### Agent desktop

`tests/desktop/` runs Firefox Developer Edition and the extension on a Linux desktop in a disposable container. Agents operate the whole window with real mouse and keyboard input, including the sidebar panel, toolbar popup, shortcuts, and Firefox's own menus, which the end-to-end harness cannot reach. It needs the same things as the end-to-end checks and, on macOS, runs in the same VM:

```sh
node tests/desktop/desktop.mjs             # list the commands
node tests/desktop/desktop.mjs start --view   # also prints a local URL for watching
scripts/test.sh desktop                    # check the desktop itself, and the keyboard after closing a tab
```

It is for agent and exploratory testing, not CI. See `.agents/skills/explore-in-desktop/SKILL.md`. `policies.json` turns off updates of the extension; otherwise Firefox replaces the checkout's `0.0.0` with the published release about 30 seconds after it starts. Commands that read the screen fail if the installed files are not the ones the session started with. The next start rebuilds the image after any file in `tests/desktop/image` changes.

**Updating Firefox.** The desktop image, the end-to-end image (`tests/e2e/image`) and the nightly benchmark (`.github/workflows/perf.yml`) install the same Firefox Developer Edition build with `tests/desktop/image/install_firefox.sh`. It refuses a tarball whose SHA-256 differs from the one committed in `tests/desktop/image/firefox.sha256`, which pins the version and one hash per architecture (`x86_64` for CI, `aarch64` for containers on arm64 hosts such as Apple silicon). To bump it, replace both lines in one PR:

```sh
v=164.0b1  # the new version
base="https://download-installer.cdn.mozilla.net/pub/devedition/releases/$v"
curl -fsSL "$base/SHA256SUMS" | grep -E "  linux-(x86_64|aarch64)/en-US/firefox-$v\.tar\.xz$" > tests/desktop/image/firefox.sha256
```

Then check those hashes before committing them: download the two tarballs and compare `sha256sum`, and verify `SHA256SUMS.asc` with Mozilla's release signing key (`gpg --verify SHA256SUMS.asc SHA256SUMS`). Say in the PR how you checked them. `tests/test_firefox_pin.js` checks that both lines pin the same version. A new Firefox shifts every benchmark metric (see `.agents/skills/measure-performance/SKILL.md`).

GitHub Actions runs the default checks on every push to `main` and every pull request (`.github/workflows/ci.yml`).

### Architecture & testing notes

- **JavaScript lint and format**: Biome checks the JavaScript in `extension/`, `scripts/` and `tests/`, using `biome.json`. When `jslint` fails, it prints the command that applies formatting and safe fixes. Extension scripts share globals across files, which Biome cannot see, so in `extension/` it does not look for undeclared names. The [type check](#type-check) does that, for each place that loads scripts on its own. If Biome reports a shared function as unused in the file that declares it, add that file to the last override.
- **Python dependencies**: Python is left for the Sidebery importer and the tests. `uv run` installs the `dev` dependency group from `pyproject.toml` (`lz4`, `jsonschema`, `ruff`, `mypy`) into `.venv`. `bridge/sidebery.py` keeps its dependency in a PEP 723 header, so `uv run bridge/sidebery.py` runs in an isolated environment.
- **JavaScript test harness**: Tests load the extension's plain scripts into a Node `vm` context without launching Firefox. `tests/helpers/firefox.js` provides the simulated WebExtensions browser (`createFirefox`) and loads background scripts in `manifest.json` order (`loadBackground`). Test behavior through the public entry points (`request()` for the internal API, `tests/helpers/native.js` for the local API, and captured browser events). Page scripts load via `loadScript` with only the globals they need.
- **Saved contexts**: `extension/context-store.js` owns them in `storage.local`. Each context has a key of its own, `context.v1.<id>`, and `contextIndex.v1` lists the IDs in their order, with the schema of what is stored, so a save writes one context and `storage.onChanged` names the one that changed. The background reads them once when it starts and keeps them in memory. Read them with `contexts()`, whose result is frozen: build a new context and hand it to `saveContext()`, or to `storeContexts()`, which also takes the keys of other modules that must change in the same write. A context can have any text as its ID, also a name of what every object has, such as `constructor` or `__proto__`. So what `contexts()` returns has no prototype, and `items[id]` and `id in items` find only a context that is stored; make a copy of it, or any other object by the ID of a context, with `ownById()`, and with `{...items}` or `{}` only when it is read by no ID that was not put into it. `archivedContexts()` and `usageFor()` return such an object too, and what is stored of them is handed to the browser as a plain object (`{...archived}`). Firefox gives back no key of a stored object that has such a name (163; Chromium does), so a context with such an ID is archived under a new one. A list of all contexts (`context.list`) goes through no saved tab of a context that is not open: what it says of one from its tabs, so far when one of them was last used (`latestTabUse()`), is worked out once, where the store freezes the context, and kept with that frozen object. Add what else such a list needs there, not as a loop over `tabs` in the list. Sending a saved tab to a page costs far more than reading it, so the palette asks for its tabs (`palette.tabs`) in parts: those of the windows when it opens (`parked: false`), all tabs of the parked contexts only once its results list them (`parked: "only"`), and those of one parked context for its preview (`contextId`). No other script may name the store's keys: `tests/test_context_store.js` and the simulated browser fail when one does. The benchmark reads them where it waits for an auto-save, and puts the contexts back under `contexts.v1` to time the move (`tests/perf/workloads.mjs`); both also work for a reference that still stores `contexts.v1`, and a new layout has to be added there. `createFirefox({contexts})` seeds `contexts.v1`, where versions up to 0.37.0 kept all contexts, so every test starts with the move from it. A test reads what is saved with `savedContexts(firefox.storage)` and changes it with `changeSaved()` of `loadBackground`; a scenario uses `ctx.savedContexts(page)` and `ctx.changeSaved(page, change)`.
  - **The move from `contexts.v1`**: the first start stores every context under its key in one write, together with `contextsBackup.v1` (`{contexts?, archived?, later?}`: the old value, the archive if the move repaired a tree in it, and under `later` what is no context), reads the new layout back, and only then removes `contexts.v1`. A value in `contexts.v1` that is no context (no object with a list of `tabs`) is stored as none: at the first move it is part of the backup's `contexts`, and from a later `contexts.v1` it goes to the backup's `later`, as `{id: value}` or, when the whole old value is no list of contexts, as that value. One that an earlier build of the store listed is taken out of the index at the next start, added to `later` as `{id: value}`, and reported (`start: read the saved contexts`). A backup that is made only for such a value has `later` and no `contexts`. `storeContexts()` refuses to save what is no context. The backup is removed 14 days after it was made or last got a value under `later`, at a start or with the next write.
  - **What a stored context is**: a context has a `name` that is text and a `tabs` array in which every tab is an object (`isSound`); names are compared and sorted as text everywhere, and the rules for a tree read each tab's ID. No release stores anything else: the tests of all 40 releases up to 0.37.0 store 337,433 contexts with 1,503,909 tabs, each context under a name that is text and not empty, each tab an object with an ID that is text. So a tab is judged by nothing but being an object: one without an ID or an address is kept as it is. The move stores a context as the store keeps one (`keptOf`): one without a name gets "Without a name" in the browser's language (the message `fileUnnamed`), under a free name; what is no tab is left out of the list, and as such a value has no ID, no tab is under it. A tab whose parent is no tab of the context stays as it is, as in any saved tree. If this leaves out more than nothing at all (`null` or `undefined`), the context as it was is in the backup: in `contexts` at a first move, and else under `later` as `{id: context}`, for 14 days from then. Such a context is never the same as the stored one: the index remembers it by the digest of `{cut: context}`, so it is kept once, and again when what was left out changes. One without a name is the same as the stored one whatever that is called. A context of the index that is not like this, as an earlier build of the store could have stored it, is stored again under its ID at the next start, in one write with the backup (`repairContexts`). Both report once (`start: read the saved contexts`), and a start after that writes nothing. `storeContexts()` refuses such a context (`checkStorable`), so a mistake in a caller fails at the save. The archive is not the store's: `archive.list` lists an archived context without a name under that name and without what is no tab, and leaves out an entry that is no context; `archive.restore` restores one as the store keeps it, unless that would leave out more than nothing at all, which the store refuses; all of it stays stored.
  - **A key of a removed context**: the index lists it under `removed` until the key is gone, and the start removes what is left. When an ID of the index has no value at a start, such a key can hold the only copy of what the user wrote: the start made a copy of a context that an older version had archived, listed the context as removed, and the browser did not store the copy. So that start removes no such key that holds a context, and lists the context again under its ID (`relistLeftContexts`), unless the archive has the same one under that ID. It reports that once. The move then meets it like any stored context and makes the copy again; without `contexts.v1` it stays, next to the archived one. A context that the user removed, whose key a crash left, is back in that case too.
  - **When the contexts can't be read**: if the move or the first read fails, the store does nothing: every request that needs them fails with `contextsNotRead`, and nothing is written. The sidebar and the palette show its text (the contexts are still stored; free disk space or restart) as their notice (`extension/page-notice.js`): above the open tabs, which `tree.get` and `group.list` read without the saved contexts, and above the results, where the palette then lists only commands. The window's name is not shown, and the name, note and park controls are off. Both pages ask again every 5 seconds and are back by themselves. The Archive page and Settings show the same notice where their content starts, and ask again too (`createContextsNotice`). `tests/e2e/scenarios/contexts-not-read.mjs` gets a real Firefox into this state. What is about open tabs alone goes on without the saved contexts (`contextsIfRead`): `tab.close` and `group.close` for a window's tabs, `palette.tabs` for the open tabs (this window's, or all with `parked: false`; each row then has `contextUnknown`, as its window is not known to have no name), `palette.groups`, `tab.reveal` by the window, and `branch.undo` into the window that the tabs closed in. Such work reads, saves and compares nothing of a context, also when the contexts are read before it ends: a close that started without them empties no context, and its undo record has no time of a save. A tab that closes then is noted as closed by the user in its window's value, as always, and stays saved until a park, as after a start of the browser, since no save has looked at the window yet. Everything that reads or would save a context stays refused, and the pages don't offer it: no move to another context, no parked tabs, and none of the palette's commands in `CONTEXT_COMMANDS`. A method that is opened up like this needs its case in `tests/test_contexts_refused.js`, which calls every method of `METHODS` in both refusals and fails on any write of a context. The browser's own error is reported once (`start: read the saved contexts`), and again only when a later try fails in another way; a request or a job of the background that fails with `contextsNotRead` or `contextsNewer` is not reported, as `reportFailure` leaves these two out. A request tries again after 10 seconds, so it recovers without a restart. An index whose `schema` this version does not know fails with `contextsNewer` in the same way: a later version must raise `CONTEXT_SCHEMA` when this one would damage what it stores.
  - **Going back to an older version**: a version up to 0.37.0 reads only `contexts.v1`. After a finished move it finds none, so it shows no contexts and every window as unnamed; the new keys stay untouched. If the move was not finished, `contexts.v1` is still whole and that version works from it. Either way, the next start of a version with the store finds `contexts.v1` next to its index and keeps all of it: a context with an ID that the store does not have is added under a free name ("Trip (2)"); one that is the same as the stored one, whatever the order of its keys, is skipped; one that differs is added as a copy with new IDs under a free name, while the stored context keeps its ID and its windows. A stored context that `contexts.v1` no longer holds and that the archive has under its ID was archived in the older version: the archived one keeps the ID, and the stored one goes if the two are the same, or else stays as a copy with new IDs under a free name. One that was deleted there can't be told from one that the older version never had, so it is back. An ID is in the store or in the archive, never in both; should it be all the same, archiving moves the entry that the archive already has to new IDs, and restoring gives the restored context new IDs, so neither replaces the other.
  - **Restoring from the backup by hand**: in the console of one of the extension's pages, `const {"contextsBackup.v1": backup} = await browser.storage.local.get("contextsBackup.v1"); await browser.storage.local.set({"contexts.v1": backup.contexts}); browser.runtime.reload();`. The start that follows treats it as above: contexts deleted since the move come back under their IDs, each context that changed since gets a copy as it was before the move, and those that are unchanged stay single. Nothing is replaced. `backup.archived`, if there, is the whole archive from before the move; putting it under `archivedContexts.v1` replaces the archive of today. A backup without `contexts` has nothing to put back this way. What is under `backup.later` was no context, so nothing puts it back as it is: look at the entry, which is `{id: value}`, and if the value is an object worth having again, give it a `tabs` array and store it as an old context, `await browser.storage.local.set({"contexts.v1": {[id]: {...value, id, tabs: []}}}); browser.runtime.reload();`. The start adds it like any context from an older version, under a free name.
- **Fixtures**: Tests use synthetic Firefox session records. Keep real browser archives and converted files outside the repository.
- **Errors in the background**: A call to the browser can fail because a tab, window or group has just closed. Where the background goes on after such a call, catch with `reportUnlessGone("where")` from `extension/errors.js`, not with `() => {}`: it ignores the messages that say so, and Chrome's answer to every call once it is quitting, which `tests/test_background_errors.js` lists with their sources, and reports any other error to the console and to a short list in memory (`error.list`). A request reports an error that is neither one of `ERROR_MESSAGES` nor such a message, and replies as before. The same test file lists the few places that go on after any error, and fails for a new one. A promise that nobody waits for needs the same catch: without one, a rejection is only in the browser's console, and no report has it. The type check fails for one in a background script ([Promises that nobody waits for](#type-check)). A test fails when a background it loaded reports something, unless the test names it with `expectReports`, or `allowReports` for one that comes only in some runs. An end-to-end scenario fails the same way and names it with `ctx.expectErrors`, in Firefox and in Chrome. The Chrome build adds a few codes of its own to `ERROR_MESSAGES` ([`chrome/README.md`](chrome/README.md#what-the-shim-refuses)). Its own scripts report in the same way where they go on after a failure ([What the shim goes on after](chrome/README.md#what-the-shim-goes-on-after)).
- **The background's queue**: `serialize()` in `background.js` runs one job at a time, in the order in which they come: every request of a page and of a tool, every auto-save, and what the background does after an event. So no job sees another one half-way. There is one exception: a page's request that waits for the answer to a page's leave prompt. It is one that closes a window, to park, switch or archive it, or one that closes tabs (`tab.close`, `group.close`, `tab.copies.go`, `tab.reopen-in-container`). Such a close keeps the queue's turn for `WINDOW_CLOSE_QUEUE_MS`, in which a window or a tab without a leave prompt is gone. If it is not over then, a page asks its user whether to leave, and the request waits outside the queue (`waitForClose`), so that the other windows go on working. For a window the wait ends after `WINDOW_CLOSE_WAIT_MS`, as Firefox never answers `windows.remove` when the user stays on the page. For tabs it has no limit (`removeTabs`): Firefox answers `tabs.remove` when the user has answered, also with "Stay on page". What has closed by then depends on the call, as `Tabbrowser.sys.mjs` of Firefox 163 has it. A call that names several tabs, all of the window's, is a close of the window: no tab closes while a page asks, none has closed after "Stay on page", and "Leave page" takes the window with every tab in it, also one that opened meanwhile. Any other call closes the tabs that do not ask at once, but the one that the window shows, which closes after the answers, and the window goes with the last of them if no other tab is left then. A job gets its turn from `serialize` and has to hand it to `outsideQueue` to step out, so only the job itself can do that: a request's turn goes down to the close by its `params` (`turns`), and a tool's batch, which has none to pass, keeps the queue while it parks, archives or closes tabs, as nothing may come between its steps. Until the request has the turn again, the window is as the close left it: for a window, with its tabs out of their groups and recorded as closed; for tabs, with those that still ask out of their group if the whole group closes, and nothing recorded about the close yet. It is in `slowCloses` with its context. Nothing may act on the two meanwhile:
  - A request that names the window, another window of its context or the context waits (`afterSlowCloses`, by the parameters in `namedByRequest`; a new parameter that names a window or a context goes there). The requests that wait run in the order in which they came. A request that names none of them runs at once, also when the same page sent one before it that waits, so these two run in the other order: a move into the closing window's context and then a close of the same tab closes the tab, and the move answers `moveTabMissing`.
  - Their auto-saves are put off (`putsOffSave`), and a tool's request that changes something, the approval of a batch and an update of the extension wait for every such window.
  - What is done for reopened tabs (`placeReopened`) leaves the window out where it groups or moves tabs, and is done for it when the wait is over, before the requests that waited go on. What gathers the children of a tab that closed or was pinned there (`gatherStrays`) waits like a request for the window. While any request waits, it also drops no record of a closed group whose group is gone, as a close of tabs takes the group apart before it records it. A new job that writes a window's groups, the records of closed groups or a saved context without being asked has to leave such a window out too.
  - Whoever counts the windows that Firefox has left leaves out those that can still go (`windowsThatStay`, `mayGo`). Some are known from the start (`isGoing`): the window that waits, for an archive the context's other windows, which close after it, and a window of which one request closes every tab, as Firefox closes it whole, whatever opens in it meanwhile. Another is only known when the windows are counted, so it is asked of Firefox then: a window of which tabs close that has no other tab left, which goes with the last of them; the user can close its other tabs, or open one, while a page asks. So a park of the last other window during the prompt opens the spare blank window, and that one is left next to the window if its user stays on the page. A window that is still open when the wait for it ends counts the same way for as long as it is open (`closePending` of its record): Firefox closes it if the user then chooses to leave, and does not tell if the user stays. So do the tabs that the Chrome build stops waiting for (`closingTabs` of the record), until Chrome says that they are gone; Chrome closes tab by tab, and a window with its last tab.
  - What a close of tabs records afterwards from Firefox's list of closed windows names no window when another window was reported closed since the request read that list (`closedWindowCount`).

  When the request has the turn again, the window can have closed since the wait ended, so it asks again (`hasClosed`) before it takes the window for one that stayed; after a close of tabs it reads what is left. Anything else that the background does after an event runs when the event comes, also for such a window: a new tab that the user opens there is placed at once. Anything else that takes long still holds the queue up. `tests/test_slow_close.js` and `tests/test_slow_tab_close.js` have a test for each of these. Chrome answers both calls in another way, so the Chrome build's `compat.js` makes them Firefox's ([`chrome/README.md`](chrome/README.md)).
- **What the background knows about a window**: `extension/window-records.js` has one record per open window, with a field for each thing that a script notes about it. A record is made when something is first noted (`windowRecord(id)`), read without making one (`knownWindow(id)`), and dropped by one `windows.onRemoved` listener, in `auto-save.js`. So add a field there, with its type in `WindowRecord` (`scripts/typecheck/types/shapes.d.ts`), and no map by window ID with a listener of its own; `tests/test_background_memory.js` fails for a new `windows.onRemoved` listener in the background. The window can close during any call to the browser, so look the record up again after each `await`. What is under way then can come to the window again after it has closed, and the browser reports a closed window only once, so nothing may be noted about it any more: `windowRecord(id)` makes no record for a closed window and gives `undefined`, and the caller notes nothing then. Where what follows counts on the note, it refuses instead: `followWindow` answers "Window not found.", so that no context is saved with a window that is gone. A few collections by window ID are not in the record: `changedWindows`, `movedTabIds`, `closedPlaces`, `passedWindows`, `strays` and `slowCloses` say why where they are declared, and `stillOpenNotices` is to follow. One that gets an entry after a wait asks `hasClosed(id)` first, unless the work that makes the entry also takes it out, as for `changedWindows` and `strays`. `tests/test_background_memory.js` closes a window at every call to the browser that a save, parking, Switch or a move makes, and fails when something is left by the window's ID, or when a context is stored with a window name that no longer counts.
- **Keyboard shortcuts**: Firefox doesn't reserve extension shortcuts, so a page sees the keydown first. When a default is also a website's shortcut, a site that handles the key takes it from the extension, and one that doesn't loses it to the extension. Either way one side loses. Before choosing or changing one (`manifest.json` commands or in-page keys), check it on each OS against Firefox, the OS, and popular web apps such as GitHub, Google Docs, Gmail, Slack, Notion, Figma, Jira and VS Code for the Web, using their shortcut docs. The shortcut gotcha in `.agents/skills/verify-extension/SKILL.md` has the list. `tests/test_shortcuts.js` records the clashes found so far.
- **Terminology & internal docs**: See [`GLOSSARY.md`](GLOSSARY.md) and [`contribute/`](contribute/) (`security/`).

## Translations

The extension ships English (`en`, the default) and Polish (`pl`). Firefox picks the language from its own UI language and falls back to English. Messages live in `extension/_locales/<lang>/messages.json` and are edited by hand.

- Pages load `i18n.js` before their other scripts. In HTML, `data-i18n` sets an element's text, and `data-i18n-title`, `data-i18n-aria-label`, and `data-i18n-placeholder` set those attributes. `data-i18n-keywords` sets the words that find a block in Settings' search, besides the start of any title in it; words from the middle of a title find it only when nothing else matches. Every setting's row in `options.html` has `data-search`, so the search finds it. In scripts, `t("key", subs)` returns a message. It takes marks that reorder text out of `subs`, and isolates right-to-left ones. In a question that deletes, parks or approves something, use `showNamed` or `appendNamed`, which also show where a title or name ends.
- Counts use `tp("key", count, subs)`. Each plural message has one key per plural category of the language, such as `key_one` and `key_other` in English or `key_one`, `key_few`, `key_many`, and `key_other` in Polish. The formatted count is `$1`.
- Dates, times, numbers, and tab ages use `Intl` with the browser's UI language.
- Background errors keep their English text for the CLI and the local socket. Replies to the extension's own pages also carry a stable `code` and `params`, defined in `extension/errors.js`, and the pages show the matching `error_<code>` message. A count goes first in `params`, as a number, and picks the plural form.

To add a language, copy `extension/_locales/en` to `extension/_locales/<lang>`, translate each `message`, and give every plural message the categories that `new Intl.PluralRules("<lang>").resolvedOptions().pluralCategories` lists. Keep the placeholders. `tests/test_i18n.js` checks that every locale has the same messages and placeholders, that pages use only existing messages, and that page markup has no untranslated text.

## Documentation site

User documentation lives in `docs/src/content/docs/` and is built with [Astro Starlight](https://starlight.astro.build/).

```sh
npm --prefix docs install
npm --prefix docs run dev     # local dev server
npm --prefix docs run build   # production static build -> docs/dist/, then checks its Markdown output
```

The build also publishes every page as Markdown, at the page's URL with `.md` in place of the trailing slash (`/guides/command-palette.md`, and `/index.md` for the landing page). `/llms.txt` lists them in sidebar order, and `/llms-full.txt` contains them all. New pages are included automatically; drafts are not.

The pictures of the product come from a scenario. After a change to how something looks, take them all again with `node scripts/docs-screenshots.mjs` (it runs in the Linux VM) and look at each one. The same command makes the pictures of the store listing. See `.agents/skills/update-docs-screenshots/SKILL.md`.

When a page or a heading moves or gets another name, add its old address to `docs/src/moved.js`, so that old links still work. `docs/tests/old-links.test.js` checks them against `old-anchors.json`; add the addresses of new pages there once they are published.

Anything that changes what is stored, or what tools can read, also goes on `docs/src/content/docs/help/privacy.mdx`.

A new or renamed setting also goes on `docs/src/content/docs/reference/settings.mdx`; `tests/test_docs_settings.js` fails until it is there.

A page that uses a component or JSX expression without a Markdown conversion fails the build. Add the component to `COMPONENTS` in `docs/src/markdown/convert.js`, with a case in `docs/tests/convert.test.js`.

## Releases

Releases are cut from annotated `vX.Y.Z` tags. `extension/manifest.json` on `main` keeps the placeholder version `0.0.0`; the release workflow stamps the tag's version into its own checkout before signing, so releases never commit back to `main`.

Every signed build must keep `browser_specific_settings.gecko.update_url` in `extension/manifest.json` (verified by `tests/test_release.js`).

This repository was called `firefox-context-tree` before. Versions released under that name look for updates at `https://pimlock.github.io/firefox-context-tree/updates.json`, and nothing can change that in an installed copy. The folder `firefox-context-tree/` in the repository [`pimlock/pimlock.github.io`](https://github.com/pimlock/pimlock.github.io) serves that address, with the install script and redirects for the docs. Keep it alive for good, and keep the release that its `updates.json` lists first:

- Never set a custom domain on that site: the old address would redirect to another domain.
- Never delete that repository or the folder.
- Never create another repository called `firefox-context-tree`: GitHub's redirects from the old name would stop, and a site in it would replace the old address.

### Write the release notes first

[`release-notes.md`](release-notes.md) has the notes of the next release, in plain words for the people who use Context Tree. Its first line is the version, such as `# 0.34.0`. The first PR after a release starts it again for the next version, and later PRs add their lines. It can have `##` headings, `-` lists, and paragraphs, each on one line, with **bold**, `code` and `https` links; `tests/test_release.js` fails for other kinds of lines, such as numbered or nested lists, and above addons.mozilla.org's 3000 characters. It doesn't notice other Markdown or HTML inside a line, such as `*italic*`, pictures, `http` links, or a link around `code`: Firefox would show those characters as they are, so don't use them.

A release takes its notes from there: for the GitHub release, above GitHub's own list of changes, and for the **Release Notes** tab in Firefox's Add-ons Manager. If the file is for another version than the one to be tagged, the release stops before the tag, so write the version that **Tag release** will pick. People see the tab once they have updated, not after a new installation.

For a version in the add-on store, `node scripts/release.js notes --amo` prints the same notes for the **Version Notes** field.

### Tag via GitHub Actions (recommended)

Run **Actions → Tag release → Run workflow** on `main`:

- **`auto`** (default) computes the next version from Conventional Commits since the last tag:
  - Breaking change (`feat!:` or `BREAKING CHANGE:`) bumps major (or minor before `1.0.0`).
  - `feat:` bumps minor.
  - Anything else bumps patch.
- You can also choose `patch`, `minor`, or `major` explicitly.

The workflow tags `main` via `scripts/release.sh` and explicitly dispatches `.github/workflows/release.yml`.

### Tag locally

On a clean `main` matching `origin/main`:

```sh
scripts/release.sh X.Y.Z --push   # or auto, patch, minor, major
```

Without `--push`, the script creates the annotated tag locally and prints the push command. Versions must be plain `X.Y.Z` integers newer than all previous `v*` tags (Firefox rejects suffixes like `-beta`, and AMO refuses to sign a version twice).

### Release pipeline (`.github/workflows/release.yml`)

1. **Checks**: Verifies that the tag is newer than earlier tags and has release notes, and runs `scripts/test.sh`.
2. **Sign on AMO**: Runs in the `release` environment (`WEB_EXT_API_KEY`, `WEB_EXT_API_SECRET`) with read-only repo access. Stamps the version, runs `scripts/sign.sh` (linting without secrets), waits up to 10 minutes for AMO approval, downloads the signed `.xpi` via `scripts/amo.js`, and verifies AMO's SHA-256. Re-runs collect an already-uploaded version instead of re-uploading.
3. **Publish**: Runs only after AMO approval (write access, no AMO secrets). Publishes the GitHub Release with the signed `.xpi`, `SHA256SUMS`, the release notes and GitHub's list of changes, then prepends the version to `updates.json` on `gh-pages`, with the notes in `release-notes/X.Y.Z.html` next to it.
4. **Release the context-tree binary**: runs after Publish succeeds, in the tag run or in the later `collect_only` run, so the binary and the cask never point at a release whose extension AMO may still reject. It runs `scripts/test.sh rust`, then GoReleaser (`native-rs/.goreleaser.yaml`) builds the binary for macOS and Linux (amd64 and arm64), attaches the archives, `checksums.txt` and `Firefox-Contexts.alfredworkflow` to the same release, and updates the `pimlock/homebrew-tap` cask. `scripts/install.sh` installs from these archives.

If AMO holds a version for human review, the run finishes cleanly without publishing, and `.github/workflows/collect.yml` (**Collect signed release**) checks every 6 hours (or on manual dispatch) and re-runs `release.yml` with `collect_only: true` once approved. If AMO rejects a version, change the version in `release-notes.md` to the next patch, merge that, and cut a new patch release. Without that change, **Tag release** stops.

To retry a failed run, open **Actions → Release → Run workflow** and select the tag under **Use workflow from**.

### Build for the add-on store

Releases are signed as *unlisted*: they carry `update_url` and update from GitHub Pages. A build that addons.mozilla.org lists and updates itself may not have `update_url`. This makes one from the checked-out release, without changing the checkout, and lints it by the rules for listed add-ons. AMO takes a version number once over both channels, so give the build a number that no release has. With 100 at the end, **Tag release** won't pick the same one later:

```sh
git switch --detach v0.32.0          # the code of this release
scripts/build-listed.sh v0.32.100    # dist/context_tree-0.32.100-listed.zip
```

It stops when files in `extension/` have uncommitted changes. It uploads nothing, and the release workflow does not use it.

### One-time repository setup

Under **Settings → Environments**, create a `release` environment restricted to `v*` tags (optionally with required reviewers) and add `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET` from <https://addons.mozilla.org/developers/addon/api/key/>. The binary release also needs `HOMEBREW_TAP_TOKEN` (write access to `pimlock/homebrew-tap`), and optionally `MACOS_SIGN_P12`, `MACOS_SIGN_PASSWORD`, `MACOS_NOTARY_ISSUER_ID`, `MACOS_NOTARY_KEY_ID` and `MACOS_NOTARY_KEY` to sign and notarise the macOS builds.

### Manual signing

Check out the tag, stamp the version, export your AMO credentials in your environment (avoiding inline secrets in shell history), and run `scripts/sign.sh`:

```sh
node scripts/release.js stamp vX.Y.Z
scripts/sign.sh
```

`sign.sh` installs web-ext from `scripts/web-ext/package-lock.json`, refuses `0.0.0`, waits up to 15 minutes, and writes the signed `.xpi` to `dist/`. If AMO holds the version, collect it later with:

```sh
node scripts/amo.js collect X.Y.Z dist/context_tree-X.Y.Z.xpi
```

Then update `updates.json` on `gh-pages`, which also writes `release-notes/X.Y.Z.html` next to it:

```sh
node scripts/release.js add-update updates.json X.Y.Z <release-asset-url> <sha256>
```

## Update dependencies

Every dependency is locked, and a new version waits until it is 7 days old. Most broken or malicious releases are found and pulled before that.

Renovate opens the update PRs on Mondays, for `mise.toml` and the mise version in the workflows as well as npm, Cargo, uv and GitHub Actions (see [`renovate.json`](renovate.json)). It has npm and Cargo leave out newer versions of indirect packages too, and `exclude-newer` in `pyproject.toml` does that for uv. Its security updates for npm, Cargo and GitHub Actions don't wait for the 7 days. Those for uv fail until then: to take one sooner, add the package to `exclude-newer-package` in `pyproject.toml`. Renovate can't look up `biome` and `goreleaser` in `mise.toml`: use `mise outdated --bump` for those.

If no PRs come, check the repository's settings on <https://developer.mend.io>: **Silent mode** must be off. It is on by default when the app is installed for all repositories, and Renovate then opens no PRs or issues.

To update a lockfile by hand, use `uv lock --upgrade`, or `cargo update` in `native-rs/`: both leave out newer versions. The npm that comes with the pinned Node.js doesn't, so give it the date:

```sh
npm --prefix scripts/web-ext update --package-lock-only --before "$(node -p 'new Date(Date.now() - 7 * 864e5).toISOString()')"
```

The same goes for `scripts/typecheck`, which has TypeScript and the types of Firefox's API for the [type check](#type-check).
