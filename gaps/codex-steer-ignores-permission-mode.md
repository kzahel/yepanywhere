# A message steered into Codex runs under the turn's permission mode, not its own

A message carries the permission mode chosen when it was sent. Codex takes a mode
only at a turn's start: `turn/steer` has no field for one
(`packages/server/src/sdk/providers/codex-session.ts`, `steer`). So a message
queued in Plan mode and then steered into a Default turn runs under Default, and
nothing on the page says so. The same holds for a composer steer sent just after
the mode was changed, and for v0 steers.

`canShareSteer` (`packages/server/src/supervisor/deferred-delivery-groups.ts`)
keeps messages with different modes in separate steers, but does not compare them
with the running turn.

Left alone because the user asked for the message to go now, and the choice is
theirs to make: refuse the steer so that it begins the next turn in its own mode,
or steer it and show which mode applies.

Found 2026-12-30 by the independent review of steering queued messages.
Contributing-model: opus-5.6
