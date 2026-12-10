# E2E fixture servers outlive a run that dies without teardown

On 2026-12-10 the development host carried about twenty YA fixture servers
(`src/index.ts` loaded with `packages/client/e2e/support/fixture-runtime.mjs`)
and their `provider-runtime-host.mjs --headless` hosts, all reparented to PID 1
and 23 to 40 days old, roughly 100 MB each. Their start dates cluster on
October 30–31 and November 4, 7 and 16; none is newer. Each still names its
run in `YEP_E2E_RUN_DIR`, and those `/tmp/claude-e2e-*` directories remain (33
of them), but none retains a `processes/*.json` record.

An interrupted run tears down correctly: a Ctrl-C of the full suite under
`./publish.sh` the same night left no Chrome, Playwright or fixture process.
What is unprotected is a coordinator that never runs teardown, for example a
`SIGKILL` or a harness timeout that kills only the launcher. Fixture servers
and hosts are spawned detached (`ya-server-process.ts`,
`worker-services.ts`), so nothing else signals them, and
`process-registry.ts` records are only read by the run that wrote them. How
the November runs ended was not established.

Not fixed in place because it needs a run of the browser suite to verify, and
the host was overloaded. Two candidate fixes:

- Have the fixture preload watch the coordinator's PID (passed in the
  environment) and run the same reclaim the teardown uses, including
  `stopProviderHostRuntime`, when it disappears. A fixture server that only
  exits itself leaves its detached host behind.
- Have `global-setup.ts` reclaim earlier runs: for each leftover
  `/tmp/claude-e2e-*` directory whose coordinator is gone, terminate its
  recorded processes and remove it. This needs the records to survive the
  dead run, which they currently do not.

Found 2026-12-10 while diagnosing slow session lists after a server reload.
