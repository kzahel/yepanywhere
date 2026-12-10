# Antigravity storage mtimes flip read sessions unread

Antigravity session recency still takes SQLite storage mtimes — including
0-byte `.db-wal` sidecars and checkpointed `.db` mtimes — instead of
content-derived freshness. As a result, already-read Antigravity sessions
flip back to unread and jump to the top of the Inbox without any new
conversation content.

## Where

- `packages/server/src/sessions/antigravity-metadata.ts` (`readAntigravityMetadata`, lines 122–160):
  - `updatedAtMs` takes `Math.max(info.mtimeMs, walInfo?.mtimeMs ?? 0, summary.lastModifiedMs ?? 0)` with no `walInfo.size > 0` check and with storage mtimes overriding content timestamps.
  - `sourceVersion` includes `walInfo` even when `walInfo.size === 0`, causing spurious catalog rewrites, `ISSUE_INDEX` sweeps, and `session-catalog-updated` broadcasts whenever an empty WAL appears or disappears.
- `packages/server/src/sessions/catalog-adapters/antigravity-catalog-adapter.ts` and `packages/server/src/sessions/antigravity-reader.ts`: both publish `metadata.updatedAtMs` as session `updatedAt`, which `NotificationService.hasUnread` compares against `session_last_seen`.
- `packages/server/src/sessions/antigravity-child-source.ts` (`statChildFilesMtime`, lines 156–171; `handleFileChange`, lines 926–944): also reads `.db-wal` mtime without excluding 0-byte WAL files.

## Observed failure modes (macbookfit, 2026-12-10)

1. **1-hour idle reap + next `agy` startup 0-byte WAL creation (primary):**
   When YA idle-reaps an `agy` process (`session_unregistered ... (reason: idle)`), shutdown deletes `<id>.db-wal` and `<id>.db-shm`. The next time *any* unrelated `agy acp` starts, `reconcile_summaries.go` opens closed conversation `.db` files in WAL mode, creating a **0-byte** `<id>.db-wal` with `mtime = now` and leaving it on disk. On `macbookfit`, 29 of 43 Antigravity sessions had `session_catalog.updated_at` bumped by a 0-byte `.db-wal` (by +1 min up to +16.7 days, including `e463dcbc` / `607440d3`, four sessions reaped at `10:06–10:18Z` bumped together at `10:49:15Z`, and nine older sessions bumped together at `08:27:51Z`).
2. **+30 s idle SQLite checkpoint:**
   ~30 s after a turn finishes, an idle `agy` checkpoints `<id>.db` and deletes its sidecars, bumping `.db` `mtimeMs` by +30 s past `conversation_summaries.last_modified_time` and `transcript_full.jsonl` (observed on 9 more sessions). Reading a session within 30 s of turn end flips it back unread.
3. **Idle non-empty WAL mtime ticks:**
   An idle `agy` 1.5.28 process (`8ec92fab`, `CASCADE_RUN_STATUS_IDLE`, `not_fully_idle = 0`) continued advancing its 32 MB `.db-wal` mtime every minute without adding conversation content (`transcript_full.jsonl` and `conversation_summaries.last_modified_time` stayed unchanged).
4. **Lagging `conversation_summaries.last_modified_time`:**
   Conversely, `conversation_summaries.last_modified_time` alone is not sufficient: on `d930a406` and `9c7c763a`, `conversation_summaries.db` lagged behind real turns recorded in `brain/<id>/.system_generated/logs/transcript_full.jsonl` by 7.4 hours and 15 minutes respectively.

## Proposed fix

Derive Antigravity `updatedAtMs` from content freshness first — the maximum of `summary.lastModifiedMs`, `summary.lastUserInputMs`, and the `mtimeMs` of a validated, non-empty physical `brain/<id>/.system_generated/logs/transcript_full.jsonl` — falling back to storage mtime (`Math.max(info.mtimeMs, nonEmptyWalInfo?.mtimeMs ?? 0)`) only when no content timestamp is available (e.g., a never-prompted session with the `0001-01-01` sentinel and no log yet). Exclude 0-byte `.db-wal` files from both `sourceVersion` and child-activity mtimes, and include content freshness inputs in `sourceVersion` so real updates advance catalog rows while 0-byte WAL churn causes zero writes.

Found 2026-12-10 while investigating Antigravity sessions flipping unread in the Inbox after 1-hour idle process termination.
