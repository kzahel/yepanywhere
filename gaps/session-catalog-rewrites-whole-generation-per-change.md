# Remaining population work around session catalog changes

[Plan 189](../docs/tactical/189-session-catalog-in-sqlite.md) moved immutable
JSONL generations into transactional SQLite rows on 2026-11-09. Plan 190 now
also removes the parsed native catalog mirror and changed-file generation
construction. Known file updates use indexed row lookups and explicit
upserts/removals; unrelated rows/stores survive without being yielded again.
The catalog retains only a bounded parsed point cache. Project views retain
SQL aggregates rather than per-session membership maps. Optional question
checks and creation/activity confirmation use scoped rows.

Lists and Inbox share a derived SQL query owner with keyed overlay updates,
grouped counts and page/tier hydration. Compatible completed checkpoints can
restore without normalizing the cold population again. These replace the
historical full-walk/whole-generation paths described in this file's history;
they do not certify all plan 190 targets. See
[catalog ownership evidence](../docs/research/190-catalog-sql-ownership.md),
[collection query contract](../topics/session-collection-queries.md) and
[catalog publication contract](../topics/session-catalog-observation.md#sql-catalog-ownership-and-partial-publication).

Still open:

- Codex rollouts without proven membership, and Claude files in empty or ambiguous stores still require discovery. An ordinary new Codex rollout in an already cataloged Codex project now uses indexed point reads. Moves, competing thread files, subagents and the first Codex session in a project retain full discovery. The [mixed-provider replay](../docs/research/190-mixed-provider-navigation-audit.md#bounded-acceptance-of-a-new-codex-rollout) verifies the cross-project case and the independent indexless observer cost.
- An Antigravity conversation's own file change is a point read, but `agy` also
  commits its store-wide summaries index about a second after each turn. That
  path names no conversation, so it still lists the store and reads the whole
  index. Comparing the index's rows with those the accepted rows were built
  from would name the changed ones; the comparison must not advance past a scan
  that failed.
- `PiSessionReader` resolves a session by listing every directory of the store
  and statting each file, reusing the answer for 5 s. An open or a change after
  that costs one stat for every Pi session. Grok's store walk costs an open or
  change the same. The nightly profile allows 1.2 a session for each;
  lower `layer2.allowances` in `scripts/perf-suite/config.json` with the fix.
- A restart reads every catalog row once, and again as changes to a store are
  seen: one to three walks in six nightly restarts at 10,000 sessions, whether
  one client reconnected or twenty. The nightly profile allows five
  (`restart.sqlRowsScanned` in the same config).
- First-ever/invalidated list projection builds remain population-sized.
  SQL checkpoint import/index construction is also population-sized, although
  it avoids cold JavaScript catalog/metadata hydration. A canonical mutation
  while the owner is absent invalidates the checkpoint; keyed durable catch-up
  would avoid a full rebuild in that case.
- Native project aggregation for Grok/Pi/OpenCode/Antigravity still visits
  eligible rows in SQL. Claude/Codex now use source-owned compact project facts
  and indexed points for ordinary known-file modifications; structural/ambiguous
  membership and path elections still group native discovery. Unwatched nonempty
  roots retain TTL reconciliation. Complete consumer/discovery reads explicitly
  materialize the requested corpus.
  Migrate consumers by their access pattern; moving a walk to SQL alone does
  not make it bounded. The warm v0 list, miss and conversation source paths
  now use indexed access, as does session content search. Other population
  readers still request the corpus.
- Bounded session/Inbox and project/ProjectQueue clients now receive shared
  authoritative query changes behind separate capabilities. Complete search,
  oversized views and transcript rendering retain their existing read paths;
  full combined-scale qualification remains open.
- Grok/OpenCode internal watcher reports from sessions outside YA and writes
  predating watcher startup still need reliable reconciliation. Activity
  inside YA on an OpenCode session reads its database, without the legacy
  tree, and so also reveals sessions started outside YA. On a Grok session
  it rescans the whole store. The Grok adapter can update one reported file,
  but reporting only that file would stop activity from revealing sessions
  started outside YA, which nothing else reports; Grok's watcher events must
  reach the catalog first.

The [combined qualification](../docs/research/190-combined-scale-qualification.md)
selected source-owned Claude/Codex project facts and point reads. That slice is
now implemented; [project evidence](../docs/research/190-project-discovery-facts.md)
owns exact native parity, freshness coverage, bounds and measurements. No new
session inventory is mirrored. Native watcher continuity, registration existence
and metadata membership revisions guard reuse; structural fallback remains
explicit. Collection metadata replacement still sends roughly 100 KiB/write;
Codex preview still parses whole history. Ordinary Claude/Codex detail ingestion
and bounded collection delivery have landed; remaining consumers must move onto
those owners. Preserve full-rebuild parity and the
[plan 190](../docs/tactical/190-active-session-cost-at-scale.md) review gates
throughout.
