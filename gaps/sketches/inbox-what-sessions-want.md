# Inbox rows that say what each session wants

Status: sketch, not urgent (graehl, 2026-12-25). Nothing here is implemented.

A finished session's row shows its opening prompt. What it concluded, and
whether it wants anything, is in its last message. Of 18 recent sessions in
this project read on 2026-12-25, nine ended with something for the user to do,
always in prose. At least four of those were push or publish requests that later
pushes had already satisfied, so collecting requests is half the job and
clearing them is the other half.

## Route: extend Inbox

graehl's direction is to assume [Inbox](../../topics/inbox.md), which already
has the tiers, the project filter, labels, the Grouped view of created
sessions, and Allow/Deny state. No separate page. What the
[mockup](../../packages/client/design/scenes/ProjectOverview.specimen.tsx)
(`pnpm -s design:shot scenes-project-overview --phone`) adds to it:

- the row leads with the request or result; the session title goes beneath;
- four kinds: **Question**, **Your action**, **Worth a look**, done;
- choices answered from the row, as async questions are;
- one row when several sessions want the same action, such as a restart;
- **Mark done**, and automatic clearing where YA can check the fact, such as a
  named commit reaching `origin/main`.

Proposed limit: "worth a look" means a decision the user may want to change or
something to view. Listing every finished task would rebuild the session list.
Scoping to a subtopic can use the existing label filter.

## Where the status comes from

1. **YA's own facts:** approvals, blocking questions, errors, turn ended.
2. **Declared by the agent** in a fixed format, the direction graehl prefers.
3. **A helper model**, only for turns that lack the line.

graehl notes that 2 and 3 each make the other's remaining task easier.

### Status lines

Plain text works in every harness, needs no tool or permission, and stays in
the transcript. Draft boot text, not yet in any boot file:

````markdown
## Status lines

End every turn's final message with one or more status lines, each alone on
its line, most important first. YA builds the user's Inbox from them.

```
@@status/1 ask "Delete the borderline test sessions too?" ["Delete them","Keep them"]
@@status/1 do "Restart the provider-host workers to load the new Claude SDK"
@@status/1 look "Stopped Codex turns now say who interrupted them"
@@status/1 done "Middle-click on the sidebar icon opens a new window"
```

- `ask`: you want an answer or approval; the choices are optional.
- `do`: a step only the user can take.
- `look`: a result to open, or a decision you made that they may want to change.
- `done`: nothing is wanted; say what was accomplished.

Write each headline for someone who has not read the session. These lines
replace your previous turn's, so repeat what is still open and drop what is
settled. Explain any request in the message too. Subagents omit status lines.
````

- **Every turn, not only when something is wanted.** A missing line then means
  the agent forgot, which can be counted and repaired.
- **Placement:** `~/agents/AGENTS.ya.md`, which every harness boot carries since
  2026-12-25. YA could inject the text for other users once it renders the
  lines, but outside Claude its global context is a prefix on the first message
  ([placement](../../topics/agent-context-injection.md#current-ya-placement)),
  which compaction can drop.
- **Until YA parses them** the lines show raw at the end of each reply.
- **Enforcement in reserve:** YA already registers a Claude `Stop` hook that only
  observes. It could ask for a missing line at the cost of another step. The
  Codex equivalent is untested.

### Helper model

graehl is open to a small local model made for this and shipped with YA. The
job is narrow: last message in, kind and headline out. In a sample of 1,832
Claude turn endings, half were under 870 characters and 99% under 4,400.

- Status lines are its training labels, so the format comes first. Labels copy
  the authoring agent's judgement, so a hand-checked set is still needed.
- First baseline: the existing `helperSideModel` ("cheapest") used for recaps.
  Claude's own recaps already produced a usable request in two of the 18.
- YA ships no inference runtime. A bundled model needs one that suits the
  [minimalist runtime](../../DEVELOPMENT.md#contribution-ethos-minimalist-runtime),
  an optional download, and training data cleared for release: transcripts
  contain private and work text.
- The turn-end judge in
  [premature-idle-turn-watchdog](premature-idle-turn-watchdog.md) reads the
  same input; one model should answer both.

## Existing pieces to reuse

- [Async questions](../../topics/provider-output-contract.md#answering-and-discovering-questions):
  answerable rows, inline reply, Inbox counts. Codex only today. Dismissed and
  answered state is per browser; Inbox across devices needs it on the server.
- `updateSessionMetadata` in [HTTP v0](../../topics/http-api-v0.md) already lets
  an agent set labels and title.
- [OSC 7501](osc-7501-program-status.md) has a similar vocabulary (`blocked`,
  `done`, `error`) if a provider ever emits it headlessly.
- [Boss mode](../../topics/boss-mode.md) and a tracking session are not needed
  for this: each session reports for itself. The
  [project boss session](project-boss-session.md) sketch builds on it.

## Order, when picked up

1. Add the boot text. After some days, count compliance by harness and model.
2. Parse the lines into Inbox rows, with server-owned done state.
3. Add clearing by checked fact, then a helper where compliance lags.

Found 2026-12-25 while comparing YA with Claude Code Projects.
Contributing-model: claude-opus-5-6
