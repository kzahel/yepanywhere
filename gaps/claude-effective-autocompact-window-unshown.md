# Claude effective auto-compact window is not surfaced in session info or model card

When Claude Code lowers a 1M-window model's auto-compact window at runtime —
for example via Anthropic's `tengu_glimmering_blanket` experiment setting
`400,000` on `claude-opus-5-5` and `claude-fable-5-2` (auto-compacting at
~367k tokens) — Yep Anywhere's main context meter still shows usage against
the model's full `1,000,000` `contextWindow` (cached in
`model-context-windows.json` via
`packages/server/src/services/ModelInfoService.ts:66`), so compactions appear
to fire inexplicably around ~37% with no visible explanation in session info
or the model card.

The Claude Agent SDK already exposes the live effective compaction window
through `query.getContextUsage({ detail: "summary" })` (no per-category
token-count API calls): `rawMaxTokens` (effective compaction window, e.g.
`400,000`), `autoCompactThreshold` (exact trigger, e.g. `367,000`), and
`isAutoCompactEnabled`. YA currently calls `getContextUsage({ detail: "full" })`
only on demand for the usage popover (`packages/server/src/sdk/providers/claude-session.ts`),
projects `maxTokens` and `autoCompactAtTokens` in
`packages/server/src/sdk/providers/claude-context-breakdown.ts:138-145`, and
renders a mark only inside `packages/client/src/components/ContextBreakdownSection.tsx:199-204`.
Nothing fetches the cheap `summary` view proactively, compares the effective
compaction window against the model's full `contextWindow`, or surfaces it in
session info, the main context meter, or the model card.

Related nuance for `claudeAutoCompactPercentOverride`
(`packages/server/src/sdk/providers/claude-session-options.ts`): Claude Code
applies `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` against its effective auto-compact
window (400k under a lowered window), not necessarily the model's 1M window,
and YA does not currently surface or pass `CLAUDE_CODE_AUTO_COMPACT_WINDOW`.

Note on attribution: the SDK does not expose GrowthBook/Statsig flags,
`tengu_*` codenames, or whether a lowered window came from an experiment vs.
`~/.claude/settings.json` (`autoCompactWindow`) vs. env. Reading
`cachedFeatureFlags` in `~/.claude.json` to name experiments would depend on
undocumented internal state, rotating codenames, and per-account AAR arms.
Surfacing the SDK-reported effective auto-compact window/threshold avoids
filesystem guessing and covers all causes (experiments, user settings, env
overrides, and provider defaults).

Not fixed in place: noticed during an investigation of early compactions in
another project. Direction: call `getContextUsage({ detail: "summary" })`
after Claude session init and model switches, expose the effective
`autoCompactWindow` / `autoCompactAtTokens` on session info (and optionally
cache observed effective compaction windows per `(provider, model)` alongside
`ModelInfoService` for the model card), and show when it is lower than the
model's full context window.

Found 2026-12-07 while diagnosing early Claude auto-compactions on 1M models.
