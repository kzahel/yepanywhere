# Full release record, December 4, 2026

This record captures the source revisions, verification, and delivery status
observed during the December release. For the current procedure, see the
[full release runbook](../development/full-release.md).

## Preflight and recovery

- The preflight inventory found npm 0.14.1, site 1.17.0, Desktop Stable 0.14.1,
  Desktop Latest 0.15.9201, Chrome 0.1.6, and Bridge 0.2.2. Android and iOS
  build numbers came from their publication workflows.
- At `6eb405a7e`, [main CI](https://github.com/kzahel/yepanywhere/actions/runs/47308518187)
  failed on three expired capability gates, two DOMPurify advisories and a Vite
  bundle test timeout. [Runtime/SQLite](https://github.com/kzahel/yepanywhere/actions/runs/47308518327)
  and [native provider qualification](https://github.com/kzahel/yepanywhere/actions/runs/47308518188)
  passed. The previous `8ef759535` passed Android and iOS CI, and deployed to
  Hosted Latest.
- `53b319bb1` retires the expired client gates, resolves DOMPurify to 3.5.1,
  and budgets the real Vite fixture from the hosted timeout. Local lint,
  formatting, typecheck, capability and dependency audits, and 24 focused
  browser cases passed. The local workspace suite passed with CI's `022`
  umask. The first attempt inherited `077` and exposed two file-mode
  assertions in unchanged server code. The pinned Chromium build was
  blocked by the host's AppArmor profile. The browser rerun used installed
  Chrome with its sandbox enabled.
- Project Queue editing kept all 14 typed keys and the original editor
  focused while a sibling item changed. Worst acknowledgement was 24.1 ms
  on desktop and 31.3 ms on phone.
- Qualification for `53b319bb1` included [main CI](https://github.com/kzahel/yepanywhere/actions/runs/47326649567),
  [runtime/SQLite](https://github.com/kzahel/yepanywhere/actions/runs/47326649356),
  [native provider CI](https://github.com/kzahel/yepanywhere/actions/runs/47326649373),
  [npm acceptance](https://github.com/kzahel/yepanywhere/actions/runs/47326767739),
  [Chrome package](https://github.com/kzahel/yepanywhere/actions/runs/47326771932),
  [Android](https://github.com/kzahel/yepanywhere/actions/runs/47326777076),
  [iOS](https://github.com/kzahel/yepanywhere/actions/runs/47326781251),
  [Desktop](https://github.com/kzahel/yepanywhere/actions/runs/47327096245),
  and a [Chrome store check](https://github.com/kzahel/yepanywhere/actions/runs/47327100705).
  These runs verified the candidates without submitting a build. Runtime/SQLite
  and native providers passed. Main CI passed 25 jobs, with a timeout during
  the shared multi-host fixture startup in [browser shard 3](https://github.com/kzahel/yepanywhere/actions/runs/47326649567/job/145019397477).
- The store check confirmed Chrome 0.1.6 published before the cut.
- Chrome package acceptance exhausted a 100 ms Playwright wait for a
  browser sample. The harness now measures key-to-frame time in the browser
  and checks every prefix and focus on the original input. The controller gets
  a separate wait, with the browser-side 100 ms limit intact.
- The npm package test saw a 503 after restart before the replacement finished
  orderly queue recovery. The smoke now waits only for the exact restart
  response within its existing startup deadline. The downloaded CI tarball
  passed the repaired smoke locally with real Claude and Codex through API,
  tool, stream, restart and history.
- `3c7fe5b1c` contains only the Chrome and npm acceptance repairs and their
  documentation. [Main CI](https://github.com/kzahel/yepanywhere/actions/runs/47328081381)
  passed all 26 jobs. [npm acceptance](https://github.com/kzahel/yepanywhere/actions/runs/47328080260)
  passed startup, Claude, Codex, and archive verification. This preflight
  built the existing 0.14.1 metadata. [Chrome package](https://github.com/kzahel/yepanywhere/actions/runs/47328085882)
  passed exact-ZIP acceptance, badge and site access. All 35 sequential input
  samples passed for each manifest at 41.2 ms and 35.9 ms maximum.
  [Desktop packaging](https://github.com/kzahel/yepanywhere/actions/runs/47327096245)
  passed for both macOS architectures and Windows on `53b319bb1`, which has
  the same product code. [iOS verification](https://github.com/kzahel/yepanywhere/actions/runs/47326781251)
  passed on that revision too, including 28 native tests and two UI tests.
  [Android verification](https://github.com/kzahel/yepanywhere/actions/runs/47326777076)
  passed build, lint, package inspection and WebView instrumentation,
  including direct and relay/100 MiB acceptance. The Android and iOS runs
  were verification-only.
- Cloudflare promoted Hosted Latest from `3c7fe5b1c`. Its first smoke check
  still read the predecessor manifest on the custom domain. A direct check
  found the intended SHA and confirmed missing assets return `404` with
  `no-store` for GET and HEAD. The [second workflow attempt](https://github.com/kzahel/yepanywhere/actions/runs/47330393819/attempts/2)
  passed after the domain caught up and reused the existing deployment.
  [Hosted Latest then passed for `ab26692bf`](https://github.com/kzahel/yepanywhere/actions/runs/47332066306).
  A direct manifest read confirmed that exact SHA.
- `ab26692bf` gives the shared multi-host relay setup a 45-second deadline
  based on the exhausted 15-second CI limit. It reports startup, configuration
  and registration durations separately. All 15 local cases passed with no
  retries. Setup took 2.6 seconds locally and 9.9 seconds in the affected
  hosted shard. This `main` commit passed all 26 CI jobs and all nine
  runtime/SQLite jobs. [Main CI](https://github.com/kzahel/yepanywhere/actions/runs/47329372208) ·
  [Runtime/SQLite](https://github.com/kzahel/yepanywhere/actions/runs/47329372411) ·
  [Relay setup finding](../../gaps/multi-host-e2e-setup-timeout.md)
- `550fb422b` merged the [Bridge DTLS patch](https://github.com/kzahel/yepanywhere/pull/185)
  and the [Desktop cookie crate patch](https://github.com/kzahel/yepanywhere/pull/184)
  before their release builds. The workspace's existing glob
  alert is documented in the [dependency audit exceptions](../development/dependencies.md#known-unreachable-advisories).
  [Dependabot Updates](https://github.com/kzahel/yepanywhere/actions/runs/47326685133)
  cannot resolve a patched major through the current parent dependencies.
- `ef94bd501` backfilled the npm 0.12.0 through 0.14.1 publication dates,
  prepared the channel metadata and changelogs, and updated the website's
  mobile testing information. Its stable Pages release passed. A fresh
  production remote-client build passed relay sign-in and reload against
  installed npm 0.14.1 and 0.13.0.
- The [npm 0.15.0 run](https://github.com/kzahel/yepanywhere/actions/runs/47349763467)
  stopped at the formatter on `site/src/data/distributions.ts`. The registry
  returned 404 for 0.15.0. The 0.15.1 cut preserves that tag for traceability.
  The successful 0.15.1 publish was visible on the public registry about eight
  minutes after the publish command returned. The registry recorded
  14:43 UTC on December 4.
- [Chrome 0.1.7 preflight](https://github.com/kzahel/yepanywhere/actions/runs/47349114202)
  passed browser behavior with all 35 typed characters and a 34.3 ms maximum
  in its owned-site sequence. Fixture deletion failed with `ENOTEMPTY` after
  the browser passed. The harness now awaits exit of the owned server and
  relay process groups before deleting their data.
- `326a593ab` contains the Chrome teardown repair and npm 0.15.1 metadata.
  Lint, formatting, typecheck, site build and workspace tests passed locally
  with the CI file-creation mask. Ubuntu 26.04 on the local host blocked the
  pinned Chromium sandbox, so the exact-ZIP browser gate runs on hosted Ubuntu.
  All 26 hosted [main CI jobs](https://github.com/kzahel/yepanywhere/actions/runs/47351695061)
  passed and Hosted Latest served this exact source revision.
  [Runtime/SQLite on that revision](https://github.com/kzahel/yepanywhere/actions/runs/47351695140)
  passed seven jobs and recorded two canceled macOS jobs. The [same runtime
  source at `28609e810`](https://github.com/kzahel/yepanywhere/actions/runs/47351975357)
  passed all nine.
- The [repaired Chrome package gate](https://github.com/kzahel/yepanywhere/actions/runs/47351693504)
  passed both exact-ZIP manifest scenarios and the site-access check. Both
  typing sequences retained all 35 keys with maxima of 36.6 ms and 32.5 ms.
- `28609e810` adds a manual Open testing promotion through the existing
  keyless, testing-only identity. It checks the Play Internal build against
  the source and signed bundle hash in the receipt before submitting it.
  [Main CI](https://github.com/kzahel/yepanywhere/actions/runs/47351975565),
  [runtime/SQLite](https://github.com/kzahel/yepanywhere/actions/runs/47351975357)
  and [Android verification](https://github.com/kzahel/yepanywhere/actions/runs/47351975345)
  passed on this revision.
- `41be5d866` adds the native Intel recovery dispatch. The normal
  [Desktop matrix](https://github.com/kzahel/yepanywhere/actions/runs/47370486962)
  and [main CI](https://github.com/kzahel/yepanywhere/actions/runs/47370486772)
  passed. The [runtime matrix retry](https://github.com/kzahel/yepanywhere/actions/runs/47370486923/attempts/2)
  completed the macOS job that GitHub canceled before runner allocation.
- GitHub canceled two Intel signing jobs before runner assignment. The native
  Intel recovery kept the signed Windows and Apple Silicon assets, added Intel,
  and verified all three updater signatures before publication. The public
  Stable feeds offer 0.16.0 from 0.14.1 and 0.15.9201 on all three platforms.
  The [Desktop QA log](desktop-release-qa-log.md#2026-12-04--stable-0160)
  records the remaining installed-upgrade check.
- The [npm changelog](../../CHANGELOG.md) records the Antigravity changes,
  including native titles and tool output, queued input during slow
  compactions, and `agy usage` quota on macOS and Linux with `agy` 1.5.22 or
  newer. [Antigravity contract](../../topics/antigravity.md)
- Android's published and submitted artifact matches all 1,792 entries in
  the tested bundle. The emulator passed direct and 100 MiB relay upload
  acceptance with maximum key acknowledgements of 173.9 ms and 135.5 ms.
  The 100 ms physical typing target, TestFlight install and production push
  were unverified on this host.
  [Mobile distribution](../distribution/mobile/README.md) ·
  [Android timing gap](../../gaps/android-emulator-input-acknowledgement-budget.md)

## Delivery

| Channel | Source | Workflow or receipt | Delivery |
| --- | --- | --- | --- |
| npm 0.15.1 | `326a593ab` | [npm workflow](https://github.com/kzahel/yepanywhere/actions/runs/47351694756) · [GitHub release](https://github.com/kzahel/yepanywhere/releases/tag/v0.15.1) | Published under `latest` on Dec 4. Registry tarball matches the accepted archive byte for byte |
| Stable web 1.18.0 | `ef94bd501` | [Pages deploy](https://github.com/kzahel/yepanywhere/actions/runs/47349603726) | Published. Live mobile docs, `/remote`, and all six entry assets returned HTTP 200 |
| Hosted Latest | `41be5d866` | [Automated deploy](https://github.com/kzahel/yepanywhere/actions/runs/47372988950) | Live manifest verified |
| Desktop Stable 0.16.0 | `326a593ab` | [GitHub release](https://github.com/kzahel/yepanywhere/releases/tag/desktop-v0.16.0) · [Intel recovery and finalizer](https://github.com/kzahel/yepanywhere/actions/runs/47370596756) | Published with the 0.15.1 bundled server. All nine assets, three updater feeds and three installer routes verified |
| Desktop Latest 0.15.9201 | `8ef759535` | [Nightly release](https://github.com/kzahel/yepanywhere/releases/tag/desktop-latest-v0.15.9201) | Published Dec 4. Public Latest feed verified |
| Android Internal 0.1.4-ci.635.1 (`73501`) | `ab26692bf` | [Internal publication and signed bundle](https://github.com/kzahel/yepanywhere/actions/runs/47348530899) | Published. Play receipt matches the signed bundle |
| Android Open testing (`73501`) | `ab26692bf` | [Promotion receipt](https://github.com/kzahel/yepanywhere/actions/runs/47357110970) | Submitted for review. Receipt matches the Internal bundle and source |
| iOS 0.1.0 (179.1) | `ab26692bf` | [TestFlight Internal receipt](https://github.com/kzahel/yepanywhere/actions/runs/47348536775) | Apple processed the production-signed IPA and confirmed `IN_BETA_TESTING` in the Internal group |
| Chrome extension 0.1.7 | `326a593ab` | [Exact ZIP and store receipt](https://github.com/kzahel/yepanywhere/releases/tag/extension-v0.1.7) · [Store status](https://github.com/kzahel/yepanywhere/actions/runs/47370718512) | Submitted. The ZIP matches the receipt. The store confirms `PENDING_REVIEW` with 0.1.6 still public |
| Device Bridge 0.2.3 | `ef94bd501` | [Build and release](https://github.com/kzahel/yepanywhere/actions/runs/47350549319) | [Published](https://github.com/kzahel/yepanywhere/releases/tag/bridge-v0.2.3). All four binaries and the device-server APK match their checksums. The public updater reports 0.2.3 |
