# 43 server files import each other in a circle through types

`pnpm cycles:report` counts 102 server files in type-only import cycles, 43 of
them in one group around `Supervisor`, session metadata, and the v0 API. See
the [import cycle report](../topics/import-cycle-report.md). Runtime imports
have no cycles, so nothing misbehaves; the cost is that no part of the group
can be read or changed alone.

Search results, in order, each assuming the ones before it. None has been
judged for whether it makes sense:

| Declare elsewhere | Now in | Largest group after |
|---|---|---|
| `Supervisor`, `SupervisorOptions`, `SessionCopyResult` | `supervisor/Supervisor.ts` | 27 |
| `SessionCommands` | `core-api/session-commands.ts` | 10 |
| `SessionMetadata`, `SessionMetadataService`, `EffectiveSessionLaunchSettingsValue` | `metadata/SessionMetadataService.ts` | 7 |
| `GlobalSessionItem`, `GlobalSessionStats`, `GlobalSessionsDeps` | `routes/global-sessions.ts` | 6 |

`Supervisor`, `SessionCommands` and `SessionMetadataService` are classes, so
their users would need a narrower interface, which is a design choice. That is
why this waits for a review of the whole package instead of single moves.

That review should also look at folders. 41 of the server's 47 top-level
source groups (its folders, plus the files directly in `src/`) depend on each
other through runtime imports, so names such as `core-api/`, `routes/` and
`sessions/` are not layers.

Found 2026-12-24 while adding the import cycle report.
