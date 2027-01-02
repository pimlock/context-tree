# 0.38.0

You don't have to do anything for this update, unless a tool still connects through the old Python bridge (`bridge.py`), from before 0.25.0.

## Changed
- Tools that connect through the old Python bridge no longer work. **Settings → Tools and agents** then says that the installed host is too old and shows the commands that update it. Run them, then approve each tool again. The **Read-only access** section of Settings is gone, as only that bridge used it. The action event log keeps its earlier entries.

## Faster
- With many saved tabs, the sidebar and every save take less time, because each context is now stored on its own. A copy of your contexts from before this update stays in your profile. Context Tree removes it once it is 14 days old, the next time it saves a context or Firefox starts.
- With several contexts open, the sidebar refreshes sooner. It no longer works out for every other window what parking it would lose.
- With many parked tabs, the palette opens sooner. It reads the tabs of parked contexts only when it needs them: one context's for its preview, and all of them, after the open tabs, when **Parked contexts** is on.

## Fixed
- While a page asks whether to leave it as you close its tab or park, switch or archive its window, other windows no longer freeze.
- Parking your last window while a page keeps another open opens a blank window, so Firefox keeps one.
- When Context Tree can't read your saved contexts, for example because the disk is full, the sidebar and the palette now say so where you look first, and the sidebar still lists the tabs that are open. Before, the window looked unnamed and empty, and the palette said "No matches.". Your contexts stay stored, and both are back by themselves once they can be read.
- Meanwhile you can still close tabs, and the palette lists the open tabs and runs its commands for the current tab.
- When a window closes at the very moment you park, save, archive or move tabs in it, Context Tree says "Window not found." and no longer shows a technical error text.
- When Firefox starts, Context Tree notes the order of the tabs in each window at once. It needs that order to put a reopened tab back in its place, and noted it only later before.
- Closing a window while Context Tree saves in the background no longer makes it start that save again.
- When Settings says that the installed host is too old and you have updated it, `context-tree setup` and `context-tree doctor` now say what connects the new one: **Try again**, below the switch in **Settings → Tools and agents**. Before, `setup` waited and named only the switch, which was already on.
- In the experimental Chrome build, two messages show in your language and no longer only in English: that a closed tab can be reopened only in a normal window, and that Chrome has no containers.
- Chrome build: a window is not called parked while its page asks, and staying no longer freezes it.
- Chrome build: an unloaded tab keeps its name, note, place.
