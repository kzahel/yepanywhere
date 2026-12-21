# Claude Gateway "same as main" recaps route by the reported model, not the selected one

`Process.resolveHelperSideModel()` in `packages/server/src/supervisor/Process.ts`
answers `HELPER_SIDE_MODEL_SAME_AS_MAIN` with `this.resolvedModel`. That is the
model each reply reports. A vLLM-backed Claude Gateway service reports the
upstream id (`Qwen/Qwen4-35B-A3B-FP8`), not the qualified id the session
selected (`thor-05::Qwen/Qwen4-35B-A3B-FP8`). When two services advertise that
id, the side-session recap hands the bare id to `ClaudeProvider`'s helper. Its
`getEnv(helperModel)` finds no route, so the recap reaches the *default*
service, which may be neither of the two or may not serve the model at all.

Fork-backed summaries are unaffected: `Supervisor` passes
`launchSettings.requestedModel` first.

Not fixed in place because it is a helper-routing question across providers
(the reported id is the right answer for built-in Claude aliases), separate from
the launch-model fix.

Cheap fix: for `claude-gateway`, resolve "same as main" from
`requestedModel ?? model`, the YA id that routes, before falling back to
`resolvedModel`.

Found 2026-12-21 while fixing service-qualified model launches for
multi-service Claude Gateway setups.
