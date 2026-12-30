# 0.37.0

You don't have to do anything for this update, unless a tool still connects through the old Python bridge (`bridge.py`), from before 0.25.0.

## New
- The `context-tree` command can connect to Context Tree from the Chrome Web Store, which is being prepared. If you use that version, update the command and run `context-tree setup --browser chrome`. Nothing changes for Firefox.

## Changed
- Tools that connect through the old Python bridge no longer work. **Settings → Tools and agents** then says that the installed host is too old and shows the commands that update it. Run them, then approve each tool again. The **Read-only access** section of Settings is gone, as only that bridge used it. The action event log keeps its earlier entries.

## Fixed
- When the command palette asks again before archiving or switching, an old message no longer stays behind the question.
