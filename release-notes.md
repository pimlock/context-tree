# 0.38.0

You don't have to do anything for this update, unless a tool still connects through the old Python bridge (`bridge.py`), from before 0.25.0.

## Changed
- Tools that connect through the old Python bridge no longer work. **Settings → Tools and agents** then says that the installed host is too old and shows the commands that update it. Run them, then approve each tool again. The **Read-only access** section of Settings is gone, as only that bridge used it. The action event log keeps its earlier entries.

## Fixed
- When Settings says that the installed host is too old and you have updated it, `context-tree setup` and `context-tree doctor` now say what connects the new one: **Try again**, below the switch in **Settings → Tools and agents**. Before, `setup` waited and named only the switch, which was already on.
