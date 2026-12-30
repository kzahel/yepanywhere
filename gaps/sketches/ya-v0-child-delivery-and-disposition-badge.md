# YA UI delivery and disposition badge for `ya-v0` child/review sessions

When a parent session launches a read-only independent reviewer (or short-lived
subagent) via synchronous `ya-v0 new --boot-none --stop-on-idle`, the reviewer
returns its findings on stdout to the waiting caller without editing tracked
files or emitting `[YA-DONE]` (omitted under `--boot-none`). Inspecting that
finished child session in YA later gives no visible signal that its output was
delivered to the caller or whether its findings were fixed, deferred, or clean.

## Proposed UI & API additions

1. **Automatic delivery link (no caller action required):**
   - YA already records `creator` / `children` links (`ya-v0 relationships`)
     and knows when a synchronous `ya-v0 new` or `ya-v0 follow` delivered the
     child's reply back to its caller.
   - Persist that delivery fact (`deliveredToSessionId`, `deliveredAt`, and
     optionally `deliveredToTurnId` / caller receipt) in session metadata and
     render a compact clickable pill in the child session header (e.g.
     `Delivered to <parent title>`).
2. **Optional caller-recorded disposition (`ya-v0 disposition`):**
   - Add a lightweight read-only metadata field on a session (e.g.
     `disposition: { status: "acted" | "clean" | "deferred" | "dropped", note?: string, updatedAt, bySessionId }`)
     writable via `ya-v0 disposition <sessionId> --status acted --note "fixed in c062c8c4b"`
     (or reusing/extending session metadata cleanly without mutating the native
     transcript or clobbering the session title).
   - Display a compact disposition badge in the session header and sidebar row
     so finished review sessions read at a glance as settled (`acted: c062c8c4b`,
     `clean`, `gap filed`) rather than orphaned.

## Interim convention (live today)

Until native delivery/disposition badges exist, callers record the outcome on
the child session via `ya-v0 label <sessionId> acted` (or `clean` / `gap-filed`)
and optionally a short title prefix (`ya-v0 title <sessionId> "[fixed <sha>] ..."`),
documented in `~/agents/topics/helper-scripts.md` § Independent review through `ya-v0`.

Found 2026-12-30 while inspecting a finished `--boot-none` Codex review session (`01a2bed1`) in YA and checking whether its findings had been acted on.
