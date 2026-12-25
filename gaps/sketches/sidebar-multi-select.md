# Select several sidebar sessions and act on them together

Status: sketch (graehl, 2026-12-25). Nothing here is implemented.

With many independent sessions in one project, acting on a few of them means
opening each row's menu in turn. graehl suggested a sidebar multi-select, a
toggle that shows only one project's sessions, and actions on the group.

**All Sessions already does most of this:** it filters by project, selects
several rows and has a `BulkActionBar`. Inbox also selects several. The sidebar
does neither. The gain is staying beside the open session, so this is for wide
screens; on a phone the sidebar covers the page, and All Sessions serves.

## Shape

- **Project only:** a toggle in the session list's header, showing just the open
  session's project. Sections keep their order, Starred first
  ([ordering](../../topics/sidebar-session-ordering.md#sections)). It is
  temporary and browser-local, and off by default.
- **Select:** entered from a row's `⋯`. Rows already give Ctrl/Cmd/Shift-click
  a meaning outside selection, so those stay as they are. It follows the
  [Inbox rules](../../topics/inbox.md#card-actions-and-multi-select): checkboxes,
  Shift-click ranges, Escape to leave, and rows that filter out are deselected.
- **Actions:** what `BulkActionBar` has (star, read, archive), plus
  **Move to category**, which the single-row menu has and no group action does.
  Later, **Assign boss…** from
  [the boss sketch](project-boss-session.md#gathering-sessions-already-in-flight).
  Add new actions to the shared bar, so All Sessions and phones get them too.

## To decide

- The sidebar loads rows in pages. A project-only view needs a project-filtered
  request, or older sessions will be missing without notice.
- Which project the toggle uses on pages with no open session.

Contributing-model: claude-opus-5-6
