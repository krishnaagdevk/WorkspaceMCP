# Multi-Project Manual QA Checklist

| # | Check | Expected Result | Pass / Fail | Client Quirks |
| --- | --- | --- | --- | --- |
| 1 | Add ONE connector (`/mcp`) in ChatGPT / Claude / Gemini / Kimi | Connector saves and OAuth or token auth succeeds once | | |
| 2 | Open Project A and Project B in separate windows | Sidebar shows both under **Open Projects** with distinct slugs | | |
| 3 | Run `list_projects` in chat | Returns both A and B (`slug`, `name`, `folder`, `branch`, `dirty`, `exposed`) without full paths | | |
| 4 | Call `read_file` without `project` while A & B are open | Returns `PROJECT_REQUIRED` listing open slugs | | |
| 5 | Run parallel chats (Chat 1 -> Project A, Chat 2 -> Project B) | Each reply starts with `[project: <name>]` and edits land in the matching folder only | | |
| 6 | Hide Project B via **Hide from Hub** | Project B disappears from `list_projects` and returns `PROJECT_NOT_FOUND` | | |
| 7 | Close Window B mid-chat, then reopen it | Closed window returns `PROJECT_UNAVAILABLE` while A keeps working; reopening re-registers B on the same connector | | |
| 8 | Open a 3rd project C without changing client settings | Project C immediately appears in `list_projects` on the existing connector | | |
