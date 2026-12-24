# A repeated Codex command can disappear into its earlier saved run

When a Codex turn runs the exact same command twice within 10 seconds and only
the first run is saved, the client shows one call. The live second run
(`exec-B`) pairs with the saved first one (`call_A`), its row is removed, and
the row shows the first run's output. Only a later read that includes the saved
copy of the second run restores it.

`reconcileCodexToolMessages` in
[codexToolReconciliation.ts](../packages/client/src/lib/codexToolReconciliation.ts)
takes the nearest live call with equal input in the same turn within
`CODEX_TOOL_CORRELATION_WINDOW_MS`. Each reconciliation sees only the rows
loaded now, so "one to one" cannot tell that the saved call already had its own
live copy, or that the saved result finished before the live call started.

Confirmed with complete rows on both sides: loading `call_A` (started at 1 s,
finished at 2 s) and streaming `exec-B` (started at 6 s) left `call_A` with A's
output only. Trimmed conversation loading does not change this: it keeps recent
calls whole, and a call it trimmed pairs only under the stricter rule below.

A cheap partial fix is to refuse a pair whose live start is later than the saved
result, allowing for clock granularity. Calls loaded trimmed already follow that
rule (`isSettledRunOf`). They also require that the saved call started first, and
choose among overlapping runs by when they ended. Runs that also end together
stay ambiguous until the provider links the two IDs. It was left alone because
it changes pairing for every Codex session, which needs native captures.

See also [Bash calls that still duplicate](codex-bash-without-turn-cwd-or-with-login-still-duplicates.md).

Found 2026-12-23 while reviewing trimmed conversation loading (plan 199, step 3).
