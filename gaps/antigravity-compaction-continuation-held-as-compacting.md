# agy's post-checkpoint turn is held as "compacting" for its whole length

`agy`'s `/compact <instructions>` writes its `CHECKPOINT` and then, inside
the same `session/prompt`, runs an ordinary model turn that is given the
instructions and a summary that says to "resume work". A real model treats
that turn as a request to keep working. YA confirms compaction only when the
prompt returns `end_turn`
([antigravity-compaction.ts](../packages/server/src/sdk/providers/antigravity-compaction.ts)),
so the whole agentic turn counts as compaction:

- the session state stays `compacting` and the compact receipt stays
  `completion: unknown`, although the checkpoint is already on disk;
- after 180 s the queued entry becomes "Compaction outcome unconfirmed after
  180s; wait for completion or stop the session"
  ([Process.ts](../packages/server/src/supervisor/Process.ts)
  `startQueuedCompaction`), and it stays that way while `agy` visibly works;
- input sent during that turn is held, not steered;
- the continuation prompt queued behind the compaction (the pattern v0
  `createInput` help recommends: "queue a deferred compact, then queue the
  continuation prompt, then end your turn") arrives only after the work it
  asks for is done, so it is stale.

Incident 2026-12-04: YA session `6e248012-6324-4c9c-b501-f7289b2ade43`
(native `1c79dd70-c492-42b3-8241-523c3b7f9935`, Gemini 4 Neon). The
checkpoint was written at 17:00:15Z. The post-checkpoint turn did all of
Slice 3 (about 200 steps) until 17:46:41Z. The receipt `13779f5a` reported
`compacted` at 17:47:07Z, and the queued "Compaction complete. Proceed"
prompt was answered with "already complete". The earlier 15:34Z compaction
in the same session ran Slices 1 and 2 the same way.

[provider-host-compaction-rpc-timeout-wedges-session.md](provider-host-compaction-rpc-timeout-wedges-session.md)
(`c52f28d27`) removed the 30 s RPC timeout and streamed the continuation,
but its tests, like `app-antigravity-v0.test.ts`, answer the continuation
with one immediate text reply. Nothing exercised a long continuation, and
the v0 test asserts the receipt is *not* compacted during it.

Repro (real `agy`, scripted model, about 190 s):
`treats agy's long post-checkpoint turn as compacting until it ends` in
[app-antigravity-gap-repros.test.ts](../packages/server/test/native-app/app-antigravity-gap-repros.test.ts).
Run it with the gap-repro command in
[native provider testing](../topics/native-provider-testing.md). On
2026-12-04 it failed on all three soft checks: receipt `unknown`, state
`compacting`, and gate `unconfirmed` at 185 s. It also confirmed that the
continuation request carries the `/compact` instructions.

Only `/compact` with instructions continues. A 2026-12-04 probe ran real
`agy` 1.5.13 against the scripted model from an idle session. A bare
`/compact` made the summary request and then nothing more for 15 s.
`/compact keep AGY_BARE_FACTS` made a third request whose only content was
the new context summary. That summary listed `/compact keep AGY_BARE_FACTS`
as the latest user request, so the model answers the instructions as a
task. The instructions also reach the summary request itself, so dropping
them would lose the focus they give the summary.

Direction (unqualified): confirm the compaction when the new `CHECKPOINT`
appears, and present the rest of the prompt as an ordinary running turn
(stoppable and steerable, with deferred input waiting for its end as for any
turn). Separately, make v0 help say that an Antigravity compact with
instructions already continues on them, so a separate continuation prompt
duplicates the work.

Found 2026-12-04 while investigating a blockfun Antigravity session whose
self-queued compaction "never went idle".
