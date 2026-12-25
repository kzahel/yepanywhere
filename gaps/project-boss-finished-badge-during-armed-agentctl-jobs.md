# Boss panel groups workers waiting on armed `agentctl` jobs under `Finished`

Noticed 2026-12-25 while supervising 5 active sessions under a project boss on
`~/draft`: sessions that have finished a turn and are idle waiting for armed
`agentctl` background/Spot completion wakes (e.g., `hybrid-transcript-repair`
with live AWS Spot training jobs, `LOO talk` with active local GPU + Spot runs)
appear under `Finished` in the Boss panel (`Boss of 2 active · 3 finished`).

That makes long-running workers with live compute/billing still in flight look
complete at a glance.

Likely direction: distinguish sessions that are merely idle between turns (or
have an armed wake/background job) from genuinely finished/stopped work in the
Boss panel — e.g., surfacing `Waiting on wake` / `Idle` separately from
`Finished` (or reading armed wake state / `agentctl` active status where
available).

Contributing-model: 4-neon-high
