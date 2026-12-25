# Server top-level folders form one runtime import cycle

41 of the server's 47 top-level source groups under `packages/server/src/`
(its top-level folders, plus the files directly in `src/`) depend on each
other through runtime imports. Individual files have no runtime cycles (lint
enforces that), and the large file-level type-only import cycles were broken
down to groups of 5 files or fewer, but top-level folder names such as
`core-api/`, `routes/`, and `sessions/` do not currently represent strict
dependency layers.

Breaking folder-level coupling requires a deliberate package-wide layering
review rather than individual type-only moves (for example, deciding which
modules belong in `services/` versus `routes/`, and how `agent-api/` and
`sdk/providers/` connect to `core-api/`).

Retained from the former `gaps/import-cycle-server.md` (originally found
2026-12-24 while adding the import cycle report) after closing the file-level
type-only cycle groups on 2026-12-25.
