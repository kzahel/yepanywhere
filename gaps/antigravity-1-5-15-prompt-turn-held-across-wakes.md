# Antigravity 1.5.15+ holds the prompt turn across background wakes

Since 1.5.15, `agy acp` keeps a `session/prompt` turn open while
non-daemon background tasks or subagents run. The turn stays open across
background wake-ups and ends only after that work finishes, reporting
combined token usage. Daemon tasks still end the turn immediately (agy
changelog, 1.5.15). YA's detached-wake model assumes the turn ends at the
initial reply and that later wakes arrive while the session is
`background`. On 1.5.21 a scheduled wake leaves the session `in-turn`, and
the wake, queue and reload scenarios that depend on that boundary time out.
Production YA runs the user's installed `agy`, so this already affects any
installation at 1.5.15 or later; 1.5.21 is the current release.

On Linux x64, 2026-12-02, with the scripted model API, the selection from
[checking an Antigravity upgrade candidate](../topics/native-provider-testing.md#checking-an-antigravity-upgrade-candidate)
had 11 failures out of 80 on 1.5.21, against 1 on the 1.5.13 pin. That one
is the shared [log projection](antigravity-linux-log-projection-tool-rows-differ.md)
failure. The ten new failures:

- `native-provider.test.ts`: retains a scheduled wake and publishes its
  later reply on the same owner (5 s timeout).
- `app-antigravity-gap-repros.test.ts`: detached reply with delayed
  settlement, queue/patient delivery after the native wake (both 30 s
  timeouts), and the reload case without the Provider Host
  (`in-turn` where `background` is expected).
- `app-antigravity-hosted-reload.test.ts`: the detached-wake case never
  reaches its `detached schedule` barrier.
- `app-antigravity-v0.test.ts`: v0 steer/compact/follow and the
  `invoke_subagent` children case (`in-turn` where `background` is
  expected).
- `native-antigravity-external-writer.test.ts` (120 s timeout) and both
  `native-antigravity-live-memory.test.ts` detached-wake cases (90 s
  timeouts).

Not fixed in the 2026-12-02 provider refresh because adapting is a design
change, not a version bump. A held turn could become YA's turn boundary,
gated on a `ANTIGRAVITY_HELD_WAKE_TURN_MIN_VERSION` of 1.5.15 per
[provider version support](../topics/provider-version-support.md). Or YA
could keep its detached model by treating the held turn's later output as
wake output. The choice decides what the user sees as busy and when queued
and patient messages are delivered. Diagnose the first timeout by reading
the ACP frames before choosing.

Found 2026-12-02 while qualifying agy 1.5.21 during a provider refresh.
