# CI runs the unit and e2e suites on Linux only, and never builds two targets

Cross-platform behavior is a stated project requirement, but the suites that
would catch a violation execute on one operating system. Audited against the
workflows in `.github/workflows/` and against actual recent runs on both
`kzahel/yepanywhere` and `graehl/yepanywhere`.

What is covered well, so it is not re-litigated here: `sqlite.yml` runs packaged
startup and the SQLite contract across ubuntu, macOS and Windows at Node
22.16.0, 23.11.0, 24.10.0 and 24, plus Bun legs, on every push.
`ci.yml`'s `agent-self-source` runs on all three operating systems, and
`windows-host-awake-smoke` covers one Windows-specific path. `desktop-ci.yml`
builds macOS aarch64 and x64 and Windows. `android-app-ci.yml` runs unit and
WebView instrumentation on ubuntu. `bridge-ci.yml` covers its own runner matrix.

The holes:

The focused `persistence-native` job now covers authentication recovery,
atomic-write durability, settings, directory-sync error handling, Source Review
persistence, and storage transitions on Linux, macOS and Windows. This closes
that persistence coverage hole; the broader suite gaps below remain.

Since 2026-12-24 the same job also runs a small platform-sensitive server
subset on all three systems (macOS inside `provider-host-native`): 14 files,
about 8 seconds on macOS. They cover project path spelling and identity,
linked folders, Claude's store under a case-insensitive filesystem, the local
file access policy, descriptor-bound file access and its refusal where the
system lacks it, process-tree termination, Windows argument quoting, and
Codex, npm, Pi and OpenCode executable lookup. Two of them hold the only cases
that need Windows itself: `antigravity-windows-teardown` and the native
round-trip in `cliProcessLaunch`, which no scheduled run executed before.
Their Windows leg has not run yet: the subset was chosen from tests with
explicit Windows branches or earlier native fixes and passed on macOS only.
Treat its first CI run as the validation.

| Not exercised | Where |
|---|---|
| `pnpm test` on macOS or Windows, beyond the persistence and platform subsets above | `ci.yml` `unit-tests`, `runs-on: ubuntu-latest` |
| `pnpm test:e2e` on macOS or Windows, or any browser but chromium | `ci.yml` `e2e-tests`, ubuntu + `playwright install chromium` |
| Any Linux desktop build | `desktop-ci.yml` matrix is macOS aarch64, macOS x64, Windows; its two ubuntu jobs are release orchestration only |
| Any build or test of `packages/ios-sim-server` | Swift package with `Package.swift` and `Sources`, and no workflow references it |
| Performance regression detection on push | `performance.yml` runs its work-count profile nightly and its timing ratchets on dispatch only |

The unit-test hole is the sharpest. Outside those subsets, over five thousand
server tests and the whole client suite decide correctness for macOS and
Windows users while only ever executing on Linux, so a file-locking, watcher,
provider-store or route-level path regression reaches those users unopposed. `sqlite.yml`
partially compensates by starting the packaged server on all three, but startup
is not the suite.

Not fixed in place because widening the matrix is a maintainer cost decision,
not a code fix: adding macOS and Windows legs to `unit-tests` and `e2e-tests`
roughly triples those jobs' minutes, and the right answer may instead be a
reduced platform-sensitive subset, or a nightly full-matrix run rather than a
per-push one. The iOS and Linux desktop items may also be deliberate scope
choices rather than oversights; they are recorded here so the choice is
explicit rather than assumed.

The cheap first step, a platform-sensitive subset, is done. Grow it one file at
a time as each passes on Windows; the wider suite still
[fails there](windows-validation-baseline.md). Known obstacles in the next
candidates:

- `sdk/cli-installations.test.ts` compares a path from `realpathSync` with one
  from the native `realpath`, which may expand the runner's shortened `RUNNER~1`
  temp directory.
- `desktop/providerDetection.test.ts` expects a literal `/Applications/...`
  path from code that uses `path.join`.
- `routes/files-folder-listing.test.ts` creates a directory symlink without
  checking that Windows permits it.

Found 2026-09-10 while auditing what CI verifies for us after a push, prompted
by a `Server Runtime And SQLite` failure on `fe8e041fa` that turned out to be a
flaky macOS readiness timeout rather than a regression.
