# Mid-session effort change

> A mid-session effort change misses the provider's prompt cache on many
> models (Claude keys its cache by effort except on Opus 5.5 and 5.6 and
> Sonnet 5.6; older Codex
> models send effort at request level), so on a long-context session the
> next request re-reads the whole prompt; YA warns before such a change on
> enabled providers past a configurable token threshold, skips models that
> keep the cache, and offers a fork at the new effort instead.

Topic: mid-session-effort-change

Status: implemented 2026-09-19. The per-provider enablement and token
threshold live in Settings → Providers; the warning fires from both effort
surfaces (the composer's thinking chooser and the provider-badge model panel).
Per-model configuration is deferred; see
[mid-session-effort-change.sketches.md](mid-session-effort-change.sketches.md).
Browser check: `packages/client/e2e/long-context-effort-warning.spec.ts`
drives both surfaces against a mocked long-context session and records the
dialog captures.

Related topics: [claude-thinking-config](claude-thinking-config.md) (how the
live effort control is applied), [provider-fork-support](provider-fork-support.md)
(the fork the dialog offers), [cache-miss-accounting](cache-miss-accounting.md)
(how a re-read shows up afterwards), [prompt-cache-keepalive](prompt-cache-keepalive.md),
[settings-ui-placement](settings-ui-placement.md).

## Why

On Claude, the prompt cache is keyed by effort on most models: changing it
mid-session makes the next request miss the whole cached prefix, tools and
system prompt included, and re-read the conversation at cache-write price.
The request text does not change; only the `output_config.effort` parameter
does (measured on Sonnet 5; see the
[evidence companion](mid-session-effort-change.evidence.md)). Opus 5.5,
Opus 5.6 and Sonnet 5.6 are the measured exceptions: their cache survives
the same change. On older Codex
models the effort is the request-level `reasoning.effort`, and OpenAI's own
guidance is to keep that unchanged to preserve the cached prefix; GPT-6
models instead record the change in history and keep the cache. Either way a
routine-looking control can silently cost a full re-read of a 200k-token
session, which is the same class of cost the
[cache-miss-accounting](cache-miss-accounting.md) monitor exists to surface
after the fact. This topic surfaces it before.

## Contract

- **Trigger.** Before YA applies a thinking option whose *effort component*
  differs from the session's current one. The effort component is the level
  of an `on:<level>` option and absent for `auto` and `off`, so `auto` →
  `on:high` and `on:high` → `off` count as changes while `auto` → `off` does
  not. Both mid-session surfaces route through one guard: the composer's
  live thinking chooser (`SessionPage.handleLiveThinkingChange`) and the
  provider-badge model panel (`ModelSwitchModal.applyConfig`).
- **Condition.** The session's provider is checked in the setting, the
  session's last request size (`contextUsage.inputTokens`, the whole prompt
  including cached reads on Claude) is known and at least the threshold, and
  no cache-safe mechanism exists for the provider/model pair
  (`effortChangeKeepsPromptCache` in
  `packages/shared/src/long-context-effort-warning.ts`). On Claude the
  cache-safe ids are `claude-opus-5-5`, `claude-opus-5-6` and
  `claude-sonnet-5-6`, ignoring a trailing `[1m]` or
  dated-snapshot suffix; the session's resolved model decides, and an
  unresolved selection alias such as `opus` still warns, because it may
  later resolve to an unmeasured version. On Codex the rule is inverted:
  only the older generations warn (GPT-5 and earlier, matching `gpt-[0-5]`,
  and `gpt-daybreak-*`), and every other model, including future ones, is
  treated as cache-safe; see § Provider notes. A session with no known model
  still warns. Each exemption rests on a warm-session measurement recorded
  in the evidence companion (`claude-opus-5-5`: 2026-09-24; Codex GPT-6:
  2026-10-29; `claude-opus-5-6` and `claude-sonnet-5-6`: 2026-12-21). The behavior belongs to the provider API, not YA or the
  provider CLI, so re-measure on a model or CLI refresh before changing
  either list.
- **Dialog.** States the last request size and the from/to efforts, and
  offers three choices: **Change anyway** applies the change exactly as it
  would have without the warning; **Fork at <effort>** creates a
  `clone-latest-complete` fork whose launch settings carry the new thinking
  option and navigates to it, leaving the source session untouched at its old
  effort; **Cancel** applies nothing. The fork choice is hidden when the
  session cannot be forked now (provider without fork support, session owned
  elsewhere, or a turn in flight). It is also hidden when the same model-panel
  save switches the model: the fork carries only the thinking option and
  would keep the source's model, so the choices are Change anyway (both
  changes) or Cancel. Fork eligibility remains live while the
  dialog is open and is checked again on selection, including when initial
  metadata reconciliation establishes that the session is idle. Dismissing
  the dialog is Cancel.
- **Fork launch settings.** The fork route accepts an optional `thinking`
  option and records every fork's inherited settings as its effective launch
  settings; when present, that option overrides thinking/effort while retaining
  the inherited model and the source's permission mode and
  service tier, by the same source-plus-overrides inheritance a restart or
  handoff uses (`inheritSuccessorLaunchSettings`); `thinking` accepts the
  same wire options as any other launch (`isThinkingOption`), and anything
  else is refused before a fork is created. The fork's composer therefore
  sends that effort on its first
  turn instead of the browser's per-model default, and server-side turns use
  it too. A fork without `thinking` inherits the source's settled thinking and
  effort, alongside its permissions, model and service tier; see
  [provider fork support](provider-fork-support.md#launch-settings-inheritance).
- **Setting.** `longContextEffortWarning` is a server-persisted setting
  ([settings-ui-placement](settings-ui-placement.md) mechanism 3) with
  per-provider checkboxes and `thresholdTokens`. Default: Claude and Codex
  checked, 5,000 tokens. The slider spans 0–500,000 tokens; the exact field
  accepts any non-negative integer. 0 warns on every effort change. It is
  edited in Settings → Providers beside the other per-provider rows.
- **Older servers.** A server that does not return the setting never warns
  and never receives a `thinking` fork field; the client offers nothing
  extra. Presence of the setting is the gate, since the setting and the fork
  field shipped together.
- **Default-on rationale.** This is a warning about a hidden cost of an
  existing control, not a new behavior of the session; the change still
  happens on confirmation and the previous one-click path remains one extra
  click. That is the bounded exception the maintainer chose over
  [vanilla-defaults](vanilla-defaults.md)' default-off rule; unchecking a
  provider restores the silent path.

## Provider notes

- **Claude.** The fork keeps the source's prefix byte-identical, and forks
  at the *same* effort within the cache window hit the parent's cache
  ([fork-is-the-only-rewind gap](../gaps/fork-is-the-only-rewind-and-changes-the-cache-key.md)
  § Claude). A fork at a *different* effort does not: the cache is keyed by
  effort, so its first request re-reads the whole context just as an
  in-place change would (see the measured forks in the evidence companion).
  The fork saves nothing on the re-read; it only keeps the source session
  unchanged and warm at its old effort. The dialog says so. On Opus 5.5,
  Opus 5.6 and Sonnet 5.6 there is no dialog: the change keeps the cache in
  place.
- **Codex.** A Codex fork changes the thread id and therefore the
  `prompt_cache_key`, and measured forks re-read most of the context
  ([quick-answer fork gap](../gaps/quick-answer-fork-cache-efficiency.md)),
  so the fork choice does not save the re-read on Codex today; it only keeps
  the source session unchanged. The dialog states this. The Codex-side
  remedies are tracked in [codex-cache-features](../gaps/codex-cache-features.md).
- **Codex in-place effort updates.** From Codex 0.165.0 the
  `reasoning_effort_override` feature is default-on: for a model whose live
  catalog entry sets `supports_reasoning_effort_updates`, a changed turn
  effort becomes a `configuration_update` item in history while the
  request-level effort, and so the cached prefix, stays unchanged
  (`core/src/session/reasoning_effort.rs`). The live catalog sets it for
  every GPT-6 model and not for the GPT-5.6 family or Daybreak, and a
  warm-session measurement through YA's `turn/start` effort path confirmed
  both sides (evidence companion, 2026-10-29). YA therefore warns on Codex
  only for those older generations, expecting newer models to keep the
  flag. `model/list` does not expose it, so the split is a model-id rule
  rather than catalog data; re-check `~/.codex/models_cache.json` on a
  Codex refresh.
