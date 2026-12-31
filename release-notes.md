# 0.38.0

You don't have to do anything for this update, unless a tool still connects through the old Python bridge (`bridge.py`), from before 0.25.0.

## Changed
- Tools that connect through the old Python bridge no longer work. **Settings → Tools and agents** then says that the installed host is too old and shows the commands that update it. Run them, then approve each tool again. The **Read-only access** section of Settings is gone, as only that bridge used it. The action event log keeps its earlier entries.

## Faster
- With many saved tabs, the sidebar and every save take less time, because each context is now stored on its own. A copy of your contexts from before this update stays in your profile. Context Tree removes it once it is 14 days old, the next time it saves a context or Firefox starts.
