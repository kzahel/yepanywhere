# Reload-Safe Provider Runtimes

> Reload-safe provider runtimes keep active supported local sessions running across
> replacement of YA's Hono server by placing each live provider protocol owner
> under a durable host outside Hono; shutdown of that host's wrapper or
> foreground terminal still reaps every hosted provider process within a
> bounded deadline, though a promptly started replacement may lazily resume a
> later new turn from the predecessor's exact private launch recipe.

Topic: reload-safe-provider-runtimes

Status: **implemented on Linux and macOS Node source checkouts for the non-watch
development wrapper and foreground host.** Linux development launches enable
the shared host by default. macOS development launches require
`YEP_PROVIDER_HOST_ENABLED=true` while the active-turn interruption gap remains
open. macOS live Claude, Codex, and simultaneous Claude/Codex continuity are
verified on canonical project paths.
The dated run evidence for both macOS validations is recorded in
[tactical 128](../docs/tactical/128-macos-provider-host.md#macos-verification-evidence);
the commands that reproduce it are in [macOS Verification
Procedure](#macos-verification-procedure) below. Codex, Claude, Gemini, Grok, OpenCode, Pi, and
Codex OSS all use the shared provider host. The former
`codexReloadSafeSessions` setting remains accepted and stored for compatibility
but is inert and hidden from the current client.

On Linux a reloaded server can also replace an outdated provider host without
stopping its workers; see [Rolling provider-host
rollover](#rolling-provider-host-rollover). macOS keeps one host.

Stable same-user discovery, headless startup, verified attach-or-start
recovery, bounded auxiliary session turns, detached turn observation, recent
orderly-restart relaunch, and the authenticated Hono adapter are implemented.
The exact control and fallback contract is in [provider host
API](provider-host-api.md).

The retired Codex-native contract was proved with real active-turn reloads
through both the API and wrapper `SIGHUP`, a second turn after reattach,
terminal wrapper cleanup, and deterministic owner-loss tests. The shared host
has deterministic worker replacement, replay, pending-callback, attach-timeout,
terminal worker, and wrapper-resource cleanup coverage. The provider-specific
real-runtime smokes in the verification matrix remain release evidence rather
than missing architecture. An isolated wrapper smoke also proved that both
historical hosts survived `SIGHUP` while the Hono PID changed, then both exited
on terminal wrapper `SIGTERM`.

The provider-control path has separate fresh-wrapper evidence: local-socket and
authenticated-Hono submissions reached one deterministic Claude-labeled worker
and returned ordered terminal receipts, then terminal wrapper shutdown removed
every endpoint and descendant. This proves the shared lifecycle and
single-worker turn path without claiming a fresh provider-specific production
smoke for every adapter.

Related:
[server message routing](../docs/project/server-message-routing.md),
[session liveness](session-liveness.md),
[provider state machine](provider-state-machine.md),
[session ownership](session-ownership.md),
[session sandboxing](session-sandboxing.md),
[subprocess environment](subprocess-environment.md),
[settings placement](settings-ui-placement.md),
[provider host API](provider-host-api.md),
[core service API](core-service-api.md), and
[federated super sessions](federated-super-sessions.md).

## Verdict

There is one reload-safe runtime backend. It preserves the complete provider
protocol owner rather than attempting to adopt a bare child PID.

The process that survives must own the complete live provider connection:
stdin/stdout or socket transport, SDK iterator, request correlation, pending
approval callbacks, current-turn state, control methods, and a supported rejoin
mechanism. The new YA server can then attach to that owner and rebuild its
`Process` projection. Keeping only the provider PID alive loses the state needed
to interpret or control it.

The shared backend places one provider worker around one `AgentSession`:

1. `scripts/dev.js` discovers and attaches to one provider host, starting it as
   a wrapper-owned child only when no compatible host exists. `pnpm
   provider-host` can instead own the same host in a foreground terminal.
2. The host owns a dedicated worker process for each hosted YA session. The
   worker imports the provider adapter, owns its SDK query/client, message
   queue, child transport, callbacks, and sandbox, and continuously drains the
   provider iterator whether or not Hono is attached.
3. Hono owns the ordinary `Supervisor` and `Process`, but receives an
   `AgentSession` proxy whose iterator, queue, approvals, liveness probes, and
   control methods cross a private authenticated Unix socket.
4. On wrapper `SIGHUP`, Hono detaches that proxy without aborting the worker.
   The replacement generation claims the same worker under the same canonical
   YA session id and resumes from the worker's sequenced event buffer.
5. On terminal shutdown or loss of the host's wrapper/terminal owner, the host
   closes every worker and the worker closes its provider session; bounded
   TERM/KILL cleanup remains authoritative if cooperative shutdown fails. A
   verified orderly shutdown may privately preserve exact launch recipes for
   five minutes so a replacement host can lazily resume a later new turn.

This is not provider-native process adoption. A Claude CLI PID still cannot be
adopted by a new SDK `Query`; the point is that the original `Query` survives
inside the provider worker and Hono adopts only YA's explicit proxy protocol.

The existing **Reload When Safe** flow remains the required fallback for
already-running ordinary sessions, volatile queued work, an unavailable or
incompatible host, and any session that cannot detach cleanly. Changing the
Codex setting never attempts to adopt a live process.

Safe Reload replaces Hono and Vite while preserving existing provider workers.
A surviving worker keeps the provider code and launch facts it started with.
New workers load current code, a targeted worker relaunch updates one session,
and a provider-host reboot guarantees that every hosted provider worker adopted a
provider-layer change. A full wrapper reboot provides that guarantee when the
wrapper owns the host, but not when it merely attached to a separately owned
foreground host. Orderly-restart recovery launches a new worker using current
code and the predecessor's exact provider/project/options recipe; it does not
preserve the old worker process.

In a source checkout, changes to the running dev wrapper or shared provider
host and their loaded helpers require a manual restart. When the server reload
banner is already visible, it adds a runtime notice while leaving Reload and
Reload When Safe available under their usual rules. On phones the expanded
banner leaves space for navigation and inputs below it. Runtime-only edits leave
the banner closed. Development Settings keeps the notice under **Restart
Server** across Hono reloads, until the affected runtime is current again.
Restart `pnpm dev` or the YA launcher for wrapper changes and wrapper-owned
hosts. For a separately owned host, restart `pnpm provider-host` and restart the
launcher as well if the wrapper changed. Provider worker and adapter changes
outside the host's own imports do not trigger this notice. During a transient
checkout read failure, YA keeps the last notice until the sources can be read
again. A host-only notice clears when the old host exits, even if it leaves
its descriptor behind. The dev status endpoint serves the cached notice.

## Baseline Ownership And Failure Path

Without the reload-safe launch path, one server process owns all of the state
that makes a provider child useful:

- `Supervisor` owns each in-memory `Process`.
- `Process` owns the provider `AsyncIterator<SDKMessage>`, direct and deferred
  queues, pending approval promises, control callbacks, liveness state,
  streaming catch-up text, and the 15–30 second replay buckets.
- Claude's adapter owns an SDK `Query`, `AbortController`, `MessageQueue`, and
  `canUseTool` callback. Its local CLI child uses three parent-owned pipes.
- Codex's adapter owns a `CodexAppServerClient`, JSON-RPC request map,
  notification queue, active thread/turn ids, approval handler, and a stdio
  app-server child.

Before this feature, `scripts/dev.js` kept Vite running and replaced Hono after
an exit, but did not own provider runtimes or distinguish acknowledged reload
intent from terminal shutdown. The implementation replaces that ambiguity with
an explicit wrapper state machine and private control request. The legacy
marker-and-exit path remains only when Hono is not running under that wrapper.

The replacement server currently reconstructs ordinary durable session history
later, but that is provider resume after owner loss, not continuation of the
active turn.

YA already has the conservative answer. `SafeRestartService` pauses project
queue dispatch, waits for active sessions and volatile session queues to drain,
preserves eligible patient queue entries, and only then restarts. This prevents
an active-turn interruption but delays loading the changed server code. The new
reload-safe hosts provide the other useful choice: replace the backend now
while the current turn continues under its wrapper-lifetime owner.

## Orderly queue recovery

The maintainer selected scheduling continuity for intentional maintenance on
2026-11-14: applying server changes must not require an additional Resume when
work was already running. Safe Reload keeps eligible workers alive; an orderly
full restart may stop idle workers and reactivate their saved sessions. Both
restore waiting queues, without replaying interrupted turns.

| Queue | Successful orderly replacement | Crash, interrupted work or failed handoff |
| --- | --- | --- |
| Project Queue | Restore its previous running/manual-paused intent after session queues are restored. | Persisted backlog stays paused after restart. |
| Patient session queue | Restore only previously running, still-waiting entries in compose order, through normal patient/compaction gates. | Surviving entries stay paused for explicit Resume, Steer now or Delete. |
| Regular direct/deferred queue | Keep existing drain/detach blockers; do not add persistence. | Owner loss still loses volatile entries. |

The private app-data `queue-restart-handoff.json` is a one-use permission record,
not another queue store. It is committed synchronously immediately before the
old Hono exits, only after admitted writes drain and providers verifiably stop
or detach without interruption. Project scheduling is paused and its in-flight
work drained before taking the provider inventory. A replacement consumes the
record before startup can fail, requires the old PID to be gone and accepts it
only within five minutes. Missing, malformed, expired or already consumed
records confer no automatic continuation. Cleanup failure or a forced stop
cannot publish a new permission record. The first upgrade from an older server
that cannot write a handoff still loads paused and may require Resume once.

Queue data still loads conservatively paused. Only after retained workers
reattach and all startup/listener binding succeeds does recovery restore patient
queues and then enable Project Queue. Browser and provider Agent API admission
remain closed through that recovery, and shutdown joins their admitted writes.
Provider Agent API admission also stays closed (`503 controller_unavailable`)
across `reattachProviderRuntimes` on every startup even when no queue-restart
handoff record is present, so an early-reattached hosted supervisor cannot
observe a false `not-running` state for a sibling worker still reattaching in a
later wave.
A generation that never finishes startup cannot publish another continuation
handoff.
It preserves already paused patient work, explicit Kill and automation-pause
exemptions, current launch controls, provider-specific patience, compaction
gates and project-idle checks. Cold patient recovery uses the prior owner's
allow/deny tool rules captured in the private handoff; absent rule evidence
leaves cold patient work paused. Existing-session Project Queue dispatch also
uses the captured rules for owners stopped by the handoff, with current live
owner rules taking precedence. Surviving-worker reattachment initializes its
replacement Process with those same rules, so the new controller does not
weaken the retained worker's tool-approval policy. This preserves execution restrictions without adding
an authentication principal or widening an API grant. Explicit default model
and service-tier settings override older enqueue-time choices. Failed,
compacting or unconfirmed gates leave that session's patient work paused.
Recorded provider background work counts as interrupted when its owner is
stopped, including Codex work that does not retain an otherwise idle session;
surviving reload detachment can still continue it. A session containing older paused/uncertain
patient work is left paused as a group rather than letting restored items jump
it. Restore failures leave remaining work visible and paused; there is no
background retry loop. An interrupted or unconfirmed compaction/turn is never
silently retried.

Scheduled safe restart remembers its own temporary dispatch pause and patient
preservation separately from an existing user pause. Cancelling the schedule
restores only that temporary pause; it does not undo a later manual pause.

Paths that forcefully kill Hono leave queued work paused for recovery.
Windows development-wrapper handoffs record the controller's process creation
identity when available. A source checkout verifies a recorded identity before
recovery. A newer process that reused the controller's PID permits recovery.
A matching identity or a failed identity probe blocks recovery. Packaged
installs and records without an identity require the recorded PID to be absent.

Local macOS Node 24.22.1 verification covers successful reload, full cold restart,
forced interruption, failed port binding without handoff regeneration, retained
tool denial, queue ordering, failed compaction gates, repeated-restart rule
retention and real browser/provider HTTP admission. The expanded assembled case
uses one owned fixture and a model-free provider seam; its local duration grew
from about 8 seconds to 25 seconds for these additional lifecycle boundaries.
Workspace checks pass and the requested Sol 6.1 High review accepts the final
change. Linux/Windows execution remains for CI; this is not additional native
provider or platform qualification.

## Why `detached` Or `setsid` Alone Cannot Work

Node's `detached` spawn option changes process-group/session ownership on Unix,
and `unref()` merely stops the parent event loop from waiting for the child.
Node's own documentation also requires a long-lived detached child not to keep
stdio connected to its exiting parent. Pipes have bounded capacity; if nobody
continues reading output, the provider can block once the pipe fills.

Those mechanics do not preserve JavaScript state:

- an anonymous stdio pipe is not a named endpoint that a later server can open;
- a `ChildProcess` object, SDK `Query`, promise resolver, iterator, or
  `AbortController` cannot be reconstructed from a PID;
- Node's parent/child IPC channel is tied to the original processes, while
  handle passing covers network servers/sockets rather than an arbitrary live
  provider protocol object;
- provider output emitted between servers would have no replay owner;
- provider-initiated approval requests would have nobody able to answer them;
  and
- PID reuse makes a PID file an unsafe control capability by itself.

`tmux`, `nohup`, `setsid`, `systemd-run`, or a surviving shell can keep bytes
executing, but none supplies the missing protocol and replay semantics. They
can supervise a real runtime owner; they cannot replace one.

## Shared Provider-Host Architecture

The host's foreground launcher or development wrapper, never a Hono
generation, is the terminal owner:

```text
scripts/dev.js (one operator-started YA lifetime)
  |
  +-- Hono generation N       <--- replaced on API Restart / SIGHUP
  +-- shared provider host
  |    |
  |    +-- worker A
  |    |    +-- AgentSession + provider child/transport
  |    +-- worker B
  |         +-- AgentSession + provider child/transport
```

For a wrapper-owned host, `SIGHUP` means "replace Hono" only. `SIGINT`,
`SIGTERM`, ordinary wrapper exit, wrapper/host control loss, and terminal
cleanup mean "end this host lifetime" and therefore end every provider worker
and provider descendant. A separately started foreground host may survive a
wrapper that merely attached to it, but it is not a machine daemon and ends
with its own terminal owner.

On POSIX, an ordinary non-watch wrapper stop gives its registered Hono process the
graceful shutdown window before reclaiming the launcher tree. A package-manager
or tsx launcher must not interrupt Hono's cleanup or queue handoff by exiting
first. Watch launchers, unregistered backends and children that outlive the
existing deadline retain bounded process-group cleanup; forced termination
confers no handoff.

Only the wrapper ends its lifetime. A Hono exit the wrapper did not request,
whether a crash, a clean exit, or a signal from another process, starts a
replacement Hono generation after 500 ms; Vite and the provider host keep
running. A fourth such exit within 60 seconds is treated as a crash loop: the
wrapper runs terminal cleanup and exits with status 1. To stop a wrapper-run
YA, signal the wrapper (Ctrl-C, `SIGTERM`), or run `pnpm ya:instance stop`,
which signals the wrapper named in the
[instance record](server-runtime.md#local-instance-record).

### Stable host and per-session workers

The shared host is deliberately provider-neutral. It authenticates Hono,
tracks canonical YA session identity, fences controller generations, launches
workers, applies attach deadlines, and reaps worker process groups. It does not
import provider adapters or normalize messages.

One canonical YA session id has at most one claimable worker. The host reserves
that identity while a worker starts and until terminal cleanup succeeds. A
closing or dead worker is never returned by list or claim; launch or late bind
may reuse its identity only after the stale owner is successfully reaped. A
failed cleanup attempt remains explicit but does not memoize failure forever:
later bind, launch, attach-timeout, or terminal shutdown retries the same
bounded cleanup before another worker can own the session.

Each worker is the smallest complete live provider owner. It imports the
provider implementation in its own process and constructs the real
`AgentSession`, including its `MessageQueue`, iterator, SDK query or protocol
client, pending request promises, sandbox runtime, and spawned children. A
worker started after a reload therefore uses current provider code; an existing
worker finishes its current lifetime with the code and launch facts it started
with.

The host also stamps each worker with YA-owned harness, initial-model, and
initial-effort environment markers, replacing any ambient copies inherited
from the wrapper. Local provider descendants inherit that snapshot; remote
provider launches receive the same values through their explicit remote
environment. The initial model and effort remain launch history when a live
session changes either setting.

One worker per session is an isolation boundary, not merely an implementation
convenience. A provider crash or stuck event loop cannot corrupt another
session's replay or request ledger, and the host can reap one complete process
group without knowing the provider's internal child topology.

### Hono proxy contract

The replacement-sensitive Hono server keeps the existing `Supervisor` and
`Process` policy layer. It receives an `AgentSession` proxy with the same
surface as an in-process adapter:

- `queue.push` sends a user message to the worker-owned `MessageQueue`;
- the async iterator yields sequenced `SDKMessage` records from the worker;
- `abort`, `interrupt`, `steer`, model/effort/thinking controls, provider
  commands, liveness probes, retention snapshots, and inventory reads are
  request/response operations on the worker;
- provider activity and retention changes are cached snapshots plus explicit
  notifications; and
- `publishAgentctlSessionId` records a newly discovered canonical YA-visible
  session id synchronously in Hono, then binds it in both the worker and host
  registries before the asynchronous publication finishes.

The proxy adds one lifecycle operation that ordinary providers do not need:
detach the current Hono generation without calling the provider's `abort`.
`Process.detachForServerReload` uses that operation only after confirming the
YA-owned direct queue is empty and no volatile deferred message would be lost.
Restart-impact reporting applies the same eligibility test: a hosted active
session is counted as interruptible whenever queued or volatile input prevents
detach.

Once intentional detach begins, completion or failure of the old controller's
iterator retires only that controller. It must not abort the retained worker or
resolve its pending approvals as denied. Old input admission stays closed;
the replacement controller and existing host attachment deadline own subsequent
recovery and cleanup. An unexpected managed stream exit outside this handoff
still verifies provider teardown before replacement ownership is released.

### Sequenced replay and acknowledgement

Every worker event receives a monotonically increasing sequence number before
it can be exposed to Hono. The worker retains unacknowledged events in order.
The proxy acknowledges an event only when its iterator advances past the event,
which means `ProviderMessageStream.run` finished applying it to the YA projection.
After reattach, the replacement starts at the last acknowledged sequence and
receives the remaining suffix in its original order. An event being applied
exactly when Hono exits may be replayed once because acknowledgement follows
application; existing provider-item identity and transcript reconciliation
deduplicate that boundary. The transport cursor prevents loss and broad
replay, but does not pretend distributed exactly-once delivery exists.

Replay is bounded. The worker may discard an acknowledged prefix, but it must
never discard an unacknowledged event to stay alive. If the retained suffix
exceeds its byte or item limit, the runtime becomes non-reattachable and is
terminated with an explicit continuity failure rather than silently dropping
output. An attached Hono continues consuming during ordinary operation, so the
bound covers the short replacement interval rather than complete transcripts.

### Provider-initiated requests

Tool approvals and other provider callbacks are reverse requests with stable
worker-generated ids. The worker keeps each request and its unresolved promise
until Hono responds, terminal shutdown cancels it, or the bounded attach grace
expires. Disconnect does not imply denial and replacement does not allocate a
new request id. A new Hono generation receives the same pending request once
and routes it through the new `Process.handleToolApproval` callback. If the
provider cancels the request, the worker aborts that callback's signal so the
UI cannot wait on a request that no longer exists. YA never auto-approves
across a reload. The stable id belongs to the worker protocol: the replacement
`Process` allocates a fresh UI `InputRequest.id`. Clients answer the currently
published UI request; its response resolves the original worker promise.
Continuity checks compare the pending tool/input and original provider
execution, rather than requiring UI request ids to survive Hono replacement.

Callbacks that are observations rather than questions are represented as
state: the worker records the most recently applied permission mode, provider
activity, and retention snapshot. It keeps provider deltas enabled while Hono
is absent so reconnect cannot discard current-turn progress. Reattach begins
with the current snapshot before later change notifications, so absence of
Hono does not lose a policy transition.

### Launch facts and sandbox ownership

Only cloneable launch facts cross into a worker: provider name, project path,
resume identity, model/permission/thinking settings, environment,
provider runtime configuration, and the session-sandbox preparation request.
Functions and open descriptors do not cross the boundary.

Hono first runs the existing sandbox preparation as a preflight and to retain
the enforcement/state metadata used by `Process`. The worker independently
calls `prepareSessionSandbox` from the same deterministic request and passes
that resulting runtime to the provider. This keeps Bubblewrap's
`--die-with-parent` attached to the durable worker rather than the replaceable
Hono process. Either setup failure fails the launch; neither side falls back to
an unsandboxed provider.

Provider process-scoped configuration is snapshotted at launch. Settings
changes affect later workers but do not mutate a surviving runtime under a new
Hono generation. The two allowlisted browser-debugging variables are a narrow
child-shell exception: a compatible replacement Hono generation atomically
re-publishes them for future local Bash tool shells without mutating the
provider process environment or accepting arbitrary environment names. Their
caller factor is domain-separated from the provider-host boot token, so the
launch-time value also remains valid across Hono replacement when a provider
sandbox omits the shell bridge. For Claude Gateway, the worker may launch the
configured gateway and then transfers its process group to the shared host
because later workers may share that endpoint. Hono must not tear it down
during reload. Terminal wrapper/host shutdown still reaps it.

The live worker snapshot and the server-owned per-session launch-settings
record cover different lifetimes. Hono reattach adopts the surviving worker's
snapshot as authoritative. When the provider runtime has ended, a cold launch
instead inherits `SessionMetadata.effectiveLaunchSettings`. Persisting an
identical reattach snapshot is an equality-aware no-op, so a Hono generation
change does not manufacture a settings revision or rewrite metadata.

### Attachment, fencing, and deadlines

One server generation controls a worker at a time. Attach and detach use the
wrapper-issued server generation plus the private wrapper-lifetime credential.
The host refuses concurrent controllers, stale generations, unknown canonical
session ids, incompatible protocol versions, and incompatible launch-source
identities. Launch-source identity binds the canonical checkout plus the
content-addressed dev-launcher/host/worker import graph and its dependency
resolution files. A changed imported provider module therefore requires a host
restart instead of silently attaching current Hono code to a stale owner.

Intentional Hono detach, controller-socket loss, and an unconfirmed claim each
start a bounded replacement attach deadline. The owning wrapper reports
reload progress over IPC after the backend exits and just before it starts
the replacement. On each report and when a new server generation registers,
the host refreshes the attach deadline once for each
claimable non-auxiliary detached runtime (preserving its detach reason) so
multi-session reattachment gets a fresh window instead of sharing one deadline
with teardown and startup. Routine `list`/`inventory` or `claim` calls and
re-registrations of the same generation do not extend detached deadlines, and
unbound runtimes without a `providerSessionId` are not refreshed, so orphaned
or unclaimable workers are still reaped once the deadline expires. Claiming
alone does not clear the deadline: the replacement must finish the worker
attach and explicitly confirm it to the host. Startup reattachment runs with
bounded concurrency in retained-runtime-only mode (without capacity
preemption): if a listed worker is no longer claimable when reached, reattach
marks startup incomplete rather than cold-launching a fresh worker, and skips
cold transcript reads that only cold launches consume. A claimed worker is also
subject to YA's ordinary verified-idle policy through its `Process`; if no
replacement completes the attach, the host deadline is authoritative. An empty
host has no per-session polling or retry loop.

Terminal cleanup is layered:

1. ask the worker to abort its `AgentSession` and settle pending callbacks;
2. wait a bounded cooperative grace;
3. TERM the worker process group;
4. KILL it if still alive; and
5. verify the group and its registry/socket artifacts are gone.

The wrapper receives every worker process-group id from the host and performs
the same final sweep if the host itself fails. EOF on the host's inherited IPC
channel is terminal owner loss, never a reload signal.

Each reported native process group is paired with the start time of its leader
from `/proc`. The host and wrapper verify that identity before signaling it, so
a stale registry entry cannot kill an unrelated process after PID reuse. If a
leader exits while its original descendants remain in the group, the missing
leader does not prevent cleanup of those descendants. Identity is verified once
per stage rather than re-checked immediately before the signal: a group whose
last member exits in that window is already in the state the stage was asking
for, so the sweep treats it as cleaned up instead of failing the shutdown.

### Routing decision

Routing is evaluated on every provider launch, including a durable resume:

| Launch | Runtime backend |
|---|---|
| Any provider, shared host available | shared provider host |
| Shared host unavailable or incompatible | Supported boot attaches or starts the host; if that fails, ordinary in-Hono provider plus a non-dismissible degraded banner. |

The retained Codex setting does not participate in this decision. A runtime
keeps the owner selected when it launched until it reaches terminal cleanup.

Before an eligible Hono detaches, it serializes and flushes the current standing
permission mode and launch settings within a short bounded timeout (4 s) on
`SIGHUP`. If that preparation times out or fails for a reload-detachable hosted
runtime, shutdown marks the reload non-orderly (`orderly = false`, skipping
queue-handoff commit) and proceeds to detach only when durably committed launch
settings already match live policy; otherwise it aborts that session rather
than retaining a callback under stale policy. If explicit detach fails after
being attempted for a hosted runtime on `SIGHUP`, shutdown likewise marks the
reload non-orderly without calling `abort`, allowing controller disconnect to
detach the generation. Non-`SIGHUP` stops and non-hosted or non-detachable
sessions keep the abort fallback on preparation failure. Reattachment prefers
the durable standing permission mode over the worker's original launch mode.
The attached worker snapshot also supplies its active-turn state, so
acknowledged activity does not disappear into a transient idle controller after
replacement.

## macOS source runtime boundary

The macOS port uses the shared host/worker protocol with Node source checkouts.
Its availability probe reads the current process identity before starting a
host. Windows Node source checkouts use the same protocol opt-in (see the
Windows wrapper and host boundary below). Windows and macOS Bun,
compiled/package servers, and Desktop retain ordinary
in-Hono ownership; their hosting enablement requires separate native evidence.
`--watch` does not promise continuity. Existing ordinary sessions cannot migrate
into hosted workers, and volatile input remains a seamless-reload blocker.

Process identity is shared by discovery, host cleanup and the development
wrapper. Linux retains its `/proc/<pid>/stat` start-time identity. On macOS,
`/usr/bin/osascript` runs a fixed JavaScript/Objective-C bridge to the system
`proc_pidinfo(PROC_PIDTBSDINFO)` function. The public 136-byte `proc_bsdinfo`
record supplies PID and microsecond start time; the bridge includes zombies so
an unreaped child is not confused with inaccessible metadata. See Apple's
[record definition](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/proc_info.h)
and [process-info implementation](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/proc_info.c).

This integration needs no compiler, Python installation, native addon, binary
packaging or install-time build. Both arm64 and x64 use the fixed-width ABI;
native CI must exercise each architecture. Each read has a one-second deadline
and 4 KiB output limit. Invalid/partial output, inaccessible metadata and probe
failure refuse ownership; they never mean absence. Only a missing process
confirmed by the OS is absent. Changed identities are never signalled and
failed cleanup retains its registry/descriptor state. Original process groups
remain cleanable after their leader exits because Unix retains the group ID
while its descendants belong to it. Idle hosts add no identity polling loop.

The [provider host directory](provider-host-api.md#current-topology-and-protocols)
is shared by the wrapper, standalone host and local tools across profiles.
The home default keeps live discovery files out of the system temp directory.
Linux also protects the descriptor, token and locks in its XDG runtime
directory from age-based cleanup. Set `YEP_PROVIDER_HOST_RUNTIME_DIR` to a
short private directory on a local filesystem if the home is shared or a
socket path exceeds the platform limit (103 UTF-8 bytes on macOS, 107 on Linux).

A wrapper-owned host survives API reload and wrapper HUP. Terminal INT/TERM
or wrapper IPC loss shuts it down. A separately foreground-owned host survives
an attached wrapper's shutdown; its own INT/TERM/HUP shuts down its workers.
On Mac, source-server attach-or-start gives a newly started host an inherited
IPC owner, so loss of that source launcher ends the host lifetime. Attaching to
an existing host does not transfer terminal ownership. Linux's obsolete-bind
provenance reaper remains Linux-only: a Mac bind collision cannot authorize
killing another development instance.

A failed host ensure advertises the existing `providerHostDegraded` field.
Its notice reserves space in the shared navigation shell so headers, settings
and session input remain reachable on desktop and phone. Older servers that
omit the field retain the existing no-notice fallback; no new client contract
or capability field is required.

## Retired Codex-Native Runtime Boundary

The development wrapper formerly owned a separate **Codex lifecycle host**
beside the replaceable server. This section records the retired design and its
evidence; it is not a current runtime path:

```text
scripts/dev.js (stable for one dev-server launch)
  |
  +-- Vite
  +-- Hono server generation N       <--- replaced on API Restart / SIGHUP
  +-- Codex lifecycle host
       |
       +-- app-server + private socket for session A
       +-- app-server + private socket for session B

scripts/dev.js starts Hono server generation N+1
                              |
                              +--- claim A/B, connect, thread/resume
```

The host is a private registry, launcher, watchdog, and reaper. It is not
another public YA server and does not proxy normalized provider events. The
Hono generation connects directly to Codex app-server over its supported Unix-
socket WebSocket transport. Provider-native running-thread state is the v1
replay mechanism; no parallel YA event log or generic `AgentSession` protocol
is introduced.

The host is a dedicated child process so it can observe an inherited owner pipe
and reap runtimes if the wrapper disappears. The wrapper must also observe host
exit and retain enough PID/process-group facts to reap an app-server if the
host fails. The feature is advertised only when this two-sided owner-loss
cleanup and its capability probe succeed.

The canonical YA session id remains the public key. Codex thread ids, runtime
ids, socket paths, PIDs, and wrapper/server generations stay internal. Starting
a new Codex thread may temporarily precede canonical session-id resolution, so
Hono records the final YA session id synchronously and binds it to the host
runtime before exposing the completed `Process` launch. The Codex client keeps
its provider-native thread id inside the surviving protocol owner.

### Runtime registry

The registry is scoped to one wrapper lifetime. It is not restart persistence:
ordinary provider history remains the durable resume source after the wrapper
has ended. The design shape below names information that later production-grade
or cross-wrapper persistence could require:

```ts
interface ReloadSafeCodexRuntimeEntry {
  hostProtocolVersion: number;
  runtimeId: string;
  wrapperInstanceId: string;
  attachedServerGeneration?: string;
  sessionId?: string; // canonical YA-visible id after launch canonicalizes
  codexThreadId?: string;
  projectId: string;
  projectPath: string;
  launchFingerprint: string;
  appServerPid: number;
  appServerProcessGroupId: number;
  socketPath: string;
  state: "starting" | "attached" | "detached" | "closing";
  startedAt: string;
  viewerAttached: boolean;
  unviewedSince?: string;
  detachedAt?: string;
  attachDeadlineAt?: string;
  idleDeadlineAt?: string;
}
```

The implemented wrapper-lifetime registry keeps the smaller subset required
for direct reattach: runtime and YA session ids, project path, socket path,
PID/process group, attachment generation/state, launch time, viewer state and
no-viewer anchor, reattach settings, cleanup paths, and its bounded attach
timer. The private runtime directory and token fence entries to one wrapper
instance. A host protocol bump fences Hono code that can no longer interpret
the registry. The broader separations remain load-bearing for any future
persistence beyond one wrapper lifetime:

- YA session identity versus Codex thread identity;
- wrapper, Hono server, and provider process generations;
- discovery metadata versus the secret needed to control the host;
- provider transcript position versus YA projection/dedup state; and
- provider process liveness versus active-turn liveness.

Registry and socket state live in a mode-`0700` runtime directory owned by the
YA user. Socket creation and stale-socket cleanup must resist symlink/path
replacement. Control secrets travel through an inherited private pipe or an
owner-only file, never process arguments or public diagnostics. Nothing binds a
LAN interface.

Viewer-state retention is an additive lifecycle capability under host protocol
v1. A replacement Hono can still attach to an already-running v1 host that
lacks it, using generation-local no-viewer timing until the wrapper is
terminally restarted and loads the capable host. New hosts advertise the
capability and older Hono generations ignore the extra runtime fields.

### Attach and single-controller fencing

One Hono generation controls a runtime at a time:

1. The wrapper accepts reload intent, stops admitting a second reload, and asks
   generation N to quiesce public work and detach its Codex socket clients.
2. The wrapper waits for generation N to exit before starting generation N+1.
   It never overlaps two YA controllers for one runtime.
3. Generation N+1 claims each compatible registry entry using its server
   generation id and the host control credential.
4. It validates the runtime id, YA session id, current controller generation,
   and host protocol, then returns the original project path and reattach
   settings. The command, environment, and Codex process remain fixed inside
   the same wrapper lifetime rather than being relaunched.
5. It connects to the private app-server socket and calls `thread/resume`.
   Codex returns the running-thread snapshot and replays pending server
   requests, including approvals.
6. YA reconstructs one `Process` projection and resumes ordinary client
   subscription catch-up under the same canonical YA session id. The active
   snapshot is not a second event log: completed items converge through the
   provider-durable REST catch-up triggered by reconnect, while only
   result-backed items whose snapshot status is explicitly `inProgress` are
   restored into the new live stream before later provider deltas arrive.

Codex supplies no YA event cursor. Events emitted while Hono is absent must be
present in the running-thread snapshot or subsequent provider persistence; the
smoke must prove this before the path is called reload-safe. If the native
snapshot lacks a required observable state, v1 stops there rather than adding
an implicit shadow transcript.

YA-only launch facts needed for reattach—selected configuration, permission
mode, project path, and initial canonicalization mapping—stay in the
wrapper-lifetime registry or surviving owner. Direct, deferred, or other
volatile Hono queue state remains a blocker unless a later change moves that
state under a durable owner. Replaying only assistant text would recreate the
current split-brain failure in a subtler form.

### Wrapper/host control protocol

The private control surface is deliberately smaller than `AgentSession`:

- launch one eligible Codex app-server and atomically bind its final identities;
- list compatible runtimes for one Hono generation;
- claim and release a runtime connection;
- record verified runtime lifecycle transitions and their deadlines;
- read process/socket ownership and bounded-lifecycle status;
- terminate one runtime with verified process-tree cleanup;
- request Hono reload through the wrapper; and
- shut down the host and every runtime within a bounded deadline.

The Hono server remains responsible for public authorization, REST/WebSocket
contracts, provider normalization, approvals, session lists, queues, and client
fan-out. The lifecycle host owns only spawn, discovery, wrapper-lifetime
continuity, and teardown.

## Turn Completion And Teardown

The survivor should not become an immortal provider daemon.

The combined lifecycle owner keeps three independent deadline classes:

- the ordinary verified-idle reap deadline, using YA's configured idle policy;
- the replacement-server attach deadline after detach, controller loss, or an
  unconfirmed claim; and
- the terminal drain deadline after wrapper shutdown or owner loss.

Active and waiting-input sessions are presumed live. They remain visible in
the sidebar and are never terminated by a viewer-absence deadline, including
when an active turn runs unattended for days. Provider silence may change the
session's liveness diagnosis and UI, but it is not an idle boundary and does
not make the process eligible for this reaper. Explicit provider retention
likewise blocks idle reaping.

Only a truly idle process is eligible: its process state and conservative
liveness result are both idle, and no feature, prompt-cache lease, or provider
retention owns it. Expiry uses the same provider abort path as explicit session
teardown; a hosted proxy therefore enters the host's bounded
cooperative/TERM/KILL cleanup rather than leaving the worker alive.

Expiry starts a closing transition; it does not release the Hono registry entry.
The closing `Process` rejects new direct and deferred input, and `Supervisor`
retains its session mapping and `owner: "self"` projection until PID, provider,
or iterator evidence positively verifies shutdown. If cooperative or escalated
shutdown cannot be verified, the terminal error remains the registered owner and
blocks resume, reactivation, and configuration replacement. A later explicit
abort may retry verification; only its verified success emits completion and
releases the registry entry.

Viewer presence is session-local. A mounted live-session stream holds a lease
only for its own provider process, independently of whether it requests live
provider deltas. Multiple tabs viewing the same session are reference-counted;
a mounted background tab still counts because browser document visibility is
not a termination signal. Opening that session cancels its pending idle
deadline. After its last viewer leaves, an eligible idle process receives a
fresh full grace; a process that becomes idle later receives its full grace
from that idle transition. Global app activity streams and views of other
sessions do not renew the deadline.

Both reload-safe hosts retain each runtime's own first/last-viewer transition.
Each process's `ProcessViewerLifecycle` owns one
latest-desired-state publisher alongside its viewer lease and idle deadline. A
provider callback completes only after its host accepts that exact state,
failed writes retry with bounded exponential backoff, and a newer transition
supersedes any queued retry without waiting for it. A stale completion can
acknowledge only the value it actually wrote; the reconciler immediately
publishes a newer desired value. Terminal teardown cancels timers and fences
late completions. Reload detach gives the final no-viewer write a short bounded
courtesy window, but viewer telemetry cannot block lifecycle teardown.

The lifecycle owner reports idle expiry through one `onIdleReap` boundary.
`Process` retains provider iteration, abort, and positive teardown
verification; the lifecycle owner keeps the ownership fence raised until that
verification succeeds.

Reattach returns that runtime's existing no-viewer anchor to the replacement
`Process`;
claiming a runtime or losing its controller preserves the viewer-absence
evidence. The replacement generation re-establishes idle eligibility from its
attached provider state, so the best-effort idle grace may restart across
reload. A real viewer reconnect refreshes only that session's runtime.

### Configurable idle-reap courtesy

`idleReapHours` is the server-wide number of idle hours after which a harness
process may be reaped. It is a finite floating-point value and defaults to
`1`. Negative values disable default idle reaping. Zero makes a truly idle process
immediately eligible, but this remains a best-effort cleanup threshold rather
than a promise to terminate at an exact wall-clock instant.

Settings > Providers exposes synchronized numeric and range controls. The
slider's `-1` position is visibly labeled **Never**, followed by the numeric
`0–72` hour range; the synchronized numeric field displays `-1` at that notch.
The numeric field accepts fractional hours within the same range. All negative
input is normalized to the canonical `-1` value, keeping the discoverable hint
and persisted representation stable.

An explicitly configured legacy `IDLE_TIMEOUT` remains authoritative until the
user deliberately saves `idleReapHours`; that save is the opt-in that moves
the deployment to the persisted setting. Changes apply to existing processes:
idle timers are recalculated from their current idle/no-viewer anchor, while
active and waiting-input processes remain unaffected. Each idle grace retains
one absolute deadline. A deadline beyond Node's maximum single-timer delay is
armed in bounded chunks, so a long legacy `IDLE_TIMEOUT` cannot overflow into
near-immediate teardown.

Agent API v0 creates use the earlier of this deadline and estimated prompt
cache expiry plus 60 seconds. The optional server setting
`idleReapAtCacheExpiry` applies the same cap to other launches. The billing
monitor uses the latest root usage or cache refresh, falling back to the
provider/model retention window from idle settlement when telemetry is
missing. Unknown windows leave the server deadline alone. A viewer leaving
starts another idle grace but cannot extend the cache shelf.

The API's explicit `idleTimeoutSeconds` replaces both limits for that
session, even with **Never** selected. The saved creation carries the
override through queueing, dispatch retries, hosted reattachment and cold
resume. Neither an expired cache nor a zero timeout
overrides the eligibility checks below.

An idle process that is temporarily ineligible because another owner retains
it, or because input for it is being prepared, is rechecked periodically. An explicit retention-release signal starts a
fresh grace. With a cache cap, a release or last viewer departure allows
at least a minute for follow-up work or reconnect, bounded by the server
timeout. Explicit zero still requires the provider to signal pending work
before releasing retention. The periodic check is the backstop for sources
without such a signal. Rechecks use a nonzero interval even when the configured
grace is zero, avoiding a busy timer loop.

The `idle-reap-hours-setting` identity owns `GET /api/settings`,
`PUT /api/settings`, and `settings.idleReapHours`. Since the 2026-10-29
retirement, the setting is part of the v0.8.0 client baseline and its Providers
control no longer waits for a per-setting capability. Stored values and the
existing unsaved-field environment precedence remain unchanged. Older hosts
should update or use their bundled client.

Once Hono detaches or disappears for reload, its `Process` no longer owns the
no-viewer timer. The host's [replacement attach deadline](provider-host-api.md#current-topology-and-protocols)
becomes authoritative. It defaults to 90 seconds on Windows and 30 seconds
elsewhere, so server absence cannot leave the runtime alive indefinitely.
Terminal expiry terminates the app-server, verifies its owned process group is
gone, removes its socket and registry entry, and leaves provider persistence as
the later resume source.

After intentional reload detach, the runtime may preserve an active turn or
pending provider request only through the bounded attach grace. If no compatible
replacement attaches, the host requests interruption when possible and enters
the same terminal signal ladder. It never waits without a deadline for a turn,
retry, background tool, or approval to settle. Pending approval is replayed
after a successful attach and is never auto-approved; after attach timeout it is
interrupted/terminated rather than kept forever.

If the runtime dies mid-turn, YA surfaces owner loss as a terminal provider
error/interruption. It does not silently resume and risk two writers.

### Reload versus terminal shutdown

The wrapper owns one explicit state machine:

| Input | Wrapper transition | Provider runtime action |
|---|---|---|
| API Restart | `running` → `reloading` | keep eligible runtimes alive |
| `SIGHUP` to wrapper | same as API Restart | keep eligible runtimes alive |
| unexpected Hono exit | `running` → bounded `recovering` | keep alive only through recovery deadline |
| `SIGINT` / `SIGTERM` | any state → `shutting-down` | interrupt/drain, then reap |
| Authenticated wrapper `shutdown` request | any state → `shutting-down` | interrupt/drain, then reap |
| wrapper/host control loss | any state → bounded owner-loss shutdown | reap |

The in-app API uses an acknowledged private request to the wrapper. `SIGHUP` is
an operator alias for that transition, not the whole protocol. The wrapper
coalesces repeated reload requests, and each selected `Process` synchronously
rejects new input once its volatile-queue blocker check passes. The wrapper
waits for the old generation to detach and exit, then starts exactly one
replacement. It never forwards HUP to Codex app-server.

Delayed exit notifications from a retired backend generation must not start
recovery or shut down its replacement. On Windows, a registered backend can
attach a persistent connection to the wrapper's authenticated loopback
control server. The wrapper sends reload or shutdown over that backend's
connection and allows up to 15 seconds for it to exit. If control attachment
fails, the backend continues startup and the wrapper uses its platform's
existing signal or tree-termination fallback. Windows tree termination targets
a registered backend PID directly only when its creation identity still
matches. The wrapper reaps any remaining launcher after a graceful backend
exit. On terminal shutdown it keeps the control server open through backend,
host and frontend cleanup.

An opt-in Windows Node source checkout running the non-watch wrapper can
preserve hosted sessions across Hono reload. A verified, live provider host
that temporarily stops answering keeps its sessions while discovery retries.
A dead wrapper releases its owned provider host through the host's IPC lifetime
lease. Named Jobs contain workers and their descendants. Runaway read-only
Job queries time out for the caller while the helper retains its Jobs. A
timeout with an uncertain Job mutation shuts down the helper and reaps its
armed Jobs. Windows watch mode disables hosting. Linux and macOS watch mode
preserve the backend's provider-host policy.

### Development bind takeover

Every process spawned beneath `scripts/dev.js` carries a non-secret dev
instance marker: one random instance id, the normalized main-server bind, and
the canonical source root from which that process was launched. Bind identity,
not source identity, decides cleanup eligibility. A test server on another
port is unrelated; a prior YA process carrying the bind claimed by the new
server is obsolete even when it came from another worktree or checkout.

Intent alone does not authorize cleanup. The new Hono generation reports its
actual localhost `onReady` bind through the authenticated wrapper control
channel. The wrapper verifies that the reporting PID and generation are the
registered backend and that the acquired host/port normalizes to the launch
bind. A failed or different bind reaps nothing. After successful acquisition,
Linux startup finds same-user processes carrying the same bind marker, excludes
the current instance id, and revalidates each PID, start time, instance id, and
bind immediately before signaling it. No project-local registry or PID file is
created.

Prior processes first receive `SIGTERM`. Same-source survivors enter the
ordinary bounded shutdown escalation after 10 seconds. Processes from a
different or unknown source root receive up to 60 seconds from the first TERM
before `SIGKILL`; source identity affects grace only and never grants an
exemption. The wrapper verifies that no matching marked process survives the
force deadline and logs cleanup failure if one does.

YA-owned work must tolerate this bounded terminal treatment. No provider,
indexer, test helper, or future background facility may make correctness or
user-data safety depend on a development process being indefinitely
unkillable. Cooperative shutdown may persist durable state and interrupt work;
after its deadline, provider persistence and ordinary resume are the recovery
source. Legacy processes launched before the marker contract require explicit
operator cleanup, but every newly marked descendant—including persistent
runtime hosts and their provider children—is in scope for a later bind
takeover.

On terminal shutdown the wrapper first disables respawn and new runtime
launches. It gives a live Hono generation a short opportunity to flush durable
state, interrupt active turns, and close provider connections, then orders the
host to stop every runtime. For each Unix-socket Codex app-server the bounded
escalation is:

1. request `turn/interrupt` when a turn is known active;
2. send `SIGTERM` and wait a configured grace;
3. send a second `SIGTERM`, using Codex's forceable socket-server shutdown;
4. send `SIGKILL` only if the process group still exists; and
5. positively verify the process group and socket are gone.

The wrapper awaits host, Hono, and Vite cleanup up to its own outer deadline;
it does not call `process.exit` immediately after sending signals. A failed
verification is logged as a shutdown failure with the surviving PID/process
group, never reported as clean success.

Before teardown, the provider host captures exact launch recipes only for live,
identified, claimable runtimes. It publishes the bounded private recovery
record only after every owned worker, provider process group, and retained
provider resource has stopped successfully. The next host unlinks the record
before accepting work and accepts it only if that host started within five
minutes of the recorded stop. Crash recovery removes any marker instead of
rolling it forward. A local opted-in turn may then relaunch one exact target;
this is ordinary provider-native resume for a new turn, not continuity of an
interrupted turn.

The host watches an inherited wrapper-liveness channel. EOF enters the same
bounded terminal path. The wrapper watches host exit and can reap reported
runtime process groups if the host fails. A stronger systemd/cgroup or Linux
parent-death mechanism may reinforce this, but it does not replace the explicit
protocol and verification.

A host with no sessions has no per-session polls, watches, heartbeats, or retry
loops. One idle control socket for the wrapper lifetime is permitted.

## Runtime Generations And Fresh Code

### Built client for everyday source-checkout use

`pnpm dev --built-client` serves production client chunks directly from Hono,
without a Vite development server. Ordinary `pnpm dev` retains HMR. The built
mode still runs the backend from source, keeps the manual reload API and source
change notification, and preserves the provider-host lifecycle above. Hono uses
`NODE_ENV=production` in this mode, so development-only debug routes are absent.

Startup builds before admitting the backend. Each requested reload checks the
client build's inputs and output. Unchanged inputs and intact output reuse the
wrapper's current build; otherwise it builds into a separate directory while
the incumbent backend remains available. Hono is replaced only after successful
preparation. A failed build, or an input change detected across the build, keeps
the incumbent backend and client. Source client edits therefore appear after a
successful reload and browser refresh, rather than on each file save.

The input fingerprint hashes file contents, including additions and deletions,
under client `src`, `public`, `preboot`, shared `src`, and dependency `patches`;
client/shared top-level files cover HTML, Vite plugins, configuration and env
files. Root package/workspace/TypeScript/package-manager configuration and the
pnpm source/installed lockfiles and install metadata also participate. Changes
to the Git-derived app version, runtime identity or build environment invalidate
reuse. Package installations are identified by their lockfiles and pnpm install
metadata; hand-editing installed dependency code requires a wrapper restart.
New build inputs outside these roots must join the fingerprint inventory.
The client build environment is captured before runtime control credentials are
added, and remains fixed for the wrapper lifetime. No environment values or
source contents are stored in the cache record, only hashes.

All emitted files are checked before reuse; missing or altered output forces a
rebuild and is not carried into the new generation. Input checking and build
preparation report elapsed milliseconds under `[ClientBuild]`. This optimization
does not defer metadata initialization or provider recovery, and a fresh wrapper
still builds once. An existing wrapper must restart to adopt this behavior;
replacing Hono alone leaves the old wrapper code running.

The static server revalidates HTML and gives hashed assets immutable browser
cache headers. Each generation also carries its predecessor's original assets
so an already-open tab can load a previous lazy chunk across one reload.
Retention is bounded to those two asset generations; older tabs may need a
refresh after further reloads. Build directories belong to the wrapper under
`node_modules/.cache/ya-client/`; replaced directories and normal-shutdown
builds are removed. Separate wrappers never write the same directory.

**Design decision:** reuse only the incumbent wrapper's verified build, rather
than adding a cross-wrapper disk cache. This removes unchanged-reload build work
while retaining existing directory ownership, bounded asset retention and
cleanup. Content hashes avoid accepting same-size, preserved-mtime source edits.

For a local built `/new-session` document, HTML parsing starts module preloads
for the app shell, navigation layout and New Session page plus their static
imports. The build derives hashed URLs from its emitted chunk graph; dynamic
imports stay lazy and other routes do not acquire this graph. The configured
base path applies to both route matching and asset URLs. The inline preload
script is included in the production CSP hash pass. Preloading only fetches
code: normal imports, authentication and query owners still govern execution
and data. Development HMR and the hosted entry keep their existing loading
paths.

**Design decision:** use the existing production build and static server rather
than optimizing the development module waterfall or adding local HTTP/2/TLS.
This trades client HMR for fewer requests and browser caching, without changing
API contracts or requiring certificate setup.

An isolated Linux Chromium check on 2026-10-09 used fresh browser contexts and
mock provider data. Development mode requested 703 scripts, versus 68 for the
built client. Form readiness was 5010/1907/1986 ms versus 981/522/582 ms over
three loads; the build took 17 seconds. These are diagnostic observations on a
contended host, not a production latency guarantee. Sequential typing and
immutable asset headers passed; wrapper/browser cleanup left no probe processes.

### Provider code generations

The app-server necessarily finishes an active turn using the Codex binary,
environment, outer sandbox, and launch configuration under which it started. The
replacement Hono generation may change YA normalization or fan-out code, but it
must not mutate process-scoped launch facts while adopting the existing thread.

The implemented handshake carries a protocol version, a private
wrapper-lifetime credential, and the Hono generation. The host retains the
original launch snapshot with the runtime. A compatible replacement may
attach; an incompatible replacement cannot claim the runtime, and the host's
attach deadline terminates the unclaimed owner rather than starting a second
writer.

Source changes inside `scripts/dev.js` are not reload-safe. The banner cannot
replace the wrapper; applying such changes requires an explicit terminal
wrapper restart. Changes to `scripts/provider-runtime-host.mjs` and the local
modules it imports are applied on Linux by a rolling rollover and elsewhere by
that same restart. A provider-adapter or Hono edit is neither: it reaches new
workers after an ordinary reload.

### Rolling provider-host rollover

A server normally uses one provider host, the **base** host that its wrapper
or `pnpm provider-host` owns. On Linux a running server can start a second,
current-code host beside an outdated one and send new work to it. Existing
workers keep running where they are, so a rollover interrupts no turn. It
needs only a reloaded server: an older running wrapper and base host take part
unchanged. Slot files, adoption checks and the `retire` operation are specified
in the [provider host API](provider-host-api.md).

A rollover runs when requested with `POST /api/dev/provider-host/rollover`.
With the server setting `providerHostAutoRollover`, which is off by default, it
also runs when the setting is turned on and after each server start, once
retained workers have been reattached. A host is outdated when its recorded
digests of the host script and its imports differ from the source checkout, or
when it recorded no import digest. If the live host is current, a rollover
starts nothing.

Hosts have two roles:

- The **active** host takes every new launch and cold resume.
- A **draining** host keeps the workers it has and gets no new ones.

`GET /api/provider-host/status` reports the active host at its top level and
all hosts, with their roles, under `rollover`. `GET
/api/provider-host/runtimes` labels each worker with its `hostId` and
`hostRole`.

The new host runs headless with `--rolling`, in a subdirectory of the base
runtime directory named `r-` and eight hex digits of its import digest.
Concurrent rollovers to the same source share one host. Rules that hold
throughout:

- Two outdated hosts with provider work block a third start. Workers
  (including closing workers), launches and turns count on every host.
  Retained groups and project services count only on rolling hosts because
  the wrapper keeps those resources on the base for its entire lifetime.
  At the limit the newer host stays active and status reports
  `deferredReason: "at-host-limit"`. An empty active host also stays
  available until a replacement registers.
- A session has at most one worker across all hosts. A launch is refused while
  another host has, or might still have, a live or closing worker for it.
- Legacy hosts can hide unbound or closing workers from their runtime list.
  If the list length disagrees with the runtime count, the server retries
  both reads twice, 100 ms apart. A persistent mismatch defers rollover
  with `hidden-runtime-ownership` and blocks launches on another host.
- After a failed discovery or lost registration, the next launch, submission
  lookup or session turn rechecks the base and rolling slots without spawning
  a host. Concurrent requests share a check. Failed checks keep new launches
  fenced and allow another attempt after two seconds. A healthy check
  restores routing without a manual rollover.
- Each host is reattached independently after a reload, so one slow host does
  not use up another's attach deadline. Base registration, status and list
  requests have 15 seconds to accommodate server startup stalls.
- Shared project apps and retained process groups, such as Claude Gateway
  services, stay on the base host in every state. They must outlive any
  rolling host.
- A sandboxed worker sees none of the hosts' sockets or credentials.

A server never signals a host or shuts down the base host. It asks a rolling
host that is no longer active to `retire`. That host refuses new launches at
once, exits when its last worker, launch, turn and process group is gone, and
removes its directory. A rolling host with no work and no registered server
exits after 60 seconds. Hosts not started with `--rolling` refuse `retire`.
Terminal wrapper shutdown stops every host.

Other platforms report `deferredReason: "unsupported-platform"`. macOS keeps a
single host because a server-started host there is owned over IPC, and a second
one would have no owner after that server exits.

### Moving idle sessions to the active host

An outdated host drains sooner if its idle sessions leave it. When a turn
arrives for an idle session on a draining host, YA stops that worker, verifies
that it is gone, and resumes the session on the active host with the turn. The
session keeps its id, transcript, model, effort, permission mode and other
launch settings. A client that sent the turn to a live session sees the same
`restarted: true` response as for a settings change that needs a restart. If
another launch takes the freed worker slot first, the turn waits in the worker
queue and the response has no `processId`.

Moving is only an optimization. If any condition is not met, or a check fails,
the turn goes to the worker that is already running and the worker is not
stopped:

- The session is verified idle: no turn, question, queued or deferred input,
  retained background work, pending compaction or configuration change, and no
  other input being prepared.
- The provider is Claude, Claude Gateway, Claude Ollama or Antigravity. Codex
  stays, because its background terminals do not count as retained work, so an
  idle worker can still be running one.
- A cold resume would succeed: the project folder, the provider executable and
  the session's own exact native transcript exist, a saved creation has
  confirmed its first input, and a routed session's account is available.
- The active host answers, is not retiring, and supports what a relaunch
  needs. A worker slot will be free, and memory admission would accept the
  launch without counting what stopping the worker frees.
- Before stopping the worker, the server can verify runtime ownership on
  every other host using the same check as a cold launch.

These also stay on the running worker: slash commands, compact-first resumes,
and session wakes, which carry no launch settings to relaunch with. Only a new
turn moves a session. Reattaching, recaps, forks, steering and recovered queues
do not.

Turns that arrive during a move wait for it and then go to the new worker, in
no case to the one being stopped. If the stop cannot be verified, the turn
fails, nothing is relaunched, and the session stays fenced as an unverified
teardown, as after any failed stop.

The server logs `draining_host_idle_transition` with both host ids before each
stop. At debug level, `draining_host_idle_transition_skipped` gives the reason
a check kept a session in place.

## Provider Backends

### Retired Codex native host

The retired design was validated against Codex CLI 0.146.0. That source exposed
several pieces that substantially lowered the first experiment's risk:

- `codex app-server --listen unix://PATH` is a supported WebSocket-over-Unix-
  socket transport; the ordinary loopback WebSocket listener remains marked
  experimental/unsupported.
- `ThreadResumeParams` says that resuming a running thread rejoins the live
  thread rather than loading a second copy.
- the running-thread resume response merges the active-turn snapshot into
  returned history and replays pending server requests, including approvals,
  to the new connection;
- connection cleanup removes the subscriber but leaves the thread listener
  consuming provider events; and
- the listener's unload path explicitly refuses to unload while the agent is
  running, then unloads an idle thread with no subscribers after its delay.
- for non-stdio transports, first `SIGINT` or `SIGTERM` enters a graceful drain
  and a second forceable signal exits even with active turns; `SIGHUP` is
  graceful-only, and repeated HUP deliberately never forces exit.

These claims are verified from the pinned checkout under
`references/codex/codex-rs/app-server/` and
`references/codex/codex-rs/app-server-protocol/`, especially the app-server
README, `ThreadResumeParams`, the running-thread resume path, and WebSocket
disconnect tests. They establish upstream capability, not YA integration.

The first implementation kept one app-server per YA runtime entry. YA's outer
Bubblewrap session sandbox, environment, launch configuration, and
owned-tree teardown are process-scoped. Sharing one daemon is outside v1; it
would require a separately proven isolation partition and teardown contract.

The native implementation connected `CodexAppServerClient` to a host-launched
socket, discovered the same thread after server replacement, normalized the
running snapshot, restored control callbacks, and retired the app-server after
idle or any bounded terminal path. Its implementation has been removed; the
shared worker now owns the ordinary Codex adapter.

### Shared worker providers

Claude's CLI process is not the owner YA needs to recover. The Claude Agent
SDK `Query` in `ClaudeProvider.startSession` owns message streaming, dynamic
model/effort controls, `interrupt`, liveness probes, and the `canUseTool`
callback. The query and its promises cannot be recreated around an arbitrary
surviving CLI PID.

A Claude-capable runtime worker therefore runs the provider adapter and SDK
query itself. The replacement server attaches to that YA worker. The same
boundary applies to ACP clients, Pi's RPC client, OpenCode's HTTP/SSE server,
and turn-scoped Gemini and Codex OSS transports: the worker owns the adapter's
complete state while Hono owns only the proxy.

The shared architecture is implemented for each adapter. Each adapter earns a
completed provider-specific reload-safe validation claim only after its smoke
proves:

- the turn continues with the server connection absent;
- current-turn state and pending input can be reconstructed;
- control is single-writer after reconnect;
- completed output is neither lost nor duplicated; and
- idle teardown leaves no provider or transport process behind.

Antigravity earned the claim on 2026-11-23 (plan 195 step 9) on macOS arm64,
with real `agy` 1.5.13 and 1.5.14 against the scripted model, through the real
wrapper, host, worker and backend
(`packages/server/test/native-app/app-antigravity-hosted-reload.test.ts`). A
turn streams with no backend at all (the wrapper held, the backend killed),
and its output appears once after the replacement attaches. A permission
request pending across a reload is answered once on the replacement and
`agy` writes once; a patient message queued before it is delivered once; a
steer after reattach reaches the same turn. Model and effort, Stop, a queued
`/compact` with the message behind it, and a second scheduled reload each act
once, on the same worker and `agy`. A detached wake that starts and ends with
no backend is shown once and settles. Idle reap leaves no worker or `agy`
process, and the conversation resumes afterwards. Its window stays in the
worker; what the backend reads of it, and how a replacement rebuilds that, is
in [Antigravity in the Provider Host](antigravity.md#in-the-provider-host).
Linux x64 passed on 2026-12-19 with `agy` 1.6.1; no hosted CI result is
recorded.

## Compatibility Setting And Platform Gate

The server continues to accept, store, and return
`codexReloadSafeSessions`. Current routing ignores it, current clients do not
render it, and the native-host availability capability is no longer
advertised. Its capability ids remain reserved for their original meanings.

The shared host is enabled by default on Linux Node source checkouts under the
non-watch development wrapper. macOS and Windows Node source checkouts default to ordinary
in-Hono provider ownership and opt into the shared host with
`YEP_PROVIDER_HOST_ENABLED=true`. An explicit false disables automatic host
discovery and launch. The explicit `pnpm provider-host`
foreground command remains available, but a server attaches to it only when
its provider-host policy is enabled. Host capability requires:

- a supported platform/runtime and successful native process-identity probe;
- launch through the recognized development wrapper or foreground host;
- the exact compatible host protocol;
- a private, connectable runtime socket;
- wrapper-generation registration for Hono control; and
- bounded owner-loss cleanup owned by the host and its terminal owner.

Windows and macOS Bun, compiled servers, Desktop, and intentionally disabled
source launches retain ordinary in-Hono provider ownership. Enabled supported
direct source launches attach or start the host instead of silently skipping
it. Failed or ambiguous probes on enabled supported launches continue
in-process with the degraded banner; intentional disablement does not. An
ambiguous stable descriptor is not removed or replaced.

Any later use of `systemd-run --user`, Linux abstract sockets, `/proc`, cgroup
inspection, `PR_SET_PDEATHSIG`, or Linux signal/process-group assumptions is
separately guarded by `process.platform === "linux"` and an actual capability
probe. Linux does not imply a working systemd user manager. Such mechanisms
must never execute on macOS or Windows through a best-effort fallback.

The existing wrapper is the initial dev-only owner because it already spans
Hono reload and has a clear terminal boundary. `systemd-run` remains an
optional Linux reinforcement, not a substitute for the host protocol. If used,
the transient service owns the whole host/provider process tree; systemd's
default control-group kill policy is retained rather than leaving descendants
outside lifecycle management.

## Reload UX And Compatibility

The server reports reload continuity as host capability plus a blocker-specific
decision, not merely the saved provider setting. A backend reload is seamless
only when every active blocker was launched reload-safe, can reattach to the
current host protocol, and has no volatile queue fact that would be lost.
Worker activity and Settings restart warnings count only active sessions whose
provider work the actual reload path would interrupt. An active process with a
reload-safe detach path is excluded; volatile queued work remains a separate
restart blocker.

The banner behavior should remain conservative:

- **eligible active turns, no volatile queue blockers:** offer immediate
  reload without stopping those turns;
- **any unsupported/incompatible active turn:** offer **Reload When Safe** and
  the existing explicitly interrupting reload;
- **queued work not owned durably by a survivor:** keep it as a blocker; and
- **continuity state unknown:** hide the seamless action rather than guess.

**Reload When Safe** prepares the development wrapper's replacement before
committing to shutdown. At the wrapper handoff, the backend temporarily
fences new writes, joins admitted browser and Agent API writes, and checks
the current blockers, including native launches that are still binding.
If work appeared while the wrapper prepared, the backend keeps serving and
the reload returns to scheduled. A transient handoff failure with no
remaining work blockers retries with bounded backoff. A successful check
closes admission and starts graceful reload cleanup. The wrapper replaces
that generation after it receives the backend's approval.

Before accepting an immediate reload or asking Hono to authorize a safe
reload, the source wrapper checks that the workspace's core dependency
specifiers and lockfile entries match the installed pnpm metadata. The core
set is the root, server, shared, and client importers, along with the lockfile's
overrides and patches. Full `pnpm install` and filtered `pnpm setup:core`
installs are both supported. Missing install metadata blocks reload. The
wrapper never installs dependencies during reload.

For a false positive, set `YEP_DEV_RELOAD_SKIP_PREFLIGHT=1` in the wrapper's
environment or add it to the checkout's `.env` while the wrapper is running.
The override bypasses the dependency and backend import checks. Client build
preparation and active-work checks still apply. Remove the `.env` setting to
restore the checks. An explicit process environment value takes precedence.

The wrapper also parses the backend entry point and its workspace import
graph without executing the application. Bare dependencies and subpath
exports must resolve with the development Node conditions, including the
workspace `source` condition. A failed dependency check, backend preflight,
or built-client preparation keeps Hono, Vite where present, and the provider
host serving. Both `POST /api/server/restart` and maintenance `POST /reload`
respond with HTTP 409 and `ok: false`, a
machine-readable `code`, an `error`, and a recovery `hint`. The banner disables
the reload button while the request is pending and shows a refusal until the
relevant source or install changes. A safe reload that fails preflight returns
to scheduled and can proceed after the relevant source or install changes.

In manual reload mode, `GET /api/dev/status` reports an optional
`dependencyDrift` object with affected inputs and recovery instructions.
`GET /api/dev/safe-restart` includes a `stale-dependencies` blocker while
the install is out of date. Lockfile and core manifest changes mark the
backend dirty. Filesystem events report the current dependency state to
connected tabs when an install replaces the installed lockfile. On Windows,
the watcher uses pnpm's `.modules.yaml` to observe installs without holding a
handle on the virtual store. Backend source and dependency changes that the
operating system does not report while watches start or restart are still
announced: YA compares the files with their last reported state until the
watches settle, and an unchanged comparison announces nothing. The reload
banner and Development settings disable immediate restart while dependencies
are stale and re-enable it without requiring a browser refresh. While the
backend is blocked, Ctrl+Shift+R reloads a pending frontend or falls through
to the browser. Older clients can ignore the new response fields, and older
servers can omit them.

Dependency, runtime-source and host-descriptor reads for these routes and
watchers never block the server's event loop, including while Windows holds a
file. The status routes answer from the last dependency check that began after
the watches covered every input, so a stalled disk does not delay them. Without
such a check, including while a replaced directory's watch reattaches or after a
watch fails with no parent watch to restore it, concurrent status requests share
one check of the current files. On Windows,
where the installed lockfile cannot be watched, a status request also asks for
a background check, and a difference it finds is announced like any other.
Immediate and safe restarts always check the current files first. Cancelling a
safe restart during that check prevents the restart, and scheduling another one
runs its own check.

Immediate reload requests through the authenticated API or wrapper
`SIGHUP` can interrupt backend-local work. Shutdown logs identify affected
sessions and their observed liveness. Codex app-server interprets HUP as a
request to drain and exit after active work, so the wrapper targets its Hono
generation and preserves detached provider workers.

In the development wrapper, both paths also replace Vite after the old Hono
generation exits. Expected frontend termination is part of reload, so it does
not trigger wrapper shutdown. The replacement reads current Vite configuration
and builds a fresh in-memory module graph; backend and frontend process IDs
change while the wrapper, provider host, and worker identities remain stable.
Concurrent reload requests coalesce. The backend's final blocker check covers
both the Vite and backend-only replacement paths.

A frontend exit or launch error keeps Hono and the provider host alive. The
wrapper reports that Vite needs attention and the next server reload retries
it; there is no automatic retry loop. Terminal wrapper shutdown still reaps
its owned host and all children. A wrapper source change needs one full wrapper
restart before the running process adopts this reload behavior.

The client gates the Codex backend-selector field with
`reload-safe-codex-runtime-settings` and enables it only when the current host
also advertises `reload-safe-codex-runtime`. The approved compatibility corpus
was stable releases `v0.7.0` and `v0.6.2`: neither knows the new field, so a new
client hides it and makes no unsupported write. Older clients omit the field
and retain the server's default-off behavior.

## macOS Verification Procedure

Dated run evidence for the 2026-09-11 and 2026-09-12 macOS validations —
versions, timings, scenario tables, CI results and artifact locations — is in
[tactical 128](../docs/tactical/128-macos-provider-host.md#macos-verification-evidence).
This section keeps the commands that reproduce those runs and what each one
proves. The focused native suites run on both Linux and macOS:

```bash
pnpm --filter @yep-anywhere/server exec vitest run \
  test/scripts/provider-process-identity.test.mjs \
  test/scripts/dev-reload.test.mjs \
  test/scripts/provider-host-ownership.test.mjs \
  test/scripts/provider-host-system.test.mjs \
  test/sdk/providers/provider-runtime-host.test.ts \
  test/sdk/providers/managed-runner.test.ts \
  test/supervisor/sessionActivationCoordinator.test.ts \
  --maxWorkers=1 --testTimeout=20000
```

The assembled case runs actual wrapper, Hono, production worker,
`ProviderSessionOwner`, socket adapter and proxy. An explicit test-only Node
preload substitutes `getRawProvider("claude").startSession` with a file-barrier
provider and native child; it does not replace the worker. An output suffix and
approval are emitted at confirmed detach, the original callback resolves after
attach, a second turn completes, and exactly one provider start is recorded.
It also changes the standing mode from bypass to default before replacement.
Pure owner and socket tests separately assert sequence acknowledgement and
replay. This assembled test is the exact replay and pending-callback oracle:
its provider seam is fake while wrapper, Hono, owner, worker and sockets are
real. A live smoke proves integration and never claims acknowledgement
cursor/byte telemetry; the native transcript and live-only lifecycle evidence
serve different assertions.

`e2e/provider-host-live.spec.ts` with `playwright.provider-host.config.ts` is
an explicit credentialed runner that ordinary CI skips. Set `YA_LIVE_HOST_STATE`
to the isolated launcher metadata, `YEP_E2E_UI_CAPTURE_DIR` to a capture
directory, and the provider explicitly:

```bash
YA_LIVE_HOST_STATE=/absolute/path/to/state.json \
YA_LIVE_HOST_PROVIDER=claude \
YEP_E2E_UI_CAPTURE_DIR=/absolute/path/to/captures \
pnpm --filter @yep-anywhere/client exec playwright test \
  --config playwright.provider-host.config.ts
```

Repeat with `YA_LIVE_HOST_PROVIDER=codex` (the default). State contains the
canonical fixture `directory`, server `port`, `projectId`, and the chosen
`claudeSmoke` or `codexSmoke` object with `sessionId` and optional `model`.
The wrapper must already be running with its host under `directory/host` and
project under `directory/project`. To prove durable resume, stop the prior
wrapper, verify cleanup, and start a fresh wrapper with the same isolated data
before running the browser case. API/HUP command and simultaneous-approval
smokes use the same session REST routes and private host inventory; wait for
actual command progress or pending input before requesting replacement.

Resolve the fixture directory with `realpath` before registering the project.
Claude persists a `/tmp` alias under `/private/tmp`, and the selected YA route
then loses access to that history, so a run against an alias can appear to pass
live continuity. The browser test rejects noncanonical fixtures and requires
persisted command/approval records after reload. The general alias-routing bug
was its own gap, since resolved for new sessions by
[project paths](project-paths.md); that fixture requirement neither fixed nor
hid the separate defect.

## Verification Matrix

Continuity must be proved rather than inferred from a surviving PID. Historical
Codex-native evidence covered new-thread and durable-resume launches through
its host, active-turn reloads, snapshot completion, terminal teardown, and
owner-loss cleanup. The shared host repeats the lifecycle proof with a
deterministic fake worker and provider-specific integration smokes. The
remaining cases are an extended hardening matrix:

1. With the retained Codex setting both off and on, prove new and resumed Codex
   sessions use the shared worker and the saved value remains unchanged.
2. Start a fresh supported development wrapper, then launch a new local Codex
   thread and resume an existing one through shared workers. Prove neither path
   starts the retired native host.
3. Begin a turn that remains active long enough to reload, with visible text or
   tool progress before and after the boundary. Record wrapper, host, Hono, and
   worker/provider PIDs; canonical YA session id; Codex thread and turn ids; launch
   fingerprint; and socket path.
4. Trigger **Server changed → Reload** while the turn is active. Repeat once via
   wrapper `SIGHUP`, and prove repeated reload requests coalesce rather than
   spawning overlapping Hono generations.
5. Prove the Hono PID changed while the wrapper, host, worker, canonical YA
   session, Codex thread, and Codex turn did not.
6. Reconnect the replacement server to the worker. Assert acknowledged output
   is not replayed, unacknowledged output remains available in order, and later
   deltas end in one terminal result.
7. Exercise an approval that is pending across the disconnect or arrives while
   no Hono server is attached; prove it appears once and its response reaches
   Codex. Expire the attach grace in a second run and prove the approval is
   interrupted/terminated rather than retained forever.
8. Compare the final live projection with provider persistence and assert no
   duplicate user row, tool item, assistant text, result, interrupt marker, or
   terminal runtime status.
9. Prove direct/deferred volatile queue state blocks seamless reload, while an
   eligible empty queue detaches and returns to the same shared worker.
10. Let the process reach verified idle, release it, and prove the registry
    entry, socket, timers, and owned process tree disappear.
11. Exercise terminal wrapper `SIGINT` and `SIGTERM` against idle, active,
    pending-approval, and deliberately hung turns. Prove the bounded signal
    ladder ends with no host/worker/provider PID, process group, timer, or
    socket.
12. Kill the Hono process unexpectedly and prove bounded recovery or teardown.
    Break wrapper/host control independently and prove the surviving owner reaps
    the provider process rather than leaking it.
13. Force an incompatible host/server generation and prove no second writer is
    started. Repeat on an unsupported target and prove no host/socket launch is
    attempted and **Reload When Safe** remains available.

Record at least:

- server-down interval;
- attach handshake duration;
- replayed event count/bytes and duration;
- time from new server readiness to first correct session snapshot;
- whether the provider emitted any interrupt/failure; and
- attach/recovery/terminal deadline selected and elapsed; and
- process-group/socket state after idle, owner loss, and wrapper shutdown.

The smoke should use a deterministic fake or pinned provider fixture for CI and
one real Codex run for integration confidence. Upstream's own rejoin tests are
historical evidence for the retired app-server path but do not cover the shared
worker's YA identity, normalization, fan-out, sandboxing, or teardown.

## Real executable app qualification — 2026-11-04

[Native provider testing](native-provider-testing.md#full-source-app-and-dev-reload-qualification)
owns the separate `pnpm test:providers:app` and `--browser` scenarios. They use
actual Claude/Codex executables against scripted model APIs through the real
source wrapper, Hono, Vite and production provider host/worker. They complement
the lower-level deterministic fault peers and paid/live acceptance.

Local macOS arm64 acceptance covers requested API/frontend replacement and
unexpected Hono loss during held output, a pending native approval, an actual
running tool emitting dense output, volatile-queue safe-restart blockers,
browser draft/typing/reconnect, subsequent turns and persisted history after
refresh. Worker/native identities survive; owned processes are reaped afterward.
Four API cases pass; six browser cases (three repetitions per provider) pass
without retries. The separate manual workflow retains Linux/macOS acceptance.

This bounded schedule did not reproduce or explain the historical macOS owner
exit. Keep that gap open and keep macOS hosting opt-in. Wrapper/host death,
terminal signal ladders, authenticated relay recovery and sustained real-world
inference remain separate evidence; do not infer them from Hono replacement.

## Rejected Or Deferred Alternatives

### Raw provider PID adoption — reject

It preserves execution at best, not the provider protocol owner. It cannot
recover SDK queries, request promises, approvals, queues, replay, or safe
control authority.

### Adopt a stdio app-server when Restart is clicked — reject

The old Hono process owns the anonymous pipes and JSON-RPC client state. A live
provider must be launched inside the shared worker before Hono replacement;
the compatibility setting cannot adopt a process already owned by Hono.

### Keep the Codex-native alternate — reject

Keeping two runtime owners made provider-neutral control depend on a special
Codex routing branch and doubled host discovery, fencing, and teardown
semantics. The shared worker already preserves the complete Codex adapter and
provider connection across Hono reloads, so one host gives the same ownership
invariant to every provider.

### Exit code or marker file as reload intent — reject

A clean process exit is not proof that the operator requested reload, and a
one-shot file has stale/race cleanup semantics without acknowledgement. The
stable wrapper accepts structured reload requests; `SIGHUP` is an external
alias for the same state transition.

### Forward HUP to Codex app-server — reject

In the pinned socket app-server, HUP is graceful-only shutdown: it waits for
active turns and then exits, while repeated HUP never forces a hung turn. HUP
belongs at the wrapper reload boundary. Terminal provider cleanup uses the
bounded interrupt/TERM/TERM/KILL ladder.

### Keep the old Hono server draining beside the new one — defer

A blue/green Hono handoff could leave old sessions on the old server while new
requests use the new one, but clients would need routing across two servers,
the old server would retain all unrelated services/watchers, and every server
generation would need a drain registry. Moving only provider runtime ownership
is the narrower invariant.

### Provider-native resume after restart — keep as recovery, not continuity

Starting a new provider process from the durable session id is correct after an
idle or interrupted owner is gone. It cannot make an already interrupted turn
continuous, and concurrent resume against an actually surviving owner risks a
second writer.

### Systemd as the architecture — reject

A transient user service is a useful Linux parent and reaper, but process
supervision is not session reattachment. The portable contract is the runtime
protocol; systemd is one explicitly Linux-gated way to host it.

## Research Sources

- [Node child process documentation](https://nodejs.org/api/child_process.html)
  — detached/unref behavior, stdio lifetime, pipe capacity, IPC channels, and
  handle-passing limits.
- [Node net documentation](https://nodejs.org/api/net.html) — local IPC uses
  Unix-domain sockets on Unix and named pipes on Windows; their lifetime and
  path behavior differ.
- [Codex app-server README](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)
  — transports, running-thread lifecycle, notifications, and approvals. YA's
  pinned `references/codex` checkout remains authoritative for the exact
  supported version.
- Pinned Codex `app-server/src/lib.rs` and
  `connection_handling_websocket_unix.rs` tests — socket-server `SIGHUP`,
  `SIGINT`, and `SIGTERM` drain/force behavior for the exact audited version.
- [systemd-run manual](https://man7.org/linux/man-pages/man1/systemd-run.1.html)
  and [systemd kill behavior](https://man7.org/linux/man-pages/man5/systemd.kill.5.html)
  — transient service ownership and control-group teardown.
- [Linux `PR_SET_PDEATHSIG` manual](https://man7.org/linux/man-pages/man2/PR_SET_PDEATHSIG.2const.html)
  — Linux-only parent-death signaling, useful only when attached to the
  durable runtime owner rather than the replaceable server.

## Trigger And Scope Decision

**Trigger met:** a real active agent turn is interrupted by an ordinary
development backend reload, and the existing safe-restart delay is not always
acceptable.

**Implemented foundation:** stable headless discovery and verified recovery,
the shared host, one complete provider worker per session, the `AgentSession`
proxy and sequenced replay/request protocol, two-phase claim/attach across Hono
generations, worker-owned provider sandboxing, terminal resource reaping, and
provider-neutral routing including Codex.

**Still not implied:** survival of a provider process or in-flight turn after
the provider host's terminal owner ends, crash recovery of a launch recipe, a
machine-persistent daemon, enabling unsupported runtime distributions, sharing one
provider process across sandbox boundaries, or replacing the existing safe-
restart flow. A replacement started within five minutes of an orderly stop may
resume a later new turn from an exact private recipe. A separately owned
foreground host may outlive a Hono wrapper; neither behavior makes YA
reboot-persistent. The retained Codex setting never attempts to adopt or
reroute a live process.
