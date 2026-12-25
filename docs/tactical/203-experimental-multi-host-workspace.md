# Plan 203 — Experimental Multi-Host Workspace (Remote Client)

Status: **implemented, awaiting review** (2026-12-06; Slices 1–4).

Related:
- [Client source-runtime topology](../../topics/client-source-runtime-topology.md)
- [Relay client multiplexing](../../topics/relay-client-mux.md)
- [Host identity marker](../../topics/host-identity.md)
- [Vanilla defaults](../../topics/vanilla-defaults.md)
- [UI design and shared controls](../../topics/ui-design.md)
- [UI testing](../../topics/ui-testing.md)
- [Multi-host monitor and coexistence harness](066-multi-host-monitor-coexistence-harness.md)

## Goal

Let a remote-client user supervise sessions across multiple saved relay hosts in
one browser tab without juggling separate tabs or reconnecting on every host
switch, while keeping the entire feature **client-only** (zero server or relay
changes) and **strictly opt-in / default-off**.

Core UX:
- **Merged Inbox (`/-/inbox`):** combines inbox tiers (`Needs Attention`,
  `Active`, `Background`, `Recent Activity`, `Unread 8h/24h`) across checked
  hosts, displays each host's server-owned `hostIdentity.icon` emoji marker
  (falling back to host display name / monogram when unset), supports host
  filter chips, and opens any session over its already-warm connection.
- **Active Hosts toggle dialog:** replaces single-host "Switch Host" in the
  sidebar when enabled. Lets users check/uncheck which saved hosts stay active,
  shows mux slot usage (`N / 5` on one `/mux` socket; overflow falls back to
  extra `/ws` sockets), retries offline hosts, offers Sign in for expired
  sessions, and links to `/login` (`Add / Manage Hosts`).
- **Host selector dropdown on host-scoped pages:** `All Sessions`, `Projects`,
  `Settings`, and `New Session` stay at their canonical per-host URLs
  (`/-/relay/:relayUsername/...`) and gain a host dropdown that switches
  `:relayUsername` in-place using the already-warm runtime. On `New Session`,
  the host selector sits before the project selector, preserves unsent draft
  text across host switches, and pre-selects the filtered host when launched
  from Inbox.

## Non-Goals (this series)

- No server, relay, or wire-protocol changes (works against existing v0.8.0+
  servers and both mux-capable and legacy relays).
- No native Android/iOS WebView bridge protocol expansion yet (mobile keeps its
  single-source `NativeConnectionProvider` until a follow-up bridge slice
  exposes multi-profile leases).
- No merged cross-host `All Sessions` or `Projects` collections; those stay
  cleanly scoped per host with a dropdown.
- No client-invented or offline-cached host icons; `hostIdentity.icon` remains
  server-owned metadata learned while connected ([host-identity.md](../../topics/host-identity.md)).
- Do not remove `/-/monitor` or regress single-host behavior when the opt-in
  setting is off.

## Key Architectural Invariants

1. **Zero overhead when off:** `UI_KEYS.multiHostWorkspaceEnabled` defaults to
   `false`. When disabled (or in local/native mode), `MultiHostWorkspaceProvider`
   opens zero sockets, registers zero background subscriptions, and renders the
   existing single-host UI unchanged.
2. **Warm runtime ownership:** When enabled, `MultiHostWorkspaceProvider` sits
   above both `/-/inbox` and `/-/relay/:relayUsername/*`, owns one
   `RelayMuxSocketPool` and one `YaSourceRuntime` lease per checked relay host,
   and keeps each checked host's activity stream, `/inbox`, and host identity
   settings warm.
3. **Borrow, don't tear down:** `RelayConnectionGate` checks the workspace pool
   for an already-connected host before calling `connectViaRelay`. Borrowed
   connections are released back to the pool on route leave instead of calling
   `disconnect()` / closing the socket.
4. **Source isolation:** Every merged inbox row, recent session entry, and
   selection key includes `sourceKey` / `hostId` so colliding `projectId` and
   `sessionId` values across hosts never alias or overwrite each other.
5. **Independent failures:** One offline, slow, or `sign-in-required` host never
   signs out, blocks, or redirects healthy peer hosts.
6. **File-budget & UI-control discipline:**
   - `NewSessionForm.tsx` (2,661 lines) may grow only to 2,700
     (`pnpm source:budgets --list`), and `Sidebar.tsx` must stay under
     the 1,500-line threshold. Place new multi-host
     UI in domain-named modules (`MultiHostSidebarControl.tsx`,
     `ActiveHostsDialog.tsx`, `HostScopeDropdown.tsx`, etc.) with minimal
     wiring; extract cohesive helpers first if a hub needs lines.
   - Use shared UI controls (`Button`, `Menu`, `Dialog`, `Checkbox`, `Badge`,
     `Switch`) and CSS Modules; pass `pnpm lint`, `pnpm format:check`, and
     `pnpm typecheck` cleanly.
   - Preserve <100 ms local sequential typing responsiveness on New Session and
     Session composer.

## Slice Breakdown

### Slice 1 — Opt-in preference + Persistent Multi-Host Pool
Status: implemented 2026-12-06 (awaiting review). The observable contract is
in [client-source-runtime-topology.md](../../topics/client-source-runtime-topology.md#experimental-multi-host-workspace-contract).
Routes borrow pooled leases (`MultiHostWorkspaceController.acquireHostConnection`)
from both auto-resume and `RelayConnectionGate`; a borrowed host that is
unchecked or disabled closes when its route releases it. Review follow-ups
(2026-12-06): each pooled connection has an abortable lifetime that also
closes late relay reconnect sockets; leases track the saved credential;
route waits are cancellable; typed auth rejections survive retirement;
disabled mode holds only the opt-in subscription; Logout evicts the host;
background Inbox tiers stay live; and idle mux groups close with relay
`circuit_limit` surfaced rather than bypassed.
- Add `UI_KEYS.multiHostWorkspaceEnabled` (default `false`) and
  `UI_KEYS.multiHostWorkspaceHostIds` (checked saved-host IDs, default: saved
  relay hosts with sessions up to 5) in `storageKeys.ts` and a dedicated
  preference hook (`useMultiHostWorkspacePreference.ts`).
- Expose an experimental switch in `DevelopmentSettings.tsx` (remote mode only,
  hidden in local/native mode) with clear description and i18n strings.
- Build `MultiHostWorkspaceController` / `MultiHostWorkspaceContext`:
  - Manages `RelayMuxSocketPool` + per-host `YaSourceRuntime` for enabled relay
    hosts.
  - Tracks per-host state (`connecting`, `connected`, `offline`,
    `sign-in-required`, error), `hostIdentity.icon` (loaded from `/settings`
    once connected), and live inbox/activity updates via `runtime.summary`.
  - Supports `setHostEnabled(hostId, enabled)`, `retryHost(hostId)`,
    `borrowConnection(hostId)` / `getHostConnection(hostId)`, and full disposal
    when disabled or unmounted.
  - Handles `savedHostsWritten` updates cleanly (e.g. after adding/re-authing a
    host on `/login`).
- Mount `MultiHostWorkspaceProvider` in `RemoteApp` above routes, and teach
  `RemoteConnectionContext` + `RelayConnectionGate` to adopt a warm borrowed
  connection from the pool without disconnecting it when navigating away.
- **Verification:** Focused unit tests covering opt-in-off zero-socket behavior,
  warm borrow/release without closing sockets, per-host failure isolation,
  host toggle on/off disposal, and `hostIdentity.icon` loading.

### Slice 2 — Merged Inbox (`/-/inbox`) + Active Hosts Dialog + Sidebar Wiring
Status: implemented 2026-12-06 (awaiting review; desktop/phone captures not
yet taken). Contract in
[client-source-runtime-topology.md](../../topics/client-source-runtime-topology.md#experimental-multi-host-workspace-contract).
`/-/inbox` borrows the default host's warm connection
(`MultiHostInboxGate`); merged selectors live in `lib/multiHostInbox.ts`.
Slice 3 opens the shared dialog with `openActiveHostsDialog()` and reads the
default host with `selectDefaultWorkspaceHost(hosts, [current,
useLastActiveWorkspaceHostId()])`. Extracting duplicate-title grouping to
`sidebarDuplicateSessions.ts` took `Sidebar.tsx` below the 1,500-line
threshold, retiring its budget entry. Review fixes: the shell binds to the
borrowed source; the gate takes only warm checked leases, fails over on
uncheck, defers generic auto-resume and releases on exit; saved host ids
travel through filters, links and the relay gate; stale `?host=` is
removed; Sign in keeps the host's account and returns to `/-/inbox`;
`All active hosts` Recent retains a bounded per-host feed
(`lib/multiHostWorkspaceRecent.ts`); the host picker opens a warm pooled
host on its relay route instead of dialing it again.
- Add `/-/inbox` route inside `RemoteApp` + `NavigationLayout` (redirecting to
  single-host inbox/login when the experimental flag is off).
- Build `MultiHostInboxPage` and merged inbox selectors:
  - Merges tiers (`Needs Attention`, `Active`, `Background`, `Recent Activity`,
    `Unread 8h`, `Unread 24h`) across connected enabled hosts, keyed by
    `(sourceKey, sessionId)` with stable ordering and live updates.
  - Displays each host's emoji badge (or display-name fallback when unset) on
    rows, host filter chips (`All hosts`, per-host chips, offline count chip),
    and a quick button opening `ActiveHostsDialog`.
  - Clicking a row navigates directly to
    `/-/relay/:relayUsername/projects/:projectId/sessions/:sessionId` over the
    warm connection.
- Build `ActiveHostsDialog` (using shared `Dialog`, `Checkbox`, `Button`,
  `Badge`):
  - Lists saved relay hosts with checkboxes, live status dot/text, Retry button
    for offline hosts, Sign in link for expired hosts, `N / 5 mux slots` note,
    and `Add / Manage Hosts` link to `/login`.
- Build `MultiHostSidebarControl` and wire into `Sidebar` (within its frozen
  line budget):
  - Replaces "Switch Host" when multi-host workspace is enabled with a compact
    active-hosts button showing connected host emojis and socket/offline summary.
  - Points Sidebar `Inbox` to `/-/inbox` with aggregated needs-attention count
    across all connected active hosts.
  - Adds a compact `All active hosts` / `Current host` scope toggle on the
    sidebar Recent list with host emoji indicators on merged rows.
- **Verification:** Unit tests (colliding IDs, tier merges, live updates,
  toggling a host off immediately prunes rows, single-host unchanged when off),
  plus desktop (1000×600) and phone (375×812) visual captures.

### Slice 3 — Host Selector Dropdown on Host-Scoped Pages
Status: implemented 2026-12-06 (awaiting review; desktop/phone captures not
yet taken). Contract in
[client-source-runtime-topology.md](../../topics/client-source-runtime-topology.md#experimental-multi-host-workspace-contract).
`PageHeader`'s `hostScope` prop shows `HostScopeDropdown` (and drops the
duplicate passive marker) only while the workspace is on; the selector keeps
pool-snapshot updates inside itself. New Session's Host row lives in
`NewSessionHostField` above the form (no `NewSessionForm.tsx` change): a
switch carries the unsent text in route state, and
`NewSessionDraftHandoffReceiver`, rendered just before the form, moves it
into the destination's prefill in the commit that mounts the form. Query and
category navigations keep the saved host id (`preservedRelayRouteState`);
the recent project is per host (`useRecentProject`). Review fixes
(2026-12-06): Back/Forward host ids, move-not-copy handoff without stale
replays, per-host recent project, carried All Sessions controls, relay-path
labels, single header marker, and the Host row on New Session's error view. Follow-up
fixes: a bare relay URL entry is stamped with its saved host before a switch,
the destination draft saves before the origin clears, merging dedupes only
equal paragraphs, and a sign-in detour carries page state in session storage.
- Build reusable `HostScopeDropdown` (using shared `Menu` + `Button`) showing
  current host emoji/name, enabled hosts with live status dots (`current` /
  `warm` / `offline`), and a `Choose active hosts…` entry opening
  `ActiveHostsDialog`.
- Wire `HostScopeDropdown` into headers of:
  - `GlobalSessionsPage` (`/-/relay/:relayUsername/sessions`)
  - `ProjectsPage` (`/-/relay/:relayUsername/projects`)
  - `SettingsLayout` (`/-/relay/:relayUsername/settings/:category?`)
- Wire Host selector **before Project** on `NewSessionPage`
  (`/-/relay/:relayUsername/new-session`):
  - Switching host navigates to `/-/relay/:nextHost/new-session` over the warm
    runtime, updates projects/providers/models for that host, and carries any
    unsent prompt text across the host switch.
  - Clicking `+ New Session` from a host-filtered `/-/inbox` defaults to that
    host (otherwise the last active host).
- **Verification:** Unit tests (URL preservation across host switches, New
  Session draft preservation + project/provider refresh, zero regressions when
  opt-in is off), desktop/phone captures, and sequential typing responsiveness.

### Slice 4 — Real-Relay Multi-Host E2E with Synthetic Turns + Polish
Status: implemented 2026-12-06 (awaiting review). Slices 2 and 3 captures are
now taken by this spec. `packages/client/e2e/multi-host-workspace.spec.ts`
runs six cases against three real YA servers behind the real relay in
Chromium (about 50 s locally, including the shared startup). The harness
(`e2e/support/multi-host-relay-harness.ts`) gains `hostIcons` (set through
each server's `PUT /api/settings`), `syntheticTurns`, per-host
`stopHost`/`restartHost`, `startTurn`, and `withholdRelayMuxCapability` for
the legacy relay. Synthetic turns come from a fixture-only server preload
(`e2e/support/multi-host-scenario-preload.ts`) that gives the
`USE_MOCK_SDK` provider prompt-selected approval (the server's real
tool-approval path), held streaming that publishes a `session-updated` on
the server's event bus every 120 ms, and plain-reply turns; no server or
relay code changed. The harness waits for an in-flight restart before
teardown, so a replacement server is never orphaned. Verified:
- Off: `/-/inbox` redirects, Switch Host shows, no host selector. Enabling
  in Settings → Development: a fresh document opens exactly one `/mux`
  socket carrying all three hosts with `💻`, `🖥️`, `🍓`; with
  `client-mux-v1` withheld, three `/ws` sockets and `0 / 5 mux`.
- New Session's Host row precedes Project; 46 sequential native keys on
  alpha (40 ms apart, about 2.3 s) peaked at about 12 ms with every prefix
  retained, focus kept and the same field, while gamma's live updates
  arrived over the relay during the window (18 in one run; the spec
  requires at least one). Switching to beta keeps the text, loads beta's
  project and starts a real session there.
- Alpha's approval (`Needs Attention`, sidebar Inbox badge 1), gamma's
  streaming turn (`Active`) and beta's new session appear live with their
  markers; host chips filter. Opening and approving alpha's session from
  `/-/inbox` and returning opened no further relay socket (1 before, 1
  after), and the row left `Needs Attention`.
- All Sessions and Projects host switches keep canonical relay URLs and
  show only that host's data for the colliding project and session ids,
  with no new relay socket.
- Stopping gamma's server: gamma's row leaves and gamma alone reads Offline
  (chip, banner, Active Hosts) while alpha and beta stay live. A Retry while
  it is down replaces the background reconnect with a fresh dial that fails,
  so nothing redials it once restarted (the tab borrows alpha; a borrowed
  gamma would keep reconnecting and recover); Retry then opens a fresh gamma
  circuit (`mux_open` answered by `mux_opened`), it reconnects, and a new
  turn's row returns. Unchecking beta drops its rows and chip at
  once and the dialog reads `2 / 5 mux`.
- Captures (`YEP_E2E_UI_CAPTURE_DIR`): merged Inbox, Active Hosts dialog and
  New Session host row at 1000×600 and 375×812, and All Sessions' host menu
  at 1000×600.
Fixes found by the spec: a host whose server stopped stayed Connecting
forever (the transport retries a transient loss indefinitely and never
reports it disconnected), so no Offline banner or Retry appeared; it now
reads Offline after 10 s of reconnecting while the reconnect continues
underneath (also after a route releases its lease), and Retry replaces it
with a fresh connection. The merged
Inbox header no longer shows the borrowed host's marker (`PageHeader`
`crossHost`). Follow-up: on `/-/inbox` the tab-title attention prefix
still reflects the borrowed host, not the merged count.
- Add a focused Playwright E2E spec (`multi-host-workspace.spec.ts`) built on
  `packages/client/e2e/support/multi-host-relay-harness.ts` with 3 isolated YA
  server profiles (`alpha`, `beta`, `gamma`) configured with distinct
  `hostIdentity.icon` emojis (`💻`, `🖥️`, `🍓`) connected through a real relay:
  - Enable the experimental toggle in Settings → Development; assert **1 `/mux`
    socket** carries all 3 hosts (and verify `/ws` fallback when relay omits
    `client-mux-v1`).
  - Exercise live synthetic turns:
    - Start a new session via New Session after switching its Host selector from
      `alpha` → `beta` (verifying unsent prompt text is preserved).
    - Trigger a tool-approval turn on `alpha` and an active streaming turn on
      `gamma`; assert all appear live in `/-/inbox` with matching host emoji
      badges and aggregated sidebar badge count.
    - Click into `alpha`'s pending-approval session from `/-/inbox`, approve it,
      confirm zero extra relay socket opens (warm reuse), and confirm `/-/inbox`
      reflects the transition.
  - Switch hosts via `HostScopeDropdown` on `All Sessions` and `Projects` with
    colliding project/session IDs, confirming isolated data and exact URLs.
  - Terminate one host server → verify it shows Offline in Active Hosts while
    peers stay live; restart it → verify Retry restores it cleanly.
  - Uncheck a host in Active Hosts → verify its rows disappear from `/-/inbox`
    immediately.
  - Verify sequential typing latency (<100 ms local) and capture real desktop
    (1000×600) and phone (375×812) screenshots.
- Fix any real-world bugs uncovered by E2E and finalize status in this plan.
