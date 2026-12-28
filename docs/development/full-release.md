# Full release runbook

Use this runbook to publish or submit a new version on each established delivery
channel.

## Scope and release order

A full release covers npm, the stable hosted web client and website, Desktop
Stable for macOS and Windows, the Chrome extension, the Android companion on
Google Play production, the iOS companion on the App Store, and Device Bridge.
Review separately operated services when a release depends on deploying them.
Hosted and Desktop Latest have their own automatic workflows. The experimental
Android Host has separate qualification.

1. Check the actual remote `main`, public release versions, store tracks and
   release workflows. Use `gh-personal` for the personal repository and confirm
   the GitHub account before writes. Check both Git identities before commits.
   Use a clean checkout for publication helpers. Keep the draft and unrelated
   edits in the working checkout if a separate release worktree is needed.
2. Restore green `main` CI. Read failing job logs, fix the cause, and track the
   replacement run. Review runtime/SQLite, native providers, and the platform
   checks relevant to each artifact. A channel can cut from a later qualified
   `main` commit if a fix lands during rollout. Record the exact revision and
   evidence per channel.
3. Prepare changelogs and version metadata per product. Compare each channel
   against its own published source. Check the highest published Desktop Latest
   version again before selecting Stable. Review website distribution copy,
   client translation status, and the capability release-date inventory.
4. Run the channel's qualification and publication workflow below. Verify
   installed npm startup and resume, and smoke new clients with the new server
   and supported older servers over the normal connection paths. Check native
   installs and upgrades on supported devices. Preserve any qualification gaps
   and record the observed scope of each result.
5. Confirm delivery where users receive the artifact. Record version, Git SHA,
   workflow, artifact identity or receipt, and delivery status. Track store
   processing, review, and track promotion as separate milestones. Update the
   roadmap and relevant distribution docs, and record the actual npm release
   date in [`capability-releases.json`](../../scripts/capability-releases.json).

For recovery, check the registry, deployment, or store before retrying a job
that may already have delivered an artifact. Resume from its existing receipt
or documented retry path. When a new commit needs a tag, preserve any tags
already pushed and cut a new version for that channel. Keep successful cuts in
the release record.

If Android fails before upload, rerun the full workflow so the next attempt
builds and tests the bundle with its new attempt-specific version code. If the
publish job fails after it may have committed, check Play's Publishing overview,
then rerun only that job: it reuses the verified candidate and recognizes its
own committed release. For TestFlight, retry an Apple processing or group check separately
once the upload job has succeeded. If GitHub cancels a Desktop matrix job
before it gets a runner, let the remaining jobs finish and rerun failed jobs.
The retry reuses the signed assets already attached to the draft release.
If Intel alone still cannot acquire a runner, wait for the tagged run to end,
then dispatch Desktop CI on `main` with `resume_intel_tag=desktop-v<version>`.
The native Intel job builds the exact tagged source, adds the missing assets
to the matching draft and runs the normal release finalizer.

| Channel | Release and proof of delivery |
| --- | --- |
| npm | Push `v<version>` for the changelog entry. Verify trusted publication of the exact accepted tarball, `npm` dist-tag, and GitHub release. [npm release](releasing.md#releasing-to-npm) |
| Stable web | Push `site-v<version>`. Check the Pages deployment and live `/remote` login, relay reconnect and asset loading. [Website release](../../site/RELEASING.md) |
| Desktop Stable | Push `desktop-v<version>` with matching version metadata and changelog. Verify all three signed downloads, Stable updater feeds and an installed upgrade. [Desktop QA](../testing/desktop-release-qa-log.md) |
| Android companion | Update `packages/android/RELEASE_NOTES.txt`, then push `android-v<version>`. Check the receipt's source SHA, signed bundle SHA-256 and listing sync result, then Play review and the live production version. Verify an installed update. [Android release](../distribution/mobile/README.md#android-production-release) |
| iOS companion | Update `packages/ios/RELEASE_NOTES.txt`, then push `ios-v<version>`. Check the signed IPA receipt, Apple processing and the App Store review submission, then the released version. [iOS release](../distribution/mobile/README.md#ios-app-store-release) |
| Chrome extension | Verify store identity and the manual `package` acceptance, then push `extension-v<version>` with matching metadata. Check exact ZIP submission and verify the published store version after review. [Chrome Web Store](../distribution/chrome-extension/README.md) |
| Device Bridge | Push `bridge-v<version>` after the bridge and APK pass qualification. Verify the binaries for all supported platforms, the Android device-server APK, and checksums. [Bridge workflow](../../.github/workflows/bridge-ci.yml) |

## Release records

- [December 28, 2026 full release](../testing/full-release-2026-12-28.md)
- [December 4, 2026 full release](../testing/full-release-2026-12-04.md)
