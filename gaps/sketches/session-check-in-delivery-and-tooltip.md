# Sketch: `[YA-CHECKIN]` Parsing, Boss Delivery & Sidebar Mouseover Tooltip

- **Status:** sketch (runtime/UI companion to `/home/graehl/agents/gaps/sketches/session-check-in-protocol.md`)
- **Date:** 2026-12-26
- **Contributing-model:** 4-neon

## Problem

When bossed or autonomous sessions run multi-hour tasks (GPU training, Spot sweeps, long builds), bosses and users want periodic or trigger-driven progress check-ins without polling `ya-v0 read` or abusing `[YA-DONE scope=step]`. Users glancing at the session sidebar or boss rail also lack a zero-click way to see *"what is this session up to right now?"* without opening the full transcript.

## Proposed Design

### 1. Transcript scanning & catalog state (`packages/server/src/sessions/`)

Extend `OpenQuestionScan` (`open-question-scan.ts`) and all four provider readers/adapters (Claude, Codex, Antigravity, Grok — reusing the exact same bounded tail scan that already extracts `[YA-ASK]` and `[YA-DONE]`) to parse standalone `[YA-CHECKIN ...]` blocks:

```ts
export interface LatestCheckin {
  summary: string;
  ref?: string;          // optional handoff/checkpoint .md path from Ref:
  next?: string;
  urgency: "info" | "alert";
  messageId: string;
  checkedInAt: string;   // ISO timestamp of the assistant message
  ttlMs: number;         // parsed from ttl=30m|2h|6h, default 2h (clamped e.g. 5m..24h)
  expiresAt: string;     // checkedInAt + ttlMs
  age: number;           // subsequent non-automation user turns since check-in
}
```

Supersession / staleness rules:
- Stored alongside `latestDone` on `SessionSummary.asyncQuestions` (or a sibling `statusSignals.latestCheckin` field exposed in `SessionSummary`, `ya-v0 roster`, and SSE `session-updated`).
- **Stale when:** `Date.now() > Date.parse(expiresAt)`, OR a newer `[YA-DONE scope=all]` arrived after `checkedInAt`, OR a new user turn (`age > 0`) started after `checkedInAt` (for non-wake human turns).

### 2. Delivery to the boss (`ProjectBossService.ts`)

Integrate `latestCheckin` into `ProjectBossService` news buffering with urgency-aware wake timing:
- **`urgency="info"`:**
  - Included in the next `<ya-boss>` news batch (piggybacked on the user's next message to the boss, or on the standard 30-minute idle digest if not superseded).
  - Deduplicated per worker: if a worker emits multiple routine check-ins before the boss is notified, deliver only the latest one (replacing earlier un-delivered `info` check-ins for that worker) so the boss never gets flooded.
  - Format in `<ya-boss>`:
    `- <Title> (session <id>, <provider>, <state>): Check-in <N min ago> — <summary> [ref: <ref>] (Next: <next>)`
- **`urgency="alert"`:**
  - Treated like an urgent worker signal (short wake timer, e.g. 5 s–60 s, bypassing the 30-minute idle delay) so the boss can react promptly to Spot preemptions, stalled training, or anomalous metrics.
- **Boss opt-in / control:** optionally allow `ya-v0` or boss metadata to suppress routine `info` wakes when the boss only wants check-ins visible in the UI tooltip and on-demand via `ya-v0 roster`.

### 3. Session sidebar & boss rail mouseover tooltip (`packages/client/src/`)

Update the session row hover tooltip (sidebar session list + `BossSessionRail` / `ComposerSubagentsBar` bossed worker rows):
- When a session has a **fresh** (`!isStale`) `latestCheckin`:
  - Show a compact popover/tooltip on hover (or extend the existing session tooltip/title card) containing:
    - Check-in `summary` (wrapped cleanly, 2–3 lines max)
    - Optional `Ref:` handoff/checkpoint `.md` link/path (clickable into YA File Viewer if hover card is interactive, or shown as compact basename/path)
    - Optional `Next: ...` line
    - Relative timestamp (`"Checked in 12m ago"`), tinted subtly if `urgency === "alert"`.
- When the check-in is **stale** (past `expiresAt`, or superseded by `[YA-DONE scope=all]` / newer user turn):
  - Automatically hide the check-in snippet from the mouseover tooltip and fall back to the normal tooltip (session title / path / latest done summary) so stale status never misleads the user.
- Keep it lightweight and zero-fetch: the tooltip reads directly from the cached `SessionSummary` already streamed to the sidebar/boss rail (no extra API call on hover).

### 4. Testing & rollout notes

- Unit tests in `ask-questions.test.ts` covering `[YA-CHECKIN]` parsing across Claude, Codex, Antigravity, and Grok (including `ttl` parsing/clamping, `urgency=info|alert`, and supersession by `[YA-DONE]` or new human turns).
- Unit tests in `ProjectBossService.test.ts` verifying `info` deduplication/batching vs. `alert` prompt wake.
- Client tests verifying sidebar/boss-rail hover displays fresh check-in content and hides it automatically once `Date.now() > expiresAt`.
- Mention `[YA-CHECKIN]` in `ya-v0 roster` output so bosses inspecting the roster see fresh check-ins at a glance without reading full transcripts.
