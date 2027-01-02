# Contexts

> Name a window, park it and open it again, and what Context Tree saves on its own.

A context is a window with a name, and its tabs. This page is about naming, putting away and opening contexts, and about what is saved.

[Image: The sidebar of the context “Lisbon in May”: a context note at the top, tabs nested under a city guide, a note under a holiday flat, and the tab groups Flights and Food]

## Name a window

Click the pencil at the top of the sidebar, type a name, and press <kbd>Enter</kbd>. To change the name, click the pencil again.

To start with an empty window, run **New context** in the [command palette](https://pimlock.github.io/context-tree/pr-preview/pr-600/guides/command-palette.md).

Two contexts can't have the same name, or names that look the same, such as "Trip" and "trip". Names that you already had stay as they are.

**Where the name shows**

Firefox shows the name at the top of its sidebar. A window without a name has a row **Unnamed window** there instead, which you can also double-click.

Before Firefox 161, Firefox doesn't show the name reliably, so Context Tree always has a row of its own for it. With Firefox's older sidebar you then see the name twice.

## Park, open and switch

**Park** a context to put it away: click **Park context** (the box with a lid) at the top of the sidebar, or run **Park context** in the palette, and confirm. The tabs are saved and the window closes. A window without a name asks for one first.

**Open** it again from the list of contexts: click the Context Tree button in the toolbar, or press <kbd>Control+Command+J</kbd> (macOS) / <kbd>Alt+J</kbd> (Windows/Linux). The current tab and pinned tabs load at once. Other web pages load when you click their tab.

**Switch** parks this context and opens another in its place: in the same list, press <kbd>Command+Enter</kbd> (macOS) / <kbd>Ctrl+Enter</kbd> (Windows/Linux) on a parked context. The new window opens before the old one closes, so you never end up with none.

Firefox opens new windows without the sidebar. If it is missing, press <kbd>Control+Command+S</kbd> (macOS) / <kbd>Alt+Shift+L</kbd> (Windows/Linux).

> **Caution**
>
> Parking closes pages. Text that you typed into a page and didn't send is lost, so finish or copy it first.

If you'd rather not be asked each time, turn off [**Ask before parking a context**](https://pimlock.github.io/context-tree/pr-preview/pr-600/reference/settings.md#tabs-and-contexts).

## What is saved on its own

You don't have to save anything. While a context is open, Context Tree saves its tabs a few seconds after each change. If you close the window with its own ×, or quit Firefox, the context is still in your list.

There is one difference between the two ways to put a context away:

- **Park context** saves the tabs that are open, and no others. If other saved tabs would go that you didn't close, [it asks first](#-saved-tabs-arent-open-in-this-window).
- **Closing the window** also keeps some tabs you had closed: those that were there when you named the context or last parked it, and those you moved there with Context Tree. They come back when you open it. This way a tab that you closed by mistake isn't lost.

So if you cleaned up and want it to stay that way, park.

Context Tree doesn't save unnamed windows, and it doesn't work in private windows.

**How soon a change is saved**

Usually about half a second after it, and within 5 seconds while changes go on. A new page title alone, or which tab is selected, can take 15 seconds. If Firefox crashes, the last seconds can be missing.

A tab that you opened and closed again since you named or last parked the context leaves it for good. The same goes for an empty tab.

**A context without tabs**

A context stays in the list when its last tab is gone. If you close its tabs one by one, or as a tab group, it keeps only the tabs that also come back after closing the window (see above), and the last ones to close with it. If you close them all as one branch, or remove the last saved tab in the palette, it is empty.

An empty context opens with a blank tab. The first page you open there is saved.

### “This window is older than the saved context”

Firefox can bring back an old window of a context, for example with **Reopen Closed Window**, after you went on with the context in another one. The sidebar then says that this window is older.

While you only use the old window, the saved tabs stay as they are. New tabs in it are added to the context, but not the pages you open in its other tabs, or their order.

To go on with the saved tabs, close this window with its own × and open the context from the list.

To keep this window instead, park it. The context then has the tabs of this window. Of the names and notes, it has the ones you changed last, wherever that was. If saved tabs or newer pages would be lost, Context Tree asks first, and can keep the newer pages.

### “… saved tabs aren't open in this window”

Context Tree asks this when you park, switch or archive, and saved tabs would be lost that you didn't close. This happens in an older window, or when Firefox didn't bring back every tab after a crash. The question names the first five of them.

- **Open these tabs** (or **Open this tab**) opens them in this window. Nothing is parked, so you can look at them first. After a crash, choose this if you are not sure. If the sidebar says that this window is older, choose **Cancel** instead, close the window with its own × and open the context from the list. That keeps the newer pages too.
- **Cancel** changes nothing.
- **Park context**, **Switch** or **Archive** goes on without these tabs. They are removed from the context, and you can't undo this.

The question also comes when you turned off **Ask before parking a context**. In a window that isn't older, it doesn't come for tabs that you closed yourself.

### “The saved pages of … tabs are newer”

Context Tree asks this in an older window when you park, switch or archive, and pages would be replaced that you opened later in another window. The question names the first five of them, also when you turned off **Ask before parking a context**.

- **Keep the newer pages** saves the tabs of this window, but with the newer pages. If saved tabs aren't open here either, the button is **Keep these tabs and pages**, and they stay too.
- **Park as it is**, **Switch as it is** or **Archive as it is** replaces them with the pages in this window. You can't undo this.
- **Cancel** changes nothing.

Context Tree asks only when it is sure. If you also went on to another page in that tab here, it takes the page in this window.

## What a parked context keeps

| Kept | Not kept |
| --- | --- |
| Every tab's address and title, their order, and the tree | The history behind the Back button |
| Tab names and notes, and the note of the context | Text typed into a page, and how far you had scrolled |
| Pinned and collapsed tabs, and which tab was selected | Split views, and whether a tab was muted |
| Tab groups with their names, colors and notes | |
| The container of each tab | |
| When each tab was opened and last viewed | |

**Pages that Firefox doesn't let add-ons open**

Firefox's own pages, such as its settings, and files from your computer can't be opened by an add-on. They are saved too. When the context opens, a page named **Saved page** takes their place and shows the title and the address. Click **Copy URL** there and paste it into the address bar.

**When a context doesn't close or can't be parked**

- **A page asks whether to leave.** The tabs are saved already. Choose **Leave page**, and the window closes. If you stay, the window stays open and the sidebar tells you so. If you were archiving, nothing is archived yet. Firefox doesn't tell Context Tree which answer you gave. So when you park your last other window while this one is open, a blank window opens, and Firefox keeps a window if this one closes after all. The blank window closes when you open a context and have opened nothing in it.
- **A tab hasn't loaded yet.** Context Tree doesn't know its address, so it waits two seconds and then stops with a message that names the tab. Nothing is closed. Wait for the page or close the tab, then park again.
- **A page can't be reached.** Its tab keeps the title it had before.

## Archive

The archive is for contexts you are done with but may want again some day. An archived context keeps all its tabs. It shows only on the **Archive** page, and tools can't see it.

- **Archive a context:** run **Archive context…** in the palette, or right-click below the tabs in the sidebar. You can add a note about what it was. If it is open, its window closes.
- **Find it again:** run **Search archive** in the palette, or open **Archive** in Settings. You can search for names, notes and tabs, and open a single page without restoring the rest.
- **Get it back:** **Restore** makes it a parked context again, and **Restore and open** also opens it. If another context has its name now, it gets a number, as in **Trip (2)**.
- **Delete…** removes it for good.

**When two windows show the same context**

This can happen after Firefox brings back an old window. Archiving then closes both windows and keeps the tabs of both. For a tab that is open in both, it keeps the page of the newer window. The question before archiving says that both will close. When you restore the context, it opens in one window.

If you park only one of the two windows, tabs that only the other one shows stay saved. For a tab that is open in both, the context gets the page of the window you park.

[Image: The Archive page with a search field and two archived contexts, each with its note, its tabs, and buttons to restore or delete it]

## Keep a copy

Context Tree saves everything in this Firefox only, and Firefox deletes it when you remove the add-on. To keep a copy, or to take your contexts to another computer, [save them to a file](https://pimlock.github.io/context-tree/pr-preview/pr-600/guides/save-to-file.md).

## Delete a parked context

In the list of contexts, press <kbd>Right</kbd> on the context, or click **All actions** in the lower part. Then choose **Delete…** and confirm. This can't be undone.
