# Two places decide how a v0 launch is routed

`resolveLaunch` (`packages/server/src/core-api/launch-resolution.ts`) chooses a
saved router pool or direct routing for what the caller left out. Then `start`
in `native-session-commands.ts` decides again, from the same optional fields,
whether the launch is explicit, direct or inherits the caller's router account.
Consequences: a short model name is looked up in the direct catalog although the
launch may inherit a router, and the receipt's `launch` has no model when the
inherited account supplies it.

Fix: resolve the caller's router binding once, before names and defaults, and
pass the decided route to the native owner.

Found 2026-12-25 by an independent review of launch defaults.
