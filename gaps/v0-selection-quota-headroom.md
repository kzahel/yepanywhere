# HTTP v0 `/selection` omits AAR quota headroom and reset windows

`GET /v0/servers/{serverId}/selection?provider=<provider>` returns AAR pools,
accounts, models, `blocked` / `cooldownUntil`, and Codex `credits` metadata
(`packages/server/src/core-api/selection-contracts.ts:49-119`), but does not
expose per-account or per-pool subscription quota headroom (short-window / 5h
remaining percentage, weekly remaining percentage, or reset timestamps) that
AAR already tracks for `weekly-pace` and `most-remaining` routing.

Because of this, an orchestrating supervisor agent choosing between overlapping
providers for the same model—for example, `antigravity` (`personal-antigravity`)
vs. `claude` (`personal-claude` or `work-claude`) for `claude-opus-5-5`—cannot
inspect live quota headroom across providers through v0 before launching a
worker, and must rely on static priority rules or wait until a worker hits a
rate limit or cooldown.

What adding headroom to `/selection` needs to settle:

- **Minimal public shape.** Expose bounded, non-secret quota summary fields per
  account (e.g., short-window and weekly remaining percentages, reset
  timestamps, observation timestamp/freshness) without leaking raw provider
  payloads or credentials.
- **Staleness and missing data.** Preserve explicit `freshness` / `unknown`
  semantics so callers do not mistake stale or unqueried quota observations for
  guaranteed capacity.
- **No inference or forced refresh on discovery.** Keep `GET /selection`
  read-only and passive, using cached AAR quota observations.

Found 2026-12-09 while setting up cross-provider `ya-supervisor` orchestration
rules to balance AGY Opus, personal Claude, and work Claude quotas.
