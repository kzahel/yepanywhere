# v0 shows Antigravity steers where they were sent

`Process` places a steer's echo where the provider took it
([contract](../topics/http-api-v0.md#compact-conversation-reads)). Claude,
Codex and Pi report that in their output. Antigravity does not, so its steers
keep the place where they were sent, and a reply already on its way appears
under `agent:<steer id>`. The web client's own order is unaffected.

Observed on `agy` 1.6.1 over ACP with a scripted model:

- A steer is a second `session/prompt`. Its response is not evidence: the
  second of two steers returned `end_turn` before either was taken.
- Output chunks carry `messageId: step-N`, but nothing reports the steer's own
  step. YA's adapter publishes a steer's row when it sends it, so that row says
  nothing about when it was taken either.
- `AntigravityTranscript` joins the interrupted reply and the answer into one
  live row, so there is no boundary to place the steer at.
- The log is no ready substitute. It recorded one steer after another model
  reply when a tool was running, and two steers in reverse order.

A fix would split a live row when its chunks' step changes, and place the steer
by its logged `USER_INPUT` step. Check the log's order against the model
requests first. An ACP notice naming the prompt would be simpler, if `agy`
gains one: publish `inputTakenNotice` (`sdk/input-taken.ts`) for it, and the
rest already works.

Found 2026-12-22 while fixing Pi's live-to-saved handoff; narrowed 2026-12-23
once the other providers reported it.
