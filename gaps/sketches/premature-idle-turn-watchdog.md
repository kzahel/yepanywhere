# Premature idle turns when an agent forgets to arm a follow-up action

An agent can plan a follow-up tool call in its internal reasoning and then end
the turn with plain prose and `tool_calls: []`. Because the provider harness
finishes the turn cleanly with no active timer or background task, Yep Anywhere
accurately transitions the session to `idle` (`providerRetention.retained:
false`), and unless the operator happens to notice, a supervising workflow
silently stalls indefinitely.

Observed on 2026-12-11 in an Antigravity (`gemini-4-neon`) supervisor session
coordinating child worker sessions via Yep Anywhere v0: after launching a
worker, the model reasoned about arming a 240 s `schedule` timer and then
emitted a plain assistant message ending with `"Checking back in 4 minutes."`
with no tool calls. `agy acp` ended the turn cleanly six seconds later; the
launched child worker kept running `in-turn`, while the supervisor sat `idle`
until manually nudged.

This is a close sibling to
[unflagged-mid-sentence-turn-endings.md](unflagged-mid-sentence-turn-endings.md):
in both cases the provider reports a normal turn ending, and brittle
regex/punctuation heuristics alone risk false positives across providers and
writing styles, whereas a small targeted classifier can distinguish genuine
completion from a dropped action.

## Candidate approaches

### 1. Server-side YA turn-end watchdog (provider-agnostic, opt-in)

Run strictly on the turn-end transition to `idle` (no idle polling or repeating
timers, preserving `topics/architecture-mandates.md`) when a session becomes
fully idle (`!providerRetention.retained`, no pending input request):

- **Stage 1 — Cheap local pre-filter (0 ms, 0 tokens):** skip ordinary Q&A
  turns. Escalate only when structural or textual signals suggest an abandoned
  handoff — for example, the session has active `in-turn` child/created
  sessions (visible via `Supervisor` / session relationships) with no armed
  background timer, or the final assistant text contains phrasing like
  *"checking back in ..."*, *"I'll wait ... and check"*, or *"next I'll run
  ..."* with no matching trailing tool call.
- **Stage 2 — Small judge model (`helperSideModel`):** reuse the existing
  `helperSideModel` (`"cheapest"`) pattern already wired for `recapMode` and
  `promptSuggestionMode` (`packages/server/src/supervisor/Process.ts`,
  `Supervisor.ts`). Pass the final assistant reply plus a compact summary of
  the last few tool calls and ask for a structured verdict
  (`{ forgotAction: boolean, reason: string }`).
- **Response policy (configurable):**
  - **Surface / alert:** mark the session as needing attention (or attach a
    turn-ending warning) so it does not quietly disappear into `Idle`.
  - **Bounded auto-nudge:** optionally queue a single continuation prompt
    asking the agent to arm the missing tool call or confirm it is genuinely
    done.
- **Guardrails:** hard cap of 1 auto-nudge per turn/incident (no infinite
  loops), short timeout (e.g., 3–5 s), fail open to normal `idle` on any judge
  error or timeout.

### 2. Provider-native `Stop` hook (Antigravity CLI)

Antigravity CLI supports a `Stop` hook (`<gemini-dir>/config/hooks.json`) that
fires when the execution loop terminates with
`{ terminationReason, fullyIdle, transcriptPath, executionNum }` and can return
`{"decision": "continue", "reason": "..."}` to bounce the agent straight back
into the turn before it settles.

- Works inside the same turn without a visible extra user message, and can
  combine the same fast pre-filter + direct HTTP judge call (avoiding recursive
  `agy` invocations).
- Open checks before relying on it: verify `Stop` hooks fire reliably under
  `agy acp` and respect routed profiles (`<dataDir>/agent-auth-router/antigravity-home/config/hooks.json`;
  see [routed-antigravity-drops-user-customizations.md](../routed-antigravity-drops-user-customizations.md)),
  and enforce a strict `executionNum` retry cap + fail-open timeout.

## Why not fixed in place

This is a new opt-in supervision feature rather than a bug in Antigravity
active-session tracking (which accurately tracked every session that did arm
`schedule`). Shipping it requires product/UX decisions on:

- alert-only vs. bounded auto-nudge behavior,
- per-session / supervisor opt-in vs. global setting,
- acceptable false-positive rate and judge latency/cost budget, and
- whether to implement it centrally in Yep Anywhere across all providers, as a
  provider hook, or both.

Found 2026-12-11 while investigating why an Antigravity supervisor session went
idle after replying "Checking back in 4 minutes." without calling `schedule`.
