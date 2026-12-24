# The sessions route still passes compact-window models nothing reads

`resolveCompactModelSettings` looks up only the requested model's window, but
`packages/server/src/routes/sessions.ts` still passes two inputs that are now
ignored: `modelCandidates` in the fork-summary target and the queued-message
launch, and `sourceModels` in restart handoff/fork and the stale-session
handoff. Both survive as optional `@deprecated` inputs, in
`sessions/session-compact-thresholds.ts` and
`sessions/session-launch-settings.ts`, only so those four calls typecheck.

Not fixed in place: another Plan 210 worker owned `sessions.ts` when the
fallback lookup was removed. The fix is to delete the four arguments, the two
option fields, and any source-model reads left unused.

Found 2026-12-24 while removing the unreachable compact-window fallbacks.
