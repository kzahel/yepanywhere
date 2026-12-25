# A New Session choice made before settings load replaces the saved defaults

Choosing an option on New Session saves it at once as the new default. The
effect in `useNewSessionOptions.ts` that does so builds the whole
`newSessionDefaults` object from `newSessionDefaultsRef.current`, and
`newSessionDefaultsToSave` treats a missing value as an empty object. If the
settings response has not arrived, the write drops every other provider's saved
choices and resets shared ones such as Recaps.

[Session defaults](../topics/session-defaults.md) makes preference writes wait
for current settings when the display came from a browser snapshot
(`displayDefaultsPending`). A tab with no snapshot has no such wait.

To reproduce, seed `newSessionDefaults` with a Claude entry and Recaps
`side-session`, delay the `/api/settings?bootstrap=...` response by 700 ms, and
pick another provider on `/new-session` before it arrives. In a browser spec
removed 2026-12-25, that pick saved defaults without the seeded Claude entry,
and with Recaps `off`.

Likely fix: hold the write while settings are loading, then merge the user's
choices over the loaded defaults. It was not fixed in place because the same
load also seeds the form, so the fix must decide which choices survive it.

Found 2026-12-22 while repairing CI on `main`.
