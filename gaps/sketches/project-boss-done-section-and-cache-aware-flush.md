# Sub-collapsed `Done` section in `Boss of` and cache-shelf-aware boss flush

Sketch for an explicit, resumable **`Done`** state for bossed sessions (distinct
from `idle`/`stopped`), a sub-collapsed `Done` accordion inside `Boss of`, and
prompt-cache TTL-aware flushing of batchable `<ya-boss>` notifications.

## Motivation

1. `e0575942d` replaced the misleading `finished` badge with `idle` / `stopped`,
   so sessions waiting on live `agentctl` GPU/Spot jobs or review watchers no
   longer read as finished.
2. However, once a bossed session is genuinely finished — either because the
   user clicked **Terminate / Mark done** in `WorkerSessionMenu` (`...`) or
   typed `/done` in that session's composer — it still sits alongside ordinary
   `idle` sessions inside `Boss of`, cluttering the active/idle roster and
   leaving the boss unaware that it no longer needs to poll or track that
   session.
3. Separately, batchable `<ya-boss>` notifications (such as `Done` transitions,
   `[YA-DONE scope=step]` milestones, and ordinary `newsAfterMinutes` turn-end
   digests) can currently wait past the boss session's provider prompt-cache
   TTL shelf, turning a cheap warm-cache update into a cold-cache refill on
   the boss's next wake.

## 1. Explicit `Done` state (`/done` + row menu Terminate/Mark done)

- **Metadata field:** Add an optional persisted marker (e.g. `bossDone?: { at: string; source: "slash-done" | "terminate" | "manual" }`) on `SessionMetadata` (orthogonal to `isArchived`, so `Done` sessions stay accessible right under `Boss of` without archiving them out of the project).
- **Transitions into `Done`:**
  - User runs the existing `/done` command in a bossed session's composer (`useSessionCommands.ts` / server `/done` handling).
  - User selects **Terminate** (or **Mark done** — stopping/terminating the live process if running and marking `bossDone`) from `WorkerSessionMenu` (`...`) in the boss rail.
  - Ordinary idle-timeout reaping (`stopped`) or turn completion (`idle`) does **not** set `bossDone`.
- **Resumable by design:** Sending any non-automatic user or boss prompt to a `Done` session automatically clears `bossDone` and returns it to active/idle (and notifies the boss on its next turn that it reopened).

## 2. UI: sub-collapsed `Done` section inside `Boss of` (`ComposerSubagentsBar.tsx`)

- Inside the expanded `Boss of` panel, keep active and non-done `idle`/`stopped`
  workers visible as today (with `idle`/`stopped` clearly distinct from `Done`).
- Render `Done` workers inside a **separate sub-collapsed accordion** at the
  bottom of `Boss of` (e.g. `Done (N) ▸`), defaulting to **collapsed** even
  when `Boss of` itself is expanded.
- Expanding `Done (N)` lists those sessions with the same open-in-tab (`↗`)
  and `...` row menu (including **Reopen** / **Release from boss** / **Archive**).
- Update the `Boss of` header summary chip to keep counts clear (e.g.
  `2 active · 4 idle · 3 done`, or omit `· 0 done` when empty).

## 3. Boss notification on `Done` transitions

- When a member transitions into (or out of) `Done`, record a pending
  `<ya-boss>` note for its boss (e.g. `- <title> (session <id>): marked done
  by user (/done); stop polling unless reopened`).
- Delivered on the boss's next user turn, or earlier via the cache-shelf
  pre-flush below (never forcing an immediate cold wake by itself when the
  boss is already cold, unless another urgent event wakes it).

## 4. Prompt-cache TTL shelf-aware flush (~30 s lead)

- **Goal:** Flush pending batchable `<ya-boss>` notifications (`Done`
  transitions, `[YA-DONE scope=step]`, and ordinary `newsAfterMinutes`
  reports) ~`30 s` **before** the boss session's prompt cache hits its
  cost-increase TTL shelf, so the boss digests queued updates on a warm cache
  instead of paying a cold-cache refill later.
- **Inputs & constants:**
  - Read the boss process's last cache-warming turn / refresh timestamp
    (integrating with [prompt-cache-keepalive.ts](../../packages/server/src/supervisor/prompt-cache-keepalive.ts)
    and existing cache-miss tracking).
  - Resolve the provider/model cache TTL from a single maintainable table
    (e.g. Anthropic 5 min default / 60 min when `ENABLE_PROMPT_CACHING_1H=1`,
    OpenAI/Codex ~5–10 min, Gemini/Antigravity provider TTL), kept current via
    periodic harness-upgrade sweeps and observed cache-miss telemetry.
- **Guardrails:**
  - Fire only when the boss is **`idle`**, has **at least one pending
    batchable `<ya-boss>` item** (never on empty news), and
    `now < cacheExpiryAt` (if the cache is already cold, fall back to the
    normal `newsAfterMinutes` / next-user-turn schedule instead of paying a
    cold wake just for batchable news).
  - Schedule at `max(now + SETTLE_MS, cacheExpiryAt - 30_000)` (clamped to
    never delay an urgent `askAfterMinutes` or `doneAfterMinutes` wake).
  - Respect an explicit opt-out setting if the user disables automatic wakes
    entirely (`newsAfterMinutes: null`).

Contributing-model: 4-neon
