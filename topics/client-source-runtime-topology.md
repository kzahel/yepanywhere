# Client Source Runtime Topology

> YA client state should be organized around explicit source runtimes: one
> runtime per YA server/source, each owning its transport, source-scoped stores,
> activity feed, and session-detail lifecycle services without relying on a
> hidden global "current source".

Topic: client-source-runtime-topology

Status: Vision. Use this document before reshaping client source selection,
remote/direct API access, client summary store ownership, session-detail cache
ownership, or the `useSessionMessages` lifecycle. The tactical implementation
plan starts in
[`docs/tactical/051-client-source-runtime-topology.md`](../docs/tactical/051-client-source-runtime-topology.md).

## Problem

The client has been moving from scattered hook-local state and hidden globals
toward explicit stores. The session-detail work already replaced a
`globalThis` route-snapshot cache and random transcript mirrors with a
source-keyed detail cache, reducer, and per-entry store. That was the right
direction, but the next architectural boundary is one layer higher.

Many client subsystems still assume there is one current source for the app:

- `clientSummaryStore` has per-source stores, but also a module-level current
  source key;
- remote mode uses a global connection for ordinary API calls;
- hooks such as `useSessionMessages` derive the source from ambient context
  rather than receiving an explicit source runtime;
- session-detail loading, warm reveal, cache write/delete, and stream buffering
  are coordinated inside a React hook rather than a normal runtime object;
- source-scoped caches and retained queries are keyed correctly in many places,
  but their ownership is not visible as one source-level object.

That shape is workable while the UI shows one source at a time. It becomes
harder to reason about if a page ever renders sessions from more than one YA
server, or if a future persistence adapter needs to know which source/auth
scope owns a cached snapshot.

The goal is not to ship a multi-host UI immediately. The goal is to make the
architecture honest enough that two YA source runtimes could exist in one app
without state, transport, cache, or activity-feed collisions.

## Target Shape

The desired topology is:

```text
App / route shell
  -> SourceRuntimeRegistry
    -> YaSourceRuntime per YA server/source
      -> SourceTransport
      -> client summary/query stores
      -> session detail runtime
        -> SessionDetailMemoryCache
          -> SessionDetailEntry
            -> SessionDetailEntryStore
        -> SessionDetailCoordinator per mounted session window
```

### YaSourceRuntime

`YaSourceRuntime` is the explicit owner of one YA server/source from the
client's point of view. It should carry:

- `sourceKey`, the stable source identity used in caches and UI state;
- a source transport bound to that source, including API calls, uploads,
  streams, activity, and visible status/debug snapshots;
- per-session live stream subscriptions (session stream, watch stream), which
  today read the global connection directly;
- connection readiness, reconnect, and backoff state for that source's
  transport, which today live in process-wide singletons;
- per-source auth state, so one host's expired login does not present as an
  app-wide login-required condition;
- source-scoped summary/query stores, including provider runtime status;
- source-scoped route-retention and session-detail services;
- source-scoped clear/dispose behavior for auth changes, disconnects, or host
  removal. This is new behavior: today host switching swaps the current source
  key and abandons the previous source's stores in memory rather than clearing
  them.

The runtime is the boundary between "this client source" and the rest of the
app. Code consuming session data should not need to know whether the source is
local, direct remote, relay remote, or a future embedded host.

### Source Identity Versus Connection Route

Today's source keys are connection-route identities, not server identities:
`host:<savedHostId>` binds to one saved-host record with a single
relay-or-direct mode, and `direct:<normalizedWsUrl>` binds to one URL string.
The same YA server reachable both directly and through the relay therefore
resolves to two different source keys. Under this topology that would become
two runtimes with disjoint session-detail caches, split unread/summary state,
and duplicate activity subscriptions — and a direct-to-relay failover would
lose every source-scoped cache because the key changes.

Before the runtime interfaces freeze, this design must decide what a source
is:

- **Source = saved connection route (status quo):** simplest, but the
  transport mode leaks into cache identity, contradicting the goal that
  consumers not know how a source is reached.
- **Source = logical YA server:** one runtime may own multiple transports
  (direct preferred, relay fallback) behind one `SourceApiClient`, and caches,
  unread state, and activity survive transport failover.

The second shape is the honest one for this document's goals, but it needs a
server identity that is stable across routes (for example a server-generated
instance id surfaced during auth/pairing), which does not exist yet. The
tactical plan may proceed with route-scoped keys, provided no new interface
treats a route-scoped key as a server identity.

The concept has a thin code seam already:
`packages/client/src/lib/sourceIdentity.ts` is the single place that answers
"what is a source's identity," and `SavedHost.serverInstanceId` is the field
a future auth/pairing flow would populate. When present, identity resolves to
`server:<instanceId>` and survives transport failover; nothing populates it
yet, so all keys remain route-scoped in practice.

The accepted mobile ownership and authentication requirements for that future
identity are in
[`mobile-server-pairing.md`](mobile-server-pairing.md). In particular, it is a
separate public id authenticated through SRP/full-resume proof, not the relay
ownership `installId`, a browser profile id, or an SRP session id. Native and
bundled-web transports may use different credentials and connections while
still resolving to the same logical source.

### SourceRuntimeRegistry

The registry owns construction, lookup, and disposal of `YaSourceRuntime`
instances. The current route-driven source selection can remain a consumer of
the registry:

```text
current route / selected host -> current YaSourceRuntime
```

but the registry model should not require exactly one runtime to exist. A
future tabbed source sidebar or merged inbox should be able to ask for more
than one runtime.

### SourceTransport

The source transport is the transport-facing contract used by data and stream
code. It should expose YA API operations, uploads, subscriptions, activity, and
visible connection/channel status for one source without consulting a global
connection. Its implementation may wrap:

- ordinary local HTTP fetches;
- local WebSocket subscriptions for default localhost mode;
- plain multiplexed `WebSocketConnection`;
- direct remote `SecureConnection`;
- relay-backed `SecureConnection`;
- test or embedded transports.

The concrete boundary is proposed in
[`source-transport.md`](source-transport.md). Relay, SRP, NaCl, reconnect, and
WebSocket framing remain transport-layer details, but status and channel
snapshots should remain visible for debugging. Session-detail code may continue
to depend on a narrower API subset while the broader source transport lands.

### SessionDetailRuntime

Session-detail services should be nested under a source runtime because every
session-detail key is source-scoped. This runtime contains:

- the synchronous memory cache for retained session windows;
- optional async snapshot persistence later;
- coordinator factories for session windows;
- source-scoped retention stats and clear behavior.

This keeps the lower
[`session-detail-data-layer`](session-detail-data-layer.md) focused on
canonical transcript state and render selection, while this topic owns the
source/runtime layer above it.

### SessionDetailCoordinator

A `SessionDetailCoordinator` owns the lifecycle for one mounted session window:

```text
sourceKey + projectId + sessionId + tailTurns/tailFrom
```

It coordinates:

- retain/release of the memory cache entry;
- warm snapshot read and reveal;
- initial REST load;
- delta refresh after a retained cursor;
- stream buffering until initial reveal;
- catch-up and older-page requests;
- snapshot write/delete on release;
- load/progress state;
- action methods consumed by the React page.

The coordinator is a normal TypeScript object/state machine. A React hook may
bind it to component lifetime and subscribe to its view, but the protocol
should be understandable and testable without mounting React.

### SessionDetailMemoryCache

The memory cache is the synchronous hot path for immediate route return. It
owns keyed entries, TTL, byte budget, LRU eviction, mounted retain counts,
stats, and source-scoped clearing.

It should not own transport or REST loading. It may optionally call a
persistence adapter later, but the core contract stays:

- sync memory read for instant warm reveal;
- async persistence only as a seed after reload/reopen;
- server refresh remains authoritative.

### SessionDetailEntryStore

The entry store is the lower data store for one source/project/session/window.
It owns reducer state, selected subscriptions, and notification equality. It
does not own source lookup, transport, cache budgets, persistence, or React
lifecycle.

## Current UI Compatibility

The existing UI can keep using one current source at a time:

- route binding resolves the current source;
- current pages read the current runtime;
- host switching remains the visible remote-client flow;
- existing source-keyed caches continue to isolate data.

The architecture should still stop treating "current source" as the only
possible source. Current-source helpers become convenience APIs over a runtime
registry, not the root model.

## Multi-Host UI Direction

Rendering multiple YA servers side by side is desirable, but it is not the
first implementation milestone. The data topology should make it possible; the
UI contract can come later.

Likely UI shapes:

- **Tabbed source sidebar:** each host/source keeps familiar first-party-like
  navigation and session lists, with explicit source tabs.
- **Merged inbox:** pending-input and attention surfaces can combine multiple
  sources comparatively easily, as long as rows show source identity.
- **Merged global sessions/projects:** possible, but product-heavy. Sorting,
  duplicate project names, unread state, provider availability, archive/star
  behavior, and source badges all become user-visible choices.

The first architectural bar is simpler: no subsystem should make side-by-side
sources impossible by hiding source or connection identity in a singleton.

The first concrete product/E2E probe is implemented in
[`docs/tactical/066-multi-host-monitor-coexistence-harness.md`](../docs/tactical/066-multi-host-monitor-coexistence-harness.md):
a hidden/default-off monitor backed by three real secure relay sources. It
uses one relay mux socket when a shared relay advertises
`client-mux-v1`, and otherwise preserves the proven independent-socket
fallback.

### Experimental monitor contract

- The remote client owns `/-/monitor` outside the ordinary single-current-host
  provider tree. Direct navigation is deliberate experimental access; the
  normal remote UI does not advertise the route. When the current saved host
  uses a relay, Development settings instead links directly to that configured
  relay's `/stats` operator monitor in a new tab.
- Mounting the route selects all saved hosts and attempts resume only for hosts
  with a stored session. A host without one is **Sign-in required** and does
  not open a login dialog automatically.
- Each host progresses independently through connecting, connected, offline,
  or sign-in-required. `Connected N of M` counts ready sources only. One
  source's failure never redirects or signs out healthy peers.
- Connected cards show source-scoped activity, attention, and recent-session
  summaries. Colliding project and YA-visible session ids on different servers
  must resolve to the data from their own source.
- An offline host can be retried independently. Stale or rejected resume state
  is cleared only for the affected saved host and becomes an explicit sign-in
  action.
- Deactivating one source releases its transport/runtime while peer runtimes
  remain usable. Leaving the route disposes every acquired connection,
  subscription, activity lease, reconnect owner, and runtime; it must not keep
  hidden background sockets alive.
- A shared capable relay uses one browser-to-relay `/mux` WebSocket for up to
  five selected hosts. A missing or failed capability probe preserves one
  ordinary `/ws` socket per host, with the same visible behavior.

### Experimental multi-host workspace contract

[Plan 203](../docs/tactical/203-experimental-multi-host-workspace.md) adds a
default-off remote web workspace. Slice 1 provides the opt-in and the
persistent pool; Slice 2 adds the merged Inbox, the Active Hosts dialog and
the sidebar wiring; Slice 3 adds host selectors. Slice 4's
`multi-host-workspace.spec.ts` checks the contract against three real servers
behind the real relay.

- Settings → Development shows the opt-in only in the remote web app. Local
  mode and the native WebView shell do not offer it.
- While off, the workspace observes only the opt-in itself. It opens no
  socket, creates no source runtime, and subscribes to no host selection,
  saved-host record or activity stream. Local and native modes observe
  nothing. Single-host routes behave as before.
- While on, the checked saved relay hosts stay connected in the tab across
  route and host switches. Without an explicit choice, the checked set is the
  first five saved relay hosts with a stored session. Checked hosts share the
  relay mux rules above. When this client's own mux socket has no free slot,
  the overflow host uses `/ws`. A relay `circuit_limit` refusal is a relay-wide
  limit and is reported, never bypassed through `/ws`. A relay's mux socket
  closes once no checked host uses that relay and its last circuit has left.
- Each checked host independently reports idle, connecting, connected,
  offline, sign-in-required or error. A failure or expired session for one
  host does not sign out, redirect or disconnect another. An expired session
  keeps its host checked as sign-in-required, and a waiting route receives the
  server's authentication rejection, not a generic failure. A connected host
  whose transport is still reconnecting after 10 seconds reads offline, since
  its transport retries a transient loss (a stopped server) without ever
  reporting it disconnected; the reconnect continues underneath and returns
  the host to connected, and Retry replaces it with a fresh connection.
  Releasing a route's lease does not end that reconnect: the host stays
  pooled while it is checked and its transport is still retrying. A route
  that borrows the replaced connection keeps it, still reconnecting. If the
  fresh dial fails, other than by a refused sign-in, the workspace follows
  that connection again, so the host returns to connected when the route's
  connection does. With no borrower, a failed Retry leaves nothing redialing.
- A connected host keeps its activity stream current. While it is not the
  route's host, its Inbox tiers follow its own activity through the
  source-scoped Inbox query: live collection updates where the server streams
  them, otherwise a debounced `/inbox` refetch. It shows the
  `hostIdentity.icon` from that connection's `/settings`, loaded independently
  of `/inbox`. An offline host shows no icon; the client never invents or
  persists one.
- Opening a checked host's route reuses its pooled connection instead of
  dialing again. Leaving the route or switching host does not close it. A
  route waiting for a slow host stops waiting when it navigates to another
  host or unmounts, so it never blocks a healthy peer.
- Unchecking a host closes it immediately unless a route is using it. In that
  case the workspace stops its own activity, Inbox and identity work at once,
  and the connection closes when the route is left. Turning the opt-in off
  does the same for every host. Logout closes the host's pooled connection
  and leaves it idle; nothing redials it until a retry, a route opens it, it
  is re-checked, or it gets a new saved credential.
- The pool lends only a connection on the host's current saved credential.
  After a fresh sign-in the old pooled session is replaced, never adopted over
  the new one, and a late rejection from the old attempt is ignored.
- A pooled connection that is closed stays closed: a relay reconnect or mux
  circuit still opening at that moment is closed when it arrives.
- Saved-host changes reconcile without reconnecting unaffected healthy hosts:
  a newly signed-in or re-checked host connects, a removed or unchecked host
  is released, and an unchanged offline host waits for an explicit retry.
  That applies to a terminal failure (a dial that failed or a transport that
  gave up), where nothing redials. A transient loss instead reads offline
  after the 10 second grace while its background reconnect continues, and
  recovers without a retry.
- `/-/inbox` merges the Inbox tiers of every checked host that holds a live
  runtime. Each row carries its host and source key, so equal project or
  session ids on two hosts stay separate rows that open on their own host.
  Rows show the host's live marker, or its display name when it has none;
  the page header shows no single host's marker. Sections and rows are the
  single-host Inbox's own (tier headers and help, model, phase, runtime
  status, star, Draft, unread announcement, delivered-turn flag and link,
  async questions, r/u), with the host marker as the row's only addition.
  Per-session row data never falls back to the shell's current source,
  whose sessions may share the row's ids: the Draft badge follows that
  host's drafts (kept current while the page is shown); the flag and
  questions come from that host's summary, and their presence implies its
  support, with no current-host version check. Links open on that host;
  one opened in a new tab carries the saved host id as `?host=`, which the
  relay gate and cold resume honor when it matches the route's relay
  username. r/u write read state to that host in invocation order per
  session. Question replies and dismissals are stored under that host's
  saved account even before it is current; as for any host, only the
  current host's drafts sync live. Inbox cards show no session menu or
  hover preview.
  Unchecking a host, or the host going offline, removes its rows at once.
  The route never dials: it borrows only a warm checked lease (the route's
  host, the last active host, or the first connected host) and binds the
  shell's current source to it, so the sidebar and host-scoped links use
  that host. Generic auto-resume waits while the route is shown. Unchecking
  the borrowed host moves the route to another warm checked host, or to the
  standalone view (host status, Retry and Sign in without a sidebar) when
  none is ready; leaving for a route that does not reuse the connection
  (login, share) releases the borrow. With the opt-in off it redirects to
  the single-host Inbox.
- Saved hosts may share a relay username across relays or accounts, so
  multi-host links carry the saved host id: the `?host=` filter holds it
  (an unambiguous relay username still matches), and relay links put it in
  route state, which the relay gate uses to pick, and stick to, that host.
  A filter naming no checked host is removed from the URL. Sign in opens
  the host's relay login form with its saved account, and the login
  returns to `/-/inbox` while the workspace is on.
- While on, the sidebar replaces Switch Host with an Active Hosts control,
  points Inbox at `/-/inbox` with the attention count of all live hosts, and
  offers an `All active hosts` / `Current host` Recent scope. Until the user
  chooses, the scope is all hosts on `/-/inbox` and the current host
  elsewhere. `All active hosts` keeps one 30-row Recent page live for each
  other live host, read once and then on that host's session activity
  (debounced, reference counted, released when the scope or host goes), so
  recently updated read sessions appear without polling. Any surface opens
  the one Active Hosts dialog through
  `openActiveHostsDialog()`; `Add / Manage Hosts` leaves the route's borrow
  without signing out any pooled host. Sidebar New Session opens on the
  merged Inbox's filtered host, else the current host, by saved host id.
- While on, All Sessions, Projects, Settings and New Session show a host
  selector: the current host's marker (its display name when it has none),
  and every checked host with its live status. In a page header the selector
  carries the host marker, which the header then does not repeat. A route's
  host that is not checked is still shown as current. Saved hosts sharing a
  relay username are told apart by relay, relay path, account, then a stable
  part of the saved host id. Choosing a host opens the same page at its
  canonical relay URL with the saved host id in route state; a signed-out
  host opens its sign-in, returning to that page; the page's state (filters,
  unsent text) waits in this tab's session storage, never in the URL, and is
  taken once when that host's page opens. Query and category changes within a
  page keep that id, and a switch first names the current saved host in an
  entry opened from a bare relay URL, so Back and Forward reopen the same
  saved host.
- The page keeps only what means the same on every host: the Settings
  category; the All Sessions search, generic filters, age range, time basis,
  search fields, match mode and result limit, but not its project or machine
  filter or selected sessions; nothing of Projects' or New Session's query,
  so New Session loads the host's own projects, provider and model. Each host
  remembers its own recent project; the browser-wide recent project from
  before seeds a host only while the workspace is off.
- New Session's unsent text moves with the switch in that navigation's route
  state. The destination takes it once, when its form mounts, beside its own
  unsent draft (text already there as equal whole paragraphs is not added
  twice), and the origin's draft lets the text go only after the
  destination's draft has saved it. A handoff whose
  origin text changed since (edited, sent or moved) applies nowhere, and the
  history entry drops it, so Back, Forward or an abandoned switch never
  brings back older text. While off, the selector is absent and observes only
  the opt-in.

## Concurrent Runtime Cost

This is a mobile-first client. Every live remote runtime is a WebSocket, a
ping loop, and an activity stream, and every session-detail memory cache
carries a byte budget. Before more than one runtime is ever live at once, the
topology needs an explicit resource policy:

- non-current runtimes should be suspendable — activity paused or downgraded —
  rather than always-on;
- session-detail byte budgets should be one shared pool across runtimes, not
  one full budget per source, or total memory scales with source count;
- the relay must tolerate multiple concurrent `SecureConnection`s from one
  client, which has not been exercised.

## Persistence Compatibility

IndexedDB or other browser persistence should be a source-scoped snapshot
adapter, not a replacement for the live entry store.

Future persistence should store versioned, serializable snapshots:

- schema/cache version;
- source/auth scope;
- project id and YA-visible session id;
- tail/window params;
- session metadata;
- transcript window and pagination;
- retained cursor/watermark;
- timestamps and approximate byte charge.

The persistence adapter is async. It can seed the memory cache on reload or
host revisit, but the coordinator must still revalidate through the source API.
Persisted transcript cache changes privacy and staleness behavior, so it should
remain configurable and default-off unless a later product decision promotes
it.

## Invariants

- Source identity is explicit at every stateful boundary.
- Source runtimes can coexist without sharing transport, activity, summary
  store, retained query, route retention, or session-detail cache state.
- Session-detail entry keys remain source/project/session/window scoped until a
  separate canonical-per-session design deliberately changes that.
- The memory cache remains synchronous for instant reveal.
- Async persistence is an adapter behind source-scoped cache policy, never the
  canonical live store.
- React hooks bind runtime objects to component lifetime and expose selected
  state; they should not be the only place where session-detail protocol logic
  lives.
- Transport internals remain behind a source transport contract with explicit
  source status and channel snapshots.
- Coexistence claims are exercised, not merely typed: if the architecture says
  two runtimes can coexist, some test or development surface actually runs two
  against real servers before the claim is recorded as supported.

## Non-Goals

- Do not implement multi-host UI as part of the first topology cleanup.
- Do not merge default, `tailTurns`, and `tailFrom` session windows into one
  canonical session store in this pass.
- Do not move token-sized streaming DOM patches into broad React state.
- Do not persist session transcripts by default.
- Do not rework SRP, NaCl, relay pairing, or reconnect semantics merely to
  introduce source runtimes.
- Do not rename every existing source-keyed helper in one churn-heavy pass.

## Relationship To Existing Documents

- [`session-detail-data-layer.md`](session-detail-data-layer.md) remains the
  lower transcript/reducer/render architecture. This topic sits above it.
- [`client-global-store.md`](client-global-store.md) covers normalized summary
  state and deliberately excludes heavy transcript state. Source runtimes should
  own or reference those per-source summary stores.
- [`client-route-retention.md`](client-route-retention.md) covers retained
  route data. Source runtimes should be the natural owner of source-scoped
  retention policy.
- [`source-transport.md`](source-transport.md) defines the proposed
  source-level transport facade and the localhost / plain WebSocket / secure
  mode semantics.
- [`docs/project/connection-matrix.md`](../docs/project/connection-matrix.md)
  explains the historical transport modes that `SourceTransport`
  implementations can wrap.
- [`docs/project/ws-auth-state-model.md`](../docs/project/ws-auth-state-model.md)
  and [`docs/project/relay-design.md`](../docs/project/relay-design.md)
  remain the detailed auth/relay transport references.
