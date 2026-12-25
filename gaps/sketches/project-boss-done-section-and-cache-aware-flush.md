# Sub-collapsed `Done` section in `Boss of` (3 classes) and cache-shelf-aware boss flush

Sketch for collapsing `Boss of` members into **3 classes total**
(**`active`**, **`idle`**, **`done`** — where `stopped`, `/done`, and
`Terminate` all land in **`Done`**), rendering `Done` as a sub-collapsed
section inside `Boss of`, and flushing batchable `<ya-boss>` notifications
~`30 s` before the boss's prompt-cache TTL shelf.

## 1. Three classes total (`active` / `idle` / `done`)

Keep the boss rail mental model to exactly 3 states (no separate 4th `stopped`
class alongside `done`):

1. **`active`** — running, generating, waiting-input, or background task active.
2. **`idle`** — live session process is idle (including sessions waiting on
   armed `agentctl`/Spot jobs or review watchers; replaces the old `finished`
   label, already started in `e0575942d`).
3. **`done`** — sub-collapsed at the bottom of `Boss of`. Represents an
   **explicit decision** to end active use and not reuse the session (still
   revivable on demand). A bossed session enters `done` when:
   - Explicitly **`stopped`** via **Terminate** in `WorkerSessionMenu`
     (`...`), **or**
   - The user runs the existing **`/done`** command in that bossed session's
     composer (which stops/marks it `done`).
   - **Resumable by design:** sending any non-automatic user or boss prompt
     revives the session and returns it to `active` → `idle`.

*(Design note for sketch review: keep passive idle-timeout reaping from
silently putting sessions into `done` — or distinguish explicit `Terminate`/
`/done` stop from idle-reaped processes — so `done` strictly reflects an
explicit decision to finish.)*

## 2. UI: sub-collapsed `Done` section inside `Boss of` (`ComposerSubagentsBar.tsx`)

- Inside the expanded `Boss of` panel, show `active` and `idle` workers.
- Put `done` workers in a **sub-collapsed accordion** at the bottom of
  `Boss of` (e.g. `Done (N) ▸`) that stays **collapsed** even when `Boss of`
  itself is expanded.
- Expanding `Done (N)` shows the same row controls (`↗` and `...` menu,
  allowing resume/reopen, rename, release from boss, or archive).
- Header summary reflects the 3 classes (e.g. `2 active · 5 idle · 3 done`,
  omitting `0` counts).

## 3. Boss notification on `Done` transitions

- When a member transitions into (or out of) `done`, queue a lightweight
  `<ya-boss>` note for its boss (e.g. `- <title> (session <id>): now done
  (stopped / /done); stop polling unless reopened`) delivered on the boss's
  next user turn or via the cache-shelf pre-flush below.
- Keeps the boss from polling completed sessions (unless the user explicitly
  asks the boss to poll).

## 4. Prompt-cache TTL shelf-aware flush (~30 s lead)

- **Goal:** Flush pending batchable `<ya-boss>` notifications (`done`
  transitions, `[YA-DONE scope=step]`, ordinary `newsAfterMinutes` digests)
  ~`30 s` **before** the boss's prompt cache hits its cost-increase TTL shelf,
  converting a later cold-cache wake into a warm-cache digest.
- **Inputs & constants:**
  - Read the boss process's last cache-warming turn / refresh time alongside
    [prompt-cache-keepalive.ts](../../packages/server/src/supervisor/prompt-cache-keepalive.ts)
    and YA's cache-miss tracking.
  - Maintain per-provider/model cache TTL constants (Anthropic 5 min / 1 h
    when `ENABLE_PROMPT_CACHING_1H=1`, OpenAI/Codex ~5–10 min,
    Gemini/Antigravity) updated via periodic harness-upgrade sweeps and
    cache-miss telemetry.
- **Guardrails:**
  - Fire only when the boss is **`idle`**, has **actual pending batchable
    news** (never empty keepalives), and `now < cacheExpiryAt` (if already
    cold, wait for `newsAfterMinutes` / next user turn).
  - Schedule at `max(now + SETTLE_MS, cacheExpiryAt - 30_000)`, never delaying
    urgent `askAfterMinutes` or `doneAfterMinutes` wakes, and respecting
    `newsAfterMinutes: null`.

Contributing-model: 4-neon
