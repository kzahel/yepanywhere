# v0 `delivery: "patient"` input silently dropped on release when peer inputs arrive

Noticed 2026-12-25 while a project boss queued a `delivery: "patient"` prompt
onto active Codex session `23352e72-5844-4a7f-8cfa-4ce5132abd22`
(`gpt-6.3-astra`).

## Observed evidence

- **Queued:** `2026-12-25T21:06:57.804Z` via
  `POST /v0/servers/self/sessions/23352e72-5844-4a7f-8cfa-4ce5132abd22/inputs`
  (`type: "prompt"`, `delivery: "patient"`, receipt
  `eedb521f-6e34-4ddf-8ff1-9074342a482f`, `requestId:
  "boss-ya-queue-gaps-and-rename-20261225-01"`).
- **Turn end & release:** `23352e72` finished its active turn at
  `2026-12-25T21:19:49Z` (`L2695`). Receipt `eedb521f` updated at
  `2026-12-25T21:19:49.543Z` to:
  - `state: "accepted"`
  - `input: { type: "prompt", delivery: "patient", status: "released" }`
  - **`delivery: "unknown"`**, `completion: "unknown"`
  and `GET .../inputs` became empty (`{"items": []}`).
- **Silent loss:** Two seconds later (`21:19:51Z`–`21:22:01Z`), six queued
  peer coordination messages (`Coordination request from session ...`, sent
  through `agentctl` / `session-turn`) ran sequentially on `23352e72` through
  `21:23:43Z` (`L2917`, rollout line `2920`). Checking the full Codex rollout
  (`/home/graehl/.codex/sessions/2026/12/25/rollout-2026-12-25T20-29-40-01a2aee5-1e2f-7570-96f0-a0cde7599e34.jsonl`)
  confirms the `User representative:` prompt `eedb521f` **never reached Codex**
  (zero occurrences after line 1857, which was an earlier `git status` tool
  output at `21:06:42Z` before the input was queued).
- No failure, retry, or re-queue occurred: the input stayed permanently at
  `status: "released", delivery: "unknown"`, leaving the worker idle and the
  boss unaware until checked manually.

## Likely direction

- Inspect the `patient` input release path against concurrent provider-host
  `session-turn` / queued-input delivery (especially on Codex): a released
  input must not be dequeued/cleared as `status: "released"` until delivery to
  the provider worker is durably accepted (`delivery: "consumed"`), or must
  re-queue / mark a terminal error state (and wake/notify the creator) when
  provider-side handoff loses the race to another queued turn.

Contributing-model: 4-neon-high
