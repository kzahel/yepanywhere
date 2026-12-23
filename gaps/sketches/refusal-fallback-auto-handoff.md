# Automatic refusal / model-downgrade detection and pre-refusal handoff

Intended future work (no present contract violation). Companion to
[v0-supervisor-friendly-api.md](v0-supervisor-friendly-api.md) and the
existing transcript-layer parser in
`packages/shared/src/transcript/capabilityRestriction.ts` and
`packages/shared/src/claude-sdk-schema/entry/SystemEntrySchema.ts`.

## Motivation & observed failure mode

When Claude Opus 5.6 hits a safeguard false positive (observed in session
`ea8d9d13-42a2-4b22-8380-e9473d0f1877`), the rollout emits:

1. `type: "assistant"`, `message.model: "claude-opus-5-6"`,
   `message.stop_reason: "refusal"`
2. `type: "system"`, `subtype: "informational"`, `level: "notice"`,
   `content: "Opus 5.6's safeguards stopped the response above · continuing once with that noted"`
   (observed twice before fallback)
3. `type: "assistant"`, `message.model: "claude-opus-5-5"` (fallback model
   already executing `tool_use` before the audit row)
4. `type: "system"`, `subtype: "model_refusal_fallback"`,
   `level: "warning"`, `trigger: "refusal"`,
   `originalModel: "claude-opus-5-6"`, `fallbackModel: "claude-opus-5-5"`,
   `apiRefusalCategory: "frontier_llm"`

Two problems follow:

- **Supervising agents (`ya-v0`) are blind to it:** YA's v0 `core-api` and
  `scripts/ya-v0.mjs` do not project `capabilityRestriction`,
  `model_refusal_fallback`, safeguard `informational` notices, or
  `stop_reason: "refusal"` in session status, `read`, or `follow`.
- **The downgraded model cannot be trusted to write an honest handoff:**
  Observed evidence shows that once downgraded after a refusal, the
  fallback model's own summary/handoff can omit, soften, or distort what
  happened or what remains. Any automated recovery must therefore **fork
  from the transcript prefix strictly before the first refusal/warning**
  rather than asking the downgraded session to summarize itself.

## Desired outcomes

1. **First-class v0 & `ya-v0` visibility (live + status):**
   - Project `capabilityRestriction` and safeguard-warning state (first
     `stop_reason: "refusal"`, safeguard `informational` notice,
     `model_refusal_fallback`, and unexpected `message.model` drift) onto
     v0 session summaries and `/follow` events.
   - Add a `ya-v0` option (e.g. `--abort-on-refusal` / dedicated exit code
     such as `15`) that immediately cancels and stops a supervised worker
     on the first refusal/warning and reports the pre-refusal message UUID
     / cursor to the supervising agent.

2. **Automatic pre-refusal fork + cross-model handoff (interactive & supervised):**
   - Detect the trigger threshold (configurable: **first refusal/warning**
     vs **`model_refusal_fallback`**; default to first warning for
     supervised workers or opt-in sessions).
   - Automatically pause/cancel the degraded Claude session before the
     fallback model executes further tool calls.
   - Construct a clean handoff context from the **pre-refusal transcript
     prefix** (ending strictly before the refused assistant/user turn,
     paired with live `git status` / `git diff` if dirty) — never from
     post-refusal or fallback-model output.
   - Launch a successor session on a configured alternate provider/model
     (e.g. Antigravity / Gemini Neon or Codex) seeded with that
     pre-refusal prefix / handoff packet, linked via YA's session
     relationship graph (`forked_from` / `handoff_from`) so the user or
     supervisor can continue seamlessly from that point without
     re-delegating that continuation to Claude.

## Open decisions

- **Trigger granularity:** Should interactive sessions offer a one-click
  "Fork pre-refusal to <alternate model>" action on the
  `CapabilityRestrictionBadge` first, while `ya-v0` gets automatic
  `--abort-on-refusal` immediately?
- **Cross-provider transcript seeding:** How much of the pre-refusal
  Claude transcript should be projected into the alternate provider's
  initial prompt vs summarized by the *target* (non-downgraded) model
  reading the pre-refusal JSONL slice directly?
- **Dirty-workdir handling:** If the fallback model already ran a tool
  call before cancellation landed (as in `L4251`), record the pre-turn
  git HEAD / dirty diff or pair with
  [fork-with-worktree-checkpoint.md](fork-with-worktree-checkpoint.md) so
  tainted edits are cleanly surfaced or rolled back.

Found 2026-12-23 while designing `agy` Claude Opus 5.6 implementer
subagent delegation (`~/agents/AGENTS.agy.md`).
