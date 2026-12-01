# Issue confirmation is queued again when a captured mention is redelivered

`IssueStore.captureText` (`packages/server/src/services/issues/IssueStore.ts`,
the `INSERT OR IGNORE INTO issue_confirmations` before the evidence upsert)
queues a pending tracker confirmation for every extracted reference before it
knows whether that occurrence was already stored. A reference captured while
confirmation was off therefore gets a tracker lookup when the same message is
redelivered after confirmation is turned on — for example when an already
indexed session window is viewed again. The
[topic](../topics/issue-session-associations.md#tracker-confirmation) promises
that enabling confirmation never sets a backlog loose.

Not fixed in place: it predates Slack thread references and is reachable only
through redelivery. An independent review of plan 201 reproduced it through a
cursor replay, which that plan then withdrew.

Cheap fix: compute the occurrence before the confirmation insert and skip the
insert when `session_issue_evidence` already holds that `(session_id,
occurrence)`. Add a store test: capture with confirmation off, enable it,
capture the same message again, expect no confirmation row.

Found 2026-12-01 while reviewing Slack thread references (plan 201).
