# Agents can show an ended child as running until the process list is read

A child state change republishes `session-provider-phase-changed`, which
refreshes the session's row in every loaded collection window but not the
process list. A process whose session is outside every loaded window has only
the process list, so its Agents card
([page](../packages/client/src/pages/AgentsPage.tsx)) keeps the last read
status.

The event settles one case: a `background` phase with an uncut list names all
the work that holds the session, so a `running` child missing from it becomes
unknown (`providerChildrenAfterPhase` in
[liveProviderChildren.ts](../packages/client/src/lib/liveProviderChildren.ts)).
Otherwise it names no children:

- During a turn it says only `generating` or `waiting`.
- A null phase is not an end. A provider that records work without retaining
  the session (Codex before plan 208 step 2) has no phase while its children
  run, and neither does a session that waits on an approval.

In those cases an ended child stays Running, and its outcome is missing, until
the next process-list read. A change of the parent's state causes one.

It was not fixed in place because dropping `running` on every such event would
show quiet, still running siblings as Finished: their activity times are as old
as the list. The cheap fix is for the event to carry the changed child states;
the server already compares them to decide whether to publish. A full
`/processes` read per child change is not acceptable.

Found 2026-12-23 while reviewing the subagent surfaces (plan 208 step 3).
