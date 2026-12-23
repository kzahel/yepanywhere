# A Codex subagent cannot be stopped from YA after its parent's turn

A running Codex child retains its session after the parent's turn ends, but
nothing in YA stops that child alone. `CodexSession.interrupt`
(`packages/server/src/sdk/providers/codex-session.ts`) returns `false` when
the parent has no active turn, and interrupting an active parent turn leaves
its children running. The user can only ask the agent to interrupt the child
or terminate the whole session.

Not fixed in place: it needs a decision on whether Stop should end background
children, on their own or together with the turn, and how that matches Claude's
background tasks. Cheap fix once decided: `CodexSubagentWork` already knows
each running child's thread and turn id, which is what `turn/interrupt` takes.

Found 2026-12-23 while making running Codex children retain their session.
