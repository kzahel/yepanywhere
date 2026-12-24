# Refresh `shard-durations.json` from a green `main` CI run after E2E speedup

Plan 210 Slice 8B lowered the client E2E runtime substantially (local wall
time dropped from ~14.6 min to ~10.2 min; removed onboarding dismissal waits
and moved 6 cold-Vite specs onto the built client), and Slice 10 retired two
preview specs. `packages/client/e2e/shard-durations.json` still carries mostly
pre-speedup timings (2,559 s planned out of the 3,000 s budget), so CI shard
balancing does not yet reflect the faster spec timings.

## Cheap fix

Once a `main` CI workflow run completes green with all E2E shards, run:

```bash
node scripts/e2e-shard-plan.mjs record --run <green-main-run-id>
```

and commit the refreshed `packages/client/e2e/shard-durations.json`.

Found 2026-12-24 after Plan 210 Slices 8B and 10 landed.
