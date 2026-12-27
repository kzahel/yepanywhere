# Some catalog work still grows with the whole store, and lists miss outside changes

A changed session no longer rewrites the catalog. Known file changes are point
updates, and lists, Inbox and project counts read from SQL
([catalog ownership](../docs/research/190-catalog-sql-ownership.md),
[publication contract](../topics/session-catalog-observation.md#sql-catalog-ownership-and-partial-publication)).
These cases still cost work in proportion to the number of sessions, or leave
the lists out of date.

**Full rebuilds**

- The first list projection, and any after its checkpoint is invalidated, is
  built from every row.
- Importing a checkpoint and building its indexes also visits every row, though
  it no longer hydrates the catalog in JavaScript.
- A change made while the query owner is absent invalidates the checkpoint.
  Catching up from saved keys would avoid that rebuild.
- A restart reads every catalog row once, and again as changes to a store are
  seen: one to three walks in six nightly restarts at 10,000 sessions, whether
  one client reconnected or twenty. The nightly profile allows five
  (`restart.sqlRowsScanned` in `scripts/perf-suite/config.json`).

**Grok activity scans the whole store**

YA activity on a Grok session rescans every Grok session. The adapter can
update one reported file, but that scan is also the only thing that reveals
sessions started outside YA. Grok's watcher events must reach the catalog
first. Sessions kept only in OpenCode's legacy tree have the same cost.

**Lists miss changes made outside YA to OpenCode and Grok sessions**

A change made outside YA to an OpenCode session in its database, or to a Grok
session, reaches that session when it is open. The retained lists do not show it
until YA itself touches the store. The nightly profile therefore checks only
detail catch-up for these two providers
([nightly profile](../topics/performance-regression-suite.md#layer-2-nightly-profile)).
Changes made before a watcher started also still need reliable reconciliation.

**Provider lookups**

The nightly profile allows this work explicitly, under `layer2.allowances` in
the same config. Lower the allowance with each fix.

- Opening or changing a Pi or Grok session lists the store and stats every
  session, reusing the answer for 5 s. The allowance is 1.2 stats per session.
- `agy` commits its store-wide summaries index about a second after each turn.
  That change names no conversation, so YA lists the store and reads the whole
  index. Comparing the index's rows with those the accepted rows were built
  from would name the changed ones; the comparison must not advance past a scan
  that failed.

**Discovery and grouping**

- A Codex rollout whose project is not already proven (a move, a competing
  thread file, a subagent, or the first session in a project) runs full
  discovery. So does a Claude file in an empty or ambiguous store. An ordinary
  new rollout in a known project uses
  [point reads](../docs/research/190-mixed-provider-navigation-audit.md#bounded-acceptance-of-a-new-codex-rollout).
- Project totals for Grok, Pi, OpenCode and Antigravity still visit every
  eligible row in SQL. Claude and Codex keep
  [compact project facts](../docs/research/190-project-discovery-facts.md).

Any fix must give the same rows as a full rebuild.

Found 2026-11-09 after the [SQLite sweep](sqlite-cleanup-and-wins.md). Narrowed
2026-12-27 by
[Plan 204](../docs/tactical/204-performance-lock-in-and-cleanup.md) Stage 7;
earlier findings are in this file's Git history.
