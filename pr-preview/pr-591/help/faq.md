# Questions and problems

> Answers to common questions about Context Tree, and what to do when something goes wrong.

## Questions

### Does Context Tree see what is on my pages?

No. It knows the titles and addresses of your tabs, not what is on them, and it sends nothing to its developer. [Privacy](https://pimlock.github.io/context-tree/pr-preview/pr-591/help/privacy.md) says what is stored and where.

### Which Firefox versions are supported?

Firefox 140 or newer, on Windows, macOS and Linux. It doesn't run on phones. [AI agents and the `context-tree` command](https://pimlock.github.io/context-tree/pr-preview/pr-591/integrations/agents.md) need macOS or Linux.

### Can I keep Sidebery or Tree Style Tab?

Yes. You can have both installed. Firefox shows one sidebar at a time, so pick the one you want with the **Sidebars** button.

### Can I use my contexts on another computer?

Yes, if you take them there: [save them to a file](https://pimlock.github.io/context-tree/pr-preview/pr-591/guides/save-to-file.md#move-to-another-computer) and load it on the other computer. After that, each computer has its own contexts. Firefox's own sync doesn't include them.

### What happens to my contexts if I remove Context Tree?

Firefox deletes them, with the archive. **Before you remove Context Tree, or move to another computer, [save all contexts to a file](https://pimlock.github.io/context-tree/pr-preview/pr-591/guides/save-to-file.md).** If you install Context Tree again, you can load them from that file.

If you don't want to use Context Tree again, open the contexts you still need and bookmark their tabs. You can also run **Copy all tabs as Markdown** on a context to get a list of its links.

### Can I keep a backup of my contexts?

Yes. Run **Save all contexts to a file…** in the palette from time to time. [How it works](https://pimlock.github.io/context-tree/pr-preview/pr-591/guides/save-to-file.md)

### Why does Firefox say that Context Tree requires Container Tabs?

Because it can open tabs in Firefox's [containers](https://pimlock.github.io/context-tree/pr-preview/pr-591/guides/groups-and-containers.md#containers), Firefox turns that feature on and tells you so. If you don't use containers, you can ignore it.

## Problems

### Firefox crashed or closed. Where are my tabs?

Most likely they are all still there. Context Tree saves named windows while you work, so at most the last few seconds are missing. In a window without a name, tabs from the last moments before a crash can be missing. Text you had typed into a page can be lost.

1. **Look at what is open.** After a crash, Firefox often opens your windows again by itself, or shows a page that offers to restore them. Accept that.
2. **Is a window without a name missing?** Only Firefox can bring it back. Open Firefox's menu, choose **History**, then **Restore previous session**. Do this before you open a context from the list, or its tabs can land in that window, and before you close Firefox again. Is the window still missing, or is there no such item? Look under **Recently Closed Windows** in the same menu.
3. **Is a named window missing?** Click the Context Tree button in the toolbar, or press <kbd>Control+Command+J</kbd> (macOS) / <kbd>Alt+J</kbd> (Windows/Linux). Your contexts are in the list. Pick one, and its tabs open again.
4. **Is a tab missing in a named window?** Close it with its own × and open the context from the list: Context Tree may have saved tabs that Firefox didn't. If it is your only window, open a new one first. Or, if the sidebar doesn't say that this window is older, run **Park context**: if saved tabs are missing, Context Tree asks before it removes them. Click **Open these tabs** (or **Open this tab**) to get them back.

If the sidebar then says that a window is older than the saved context, nothing is lost. Before you park that window, read [what it means](https://pimlock.github.io/context-tree/pr-preview/pr-591/guides/contexts.md#this-window-is-older-than-the-saved-context).

### Context Tree says that my saved contexts can't be read

Your contexts are still stored. **Don't remove Context Tree**: Firefox would delete them.

While it lasts, the sidebar shows the message above the tabs that are open. You can still work with them: go to them, close them, and drag, pin, group and rename them. It doesn't show the window's name, and what needs a saved context is turned off: naming, parking, context notes, and moving a tab to another window or context.

The palette lists the open tabs of all windows, and its commands for the current tab, such as **Close tab** or **Pin tab**, work. It lists no contexts and no parked tabs, and leaves out the commands that need a saved context, such as **Move tab to…**, **Park context** and **Undo close branch**. The Archive page and Settings show the same message.

What you do with your tabs meanwhile is not saved until the contexts can be read again. A tab that you close then stays saved in its context if it was saved before, so it comes back when you close the window with its own × and open the context again. [Park the context](https://pimlock.github.io/context-tree/pr-preview/pr-591/guides/contexts.md#what-is-saved-on-its-own) once the message is gone to keep only the tabs that are open.

- **"…could not be read just now"**: Firefox could not read or write what Context Tree stored, most often because the disk is full. Free some disk space. Context Tree tries again by itself, so the sidebar and the palette are back within about 15 seconds. If they aren't, restart Firefox.
- **"…were stored by a newer version"**: this Context Tree is older than the one that stored your contexts, for example because you installed an earlier version. Open the **Add-ons Manager** (`about:addons`), click the gear and choose **Check for Updates**, or [install the current version](https://pimlock.github.io/context-tree/pr-preview/pr-591/getting-started/installation.md). It reads your contexts again.

### The sidebar is gone

Press <kbd>Control+Command+S</kbd> (macOS) / <kbd>Alt+Shift+L</kbd> (Windows/Linux), or click **Sidebars** in Firefox's toolbar and choose **Context Tree**. Firefox opens new windows without the sidebar, also when you open a parked context.

### A tab I closed came back

You closed the window with its own ×, or quit Firefox, after you had closed the tab. Tabs that were there when you named or last parked the context come back then. To keep only the tabs that are open, [park it](https://pimlock.github.io/context-tree/pr-preview/pr-591/guides/contexts.md#what-is-saved-on-its-own).

### A tab came back as “Saved page”

Firefox doesn't let add-ons open some pages, such as its own settings or files on your computer. Click **Copy URL** on that page and paste it into the address bar.

### The sidebar says that this window is older

Firefox brought back an old window of a context that you have used elsewhere since. [Read what that means](https://pimlock.github.io/context-tree/pr-preview/pr-591/guides/contexts.md#this-window-is-older-than-the-saved-context) before you park it.

### A keyboard shortcut does something else

Another add-on, a website or Firefox itself can use the same key. If it happens only on one website, click in the sidebar and press the key again. Or open [**Settings → Shortcuts**](https://pimlock.github.io/context-tree/pr-preview/pr-591/reference/settings.md#shortcuts), which names some of these cases, and click **Edit in Firefox** to choose another key. [More about these keys](https://pimlock.github.io/context-tree/pr-preview/pr-591/guides/keyboard-shortcuts.md#anywhere-in-firefox)

**The palette's key opens a private window, or GitHub's palette**

The palette now opens with <kbd>Control+Command+K</kbd> (macOS) / <kbd>Alt+K</kbd> (Windows/Linux). On a Mac, earlier versions used <kbd>Command+Shift+P</kbd>, which opens a private window in Firefox, then <kbd>Command+Shift+K</kbd>, which GitHub uses, and then <kbd>Control+Shift+P</kbd>. If you had set one of these yourself, Firefox keeps it until you change it.

### A tool can't connect or gets an error

See [When it does not work](https://pimlock.github.io/context-tree/pr-preview/pr-591/integrations/cli-and-read-only.md#when-it-does-not-work) for the `context-tree` command, and [A request was rejected](https://pimlock.github.io/context-tree/pr-preview/pr-591/integrations/actions.md#a-request-was-rejected).

### Something else is wrong

Tell us in one of these ways:

- **On GitHub:** [open an issue](https://github.com/pimlock/context-tree/issues). You need a free account there, and everyone can read what you write.
- **By email:** [context.tree.support@gmail.com](mailto:context.tree.support@gmail.com).

Say what you did, what you expected and what happened, and which Firefox version you have. Leave out private titles and addresses.
