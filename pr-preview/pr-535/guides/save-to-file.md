# Save your contexts to a file

> Keep a copy of all your contexts, and take them to another computer or browser profile.

> **Caution**
>
> Firefox deletes all your contexts when you remove Context Tree. **Save them to a file before you remove it**, before you set up Firefox anew, and before you move to another computer.

## Save a file

Run **Save all contexts to a file…** in the [command palette](https://pimlock.github.io/context-tree/pr-preview/pr-535/guides/command-palette.md), or click **Save file** in [**Settings → Tabs and contexts**](https://pimlock.github.io/context-tree/pr-preview/pr-535/reference/settings.md#a-file-with-your-contexts). Firefox downloads a file with the date in its name, such as `context-tree-2026-08-01.json`.

| In the file | Not in it |
| --- | --- |
| All contexts: open, parked and empty ones | Windows without a name |
| The archive | Settings |
| Names, notes, the tree, groups, pinned and collapsed tabs | Connected tools and their requests |
| Every tab's address, title, container and times | Everything that a [parked context doesn't keep](https://pimlock.github.io/context-tree/pr-preview/pr-535/guides/contexts.md#what-a-parked-context-keeps) either |

Context Tree tells you when something isn't in the file:

- **Windows without a name.** Name them first if you want to keep their tabs.
- **Tabs that haven't loaded yet.** Their address isn't known until the site answers. Context Tree waits two seconds and then names the tabs it had to leave out. Wait for them, then save again.

An open context is saved as it is at that moment. The file doesn't change afterwards, so save a new one from time to time.

> **Note**
>
> The file is readable text. Anyone who opens it can read all addresses and notes. Keep it somewhere safe, and delete copies you no longer need.

## Load a file

1. Run **Load contexts from a file…** in the palette and press <kbd>Enter</kbd>, or click **Choose file…** in **Settings → Tabs and contexts**. Pick the file.
2. Look at what is in it. Every context has a tick, except those that you already have unchanged. Take the tick off what you don't need.
3. Click **Load**.

The contexts are added as parked ones, and archived ones go to the archive. Nothing opens, and nothing you already have is changed or replaced. If one of your contexts already has the name, the new one gets a number, as in **Trip (2)**.

**Undo** takes away exactly what was loaded. The button stays until you leave the page, or save or load another file. It works as long as you didn't open or change any of the loaded contexts.

## Move to another computer

1. On the old computer, save a file.
2. Copy it to the new one, for example with a USB stick.
3. Install Context Tree there and load the file.

You still have to log in to websites again, and settings and tools have to be set up anew. The two computers don't stay in sync after that.

**Tabs in containers**

A tab goes into the container that has the same name, color and icon as before. If a container is missing, Context Tree says how many tabs that concerns. Tick **Create the missing container** to have it made. Otherwise these tabs are added without a container. At most 100 containers are created at once.

If you already have the container, its tabs open with the logins you have there. Context Tree names such containers before you load, so look at them if the file is from someone else.

**Pages of other add-ons**

The address of another add-on's page, such as a reader or a dashboard, works only in the Firefox it was made in. On another computer it opens as a **Saved page** with its title and address. So it does in the same Firefox after you removed Context Tree and installed it again, unless a tab there has a page of the same add-on.

## When a file can't be loaded

If something is wrong with the whole file, a message says so, and nothing is changed:

- **It is not a file with contexts from Context Tree.** Look for a file whose name starts with `context-tree-`.
- **It is damaged or incomplete.** Copy it again from where it came from, or use an older one.
- **It is from a newer version.** Update Context Tree, then try again.
- **It is too large.** Context Tree loads up to 50 MB, 5,000 contexts and 50,000 tabs at once.

If only some tabs can't be loaded, you see which ones and why, and the rest loads.

If you want to read or make such files with your own program, see [The contexts file](https://pimlock.github.io/context-tree/pr-preview/pr-535/reference/contexts-file.md).
