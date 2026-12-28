# Full release record, December 28, 2026

This record captures the source revisions, verification, and delivery status
observed during the December 28, 2026 full release. For the current procedure,
see the [full release runbook](../development/full-release.md).

## Preflight and recovery

- Preflight inventory found npm `0.15.1` (Dec 4), site `site-v1.20.0` (Dec 28),
  Desktop Stable `0.16.0`, Desktop Latest `0.17.11401` (Dec 26), Chrome
  extension `0.1.7` (Dec 4), Android production `0.1.5` (live on Google Play
  since Dec 7), iOS App Store `0.1.0` (live on the Apple App Store since Dec 7,
  `id6818832768`), and Device Bridge `0.2.3` (zero changes in
  `packages/device-bridge`, `packages/android-device-server`, or
  `bridge-ci.yml` since `bridge-v0.2.3`, so no new Bridge tag was cut).
- A read-only [Chrome Web Store check](https://github.com/kzahel/yepanywhere/actions/runs/52320550564)
  confirmed `0.1.7` published with no pending submission and working keyless
  OIDC authentication. The `yep-review` VM on `laptop` was verified running.
- `d5e7d32d5` prepared release versions, changelogs, mobile release notes,
  updated npm package metadata in `scripts/build-bundle.ts`, and fixed a
  formatting error in `site/src/data/features.ts`. On `d5e7d32d5`,
  [Desktop CI](https://github.com/kzahel/yepanywhere/actions/runs/52321304955),
  [npm package acceptance](https://github.com/kzahel/yepanywhere/actions/runs/52321377571),
  and [native provider qualification](https://github.com/kzahel/yepanywhere/actions/runs/52321304723)
  passed.
- [Chrome Extension preflight](https://github.com/kzahel/yepanywhere/actions/runs/52321383045)
  caught a real build failure: `vite build --config vite.config.extension.ts`
  failed the warning-free 750 kB chunk limit because the shared `base-*.js`
  chunk between `remote.html` and `sidepanel.html` grew to 852.49 kB (with
  `src/i18n/en.json` and `zod` inside it).
- `66c9e9fe3` split `zod` and `i18n-en` (`src/i18n/en.json`) into dedicated
  `manualChunks` entries across `vite.config.ts`, `vite.config.remote.ts`, and
  `vite.config.demo.ts`, matching the existing `react-runtime`, `react-router`,
  and `katex` boundaries. All four client builds, the audited extension ZIP,
  Biome checks, 16-project typecheck, and all 749 client test files (8,654
  tests) passed locally before pushing.
- On `66c9e9fe3`, [Server Runtime And SQLite](https://github.com/kzahel/yepanywhere/actions/runs/52329322561)
  passed all seven Linux, macOS, and Windows jobs. [Main CI](https://github.com/kzahel/yepanywhere/actions/runs/52329322487)
  passed all 22 jobs after rerunning two transient failures (`unit-tests`
  teardown race and a runner-capacity cancellation on `provider-host-native
  (macos-latest)`), and [Hosted Latest](https://github.com/kzahel/yepanywhere/actions/runs/52337001282)
  deployed `66c9e9fe3` to `latest.yepanywhere.com`.
- Pushing all five release tags in a single `git push` triggered GitHub's
  >3-tag workflow suppression; recreating each tag individually triggered all
  five release workflows on `66c9e9fe3`.
- [Desktop CI](https://github.com/kzahel/yepanywhere/actions/runs/52330420073)
  built and signed Intel macOS and Windows x64 on attempt 1, while GitHub's
  `macos-26` arm64 pool cancelled Apple Silicon before runner acquisition on
  attempts 1–3. Attempt 4 acquired a `macos-26` runner, completed Apple Silicon
  signing and notarization, verified all nine assets and `minisign` updater
  signatures in `finalize-release`, and published `desktop-v0.18.0`.
- [Android App CI](https://github.com/kzahel/yepanywhere/actions/runs/52330446468)
  passed build, lint, APK inspection, and full Android 35 emulator WebView +
  direct/relay/100 MiB instrumentation on attempt 1, signed the exact tested
  bundle, and submitted `0.1.6` (`77801`) to Google Play production at 100%
  rollout.
- [iOS App CI](https://github.com/kzahel/yepanywhere/actions/runs/52330460923)
  passed Rust, live route, bridge/reconnection, and iPhone simulator tests,
  archived and cloud-signed `0.1.1` (`225.1`), confirmed Apple processing and
  Internal group membership, synced the listing and screenshots, carried App
  Review details forward, and submitted `0.1.1` for App Store review with
  automatic release after approval (`AFTER_APPROVAL`).
- Physical-device typing measurements, fresh desktop installer upgrades on
  macOS/Windows VMs, and store review approvals remain separate post-submission
  milestones.

## Delivery

| Channel | Source | Workflow or receipt | Delivery |
| --- | --- | --- | --- |
| npm `0.16.0` | `66c9e9fe3` | [npm workflow](https://github.com/kzahel/yepanywhere/actions/runs/52330348124) · [GitHub release](https://github.com/kzahel/yepanywhere/releases/tag/v0.16.0) | Published to `latest` on Dec 28 with OIDC provenance (`shasum: 999778cc5397e0769ad54b1679790cb11528f014`, Sigstore log `4615115497`). Updated package description live on registry |
| Hosted Latest | `66c9e9fe3` | [Automated deploy](https://github.com/kzahel/yepanywhere/actions/runs/52337001282) | Live manifest on `latest.yepanywhere.com` verified at `66c9e9fe3` |
| Desktop Stable `0.18.0` | `66c9e9fe3` | [Desktop workflow](https://github.com/kzahel/yepanywhere/actions/runs/52330420073) · [GitHub release](https://github.com/kzahel/yepanywhere/releases/tag/desktop-v0.18.0) | Published with bundled `0.16.0` server, overtaking `0.17.x` Latest. All nine assets, updater signatures, and public installer/feed routes verified |
| Chrome extension `0.1.8` | `66c9e9fe3` | [Extension workflow](https://github.com/kzahel/yepanywhere/actions/runs/52330432149) · [GitHub release](https://github.com/kzahel/yepanywhere/releases/tag/extension-v0.1.8) | Submitted to Chrome Web Store (`PENDING_REVIEW`, ZIP SHA-256 `0d33d5d2e69ce6f6c523bc435ff82a897e65b28d8016c45b4f1c19894e75e2e0`; `0.1.7` remains public until approved) |
| Android production `0.1.6` (`77801`) | `66c9e9fe3` | [Android workflow](https://github.com/kzahel/yepanywhere/actions/runs/52330446468) | Submitted to Google Play production at 100% rollout (`status: submitted`, signed AAB SHA-256 `9e3123117d57a6dd7e12472f9cc6319a65fe44ffea80571b978d140ba23d87e8`; listing text and graphics unchanged; `0.1.5` live until approved) |
| iOS App Store `0.1.1` (`225.1`) | `66c9e9fe3` | [iOS workflow](https://github.com/kzahel/yepanywhere/actions/runs/52330460923) | Submitted to Apple App Store review (`AFTER_APPROVAL`, build ID `09197857-6dff-4cd0-b23d-a19d18439231`, submission `d1e62475-c286-47ad-8012-29fe3efd8285`; `0.1.0` live since Dec 7) |
| Device Bridge `0.2.3` | `ef94bd501` | [GitHub release](https://github.com/kzahel/yepanywhere/releases/tag/bridge-v0.2.3) | Unchanged (zero bridge/APK changes since `bridge-v0.2.3`) |
| Stable web `site-v1.21.0` | `main` (post-release marketing commit) | Deployed via `site-v1.21.0` tag | Removes pre-release `0.15.2 / source` qualifiers, promotes live iOS App Store listing, and fixes mobile docs image overflow |
