# YA performance regression suite

This checkout-independent harness imports no measured-tree code, except in one
[module its drivers do not use](#harness-modules). Everything below describes
the timing drivers unless it names the nightly ones. Each run
creates detached project worktrees from an immutable repository revision,
generates a deterministic Claude store whose sessions use those worktrees,
starts one isolated YA instance from the named execution checkout, drives
public interfaces, proves fixture-derived correctness, and records raw JSON
results. Every result distinguishes the measured execution revision, fixture
revision, and exact harness inputs. Harness identity covers every source module
listed below, config, and ratchets through path-scoped revision/dirty state and
a content SHA-256, so unrelated shared-worktree changes do not relabel the
measurement and a changed imported driver cannot reuse an old identity.

## Harness modules

`run.mjs` is the CLI and result-writing orchestrator. It validates inputs,
samples host eligibility, dispatches repetitions, evaluates selected ratchets,
and owns final cleanup. Implementation seams are separate modules:

- `core.mjs` — scenario validation, deterministic transcript fixtures, and
  numeric primitives;
- `process-fixture.mjs` — process markers/reaping, worktree fixtures, ports,
  HTTP/inspector access, server lifecycle, and harness identity;
- `telemetry.mjs` — server/browser phase capture and summaries;
- `request-clients.mjs` — bounded HTTP client batches and herds;
- `server-driver.mjs`, `browser-driver.mjs`, `built-client-driver.mjs`, and
  `specialized-driver.mjs` — scenario ownership at each measured boundary;
- `aggregation.mjs` — repetition-to-result aggregation; and
- `ratchet-evaluation.mjs` — host policy and independent server/browser target
  evaluation.

The nightly drivers (`nightly-headless`, `nightly-browser`) judge work counts
rather than times and share none of the timing drivers' aggregation:

- `layer2-run.mjs` — the lifecycle of a nightly run, from host baseline to
  written result; `run.mjs` hands over to it;
- `layer2-fixture.mjs` and `layer2-native-stores.mjs` — what a population holds,
  and how each provider stores it;
- `layer2-server.mjs`, `layer2-probe.mjs` and `layer2-work-counts.mjs` — the
  measured server, the counters preloaded into it, and their arithmetic;
- `layer2-sql-counts.mjs` — SQL counting that notices whole-table walks;
- `layer2-sqlite-worker.mjs` and `sqlite-barrier.mjs` — what the preload starts
  in place of the provider SQLite worker, and the barrier that can hold it;
- `layer2-clients.mjs` and `layer2-phases.mjs` — clients that notice a missed or
  repeated update, and the phases they take part in;
- `layer2-headless-driver.mjs` and `layer2-browser-driver.mjs` — the order of
  the phases;
- `layer2-browser-page.mjs`, `layer2-transcript-window.mjs` and
  `layer2-browser-typing.mjs` — finding things in the built client, outgrowing
  its transcript window, and typing into it; and
- `layer2-evaluation.mjs` — evidence in, verdict out.

The `runtime-*.mjs` scripts are separate checks for Bun, macOS and Windows;
`runtime-cleanup.mjs` closes what they open, however they end.
[The nightly profile](../../topics/performance-regression-suite.md#layer-2-nightly-profile)
says what all of these must prove.

The controlled-host profiles in `scripts/perf-repro/` (`active-session.mjs`,
`mixed-navigation.mjs`, `v0-scale.mjs` and `transcript-browser.mjs`) share the
modules below. No driver above imports them, so they are outside the harness
identity; each profile records its own hashes:

- `scenario-transcripts.mjs` — synthetic Claude transcripts and Codex rollouts;
- `active-session-build.mjs` and `active-session-metrics.mjs` — which build ran,
  host windows, page traffic, typing and the numeric targets;
- `mixed-navigation-fixture.mjs` — a mixed Claude and Codex profile. Unlike the
  rest of this directory it imports server source; and
- `transcript-browser-probe.mjs`, `transcript-browser-metrics.mjs` and
  `transcript-browser-integrity.mjs` — the in-page sampler, its summary, and a
  check that it notices a stall.

`runner-modules.test.mjs` exercises these boundaries without launching a YA
measurement. A real suite invocation remains the end-to-end process/fixture
contract.

Results also include an automatic host capacity key. The key covers platform,
architecture, CPU model, visible/effective CPU capacity, and bucketed physical
and effective RAM; exact capacity, runtime, CI identity, and start/end resource
samples remain in the result. Historical series use `historyKey` (capacity key,
driver, scenario), so CI or cloud results never silently join a different
runner class. A three-second pre-run baseline classifies CPU, load, effective
available memory, and swap headroom against `config.json`. Diagnostic-grade
runs still produce evidence but cannot pass the ratchet. CPU checks require
both the configured total capacity and at least one idle logical CPU
equivalent; missing CPU or swap samples are diagnostic rather than implicitly
clean. The portable baseline tolerates a decaying one-minute load average up to
two tasks per effective CPU and up to 16 MiB of swap growth, while current CPU,
idle-core, and available-memory checks remain independent hard gates. The
checked-in ratchets are portable safety ceilings, not a license to compare
historical timing across capacity keys.

The JSON scenario dimensions are:

- projects and sessions per project;
- initial and newly appended turns;
- concurrent clients;
- deterministic per-message payload bytes;
- named scale points, repetitions, and settling time;
- browser transcript-cache budgets; and
- the browser working-set session count;
- simulated provider stream count, size, and delay; and
- the time-compressed idle-reap deadline.

The default server driver uses public HTTP routes plus the maintenance
listener. It measures server startup, cold and warm project/session lists,
collection herds, cold/warm/appended session detail, response bytes, and
forced-GC heap/RSS. Current execution revisions also expose an additive request
profile: project resolution, transcript read, normalization, route work,
augmentation, server residual, framework/serialization/loopback, body transfer,
JSON parsing, and harness residual. Forced GC uses the isolated server's
inspector endpoint; the suite never attaches to another process.

Server memory samples include process gauges, fixed V8 heap-space gauges,
Claude parsed-transcript retained source bytes/files, Markdown-render cache
bytes/entries/reuse counters, and project-path retained bytes/projects/watchers.
Named cache bytes are accountable source charges, not an additive decomposition
of V8 object memory; the heap-minus-known-source value is labelled as a residual
rather than exact cache overhead.

The optional browser driver starts the measured checkout's real React dev
client and performs the same server workload plus one browser page per
concurrent client. Before loading the app, it enables glossary hints and sets
the transcript-cache budget in browser storage; cache budgets run in separate
browser contexts. It records cold, warm-working-set, and file-observed append
latency through readable text, glossary annotation, automatic project-path
anchors, and the latest supported final display. It also records
`performance.memory`, YA's own live and warm transcript-retention accounting,
and contemporaneous server memory. Per-page Chrome DevTools Protocol (CDP)
snapshots add live-plus-detached DOM nodes, documents, event listeners, and
layout objects. Browser-wide CDP process inventories are sampled at startup,
after each cache mode loads, and after append. On Linux, `/proc` adds resident
set size (RSS), proportional set size (PSS), and private bytes for each process
and process type. A byte total is omitted unless every process in that sample
was readable, so a vanished PID cannot become a partial total. Non-Linux
results retain the process inventory without native byte totals. Server,
browser-page, and browser-process measurements are separate ratchet universes.

The `focused-append` scale point reduces that browser workload to one project,
one session, one page, one cache-disabled mode, and one newly appended turn.
It reports the same server detail and browser event/DOM phase clocks under a
separate capacity/driver/scenario history key, so selected-session critical-
path latency can be compared with the intentionally contended fleet result.

The `built-client` driver builds the measured checkout once before host
sampling, records that preparation and its cleanup, and excludes it from every
timed leg. Each repetition then uses two fresh production-server processes.
The first measures process spawn through `/api/projects` readiness to the
expected selected-session transcript needle on the public detail route. The
second serves `packages/client/dist` and measures a cold page navigation to
selected-session readable text, with glossary and project-path completion kept
as independently mutation-marked correctness milestones. Browser-process
launch is excluded. Separate server processes prevent the direct readiness
probe from warming the client leg's YA caches.

Every measured server runs at the console log level in
`MEASURED_SERVER_LOG_LEVEL` (`process-fixture.mjs`), so one leg cannot pay
logging cost the others and a production server do not. Set
`YA_PERF_OWNED_PROVIDER_LOG_LEVEL` to a server log level for a diagnostic rerun
whose owned-provider failure tail needs more than errors; the resolved level is
recorded as `runtime.ownedProviderServerLogLevel`, and a raised level makes
that result diagnostic rather than comparable.

The `specialized` driver runs two fresh server legs. Its owned-session leg
selects an out-of-process simulated provider-runtime worker while retaining
YA's real provider host, proxy, supervisor, subscription, augmentation, and
idle-reap paths. A deterministic thinking-capable stream must arrive as raw
deltas and a raw final assistant message before the same-id enriched
replacement; after verified idle and final unsubscribe, ownership must be
released. Its public-share leg creates a real frozen share against a local
simulated relay, validates bounded chunk metadata, then drives a concurrent
herd through the legacy full-response route while sampling forced-GC server
memory. The provider adapter, SDK/harness execution, and provider transcript
writes remain outside this simulated boundary.

The server, browser, and built-client drivers use YA's in-process mock for any
session launch, and browser drivers additionally suppress provider discovery.
This is an explicit post-provider mock boundary: those drivers exercise
provider-neutral client/server/session paths, but make no claim about provider
startup, protocol parsing, transcript production, or provider teardown. The
real provider catalog is not queried during routine browser ratchets.

Every accepted sample checks project, session, message, and capability-gated
rendering invariants against the pinned fixture. Browser runs warm the
configured working-set ring, leave the session route, verify the expected cache
entries, and revisit the ring. The default is three sessions; a scenario may
set a smaller explicit count when it also supplies enough fixture sessions. A
held-refresh proof separately establishes that cached final content is usable
before a slow refresh completes, while a zero budget remains blank until the
request is released. The proof explicitly leaves the selected route first and
never enters ordinary latency measurements. A zero cache budget must retain no
warm entries or bytes; a fitting nonzero budget must retain the complete ring
within its configured byte limit.

Glossary hints are the only feature pre-enabled through saved browser settings.
Generalized bare project-path linking has no saved enable switch and is expected
automatically where the measured revision supports it. The semantic payload
also includes absent-path, MIME-type, and version-shaped negative controls that
must remain unlinked.

Current browser profiles derive non-overlapping cold/warm navigation and append
phase trees from Resource Timing and MessageList marks. Appended transcript
bodies are generated before the browser append marker; that marker is set
immediately before write submission, so fixture payload generation is excluded.
Current clients also expose an append event path from accepted file-change
receipt through incremental request, data readiness, state queueing, and
MessageList preprocessing. Those durations share the browser's
`performance.now()` clock. Focused watcher source/version/path/mtime/size and
server observation/emission timestamps remain alongside the phases as source
facts; server wall-clock timestamps must not be subtracted from browser marks.
Older checkpoints report this event path as unavailable.
For each important total, output ranks phases, names every phase contributing
at least 10%, and reports the smallest set explaining at least 80%. Historical
revisions without these clocks retain black-box totals and explicitly report
profiling as unavailable.

```bash
node scripts/perf-suite/run.mjs \
  --checkout /path/to/measured-yepanywhere \
  --fixture-repository /path/to/fixture-yepanywhere \
  --scenario fleet-small \
  --driver server \
  --label measured-sha

node scripts/perf-suite/run.mjs \
  --checkout /path/to/measured-yepanywhere \
  --fixture-repository /path/to/fixture-yepanywhere \
  --scenario large-session-cache \
  --driver browser \
  --label measured-sha

node scripts/perf-suite/run.mjs \
  --checkout /path/to/measured-yepanywhere \
  --fixture-repository /path/to/fixture-yepanywhere \
  --scenario focused-append \
  --driver browser \
  --label measured-sha

node scripts/perf-suite/run.mjs \
  --checkout /path/to/measured-yepanywhere \
  --fixture-repository /path/to/fixture-yepanywhere \
  --scenario fleet-small \
  --driver built-client \
  --label measured-sha

node scripts/perf-suite/run.mjs \
  --checkout /path/to/measured-yepanywhere \
  --fixture-repository /path/to/fixture-yepanywhere \
  --scenario specialized-contracts \
  --driver specialized \
  --label measured-sha
```

`config.json` owns scale points. `ratchets.json` owns independent per-driver,
per-scenario maximums. `capacityOverrides` registers measured host classes and
may replace individual targets without dropping the portable checks it omits.
An unregistered class uses `portable-default`; a registered class is keyed to
its capacity even while inheriting every portable ceiling. Native process-byte
targets belong to exact capacity overrides; portable browser targets may cover
CDP object counts. Targets use
deliberately broad margins over repeated observations, estimated to pass an
unchanged implementation with at least 99.9% probability. That is an
engineering estimate, not a claim of 1,000-run statistical verification.
Browser warm and appended final-display ratchets remain at or below the
one-second user-concern threshold. Working-set identity, zero-budget behavior,
delayed-refresh behavior, and the configured cache byte budget remain hard
correctness checks rather than probabilistic ratchets.

`cached-sidebar-switch-routine` is the small push/PR browser gate. It loads two
120-turn sessions and alternates six times under no injected activity. The
first cold destination load is observational; every later switch must reuse a
retained session layer, and the retained switch-to-first-readable-frame p95 has
a portable 200 ms ceiling. The larger `cached-sidebar-switch` scenario remains
the diagnostic arm for idle expiry and append catch-up.

The suite never uses port 3400 and never restarts the shared YA server.
Generated fixtures and isolated app data live under `work/` only for a run.
Raw result JSON is written under `results/`; both directories are ignored when
the suite is landed.

`perf-sweep` is a run precondition and the authoritative post-run survivor
check. Local runs resolve it from `PATH` or `YA_PERF_SWEEP`. The GitHub
performance workflow checks out `github.com/graehl/agents` at full commit
`496159563aafd1f5abd15e4315bf502187d2e9d1` and points `YA_PERF_SWEEP` at
`scripts/perf-sweep`. The harness refuses to start while another
`ya-perf-suite-` marker exists. Every isolated server has a unique marker in
argv and `PERF_RUN_ID`, a PID/PGID/port manifest, and a detached process group;
Chromium inherits the environment marker. Each repetition and failure path
uses `perf-sweep --kill --kill-group`, verifies a second clean scan, and marks
the run failed if debris existed even when it was successfully reaped. A
`built-client` preparation build uses its own marker and the same report/reap/
verify contract before host sampling.

Settled server memory diagnostics account separately for retained transcript
source, rendered Markdown HTML, and project-path indexes. The residual heap
metric subtracts all three known source charges; Markdown cache hit, join,
retention, stale-completion, and unretained-completion counters remain in both
raw repetitions and the aggregate.

Current execution revisions also expose cumulative relay JSON serialization
counters: eligible responses, validated raw-body fast-path hits and bytes,
invalid or unsupported fallbacks, and send failures. A zero eligible count means
the selected driver did not traverse that relay path; compare hit/fallback rates
only when the eligible count is nonzero. For a focused plaintext and encrypted
comparison with the same automatic host record, run:

```bash
pnpm --filter @yep-anywhere/server benchmark:relay-json
```

Every run appends a compact record to `results/history.jsonl` (or `--history`)
under its capacity/driver/scenario tuple. CI log collectors may scrape
`YA_PERF_HOST_JSON` before the run and `YA_PERF_HISTORY_JSON`,
`YA_PERF_CAPACITY_RATCHET_JSON`, and `YA_PERF_RESULT_JSON` after it. The result
marker names the complete JSON artifact and pass/fail outcome; the history
marker names the accumulator; the capacity marker is a pasteable registration
for a previously unseen runner class. A host need not be fully idle, but its
baseline must show the configured CPU and effective-memory headroom. Treat a
diagnostic-grade result as a sampling lead and rerun before changing history or
a ratchet.

The GitHub performance workflow's `manual-ratchets` profile runs server and
built-client `fleet-small` arms, a browser `focused-append` arm, and the
`specialized-contracts` arm. Only browser-capable arms install Chromium; every
matrix arm receives a fresh runner and its own driver/scenario-keyed history.
It uploads `result.json`, `history.jsonl`, and the complete run log on success
or failure, and copies the four `YA_PERF_*_JSON` records into the job summary.
Ordinary push/PR CI runs `cached-sidebar-switch-routine` in its own browser job
and uploads its result. Both checkouts use full history because the
deterministic fixture is pinned to an older revision.

Provider-backed drivers should prefer a simulated harness process over the
browser drivers' post-provider mock so process startup, adapter protocol,
transcript writes, controls, thinking blocks, and teardown still cross YA's
real boundary. A post-provider mock must identify the omitted boundary.
Calibrate either mock with a small live sample that records the provider-
execution share. Live runs use the tested provider's lowest-cost model and
effort that still emits thinking blocks, and record provider/model/effort with
the capacity-keyed result. Shared YA defects are often provider-agnostic, but a
result is labelled provider-specific or unresolved until its owning path is
known to be shared or the behavior is reproduced across adapters.

The `browser` driver intentionally uses the measured checkout's dev client
so one suite revision can run against old source checkouts. Its cold final-
display value includes Vite/module boot and is observational, not a production-
bundle ratchet. Warm in-app navigation and appended live final display remain
that driver's user-facing browser ratchets. The `built-client` driver's cold
selected-session value is the production-bundle contract. “Readable” is DOM-
text availability, not a browser first-paint timestamp. Append milestones and
built-client cold milestones use independent mutation-time marks; dev-client
cold and warm navigation retain sequential Playwright observation semantics.

Three measured-boundary contracts these drivers implement are stated once in
[the coverage boundary](../../topics/performance-regression-suite.md#coverage-boundary):

- the session-detail `ya-metadata` phase, its suite-version-9 totals, and the
  separate fleet append route and metadata ceilings;
- the simulated provider's fixture-row persistence before each published final
  pair, and the assertions that remain required alongside it; and
- idle reaping disabled through semantic browser setup and replay, with the
  post-Chromium release measurement and its retained diagnostic tail.
