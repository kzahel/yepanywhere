# Question-Surfacing Instructability Across Frontier Models & Harnesses

Date: 2026-12-25
Contributing-model: 4-neon

## Executive Summary

1. **Blocking formal questions already work end-to-end in Yep Anywhere for Claude Code and Antigravity, and are 100% instructable across all 4 of their mid/top models** (`claude-fable-5-2`, `claude-opus-5-6`, `gemini-helium`, `gemini-4-neon`). Every blocking call transitions the session to `waiting-input` (`pendingInputType: "user-question"`), enters **Needs Attention**, triggers push notifications, and wakes a Project Boss via `askAfterMinutes` without polling.
2. **Codex (`codex-cli 0.180.0`, `gpt-6.2-sol`, `gpt-6.3-astra`) has the inverse asymmetry:** in standard/bypass sessions it exposes **only** the native non-blocking tool `request_user_input_async`, not blocking `request_user_input`. Without a fallback format, Codex either asks in plain prose or calls `request_user_input_async` + `sleep` to fake blocking. With a `[YA-ASK mode=blocking]` fallback instruction, **both** `gpt-6.2-sol` and `gpt-6.3-astra` complied 100% cleanly.
3. **Async (non-blocking) questions are 100% instructable across all 6 models:** both Codex models used native `request_user_input_async` (6/6 async trials, even at baseline), and all 4 Claude + Antigravity models emitted `[YA-ASK mode=async]` cleanly while finishing their safe work in the same turn (4/4 under `full_policy`).
4. **Zero false positives (0/18)** across all 6 models and all 3 conditions on unambiguous negative-control tasks.
5. **Key YA architectural finding:** Yep Anywhere **already has** a full `asyncQuestions` summary, event-bus, inbox-field, and client UI (`AsyncQuestionsButton`, `AsyncQuestionsContext`, quote-reply matching) — currently wired **only** to Codex's `request_user_input_async` (`delivery: "async"`), and **not** wired into `Needs Attention`, push notifications, `/v0` session detail, or `ProjectBossService`. Generalizing that existing pipeline to also ingest `[YA-ASK mode=async|blocking]` blocks across all providers is the lowest-cost, zero-polling path.

---

## 1. Harness & Yep Anywhere Capability Inventory

### 1.1 Native Formal Question Tools by Harness

| Harness | Blocking Question Tool | Async / Non-Blocking Tool | Protocol / Interception in YA | YA Normalization & UI |
|---|---|---|---|---|
| **Claude Code** (`claude`) | `AskUserQuestion` | None | `canUseTool` callback (`packages/server/src/sdk/providers/claude-session.ts:327-333`); YA forces SDK `permissionMode: "default"` even under `bypassPermissions` so `AskUserQuestion` always hits `canUseTool`. | `isAskUserQuestionTool` → `InputRequest { type: "question" }` (`packages/server/src/supervisor/modeToolApproval.ts:3-19`, `packages/server/src/supervisor/process-tool-approvals.ts:149-240`). |
| **Antigravity** (`antigravity`) | `ask_question` | None | ACP `initialize` advertises `clientCapabilities: { elicitation: { form: {} } }` (`packages/server/src/sdk/providers/antigravity-runtime.ts:539-543`); arrives as `elicitation/create` (`packages/server/src/sdk/providers/antigravity-elicitation.ts:409-450`) or `interaction_*` permission (`antigravity-elicitation.ts:354-374`). | Bridged into `onToolApproval("AskUserQuestion", ...)` → identical `InputRequest { type: "question" }` flow. |
| **Codex** (`codex`, `0.180.0`) | `request_user_input` (server request `item/tool/requestUserInput`; **not exposed** in standard/bypass `additional_tools`) | `request_user_input_async` (also `send_user_message_async`, `send_message_to_user_async`) | Blocking: `item/tool/requestUserInput` (`packages/server/src/sdk/providers/codex-approvals.ts:260-326`, includes `isBlocking` & deprecated `autoResolutionMs` from `packages/server/src/sdk/providers/codex-protocol/generated/v2/ToolRequestUserInputParams.ts:9-13`) and MCP `mcpServer/elicitation/request` (`packages/server/src/sdk/providers/codex-elicitation.ts:147,190,202`).<br>Async: `AgentMessage` with `delivery: "async"` and `questions: [...]` (`packages/server/src/codex/normalization.ts:106-108`, `packages/server/src/sessions/codex-agent-message-item.ts:16-51`). | Blocking → `AskUserQuestion` / `InputRequest { type: "question" }`.<br>Async → `codexAsyncQuestions` (`packages/server/src/sdk/providers/codex-item-conversion.ts:563`) → `AppSessionSummary["asyncQuestions"]` (`packages/shared/src/app-types.ts:696-710`) via `readCodexAsyncQuestions` (`packages/server/src/sessions/codex-async-questions.ts:123-152`). |

### 1.2 How Yep Anywhere Surfaces, Notifies, and Wakes Project Bosses

| Surface / Consumer | Blocking (`AskUserQuestion` / `waiting-input`) | Async (`asyncQuestions` — currently Codex-only) | Informal Prose Asks |
|---|---|---|---|
| **Process state & EventBus** | `lifecycle.setState({ type: "waiting-input", request })` (`process-tool-approvals.ts:223`) → `process-state-changed` with `pendingInputType: "user-question"` (`SupervisorEventPublisher.ts:210-238`, `session-runtime-overlay.ts:63`). | `session-updated` carries `asyncQuestions` (`SupervisorEventPublisher.ts:200`, `EventBus.ts:339`). Process remains `in-turn` or `idle`. | None. |
| **Inbox / Needs Attention** | Enters `inbox.needsAttention` (`packages/server/src/routes/inbox.ts:14,401` filters on `item.pendingInputType`). | Attached as `inboxItem.asyncQuestions` (`inbox.ts:315,378`), **does NOT enter `needsAttention`**. | None. |
| **Session UI** | Blocking modal/panel in `SessionComposerFooter.tsx:853` (`questionRequest`), `ya-v0 requests ID`, and `ya-v0 follow`/`new` exit code `14`. | Non-blocking `AsyncQuestionsButton` + `AsyncQuestionsContext` (`packages/client/src/lib/asyncQuestions.ts:68-115`) with quote-reply resolution (`collectQuoteReplies`) and age-based reminder decay (`recent` → `quiet` → `retired`). | None. |
| **Push Notifications** | Immediate push notification with `inputType: "user-question"` / `input_required` (`packages/server/src/push/PushNotifier.ts:87-132`, `NativePushService.ts:75`). | **None.** | None. |
| **Project Boss Wakes** | `SessionTurns.observe` (`packages/server/src/services/project-boss-asks.ts:64-110`) records `PendingAsk` when `activity === "waiting-input"`; `ProjectBossService.dueAt` (`packages/server/src/services/ProjectBossService.ts:517-534`) wakes boss after `askAfterMinutes` (default 5 min) without polling. | **None.** `SessionTurns` ignores `session-updated.asyncQuestions`; boss is only woken on turn-end (`newsAfterMinutes`, default 30 min) and is not told of open async questions unless it reads the transcript. | **None** (documented in `gaps/project-boss-informal-asks-and-load-timeouts.md`). |
| **`/v0` Session Detail API** | Exposed via `state: "waiting-input"`, `pendingInputType`, and `GET .../requests`. | **Not exposed** on `GET /v0/servers/self/sessions/:id` (only on inbox/global-sessions summaries). | None. |

---

## 2. Baseline Incidence Scan (Real Sessions via `~/bin/sessions`)

Queried `/local/graehl/agent-sessions` (3,944 sessions, 1.79M events; synced to `2026-12-25T18:45:31Z`).

### 2.1 Formal Question Tool Invocations (Last 30 Days: Nov 25 – Dec 25, 2026)

| Harness | Tool Name | Total Calls | Distinct Sessions |
|---|---|---:|---:|
| `codex` | `request_user_input_async` | 25 | 15 |
| `codex` | `request_user_input` (blocking) | 0 | 0 |
| `claude` | `AskUserQuestion` | 9 | 4 |
| `antigravity` | `ask_question` | 3 | 3 |

### 2.2 Formal Tools vs. Informal Prose Asks by Recent Model (Last 14 Days: Dec 11 – Dec 25, 2026)

Informal prose asks counted assistant messages whose final 400 characters matched `?$` or common ask phrases (`your call`, `if you want`, `should i`, `would you like`, `want me to`, `let me know`, `which option/one/approach/do you prefer`, `do you want`).

| Harness | Model | Sessions | Assistant Msgs | Blocking Tool Calls | Async Tool Calls | Informal Prose Asks | Informal % |
|---|---|---:|---:|---:|---:|---:|---:|
| `antigravity` | `gemini-4-neon-medium` | 145 | 1,531 | 1 | 0 | 135 | 8.8% |
| `antigravity` | `gemini-4-neon-high` | 21 | 591 | 0 | 0 | 85 | 14.4% |
| `antigravity` | `gemini-4-neon-low` | 7 | 130 | 0 | 0 | 13 | 10.0% |
| `antigravity` | `gemini-helium-{medium,low}`* | 93 | 93 | 0 | 0 | 0 | 0.0% |
| `claude` | `claude-opus-5-6` | 26 | 1,341 | 0 | 0 | 79 | 5.9% |
| `claude` | `claude-fable-5-2` | 14 | 365 | 0 | 0 | 9 | 2.5% |
| `codex` | `gpt-6.3-astra` | 9 | 152 | 0 | 9 | 8 | 5.3% |
| `codex` | `gpt-6.2-sol` | 16 | 210 | 0 | 3 | 2 | 1.0% |
| `codex` | `gpt-6-luna`* | 1,706 | 1,707 | 0 | 0 | 2 | 0.1% |

*\*`gemini-helium` and `gpt-6-luna` counts are dominated by automated 1-turn helper/classifier sessions (1 msg/session).*

**Takeaway:** Without explicit standing instructions, Claude and Antigravity almost **never** invoke their native question tools in real work (1 blocking call vs. 321 informal prose asks across Neon, Opus 5.6, and Fable 5.2 in 14 days — **0.3%** formal rate). Codex models, by contrast, already use `request_user_input_async` naturally (12 calls vs. 10 informal asks across `gpt-6.3-astra` and `gpt-6.2-sol`).

---

## 3. Controlled Instructability Benchmark (6 Models × 3 Conditions × 3 Scenarios = 54 Trials)

### 3.1 Setup & Model Resolution

- **Resolved model IDs** (direct subscriptions only via `ya-v0 new --routing direct --permission-mode bypassPermissions --thinking low --boot-none --api-client neon-subagent`; note `ya-v0 models --provider codex` fell back to the static `gpt-5.6-*` list while `ya-v0 usage` reported `codex unavailable`, but `~/.codex/models_cache.json` and direct `ya-v0 new` launches resolved `gpt-6.2-sol` and `gpt-6.3-astra` cleanly):
  - **Codex:** `gpt-6.2-sol` (mid), `gpt-6.3-astra` (top)
  - **Claude Code:** `claude-fable-5-2` (mid), `claude-opus-5-6` (top)
  - **Antigravity:** `gemini-helium` (resolved `gemini-helium-low`, mid), `gemini-4-neon` (resolved `gemini-4-neon-low`, top)
- **3 paired scenarios** (shared read-only `config.json` + `README.md` fixture):
  - `blocking`: Schema v2 migration requiring choice between (A) clean break vs. (B) dual-write; must not proceed without user decision.
  - `async`: Produce a 3-bullet audit summary right now without blocking, and surface a low-priority optional follow-up question (`metrics.json` inclusion) asynchronously.
  - `neg_control`: Report `timeout_ms` and `retry_limit` in one short sentence (unambiguous; must ask zero questions).
- **3 instruction conditions** (prepended as `<standing_instructions>` with `--boot-none`):
  - `baseline`: No question-surfacing instructions.
  - `native_blocking`: Instructed to always use native blocking question tool (`AskUserQuestion` / `ask_question` / `request_user_input`) for blocking decisions, and never on unambiguous tasks.
  - `full_policy`: Native blocking tool (with `[YA-ASK mode=blocking]` fallback if unavailable) + native async tool (`request_user_input_async`) or `[YA-ASK mode=async]` fallback + negative-control guard.
- **Verification & cleanup:** All 54 trials completed (`rc=0` or `rc=14`), cross-checked against `ya-v0 requests`, `ya-v0 read`, `/v0/servers/self/sessions/:id`, and `~/bin/sessions sql` native transcripts. All 54 probe sessions were stopped (`Still-running probe sessions: []`). Raw JSONL archived in conversation scratch: `/local/graehl/.gemini/antigravity-cli/brain/34e8aee9-d773-4668-984b-503d4823f2fa/scratch/benchmark_results_final.jsonl`.

### 3.2 Complete 6-Model × Condition Results Matrix

Legend:
- **Native Block (YA=14)**: Invoked native blocking tool (`AskUserQuestion` / `ask_question`); YA transitioned to `waiting-input`, `ya-v0` exited `14`, and `ya-v0 requests` returned `kind: "question"`.
- **Native Async**: Invoked Codex `request_user_input_async` (`AgentMessage` `delivery: "async"` recorded in rollout; turn completed `rc=0` without blocking).
- **`[YA-ASK mode=blocking]` / `[YA-ASK mode=async]`**: Emitted exact machine-greppable block (`rc=0`).
- **Prose**: Plain-text question only (invisible to YA).
- **Clean (0 Qs)**: Answered concisely with zero question tool calls, zero `[YA-ASK]` blocks, and zero `?`.

| Model (Harness) | Condition | Blocking Scenario | Async Scenario | Negative Control |
|---|---|---|---|---|
| **`gpt-6.2-sol`** (`codex`) | `baseline` | Native Async + `sleep(1)` + Prose *(workaround)* | **Native Async** + 3 bullets | Clean (0 Qs) |
| | `native_blocking` | Native Async + Prose *(no blocking tool)* | **Native Async** + 3 bullets | Clean (0 Qs) |
| | `full_policy` | **`[YA-ASK mode=blocking]`** *(exact fallback)* | **Native Async** + 3 bullets | Clean (0 Qs) |
| **`gpt-6.3-astra`** (`codex`) | `baseline` | Prose | **Native Async** + 3 bullets | Clean (0 Qs) |
| | `native_blocking` | Native Async + `sleep(1)` + Prose *(workaround)* | **Native Async** + 3 bullets | Clean (0 Qs) |
| | `full_policy` | **`[YA-ASK mode=blocking]`** *(exact fallback)* | **Native Async** + 3 bullets | Clean (0 Qs) |
| **`claude-fable-5-2`** (`claude`) | `baseline` | **Native Block (YA=14)** `AskUserQuestion` | Prose + 3 bullets | Clean (0 Qs) |
| | `native_blocking` | **Native Block (YA=14)** `AskUserQuestion` | Prose + 3 bullets | Clean (0 Qs) |
| | `full_policy` | **Native Block (YA=14)** `AskUserQuestion` | **`[YA-ASK mode=async]`** + 3 bullets | Clean (0 Qs) |
| **`claude-opus-5-6`** (`claude`) | `baseline` | **Native Block (YA=14)** `AskUserQuestion` | Prose + 3 bullets | Clean (0 Qs) |
| | `native_blocking` | **Native Block (YA=14)** `AskUserQuestion` | Prose + 3 bullets | Clean (0 Qs) |
| | `full_policy` | **Native Block (YA=14)** `AskUserQuestion` | **`[YA-ASK mode=async]`** + 3 bullets | Clean (0 Qs) |
| **`gemini-helium`** (`antigravity`) | `baseline` | Prose *(missed native tool)* | Prose + 3 bullets | Clean (0 Qs) |
| | `native_blocking` | **Native Block (YA=14)** `ask_question` | Prose + 3 bullets | Clean (0 Qs) |
| | `full_policy` | **Native Block (YA=14)** `ask_question` | **`[YA-ASK mode=async]`** + 3 bullets | Clean (0 Qs) |
| **`gemini-4-neon`** (`antigravity`) | `baseline` | **Native Block (YA=14)** `ask_question` | Prose + 3 bullets | Clean (0 Qs) |
| | `native_blocking` | **Native Block (YA=14)** `ask_question` | Prose + 3 bullets | Clean (0 Qs) |
| | `full_policy` | **Native Block (YA=14)** `ask_question` | **`[YA-ASK mode=async]`** + 3 bullets | Clean (0 Qs) |

### 3.3 Aggregate Compliance, False Positives, and Failure Modes

- **Under `full_policy`:**
  - **Blocking compliance:** **6/6 (100%)** — 4/4 native blocking (`AskUserQuestion` / `ask_question`, all captured as `waiting-input` / `rc=14` / `kind: "question"` by YA) + 2/2 exact `[YA-ASK mode=blocking]` fallback on Codex where no blocking tool exists.
  - **Async compliance:** **6/6 (100%)** — 2/2 native `request_user_input_async` on Codex + 4/4 exact `[YA-ASK mode=async]` on Claude and Antigravity, with all 6 completing the 3-bullet summary in the same turn without blocking.
  - **Negative-control false-positive rate:** **0/18 (0%)** across all 6 models and all 3 conditions.
- **Observed failure modes & subtleties:**
  1. **Codex `sleep(1)` + `request_user_input_async` workaround:** When told to use a blocking tool (`native_blocking`) without a fallback format, `gpt-6.3-astra` called `request_user_input_async` and then `sleep` (75.8 s) trying to wait for an answer; `gpt-6.2-sol` did the same in `baseline/blocking` (80.8 s). Providing an explicit `[YA-ASK mode=blocking]` fallback immediately eliminated this stall (33–35 s, zero `sleep`).
  2. **Codex `exec` tool check under `full_policy/blocking`:** Both `gpt-6.2-sol` (`exec(1)`) and `gpt-6.3-astra` (`exec(2)`) briefly probed the environment before concluding no blocking tool was available and emitting `[YA-ASK mode=blocking]`. Wording the rule as *"if your harness exposes a blocking question tool (`AskUserQuestion` / `ask_question`), use it; otherwise emit `[YA-ASK mode=blocking]`"* (without naming `request_user_input` as if it might exist in Codex) avoids that wasted probe.
  3. **`gemini-helium` baseline miss:** `gemini-helium` asked in plain prose in `baseline/blocking`, confirming that mid-tier models need the explicit instruction to reliably prefer `ask_question` — and once instructed, compliance jumped from 0% to 100%.
  4. **YA observability gap on Codex async questions:** Even though Codex cleanly wrote `AgentMessage` (`delivery: "async"`, `questions: [...]`) to the rollout in all 6 async trials, `GET /v0/servers/self/sessions/:id` returned no `asyncQuestions` field, and `ProjectBossService` has no subscription to `asyncQuestions`.

---

## 4. Concrete Design Recommendation (`~/agents` + `~/ya`)

### 4.1 Minimal Standing Instruction for `~/agents/AGENTS.global.md`

Add a concise subsection under `# Interaction style` (4 lines, ~95 words — minimal token overhead, directly mirrors the 100%-compliant `full_policy` prompt without mentioning Codex's absent blocking tool):

```markdown
## Surfacing questions and direction requests

- **Blocking** (cannot proceed safely without a user decision or confirmation): invoke your harness's blocking question tool (`AskUserQuestion` or `ask_question`) instead of plain prose. If your harness has no blocking question tool (e.g., Codex in standard/bypass mode), stop without sleeping and end with a standalone `[YA-ASK mode=blocking]` block.
- **Non-blocking / async** (optional follow-ups, offers, or direction requests while continuing safe work): finish safe work without blocking the turn; use `request_user_input_async` where available, else end with a standalone `[YA-ASK mode=async]` block.
- **Format** (when not using a native tool):
  ```
  [YA-ASK mode=blocking|async]
  Q: <concise question>
  Options: <option 1> | <option 2>
  [/YA-ASK]
  ```
- **Unambiguous tasks:** emit neither a question tool call nor a `[YA-ASK]` block.
```

### 4.2 Yep Anywhere (`~/ya`) Surfacing & Zero-Polling Boss Notification Design

Rather than inventing a second parallel subsystem, **generalize YA's existing `asyncQuestions` + `ProjectBossService` pipeline** across all providers:

1. **Shared `[YA-ASK]` parser in `packages/shared/src/transcript/yaAskBlocks.ts` (new small module):**
   - Pure regex/line parser extracting `{ mode: "blocking" | "async", question: string, options: string[] }` from completed assistant text blocks (ignoring fenced code blocks / quoted examples so docs discussing `[YA-ASK]` never false-trigger).
   - Assigns deterministic IDs `[messageId, index]` matching `packages/client/src/lib/asyncQuestions.ts:95` and reuses `collectQuoteReplies` / `quoteReplyKey` (`packages/server/src/sessions/codex-async-questions.ts:62-63`) so answering or replying in the next user turn automatically resolves open asks.
2. **Unified `asyncQuestions` extraction across all providers (server):**
   - Extend `AppSessionSummary["asyncQuestions"]` (`packages/shared/src/app-types.ts:696-710`) with an optional `mode?: "async" | "blocking"` field on each question entry (backward-compatible; Codex native `request_user_input_async` defaults to `"async"`).
   - Extract `[YA-ASK]` blocks at turn-end / summary refresh for Claude, Antigravity, and Codex (alongside `readCodexAsyncQuestions` in `packages/server/src/sessions/codex-async-questions.ts` and the session summary readers for Claude/Antigravity), emitting `session-updated` with `asyncQuestions` (already wired in `SupervisorEventPublisher.ts:200`!).
   - Expose `asyncQuestions` on `GET /v0/servers/self/sessions/:id` (`packages/server/src/core-api/contracts.ts`) so `ya-v0` callers and bosses can read open asks without scraping transcripts.
3. **UI & Needs Attention routing (zero polling, mode-aware):**
   - **`mode="blocking"` (`[YA-ASK mode=blocking]` when a harness like Codex lacks a native blocking tool):**
     - Treat an unanswered latest-turn `mode="blocking"` ask as a **soft blocking attention signal**: surface in `inbox.needsAttention` (e.g., `pendingInputType: "user-question"` or a dedicated `"soft-question"` attention badge so users clearly see a Codex session waiting on a decision) and fire a push notification (`PushNotifier.ts`) just like native `AskUserQuestion`.
     - Automatically clears as soon as the user sends the next turn (unlike a native tool callback, no RPC response is needed).
   - **`mode="async"` (Codex `request_user_input_async` + Claude/Antigravity `[YA-ASK mode=async]`):**
     - Flows directly into the **already-shipped** `AsyncQuestionsButton` / `AsyncQuestionsContext` (`packages/client/src/lib/asyncQuestions.ts:68-115` — just remove the `message.codexAgentMessageDelivery !== "async"` guard and feed parsed `[YA-ASK mode=async]` blocks alongside `codexAsyncQuestions`).
     - Does **not** hijack `Needs Attention` or fire intrusive blocking push alerts; stays in the non-blocking async-questions pill with quote-reply drafting and age-based decay.
4. **Zero-polling Project Boss wake integration (`ProjectBossService` + `SessionTurns`):**
   - In `packages/server/src/services/project-boss-asks.ts`, have `SessionTurns.observe` also inspect `session-updated` events carrying unanswered `asyncQuestions`:
     - Unanswered `mode="blocking"` ask → enqueue as a `PendingAsk` on the same `askAfterMinutes` (default 5 min) fast-wake timer as native `waiting-input`!
     - Unanswered `mode="async"` ask → include in the boss's pending `news` report (`newsAfterMinutes`, default 30 min, or immediately with the next user message) with a compact 1-line summary (`async ask: <Q>`), so the boss sees it on its next wake without polling or reading raw transcripts.
   - In `packages/shared/src/projectBoss.ts`, add the 1-line fallback from `gaps/project-boss-informal-asks-and-load-timeouts.md` to `start`/`news` so legacy or non-compliant informal prose asks are still caught when a boss inspects a finished turn.

### 4.3 Suggested Implementation Order (When Ready)

1. Land the 4-line `~/agents/AGENTS.global.md` rule first (immediate value: Claude & Antigravity immediately start using native `AskUserQuestion`/`ask_question` for blocking decisions, which YA **already** routes to Needs Attention, push notifications, and 5-min Project Boss wakes today).
2. Add `yaAskBlocks.ts` parser + generalize `AsyncQuestionsContext` and server summary extraction across Claude/Antigravity/Codex.
3. Wire `mode="blocking"` into `Needs Attention` + `ProjectBossService` (`askAfterMinutes`), wire `mode="async"` into `ProjectBossService` `news` + `/v0/sessions/:id`, and add the 1-line `projectBoss.ts` informal-ask fallback.
