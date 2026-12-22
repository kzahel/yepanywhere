# Local Models and Pi First-Class Provider Parity

Topic: pi-provider, gateway-services

Status: implemented (2026-12-22). Slices 1–9 are implemented.

Parent contracts:
- [`topics/pi-provider.md`](../../topics/pi-provider.md)
- [`topics/gateway-services.md`](../../topics/gateway-services.md)
- [`topics/performance-contract.md`](../../topics/performance-contract.md)
- [`topics/provider-history-facts.md`](../../topics/provider-history-facts.md)
- [`topics/media-rendering-and-routing.md`](../../topics/media-rendering-and-routing.md)
- [`topics/http-api-v0.md`](../../topics/http-api-v0.md)
- [`topics/provider-output-contract.md`](../../topics/provider-output-contract.md)
- [`topics/native-provider-testing.md`](../../topics/native-provider-testing.md)

## Goal

Promote Yep Anywhere's three local-model providers — **`pi`**, **`claude-gateway`**,
and **`codex-oss`** — to full first-class provider parity alongside `claude`,
`codex`, and `antigravity`.

**Proving ground:** start with **`pi`** running against two local vLLM
hosts serving `Qwen/Qwen4-35B-A3B-FP8` and sibling local presets. Burn through every Pi gap first — model export,
transcript/media/rendering fidelity, v0 supervision API, bounded pagination &
search, and durable turn identity — then carry the same first-class bar across
`claude-gateway` and `codex-oss`.

## Baseline Audit (2026-12-22)

Verified against `main`, `discovery.sqlite` / `cache.sqlite`, and rollouts from
the local vLLM hosts on a local dev host:

- **Already solid:**
  - `npx tsx scripts/validate-jsonl.ts --pi` passed **1,940 / 1,940 lines**
    across all 15 local Pi files (including 10 Qwen4 vision runs up to
    10.3 MiB, 5 compactions, and 76 tool-result images). Sampled Claude Gateway
    Qwen4 rollouts also validated cleanly.
  - Pi already implements deterministic assistant/tool/compaction IDs, gentle
    steering, tool-approval permission bridge, v0/MC launch instructions,
    native compaction, session forking (`pi-fork.ts`), and media gallery
    live + backfill extraction.
  - Several gateway services serving the same model already support collision
    qualification (`<service>::...`), vLLM effort probing, and Pi `models.json`
    export (`ya-<service>`).
- **Tracked gaps to close in this milestone:**
  - `gaps/pi-gateway-vision-ui-and-output-limit-default.md` (closed by Slice 1)
  - `gaps/pi-v0-conversation-returns-unavailable.md` (closed by Slice 3)
  - [`gaps/provider-shell-result-normalization-audit.md`](../../gaps/provider-shell-result-normalization-audit.md) (Pi Bash error branch)
  - [`gaps/provider-user-turn-durable-identity.md`](../../gaps/provider-user-turn-durable-identity.md) (Pi user-turn UUID; closed by Slice 5)
  - `gaps/pi-executable-leaks-into-hermetic-tests.md`
  - `gaps/claude-gateway-same-as-main-recap-uses-reported-model.md` (closed by Slice 6)
  - `gaps/auto-stop-loses-a-session-whose-model-id-recollides.md` (closed by Slice 6)
  - [`gaps/tool-display-native-provider-coverage.md`](../../gaps/tool-display-native-provider-coverage.md) (non-shell Codex-OSS & Pi coverage)
- **Additional defects found during the 2026-12-22 rollout audit:**
  - `piModelExport.ts` omits `thinkingLevelMap` (supported by Pi 1.10.0 and
    already read by `pi-controls.ts`), so Qwen4 loses `xhigh` in the Pi picker
    and still sends rejected `medium` (HTTP 400 + retry loop).
  - Pi `stopReason: "length"` is not surfaced visibly live or on reload, so
    reasoning-clipped turns look like silent empty stops.
  - `PiSessionReader.mapNode()` drops user-attached image blocks on reload via
    `contentText()` and never computes durable `contextUsage` for the context
    meter.
  - `PiSessionReader` ignores pagination options (`tailCompactions`,
    `beforeMessageId`, `tailTurns`), parses whole 10 MiB+ JSONLs on every
    load/list/preview, lacks `readIssueTextBatch` for bounded content search,
    and `PiSessionCatalogAdapter` stays at `identity`-only fidelity (`title: null`).
  - `media-index-extraction.ts` `timestamp()` multiplies numeric timestamps by
    `1000` (assuming Unix seconds), while Pi `message.timestamp` is already in
    milliseconds.
  - `/v0/servers/self/providers` reports `compaction.supported: false` /
    `honorsInstructions: false` for `pi`.
  - All 8 errors from `validate-jsonl.ts --codex` (across 1,041 files / 665,580
    lines) came from one local-vLLM Codex-OSS rollout where vLLM emits
    `encrypted_content: null`; furthermore, `convertCodexReasoningPayload`
    ignores `payload.content[].reasoning_text` when `payload.summary` is empty,
    dropping 100% of Codex-OSS local-model thinking on reload.
  - `codex-oss.ts` still shells out to per-turn `codex exec` / `codex exec resume`
    instead of sharing `codex app-server`.
  - `claude-summary.ts` classifies any non-`claude-*` model on disk as
    `"claude-ollama"` rather than `"claude-gateway"`.

## Supervision & Execution Protocol

Work is orchestrated with **`ya-supervisor`**, **one slice at a time** in
isolated worktrees (`../yepanywhere-<slice>`) off up-to-date `main`:

- **Implementors / Reviewers (cross-model pairing on every non-trivial diff):**
  - **Opus (`claude-opus-5-6`)** via the maintainer's Claude account pool
    (`routerPolicy: "weekly-pace"`).
  - **Sol (`gpt-6.2-sol`)** via the maintainer's Codex account pool
    (`routerPolicy: "weekly-pace"`).
- Every slice carries explicit file ownership, updates its owning `topics/*.md`
  contract, deletes any closed `gaps/*.md` in the fixing commit, and passes
  `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, and relevant tests before
  merging to `main`.
- **Approval gate:** Per [`DEVELOPMENT.md`](../../DEVELOPMENT.md), Slices 7 and
  8 (Codex schema, reader, and `codex-oss` provider compatibility edits) require
  explicit maintainer approval before editing code.

## Verification Strategy (Three Layers)

1. **Deterministic unit, work-budget, & captured-replay tests (CI-gated):**
   unit/schema tests per module, Layer-1 `withFsCounters` bytes/records budget
   checks for Slice 4, and captured-fixture replay
   ([`packages/server/test/fixtures/captured/README.md`](../../packages/server/test/fixtures/captured/README.md)).
2. **Real executables against scripted loopback model APIs ([`topics/native-provider-testing.md`](../../topics/native-provider-testing.md)):**
   actual installed `pi` (and `codex`/`claude`) binaries running in isolated
   profiles against scripted local HTTP endpoints to deterministically exercise
   `finish_reason: "length"` mid-`<think>`, `thinkingLevelMap`, user/tool images,
   Media Gallery restart backfill, nonzero-exit Bash commentary, multi-compaction
   pagination, v0 `/conversation`, and durable user-turn UUIDs; plus
   `PI_CONTRACT_TEST=true` and focused Playwright UI checks (typing `< 100 ms`
   + desktop/phone captures).
3. **Live qualification on two local vLLM hosts (`Qwen/Qwen4-35B-A3B-FP8`):**
   real vLLM inference in an isolated YA profile verifying zero 400 effort
   retries at `xhigh`, vision reads + user image attachments + Media Gallery
   before/after restart, failing Bash, compaction + pagination, durable context
   bar, v0 `/conversation`, `validate-jsonl.ts` with 0 errors, and sanitizing
   real local rollouts into `packages/server/test/fixtures/captured/`.

---

## Phase 1 — Pi First-Class Proving Ground

Execute one slice at a time in order (Slices 1 → 5), reviewing and integrating
each before opening the next worktree.

### 1 — Gateway-to-Pi export (`thinkingLevelMap`), vision toggle, and safe output-cap default

**Goal:** Eliminate the local vLLM configuration friction that forces manual
settings edits, causes HTTP 400 `medium` effort rejections, hides `xhigh`, and
silently clips `<think>` at 16K output tokens.

- **Pi `thinkingLevelMap` export (`packages/server/src/sdk/providers/piModelExport.ts`):**
  - Derive Pi's `thinkingLevelMap` from the resolved `supportedEffortLevels`
    (configured `GatewayService.effortLevels` / probed levels / family defaults),
    mapping accepted levels to themselves and unsupported levels to `null` (so
    Pi exposes `xhigh` when supported and never sends unsupported `medium`).
  - Apply a safe default `maxTokens` (e.g. `32768`) for reasoning-capable
    gateway exports when neither `service.maxOutputTokens` nor the catalog
    advertises an output limit (preserving explicit `maxOutputTokens` override).
- **Gateway services UI (`packages/client/src/pages/settings/GatewayServicesSettings.tsx`, i18n):**
  - Add a `Supports vision` checkbox per gateway service alongside
    `maxOutputTokens` (tri-state or explicit boolean override matching
    `GatewayService.supportsVision`), plus a brief hint on `maxOutputTokens`
    explaining reasoning-model output caps.
  - Respect client performance/CSS rules (`pnpm css:check`, `pnpm css:classes`,
    `pnpm css:hooks`, `pnpm console:scan`, typing-latency check, and desktop/phone
    artifact captures).
- **Closes:** `gaps/pi-gateway-vision-ui-and-output-limit-default.md`.
- **Contract update:** [`topics/gateway-services.md`](../../topics/gateway-services.md).
- **Verification:** `pnpm --filter @yep-anywhere/server test` (`piModelExport` /
  `gatewayServiceExport` / `pi-controls`), client unit + focused Playwright
  settings check + desktop/phone captures, `pnpm lint`, `pnpm typecheck`.

### 2 — Pi transcript rendering fidelity, Bash error normalization, user images, durable context meter, and `length` truncation

**Goal:** Make every Pi turn — normal, vision-input, nonzero-exit Bash,
output-truncated, or reloaded after restart — render identically to live and
match Tier-1 quality.

- **Surface `stopReason === "length"` (`pi-event-mapping.ts`, `pi-reader.ts`):**
  - Emit a visible truncation notice/indicator on both live `message_end` and
    reloaded `PiSessionReader.mapNode()` when `stopReason === "length"` (especially
    when `<think>` consumed the entire output budget and produced no text or tool
    calls). Keep live and durable message shape/IDs aligned.
- **Pi Bash error `toolUseResult` normalization (`pi-tools.ts`):**
  - On `canonicalName === "Bash"` with `isError === true`, return structured
    `{ stdout, stderr, interrupted: false, isImage: false }` (preserving error
    text and exit code if present in `details`) instead of early-returning raw
    string text, so `BashRenderer` metadata and ACLI commentary engage on nonzero
    exits.
- **Preserve user-attached inline images on reload (`pi-reader.ts`):**
  - When a persisted Pi user message has array `content` containing
    `{ type: "image", data, mimeType }` blocks, emit canonical YA image blocks
    (matching live/media materialization) instead of dropping them in
    `contentText()`.
- **Durable `contextUsage` on reload (`pi-reader.ts`):**
  - Compute `SessionSummary.contextUsage` from the active branch's latest
    assistant `message.usage` (plus known/advertised model context window) so
    the context meter stays accurate after reload/restart.
- **Media & validator hygiene (`media-index-extraction.ts`, `scripts/validate-jsonl.ts`, test setup):**
  - Fix `timestamp()` in `media-index-extraction.ts` so millisecond numeric
    timestamps (e.g. Pi `message.timestamp >= 1e12`) are not multiplied by 1000.
  - Include `~/.pi/agent/sessions` in default `scripts/validate-jsonl.ts` runs
    when the directory exists (keeping `--pi` / `--claude` / `--codex` filters).
  - Clear `PI_EXECUTABLE` and `PI_PATH` in the server hermetic test environment
    so maintainer shell overrides never leak into fixture tests.
- **Closes:** `gaps/pi-executable-leaks-into-hermetic-tests.md`
  and the Pi portion of [`gaps/provider-shell-result-normalization-audit.md`](../../gaps/provider-shell-result-normalization-audit.md).
- **Contract update:** [`topics/pi-provider.md`](../../topics/pi-provider.md),
  [`topics/provider-output-contract.md`](../../topics/provider-output-contract.md).
- **Verification:** `pi-tools.test.ts`, `pi-reader.test.ts`,
  `pi-event-mapping.test.ts`, `media-index-extraction.test.ts`,
  `session-identity-pi-resume.test.ts` (with `PI_EXECUTABLE` set in env),
  `npx tsx scripts/validate-jsonl.ts`, `pnpm verify`.

### 3 — Pi v0 API conversation and compaction capability parity

**Goal:** Make `ya-supervisor` and peer v0 callers able to launch, follow,
inspect, and compact Pi workers identically to Claude, Codex, and Antigravity.

- **Wire Pi into v0 conversation acquisition (`experimental/conversation-source.ts`, `experimental/conversation-reader.ts`):**
  - Add `"pi"` to `supports(family)` and implement bounded Pi JSONL reading in
    `conversation-reader.ts` (resolving Pi's active leaf→root tree, `yaMessageId`,
    `piToolResultUuid`, effort-retry notices, compactions, and tool calls/results,
    matching `PiSessionReader` output).
  - Verify live→durable handoff while a Pi turn is in-flight and after it
    settles, plus peer v0 access and anchor/window bounds.
- **Fix v0 provider compaction metadata (`core-api/production-sources.ts`):**
  - Advertise `compaction.supported: true` and `honorsInstructions: true` for
    `pi` in `/v0/servers/{id}/providers` (matching Pi's already-landed RPC
    `compact` with `customInstructions`).
- **Closes:** `gaps/pi-v0-conversation-returns-unavailable.md`.
- **Contract update:** [`topics/http-api-v0.md`](../../topics/http-api-v0.md),
  [`topics/pi-provider.md`](../../topics/pi-provider.md).
- **Verification:** v0 conversation/follow/providers tests covering live, cold,
  compacted, and branched Pi sessions, `pnpm verify`.

### 4 — Pi Tier-1 history performance: tail previews, bounded pagination, head-fidelity catalog, and bounded content search

**Goal:** Graduate `pi` from Tier-2 whole-file reads to Tier-1 bounded-history
behavior so 10 MiB+ vision JSONLs open, paginate, preview, list, and search
without reading whole transcripts.

- **Bounded tail previews (`pi-reader.ts`):**
  - Use `sessions/transcript-tail.ts` for `getLastAgentExcerpt` / hover previews
    and stop calling `buildMessages(parsed)` on the entire transcript inside
    `summaryFrom()`.
- **Bounded compaction-window pagination (`pi-reader.ts`, `routes/session-detail-routes.ts`):**
  - Honor `GetSessionOptions` (`tailCompactions`, `beforeMessageId`, `tailTurns`)
    at the reader boundary with bounded tail/window reads (respecting Pi's
    `parentId` chain and emitting `readWindow` + `projectionTotals`), keeping
    complete reads explicit and named per [`topics/provider-history-facts.md`](../../topics/provider-history-facts.md).
  - Add Layer-1 work-budget tests (bytes read & records decoded on large
    multi-compaction fixtures) plus parity checks against full-file reads on
    branched/effort-retried sessions.
- **Head-fidelity Pi catalog rows (`sessions/catalog-adapters/pi-catalog-adapter.ts`):**
  - Extract `title` (first user prompt) and `model` from a bounded prefix read
    during catalog scan so `session_catalog`, Sidebar, and v0 `/sessions` show
    real Pi titles and models without waiting for full session opens.
- **Bounded in-session content search (`pi-reader.ts`, `shared/src/session-content-search.ts`):**
  - Implement `readIssueTextBatch` on `PiSessionReader` (backed by
    `transcript-append-source.ts`) and enable `"pi"` in
    `providerSupportsBoundedTurnSearch`.
- **Media gallery tree-branch & restart polish (`media-index-extraction.ts`, `MediaIndexService.ts`):**
  - Verify live → restart → backfill locator rematerialization for Pi tool-result
    images (including `details.imageUnsupportedByModel` and multi-image runs),
    and document/handle abandoned-branch media behavior cleanly.
- **Contract update:** [`topics/provider-history-facts.md`](../../topics/provider-history-facts.md),
  [`topics/performance-contract.md`](../../topics/performance-contract.md),
  [`topics/pi-provider.md`](../../topics/pi-provider.md).
- **Verification:** `pi-reader.test.ts`, `pi-catalog-adapter.test.ts`,
  `session-content-search` tests, media gallery Pi backfill/locator tests,
  Layer-1 budget tests, `pnpm verify`.

### 5 — Pi durable user-turn identity and live local-model qualification

**Goal:** Close the final Pi identity gap and qualify the complete Pi first-class
experience end to end against real Qwen4 models on two local vLLM hosts.

- **Durable user-turn UUID (`pi-yep-anywhere-extension.mjs`, `pi.ts`, `pi-reader.ts`, `pi-fork.ts`):**
  - Stamp/persist YA's queued user-turn UUID onto the saved Pi user message (or
    a verified companion record in the extension, matching the `yaMessageId`
    pattern on assistant turns) and restore it in `PiSessionReader`, so
    cross-session delivery attention and exact-turn links survive reload.
- **Closes:** Pi portion of [`gaps/provider-user-turn-durable-identity.md`](../../gaps/provider-user-turn-durable-identity.md).
- **End-to-end qualification:**
  - Run `PI_CONTRACT_TEST=true pnpm --filter @yep-anywhere/server test:e2e`,
    scripted-model native Pi integration scenarios, and a live smoke test
    on two local vLLM hosts exercising: `xhigh` effort without 400
    retries, image `Read` + user image attachment + Media Gallery view, Bash
    nonzero exit rendering, compaction + pagination reload, durable context bar,
    and v0 `/conversation` inspection.
  - Refresh captured Pi fixture under `packages/server/test/fixtures/captured/`
    if needed to lock live↔durable parity.

**Implemented 2026-12-22.** YA names each prompt and steer through its Pi
extension, and Pi saves that UUID with the message. The contract is
[user-turn identity](../../topics/pi-provider.md#user-turn-identity).
`native-pi-identity.test.ts` checks it with real Pi 1.10.0 against a scripted
model: initial, follow-up, steered, effort-retried and joined turns, through
detail, v0, content search, forks and media. The captured fixture did not need
a refresh.

**Live qualification, 2026-12-22.** One session on each of two local vLLM
hosts ran `Qwen/Qwen4-35B-A3B-FP8` at `xhigh` through real Pi 1.10.0 and an
isolated YA server. Each had an attached PNG, a PNG read, a Bash command exiting
7 with ACLI commentary, an edit, a steer, `/compact` with instructions and a
follow-up. Pi's `compaction.keepRecentTokens` was set to 200, because the
default leaves so short a session nothing to compact.

| Contract | Result on both hosts |
|---|---|
| Export and effort | `low`/`high`/`xhigh` map, `maxTokens` 32768, text and image input; no failed reply or effort retry |
| Identity | 3 user turns and every assistant reply had the same IDs live, on disk and reloaded, with no duplicate rows; `validate-jsonl.ts` 0 errors |
| Failing Bash | `exitCode: 7` and the commentary, live and reloaded |
| Context meter | Cleared by `/compact`, set again by the follow-up |
| Media Gallery | Attached and read images indexed; every thumbnail and image served |
| v0 conversation | 200 with prose, tool activity, the failure and the image; `tailCompactions=1` returned only the follow-up |
| Content search | Found the steer, the follow-up and assistant prose by their IDs |

Identity after reload, Bash, gallery, v0 and search passed again after a server
restart, with unchanged gallery items.

The run found one defect. Content search answered 404 for every session with a
YA session ID, on any provider, because it compared that ID with the catalog's
native IDs. The route now resolves the public ID, and the session above was
rerun in full on the fixed server.

Cross-model review then hardened the naming against other extensions' messages,
kept content dedup and search from confusing copies, and let a joined steer's ID
page history. Those fixes are covered by unit and native tests; the live run was
not repeated.

---

## Phase 2 — Claude Gateway & Codex-OSS First-Class Parity

Once Pi is proven as our first-class local-model provider, bring the other two
local-model adapters to the same standard.

### 6 — Claude Gateway multi-service routing, auto-stop launch pinning, and disk classification

**Goal:** Make multi-host `claude-gateway` sessions rock-solid across recaps,
auto-stop, catalog discovery, and cloning.

- **Fix "same as main" recap routing (`supervisor/Process.ts`):** resolve
  `HELPER_SIDE_MODEL_SAME_AS_MAIN` for `claude-gateway` from
  `requestedModel ?? model` (the qualified `<service>::...` routing ID) before
  falling back to `resolvedModel`.
- **Pin Claude Gateway route at launch (`claude-gateway.ts`, `Supervisor.ts`, `gatewayServiceUsage`):**
  implement `resolveLaunchGatewayRoute` and pass `StartSessionOptions.gatewayRoute`
  into the worker so model-ID re-collision cannot misattribute live sessions and
  auto-stop an active endpoint mid-turn.
- **Fix disk provider classification (`sessions/claude-summary.ts`, `routes/sessions.ts`):**
  infer `claude-gateway` for unbound non-Claude models when Gateway is
  configured and Ollama has no explicit URL. The legacy `POST .../clone`
  route supports the Claude-family JSONL format, including Gateway and Ollama.
  Pi uses its native fork path.
- **Closes:** `gaps/claude-gateway-same-as-main-recap-uses-reported-model.md`,
  `gaps/auto-stop-loses-a-session-whose-model-id-recollides.md`.
- **Contract update:** [`topics/gateway-services.md`](../../topics/gateway-services.md).

### 7 — Codex-OSS rollout validation and local-model reasoning reload parity *(requires Codex approval)*

**Goal:** Eliminate the only failing Codex JSONL validations on disk and stop
dropping 100% of Codex-OSS vLLM reasoning blocks on reload.

- **Schema fix (`packages/shared/src/codex-schema/session.ts`):** accept
  `encrypted_content: z.string().nullable().optional()` on
  `CodexReasoningPayloadSchema` (matching vLLM Responses API rollouts).
- **Reasoning normalization (`packages/server/src/sessions/normalization.ts`):**
  in `convertCodexReasoningPayload`, fall back to extracting
  `payload.content[].reasoning_text` when `payload.summary` is empty, matching
  live reasoning visibility on reload.
- **Verification:** `npx tsx scripts/validate-jsonl.ts --codex` passes with 0
  errors across all local rollouts; unit tests with sanitized local-vLLM
  reasoning fixtures; `pnpm verify`.

**Implemented 2026-12-22.** The schema accepts a null `encrypted_content`, which
was the only mismatch in the local rollouts. `codex/reasoning-text.ts` now picks
the text of a reasoning item for both rollout normalization and the app-server
mapper: a summary with text wins, otherwise the raw content is used, and an item
with neither adds no row. Session detail and v0 acquisition share that
normalization. Reasoning stays out of v0 output and content search, as before.

This restores thinking on reload only. Against a scripted local endpoint,
`codex exec --json` in Codex 0.177.3 emitted no raw reasoning, even with
`show_raw_agent_reasoning=true`, while its rollout saved it. A live `codex-oss`
turn therefore still shows none until it is reloaded. Slice 8 has to close
that: the app-server mapper reads raw content from completed items but does not
yet handle `item/reasoning/textDelta`.

### 8 — Migrate Codex-OSS onto shared `codex app-server` transport *(requires Codex approval)*

**Goal:** Graduate `codex-oss` from the legacy per-turn `codex exec` /
`codex exec resume` loop to the shared `codex app-server` runtime so it inherits
full first-class Codex capabilities.

- Launch `codex app-server` with `-c model_providers.<key>.*` and
  `-c model_provider=<key>` for configured gateway services (retaining the
  `--oss` / Ollama path cleanly when no gateway services are enabled).
- Unlock: native steering (`supportsSteering: true`), permission modes,
  slash commands & `/compact`, user image inputs, live bash output streaming,
  mid-session model/effort switching, and exact live↔durable rollout UUID
  parity (eliminating `response-turnN` / `thinking-turnN` synthetic IDs).
- Extend native provider tests (`codex-oss` against scripted local Responses
  endpoint) and close remaining non-shell Codex-OSS items in
  [`gaps/tool-display-native-provider-coverage.md`](../../gaps/tool-display-native-provider-coverage.md).
- **Contract update:** [`topics/gateway-services.md`](../../topics/gateway-services.md),
  [`docs/codex-oss.md`](../codex-oss.md).

**Implemented 2026-12-22.** Codex OSS uses the shared app-server for new threads,
follow-ups, and scoped cold continuation. Codex 0.179.0 keeps a thread's saved
provider key on resume. YA supplies that key with the newly selected endpoint
in the replacement process, keeping the rollout and native UUID intact.
The same process handles model and effort updates within a service. Raw reasoning
streams under the native item UUID with summary precedence and the same text on
reload. The native test runs Codex 0.179.0 against scripted loopback Responses
requests with no OpenAI login. It verifies actual command execution, steering,
effort propagation, a cold restart to a second gateway, and live/durable UUID parity through the rollout reader and
schema validator. Existing file-backed cloning remains available.

Native fork and both helper strategies are also qualified against keyed
loopback Responses endpoints on Codex 0.179.0. The test forks at a completed
turn, preserves the saved provider key when switching gateways, and checks
that a summary reads only the retained prefix. A separate local fork resumes
its child rollout. Side-session recap and fork-backed summary both use
endpoint-aware effort and keep the key out of app-server arguments.

The review follow-up verifies on Codex 0.179.0 that Auto clears the previous
effort, a model without effort levels receives no inherited effort, and cold
resume uses the local default or resolves live gateway catalogs before falling
back to the saved key or local provider. Ambiguous gateway selections require
qualification. Codex OSS now forwards denial feedback and surfaces app-server
retry and terminal notices.

**Live qualification, 2026-12-22.** Against a local vLLM host serving
`Qwen/Qwen4-35B-A3B-FP8` in a signed-out isolated `CODEX_HOME`, a live turn at
`xhigh` streamed raw reasoning, ran a shell tool call, pinned
`gatewayServiceId`, reloaded via `CodexSessionReader` with 0 missing live UUIDs
and 2 restored thinking blocks, passed `validate-jsonl.ts --codex` (23/23 lines),
and cold-resumed at `low` on the same native thread (36/36 lines valid).

### 9 — Shared local-model gateway follow-ups (optional, after Phase 2)

- Per-service API keys / auth headers (replacing literal `Bearer dummy` / `apiKey: "none"`).
- Optional exact pre-turn token counting via vLLM `/tokenize` or Anthropic `/v1/messages/count_tokens`.

**Implemented 2026-12-22.** Contracts:
[API keys](../../topics/gateway-services.md#api-keys) and
[counting tokens](../../topics/gateway-services.md#counting-tokens).

- `GatewayService.apiKey` authenticates catalog reads, effort probes, token
  counts, Claude Gateway and Codex OSS launches, and all three terminal exports.
  The editor field is gated by `gateway-service-api-key`.
- The Claude Agent SDK puts inline settings in Claude Code's arguments by
  default, and Claude Gateway's settings hold the token. A service with a key
  uses the SDK's `settingsDelivery: "initialize"` instead.
- The native tests run Codex 0.179.0 and Claude Code 2.1.354 against a loopback
  endpoint that refuses every request without the key, and check that no process
  shows it in its arguments. They also run `codex exec -p` with an exported
  profile. Escaped keys were checked by hand against installed pi's own
  configuration resolver, which returned each one unchanged.
- `GatewayTokenCounter` backs `POST /api/settings/gateway-services/count-tokens`.
  It is not used before turns, where provider-reported usage is already exact.
  Its tests replay response shapes recorded from vLLM. Run against a live local
  vLLM host serving `Qwen/Qwen4-35B-A3B-FP8`, it returned exact counts from both
  routes: 29 tokens from `/v1/messages/count_tokens`, and 7 tokens with
  `maxModelLen: 262144` from `/tokenize`.
- Cross-model review then bound a key to its URL in the editor, made effort
  probes and token counts refuse redirects, stopped a change of default service
  from overwriting the new default, and removed an echoed key from Codex's
  errors and stderr. The topic holds the resulting contract.
