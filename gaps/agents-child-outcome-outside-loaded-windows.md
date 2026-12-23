# Agents can show an ended child as running until its parent's turn ends

A child state change republishes `session-provider-phase-changed`, which
refreshes the session's row in every loaded collection window but not the
process list. A process whose session is outside every loaded window has only
the process list, so its Agents card
([page](../packages/client/src/pages/AgentsPage.tsx)) keeps the last read
status.

The client already uses the event once the turn is over: it then names all held
work, and a `running` child that is missing from it becomes unknown
(`providerChildrenAfterPhase` in
[liveProviderChildren.ts](../packages/client/src/lib/liveProviderChildren.ts)).
During a turn the event names no children, so a child that ends while its parent
continues stays Running, and its outcome is missing, until the next
process-list read. A turn's end or an approval causes one.

It was not fixed in place because dropping `running` on every such event would
show quiet, still running siblings as Finished: their activity times are as old
as the list. The cheap fix is for the event to carry the changed child states;
the server already compares them to decide whether to publish. A full
`/processes` read per child change is not acceptable.

Found 2026-12-23 while reviewing the subagent surfaces (plan 208 step 3).
