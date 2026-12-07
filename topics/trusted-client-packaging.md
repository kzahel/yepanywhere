# Trusted Client Packaging
> Trusted client packaging pins YA client code delivery through signed or local
> app installs so Remote Access credentials and cached session keys do not
> depend on live hosted JavaScript.

Topic: trusted-client-packaging

## Problem

Normal Remote Access can be zero-trust with respect to the relay only when the
entry client code is trusted. A hosted client such as `ya.graehl.org` is a
convenient bookmark/PWA entry point, but a compromise of that hosted JavaScript
can steal a password or cached resume secret before the SRP and encrypted relay
transport protections matter.

Trusted client packaging is the candidate answer for the stronger threat model:
the relay may be compromised, and the live hosted web origin may later be
compromised, but the user has already installed or pinned a trusted client.

## Candidate Shapes

- A packaged Android app serves bundled YA client assets from the app itself
  and only needs WebSocket connectivity to the configured relay.
- A Chrome-friendly local-client setup serves pinned client files from a stable
  local or extension origin rather than from a mutable hosted origin.
- A signed-update flow downloads replacement client assets only after verifying
  a manifest and artifact hashes under pinned graehl/kzahel signing keys.
- A first-run native flow uses full SRP with the Remote Access password; later
  native reconnects use the Keystore-protected resume credential without
  asking a hosted page for the password again. The bundled web client normally
  consumes that authenticated native connection without receiving the
  credential.

The mobile ownership decision is recorded separately in
[`mobile-server-pairing.md`](mobile-server-pairing.md): native Compose and
background operation use a native secure connection core, while the bundled
full web client acquires an isolated logical lease on the same core.
The accepted shared Rust/iOS direction and unchanged-server compatibility
contract are owned by that topic's
[iOS and shared Rust section](mobile-server-pairing.md#ios-and-shared-rust-direction).

## Current Mobile Packaging Checkpoint

The first-class Android application has two explicit asset channels. Local
debug and ordinary production builds bundle the current checkout's client
assets through Android's HTTPS app-assets origin; a separate hosted-`latest`
release channel loads a fixed YA HTTPS origin; it is built and verified but
not published to Play. Neither channel accepts an arbitrary runtime UI URL. Its native host
is exact-origin and main-frame bound and exposes only declared high-level
methods. The small control-plane methods are `host.describe`,
`notifications.status`, and the explicitly user-triggered
`notifications.requestPermission` and `notifications.manage`, which opens the
native Servers screen; no method exports native credentials.

The signed Android package also owns one platform-native launcher identity:
YA's white Y over the established green gradient. Android 8 and later receive
separate full-bleed background, foreground Y, and monochrome Y layers so each
launcher can apply its own circle, squircle, themed tint, and motion effects.
The artwork does not bake in a rounded tile, bevel, border, or shadow. Because
the app's minimum SDK is 24, only Android 7 and 7.1 use density-specific legacy
PNGs; those fallbacks precompose the same Y over a green circle. Google Play's
512-pixel listing icon remains a separate full-bleed artifact rather than a
launcher resource.

The selected foreground is the bundled full web UI, with native login and host
management. A duplicate native dashboard or Conversation renderer is not a
release prerequisite. Hosted-latest retains independent web authentication and
never receives the privileged bundled native transport.

Android host management exposes the publisher privacy policy at
`https://graehlarts.com/privacy.html#yepanywhere` before pairing or login,
using the platform's external URI handler. This link carries no saved
host credentials and does not change the bundled client origin.

Bundled app-assets JavaScript is trusted application code: it is shipped under
the APK signature, is isolated in the app WebView, and does not load ordinary
browser extensions. It may legitimately read and modify YA application data.
The native host still remains exact-origin and method-scoped as inexpensive
defense in depth.

The bundled client normally uses a native data-plane adapter so an already
authenticated Android user enters the complete application without a second
web login. The adapter exposes high-level
source operations over a bounded exact-origin channel; Kotlin keeps SRP and
resume material private and arbitrates concurrent Compose, foreground-service,
and WebView leases. Binary uploads remain chunked and flow-controlled rather
than copied into one bridge message.

Still unresolved are the stable public asset update/signing policy and the
remaining storage/rotation acceptance across release-device builds. An
independently authenticated
WebView remains a possible future performance or isolation mode, but it uses
normal explicit SRP and its own browser-scoped resume session. The baseline
does not mint or hand off a child credential. Native installation and
push-management secrets remain app-private and are not web credentials.

## Android Production Delivery

Google Play distribution is production-only. Internal and Open testing are
not release channels: the internal track is paused, Open testing is paused
once production is live, and CI never publishes to a testing track.

An `android-vX.Y.Z` tag on a commit already on main releases version `X.Y.Z`.
The tag run passes the same build, lint, package-inspection and WebView
instrumentation gates as every Android run, builds the bundled Release AAB with
version name `X.Y.Z`, signs that run's exact artifact with the existing upload
key, and commits one Play edit to the `production` track: a `completed` release
(a 100% rollout) sent for review with `changesNotSentForReview=false`. Managed
publishing is off, so Google publishes it as soon as review approves it.
Pushes, nightly runs, pull requests, forks, manual dispatches and a tag on a
commit outside main or not of the form `X.Y.Z` cannot publish; the repository
switch `ANDROID_PLAY_PUBLISH_ENABLED` must also be on. The hosted-latest flavor
is verified separately and is not the uploaded package.

Version codes are `10000 + run_number * 100 + run_attempt`, computed once by
the verification job, so they advance for every run without a source bump
(attempts must remain below 100). Rerunning only the publish job reuses that
attempt's verified candidate and code. Non-release runs are named
`0.0.0-ci.<run>.<attempt>` and are never uploaded. Local fixed-version builds
retain their checked-in version; a local manual upload must choose a code above
every Play release.

The same edit carries the store presence from the repository:

- `en-US` title, short description and full description from
  `docs/distribution/mobile/listing.en-US.txt`, written only for fields that
  differ from Play;
- the icon (`packages/android/artwork/play-store-icon.png`), feature graphic
  (`docs/distribution/mobile/feature-graphic.png`) and phone screenshots
  (`docs/distribution/mobile/android-screenshots/*.png`, in file-name order).
  Play reports the SHA-256 of the stored bytes; an image type is replaced only
  when its ordered hashes differ, and each upload must come back with the local
  hash. Files are checked as PNGs of Play's accepted size and count before the
  edit is opened;
- release notes from `packages/android/RELEASE_NOTES.txt` (at most 500
  characters).

Countries are not part of the edit. Production targets 177 countries and
regions with France excluded, matching the former Open testing track, and is
changed only in Play Console.

Publication refuses rather than guesses: a newer version code on any track, a
production release already named `X.Y.Z`, a bundle or image whose Play hash
differs from the signed candidate, an invalid listing or graphic, or a rejected
validation or commit abandons the edit with nothing committed. There is no
fallback to a draft or another track. A retried publish job that finds its own
code on production with identical bytes reports `already_committed` without a
new edit. Google controls review and availability; the receipt confirms only
that Play accepted the submission.

Publishing uses short-lived GitHub OIDC credentials for a dedicated Play
publisher; this is a deployment principal, separate from YA owner/user/device
principals and application transport credentials. Federation admits only
`android-v*` tag refs of this workflow in the `android-internal` environment
(a historical name kept to avoid credential churn), and the environment admits
only those tags. The Google grant is limited to this app: view, release to
production and testing tracks, and manage store presence. Tester lists,
countries, financial data and account administration are not granted. The
workflow retains the signed AAB and a receipt with source SHA, version name and
code, bundle SHA-256, track, the listing and per-image-type sync result, and
the submission status. Setup and current store state are in
[mobile store preparation](../docs/distribution/mobile/README.md#android-production-release).

## Selected iOS Packaging Direction

The iOS shell bundles the same full React application in the signed app and
loads it in WKWebView. SwiftUI owns login and host management; the shared Rust
core owns authenticated transport, and Keychain protects persisted resume
credentials. The bridge grants only bounded, source-scoped operations to the
owning bundled main-frame document. Passwords, resume keys and transport keys
never enter JavaScript. Navigation or document destruction invalidates its
handles and releases its native leases.

The consumer application is implemented in `packages/ios`, with shared native
transport in `packages/mobile-core`. The iOS 17+ shell uses a bundled
`yepapp://bundle` origin and a separate persistent WKWebsiteDataStore per
native profile. No developer server or hosted login is part of this path.
Full replacement navigation and renderer loss invalidate the document handle.
Asset path traversal and foreign/stale document messages are rejected.

The privileged document forbids embedded frames. Its additional CSP is inserted
before bundled scripts and fails closed if the entry HTML cannot be recognized.
This policy excludes executing same-origin children that could proxy through
parent functions; `isMainFrame` alone is not asserted to distinguish such calls.
HTML previews run in a separate nonpersistent WebView without the app bridge.
Its local resource handler reads sibling files through a single server-issued
artifact grant. Closing the sheet cancels its readers and releases the grant.
Blob exports use WKDownload and the system share sheet. The existing native source adapter's speech/device-stream
unsupported fallbacks also remain in effect.

Simulator acceptance covers the shipped React UI, source requests and events,
chunked responses, upload-consumption acknowledgement, Blob media metadata,
Keychain persistence/failure paths, native continuity proofs, real sequential
keyboard input with concurrent updates, saved routes/drafts across suspension
and relaunch, and native Switch Host. The Apple device target links separately;
physical-device, signing and notification delivery remain release acceptance.
Reproducible commands and packaging limits live in
[the iOS README](../packages/ios/README.md).

## iOS App Store Delivery

An `ios-vX.Y.Z` tag on a commit already on main releases version `X.Y.Z`.
The tag run passes every iOS verification gate, archives that source with
`X.Y.Z` as its marketing version, cloud-signs it and exports it without the
TestFlight internal-only restriction, and waits for Apple's processing and the
Internal group exactly as a TestFlight delivery does. It then moves the single
editable App Store version to `X.Y.Z` (or creates it after a released version),
attaches that exact build, applies the repository listing and screenshots, and
submits it for review. An approved version releases automatically. A manual
main dispatch with `app_store_version` performs the same preparation without
submitting it, for maintainer review in App Store Connect. A tag on a commit
outside main, a malformed version, an already submitted or released version, an
unprocessed build or a failed gate stops the release before submission.
There is no internal-only TestFlight delivery: every upload is an App Store
candidate, and the Internal group check only confirms Apple finished
processing it.

The listing comes from `docs/distribution/mobile/`: the shared English listing,
App Review notes and the screenshots committed under `ios-screenshots/`, one
directory per App Store display class with exact pixel dimensions checked
before upload. Re-syncing identical screenshots changes nothing. What's New
comes from `packages/ios/RELEASE_NOTES.txt` and is omitted for the app's first
version, which Apple does not accept it for. App Review contact and demo-login
details are entered once in App Store Connect and carried to each new version;
they never enter the repository or CI configuration.

Store screenshots are captured on owned simulators from the actual app signed
into the fictional marketing workspace, never real hosts. `run.mjs screenshots`
captures each display class and refuses captures of the wrong size; the iOS
App Store Listing workflow can capture them in CI as an artifact for review
and upload committed listing changes between releases.

## Chrome Extension Client

The experimental Chrome extension (id `dgeameddpnggdeenoekpiaacfghdodch`,
[plan 151](../docs/tactical/151-chrome-extension-client.md)) serves the full
remote client from its own origin and adds a side panel. Other extensions
cannot inject into or debug its pages, and its storage belongs to it alone.

- **Permissions.** Installed with `sidePanel`, `storage`, `activeTab` and
  `contextMenus` only, none of which shows an install warning. Host access
  is optional and granted per site by the user from the side panel or
  Settings → Browser extension; there are no content scripts, no `tabs`
  permission and no `externally_connectable` entry.
- **Site access invitation.** When the current site's access is missing, the
  side panel shows a compact, neutral **Allow scanning this page** disclosure
  above its content, even without a recognized issue, a toolbar click, or a
  connected host. It starts collapsed; the explanatory text, illustration and
  any site permission button appear only after expansion. The disclosure can
  be collapsed again, starts collapsed on another tab or site, and stays expanded
  when a toolbar click reveals the same tab's address. Expanding it does not
  request permission or scan a page. When Chrome hides the address, the invitation
  shows an illustration of Chrome's
  address bar with the green Yep Anywhere icon highlighted, and two steps:
  click that browser toolbar icon, then allow the named site in the panel and
  approve Chrome's permission prompt. If the icon is hidden, instructions point
  to the puzzle-piece Extensions menu and its Yep Anywhere entry. This state
  offers no permission button and does not call `addHostAccessRequest`: that
  API can succeed without displaying Chrome's separately gated approval UI.
  Once the toolbar click makes the HTTP(S) address readable, the same panel
  replaces the instructions with **Allow {site}…**, requesting that exact origin
  directly from the button's gesture. This is persistent per-site access, not
  a one-page scan. Granting access removes the invitation; revocation restores
  it. Denial or failure leaves it retryable and explains what happened. Known
  internal/extension pages do not offer access; an unreadable restricted page
  can show the generic instructions until its address becomes known.
  Nothing reads page contents, requests broad `tabs` permission, grants YA
  server authority, or changes the automatic-lookup setting. This always-visible
  invitation was explicitly authorized by the maintainer on 2026-10-16.
- **Credentials.** Saved hosts and resume sessions stay in the extension
  origin's `localStorage` under the existing compare-and-set rules. Extension
  pages mirror that record into `chrome.storage.local` after each write, for
  the background worker only; the worker reads it, resumes the saved session
  on demand, and never writes a credential. Saved logins never enter
  `chrome.storage.sync`.
- **Contexts.** The app tab, the side panel and the background worker each
  connect to a host when they need it and close idle connections; nothing
  keeps a persistent background page or offscreen document.
- **Side panel.** Opens from the toolbar button. On a GitHub issue/PR or Jira
  page it lists, across the active hosts, the sessions that mention that item
  by exact identity. On a session page, in the extension's own app tab or in
  the hosted app on `yepanywhere.com` and its subdomains, it lists that
  session's issues and PRs from the active host whose relay username the
  route names, and says so when no active host matches; opening one opens
  the tracker page in a new tab. The app tab publishes its route to
  `chrome.storage.session` for this, since the panel cannot read its
  address, and withdraws it when the page goes away. A page context with
  nothing to list shrinks to one line. Below it, on every page, the panel
  lists sessions needing input, running, held by background work, and
  recent, unless the session-list setting narrows that to recent or turns
  it off. These are the [Inbox](inbox.md#server-tiering) sections, split
  as the Inbox page splits them; a running session waiting on work or held
  by background work names that work as the Inbox row does instead of
  showing Thinking. One `/inbox` request per host serves both the groups
  and the live state of an issue's sessions. The panel reloads when its
  inputs change, on Refresh, when it becomes visible, and every 30 seconds
  while visible; a new page clears only the page context, so the groups
  stay on screen while they reload. A "Look up a link" field takes a pasted
  issue, PR, Jira or Slack link and looks it up at once (typed text on
  Enter), in place of the tab until "Back to this tab"; that explicit lookup
  ignores the allowlist. On a Slack web client page
  (`app.slack.com/client/<team>/<channel>`), whose address never names the
  open thread, the panel lists that channel's threads that sessions mention,
  matched by channel ID, and a selected thread shows its sessions. Each
  group collapses
  from its heading, and collapsed groups stay collapsed across panel opens
  (extension-origin `localStorage`). The top of the panel always has a
  "+ New session" button, which opens the default host's new-session page
  in a dedicated popup window. On an issue or PR page it also has "+ New
  session about this", which opens the same window with the item's address
  already in the composer and, for GitHub, the project whose name matches
  the repository selected. There is at most one such window: the buttons
  bring it forward and show their new-session page in it in place (a plain
  "+ New session" leaves a new-session page it already shows alone), and
  opening sessions or the app from the panel never navigates it. It saves
  its own size and place, opens narrower than the desktop layout so the app
  shows no sidebar, and Ctrl/⌘-click opens an ordinary app page instead.
  A session page is looked up whenever its address is readable, regardless
  of the issue allowlist. A toolbar click makes the clicked page readable
  once (`activeTab`) and authorizes looking up that address only, ending
  when the tab moves to another address even without a page load;
  automatic lookup and the per-tab badge count need granted site access and
  respect the optional allowlist of repositories, Jira projects and Slack
  channels (`slack:<channel>`, `slack:*`), and wait for the saved settings
  before sending anything. Opening a session
  navigates the existing YA tab in place, or opens one.
- **Opening the app.** The side panel header has an "Open Yep Anywhere"
  button, and the toolbar button's right-click menu has "Open Yep
  Anywhere" and "Open Yep Anywhere in a popup window". "Open Yep Anywhere"
  brings the most recently used YA tab or popup forward without
  navigating it, or opens a new app page. The popup item always opens a
  new popup window. When the toolbar button is set to open the app, the
  menu also offers "Open the side panel", which reads the clicked page
  once as a toolbar click does. Menu items appear only on the toolbar
  button, never on web pages.
- **Popup window.** With Settings → Browser extension → "Open Yep Anywhere
  as" set to a popup window, every new YA page the toolbar button or the
  side panel opens is a Chrome popup window (no tabs or address bar) instead
  of a tab. A popup counts as the existing YA tab for later opens. Each
  popup saves its size and place when resized or closed, and the next popup
  opens there, falling back to a default size when Chrome rejects those
  bounds. The default is a browser tab.
- **Settings.** Settings → Browser extension appears only on the extension
  origin and stores its values in `chrome.storage.local`, not on any host.
- **HTML artifacts.** The bundled client uses the isolated managed HTTPS viewer
  when the server advertises `artifact-relay-preview`, preserving explicit
  custom artifact origins and static fallback. Relative images, styles and
  scripts use the existing encrypted source connection and bounded preview
  leases; no additional host permission is required. The content host admits
  the exact store extension origin. Both the host policy and client update
  must be released; the currently published 0.1.4 client predates this path.
- **Known unavailable.** Push notifications, streamed downloads and direct
  (LAN) hosts. The update path is the store
  item; until a signed-update policy exists the store account is the trust
  root.
- **Publication.** The extension has its own three-part store version in
  `packages/browser-extension/package.json`, independent of server versions.
  `scripts/release-extension.sh <version>` bumps it and atomically pushes main
  and the matching `extension-v<version>` tag after a committed changelog entry.
  Tagged main-branch releases build, audit and exercise the exact upload ZIP,
  then submit that artifact for automatic publication after Google's review.
  A dedicated GitHub environment uses Google workload identity federation and
  a publisher-linked service account, without stored keys. This deployment
  principal is separate from YA owner/user/device grants. Trust is restricted
  to this repository, workflow, environment, main and extension release tags.
  Publication checks the pinned store id/public key, clean source revision and
  ZIP checksum. It refuses policy warnings and older versions. A strictly
  newer accepted candidate cancels an older pending or staged submission,
  confirms cancellation, then uploads and submits the replacement. Same-version
  retries recognize an already submitted or published version; an older run
  cannot cancel a newer submission. Publishing jobs are serialized, and store
  status is checked again after cancellation to catch approval races. Failed
  builds leave the previous review intact. Cancellation and replacement are
  separate API operations: an upload/submission failure after cancellation
  leaves the old candidate out of review until recovery. The installed public
  version remains available. Cancellation is attempted once per run; status
  polling is bounded, and Google's publisher-wide cancellation quota applies.
  A GitHub release retains the ZIP, checksum, source record
  and store receipt after submission, without claiming review has completed.
  Manual `package` dispatch only builds artifacts; `check` on main performs
  authentication and a read-only store status check. The ZIP preserves the
  public-key-derived id, contains all scripts locally, and requests only the
  permissions listed above. Listing/privacy changes still use the dashboard.
  Store assets, setup and release commands live in
  [store preparation](../docs/distribution/chrome-extension/README.md).

### Chrome extension development build

`pnpm dev --extension` owns a separate, opt-in extension watcher; standalone
`pnpm --filter @yep-anywhere/browser-extension dev` uses the same coordinator.
Both write `packages/browser-extension/dist-dev`, never the release `dist`.
The manifest uses the existing public key/id and permissions, with the name
**Yep Anywhere (Dev)**. Consequently dev and store builds of that id cannot be
installed alongside one another in one Chrome profile; use a separate browser
profile when keeping the store installation. No YA server capability is needed:
the build signal is a packaged file and all controls are extension-local.

The coordinator serializes and debounces builds, bounds recursive watches to
fixed source roots (at most 2,048 directories before acquisition), coalesces
edits during a build, and publishes only completed generations. A PID/nonce
lock excludes another owner of the same output. Shutdown releases watches,
stops the active compiler and removes its own lock. Temporary builds and the
lock live under ignored `node_modules/.cache/ya-extension-dev`.

Successful publication copies dependency assets before entrypoints and writes
`dev-build.json` last via rename. Compile failures leave the prior build.
Hashed assets retain the current and previous successful generations; a panel
left open across further builds may need a refresh before loading old lazy
chunks. The signal records a unique generation, build time, canonical manifest
and worker fingerprint; it has no credentials or server data.

Only development side panels show the footer. While visible, they check their
own packaged signal every 1.5 seconds with no overlapping fetches; hiding or
unmounting tears polling down. **Reload extension** is always available, even
when no update is detected or build metadata is unavailable; it calls
`runtime.reload()` to reload the whole extension, including its worker and
manifest. A separate **Reload panel** / **Update panel** control refreshes only
the page, keeping Chrome's native side panel open. When a detected update
requires a worker or manifest reload, only the full reload action is offered
and highlighted. Controls wrap at narrow widths. A one-shot, 30-second window
snapshot in extension-local storage preserves up to 256 open extension tabs:
their exact URLs (including session ids, query and fragment), order, active and
pinned state, and normal/popup window placement. `runtime.getContexts` reads
only this extension's own top-level pages, without `tabs` permission. Chrome
closes these pages on a full reload; the replacement worker waits for service
worker activation before recreating them, so deep session URLs can load through
its navigation handler without a manual page to wake it. Popup tabs reset by
Chrome to New Tab are returned to their saved URL in place. A surviving tab with
a readable unrelated URL is left alone. New-session popups retain their dedicated role.
The snapshot is consumed before opening anything and ignored when older than
30 seconds or future-dated, so later starts cannot duplicate or resurrect it.
Sign-in URL credentials are stripped; draft text, logins and sidebar groups
continue using their existing storage rather than being copied into this
snapshot. Transient menus and cursor/selection state are not snapshotted.
The worker also attempts to reopen the panels in their prior windows. Chrome
can reject this without a fresh user gesture; the next toolbar click then opens
the panel even when the usual action is Open app. No extra
permission, local HTTP build endpoint, auto reload or service-worker keepalive
is introduced. Production builds omit the signal, controls and worker hooks.

## Deferred Verification Setup

A useful host-local regression gate would run a separate YA checkout or built
artifact, not the in-tree hot-reload instance, with its own data directory,
ports, and fixed relay reservation name. A script could refresh that isolated
server, load credentials from an operator-private file, register it with the
relay, serve the candidate remote client, and then run the same browser path a
GitHub Pages publish would expose. That would test the actual hosted-client +
relay + YA-server shape before pushing Pages changes, while keeping private
relay credentials out of the public repo.

## Security Requirements

- A pinned value must be a verification key, key commitment, or server-auth
  proof input. It must not be a bearer token that an impostor server can simply
  accept.
- The client must authenticate the YA server, not merely the relay username.
  Full SRP already gives the client a server proof; session resume must also
  require an encrypted server proof bound to fresh client/server nonces before
  the client enters authenticated state.
- Cached resume material is secret bearer-equivalent material, not public-key
  material. Store it in the narrowest available app/origin scope and make it
  revocable from the YA server.
- The relay remains transport-only for authenticated Remote Access. It may see
  pairing metadata, timing, sizes, and public-share plaintext, but it must not
  receive Remote Access passwords or application plaintext.
- Public read-only shares remain a separate plaintext-to-relay design until YA
  grows share-specific end-to-end encryption.

## Current Remote Access Boundary

Protocol 3 resume uses a client nonce in `srp_resume_init`, the server's
one-time resume challenge as the transport nonce, and a `serverProof` encrypted
under the stored base session key. A relay-controlled impostor server can still
ask the client for a resume proof, but it cannot produce the server proof unless
it also has the stored resume key. The proof also carries the server's resume
protocol version; the client pins the highest authenticated protocol version it
has seen in local storage and rejects later resumes that prove a lower version.

That closes the compromised-relay false-server path after first trusted login.
It does not protect the password or cached resume key from malicious JavaScript
served by the trusted web origin itself. Avoiding that stronger hosted-client
threat requires signed or locally served client packaging.

## Open Questions

- How are permanent bundled web assets updated and verified without making
  live hosted JavaScript the credential trust root or waiting indefinitely for
  fixes behind app-store review?
- Do representative full-web workloads ever justify an independently
  authenticated bundled-WebView mode despite the duplicate login and extra
  server session?
- Should graehl and kzahel use independent signing keys, a threshold policy, or
  a primary/backup-key policy with explicit rotation?
- What is the minimum browser storage model that keeps local-file or
  extension-served YA ergonomic while preserving WebSocket, clipboard, and
  service-worker behavior?
- Should first full SRP also pin a server-auth public-key commitment, so future
  first-login-like flows can detect an impostor before revealing any password
  proof material?
