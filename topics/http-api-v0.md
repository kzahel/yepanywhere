# Server-addressed HTTP API v0

Topic: http-api-v0

Status: local reads/following, native creation/queued prompts, directional
peer access, target-owned forwarding and basic session controls are implemented.
Revision `2026-11-13.1` adds target help/schema, opaque peer operations,
header-based retry keys and requests/respond/cancel/stop under
[plan 192](../docs/tactical/192-v0-session-control-and-peer-contracts.md).
Revision `2026-11-27.1` adds project-scoped uploads and reusable attachment
IDs for native creation and prompt input. Revision `2026-12-04.1` adds
`afterCompaction` to compact input and `continuesWithInstructions` to provider
compaction descriptors; omitting it now refuses Antigravity compaction with
instructions. Revision `2026-12-16.3` adds session label filtering and the
`updateSessionMetadata` command. Revision `2026-12-21.1` extends native
creation and catalog selection to configured direct-only providers. Revision
`2026-12-22.1` serves Pi conversations and following, and accepts Pi compact
input. Revision `2026-12-23.1` reports `background` for a Codex session whose
turn ended while a subagent still runs
([completion rule](#session-state-following)). Revision `2026-12-23.2` adds
`providerUsage` and account quota windows in `selection`. Revision
`2026-12-26.2` adds `worktreePath` to
[session creation](#run-in-a-git-worktree) and to session reads. Revision
`2026-12-28.1` adds
[session waits](#session-waits) and `resolvesWaitIds` on `createInput`. Revision
`2026-12-30.1` adds [`busyness`](#session-state-following) to session reads and
[`steerAfterSeconds`](#attributed-queued-input-and-consumption) to prompt input,
and keeps a steer behind its sender's own queued input. Revision
`2026-12-31.1` adds [reads around a message](#messages-around-one-message) and
question `answers` on `respond`. Revision `2026-12-31.2` adds
[`keepAlive`](#keeping-an-idle-session-alive) to session waits. Revision
`2027-01-01.1` adds [session search](#session-search). The API remains
alpha and deliberately unstable.

## Inbox snapshots and following

Revision `2026-12-26.1` adds `GET /v0/servers/{serverId}/inbox` and
`GET /v0/servers/{serverId}/inbox/follow`. Operators and peers granted the
corresponding operation (`inbox` or `followInbox`) may read them. Local
limited users receive 403. Check the target's access and capabilities before
calling. Each operation can return the whole authorized snapshot.

The snapshot uses the default visible [Inbox tiers](inbox.md#server-tiering),
including optional [creator fields and maps](inbox.md#creation-lineage).
A peer's target project grants apply before tier caps, to ancestor selection
and to the children counted. Restricted peers get a local creator id only
when the creator is among the returned rows or parents. No catalog-wide
diagnostics accompany these rows.

`observedAt` is an ISO timestamp. `host.id` identifies the target. Hostname,
OS, architecture, icon and label are optional display facts. A configured,
valid Remote Access username may appear as `host.relayUsername`. A row's
`createdByPeer` carries no server label or address for a peer caller. Health
reports the one-minute load, logical CPU count, available GiB (Linux
MemAvailable when readable, otherwise free memory), and live nonterminated
sessions in scope including idle owners. Health does not trigger events.

`revision` is a positive, process-local host counter. It advances on session
collection changes including live provider phases. It may advance without a
visible row change, including for activity outside the requested scope.
A snapshot records its revision before reading so an overlapping change can
wake the next follow. The counter can reset on restart.

Pass the previous revision as decimal `cursor`. An older cursor returns
immediately. An absent, equal or future cursor waits for a change.
`waitMs` defaults to 6000 and clamps to 1000–7000 to leave time for the
controller and peer transport. Both parameters accept nonnegative safe
integers. Invalid queries return 400. A change returns
`{revision, changed: true, inbox}` with a replacement snapshot at that revision.
A timeout returns only `{revision, changed: false}`. Cancellation releases
the wait. Fetch a fresh snapshot on reconnect, revision rollback or to
refresh time-only changes such as aging out of a tier. The existing peer
response size limit applies.

## Implemented local read contract

The ordinary app mounts `/v0`, `/v0/schema`, `/v0/me`, `/v0/servers`, and the
self server's description, access, capabilities, projects, providers, sessions
and single-session detail routes. Unknown targets never execute locally.
Compact conversations/following and separately authorized creation, messaging,
receipts and provenance are specified below. Other planned resources remain
absent.
Existing `/api/*` and the separate own-session listener retain their contracts.

Operator calls to the existing `relationships` resource can opt into the local
structural projection with `includeRelated=true`. Its optional `related` field
uses the [durable relationship page contract](session-relationships.md#operator-http-projection),
with independently named `relatedLimit` (1–100), opaque `relatedCursor`,
`relatedDirection` (`incoming`, `outgoing`, `both`; default `both`) and
`relatedType` (one known relationship predicate). Direction/type apply only to
the related page and are bound into its cursor; changing either requires
starting without that cursor. Invalid filter values return 400. For example,
`?includeRelated=true&relatedDirection=incoming&relatedType=created_session`
reads accepted creation parents without changing receipt history.
Receipt `limit`, numeric `cursor`, creation, initiated commands and outbound
ledger retain their existing meanings. Without opt-in, no graph query runs.
Absence of `related` on an older server means unsupported, not known empty.
Peer projections and limited-user provenance restrictions remain unchanged.
This local projection adds no remote traversal or new grant.
An opted-in related-section error fails the whole reply; retry from a fresh
related page, or omit opt-in to read receipts alone. This additive optional
projection originally kept revision `2026-11-01.1`: absence is its compatibility signal,
and existing access servers need no revision-only upgrade for receipt reads.
Unreleased source builds that first introduced `related` can ignore the later
direction/type filters; no stable release contains that intermediate contract.
Callers needing those filters against arbitrary source builds must validate
returned predicates/directions or consult the generated query schema.

- `/v0` returns the public server id, API revision, unstable status and
  discovery links. The documentation slice adds Markdown
  help at `/v0/help`, links help/me/schema from discovery, and generates field
  descriptions, operation semantics and example requests alongside OpenAPI.
  `/v0/schema` generates OpenAPI 3.1 response/query schemas
  from the same Zod definitions used by the read surface. These schemas describe
  this subset, not every planned route in the table below. The documentation
  slice is implemented. The local agent runtime factory below adds launch
  binding; automatic provider advertisement/integration is implemented for qualified launches.
  Help/schema inherit the normal host's authentication policy, including
  configured auth-off localhost behavior; they do not introduce an independent
  credential requirement on that existing listener.
- `/v0/me` returns the resolved superuser/limited principal and `session: null`.
  Current operator cookies/tokens do not prove which agent session is calling;
  user-supplied ids or headers cannot establish that binding.
- Access describes all-project versus project-grant scope and implemented
  read operations. Existing limited-user project grants, creator access to
  their own sessions, and personal hidden-project list behavior apply. Catalog
  filtering precedes pagination; hidden lists do not revoke direct access.
- Projects use the existing retained project projection. Providers are exposed
  harness descriptors and supported steering/permission controls; this endpoint
  performs no installation/authentication/model discovery. Explicit launch catalog discovery is available through `selection`,
  described below. Sessions are retained native-catalog summaries with current
  metadata/runtime overlays, not full transcripts or messages.
- Catalog responses report `complete` and `refreshing`. A missing detail in an
  incomplete catalog returns `503 catalog_not_ready`; a missing or inaccessible
  session in a complete catalog returns `404 session_not_found`. Ambiguous native ids
  spanning projects are rejected before session-wide project metadata is applied,
  and projected collisions are also omitted. They cannot select one project's
  detail. Session ordering compares timestamps chronologically across fractional
  precision and timezone offsets, with the session id breaking ties.
- Collection defaults are 50 items, maximum 100. `cursor` is a nonnegative
  decimal offset. Before passing `?label=<label>` to
  `GET /v0/servers/{serverId}/sessions`, require
  `sessionLabelFilter === true` from the target's `capabilities` response.
  Older targets, including revision `2026-12-16.2`, can advertise
  `sessionLabels: true` and silently return an unfiltered list. The filter
  matches a single canonical label. The target trims and lowercases
  the value and requires `[a-z0-9][a-z0-9._-]{0,31}`. Empty and invalid labels,
  or `label` on another operation, return `400 invalid_request`. Combine
  `label` with `projectId` to require both matches. Peers use their usual
  `sessions` operation and project grants.
  Label, project, visibility and hidden-project filters apply before ordering
  and pagination, including for live sessions awaiting catalog publication.
  Offset pages are best effort across concurrent catalog and metadata changes.
  The retained SQL query owner selects the page before native row hydration.
  Offset traversal and keys tied at a timestamp can add work. First build
  and invalidated checkpoints can still require population-sized work.
- `?boss=caller` (revision `2026-12-25.3`) lists the sessions under the calling
  [project boss](project-boss.md), from every project, in the same form and
  order. It needs the boss's own launch credential, but not management; any
  other caller gets `403 forbidden`. Require `sessionBossFilter === true` from
  `capabilities` first, because older targets ignore the parameter and return
  every session. `ya-v0 roster` does this, and fails while the catalog is
  incomplete rather than list too few.
- Session detail and every session-scoped read or command find an established
  session through the catalog's native-id index. For a miss or inaccessible
  id, the retained query owner's catalog and withheld-conflict status decide
  `404 session_not_found` versus `503 catalog_not_ready`. Conversation source
  resolution also uses the native-id index. Native history acquisition has its
  own [remaining costs](../gaps/conversation-window-acquisition-cost.md).
- Successful route responses are non-cacheable. V0 errors contain
  `{error: {code, message}}`; existing host/auth/limited-user middleware may
  reject earlier with its existing JSON/text errors. Private exception text is
  not returned. Source cancellation is passed as an AbortSignal; this does not
  cancel refresh work independently owned by the shared retained catalog.

### Server names and host details

Revision `2026-11-01.1` adds optional `label`, `hostname`, `os`, `architecture`
and `icon` to server descriptions in `/v0/servers`, `/v0/servers/:serverId` and
`/v0/me.server`. The persistent `id` remains the only routing identity. Names
can collide or change; display facts do not authenticate a host or guarantee
its installed providers, capabilities or project access.

Local descriptions use a cheap injected metadata source, without starting
catalog/provider discovery. The application reports its current OS hostname,
platform, architecture and configured host icon. Peer collection entries use
last-recorded authenticated host facts and the access server's friendly alias.
Listing starts no peer probes and does not claim those hosts are online. Only
peers already addressable to this caller/launch are included, with existing
expiry, selection and agent-use filtering before pagination. Incoming-only,
unselected or otherwise unauthorized peer records are not an extra directory.

An individual peer description uses the existing protected request to that
selected target. Current reported fields override saved host facts; absent
fields from older peers use any saved facts, and unknown fields remain absent.
Its `label` is always the access server's saved alias, independent of target
reports. The reported target id must match the authenticated target id. Display
projections whitelist bounded strings and never include credentials, setup
routes, login names or private connection records.

The new fields are optional and do not change existing routes or grants.
Capability replies report the receiving build's revision as descriptive text;
compatible peer replies are checked against their operation schema rather than
requiring identical dated API revisions. An old build can omit these display
fields without losing addressability from this updated access server. Older
access-server builds that enforce exact capability revision matching still need
to be updated when talking to a newer peer build. No hosted-client capability
or browser connection change is needed for this API-only addition.

The public id is a fresh UUID stored in singleton `public_server_identity` in
the profile's existing SQLite database (migration 13). Transactional insertion
preserves the first id across concurrent handles and restarts. Invalid identity
data fails initialization without regenerating it. Backup restoration preserves
identity. There is no clone/reset command yet: running a copied profile as an
independent second server requires separate identity provisioning before peer
routing is enabled. The relay `installId` is unchanged and never reused here.

V0 shares the app's host/CORS/custom-header, operator authentication and
limited-user principal resolution. Socket-free fixtures inject the principal
at their trusted composition boundary; that is not production network auth.
The auth regression enumerates v0 as well as existing API routes. No hosted
frontend depends on v0 and no existing capability changes meaning. The current
stable corpus (v0.11.0/v0.10.2 plus optional-window v0.10.0/v0.10.1) has no v0
promise; callers discover it directly and treat absence as unsupported. No
compatibility shim, SRP change or new peer credential is introduced.

## Product boundary

Expose YA's projects, providers, sessions, messages, permissions and authorized
hosts through an understandable HTTP API. Agents decide how to arrange work:
create a worktree, prepare a checkout, choose a model, launch another session,
poll or observe it, and collect the answer. YA records facts and enforces access.

This direction supersedes the custom worker/delegation service as a prerequisite
in [cross-host delegation](cross-host-delegation.md). A created session need not
be a child task. Creation does not imply automatic result delivery, parent
wakeups, cancellation propagation, repository transfer or managed worktrees.
Session migration remains the distinct [super-session proposal](federated-super-sessions.md).
A session created by a session routed through the
[Agent Auth Router](agent-auth-router.md) runs on the caller's pool (a fresh
pick with the caller's policy) or explicit account (a new pin), with the
caller's model when the request names none; another provider is refused with
`admission_rejected` unless the request explicitly chooses that provider's pool,
account, or Direct login. See [launch selection](#launch-selection-and-effective-configuration--2026-11-12).
Scheduling remains valuable separate work under [Yacron](yacron.md), using the
same supported session operations when implemented.

## Development version and discovery

Use `/v0/`. It is explicitly unstable: routes, fields and behavior may be added,
changed or deleted during development. There is no additive-only compatibility
promise and no automatic promotion to stability. Introduce `/v1/` only by a
deliberate stability decision. A descriptive schema revision and source/build
identifier aid diagnosis without requiring a permanent adapter for every v0 build.

`GET /v0` reports the receiving server's public id, unstable API status and
revision, and links to its machine-readable schema and available resources.
The schema describes supported operations, bounds, errors and examples without
requiring the YA source checkout. Discovery reports implementation support
separately from effective caller permissions and reachability.

`GET /v0/help` starts with a short Markdown introduction and an operation index.
Use `?topic=sessions|create|control|schedules|errors` for a workflow guide, or
`?operation=<id>` for one operation's fields, errors and examples. Choose one
selector per request. The same operation contracts generate the Markdown
reference and the OpenAPI 3.1 document at `GET /v0/schema`. The schema shares
repeated definitions in `components.schemas` and `components.responses`. Its
focused `?operation=<id>` form retains only the components that operation
references, including transitive references. The
[bootstrap eval](../scripts/agent-api-eval/README.md) checks that agents can
use these entry points.

`GET /v0/me` describes the authenticated caller. A launch-bound session credential
may identify its owning `{serverId, sessionId}`; an ordinary operator or peer
credential need not name a session. There is no ambient "current session"
inferred from the port, most recent activity, cwd or a model-supplied id.
This replaces the earlier, overloaded `/context` sketch. Bootstrap can provide
the API address and owning ids directly; callers query `me` when useful.

The existing opt-in own-session listener's `/v1/self` and `/v1/view` are a
different, narrow API ([agent self](agent-self.md)). V0 must not silently widen
those credentials or take over that listener's paths.

### CLI discovery and recovery

`ya-v0 --help` lists commands. `ya-v0 <command> --help` gives that command's
flags and examples. `ya-v0 api-help --topic control` and
`ya-v0 api-schema createSession` request focused documentation from the target.
`ya-v0 models` shows a compact selection catalog by default. For AAR it lists
models once and gives each account its model IDs, quota, block, cooldown and
credit information when available. Router entries include their availability,
errors, policies and selection capabilities when provided. `--raw` returns the
full `/selection` payload.

`ya-v0 new` accepts `--router`, `--pool` and `--account` as aliases for
`--router-id`, `--router-pool-id` and `--router-account-id`. Supply one spelling
per selector. `ya-v0 sessions --all` emits the first row for each session ID
across up to 50 pages and stops with a diagnostic if a continuation cursor
repeats.

`ya-v0 respond`, `cancel` and `stop` emit the initial receipt in structured
output before following a pending control. If observation fails or times out
after submission, they exit 12 and report the accepted receipt ID and a resume
command on stderr. Resume commands include `--server <id>` for a peer target.

## Identity and addressing

A public `serverId` identifies a logical YA data/profile instance. Generate an
opaque id independently of network setup and persist it across upgrades and
restarts. Separate profiles receive separate ids. A copied profile intended to
run as a second independent server needs a new identity; backup restoration of
the same logical server preserves it. Exact persistence and clone/reset entry
points must be specified before implementation.

Do not use the relay-ownership `installId`, an SRP username/session id, a URL,
browser source key, hostname or display label as this public id. The existing
[source identity seam](client-source-runtime-topology.md#sourceruntimeregistry)
and [mobile pairing contract](mobile-server-pairing.md#deferred-installation-identity-and-route-continuity)
already distinguish public identity from relay registration and authentication.
An id names a resource; authenticated pairing binds a route to that identity.

All server-owned resources include the target in their path, including local
requests. Examples below are proposed routes, not installed endpoints:

| Method and path | Meaning |
| --- | --- |
| `GET /v0/servers` | Servers addressable by this caller, including self |
| `GET /v0/servers/{serverId}` | Server description and connection status |
| `GET /v0/servers/{serverId}/access` | Effective access for this caller at that server |
| `GET /v0/servers/{serverId}/capabilities` | Implemented API/provider capabilities |
| `GET /v0/servers/{serverId}/projects` | Authorized registered/discovered projects |
| `GET /v0/servers/{serverId}/providers` | Available providers/models and relevant options |
| `GET /v0/servers/{serverId}/inbox` | Project-scoped Inbox snapshot and host health |
| `GET /v0/servers/{serverId}/inbox/follow` | Wait for a revision change and return a replacement snapshot |
| `GET /v0/servers/{serverId}/sessions` | Bounded, filtered session catalog |
| `POST /v0/servers/{serverId}/sessions` | Create a native YA session in a selected workspace |
| `GET /v0/servers/{serverId}/sessions/{sessionId}` | Session facts and state |
| `POST /v0/servers/{serverId}/sessions/{sessionId}/metadata` | Update session title, labels or Inbox visibility |
| `GET /v0/servers/{serverId}/sessions/{sessionId}/requests` | Pending permission/question input |
| `POST /v0/servers/{serverId}/sessions/{sessionId}/requests/{requestId}/response` | Answer permission input |
| `POST /v0/servers/{serverId}/sessions/{sessionId}/cancel` | Existing YA interrupt behavior |
| `POST /v0/servers/{serverId}/sessions/{sessionId}/stop` | Verified provider shutdown |
| `GET /v0/servers/{serverId}/sessions/{sessionId}/conversation` | Bounded visible history |
| `POST /v0/servers/{serverId}/sessions/{sessionId}/inputs` | Queue a prompt or compaction through YA's queue |
| `GET /v0/servers/{serverId}/sessions/{sessionId}/inputs` | Pending queued input |
| `POST /v0/servers/{serverId}/sessions/{sessionId}/inputs/{inputId}/cancel` | Remove pending queued input |
| `GET /v0/servers/{serverId}/sessions/{sessionId}/waits` | Pending or recent external waits registered for a session |
| `POST /v0/servers/{serverId}/sessions/{sessionId}/waits` | Register or idempotently upsert a pending external wait |
| `POST /v0/servers/{serverId}/sessions/{sessionId}/waits/{waitId}/update` | Refresh ETA, summary, resources, or inspect links on a pending wait |
| `POST /v0/servers/{serverId}/sessions/{sessionId}/waits/{waitId}/resolve` | Mark a pending wait completed, failed, or cancelled |
| `GET /v0/servers/{serverId}/sessions/{sessionId}/relationships` | Recorded provenance and optional related-session links |

A `sessionId` is the session's YA id for its whole life: collections, detail,
receipts, relationships and conversations name a session by the id its
creation receipt reported, while its process runs and after it ends. A provider
that names its own conversation, such as a Codex thread id, never replaces
that id, and the same session is never listed twice under both spellings.
[Session identity](session-identity.md) owns the binding.

Choose explicit observation, pending-input and interrupt/stop operations before
their implementation. Do not hide them in ambiguous configuration patches.
Root collections make sessions directly addressable without redundant project
ids; project filters do not imply one global project identity across hosts.
The schema defines pagination, field mutability and provider limitations per
operation. Unsupported queue/steer behavior must be explicit, not silently
translated into another delivery choice.

## Compact conversation reads

Implemented in revision `2026-10-30.4`: `GET
/v0/servers/{serverId}/sessions/{sessionId}/conversation` returns stable message
ids, exact visible prose/Markdown, observed activity, bounded failure/media
references, read-only pending attention, coverage and an opaque content revision.
It excludes routine tool bodies, thinking and rendered HTML. This is a filtered
projection, not an LLM summary or a completion verdict. The response is one JSON
object, not JSONL: `messages`, `activity`, `pendingRequests`, `revision` and
`coverage` travel together. Truncation, byte limits, compaction scope and unknown
evidence remain explicit. `idle` does not establish successful completion.
Provider/history shapes outside acquisition support return `503 conversation_unavailable`; no native history is guessed.

Revision `2026-11-14.1` accepts positive decimal `maxMessages` and
`tailCompactions` counts up to 999999999. Defaults are 20 messages inside two
compaction boundaries; applied ceilings are 100 messages and 20 boundaries.
`maxMessages` narrows the compaction scope, never extends it. With fewer than
N boundaries the available session beginning is in scope. Larger valid requests
return 200 with `coverage.requestedMessages`, `requestedCompactions`, applied
`maxMessages`/`compactions` and `limitedBy: ["serverLimit", ...]`. A request
can still be complete if all available messages fit below the applied ceiling.
Malformed, zero, fractional, negative and out-of-range counts return 400.

Acquisition byte/record limits return a usable recent suffix with
`completeForRequest=false`, `earlierInScope` and `limitedBy` evidence. A single
oversized source record becomes an explicitly truncated unavailable-content
message rather than an apparently complete older answer. Payload limits may
omit additional content and messages. Fewer returned messages do not alone
mean incompleteness: a short session can contain fewer than requested.
Unsupported providers, unresolved identity, unreadable sources and the initial
publication deadline still return explicit errors. Missing anchors do not
silently select a different window.

`anchorMessageId` selects an existing stable visible message; an unavailable
anchor returns `404 anchor_unavailable`, without silently moving to the latest window. Unknown window parameters fail. The
served help and OpenAPI schema describe the same bounds and examples. A launch
read lease can read this surface; no creation, sending or approval authority is
added by this slice. Resource access is checked before acquiring history.

#### Messages around one message

Revision `2026-12-31.1`: `around=<messageId>` reads the messages near one
instead of the latest, with `before` and `after` (0–10, 2 by default). It takes
no other window parameter. `around=latest` stands for the agent's latest
message. The id is the transcript's, as in `asyncQuestions` and in the
`ask=<messageId>:<index>` of a [boss's news](project-boss.md#what-the-boss-is-told).

- The response has the same schema. `coverage.aroundMessageId` is the message
  found, and `laterInScope` says whether newer ones follow.
- That message also lists its `questions`: index, title, options, mode, and the
  `answer` it has had, by the rules of the session's own page
  ([contract](provider-output-contract.md#answering-and-discovering-questions)):
  the latest quote reply, whatever the user said next to a blocking question, or
  YA's note of an answer to one that a boss passed on. Automatic turns answer
  nothing, and those of another session only what they quote.
- A message too long to return whole is `truncated`, with `bytes` in
  `coverage.limitedBy`.
- Tool activity and pending requests are not in it; read `requests` for those.
- An id from `asyncQuestions` or a boss's news still works after the question
  is answered. Antigravity and Grok name a message otherwise in their logs than
  in a live transcript, so for those the title in the log finds it, unless the
  same title was asked twice.
- It looks through two compactions, then through 20. A message not found there
  gives `404 anchor_unavailable`, and a source that is busy gives `503`.

`ya-v0 read ID --around MESSAGE [--before N] [--after N]` prints it.

Reads use the existing shared conversation observation owner. They add no
independent scanner, permanent poll loop or per-token transcript read. A request
that cannot obtain its first publication within four seconds releases demand
and returns unavailable, within the private controller bridge's deadline.
Final-consumer removal cancels source work and releases watches/viewers.
An exact managed Claude, Codex, Antigravity or Pi owner may precede retained catalog
materialization. Its summary and bounded replay are immediately usable, with
incomplete history coverage. A later catalog row reconciles normal durable history. Unsupported
owners and mismatched/ambiguous identities never supply guessed history.
Production acquisition reuses the app's native Claude, Codex, Antigravity and Pi
readers, normalizes branch/lineage evidence, then selects a byte/record-bounded
normalized window.
Each message appears once whether a live owner, the native file or both hold
it. Pi saves a prompt under its own node id, and Claude saves a prompt sent into
a running turn under its queue record's id. Such a prompt's id, and the
`agent:<prompt id>` of its reply, can change once when it is saved; the
[Pi contract](pi-provider.md#v0-conversation-reads) states Pi's pairing. An
anchor taken before that change can return `404 anchor_unavailable`.

Rows are in conversation order, live and saved:

- A steer shows where the provider took it, not where it was sent. Until then it
  stays last, and a reply already on its way belongs to the prompt before it. A
  steer still waiting when its turn ends precedes the next turn. Claude, Codex
  and Pi report taking an input; until a session's provider has reported one, to
  this server or to the one before a reload, steers keep the place where they
  were sent. Antigravity
  [never does](../gaps/v0-live-rows-keep-arrival-order.md).
- A steer queued before a compaction and taken after it belongs to the window
  after it. The place where Claude recorded the delivery decides, not its time.
- A cancelled steer leaves an open read or follow as it leaves a new one.
- A live row from before the requested compaction window is left out with the
  saved rows around it. When the live rows hold that compaction too, their order
  decides. Otherwise times do, and a row whose time equals the window's start or
  cannot be read is kept, as is a steer still waiting.
- Codex streams compactions and code-mode commands under IDs its saved rows do
  not use. A live one is replaced only by the saved row its rollout ties to that
  ID, or, for a compaction with no recorded ID, one from the same turn. Any other
  stays visible.

This fixes the experimental reader's retained-input refusal for long sessions;
it does not promise bounded disk I/O for every history. Reader fallbacks, SQL
index consolidation and cancellation propagation are deferred in the
[acquisition cost gap](../gaps/conversation-window-acquisition-cost.md).
[Provider history facts and queries](provider-history-facts.md) supplies the
proposed shared architecture and consumer inventory for that follow-up,
including reuse of the implemented Claude durable index and Codex windows.
[Simple Client API](simple-client-api.md) owns projection and observation rules.

### Session search

Revision `2027-01-01.1`: `GET /v0/servers/{serverId}/session-search?q=<text>`
(`ya-v0 search <text>`) finds text in session titles and in what users and
agents wrote, newest session first. An older server returns 404 and omits
`searchSessions` from `capabilities`; a peer needs a `searchSessions` grant.

- The range is the last 24 hours unless `since` or `before` says otherwise.
  `provider`, `projectId` and `role` narrow it. The calling session is left
  out, since its transcript always holds the text it asked for.
- YA keeps no full-text index of turns
  ([gap](../gaps/all-sessions-search-index.md)). The session catalog gives the
  candidates, and their transcripts are read on request. On 2027-01-01 one host
  with a load average above 40 searched a week, 1,141 sessions, in 22 s.
- A message match has the `messageId` to read
  [around](#messages-around-one-message).
- A page stops after about 6 s, within the controller's 10 s. Its cursor names
  the last session searched, because running ones keep moving to the front.
- `coverage` says what was not searched: providers without a bounded text
  reader (OpenCode, Grok, Copilot) match by title only, and a transcript that is
  missing or has an oversized record is listed as `unread`.
- `raw=true` is for exceptional use, when the catalog is suspected of missing or
  misdating a session. It picks the providers' own files by modification time
  and matches whole stored records, tool calls and output included, returning
  file and line. Those records have no checked project or author, so it is for
  the server's operator only, and refuses `projectId` and `role`.

### Session scope

`GET /v0/servers/{serverId}/sessions/{sessionId}/scope` is for a reader that did
not brief the session: a [project boss](project-boss.md#what-the-boss-is-told),
an agent or a script on the same host. YA keeps a readable copy of the
conversation in a text file. This call brings it up to date and says where it
is, so the reader opens or searches the parts it wants, and nothing long is sent.

- `conversationFile` has the `path`, `bytes`, `updatedAt` and two flags.
  `complete: false` means the file is behind the transcript or not there yet, or
  the transcript ends in an unfinished record; ask again. `skippedRecords` means a
  damaged record or one over 1 MiB was left out, nearly always tool output;
  asking again does not bring it back.
- `firstUserMessage` and `latestUserMessage` are excerpts, enough to recognize
  the session. `transcript` is the native [descriptor](#native-backing-store-descriptors).
- The file has everything the user and the agent said, in full and in order.
  Tool calls between messages are one line with their counts by name.
  Compactions are marked, with the summary when the harness saved a readable one:
  Claude and Pi do, newer Codex versions save it encrypted.
- Every item starts a line that can be searched, with its time and its line in
  the transcript, so detail is one `sed -n 120p` away:

  ```text
  === User 2026-12-25T00:00:00Z L118 ===
  === Agent 2026-12-25T00:00:04Z L120 ===
  === Session <id> <time> L140 ===       a message sent through the API
  === Compacted <time> L300 ===
  --- tools L121-L139: 7 Bash, 3 Edit
  >>> lines of <path>                    a fork's parent, then its own file
  ```

- What the harness or YA wrote in the user's place is left out: context rows, notices, notes to a
  boss, queue stamps and Claude's side chains. A message the user rewound can
  still appear, and so can the reply to it. An error the harness reports as a
  reply stays, because it says why a session stopped. A message that is only an
  image has no text.
- Claude, Codex and Pi sessions have a file. `conversationFile` is null for
  another harness, and when the file could not be written, which the server logs.
  The path is on the server's own disk. A caller that cannot read that disk uses
  `/conversation`, as for another harness.
- A call waits at most 3.5 seconds and then answers `complete: false` with the
  copy there is; the writing goes on. Two files are written at a time and others
  wait. Later calls add what the transcript gained. The copy is made again after
  a server restart, a rewritten transcript, or a change to the copy itself. A new
  copy takes the old one's place only when it is whole, so a reader never opens
  half of one.
- Files are at `{dataDir}/conversations/{session id}.md`, readable only by the
  account that runs YA. They are copies and can be deleted. YA removes one when its
  transcript is gone and when nobody has asked for it in 30 days; it checks when
  the server starts and at most hourly after that, when a file is asked for.
- Access is that of the conversation read. An older server answers 404; use
  `/conversation` there.

### Native backing-store descriptors

In revision `2026-11-14.1`, authorized single-session detail includes
`backingStore`. Collection summaries do not include native storage locations.
The descriptor reports owning `serverId`, provider, native session id, location
`kind` (`file`, `database`, `provider`, or `unavailable`), nullable `path`,
`format`, `recordId` and `shared`, and `history` (`unknown` or `unavailable`).
A database location is shared and requires its provider-native session selector;
a file's sharing status may be unknown. Unobserved formats remain null. An
owner without an observed native resource returns `unavailable` with null
location fields instead of a guessed filename.

Paths are absolute locations on the owning server, not URLs or a promise that
the caller can access that filesystem. Local agents with filesystem access may
use native tools such as `rg` on JSONL; a database needs its provider-specific
schema and session selector. A leaf may require ancestors, sidecars or live
unpersisted state, so a descriptor never claims complete history. Metadata
resolution runs only after the existing session/project/creator authorization
and ambiguity checks. Native ids remain explicitly separate from public YA
session ids; this grants no arbitrary file download, shell or database access.

## Bounded HTTP following

Implemented in revision `2026-10-30.5`: `GET
/v0/servers/{serverId}/sessions/{sessionId}/conversation/follow` uses the same
window parameters and authorization as a compact read. Without `after`, it
returns the initial compact view, a cursor, `changed=true` and `reset=true`.
Reissue with that cursor in `after` and the same window to wait for prose,
failures, pending attention, activity or coverage to change. Tool-count-only
updates do not wake the wait. Finalized prose is sufficient; token streaming
is not promised.

`waitMs` is 0–4000, default 4000, after the first observation. Initial
acquisition has a separate four-second deadline, so a request takes at most
eight seconds. An unchanged wait returns the same cursor, `changed=false`,
`reset=false`, `conversation=null`; retain the previous view. Changed responses
contain one full bounded compact replacement with `reset=true`. Consumers must
replace their selected window, including removals/rewinds. Cursors are scoped
to server, session, visible content and window, with no retained cursor registry.
A foreign/stale cursor in the current format returns explicit replacement
state. A malformed or unsupported cursor format returns 400. This contract
promises current-state recovery, not event-log replay or every intermediate
message. Coverage still describes retained history limits.

One request owns at most one response and one bounded wait. There is no SSE/PTY
or permanent per-client loop in this slice. Requests for the same session and
applied compaction scope share acquisition and coalescing; different message
limits share that source. A disconnect, deadline, controller replacement or
launch-credential revocation cancels demand; the final consumer releases the
source/watch/viewer. Active private reads revoked or detached return 503 where
the transport remains writable; later revoked-credential requests return 401.
Slow readers cannot accumulate repeated snapshots or keep observation alive
after the one response has been selected. Clients own retry/backoff and should
use bounded waiting rather than a tight zero-wait/error loop.

### Session state following

Implemented in revision `2026-12-14.1`: `GET
/v0/servers/{serverId}/sessions/{sessionId}/follow` provides lightweight,
transcript-free bounded following over canonical session detail (`sessionDetailSchema`).
Without `after`, it returns current session detail, an `s1` cursor, and
`changed=true`. Reissue with `after` and `waitMs` 0–4000 (default 4000) to wait
for state (`launching`, `in-turn`, `waiting-input`, `background`, `compacting`,
`idle`, `not-running`), `queuedInputs`, settings, routing, or metadata changes
without reading transcript files or consuming `ConversationSubscriptions` slots.
Volatile `updatedAt`-only ticks are excluded from the cursor so file writes
during an active turn do not wake state waiters spuriously. Initial acquisition
has a separate four-second deadline (total request lifetime at most eight
seconds).

In revision `2026-12-14.2`, `sessionDetailSchema` also exposes optional
`queuedInputs` (count of active queued inputs on the live owner awaiting
automatic delivery, excluding failed/unconfirmed compaction holds and
restart-paused items). Waiters can treat `state === "idle"` with
`queuedInputs > 0` (for example, a `patient` input counting down its quiet
window or a pre-compaction entry) as pending work rather than settled idle.

Since revision `2026-12-30.1`, session detail and `sessions` rows carry
`busyness` while the session has a live process, and rows carry `queuedInputs`
too. It answers whether a queued message can be read soon, from memory, so a
supervisor can read it for every session it lists:

- `turnStartedAt` and `inTurnDurationMs` (null when no turn runs) date the
  running turn as this server saw it. An approval or question does not end a
  turn. The age is outside the follow cursor, so it wakes no waiter.
- `queuedByDelivery` counts all of YA's live queue as `deferred`, `patient` and
  `steer` (steers held behind a compaction or their sender's earlier input), and
  `oldestQueuedAt` dates its oldest entry. Unlike `queuedInputs`, it includes
  what a failed or unconfirmed compaction holds, and `compactionBlocked` says
  that one does. YA's own commands, such as `/done`, count only in
  `queuedInputs`.
- `steerable` says whether a steer can reach a running turn.
  `providerRetainingWork` says that patient input will wait past the turn's end.

Since revision `2026-12-23.1`, a Codex session whose turn ended while a
subagent still runs reports `state: "background"`, not `idle`:

- To learn that the turn has completed, read the conversation: it settles to
  `idle` at the turn's end whether or not a child runs. Do not wait for
  `state === "idle"`.
- `background` ends when the last child does, which starts no turn by itself.
  That can take as long as the child's work, so a waiter needs its own limit.
- `idle` may never be observed: input held for the children starts a turn at
  their end, and the state goes from `background` straight to `in-turn`.
- Input sent during `background` starts a turn at once, except `patient`
  input, which waits for the children.

`followSession` delegates authorization and launching-session visibility to
`session`, requires the `session` grant on peers, registers no process viewer
retention ref, and cancels all `EventBus` / `Process` / receipt listeners
immediately on timeout, disconnect, or revocation. While a visible
`resumeSession` receipt is `dispatching` or `queued` for an `idle` or
`not-running` session, `session` and `followSession` report `state: "launching"`
(preserving existing session metadata) and subscribe `/follow` to that resume
receipt so waiters immediately started after `POST .../resume` wait cleanly
through startup until the session enters `in-turn` or the resume fails. Cursors
are stateless and
server-scoped, so they survive server restarts cleanly. Unlike
`followConversation`, each `followSession` request performs its own lightweight
point read rather than sharing a coalesced conversation owner. Session state
remains an observation, not proof of turn completion; read `/conversation` to
inspect actual output.

## Session command authority

Implemented in revision `2026-10-30.6`, behind **Agent session commands** in
Settings → Local Access (`agentApiManagementEnabled`, default false). This
setting is independent of read-only **Agent API discovery**. It enables v0
native creation and messaging for ordinary authenticated operators and grants management to
new eligible local agent launches when discovery is also enabled. Existing
read-only leases remain read-only. `/me` records `management=true` only on an
explicit management lease; `/access` lists credential-authorized operations.
Missing management authority returns 403, and a management launch whose owning
session is not yet bound returns `409 identity_pending`. Caller JSON/headers
cannot supply creator identity or command authority. Limited users cannot use
these command/audit surfaces in this first profile.

Turning discovery off, or turning management off, revokes current profile agent
API leases, including active waits. Turning management on does not upgrade old
leases. Enablement is rechecked immediately before durable admission after
asynchronous catalog lookup. Already accepted native work remains target-owned;
revocation/disconnect is not rollback, process termination or an automatic retry.
A hosted provider launch requires the distinct `agent-api-management` host
feature; an older source host must be restarted before issuing management
leases. In-process paths do not require that host. UI support uses a distinct
optional `agent-api-management` capability; older servers hide the command
setting and receive no unsupported field. This adds no peer grants or remote
access and retains the existing supported-release/transport horizons.

### Update session metadata

`POST /v0/servers/{serverId}/sessions/{sessionId}/metadata`
(`updateSessionMetadata`) accepts an `Idempotency-Key` and a strict JSON object
with at least one of these fields.

- `title` sets a custom title of up to 1000 characters. Null or blank text
  restores the native title.
- `labels` replaces all labels. The target trims, lowercases and deduplicates
  the list in first-seen order. It accepts at most 256 input entries and 16
  unique labels, using the same syntax as the catalog filter. Null or `[]`
  clears all labels.
- `inboxVisibility` accepts `active-only`, `attention-only`, `default` or null.
  Null and `default` restore the default Inbox visibility.
- `boss` (revision `2026-12-25.2`) is for a [project's boss](project-boss.md)
  using its own launch credential. `"caller"` puts the session under it and null
  takes it out. Any other caller, a peer included, gets `403 forbidden`. A
  session that is a boss itself or is under another boss returns
  `409 session_boss_conflict`. `ya-v0 adopt` and `ya-v0 release` send this. An
  older server returns `400 invalid_request`.

Fields omitted from the body keep their current values. The target saves
the patch and attempts to publish the metadata change before returning HTTP
202 with updated session detail. A notification failure leaves the saved
update successful. The change is visible to subsequent label-filtered
lists and can wake an active `followSession` wait.

The target requires enabled session management and operator authority.
A launch credential also needs explicit management and a bound owning
session. A peer needs both `updateSessionMetadata` and `session` grants and
access to the session's project. Missing authority returns `403 forbidden`.
A management launch still awaiting its own identity returns
`409 identity_pending`. A target still launching returns
`409 session_not_ready`. A missing or inaccessible session returns
`404 session_not_found`, or `503 catalog_not_ready` when the catalog is
incomplete. An unavailable metadata writer or controller returns
`503 controller_unavailable`. Invalid input returns `400 invalid_request`.

Retry with the same key, target and body for the original successful detail
while the target process retains the key. Within the caller's scope, reusing
the key for a different session or body returns `409 request_id_conflict`.
The target compares submitted JSON field values before normalization, so
changes to label case or title whitespace can conflict. If the write fails,
retry with the same key. If the write succeeds and the detail read fails, a
retry can recover the detail without applying the patch again. Retries still
require current authority and access. The target remembers a
bounded number of requests in memory and forgets them on restart. Use the
target's `capabilities` and focused schemas for `sessions` and
`updateSessionMetadata` to discover both operations.

### Switch an existing session's router account

`switchRouterAccount` uses
`POST /v0/servers/{serverId}/sessions/{sessionId}/router-account` with an
`Idempotency-Key` header. Send either `{routerId?, routerPoolId, routerAccountId}`
or `{direct: true}`. An explicit `routerId` pins that router. Omitting it
selects the one connected router that offers the pool, as described in
[Agent Auth Router](agent-auth-router.md#multiple-router-connections); an
ambiguous pool fails the receipt with `router_ambiguous`. Pool IDs
use lowercase UUID syntax, and account IDs use
1–128 letters, digits, underscores or hyphens. Both body forms reject extra
fields. The operation uses the same management authority as `stop`. A peer
needs both `switchRouterAccount` and `session` and access to the session's
project. Check the target's `capabilities`, the caller's `access` and the
focused `/help?operation=switchRouterAccount` and
`/schema?operation=switchRouterAccount`.

Both running and stopped sessions can switch. The
[Account tab's switch rules](agent-auth-router.md#pools-and-quota-overview)
apply, including model, thinking and service-tier compatibility. Claude and
Codex can move between Direct and AAR. Routed Antigravity can switch between
AAR accounts because both use the same native store. A successful switch
saves the pin and stops a running provider, which can interrupt a turn or
background work. The next resume uses the new pin. Direct on an already
Direct Claude or Codex session succeeds without stopping it.

Preflight errors return without reserving a receipt. Invalid input returns
`400 invalid_request`, missing authority returns `403 forbidden`, and
launching targets return `409 session_not_ready`. A missing session returns
`404 session_not_found` or `503 catalog_not_ready` while the catalog is
incomplete. A target without saved switch metadata returns
`404 session_not_found`. A server without a switch owner returns
`503 router_unavailable`.

The command returns HTTP 202 with `kind: "switchRouterAccount"`. Follow the
receipt for `state: "accepted"` and `result.routerBinding` (the public
binding or null for Direct), or `state: "failed"` and `failure: {code, message}`.
Provider and execution restrictions settle the receipt as `invalid_provider`,
`separate_stores`, `session_reconnecting` or `unsupported`. Router failures
can report `router_unavailable`, `router_refused`, `account_unavailable`,
`login_required` or `unsupported`. Without `routerId`, a pool offered by
several connected routers fails with `router_ambiguous`, a pool offered by
none with `router_selection_not_found`, and a pool not found while another
router could not be checked with `router_unavailable`; each message names
the routers. Refusal to allocate the new pin preserves
the old pin. `switch_shutdown_failed` means the new pin was already saved
when stopping the old process failed. For `switch_failed`, inspect the
current pin and provider state. Outcome details contain only public metadata
and safe messages.

The same authorized request key and body return the existing receipt without
dispatching a second switch while the receipt is retained. A different target
using the same key returns `409 request_id_conflict`. As with other controls,
receipts are bounded and a server restart clears them.

### Creation and retry receipts

The [YA-owned creation owner](session-identity.md#selected-ownership-boundary)
saves accepted launch inputs and their attachment claims before native
dispatch. The v0 receipt tracks admission and delivery and lasts for the
controller process. It carries no prompt or attachment bytes.

`POST /v0/servers/{serverId}/sessions` accepts an `Idempotency-Key` header
and strict JSON with `projectId`, exact initial `prompt` and optional
`provider` and `attachmentIds`. Optional model,
thinking/effort, permission mode and service tier map to incumbent native
launch controls. With a provider or model named, permission mode defaults to
`default` and bypass must be explicit; otherwise
[saved defaults](#what-a-launch-can-leave-out) apply.
Catalog projects can launch the target server's enabled providers. Claude,
Codex and Antigravity support AAR routing. Pi, Claude Gateway, Claude Ollama,
CodexOSS, Grok and OpenCode launch directly. For these direct-only providers,
omit router fields and use `selection?provider=<id>` to discover native model
IDs and thinking controls. They use their own provider defaults when the model
is omitted, even when the caller has an AAR binding. For example, a Pi
request can use
`{"projectId":"<projectId>","provider":"pi","model":"ya-thor/Qwen/Qwen4-35B-A3B-FP8","prompt":"Review this project"}`.
The prefix is the Pi provider ID for the configured service.

Antigravity uses direct native model IDs from
`selection?provider=antigravity&routing=direct` along with optional `thinking`
selection on `agy` 1.5+ (`off` maps to the model's lowest offered thinking
level; legacy effort-suffixed model IDs also remain accepted). Antigravity
creation rejects plan mode and service tier.
The creation receipt reports launch failure when the installed runtime or
selected model does not offer the requested thinking level.
Optional `apiClient` names the calling program, and optional
`bootInstructions` replaces the operator's user-level instructions and user
skills for Claude and Codex; both are fixed for the session's life. Their
contract is [session boot instructions](session-boot-instructions.md).

Claude sessions created here normally start
[without MCP servers](#mcp-servers-in-agent-created-sessions).

Optional `labels` and `inboxVisibility` are saved with the session before
provider launch. Labels are strings trimmed and lowercased, must match
`^[a-z0-9][a-z0-9._-]{0,31}$`, and are deduplicated in first-occurrence order
with a limit of 16 unique labels. Visibility accepts `default`,
`active-only`, and `attention-only`. Invalid values return HTTP 400. Omit
labels or send `[]` for no labels. Omit visibility or send `default` for
normal [Inbox tiering](inbox.md#session-labels-and-inbox-visibility).

Session list and detail reads return nonempty `labels` and non-default
`inboxVisibility`. Missing fields mean no labels and default visibility.
New-session schedule targets accept the same optional fields, and existing
schedules retain their behavior. Resumes preserve the saved fields. Forks and
clones start without inherited fields.

Check `GET /v0/servers/{serverId}/capabilities` for `sessionLabels: true` on
the target before sending either field in a create request or schedule
target. Omit both fields when the target omits the flag, since older targets
validate request fields strictly. This contract is also advertised in
`/api/version` as `session-labels` (capability ID 167, introduced in 0.15.2).

Blank creation, remote executors, creating or removing worktrees, managed
delegation, terminal execution and provider upgrades are outside this slice. Global agent
context and native launch ownership/admission remain shared with existing YA
sessions. V0 asks for settled native identity before reporting an accepted
canonical session id. Fork and /btw parenting remain separate from creator facts.

The response is `202` with a receipt before native launch completion.
Use a caller-generated 8–128 character retry key and repeat the identical body
after response loss. Scoped retry identity includes authenticated principal,
origin server/session, operation, target project/session and request id; a new
provider launch of the same originating session can recover the same receipt.
The first originating launch id stays in the audit record. Conflicting payloads
return `409 request_id_conflict`. Existing identity is resolved before mutable
catalog/provider checks; disabling a provider or removing a project cannot
make an authorized retry launch a duplicate. There is no automatic side-effect
replay, provider restart or fallback routing.

`GET /v0/servers/{serverId}/receipts/{receiptId}` observes `dispatching`,
`queued`, `accepted`, `failed` or `uncertain`. These describe admission evidence,
not successful response completion. Native capacity rejection is recorded as a
known failure. [Provider memory admission](provider-memory-admission.md)
reports a verified pre-spawn refusal as `failed` with
`failure.code: "capacity_unavailable"`. A create or resume over the
[automated launch rate](provider-memory-admission.md#automated-launch-rate) is
also known not to have been dispatched. It reports `failed` with
`failure.code: "automated_launch_rate_limited"` and says when to retry with a
new request id. A Claude executable that is missing or
cannot run is also a known pre-spawn failure with
`failure.code: "claude-executable-unavailable"` and recovery guidance. An
installed provider that refuses before starting with a stated reason, such as
an [Antigravity runtime below its floor](antigravity.md#supported-runtime),
is a known pre-spawn failure with `failure.code: "startup-unavailable"` and
that reason as its message. Agent Auth Router refusing the launch is one too,
with `credits_required`, `router_ambiguous`, `router_selection_not_found`,
`router_unavailable` or `admission_rejected`. All of these read the same whether
the launch ran at once or was queued first.
An exception after reservation or a queued startup failure without a verified
refusal is uncertain. Never
generate a new retry key merely to escape that uncertainty. Unique live-owner API-input
admission/consumption evidence can reconcile a target binding without launching
again. Inherited transcript UUIDs and optimistic user echoes are not admission
proof. Missing, evicted or ambiguous evidence remains uncertain. Cancellation
after reservation cannot assert that a provider was never launched.

Revision `2026-11-17.2` makes a reserved YA id readable during startup. While
the creation receipt is `dispatching` or `queued`, single-session detail
returns 200 with `state: "launching"`. The response has the reserved id,
project, provider and receipt update time, with a null title. Ordinary detail
provides settings, routing and backing store once available. Local operators
and the originating peer with current session and project grants can read the
launch status. Session collections use the ordinary catalog. Subresources that
require ordinary detail return `409 session_not_ready` while detail reports
`launching`. Follow the creation receipt for admission and the conversation
for the actual reply.

Receipts and their retry identity last for the server process only. They are
held in memory, separately from native transcripts and existing client creation
hints, and contain no prompt bodies or credentials. After a YA restart every
earlier receipt id returns `404 receipt_not_found`, and a retried key is a new
request: it is admitted, and can launch or deliver again. A caller that lost a
response across a restart must inspect existing sessions and their
conversations before retrying. Nothing is resent automatically, and an
unfinished operation is not reported as uncertain after the restart, because
its receipt no longer exists.

Each process retains at most **10,000 receipts**. At capacity a new request
evicts the oldest receipt that is no longer in flight; its id then returns 404
and its key becomes a new request. Receipts still in flight (dispatching,
queued, or accepted input awaiting delivery or compaction evidence) are never
evicted; only when all 10,000 are in flight does a new request fail
`503 receipt_capacity`. Replays and reads of retained receipts remain available
at capacity. There is no expiry timer.

The trusted creator of a v0-created session is not a receipt: it is committed
to the [relationship graph](session-relationships.md) as a `created_session`
fact before the receipt records the session id, and survives restart. Migration
39 dropped the former `agent_api_receipts` table; creator relationships
recorded from it remain. At most 16 native admission promises run
concurrently, and native Supervisor queues retain their existing limits. No new
background poller or workflow queue is added. Public session ids remapped by
builds before 2026-11-03 still resolve through their recorded aliases, bounded
to 32 hops; nothing writes new aliases.

`GET /v0/servers/{serverId}/sessions/{sessionId}/relationships` returns the
session's v0 creation receipt and a bounded page of initiated command receipts
retained by the current server process. After a restart `creation` is null and
`initiated` lists only newer commands; the durable creator remains readable as
a `created_session` relationship with `includeRelated=true`. `creation=null`
does not prove that a session was human-created.

The [durable relationship design](session-relationships.md) proposes a shared
application read model for these trusted creator facts, provider children and
YA lineage. It preserves the receipt owner and does not reinterpret initiated
message commands as parent/child creation. No response fields or authorization
rules are changed by that proposal; extensions need their explicit contract.

Both ends retain source/destination public server ids, trusted source session,
launch, principal, request id and time. For a paired server, source and
destination are different profiles; [peer access](peer-access.md) owns that
identity and routing. Audit reads require operator authority and never disclose related
private session ids to limited users. Canonical-id remaps share a multi-subscriber
Supervisor observer so provenance does not replace existing issue remapping.

Help and schema support `?operation={operationId}` for a concise operation
reference/request schema; the full reference remains available without it.
Request bodies are limited to 256 KiB before command dispatch. When an early
network rejection closes an upload, clients may observe a transport error;
no oversized request may reserve or launch work.

### MCP servers in agent-created sessions

The server setting `agentSessionsWithoutMcp` (Settings → Local Access, **Keep MCP
servers out of agent-created sessions**) defaults to true (2026-12-29). While on,
a Claude session whose saved `creationProvenance.surface` is `api`, meaning an
agent, script or schedule created it rather than a YA client, launches with
`--strict-mcp-config`: no configured MCP servers and no claude.ai connectors.
The setting is read at every launch, so a change reaches a running session at its
next resume.

- `routerClaudeAiConnectors` has no effect on such a session while the setting is
  on, whether requested, inherited from the caller or copied from saved defaults.
- YA's archived recap, retitle and fork-summary sessions count as agent-created.
- Prompt-cache keepalive matches the session it keeps warm, or it would miss the
  cache; it runs one turn with every tool denied.
- Sessions started in the web or desktop client, a project boss included, keep
  their MCP servers. Codex and other providers keep their own configuration
  ([sketch](../gaps/sketches/agent-sessions-without-mcp-other-providers.md)).
- YA's own helper queries never load MCP servers, whatever the setting.
- Turned off, agent-created sessions load what the operator configured.
- Clients show the control only when the settings response carries the field;
  older servers neither send it nor withhold MCP servers.

On is the default because connectors hand unattended sessions the operator's mail
and files without anyone choosing it. This is a maintainer-approved exception to
[vanilla defaults](vanilla-defaults.md#known-exceptions).

### Run in a Git worktree

A project's sessions can run in any of its linked Git worktrees while staying
filed under the project. `createSession` takes an optional `worktreePath`: the
absolute path, on the target server, of an existing linked worktree of
`projectId`. The provider's working directory is that folder, and uploaded
`attachmentIds`, still uploaded under the project, are delivered from its
attachment storage. YA creates and removes no worktrees here.

Check `GET /v0/servers/{serverId}/capabilities` for
`createSessionWorktree: true` first. An older target validates bodies strictly
and returns `400 invalid_request`. `ya-v0 new --worktree <path>` makes that
check. It resolves a relative path only for a server on the same machine (the
launch socket or a loopback URL), and sends every other path as given.

- **What is accepted.** The target follows symlinks, then requires a
  directory whose Git registration in the project's repository names it back.
  For a project that is a subfolder of a checkout, that is the same subfolder
  of the worktree. The project's own folder, a plain or missing folder, a file,
  another repository or its worktree, a submodule, a bare repository, a
  forged `.git` and a link leading elsewhere are all refused, as is a worktree
  that access rules
  [keep as a project of its own](project-paths.md). Every refusal is the same
  `400 invalid_request`, which repeats no path and does not say which
  check failed, so a peer cannot use it to explore the host.
- **Authority.** The field adds none. A peer needs what any creation needs,
  including its grant on `projectId`, and reaches only that project's
  worktrees. Limited users have no v0 creation.
- **Launch.** The target checks the folder again whenever launch authority is
  checked, so also when a queued launch leaves the queue. If the folder was
  removed or replaced by then, the receipt is `failed` with
  `failure.code: "worktree_unavailable"` and no provider started. Losing it
  after dispatch began is `uncertain`, like any other failure there. YA never
  falls back to the project's folder. The worktree is
  [remembered as the project's](project-paths.md#a-worktrees-sessions-are-listed-under-its-project)
  once a session has started in it, so a refused or cancelled launch leaves
  nothing behind.
- **Retries.** `worktreePath` is part of the request, compared as sent. The
  identical retry returns its receipt even if the worktree is gone since. A
  different or omitted path with the same key returns
  `409 request_id_conflict`.
- **Reads.** `sessions` and `session` return the resolved `worktreePath` for
  every session YA files under a project while it runs in a worktree, however
  it was started. The field is absent for a session in the project's own
  folder, and while initial creation reports `launching`. It stays while a
  later resume starts.
- **Later turns.** `resumeSession` runs in the same worktree, and fails naming
  `project-folder-missing` once it is removed. Before every such launch,
  queued ones included, the target verifies the folder as it does for creation.
  If the folder was replaced, belongs to another repository now, or became a
  project of its own under access rules, the receipt is `failed` with
  `failure.code: "worktree_unavailable"`. The check is against the project the
  session was created in, so moving a session to another project does not stop
  it. A session made by `/clear` after such a move is refused, because its
  worktree was never one of the project it was created in. A fork, clone or
  restart made in the app
  [stays in the worktree](project-paths.md#continuing-a-worktrees-session).
- **Schedules** do not accept `worktreePath`: a worktree seldom outlives the
  schedule.

### What a launch can leave out

A caller can name a model by a short name, and can leave the provider out. One
resolver on the target server does this for bosses and scripts, so they agree. A
[schedule](#schedules) still names its provider. The receipt's `launch` states
the provider, model, thinking and permission mode requested of the harness; it
has no model when the harness or an inherited router account chooses one.

**A model without a provider** is looked up in this order:

1. the operator's short names (Settings → Local Access → Short model names);
2. a harness's own name, such as `codex`, with its default model;
3. a vendor's prefix, such as `claude-` or `gpt-`;
4. the catalogs of the vendors' own harnesses (Claude, Codex, Antigravity,
   Grok), as an exact id or one word of it: `sol` is the newest `gpt-…-sol`;
5. an exact id in any other enabled harness.

An unknown name is refused with the names that are known. With a provider named,
short names work within it, but an exact id of its catalog always means itself.
A request with router fields keeps its model as written, because the router has
its own names.

**Saved defaults** fill in the rest:

- A caller that names neither provider nor model gets the operator's New Session
  defaults, including the permission mode. Naming either means the provider's own
  defaults, as before.
- A [boss session](project-boss.md) also gets defaults for each thing it leaves
  out, from the settings for sessions a boss starts and then from the New Session
  defaults.
- Effort from the New Session defaults is lowered to `high` if it is above that:
  the operator chose it for their own sessions, not for ones agents start. An
  explicit `thinking`, or the settings for sessions a boss starts, can be higher.
- An effort level is a default only for a model that has it. A service tier or
  router pool applies only to the model it was saved with. A pool saved for the
  sessions a boss starts comes before the caller's own router account. When YA,
  not the caller, chose a harness other than the caller's, the launch goes direct.
- A permission mode saved together with a sandbox is not used, because an API
  launch has no sandbox.

A retry is matched on the request as it was sent, and leaving a choice out is not
the same request as naming its default. So changing a default between
two attempts neither starts a second session nor reports a conflict.

The `projectBoss` capability covers `launchModelNames` and `projectBoss.workers`
in the server settings; the client shows neither without it. An older server
answers 400 to a request without a provider.

### Project-scoped attachments

`POST /v0/servers/{serverId}/projects/{projectId}/attachments?offset=0`
stages one file. Use a unique `Idempotency-Key` per file and send JSON
`{name, mimeType?, size, sha256, data}`. The size and lowercase SHA-256
describe the whole file. Each `data` field holds up to 128 KiB of raw bytes
encoded as standard padded base64. An empty file uses an empty data field.

Repeat the same metadata and key with the returned `nextOffset` until
`attachmentId` is present. Retry a lost response with the same offset and
bytes. A changed key payload returns `409 request_id_conflict`; an offset that
cannot be accepted returns `409 attachment_offset` with the expected offset.
Concurrent attempts against the same upload return `409 attachment_busy`.
Incomplete uploads expire after 15 idle minutes or a controller restart.
If an upload has expired while incomplete, restart at offset zero.
Completed uploads survive controller restart and are reusable for one hour.
Files are limited to 64 MiB or the server's lower upload limit. The target also
enforces a profile-wide 512 MiB and 512-file staging limit and permits eight
incomplete uploads at a time. Each local owner, owning agent session or peer
credential can hold at most 128 MiB, 64 files and two incomplete uploads
across projects. A peer's quota spans its source sessions.

An upload requires the existing management opt-in and access to the target
project. A peer also needs `uploadAttachment` in its directional grant.
An attachment ID belongs to its target profile and project and to the
authenticated owner, owning agent session, or incoming peer credential
and source-attested session that uploaded it. Each use checks the corresponding
create, resume or input authority. Missing, expired, or out-of-scope IDs return the same
`404 attachment_not_found`. The upload API returns no filesystem path.

Pass up to 64 distinct IDs in `attachmentIds` on creation or prompt input.
Use `prompt: ""` or `text: ""` to send only attachments. File references,
including images, use the same provider input format as the composer.
Creation seals the complete selection before accepting it. Follow-ups
materialize the complete selection before queueing, and a preparation failure
queues nothing. Session-owned files follow the existing attachment storage
policy and survive staging expiry, including in restart-paused patient input.
A matching command retry returns its receipt even after the original staged
IDs expire, while that receipt remains available.
See [attachment storage](attachment-storage.md#v0-project-uploads).

Both local and peer callers use the same bounded JSON transfer, so ordinary
v0 request and peer frame limits remain in force. Each chunk is individually
authorized at the target. Upload chunks have target retry state and do not
occupy the native command receipt or outbound ledgers on current servers.
Check the target's `uploadAttachment` capability before sending a chunk.

### Resume a stopped session

`POST /v0/servers/{serverId}/sessions/{sessionId}/resume` (`resumeSession`)
requires [session command authority](#session-command-authority). Peer
credentials require both `resumeSession` and `session` grants, access to the
current project, and explicit acknowledgement of server-account execution
authority at enrollment. Capabilities list implementation support and access
lists the caller's operations.

Send an 8–128 character `Idempotency-Key` and strict JSON
`{prompt,attachmentIds?}`. The prompt may contain up to 100,000 characters.
Blank text requires at least one completed attachment ID from the caller's
target project. Unknown fields, including provider, model, routing and
sandbox overrides, return `400 invalid_request` before admission.

Resume launches in the session's project with its saved provider, model,
thinking, effort, permission mode, sandbox and current router pin, including a
pin just changed with `switchRouterAccount`. Admission returns HTTP 202 with a
`resumeSession` receipt containing the project ID, canonical session ID and
requested URL session ID. Retry the same body and key for the existing
receipt even after the session starts. A changed body with the same key
returns `409 request_id_conflict`. Receipt and retry identity last for the
server process.

A running session or an existing queued resume returns
`409 session_already_running` without a receipt. Use `createInput` to send a
follow-up to a running session. Against a stopped session, `createInput`
returns `409 session_not_running`. A launching target or a terminated process
whose provider shutdown is still unverified returns `409 session_not_ready`. A missing target returns `404 session_not_found` or
`503 catalog_not_ready` while the catalog is incomplete.

Follow the receipt while worker capacity is unavailable and after dispatch.
A `/clear` prompt that has to wait stays `queued` under the cleared session's
ID. It becomes `accepted` with the new session's ID once that session starts,
or `failed` if it cannot.
If another activation wins after admission, the resume receipt fails with
`session_already_running`. Known launch refusals, including a deleted session
directory (named in the message with `project-folder-missing`), a
[worktree that is no longer the project's](#run-in-a-git-worktree) (`worktree_unavailable`), retired or unconfigured provider, removed SSH executor, router
refusal before provider start or memory limit, settle as `failed`. A
`session_not_ready` refusal discovered after admission also settles as
`failed`. When startup confirmation fails or the router pin changes after
provider start, the receipt can settle as `uncertain` with
`failure.code: launch_uncertain`. YA keeps the session's attachment files
and can reconcile the receipt from later provider evidence. Keep the original
key when checking an uncertain launch to avoid delivering the prompt twice.
`delivery: consumed` means the provider consumed the resume prompt. Read the
session conversation for the reply.

### Attributed queued input and consumption

`POST /v0/servers/{serverId}/sessions/{sessionId}/inputs` (`createInput`)
accepts strict JSON `{type:"prompt",text,attachmentIds?,delivery?}` or
`{type:"compact",instructions?,afterCompaction?,delivery?}` and an `Idempotency-Key` header.
It uses the same explicit management opt-in, trusted origin and process-lifetime
scoped retry rules as creation. `text` is at most 100,000 characters and may
be empty with an attachment. The submitted text keeps its existing command
semantics, with a list of file references appended when attachments are present. Claude Code itself runs a leading
native command such as `/compact`; Codex receives it as plain text. A prompt
`/compact` is not YA queued compaction, so its receipt reports no compaction
outcome and YA holds no later input for it. Only the incumbent active native
owner can accept a new input; otherwise return `409 session_not_running`.
There is no implicit resume, interruption, mode/model change or provider
restart. An authorized identical retry resolves the original receipt before
looking at the mutable catalog or checking whether its process still runs.
A conflicting body/key returns 409; no input is repeated.

Input enters YA's provider-agnostic queue through the same admission code as
the composer's `POST /api/sessions/{id}/messages`
(`routes/session-input-admission.ts`), so delivery intents, queued compaction
and patient persistence cannot drift between humans and agents. The provider's
native input queue is not exposed (no `direct` delivery):

- `steer` (default for prompts when `steerAfterSeconds` is omitted) joins an
  active turn where the provider supports steering and otherwise queues after
  it. It follows the server's settings for the user's own Send, **Steer now**
  included, and does not stop a running tool: Claude Code moves a foreground
  Bash command to the background, where it finishes. `deferred` (default for
  `type:"compact"` and when `steerAfterSeconds` is set) is YA's regular queue,
  delivered at the next turn boundary — use it only when work should wait for
  the current turn to end. `patient` waits for the turn and any background work
  holding the session to end, then on Claude Code and Antigravity also for the
  default quiet interval, and survives restart as `paused-after-restart`. A
  session with no active turn (`idle` or `background`) receives deferred and
  steer input at once.
- `steerAfterSeconds` (1–86,400; prompts with `deferred` or `patient` delivery;
  revision `2026-12-30.1`, capability `inputDeliveryDeadline`) is a
  [delivery deadline](queued-messages.md#delivery-deadline): a turn still
  running that long after the receipt's `createdAt` gets the input as a steer. `inputs` reports
  it as `deliveryDeadlineAt`. A server without the capability refuses the
  unknown field with 400 and queues nothing.
- A steer never passes its own sender's queued input. Earlier deferred and
  patient entries from the same session go ahead of it in order, and it waits
  as queued behind a compaction that the same sender queued or that is due at
  the turn's end, or while an earlier steer is unanswered or was refused. Such a
  steer can be cancelled like other queued input. Other senders' queued input keeps its place. Callers without a
  session id count as one sender.
- `type:"compact"` is [explicit queued compaction](queued-messages.md#explicit-queued-compaction),
  never parsed from text. Claude receives `/compact <instructions>`; Codex uses
  its native compaction RPC and ignores instructions; Pi uses its own RPC and
  passes instructions along. Its `deferred` or
  `patient` boundary is the same as a prompt's: deferred compaction does not
  wait for background tasks. Later input waits until
  compaction succeeds; a failure holds it until the compaction is cancelled.
  A session that cannot queue compaction returns
  `409 compaction_unsupported` before any receipt exists. Provider descriptors
  report `compaction: {supported, honorsInstructions, continuesWithInstructions}`.
- `afterCompaction` (`stop` by default, or `continue`) states what the harness
  does once compacted, because harnesses differ. Claude, Codex and Pi stop.
  Antigravity (`continuesWithInstructions: true`) answers instructions as its
  next request in the same native prompt, for as long as the model works, and
  stops only without instructions. A request whose `afterCompaction` the
  harness cannot honour returns `409 compaction_continuation_unsupported`
  before any receipt exists, naming what to send instead, so instructions on
  Antigravity need `afterCompaction:"continue"`. A continuing compaction
  reports `compacted` when the native checkpoint lands, then runs as an
  ordinary turn (`in-turn`, stoppable, steerable) that later deferred input
  waits behind.
- Self-compaction then ends the turn. Where compaction stops, queue the
  compact, then the continuation prompt. Where it continues, queue one compact
  whose instructions are the continuation, with `afterCompaction:"continue"`,
  and no separate prompt, which would repeat finished work.

The receipt id is also the input's queue id (`tempId`), so receipt, list entry
and cancellation share one id. A `202` receipt's `state=accepted` means YA queue
admission. `input` reports `{type, delivery, status, compaction?, afterCompaction?}`: `status` is
`queued`, `released` (handed to the provider), `cancelled` (removed before
delivery) or `paused` (left the live queue without delivery evidence, for
example across a restart, with `delivery=uncertain`). `delivery=consumed`
means the native provider input iterator consumed that API input; it does not
mean provider acknowledgement or successful response completion. Native
batching can consume several submitted messages in one turn, including
interrupt concatenation; constituent identities survive that batching. They are
server-stamped; the public request body cannot supply submission/origin
metadata. A user echo alone never establishes consumption. Compact receipts
report `compaction` pending, compacting, compacted, failed or unconfirmed, and
`completion` compacted, failed or unconfirmed (no outcome after 180 seconds),
because YA observes that outcome; a compacted input reports `delivery=consumed`.
Claude consuming the `/compact` text is not compaction evidence, and a queue
drain or transfer that removes a compaction reports `paused` with uncertain
delivery rather than success. A prompt counts as released only with native
admission or consumption evidence; an ambiguous removal, such as an interrupt
that drains and requeues the queue, leaves it queued. Admission rechecks command authority
and owner shutdown synchronously before the queue mutation.
A steer the provider takes directly into its active turn yields no
consumption evidence, so its delivery stays unknown (uncertain once the owner
ends). Prompt `completion=unknown` remains explicit; idle or an unrelated reply
does not complete it. Follow the session's compact prose to interpret the response.

When an owner completes, aborts or detaches, or existing session controls remove
unconsumed input, `delivery=uncertain` is explicit. A YA restart forgets the
receipt instead; inspect the session's pending inputs and conversation. Receipt reads/follow can reattach to a uniquely
identified incumbent owner and reconcile positive admission/consumption evidence;
they never automatically requeue input. Queue status is observed only while the
admitting command owner runs. Each process/queue retains at most 512
positive API identities for this reconciliation; absent evidence is inconclusive.
Native observation shares one monitor per process, bounded to 128 processes and
1,024 pending API inputs, and releases after consumption, cancellation, completion
or command service shutdown. No transcript poller is added.

`GET .../sessions/{sessionId}/inputs` (`inputs`) lists the canonical queue
projection in delivery order, at most 500 items: composer-queued items with
`receiptId: null`, restart-paused patient items (also for a stopped session),
a running compaction and YA-owned commands (`type:"command"`, not
cancellable). Items report id, type, recorded delivery intent, status
(`queued`, `paused-after-restart`, `compacting`, `failed`, `unconfirmed`),
cancellability, creation time and recorded creator provenance (`origin`,
`sourceSessionId`, `sentByUser`). Limited users are refused; peers need an
explicit `inputs` grant and see `text: null` without `conversation`.

`POST .../sessions/{sessionId}/inputs/{inputId}/cancel` (`cancelInput`) with
`{}` and an `Idempotency-Key` removes a queued or restart-paused item, or a v0
steer the provider has not consumed. It replaces the internal deferred,
recovered-queue and steering deletion routes for agents. A dispatched
compaction or YA-owned command returns `409 input_not_cancellable`; input no
longer pending returns `409 input_not_pending`, both before any receipt exists.
The receipt result is `{cancelled:true,inputId}`. Only the named input is
removed: others joined with it in an unread turn stay in its place. It is a POST rather than
`DELETE` so every v0 mutation keeps one retry, receipt and peer-envelope
contract. Steer now, resuming paused items, editing, delivery changes,
reordering and the cross-session Project Queue are not exposed.

Session reads report `state: "compacting"` while a YA-scheduled compaction
(queued, or a patient compact-first gate) runs, which the provider reports as
an ordinary turn. Compaction started by typed provider text is not detected.

`createInput` replaced the earlier `prompt` operation without a route alias,
and a grant naming `prompt` authorizes nothing. Trusted-control pairings cover
every current operation ([peer access](peer-access.md#server-connections-settings)),
so they reach `createInput`, `inputs` and `cancelInput` without re-pairing; an
explicit grant needs each by name. Both endpoints of a forwarded call need this
build.

`GET /v0/servers/{serverId}/receipts/{receiptId}/follow` is operator-only like
receipt reads. The first request returns `{cursor,changed:true,receipt}`. Reissue
that opaque `r1` cursor as `after` with `waitMs=0..4000` (default 4000) to wait for
admission, consumption or provenance changes. Unchanged returns
`{cursor,changed:false,receipt:null}`; retain the previous receipt. Every changed
response is a complete replacement; foreign/stale cursors return current state,
malformed cursors/unknown parameters return 400, and missing receipts return 404.
The store admits at most 128 receipt observers. Disconnect, lease revocation,
command-owner shutdown and finite wait completion release demand. Observer
notification occurs after the durable transaction commits; no event log or every
intermediate transition is promised. Existing command work outlives the reader.

## Schedules

Implemented in revision `2026-12-14.3`: durable, user-requested future and
recurring work on the target server, stored in the profile's discovery SQLite
database and fired by one in-process runner that holds a single timer for the
soonest deadline.

| Operation | Method and path under `/v0/servers/{serverId}` |
| --- | --- |
| `schedules` | `GET /schedules?projectId=&state=&limit=&cursor=` |
| `createSchedule` | `POST /schedules` |
| `schedule` | `GET /schedules/{scheduleId}` |
| `updateSchedule` | `POST /schedules/{scheduleId}/update` |
| `pauseSchedule` | `POST /schedules/{scheduleId}/pause` |
| `resumeSchedule` | `POST /schedules/{scheduleId}/resume` |
| `deleteSchedule` | `POST /schedules/{scheduleId}/delete` |
| `runSchedule` | `POST /schedules/{scheduleId}/run` |
| `scheduleRuns` | `GET /schedules/{scheduleId}/runs?limit=&cursor=` |

- **Authority.** Every schedule operation, reads included, requires
  `agentApiManagementEnabled` and `agentApiSchedulingEnabled` (default true,
  so effective only once management is on) plus the same principal gate as
  `createSession`: limited users, read-only launch leases and launches
  without management return 403; an unbound management launch returns
  `409 identity_pending`. `/access` lists schedule operations only while that
  holds; `/capabilities` lists them whenever the server runs schedules.
  Settings `GET`/`PUT /api/settings` read and change
  `agentApiSchedulingEnabled` independently.
- **Guardrails.** `name` and `reason` are required; `reason` records the
  user's explicit request. Every mutating operation's help repeats the
  guardrail that agents create or change schedules only when the user asks for
  scheduled, future or recurring execution, never for polling, retries or
  watchdogs. At most 50 schedules may be active (`409 schedule_limit_reached`).
- **One-shot** (`when.kind="once"`): RFC 3339 `at` with an explicit offset,
  not in the past at creation. If the runner cannot fire it within 60 seconds
  of `at` (server offline or delayed), the run is recorded `missed`
  (`errorCode=missed_deadline`) and the schedule completes; it never runs
  late. Resuming a paused one-shot more than 60 seconds past `at` records the
  missed run and returns `state=completed` in the same response.
- **Recurring** (`when.kind="cron"`): a 5-field expression evaluated in an
  IANA time zone, at least 5 minutes between fires. Request validation uses
  the runner's own parser and cadence check, so a schedule the API accepts is
  one the runner can evaluate. Ticks missed while offline or paused are not
  backfilled: one stale deadline is recorded `missed` and the next run is the
  next future tick. A tick while the previous run's launch is still pending or
  its session's native owner is not idle is recorded `skipped_overlap`.
- **Dispatch.** Runs execute as the local operator through the same v0 paths
  a caller would use. `new_session` calls `createSession` with the stored
  launch fields, `apiClient` defaulting to `schedule`, and retry key
  `schedule-run-{runId}`; the run records its `receiptId` and, once the
  receipt names it, `targetSessionId`. A launch can return with a receipt
  before its session is known. Follow the receipt for later binding while it
  is retained. `existing_session` calls `createInput`
  with `type=prompt`, `delivery=deferred` and the same key form: an idle
  session receives it at once, a busy one at its next turn boundary. A session
  without a running native owner records a failed run
  (`errorCode=session_not_running`); schedules never resume or restart it.
  A dispatch while scheduling or management is off records a failed run with
  `errorCode=forbidden`. `dispatched` means admitted, not completed.
  `runSchedule` dispatches once now (`trigger=manual`) without changing
  state or `nextRunAt`. Each schedule keeps its 100 most recent finished
  runs.
- **Project.** `projectId` is the `new_session` project or, for
  `existing_session`, the session's project resolved when the schedule is
  created or retargeted; unknown projects, providers and sessions are refused
  before anything is stored. If an existing session changes projects or the
  schedule has no recorded project, dispatch fails with `errorCode=forbidden`
  until the schedule is retargeted.
- **Retries.** Mutations need `Idempotency-Key`. Repeating a key with the same
  body returns the first outcome (the same schedule, or the same manual run);
  a different body returns `409 request_id_conflict`. Keys are remembered in
  memory for the server process (up to 256, with pending requests retained
  until they settle), like receipts.
- **Lists.** `schedules` orders newest `createdAt` first, then id, with
  offset cursors and exact `projectId`/`state` filters. Pages can contain fewer
  items than requested to fit the transport. Continue with `nextCursor`.
- **Peers.** Schedule operations forward to a paired peer like other
  server-addressed operations and run on that target. The target requires the
  peer grant to include the operation (and `session` for create and update),
  scopes all operations to the grant's projects, and stores
  `createdBySessionId=null` for peer callers. Project-scoped peers see run
  history for the schedule's current project. Runs whose project was never
  recorded require all-projects access. Peers can supply boot instructions
  as text. Local boot instruction paths require a local caller. A missing
  operation grant returns 403 and a revoked credential 401.

## Session waits

Status: implemented in revision `2026-12-28.1`; `keepAlive` in `2026-12-31.2`.

### Keeping an idle session alive

A session that something must reach later, such as the target of an
`existing_session` schedule, can ask to outlast the idle timeout: it registers a
wait with `keepAlive: true`
(`ya-v0 wait add --label 'weekday schedule' --keep-alive --expires 30d`).
This is a supported contract on every provider (graehl, 2026-12-31: sessions opt
in, rather than all sessions surviving forever). It needs no model turn, child
process or timer in the session.

- **What it does.** While such a wait is pending, the idle provider process is
  not eligible for idle reaping, at the server timeout, the cache-expiry cap or
  the session's own `idleTimeoutSeconds`, nor for reclaim under memory pressure.
- **When it ends.** When the wait is resolved, expires (24 hours by default, 30
  days from creation at most) or loses its local `liveness.pid`, or on an update
  with `keepAlive: false`. `/done` suspends it until the next real user turn, as
  it does other automation. The process then becomes eligible at its next recheck,
  within a minute once its idle deadline has passed. An
  input whose `resolvesWaitIds` names the wait ends the hold too, so a recurring
  wake must not name it. To hold for longer than 30 days, register a new wait.
- **What it does not do.** It is not provider work: `providerRetainingWork` stays
  false, and patient input, `/done` and Project Queue proceed as for any idle
  session, unlike with a background `sleep` or a Claude session cron. It does not
  override Terminate, a configured worker limit, a crash or a host restart, and
  it never starts a stopped process.
- **Cost.** An indexed read when an idle process is checked: at its idle deadline,
  at the existing one-minute recheck after it, and when a launch refused for
  memory looks for a worker to stop. Nothing new is timed.
- **Peers** need `createInput` as well to set `keepAlive: true`, since it holds a
  process on the target.
- **Older servers** refuse the field with `400 invalid_request`.

### Wait operations

Durable, server-owned tracking of external asynchronous notifications a session
is waiting on (such as `agentctl --user-service` jobs, Spot workers, cron
callbacks, or async peer RPC calls), separate from provider-reported in-process
work ([provider waits and background work](provider-wait-and-background-work.md#external-api-registered-waits-v0)).
Because tools register waits out-of-band over the v0 API (or `ya-v0 wait`),
the UI and peer supervisors can inspect what an idle session is awaiting
without polling loops, transcript regexes, or inline token overhead in the
model context.

| Operation | Method and path under `/v0/servers/{serverId}` |
| --- | --- |
| `waits` | `GET /sessions/{sessionId}/waits?status=pending\|resolved\|all&limit=&cursor=` |
| `createWait` | `POST /sessions/{sessionId}/waits` |
| `updateWait` | `POST /sessions/{sessionId}/waits/{waitId}/update` |
| `resolveWait` | `POST /sessions/{sessionId}/waits/{waitId}/resolve` |

- **Capability discovery.** `GET .../capabilities` advertises
  `sessionWaits: true`. Older targets omit it; callers check `sessionWaits`
  before registering waits or passing `resolvesWaitIds` to `createInput`.
- **Authority.**
  - **Self-session launch credentials** (`caller.kind === "superuser"`, bound
    `launch.id === sessionId`): allowed to call `waits`, `createWait`,
    `updateWait`, and `resolveWait` on their own bound session whenever Agent
    API discovery is enabled—even on a read-only launch lease where
    `launch.management` is false. An unbound launch returns `409 identity_pending`.
    Acting on a *different* session still requires `agentApiManagementEnabled`
    and explicit `launch.management`.
  - **Ordinary authenticated superuser operators:** allowed to call `waits` on
    any session; `createWait`, `updateWait`, and `resolveWait` require
    `agentApiManagementEnabled` (matching `updateSessionMetadata`).
  - **Limited users:** refused (`403 forbidden`).
  - **Peers:** require explicit per-operation grants (`waits`, `createWait`,
    `updateWait`, `resolveWait`), plus `session` for mutations, scoped to the
    peer's authorized projects (`404 session_not_found` outside project grants).
    A forwarded wait write reserves no outbound record on the calling server: it
    returns no receipt that could settle one, and the target remembers its
    retry key.
    `createInput` with `resolvesWaitIds` needs no separate wait grant because
    resolution applies only to the session already authorized to receive the
    input.
- **Fields and bounds.**
  - `waitId`: optional on `createWait` (server generates a UUID when omitted);
    when supplied, 1–128 characters matching `[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}`
    (e.g. `agentctl:omniasr-g11:20261228T120015Z` or `rpc:a1b2c3`). No segment
    between slashes may be empty, `.` or `..`. The id in an `updateWait` or
    `resolveWait` path is held to the same rule (`400 invalid_request`).
  - `source`: required, 1–64 characters (e.g. `agentctl`, `peer-rpc`, `spot`,
    `custom`).
  - `label`: required, 1–120 characters, short pill label shown in UI.
  - `summary`: optional, up to 500 characters, one-line human description.
  - `status`: `pending`, `completed`, `failed`, `cancelled`, `expired`, or
    `orphaned`.
  - `outcome`: optional on `resolveWait`, up to 500 characters.
  - `createdAt`, `updatedAt`, `resolvedAt?`, `expectedAt?`, `expiresAt`:
    RFC 3339 timestamps. `expiresAt` defaults to `createdAt + 24h` and caps at
    30 days from creation; an `expiresAt` already in the past returns
    `400 invalid_request`. `overdue` (`boolean`, computed on read) is true when
    `status === "pending"` and `expectedAt` is in the past.
  - `resolvedByInputId?`: receipt/input id when resolved atomically by
    `createInput`.
  - `resources?`: up to 16 bounded strings (≤ 64 characters each, e.g.
    `["gpu0:24G"]`).
  - `liveness?`: optional `{kind: "pid" | "systemd-user-service" | "custom", pid?: positive int, unit?: ≤ 128 chars, host?: ≤ 128 chars}`.
  - `inspect?`: up to 8 entries of `{label: ≤ 64 chars, kind: "log" | "json" | "file" | "url", path: ≤ 512 chars}` for on-demand user inspection (null bytes and non-http(s) URL schemes rejected with `400 invalid_request`).
  - `keepAlive?`: see [below](#keeping-an-idle-session-alive). Responses carry it
    only when true.
  - Mutations return the wait with `202`. `waits` returns `{items, nextCursor}`:
    pending waits (the default `status`) by the soonest `expectedAt`, or
    `expiresAt` without one, then settled waits from the latest. A page may end
    before `limit` with a `nextCursor`, since its items stop near 1 MiB to fit
    the launch transport.
  - `updateWait` takes `label`, `summary`, `expectedAt`, `expiresAt`,
    `resources`, `liveness`, `inspect` and `keepAlive`, and needs at least one. Each replaces
    the stored value whole; omitted fields stay. The same holds for a repeated
    `createWait` on a pending id, which also keeps `createdAt`.
  - `resolveWait` takes `status` `completed` (default), `failed` or
    `cancelled`. `expired` and `orphaned` are set only by the server.
  - An unknown id on `updateWait` or `resolveWait` returns
    `404 wait_not_found`, and a settled one `409 wait_already_resolved`.
- **Peer path limit.** A peer route refuses encoded separators in a path, so
  `updateWait` and `resolveWait` cannot name a `waitId` containing `/` on
  another server. Avoid `/` in ids another server will settle, or settle them
  with `resolvesWaitIds`, which travels in the body. Local calls accept it.
- **Limits and retention.** At most 64 `pending` waits per session
  (`409 wait_limit_reached`). Re-submitting `createWait` with an existing
  `pending` `waitId` updates that wait in place (upsert) instead of consuming
  another slot; reusing a `waitId` whose existing record is already settled
  returns `409 wait_already_resolved`. Resolved/expired/orphaned waits are
  pruned lazily beyond the 100 most recent settled waits per session.
- **Persistence and zero-timer compliance.** Stored in the profile's SQLite
  database (`session_waits`, migration `052-session-waits.ts`) so waits survive
  YA restarts and provider teardown. No new repeating timer (`setInterval`) or
  background sweep is added ([architecture mandates](architecture-mandates.md)).
  Expiry (`expiresAt <= now`) transitions `pending -> expired` lazily on read,
  list, count, or mutation, for the sessions that call names and no others. On `GET .../sessions/{sessionId}/waits`, a same-host
  wait with `liveness.kind === "pid"` (and `liveness.host` absent or matching
  the local hostname) may run an O(1) `process.kill(pid, 0)` liveness check and
  transition dead PIDs (`ESRCH`) to `orphaned`; no subprocesses (e.g.
  `systemctl`) are spawned in read paths, and list/inbox counts never probe
  PIDs.
- **No provider retention by default.** An external wait does not retain an idle
  provider process or defer idle reaping unless it sets
  [`keepAlive`](#keeping-an-idle-session-alive); otherwise the session may close
  its provider process while its durable waits remain visible until resolved or
  expired.
- **Retries (`Idempotency-Key`).** `createWait`, `updateWait`, and
  `resolveWait` require `Idempotency-Key` (8–128 chars) with process-lifetime
  bounded memory (up to 256 keys, matching `updateSessionMetadata` /
  `schedules`). Reusing a key with the same target and body returns the
  recorded response; a different session, wait id, or body returns
  `409 request_id_conflict`.
- **Atomic clear-on-wake via `createInput`.**
  `POST .../sessions/{sessionId}/inputs` accepts optional
  `resolvesWaitIds?: string[]` (1–16 valid `waitId` strings; unknown fields or
  malformed ids return `400 invalid_request`). Once `createInput` admits the
  input, YA resolves every matching `pending` wait on `{sessionId}` to
  `status: "completed"`, `resolvedAt: now`, `resolvedByInputId: receiptId`.
  Missing or already-settled ids in `resolvesWaitIds` are tolerated as no-ops
  so wake delivery is never blocked by races or retries. A failure to record the
  resolution likewise leaves the accepted input accepted. A queued `/new-task`
  or `/clear` prompt settles its waits when the task is delivered, not when its
  first receipt returns. `resumeSession` takes no `resolvesWaitIds`; when
  `ya-v0 send --resolves-wait` has to resume a stopped session, it calls
  `resolveWait` for each id after the resume is accepted. For a peer it first
  checks that those calls can work, and otherwise sends nothing. Ids that still
  fail are listed in its `accepted` record as `unresolvedWaitIds` and
  `waitResolutionErrors`; the exit status stays 0, because a retry would send the
  prompt twice. Wait mutations and
  `createInput` wait resolutions advance the session/inbox change revision so
  `followSession` and `followInbox` observe them without polling. A follower is
  not woken at the instant a wait expires or becomes overdue, since nothing is
  timed; it sees the change when any caller next reads that session's waits or
  count. The `followSession` cursor covers every pending wait, not only those
  summarized in the detail. A change is announced as `session-waits-changed`,
  which leaves the shared session catalog valid.
- **Clear-on-wake without a launch lease.** `AGENT_YA_V0_AUTHORIZATION` ends
  with the session's provider process, while a detached job may run on. Its
  [session wake](session-wake.md) request takes optional
  `resolvesWaitIds` (as above), `waitStatus` (`completed` by default, `failed` or
  `cancelled`) and `waitOutcome` (≤ 500 characters). Once the wake is delivered
  (`202`), those waits on that session are settled so. Unknown or settled ids are
  skipped, and a failure to settle is logged and leaves the wake accepted. An
  older server ignores the three fields and delivers the wake alone.
- **Session & Inbox projection.** `GET .../sessions/{sessionId}`,
  `GET .../sessions`, and `GET .../inbox` include `pendingWaitCount` (count of
  unexpired `pending` waits on that session). `GET .../sessions/{sessionId}`
  also includes `pendingWaits` (up to 8 pending wait summaries, in `waits`
  order). These fields, and the wait part of a follow cursor, appear only for
  a session whose `waits` the caller may list: never for a limited user, for a
  peer only with the `waits` grant, and for a launch without management only on
  its own session. Older servers omit them.
- **CLI (`ya-v0`).** `scripts/ya-v0.mjs` provides:
  - `ya-v0 wait add [--session <id>] [--wait-id <id>] [--source <name>] --label <text> [--summary <text>] [--eta <dur|iso>] [--expires <dur|iso>] [--resource <tag>]... [--log <path>] [--state <path>] [--inspect <label:kind:path>]... [--unit <name>] [--pid <n>]`
  - `ya-v0 wait list [--session <id>] [--status pending|resolved|all] [--all]` (alias `ya-v0 waits`)
  - `ya-v0 wait update <waitId> [--session <id>] [--summary <text>] [--eta <dur|iso>] [--expires <dur|iso>] [--resource <tag>]...`
  - `ya-v0 wait resolve <waitId> [--session <id>] [--status completed|failed|cancelled] [--outcome <text>]`
  - `ya-v0 send <sessionId> ... --resolves-wait <waitId>` (repeatable; passes `resolvesWaitIds` on `createInput`).
  When `--session` is omitted, `ya-v0 wait` resolves the owning session id from
  `GET /v0/me` (refusing with exit 2 if `/v0/me` carries no bound session).
  Duration shorthands (`30m`, `4h`, `2d`) convert to RFC 3339 timestamps
  relative to current time, so a retry with `--idempotency-key` needs RFC 3339
  times to be the identical request. `--pid` and `--unit` record this machine's
  hostname, so another host never probes the pid. An impossible date is refused,
  and `--text` escapes control characters. `wait add` and
  `send --resolves-wait` check `sessionWaits` first and send nothing without it.

## Local agent runtime factory

Implemented independently of provider/UI integration, 2026-10-30. A provider
owner can construct a bounded runtime with a fixed public server id, issue an
operator catalog-read launch lease, and attach an existing CoreApi controller.
Restricted principals are not eligible in this first profile. The Unix adapter
creates a fresh private mode-0700 runtime directory and mode-0600 socket; native
Windows selects an OS-assigned IPv4 loopback port. No legacy API, browser cookie,
desktop bootstrap or unauthenticated localhost fallback is mounted.

Every request, including help/schema, requires its registered launch bearer.
Browser origins and non-loopback Host names are rejected. Credentials are
stored as digests in a registry capped at 1,024 live/retained leases. They expire
after 24 hours; only a trusted provider owner can renew them. Disposal, runtime
shutdown and revoke-all invalidate credentials; renewal cannot revive revoked
ones. This is API authorization, not isolation from a same-user shell.

`/v0/me` returns server identity, observation time, discovery links and the
credential's owning `{id, launchId}`; `id` is null until canonical binding.
Ordinary app authentication still returns `session: null`. Caller-supplied ids
cannot change that binding. The agent schema describes mandatory bearer auth.

Own-context/help/schema and local server facts do not require a catalog
controller. Catalog reads return `503 controller_unavailable` while detached,
at the bounded catalog concurrency ceiling, or when their attachment becomes
stale. A controller may instead accept opaque v0 HTTP (see
[local agent bootstrap](#local-agent-bootstrap)); while one is attached and
below the ceiling, it answers every `/v0` GET/POST, including `/v0/me`,
help and schema. At the ceiling, own-context GETs such as `/v0/me` fall back
to the adapter's local routes; other requests, including every POST, return
`503 controller_unavailable` without reading a body. Each request stays bound
to the attachment that admitted it, so neither a slow body nor a local route
can carry it to a replacement controller. Detach/replacement promptly cancels
HTTP waiters and aborts source work where supported; both stale errors and successes are rejected. Each attachment
has its own generation even when it reuses the same CoreApi object. Source
owners may retain independently shared work. Six real-transport regressions
cover identity, auth, lease lifecycle and controller handoff races. The bundled
macOS Bun 1.3.14 binary also passed Unix/loopback source-adapter smoke checks;
this is not native Windows or complete packaged-provider qualification.

## Local agent bootstrap

**Agent API discovery** in Settings → Local Access is independently configurable
and default-off. Enabling it gives new eligible local, unsandboxed Claude-family,
Antigravity and Pi launches in any permission mode, and Codex launches in
Bypass permissions (its other modes block the socket), a private connection,
a launch credential and the exact previewable instruction exported by
`packages/shared/src/agent-api-bootstrap.ts`. Restricted and remote-executor
launches receive none. This is the existing v0 read catalog, not a grant to future
writes or legacy `/api/*`. Turning it off revokes current access; turning it on
again applies to new launches. Old servers omit the control through the separate
`agent-api-bootstrap` capability (introduced in the 0.11.1 line).

**Introduce the ya-v0 command** (`agentApiCommandGuideEnabled`, default true,
effective only beneath discovery) chooses which introduction new launches get.
On, it names the `ya-v0` CLI, through `AGENT_YA_V0_NODE` and `AGENT_YA_V0_CLI`
in the launch environment, and sends agents to `--help`; one `curl` line for
`/v0/help` remains for a sandbox that cannot run the command. Off, it describes
the HTTP API. Grants are the same either way. The text holds no path, because
history display recognizes only exact YA-authored fragments. The setting is
gated by the `agent-api-command-guide` capability; a provider host from before
it ignores the choice and keeps the HTTP text until it is replaced.

The bootstrap enters native Claude or Antigravity system context, or Codex
developer context. The submitted user request remains exact. The bootstrap tells the agent
to discover current grants from `/v0/me`. Codex history can expose the exact
fragment through a collapsed informational disclosure. See
[placement and resume behavior](agent-context-injection.md#http-v0-bootstrap-placement).

Connection variables are `AGENT_YA_V0_URL`, `AGENT_YA_V0_SOCKET` (Unix only)
and `AGENT_YA_V0_AUTHORIZATION` (the complete `Bearer …` header value). They are
separate from the unchanged legacy self/view `AGENT_YA_API_URL/TOKEN` and from
the broader legacy operator `AGENT_SERVER_TOKEN`. An old self-only credential
cannot acquire catalog authority. No actual credential is injected into prompt
text, written to YA's shell bridge, exposed in the environment viewer, or sent
through worker launch recipes. Both provider environment filters remove an
inherited v0 family before an explicitly authorized new launch is injected.
Native child tools inherit their owning YA session, not a new session identity.

On macOS/Linux, the HTTP adapter owns a fresh mode-0700 temporary directory and
mode-0600 socket. Native Windows uses a random `127.0.0.1` TCP port with bearer
authentication on every route, including help/schema. The URL is a syntactic
origin when curl uses the socket; no DNS or TCP access is required. The transport
factory also supports loopback on Unix for qualification. These listeners mount
only v0, reject browser Origins and do not use desktop master credentials.

Native Windows uses authenticated loopback TCP rather than a named pipe because
Bun's HTTP listener and ordinary client tools had not been qualified over named
pipes (2026-10-30). A Windows policy that forbids every TCP listener therefore
cannot use this API. YA and an agent both inside WSL use the Unix socket. A
native-Windows-to-WSL launch needs its own proven channel; do not assume shared
loopback or translate socket paths.

```sh
curl --unix-socket "$AGENT_YA_V0_SOCKET" -H "Authorization: $AGENT_YA_V0_AUTHORIZATION" "$AGENT_YA_V0_URL/v0/me"
```

```powershell
curl.exe -H "Authorization: $env:AGENT_YA_V0_AUTHORIZATION" "$env:AGENT_YA_V0_URL/v0/me"
```

Codex's default shell environment excludes names containing TOKEN, KEY or SECRET;
the header variable remains policy-admitted without widening that user policy.
For API-enabled Codex threads YA disables `shell_snapshot` and
`shell_snapshot_v2`, since snapshots can persist admitted values to disk. A
user's stricter environment policy may still hide the connection; instructions
say to report unavailable access instead of guessing another port or credential.
Other provider persistence, user shell startup scripts and agent-written files
are outside YA's guarantee; a full-shell agent can intentionally inspect its own
environment. This is attribution and authenticated access, not a shell sandbox.

The provider owner holds a bounded shared runtime per logical profile and one
24-hour lease per launch, renewed on observed SDK activity without heartbeat
loops. Abort/end revokes and releases the runtime when the last launch ends.
Disable is sticky across pending starts and applies by public profile id to
hosted workers. `/me`, help/schema and local identity stay available while a
hosted controller detaches; dependent catalogs return retryable
`controller_unavailable` until a matching controller attaches. A controller
that cannot parse its worker's request can only be a different version of the
same code, since the worker validated it first; it answers
`503 controller_unavailable` naming the version mismatch and the restart that
resolves it, never a `400` that blames the caller. The authenticated
worker socket dispatches only bounded catalog requests; stale replies and
stalled requests are cancelled.

A hosted worker survives Safe Restart, so its startup-time routes and schemas
can be older than the server that reattaches. A controller that advertises
`agentApiHttp` on attach therefore receives each `/v0` GET/POST as an opaque
`{method, path, contentType, body, key}` request with the launch the worker
authenticated, and answers through its own current v0 routes with an opaque
`{status, headers, body}` reply. Agents see the attached server's current
help, schema, response fields and routes unmodified, including routes the
worker's own code predates. The worker keeps the listener, bearer leases and
revocation, Origin/Host rejection, the 256 KiB request body limit, the
concurrency ceiling and detached own-context fallback. A request routed to
`/v0` after percent-decoding is forwarded only when its undecoded path is also
under `/v0`; an encoded prefix such as `/%76%30/schema`, or malformed
percent-encoding, returns `400 invalid_request` rather than reaching the
worker's local routes. The controller rejects any forwarded path outside
`/v0` or containing whitespace, control characters, backslashes, fragments or
dot segments the same way. The body is read once, bounded and decoded as UTF-8
text as the server's own v0 routes read it, and handed to the controller's
routes as that text; its `Content-Type` is forwarded only when the agent sent
one. Upload chunks are base64 inside JSON. The controller accepts peer
authority from the stamped launch only when its own grant still matches,
keeps a non-peer launch to its own profile (`404 server_not_found`), and
bounds the reply at 2 MiB. Replies keep `X-YA-Receipt`, `Content-Type`, other
end-to-end headers and `Connection: close`; the worker sets
`Cache-Control: no-store` and drops hop-by-hop headers, including any field a
`Connection` header names. A controller that did not advertise `agentApiHttp` (an
older server) still receives per-operation catalog reads, revalidated against
the worker's startup schemas, and a newer server still serves those reads for
workers that predate opaque forwarding. In-process launches already run the
current routes and use catalog reads. An older source host without
revocation support must be restarted before launching with this option. In-process desktop/Windows paths
do not enable the source provider host.

The desktop application still starts bundled Bun on loopback HTTP and loads its
web dashboard in Tauri. Native code bootstraps the browser session; dashboard
traffic uses HTTP/WebSocket. The private agent adapter is independent of that
listener and does not require a Tauri IPC transport.
[Desktop contract](desktop-v0.md#local-dashboard-authentication) owns that boundary.

Evidence: real curl bootstrap, credential separation, owner detach/reattach,
actual host/worker socket dispatch and revocation, plus desktop/phone preview and
sequential typing checks. macOS Node and bundled Bun source-adapter checks pass.
Native Windows PowerShell, Linux, packaged provider/tool invocation and crossing
native Windows/WSL remain qualification work; transport tests on macOS do not
establish that parity. Broader onboarding, peer grants/routing, additional session commands,
command execution and PTYs remain separate proposals.

## One HTTP surface across routes

An access server can receive `/v0/servers/B/...` and reach B through an
authorized connection. A direct call to B uses the same server-addressed path.
The resource owner remains B. Caller APIs do not gain `delegate`, checkout
placement, result-collection or workflow policy merely because B is remote.

The first slice handles the receiving server only. An unknown/unconfigured
target fails explicitly; it never falls back to local execution. A later slice
adds an injected peer directory and a request transport for the supported v0
surface. Target ids resolve through configured relationships, never arbitrary
caller-supplied URLs. A transit request cannot chain through the target's other
peers. One connection/request implementation can use direct HTTP initially and
SRP/encrypted relay later. No CLI, Tailscale or public relay is required for
local tests. Relay remains the intended usual remote-install route.

The target's own API revision and capabilities govern its operations. Routing
through a newer access server does not imply remote support or authorize
invented translations to older UI routes. Expose reachable/unreachable,
unauthorized and unsupported separately. Do not replay a possibly accepted
mutation on another route without its defined idempotency behavior.

## Isolated two-peer adapter

Revision `2026-10-31.1` added an independently constructible v0 peer receiver,
router and durable outbound ledger. This section describes that isolated
adapter, which tests still use. [Peer access](peer-access.md) owns production
enrollment, transport and grant UI.

The isolated receiver authenticates a distinct high-entropy peer bearer into a
v0-only `peer` principal with explicit operation/project grants and expiry.
It exposes no legacy `/api` routes. `GET /peer/id` identifies its public profile;
this is configuration error detection, not cryptographic authentication. The
HTTP adapter requires HTTPS except explicit loopback fixtures, checks identity
before credential release, refuses redirects and checks response identity and
operation schemas. HTTPS credentials rely on normal certificate validation;
plain loopback evidence does not qualify production enrollment or target proof.

A source router lists configured outgoing peers only for an operator, or a
launch with separately issued `peerAccess` plus management authority and a bound
session ID. Existing read and management leases do not gain peer access.
Limited users and incoming peers cannot route onward. Local capabilities report
whether this adapter is available; the remote target governs its own operations.
There is no automatic retry, route failover, SSH or workflow orchestration.
Request bodies have a cancellable ten-second acquisition deadline and 256-KiB
cap, including when a sender never finishes an upload. Revocation releases its
slot even if that stream's cancellation promise does not finish. Outgoing
requests have a ten-second deadline and two-MiB response cap; each directory
holds at most 64 peers and each receiving/source owner at most 128 live requests.
Idle directories schedule no work. Expiry is checked at admission and response;
revocation aborts current observations and blocks new admission. It leaves
already admitted native agent work intact.

The target checks originating-peer identity and current project grants on
receipt reads, follows, mutation retries and provenance. A receipt for an
existing session also requires current access to that session. Native
admission can name a session before it starts or refuses it. Until the target
accepts the creation, the peer that requested it can read and follow the
receipt through `dispatching` and `queued`, and a refused creation stays
readable: its `failed` state and failure explain the refusal even though the
named session never existed. An `uncertain` creation is readable the same way
while its named session is listed in no project; once that session exists,
current access to it is required again. One peer cannot
read another peer's receipts even if both may view the same project. A peer's
relationship response exposes only its own creation receipt and no target-local
initiated relationships. The operator retains the full local view. Foreign
source IDs neither resolve through local aliases nor appear in local-only
native input metadata or initiated queries.

Before sending a mutation, the source reserves a bounded durable outbound
record keyed by source server/session, destination server, operation/resource
and request ID, with a payload hash. Prompts and credentials are excluded.
A missing response leaves `uncertain`, including after restart. A matching
retry reaches the target's receipt scope while the target process retains it;
after a target restart it is admitted there as a new request. Changed payloads
conflict.
Even confirmed retries reauthorize at the target, including conflicts before
revealing a payload mismatch. Message command responses carry the submitted
`requestedSessionId` separately from canonical target `sessionId`, so a target
alias remap can recover the original submission without repeating input. Source relationships include
a separately paged `outbound` collection; its `nextCursor` uses the ordinary
cursor parameter and the consumer treats that collection independently of
`initiated`. The outbound ledger caps at 10,000 records and refuses new
reservations at capacity; the target's receipts follow the per-process
eviction rule above.

Target receipt creators identify the authenticated immediate server and mark
any source session as `source-attested`. The source retains its current local
session identity separately from original `attestedSessionId` used on retries.
Canonical local remaps update the outbound scope while retaining that original
attestation, preventing duplicate target admission after a source ID change.
Integrators call both receipt and outbound remapping on canonical changes.
Source and target have separate transactions; `confirmed` means a matching
remote receipt was received, not that work completed or a response succeeded.
Authorized receipt/follow observations update the separately retained
`destinationSessionId` for an already correlated record, including pending
creation bindings. Source revocation before a reply is recorded leaves its
outcome uncertain while accepted native work remains at the destination.

The [opt-in production enrollment contract](peer-access.md) now adds owner-only
management, distinct expiring SRP credentials, protected direct/relay routing and
separately granted native peer leases. The opaque HTTP adapter above remains a
development fixture. Native agents address server UUIDs through their existing
private HTTP endpoint; they do not receive peer credentials or choose routes.

## Authentication and grants: defer UI, keep the boundary

Use [principals and grants](principals-and-grants.md)' vocabulary: principal,
credential, grant, route and execution boundary are distinct. The target
authorizes each resource/action. A source's local superuser credential is not
automatically remote operator authority. A session id in JSON is not proof of
the caller's identity.

First local app integration uses YA's existing operator/limited-user
authentication and access policy. For two-owned-server development fixtures,
prefer manually provisioned, distinct opaque bearer credentials over adding
HTTP Basic authentication. Each maps to a source server and an explicit
target-side action/project grant. Test enrollment can be constructor-injected;
human grant-management UI and production enrollment are deferred. These fixture
credentials must not enable an undocumented production authentication bypass.

Plain HTTP peer fixtures bind to loopback. Non-loopback use needs an explicitly
qualified protected transport: existing direct SRP, encrypted relay, or an
authenticated HTTPS connection. Reuse the audited SRP machinery when qualifying
it; do not implement SRP in the core API. [Peer access](peer-access.md) owns
the production peer credential, revocation, caller-session attestation and
enrollment contract.

Incoming access and outgoing relationships are directional and non-transitive.
A → B grants neither B → A nor A → C through B. Server discovery exposes only
authorized facts. Target-side revocation ends further access; it does not itself
stop an already accepted provider turn. Existing execution/sandbox policy stays
authoritative. This proposal does not add a universal identity system.

## Provenance and mutation outcomes

Record creation on both ends without requiring a delegation/task state machine.
On the destination, retain the created session, authenticated immediate caller,
source server/session when known, request id and timestamp. The destination
authenticates the source server; any source-session attribution attested by that
server is distinct from direct local session authentication. On the source,
retain the outbound request and returned `{serverId, sessionId}`. Correlate with
one request/idempotency key. UI hierarchy, role names and grouping remain TBD.

Source and destination stores do not share a transaction. The source can remain
unconfirmed after destination acceptance. Retrying the same scoped key must
recover the original destination result, not create duplicate work. Different
payloads under the same key fail with a conflict. A crash window between durable
reservation and native provider launch must reconcile or remain explicitly
uncertain; a key alone does not make external effects exactly-once.

Keep creation provenance separate from later input/control audit records and
from existing fork and `/btw` relationships. Optional descriptive links do not
confer authority or imply parenting. Existing [creation metadata](../packages/shared/src/app-types.ts)
and limited-user attribution must survive this extension.

Acceptance, durable input, provider delivery and finished work are different
facts. New endpoints must describe exactly which boundary a successful response
establishes. The [unconfirmed-send gap](../gaps/unconfirmed-send-loss-across-reload.md)
is existing evidence; wrapping the current optimistic message route cannot
claim a new durable delivery guarantee. HTTP disconnection cancels view-only
work where supported, but does not undo accepted mutations or stop their agents.

## Future command execution and interactive terminals

Maintainer direction, 2026-10-30: both noninteractive command execution and a
real `node-pty` terminal are reasonable future API surfaces. Neither is part
of the implemented local read slice or a prerequisite for session interaction,
agent discovery, or peer enrollment. Specialized Git/file endpoints should
earn their investment against these more general primitives and concrete
consumer needs.

The command surface should accept an explicit target server, working directory,
argument vector and optional environment/timeout, and report stdout, stderr
and process exit status. Shell interpretation, when wanted, should be explicit.
Long-running execution needs defined process ownership, bounded output,
observation, cancellation and disconnect behavior; route names and persistence
are not selected yet.

The terminal surface should spawn an actual host shell through `node-pty`,
with input/output, dimensions, exit observation and explicit close behavior.
It does not require an SSH daemon or implement an SSH protocol tunnel. PTY
output and shell exit status do not supply per-command stdout/stderr or command
completion semantics. Terminal attachment/history/reconnection and any relation
to a YA session remain design questions.

Both surfaces use target-enforced grants distinct from merely discovering a
host or inspecting sessions. Their authority and execution boundary must be
stated before implementation. They must reuse the server addressing and
transport boundary rather than introduce a second peer connection system.

## Core boundary and testability

Use a small plain-TypeScript application-service module with typed operations,
caller context and errors. It depends on explicit catalog, native-session,
authorization and provenance capabilities. HTTP translates requests/results;
it is not the execution owner. Services import no Hono, Request/Response,
listeners, browser state or full-app composition. Production adapters reuse
existing Supervisor/provider/metadata owners rather than create a second runtime.

Keep pure policy/validation/transition decisions separate from I/O. The service
itself remains effectful: starting a provider and persisting provenance cannot
be made pure by an interface. Dependency construction belongs in an explicit
composition root; importing a module must not scan, listen or start timers.
Acquire only the operation's dependencies, not the entire app's option bag.

Tests can call services directly, route real Request/Response objects through
Hono's `app.request`, and connect two API apps with an injected fetch function.
None requires listening sockets. Retain a small real TCP HTTP check for the
network/auth adapter boundary. Unix sockets are optional transport coverage,
not the mechanism needed for fast tests or a cross-platform prerequisite.

Use the real SQLite adapter with `:memory:` for relevant store tests and real
temporary profiles for restart/durability/filesystem evidence. An in-memory
database is not an in-memory profile directory. Disable discovery by choosing
an explicit fixture catalog with no discovery owner; do not point at a real
home and hope an empty scan is cheap. Avoid a parallel Map database or a
generic fake filesystem just to accelerate tests.

Explicitly own clocks, ids, observation and cleanup. When a runtime needs
maintenance, give it a start/stop lifecycle; disposal joins pending work.
Production idle/readiness semantics must survive any lifecycle extraction.
See [architecture mandates](architecture-mandates.md) and the
[abandoned-work gap](../gaps/abandoned-work-outlives-the-client-that-wanted-it.md).

Effect's [Layers](https://effect.website/docs/v4/requirements-management/layers)
can manage dependency construction; [Scope](https://effect.website/docs/v4/resource-management/scope)
can manage resource lifetime. Those are relevant tools, but do not establish
the ownership or storage boundaries. Recommend ordinary TypeScript, explicit
dependencies, AbortSignal and disposal first. No Effect dependency, framework
migration, public core package or event-sourced conversation rewrite is a
prerequisite. Revisit a framework only against demonstrated lifecycle/concurrency
cost in the extracted seam, following the existing
[provider comparison](../docs/competitive/t3code-provider-architecture.md).

## Opt-in documentation evals

The [small eval runner](../scripts/agent-api-eval/README.md) imports the actual
bootstrap/help/schema and private HTTP adapter with deterministic source
functions. It needs no full YA app, scanner or ordinary profile. Normal tests
exercise fixture boundaries and grading without model calls; `--run` explicitly
opts into fresh Codex scratch sessions. Real-model execution currently requires
POSIX process groups; native Windows HTTP/bootstrap qualification remains
separate. Saved ChatGPT access is copied without refresh or API-key authority;
local Ollama is an optional diagnostic lane.

Initial evidence (2026-10-30, Codex, Sol 6.1 medium): the minimal, served-help
and inline-guide variants each passed 4/4 tasks, with 292, 696 and 8,353
bootstrap bytes and 13, 14 and 22 API requests. Inlining the guide showed no
benefit. Three extra Sol high tasks and one local Qwen identity trial also
passed. Keep the short bootstrap plus
served help for now; this small sample does not establish cache savings or a
statistical model-quality ranking. Narrower operation docs/schema are a useful
next context-cost experiment. The runner reports bytes and provider usage
separately rather than inventing unique-context tokens or subscription prices.

## Next slice: session commands and compact following (proposal)

Maintainer direction, 2026-10-30: proceed toward creation, messaging and
following, including authenticated creation/message attribution. Defer native
Windows qualification until multi-device enrollment exists, so the Windows host
can exercise the actual enrollment and peer path. This qualification does not
block the local session API slice; no Windows support removal is selected.

### Existing caller behavior and reusable pieces

Read-only inspection of matching recent Claude/Codex histories found agents
polling `/api/sessions/{id}/process`, then fetching project-scoped session detail
and extracting user/assistant text with Python or jq. Some inspect the latest
few raw messages or read native JSONL directly. A representative Codex caller
first tried top-level message content and then corrected its filter to nested
`message.content`; the current shapes and tool noise cause avoidable discovery
and repeated reads. This was a targeted sample, not a population measurement.
The repository's `scripts/monitor-agent-process.mjs` is a stronger existing
example: it observes state/liveness/queue depth without fetching transcripts,
and distinguishes verified idle from missing ownership or needed attention.

The older compact API, `GET /api/experimental/conversation` and its
`/subscribe` SSE route, was retired 2026-12-24; its backend serves the v0 read.
Read-only live checks before v0 returned usable snapshots
for Claude/Codex examples and a valid SSE initial snapshot. One normal reviewer
detail response was 996,257 bytes (109 raw records; 9,484 serialized bytes of
user/assistant text), versus 12,408 bytes for the compact view. A Claude example
returned 2,308,285 versus 20,436 bytes. The compact query selected at most 20
logical visible messages with explicit coverage; these are representation
examples, not equal raw-record windows or latency benchmarks. Evidence is in
ignored `tasks/http-api-v0/discovery-research/response-shapes.json`.

[Simple Client API](simple-client-api.md) owns the retained backend. It
has shared grouping/projection, activity, important failures, pending
requests, bounded snapshots and subscription teardown. [House cleaning](core-house-cleaning.md)
row 10 records removal of the alternate UI and experimental protocol.

Its acquisition is not ready to become the universal agent reader: it caps
native history at 8 MiB/10,000 records, refuses inherited Codex rollouts, has
limited provider coverage and does not assemble partial token frames. The
current long agent session exceeds 8 MiB and returned `unavailable` in the live
check. Reuse useful semantic projection and lifecycle pieces while connecting
them to bounded canonical provider history acquisition. Do not raise the file
cap or load full histories merely to return a small tail.

### Recommended read and follow contract

Default to a deterministic compact conversation projection: stable message ids,
user text and agent-authored Markdown, current activity, pending attention and
honest history coverage. This is filtering/grouping, not an LLM-generated
summary. Routine tool calls/results, thinking and rendered HTML stay out of the
default response. Keep bounded warnings/failure references and media/artifact
references where they are the only relevant output; explicit diagnostics can
retrieve underlying activity. Commentary and final agent prose both remain
available, with phase/completeness when the provider establishes it.

Use bounded JSON history plus an HTTP follow binding over the same view. State
polling remains useful on its own. Following should deliver new/changed visible
messages and activity transitions, avoiding replay of a whole transcript on
each tool event. Stable ids and revisions permit replacement of growing text;
provider token streaming is not a prerequisite for useful finalized-message
following. SSE is an existing HTTP binding worth reusing; a client should not
need YA's browser WebSocket reducer or a helper CLI.

Define initial snapshot, cursor/revision scope, reconnect and explicit reset
before promising resumable delivery. The conversation follow SSE sequence is
binding-local and its coalesced snapshots may skip intermediate states; it is
not a durable event-log cursor. Rewinds, compaction, scope changes and retention
loss must not silently appear as an ordinary append. Expose truncation/unknown
coverage; never turn unavailable ownership into successful completion.
Activity must distinguish working, idle, awaiting attention, ended and unknown.
Message acceptance/delivery/completion and queue depth remain separate facts.

### Creation, messaging and provenance

Reuse native YA launch and input owners through application services rather
than making the new API call legacy Hono routes or launch another provider
resume. Preserve project/provider/model/permission configuration without adding
worktree, checkout or delegation lifecycle policy: a launch may
[name an existing worktree](#run-in-a-git-worktree) but never makes one. Extend the current read-only
launch grant explicitly when enabling writes; existing read grants must not
silently acquire newly added mutation operations.

Keep current creation-source hints (`web`/`desktop`/`api`) and limited-user
ownership, but add trusted creator facts: immediate principal, originating
server/session/launch when authenticated, destination identity, request identity
and time. Native local/peer creation now records the descriptive API surface
before provider startup, including worker-deferred launch; see
[creation provenance](session-creation-provenance.md#native-v0-and-peer-creation).
Current `creationProvenance` is optional client/source metadata, not
an authenticated agent-parent identity. The launch credential can establish
local session attribution; caller-supplied ids cannot. Do not overload the
existing fork or `/btw` parent fields. Attribute later submitted messages too.

Creation and messaging need scoped retry identities and inspectable outcomes.
The [unconfirmed-send gap](../gaps/unconfirmed-send-loss-across-reload.md) and the
mutation-outcome contract above remain acceptance inputs. An accepted queued
message is not yet durable provider delivery, and idle alone does not prove
that a particular submitted message received a response. Receipts identify the
submission being followed without imposing a managed delegation workflow.

A useful implementation order is compact bounded history/status; creation with
trusted provenance and retry reconciliation; then message receipts and follow
continuity through the same owners. Exercise the complete agent workflow after
each meaningful slice: launch a reviewer, observe new prose and activity, send
a follow-up, reconnect without duplicate input, and inspect creator facts.
Retain YA-launched Sol 6.1 high reviews between implementation phases. Native
Windows/enrollment stays at the later multi-device acceptance boundary.

The optional `capabilities.peerAuthentication: "refresh-v1"` identifies a
receiving profile with the separate protected peer authentication protocol.
Absence means automatic peer sign-in cannot be assumed. It adds no agent-facing
refresh/owner-grant routes to v0. Legacy fixed-expiry peer routing remains usable
until its existing deadline when an older target lacks this capability. See
[automatic peer authentication](peer-access.md#automatic-peer-authentication).

## Launch selection and effective configuration — 2026-11-12

Revision `2026-11-12.1` adds the following discoverable contract. There is no
hosted web client dependency or change to legacy `/api` semantics. Older peers
may omit the optional session-detail fields, and must advertise `selection`
before a caller uses that operation. No existing peer operation grant expands
to discovery implicitly.

- Every server-addressed route accepts `self` for the receiving access server.
  Both the launch adapter and peer router resolve it before choosing a target.
  Replies and receipt scopes retain canonical server ids. A peer requires its
  explicit discovered id; an unknown id still fails without local fallback.
- The launch bootstrap uses `/v0/me` alone for identity-only tasks and
  advertises `self` without a local server-list lookup. Earlier exact bootstrap
  blocks remain recognizable for transcript presentation.
- Default `/v0/help` includes a generated operation-id/method/path index with
  links to focused help and OpenAPI, plus a compact create/send/follow recipe.
  `operation` is the case-sensitive operation id, not a path alias. The full
  `/v0/schema` remains available; focused selectors serve exactly one operation.
- `GET /v0/servers/{serverId}/selection?provider=<id>` reads launch choices on
  demand. For Claude, Codex and Antigravity, the default is `routing=aar`.
  It lists routers and their availability, `defaultRouterId`, and the granted
  pools and account catalogs for each reachable router. Pool and account rows
  include their `routerId`, and pool rows also include `routerLabel`. Use
  `?routerId=…` to filter to one
  connected router. An unknown router returns `available=false` and an empty
  router list. Top-level policy and feature flags describe the requested
  router, or the reachable default or first reachable router for an unfiltered
  read. `routing=direct` reads the configured provider catalog and its available
  provenance. This is the default and only mode for direct-only providers.
  Sending `routing=aar` for one of those providers, or `routerId` for any direct
  read, returns `400 invalid_request`. Model rows preserve reported effort,
  thinking, fast/auto support and service-tier ids/labels. Omitted controls are unknown,
  not a promise of support. This query does not allocate or launch inference.
  Existing provider descriptors and session lists start no catalog discovery.
- `GET /v0/servers/{serverId}/provider-usage` reads
  [subscription limits of direct logins](provider-subscription-usage.md#http-api-v0),
  for one `provider` or all of them, under the same authority as `selection`
  with its own `providerUsage` peer grant. An older server returns 404 and
  omits the operation from `capabilities`.
- Discovery requires the existing operator principal or an explicitly granted
  peer `selection` operation. Limited users are refused before discovery. No
  new identity, credential, administration authority or grant type is added.
  All results are allow-listed projections: socket paths, authentication data,
  pin ids, raw quota payloads and arbitrary upstream fields are excluded.
  An AAR account's optional `quota` holds `observedAt` and its limit windows
  (`bucket`, used and remaining percent, length, reset time) from the router's
  last read. Discovery does not refresh it; `freshness` qualifies it and
  absence means unknown.
  AAR discovery reports router failures on their own rows and keeps reachable
  choices available. If no matching router offers the catalog, AAR discovery
  returns `available=false`.
  Observations may be stale and launch rechecks eligibility and router grants.
- Creation accepts optional `routerId` with `routerPoolId` or
  `routerAccountId`. An explicit `routerId` pins that router. Omission uses
  the only connected router, or the one connected router that offers the pool
  or bare account
  ([resolution rules](agent-auth-router.md#multiple-router-connections)).
  An unresolved selection fails the receipt before any allocation with
  `router_ambiguous` (several routers offer it; specify `routerId`),
  `router_selection_not_found`, or `router_unavailable` (a connected router
  could not be checked), and a message naming the routers.
  Creation also accepts `routerPolicy` and the explicit Claude
  connector choice. Policy needs a pool, and manual selection needs an account. Explicit selection also needs a
  model id from that selection's catalog, since the router has no default
  model; without one the receipt fails with `admission_rejected` and a message
  saying to name a model. A project whose directory no longer exists on the
  target is refused the same way, naming the path, since the catalog keeps a
  project while its transcripts remain. Explicit selection takes precedence
  over caller inheritance and may deliberately select another provider's
  routed pool or account. Without explicit selection, a local routed caller
  retains its router and pool/policy or explicit account on the same provider,
  with its model when omitted. A mismatch between AAR providers fails with
  `admission_rejected` and tells the caller how to choose routing for the
  requested provider. Direct-only providers skip caller router inheritance
  and reject every router field with `400 invalid_request`. AAR-capable
  providers use Direct when no routing is specified and the caller has no local
  router binding. V0 creation ignores the UI's last-used pool. Thinking, tier
  and permission mode remain explicit request controls. Retry hashing includes
  all selection fields.
- Since revision `2026-11-23.1`, the create body accepts `routing: "direct"`.
  It starts the requested provider through the target server's direct
  configuration and skips caller router inheritance. If `model` is omitted or
  `"default"`, the provider chooses its default model. Combining Direct with any router
  field returns `400 invalid_request`. A failed pool launch remains a failed
  receipt. Callers can discover Direct creation in the target's `createSession`
  schema and verify `routing.mode: "direct"` in established session detail.
- Single-session detail additionally reports `settings` and `routing`; paged
  session summaries retain their compact shape. Settings `source` is `live`,
  `saved` or `unavailable`. Live values use the incumbent owner's last applied
  effort, excluding a queued next-turn change, requested model, best-known
  runtime model, thinking, permission mode and tier. The model may still be an
  alias; it is not claimed as independently provider-confirmed. Saved values
  come from the durable last-applied launch snapshot, including its revision;
  they never manufacture a resolved model. With unavailable evidence, nulls
  mean unknown; otherwise null controls select provider/default behavior.
  Terminated owners do not override durable settings. Routing is `aar`,
  `direct` or `unknown`; saved pool/account labels and policy evidence carry
  their observation time when available. Reading never refreshes AAR. A pin
  identifies intended routing, not proof that the current turn succeeded.

The documentation eval adds operation discovery and a discover/create/verify
AAR task. Its grader requires successful HTTP evidence and actual settings
readback, not an answer that merely repeats the desired settings. The runner
records response/path bytes and focused/full-schema reads in addition to its
existing correctness, calls/errors/repeats, duration, docs bytes and usage.
`compare.ts` refuses incomplete/duplicate or mismatched model/CLI matrices and
reports paired per-case costs. Success, request/error count and
fetched documentation bytes have aggregate and per-case nonregression checks; runtime and
reported tokens remain descriptive, with no statistical latency/cache claim.

### Measured discovery evidence — 2026-11-12

On macOS, Codex CLI 0.167.0 and `gpt-6.1-sol`, medium effort, the existing
identity/project/pagination/workflow/control cases ran twice each with the
served-help variant, in fresh environments. Model, CLI, tasks, sample counts
and grading were held constant. Raw reports remain private local artifacts;
plan files retain exact documentation and harness hashes.

| Measure (10 trials) | Before | Final |
| --- | ---: | ---: |
| Successful tasks | 10 | 10 |
| HTTP calls | 61 | 54 |
| HTTP errors | 0 | 0 |
| Fetched documentation bytes | 111,188 | 72,138 |
| Total response bytes | 167,273 | 127,881 |
| Request-path bytes | 3,240 | 2,016 |
| Shell commands | 59 | 48 |
| Total elapsed seconds, descriptive only | 218.4 | 220.7 |

Both aggregate and per-case request/error/documentation checks pass. Identity
uses 2 rather than 3 requests across its two trials; project 10 rather than 12,
pagination 14 rather than 16, workflow 28 rather than 30, and control remains
at zero. Default help shrinks from 15,884 to 12,023 bytes. The bootstrap grows
from 1,032 to 1,215 bytes to eliminate unnecessary local discovery. Full schema
grows from 149,149 to 163,314 bytes because it now describes more functionality;
callers can use the indexed focused schema instead. Durations are model/network
observations, not a machine-latency benchmark: workflow duration increased in
these two samples, and no latency or unique-context-token improvement is claimed.

Iteration evidence is retained rather than excluded: index-only help passed
10/10 tasks but increased requests to 70, failing the comparison. Adding the
workflow recipe yielded 64 calls and one exact-artifact answer-format failure
(9/10); it still failed acceptance. The final local/identity bootstrap and
conditional settings-verification guidance produced the passing matrix above.
The initial new-task harness also exposed a fixture returning saved rather
than live model evidence and an overly prose-specific operation-id check.
Those were corrected: the scripted incumbent now reports its accepted model,
while grading still requires actual HTTP readback and rejects wrong settings.
New AAR selection and focused-operation tasks subsequently pass 4/4 with no
HTTP errors; these fixtures do not qualify live AAR accounts or provider APIs.

The final compared help/schema/bootstrap SHA-256 prefixes are respectively
`948396ae6b51`, `96418c6eb28c`, and `105a22b3da7a`. Reproduce with the runner and
comparison commands in its README. Normal CI covers deterministic grading,
redaction/authorization, native launch options, peer/local addressing,
last-applied-vs-pending effort and preserved historical bootstrap presentation.
Local Node 24.22.1 workspace tests, lint, formatting and typechecking pass;
Linux/Windows execution remains CI qualification, with no OS-specific API
behavior added. The known unrelated jsdom navigation diagnostics remain in
[their existing gap](../gaps/client-unit-navigation-diagnostics.md).

## Target-owned peer APIs and session control — 2026-11-13

The access server's API revision does not constrain a target's operation table.
For a peer, read `/v0/servers/{serverId}/help` and `/schema` on that target;
`?operation={operationId}` selects its focused documentation. Top-level help
and schema describe the receiving server. The new discovery operation ids are
`targetHelp` and `targetSchema`; the existing top-level resources remain useful
for local bootstrap.

Forwarding authenticates the local caller and its immutable launch authority,
then sends the target-scoped method/path/query, body text, content type and
retry key through the existing protected peer transport. It does not parse
operation bodies or validate target response schemas. Target status, selected
headers and body text survive, including Markdown help, unfamiliar JSON fields
and errors the access build does not recognize. Server descriptions likewise
remain target-owned; access-local names and saved host facts remain available
on the access server's server list. A response's `local` field is the target's
own observation rather than an access-side rewrite.

Incoming and outgoing operation/project grants remain separate. The source
attests its outgoing operation ceiling; the target maps its own route to its
operation id and enforces the intersection. Intermediaries store bounded
operation-name strings, enabling explicitly granted target-only operations.
Unknown operations gain no automatic grant. No caller can route onward, reach
ordinary `/api` or peer administration, choose an arbitrary origin, or supply
peer credentials/attestation in the public request. Revocation, expiry and
source launch fencing remain in force.

The peer wrapper is version 2 inside the existing SRP/NaCl exchange. Its version
is authenticated in the protected server-info proof before submission. Wrapper
mismatch returns `peer_incompatible`; both alpha endpoints need the initial
update. No old-format migration, credential copying, automatic connection
reset or compatibility aliases are added. Recreate affected alpha connections
and use fresh API fixture state as needed. Browser/native-client login,
ordinary sessions and provider transcripts keep their existing contracts.

Every v0 mutation uses an `Idempotency-Key` header (8–128 characters from
letters/digits/`._:-`), replacing the body `requestId`. The receipt's `requestId`
still reports that key. Creation text is a plain `prompt` string. Follow-up
input was the `prompt` operation at `POST .../sessions/{id}/prompts` until
`createInput` replaced it on 2026-11-14.
Old `message`/`sendMessage` spellings have no aliases. Other launch, selection,
settings and conversation/follow shapes remain unchanged.

The access server reserves outbound intent before submission, with source,
target, method/path/query, key and body fingerprint. It learns receipt and
canonical destination bindings from a bounded `X-YA-Receipt` header rather
than parsing operation results. Receipt reads/follows can fill a delayed
creation binding. Admission or a confirmed remote receipt does not prove task
completion. Current payload/frame/deadline limits and four-second follows
remain; no streaming or new waiter polling is introduced.

`GET .../sessions/{id}/requests` lists the current pending input with stable id,
kind, description, tool name/input and `canRespond`. It is false for a question
with a secret, which only the user may type, and for one with any part that has
no key to answer by.
`POST .../requests/{requestId}/response` accepts
`{response:"approve"|"deny",answers?}` and resolves the native permission request used
by the UI, recording decisions through the existing optional approval audit
log. A new command for a resolved/withdrawn request returns
`409 request_not_pending`; an identical retry returns its original receipt.
Combined approval/mode changes are unsupported.

A question is answered with `approve` and `answers`, an object with exactly one
answer for each entry of `toolInput.questions`, by its `id` or, where that is
missing or empty, its text;
anything else returns `400 invalid_request`. `deny` lets the session go on
without an answer. The authority is that of an approval. `ya-v0 respond ID
REQUEST --answer TEXT`, once for each question in order, builds it, and
`--answers JSON` takes it whole.

`cancel` and `stop` accept `{}`. All three control mutations require existing
management authority and their peer operation grants, with session/project
access rechecked at the target. Authority revoked while the target session is
being resolved refuses the control before it reaches the provider. They return receipts; inspect receipt
state, `result` and `failure` to learn the actual control outcome. `cancel`
uses existing YA interruption and queue behavior and reports
`{interrupted,supported,aborted}`; it can hard-abort and does not automatically
resume. `stop` uses verified termination and reports `stopped` plus native
verification facts, or a recorded failure. Like the UI's Stop, it first pauses
the session's background recaps until its next user turn. Session metadata stays readable
after termination even without native transcript content.

Control retries resolve the existing receipt before acquiring an incumbent
again, so a lost reply cannot make the same command interrupt a later turn or
stop a resumed process. An interrupted unfinished reservation is uncertain and
is never automatically repeated. After a YA restart the receipt is gone, and the
same key would run the control again against the current incumbent. Idle activity, accepted control
and consumed input do not establish successful completion of a particular
prompt. Mode/model/effort changes, richer updates and ACP conformance remain
outside this slice. The [blocking-question gap](../gaps/v0-blocking-questions-need-a-launch-policy.md)
remains open.

## Queued inputs and compaction — 2026-11-14

Status: implemented as `createInput`, `inputs` and `cancelInput` (revision
`2026-11-14.2`); the contract is in
[attributed queued input](#attributed-queued-input-and-consumption).

Revision `2026-11-17.1` gives deferred compaction a prompt's deferred
boundary. Before it, Claude compaction also waited for retained background
work, so an agent holding a background wait could not compact itself. The help
also corrects slash-text wording: Claude Code runs a leading native command
from prompt text.

Revision `2026-11-20.1` adds direct Antigravity selection and creation.
Its native reader backs conversation reads and follows. An active Antigravity
CLI turn accepts `delivery: "steer"`. Sessions that advertise `/compact`
accept `type: "compact"`. A compact receipt reaches `compacted` only after the
native command and its newly written checkpoint are observed. Background
work appears as `background` in session state. No new access grant is required
and callers can discover the provider and request shape on the target server.

Maintainer direction: YA's provider-agnostic queue is the main thing YA adds
over a raw provider, so agents need it through v0. Queueing is required,
deletion is useful for cleanliness, and human conveniences such as Steer now on
a parked draft are not needed. A unified compaction wrapper is useful but
secondary. `direct` delivery stays unexposed. Optimize these slices for agent
callers. The eventual direction is for v0 to become a cleaner, better-organized
API that the YA client could also use, but this slice does not design for that
migration.

### Evidence

On 2026-11-14 a Claude session (Fable 5.2, AAR-routed) was asked to compact
itself through v0 and continue. With no compact operation, it queued
`/compact <instructions>` through `prompt`, then started a detached watcher to
send the continuation once the session settled. The watcher read v0
`state=idle` 13 seconds into a two-minute compaction and posted early. It
worked only because Claude's own input queue held the prompt until compaction
finished. Discovery took about 70 seconds before the compaction itself.

Live Haiku 5.5 probes the same day queued `/compact` and then a follow-up
during an active turn. YA's regular queue (`deferred: true` on
`/api/sessions/{id}/messages`), its patient queue, and v0 `prompt` each
delivered one compaction followed by one correct follow-up. Only the first two
used explicit queued compaction. v0 `prompt` wrote into the provider's native
input queue: it bypassed YA's queue entirely, gained no visible queue entry,
cancellation or failure hold, and never used Codex's native compaction RPC.

### Differences from the proposal

- Removal is `POST .../inputs/{inputId}/cancel`, not `DELETE`, so it shares the
  POST-plus-key receipt path and the peer envelope, which carries only GET and
  POST.
- Per-provider compaction support is on provider descriptors rather than
  server capabilities, because it differs by harness.
- `compacting` covers YA-scheduled compaction only; detecting compaction a
  provider starts from typed text would need Process changes.
- Paired servers keep follow-up input because trusted-control pairings now
  cover every current operation, not through a `prompt` alias.

### Remaining decisions

Pending text follows peer conversation access. A bounded preview remains a
possible follow-up.
