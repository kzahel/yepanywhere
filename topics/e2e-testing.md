# End-to-end testing

Topic: e2e-testing

## Purpose and boundaries

The default client Playwright suite builds the local and remote clients and
starts one YA server and relay per run, isolated from the developer's data. A
test in that suite should exercise a failure that a smaller boundary cannot
observe. Running an existing browser test after a change and adding a
permanent browser test are separate decisions.

Before retaining or adding any case, apply
[test value and CI cost](../docs/development/testing.md#test-value-and-ci-cost).
Agents may remove shallow tests, including those useful only as initial
implementation evidence. Moving a trivial mocked assertion to a cheaper layer
does not automatically make it worth retaining. Preserve meaningful regression,
integration and rare-race detection; reduce the seconds spent on retained cases.

For a test worth retaining, choose the smallest boundary that can falsify the
observable contract:

| Contract under test | Preferred check |
| --- | --- |
| Parsing, ranking, state transitions, or request mapping | Unit test of the owning function or hook. |
| Control state, conditional rendering, keyboard behavior that does not depend on browser layout, or persistence through component mounts | Component test with representative data. |
| HTTP status, response body, access rule, or filesystem effect without browser behavior | Server route or service integration test. |
| Layout, pointer targeting, focus, selection, scroll, downloads, browser security, or real sequential typing | Focused browser test. Use a lightweight page or component fixture when the YA server is not part of the contract. |
| Session launch, live provider stream, authentication, relay, reconnect, or client/server compatibility across a real boundary | Full-app E2E test with the required services. |

Browser-specific does not automatically mean full-app E2E. A visual review or
one-time design capture follows [UI testing](ui-testing.md); it does not by
itself justify a permanent regression case. Keep the real key-by-key typing
coverage required by [AGENTS.md](../AGENTS.md) for affected input paths, at
their expected data volume and concurrent-update conditions.

## Current full-app isolation debt

The full-app suite has 109 spec files and 329 listed cases as of the
2026-09-27 full local run.
Playwright's default page fixture gives each test a fresh browser context,
but `global-setup.ts` starts one YA server, relay, and data directory for the
entire invocation. Most cases share those services and their settings,
sessions, and files. `remote-login.spec.ts` now starts a separate worker-scoped
YA process and data directory for its credential-mutating cases. The run's
temporary directory isolates the default services from the developer's data
and from other runs; it does not isolate cases using those default services
from one another. There is no suite-wide server reset between cases.
The common fixture clears the seeded `mock-session-001` server draft before
each case. Specs using another seeded composer session declare its IDs with
`test.use({ draftSessionIds: [...] })`; the reset uses that spec's server URL,
including isolated server overrides. A browser-only harness with no server
draft can declare an empty list. Fresh browser contexts alone do not reset
server drafts.

This is a significant reliability gap. With one worker, files run serially;
cleanup can make the usual order pass while concealing an order dependency.
With two workers, files can overlap on the same server.
The local two-worker full-suite trial stopped after five failures; remote and
relay specs interleaved while both mutating the same remote-access
configuration, although the trial has not established the cause of each
failure. A green serial or sharded run establishes that its particular
schedule passed, not that its cases are independent. CI retries can also
conceal a first-attempt failure.

Before expanding the full-app suite or optimizing its execution further,
prioritize test independence. For each mutating spec, identify shared server
settings, auth state, session files, and relay state; run it alone and beside
the specs that touch the same state, including a changed order. Make setup and
cleanup own that state explicitly, then verify the test passes without relying
on a preceding case. Use a separate server fixture where reliable reset is
impractical. Keep shared startup for read-only checks when it remains safe;
do not pay for a server per case without evidence that the boundary needs it.
When probing a pair with two workers, use one copy of each file per invocation.
`--repeat-each` can schedule two copies of the same file concurrently on the
shared server, so it does not repeat the same pairwise experiment safely.
The [E2E suite plan](../docs/tactical/135-e2e-suite-cost-ratchet.md) tracks the
isolation work and the [open gap](../gaps/e2e-shared-server-isolation.md) records
the observed failure.

## Adding or expanding a case

Before adding a Playwright case, identify the observable regression it would
catch, the boundary that makes a cheaper test insufficient, and any existing
test of the same behavior. Put data and option variants at the lower level;
keep one browser case for the browser-specific boundary. Add desktop and phone
variants only when the contract changes across those layouts. Avoid combining
independent flows into one long case: a failure should identify the behavior
that broke without replaying unrelated steps.

Account for marginal cost before adding a case: measured case and spec time,
full-suite setup cost if a new fixture is needed, CI retry history, fixture
complexity, and how often UI changes will invalidate its selectors. A case that
duplicates a lower-level assertion needs a distinct browser failure it can
catch. Cost alone does not remove transport, security, or real input coverage;
it prompts a narrower fixture or assertion.

When changing an existing feature, update affected assertions but do not add
another E2E variant merely because its neighboring tests live in Playwright.
Move API-only checks to server tests and pure state checks to unit/component
tests when doing so preserves their contract. Do not skip or weaken a failing
case to improve suite time.

Navigate the shared `baseURL`, or a private server started with
`serveBuiltClient: true`. A Vite server costs a cold module load per case, so
start one only when the case imports source modules or a fixture page. Every
suite build disables onboarding: do not wait for or dismiss its dialog.

## Verification cadence

During implementation, run the relevant unit, component, route, and focused
browser cases. From the repository root,
`pnpm --filter @yep-anywhere/client exec playwright test e2e/<spec>.spec.ts`
runs a selected browser spec. Use the full local browser suite when changing
shared browser fixtures, global setup, transport, routing, or another surface
whose affected cases cannot be bounded reliably. Existing release or migration
plans may require a full local run for their own gates. State which browser
scope actually ran in the handoff.

### Local validation

Every invocation first spends about 20s on builds and shared services, so
batch focused specs into one command rather than one per spec. Positional
arguments are path substrings: `playwright test session-creation relay`
runs every spec whose path contains either word, which is the practical way
to run one feature area.

The configuration defaults to four workers. On 2026-11-09 the full suite of
601 cases took 7.6 minutes with four workers and 5.1 minutes with eight on a
14-core Mac; serially it is roughly an hour of case time, which is where
multi-hour local runs came from. Pass `--workers=N` for a different machine,
but beyond about half the cores CPU contention inflates case time and
produces load-only failures.

A full run's failures are not all regressions. Rerun each failure alone with
`--workers=1` before diagnosing: a case that passes alone failed from load or
shared state and belongs in a gap with its trace, not in a timeout increase.
Compare a case that fails alone with the latest `main` CI run before treating
it as caused by the current change. A physically attached Android device
enables the device-stream cases, which then fail under parallel load.

CI runs the full client E2E suite without automatic retries. A failed first
attempt fails its shard and keeps its action timeline, failure screenshot,
and any scenario-specific diagnostics. The default trace leaves DOM and
network snapshots off so tracing does not alter sandboxed export frames.
Visual verification and capture remain owned by
[UI testing](ui-testing.md), including a user's explicit visual-QA handoff.

The separate iPad WebKit job allows 45 minutes for cold dependency installation
and tests. [CI 36908114440](https://github.com/kzahel/yepanywhere/actions/runs/36908114440)
exhausted the former 15-minute job limit while downloading 125 MB of Ubuntu
packages from the hosted image's Azure mirror; the browser tests never began.
The job budget is three times that observed limit, independently of Playwright's
per-test deadlines and the unchanged input-latency assertions.

The full-app Playwright configuration defaults to four workers, each owning
its mutable services (below). Cases assigned sequentially to one worker must
still reset the state they mutate.

CI does not use Playwright's `--shard`, which splits files into contiguous
runs of equal case counts; with cases ranging from 0.1s to 40s, that gave
one shard more than twice the other's time. `scripts/e2e-shard-plan.mjs`
assigns whole spec files to shards by measured seconds from
`packages/client/e2e/shard-durations.json` and passes each shard's list
through `--test-list`. A spec missing from the record is weighted at the
median, so it still runs exactly once; stale durations only cost balance.
Each shard uploads its JSON report; refresh the record from a green run with
`node scripts/e2e-shard-plan.mjs record --run <ci-run-id>` when shard times
drift apart or the plan notes ten or more unrecorded specs.
Run the script without a command to see the planned total against the budget
and the name of each unrecorded spec. Specs that another configuration owns are
listed in `packages/client/e2e/specs-outside-default-suite.mjs`, which both the
default configuration and the planner read.
Compare the slower shard's wall time with the single-job gate and also report
the sum of shard job times as runner cost. A partial local run stopped by the
failure limit is not a valid speed comparison; the current measurements are in
[the E2E cost ledger](../docs/testing/e2e-ci-cost-ledger.md).

### Suite time budget

`budgetSeconds` in `shard-durations.json` caps the suite's total planned case
time, and CI planning fails above it. Each unrecorded spec counts at the
median, so adding specs or refreshing the record can cross it. The budget of
3,000 case-seconds (50 minutes) gives about eight minutes for the slower of
four two-worker shards, including setup; the 2026-11-09 record held 2,632.

Crossing it is a decision for the change that does so: trim the suite, move
cases to the cheaper level the contract allows (see the table above), or
raise the budget with the reason in the commit, adding a shard when the
slower shard would exceed about eight minutes. Never cut retained coverage or
raise per-case timeouts to fit.

### Worker-owned services

Mutable services are worker-owned by default; parallel runs need no extra
isolation environment setting. Builds and the
remote-client Vite/preview servers remain invocation-owned; each worker starts
its own seeded YA profile (about 3.4s) and relay only when a fixture needs
them. A failed case replaces its worker before running the next case.

Paths derive from Playwright's `TEST_WORKER_INDEX` before spec imports, rather
than from a test callback. A replacement worker after failure gets fresh
transcripts, projects, credentials, settings and databases. Hooks that inspect
seeded files or the server port must request the worker-scoped `workerServer`
fixture explicitly; test-auto fixtures run after `beforeAll`.

Listener health is insufficient readiness for file mutation. Production
defers provider watcher attachment after binding, so a write made earlier can
enter the initial baseline without notifying an already-enumerated catalog.
Worker setup waits for named Claude/Codex/Gemini observation and completed
baselines in maintenance `/status`, then for a settled seeded catalog. Reading
these diagnostics never activates watchers or probes provider storage. Keep
live discovery and append assertions unchanged.

Custom YA servers own separate provider-host runtime directories and clear
inherited host connections. Each fixture's HOME/USERPROFILE points into its
owned profile, isolating per-user provider installation gates from the normal
user's live servers. Standalone profiles also own TMPDIR, except that on
POSIX the one `tsx-<user>` compile cache inside it links to the coordinator's;
without it, every fresh standalone server recompiled the server source (about
5s cold against under 2s warm). Ordinary fixtures explicitly disable both manual reload
flags so a developer's shell does not enroll them in source watching or display
reload banners over tested controls. A reload-specific fixture may opt in
through its explicit environment. The legacy run-scoped server uses the same
home and reload isolation. Their short run-owned runtime paths avoid Unix
socket length limits. Await `disposeYaServerProcess` before removing storage;
restart preserves its profile and host. Atomic recovery records let global
teardown reclaim detached children after worker failure, and failed cleanup
retains its recovery state. An E2E-only spawn observer records detached host
launches before readiness, covering crashes before `host.json` publication.
An incomplete launch receipt fails cleanup and retains evidence; descriptor
absence alone cannot establish successful reclamation. The observer preserves
the real attach/start path and restart lifetime. On Unix, recovery validates the recorded process
identity and waits for the whole process group, including descendants after
the leader exits. Windows uses bounded `taskkill /T /F`; detached-tree recovery
and PID-reuse protection are weaker there and are not established by Unix
tests. Worker ownership prevents concurrent mutation;
each spec must still undo state it leaves for the next case on that worker.

Fetch-then-fulfill route handlers use `routeWithDrain` when they can remain
active after assertions. The page fixture settles all managed callbacks
before removing interception patterns and reports handler errors. In
Playwright 1.58, `unrouteAll({ behavior: "wait" })` alone can force-continue a
sibling request while its callback still awaits a fetch response.

Windows cleanup runs `taskkill /T /F` asynchronously so launcher pipes and
child exit events can drain. A nonzero result is accepted only after the owned
target is verified absent; a live target still fails cleanup with the command's
diagnostics. Computer-control CI retains its browser traces on either platform.
Packaged startup checks wait for valid port-file contents rather than treating
file creation as publication, and include the selected port in readiness errors.
Browser assertions inside a short settling window control browser time while
preserving the real response/render path, then resume or advance its timer to
verify the settled state. Assertion round-trip latency must not consume the
window being asserted.

A full local run on 2026-09-29 passed 345 cases with 12 platform/device skips,
two workers and no retries in 8.0 minutes, including teardown. This establishes
one passing schedule on macOS. The merged repair passed 347 cases with 12
skips and four workers without retries; the Linux full CI run also passed,
with one relay typing retry and no retries in the repaired startup cases.
Worker ownership is now the default, while `YEP_E2E_SERVER_SCOPE=run` retains
the explicit legacy timing control. Repeated first-attempt reliability and
comparable timings remain the acceptance gate; the historical shared-state
failures above are the reason for this migration.

`pnpm e2e:typecheck` checks the Playwright specs, configurations and support
modules with Node and browser types. Root `pnpm typecheck` includes this gate;
Playwright's transpilation alone does not check fixture contracts. Global setup
calls Vite directly for the invocation bundle; it does not repeat the client
TypeScript compilation already required by the root gate. Run `pnpm typecheck`
when changing fixture contracts; a standalone Playwright run is not that check.

Private YA fixtures can request `serveBuiltClient: true` to serve the immutable
invocation bundle without another Vite listener. Use it when the test needs the
real application but does not import source modules or depend on development
behavior. Retain Vite for source-entry/component and dev-server contracts.
Remote relay, frozen-share layout and artifact gateway fixtures likewise use
the invocation's `remotePreviewURL` when they require no source imports or HMR.
The native-webview check prebundles its test host and installs it before the
built UI starts. A test-only bridge does not require serving the entire app
through Vite. Keep that bridge in test tooling; production CSP still applies
to the UI and must not be relaxed for a cross-origin fixture import.
Creation fixtures register their owned project before exercising launch, so
project admission does not depend on a transient discovery/virtual-project
cache entry or on source compilation delaying the first interaction.
The controlled Codex creation peer has a preverified installation record in
its private profile, fingerprinted through the production installation service
and that profile's installation coordinator. It cannot execute the native
shell probe. These cases qualify creation and protocol-fault recovery;
`test/native-provider/native-cli-installation.test.ts` independently exercises
the real executable, failed installation and successful command-output gate.
Multi-browser creation tests establish initial draft publication through the
real draft read API before opening an auto-focused second editor. The normal
draft quiet debounce can publish an intermediate prefix while typing continues;
a focused nonempty editor deliberately holds later remote text until blur.
Keep the local sequential-typing assertion and verify the full server snapshot
as the handoff precondition before testing delayed creation acknowledgement.
The in-process Project App fixture also serves the invocation's built client;
only its project's live-preview process needs Vite/HMR. It mounts real auth and
server-settings services so principal resolution can admit the Apps settings
pane. Unknown API requests return 404 instead of falling through to SPA HTML.
The artifact gateway keeps a distinct viewer hostname, private relay and HTTPS
artifact origin; its file route must return the remote shell rather than raw
artifact HTML. Private fixtures can read the shared preview port without
activating the common mutable YA fixtures.
A supplied `mockClaudeSession` enrolls the retained Claude store before server
startup; writing a transcript alone does not establish discovery membership.

## Measuring value, time, and instability

For each reduction pass, record a fixed source revision, the cases changed,
their unique browser/server assertions, and the lower-level coverage that
replaces them. Measure before and after on comparable runs:

- Per-case and per-spec elapsed time, plus full job wall time and setup time.
  Report median and a high percentile across enough CI runs to distinguish a
  change from runner noise; a single local run is a prioritization signal.
- First-attempt failures, retry passes, and final failures by case and commit.
  Separate product regressions, broken fixtures/builds, and intermittent tests.
  Repeated failures across commits are not a flakiness estimate.
  A retry pass leaves its shard job green, so job results hide these cases.
  Each browser shard writes retry passes and overall failures to the GitHub
  Actions summary, with the spec location and each attempt's outcome.
  `node scripts/e2e-flake-report.mjs --since <date>` counts them from the
  shards' JSON reports, and `--case <substring>` lists each failing attempt.
  Add `--flaky-only --min 2` to rank cases by recurring retry passes.
  The measured typing cases listed in the
  [shared-CI typing policy](ui-testing.md#sequential-typing-latency) also preserve
  `typing-diagnostics-*.json` attachments in the browser evidence artifact,
  including the first failed attempt. They contain the original gate samples,
  per-key dispatch/input/two-frame timings and supported browser long-task and
  long-animation-frame script attribution. Use those phases to diagnose a
  miss; they never replace or reduce the measured acknowledgement latency.
  These explicitly selected cases use that policy's CI ceiling.
  The report script also counts recorded 100 ms target misses in passing
  cases separately from test failures; these annotations are unavailable in
  older reports.
- Coverage retained at each boundary: which real browser, server, or transport
  failure would still be detected after a move or consolidation.

Review the slowest specs and any retrying case first, but prioritize removable
duplication over an expensive case with unique boundary coverage. Compare CI
history before changing timeouts; [test time budgets](test-time-budgets.md)
owns timeout evidence. The current reduction sequence and its baseline live in
[the E2E suite ratchet plan](../docs/tactical/135-e2e-suite-cost-ratchet.md).

### Fixed-source CI comparisons

The CI workflow accepts manual `e2e_workers` (1, 2 or 4 per shard) and
`e2e_scope` (worker or legacy run) inputs. Push and pull-request runs retain
worker scope and two workers per shard. A manual run still executes every CI
gate, so it is a complete verification of its recorded `headSha`. Dispatch
comparisons against the same revision and verify that SHA before comparing;
a later push can advance `main`. Rerunning a recorded run retains its source
and inputs. Record first-attempt failures, retries, per-shard service time,
combined job time and runner start skew in the cost ledger.
Use legacy run scope with one worker as the speed control; larger counts
in that scope exercise known shared-state failures and cannot establish speed.
The downstream deployment job ignores manual CI completions, and its job-level
concurrency prevents skipped completions from cancelling a push deployment.
