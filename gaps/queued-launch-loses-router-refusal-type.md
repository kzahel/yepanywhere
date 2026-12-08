# Queued v0 launches report router refusals as uncertain

When a v0 `create_session` waits in the Supervisor's launch queue and Agent
Auth Router then refuses it (credits required, login required, any
`RouterRefusedBeforeProvider`), `Supervisor.ts` (queued failure path near
`queued_session_failed_callback_failed`) passes only the reason text to
`onFailed`, except for `ProviderMemoryCapacityError`. `SessionCommands`
(`core-api/session-commands.ts`, `failed`) therefore records
`launch_uncertain` although no provider started, and a caller loses the typed
`credits_required` code that the direct path reports.

Not fixed in place because `Supervisor.ts` is at its source-file budget. The
cheap fix is to forward the error object for router refusals as it already
does for memory capacity, and to classify `RouterRefusedBeforeProvider` in
`failed` the way the direct path does in `native-session-commands.ts`.

Found 2026-12-08 while reviewing Codex credit consent for AAR pool admission.
