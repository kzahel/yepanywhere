# Session Catalog Observation And Freshness

> YA treats the server as the continuous observer of session summary state.
> It maintains one durable compact catalog, spends foreground work according
> to live/provider and client interest, and never turns broad list or stale
> offscreen state into repeated full-transcript scans.

Topic: session-catalog-observation

Status: Retained Global Sessions and Inbox collections are implemented below.
The broader observer and interest architecture is handed off in
[`docs/tactical/093-provider-session-reconciliation.md`](../docs/tactical/093-provider-session-reconciliation.md).

See also:

- [`session-summary-fidelity.md`](session-summary-fidelity.md)
- [`session-index-validation.md`](session-index-validation.md)
- [`session-hovercard-recent-activity.md`](session-hovercard-recent-activity.md)
- [`all-session-content-search.md`](all-session-content-search.md)
- [`client-global-store.md`](client-global-store.md)
- [`inbox.md`](inbox.md)
- [`architecture-mandates.md`](architecture-mandates.md)
- [`server-cache-publication.md`](server-cache-publication.md)
- [`provider-history-facts.md`](provider-history-facts.md) — proposed common
  source-fact/query architecture; catalog observation remains the discovery and
  freshness owner rather than becoming a transcript payload index.

## Retained Global Sessions and Inbox

Servers from v0.9.0 (`retained-session-collections`) accept `summaryMode=retained`
on `/api/sessions` and `/api/inbox`. Both read one durable compact generation
from YA app-data, without waiting for provider discovery, full summaries, or
question previews. Global filters, pagination, and statistics and Inbox's
time-dependent tiers are computed from these rows plus current metadata,
ownership, recap, and notification overlays. Recaps may advance display order
but do not make provider content unread. Counts describe the accepted catalog,
so they may change when reconciliation discovers additional sessions.

Retained lists and Inbox share one lifecycle-owned SQL working index per
`RetainedSessionCollections`; see [collection query ownership](session-collection-queries.md).
Catalog deltas, keyed metadata/creation/seen changes and the finite live-process
set update it. SQL applies grants, filters and page/tier limits before decoding
response rows. Grouped counters serve unread and population statistics. This
removes the former 20 ms full-projection walk cache. Canonical metadata and native catalog reads now use bounded parsed working
sets; complete callers materialize their own results. The catalog owner retains
a generation descriptor and at most 256 point rows / 8 MiB estimated payload,
not a parsed corpus.

Both summary modes admit a row by the same query rules: the archived, starred,
project, and cursor filters, and a `q` matched against title, custom title,
project name, and initial prompt. A row either mode holds is therefore admitted
by both. What still differs is the row: a retained row carries the initial
prompt YA recorded in metadata and no transcript-derived full title, so prompt
text that exists only in the provider transcript is found through the complete
path, which is where a capable client sends full-prompt search.

Each response includes `catalogEpoch`, `catalogGeneration`, `complete`, and
`refreshing` inside `catalog`, plus `refreshError` after a failed refresh.
`complete` means a complete enumeration has been accepted in this lineage;
it does not mean every optional field is fresh. Generation 0 has no accepted
enumeration. Its empty result cannot delete rows a client already holds.
Saved rows remain visible while a replacement is built or a provider fails.
Public identity projection can independently make a response incomplete when
native rows conflict with stored session ownership. Healthy rows remain
available, while existing `refreshError` supplies a generic warning; completeness
recovers when those rows are repaired or removed. This does not mutate native
enumeration facts or silently move sessions to a discovered project.
An empty first-ever catalog keeps the existing loading state until refresh
settles; a failed refresh exposes its error alongside any saved rows.
A whole discovery that finds no native session store publishes no generation.
Once it settles in the running server, that empty generation-0 catalog reports
`complete: true`, so a missing session is a definite absence rather than a
permanent `catalog_not_ready`. After a restart it is incomplete again until
the first discovery settles.

`RetainedSessionCollections` owns one finite refresh shared by both routes and
all callers. The first read loads durable state and queues reconciliation after
300 ms. Eligible Claude/Codex stores reuse exact retained or indexed
facts, otherwise obtain bounded heads (Claude title prefixes stop at 256 KiB).
Grok, pi, and OpenCode use their native catalog adapters. No list projection
writes complete-summary cache freshness. Unknown titles, counts, models, full
prompts, creation times, and other detail fields stay absent rather than
becoming placeholders. When a bounded provider head supplies its creation time,
the retained row preserves it; a client never substitutes last activity for an
unknown creation time.

A retained row carries the two times the sidebar files sessions by, as the
complete path does: `createdAt` and `lastHumanTurnAt`. They come from the
indexed summary when one is warm. A live Claude session is appended to
constantly and rarely has one, so without it the row takes `createdAt` from
the first timestamped entry in the 256 KiB head. It takes `lastHumanTurnAt`
from the latest entry in the 256 KiB tail that passes the summary's own
human-turn test. A human turn further back than that window is omitted, and
the sidebar falls back to the creation time. Before this, such rows had
neither time and a session being worked in filed under Older (observed
2026-09-30). Catalog row format 2 carries both; format 1 rows are read once
more.

The base generation publishes before the optional Codex question pass. That
pass skips archived sessions and obeys the existing bounded preview contract.
Archive metadata comes from the scoped native binding's public session. A raw
native spelling that also names an unrelated public resource cannot supply
that resource's archive state to the row.
A subsequent generation adds observed questions; clients preserve existing
detail when compact fields are omitted. File identity includes device, inode,
size, modification time, and change time. An append or replacement during a
read cannot certify the mixed result as a fresh projection.

Known file changes update only those rows: they do not enumerate projects or
list unrelated session files. A new Claude transcript in a store whose rows all
belong to one project joins that project the same way. Other unknown files
request discovery (Codex still does, see
[the gap](../gaps/session-catalog-rewrites-whole-generation-per-change.md)).
A changed set that mixes native-store paths and files updates those stores and
rereads those files. A Grok or OpenCode store updates from the named sessions
alone, and otherwise scans itself whole: for a path naming the store, a project
directory or an OpenCode project descriptor, when a file it falls back to has
changed unreported, or when two names that differ only in case both exist.
Either result equals a complete scan of the same readable files. Two things a
scoped update does not see: a change nobody reported, and an OpenCode directory
alias pointed elsewhere without a change to its row.

On a filesystem that ignores case, a path can be reported in another case than
the file has, or had before it was deleted. Where the file exists, the name its
directory lists decides, as in a complete scan: a link goes by its own name
rather than its target's, and a legacy OpenCode file must end in lowercase
`.json`. Each known spelling that no longer exists is removed.

A scoped update needs facts its rows do not hold: which parent hides a child,
which files claim an id, and which ids OpenCode's database has. The catalog's
owner holds one index of them per store, for its own lifetime. A scan proposes
changes to it, and they apply only once the catalog accepts that publication,
so a failed one leaves both as they were. An index made for another catalog
epoch, store location or database is not used. Of several files claiming one
id, the last Grok directory and the first legacy OpenCode file by path are
listed.

An OpenCode database or sidecar path reads the database without the legacy
tree, and publishes only the rows that differ. One statement reads every
session id with its parentage. An id the database holds, even as a child,
supersedes a legacy file with that id; once it is deleted there, only that
file is read and listed again. A database that is absent holds no sessions,
but one that cannot be read keeps its published rows, and is read again with
the next change to the store. Meanwhile legacy files still update, except when
no index says which ids the database holds, as after a restart. Then the whole
store stays as published, because a legacy file could be a session the database
hides.

Session activity events do not invalidate the whole catalog: most families hear
of it from their watchers. Two stores are observed only internally. Activity on
an OpenCode session in its database reports the database. Activity on a Grok
session, or a legacy OpenCode one, rescans that store; for Grok this is also
how sessions started outside YA are found. Event session ids are native unless
they name a registered YA identity. Each `session-created` event waits three
seconds for its session to arrive by its own file, then requests discovery only
if it is still missing. Notifications coalesce for 300 ms; events arriving
during work survive into one trailing pass. The dirty-path set caps at 1,024
paths, then becomes a single discovery request. Unarchiving reconsiders
deferred questions without rediscovery. No timer repeatedly scans an unchanged
corpus. A pass in which nothing could be read keeps the prior generation and
imposes a five-second admission backoff; a later request or event can retry.
Shutdown cancels queued work and prevents further publication.

A store that fails holds back only itself. When a pass reads at least one other
store, that store's rows publish normally. The failed store keeps the rows it
last published, half-read ones are dropped, and `refreshError` names its family
and cause until it is read whole or is no longer discovered. A store never read
whole is not recorded as covered, so the project view stays incomplete and no
reader treats its absence as proof. The failed store alone backs off, for five
seconds at first, doubling to a minute. Meanwhile its own changes wait, and
those of healthy stores still publish. The first request or event after that
reads it again; a full discovery or an explicit refresh reads it at once.
Cancellation and a breached SQLite statement ceiling still end the whole pass.

`session-catalog-updated` carries catalog status and revalidates active client
queries. A refresh announces itself twice, once when its rows are published
(`refreshing: true`) and again when it ends. A query's revalidation owner
skips the end-of-refresh announcement when it repeats the epoch, generation,
`complete` and `refreshError` of the `refreshing: true` one it refetched for,
and every subscriber wanted that refetch. A catalog refetch starts a new
request rather than joining an older one, and a failed one is retried in
place of the skipped twin. A later pass's generation and every failure still
refetch. Recents shows `refreshing`, so like relationships it ignores
`refreshing: true` and refetches when the refresh ends. A capable client joins
the source's version request before its first collection request, uses
retained response statistics rather than the complete `/api/sessions/stats`
path, and obtains full-prompt search through the existing complete path.
Catalog generations do not authorize `knownGeneration` shortcuts:
metadata and read-state overlays have their own clocks. Old clients and servers
retain the existing complete-request behavior and capability meanings.

The native-file integration check demonstrates two initial head reads, then
one head read and zero project/file-list discovery calls for one changed file.
A new Claude transcript with its `session-created` event, and activity on a
watched session, likewise cause no discovery.
The real route check serves twenty mixed Global Sessions/Inbox requests from
a saved generation while the single provider refresh is blocked. Failure and
shutdown checks preserve accepted rows and reject post-disposal publication.
These are work-count and lifecycle evidence, not browser latency measurements.
Viewport prioritization, cross-tab persistence, conditional catalog deltas, and
other collection consumers remain part of the broader architecture below.

## Authoritative session and Inbox query updates

`collection-query-updates` selects `GET /api/activity/collections?queries=...`.
A mounted source owns one NDJSON response for up to eight bounded queries:
retained `/sessions` first windows (up to 500 rows, including project/star/category
filters) and `/inbox` (five tiers, each at most 20). Complete prompt search and
coverage beyond 500 rows remain ordinary reads. Live pagination enlarges the
authoritative first window, including sessions with equal timestamps. Queries cannot name arbitrary routes,
additional parameters, duplicate parameters or external origins. This is a new
capability, not an extension of `retained-session-collections`.

The first message for each query is a replacement (`base: null`). Later messages
carry an exact predecessor revision, changed complete rows, removed row ids,
and changed authoritative ordered memberships and metadata/counts. Omitted
fields inside a changed row remain omitted; unchanged rows are not resent.
Client normalization preserves higher-fidelity facts under its existing rules.
No client infers server query membership from a process status or timestamp.
Lost, duplicated, stale or malformed deltas cannot silently advance the view:
reacquisition starts with a fresh bounded replacement. Server restart requires
no replay log or population-sized browser catch-up.

A shared view is keyed by the resolved principal/grants, an opaque fingerprint
of the request authentication headers/private login context, and canonical query.
Different credentials do not share authentication or a retained response.
It uses the existing filtered collection routes, original authentication headers
and private request environment. A peer viewer's read cannot borrow a departed
viewer's request credentials. The limited-user stream route authorizes only
this delegation; the nested canonical routes continue resolving identity and
filtering grants before limits/counts. Other activity REST inventory remains
operator-only. No new principal, grant or bearer credential is introduced.

The profile owns at most 64 active views and 32 MiB accepted snapshot JSON, with
at most 2 MiB per view and 32 streams. It subscribes to the existing bus only
while a view is retained. One shared wake coalesces events; events during a read
survive into one trailing acquisition. Independent viewers share the same read.
An indexed SQL deadline includes eligible rows outside the displayed Inbox
frontier, so an aging hidden row can enter a later tier without client polling.
Automatic archive boundaries use the existing UTC-midnight cutoff and the same
scheduler. A project-filtered page includes all accessible projects in its
statistics deadline, matching the global statistics it returns. Deadline work exists only
while a relevant view exists; no recurring empty-corpus timer is added.

Slow streams retain at most one pending frame per query and 2 MiB queued wire
text. Replacing queued deltas produces a replacement frame; a stream over its
budget closes instead of accumulating history. A slow writer cannot block the
shared acquisition or healthy peers. Query errors retain the existing client
REST/event fallback; cleanup aborts queued/in-flight work, releases listeners
and accepted views, and fences late completion.

Collection NDJSON is an explicitly streamed response over encrypted WebSocket
and relay transports. Cancelling its body or disconnecting the logical client
releases its views, including when acquisition finishes after cancellation.
An unsupported tunnel refuses the request before creating a producer. The
client requires both the existing collection capability and a transport able to
stream responses; plain multiplex WebSocket and native bridges with only finite
response lifetimes retain REST/event ownership. Older supported stable servers
(v0.8.0 through v0.11.0, including latest two v0.11.0/v0.10.2) lack the
collection capabilities and receive no collection subscription request.

View capacity is checked before opening a successful response: a full owner
answers 429, a retired owner 503, without a partial acquisition or stack trace.
Failure backoff belongs to the source and survives fallback REST reads and
query-set changes (250 ms initially, doubling to at most five seconds). A valid
replacement for every subscribed query resets it; visibility/reconnect may
explicitly reacquire. Headers or partial initial query coverage cannot reset
failure backoff or repeatedly defer the REST fallback.
Quiet collections have no file-transfer inactivity deadline. Connection health
and explicit cancellation still own their lifetime; ordinary file responses
retain their bounded progress deadline.

Client stream ownership is source/query scoped and ref-counted. Identical
consumers and their retained controller share publication. A pushed result
invalidates older HTTP admission and cancels pending whole-query revalidation.
A live query suppresses activity-triggered list refetch. Explicit REST refresh
pauses the pushed query until that read is accepted, then reopens with fresh
canonical SQL. Live pagination grows the shared first window directly rather
than alternating cursor pages and streamed replacements. Shared coverage widens
to retained rows; beyond 500 rows the existing complete-pagination lifecycle
remains in use. Source changes,
pagehide and final unmount retire the old subscription; visibility/reconnect
reacquire a replacement. No browser transcript persistence is added.

### Project and ProjectQueue query extension

`project-collection-updates` separately selects retained `/projects` and global
`/project-queue` interests on the same stream. It does not extend the meaning of
`collection-query-updates`; clients with only that older contract continue
sending session/Inbox queries only. Canonical routes retain authentication,
principal/grant filtering and underlying route availability. Project stream
reads never ask for complete discovery. Neither stream adds launch authority.

An open session uses the project row its picker already receives when the
collection is complete and healthy. Activity, names and other project fields
then follow the existing collection updates or event-driven reads. A missing
row, incomplete collection or failed collection read uses project detail,
including when an existing directory is accessible only by a direct link.
Reconnect revalidates through the current owner. When the collection serves
a warm session open, Git blame loads the author palette on first use.

Project rows, queue items, recovered patient rows and scheduler-status records
carry group-qualified identities. Queue statuses reconstruct their canonical
project-keyed map, including authoritative removal and omitted optional fields.
Session responses keep project choices as metadata under their original wire
contract. Empty and incomplete project collections retain the existing client
store semantics; a complete empty collection clears membership.

The existing bounds apply to all groups together: at most 500 project rows, or
500 total queue/item/recovery/status rows. Oversized canonical responses fail
stream acquisition; an accepted REST response over the bound disables that
interest, preserving the complete existing consumer rather than truncating it.
This bounds streamed working state and wire updates. Canonical retained project
materialization and native SQL project aggregation can still visit the eligible
population; sharing/diffing these reads does not make that underlying work
proportional to a changed session.

Project interests acquire on accepted project publications and live overlays
(counts, captions, code names and queue changes), not raw transcript-file events.
Queue interests acquire on their own changes and relevant catalog/metadata/live
scheduler inputs. Identical authorized viewers share each acquisition. While
queue interest exists, the shared server wake honors future `nextAttemptAt` and
`quietEligibleAt` and retains the prior five-second missed-event guard only for
`ready`/`dispatching` states. A past waiting deadline is attempted once and cannot
create a recurring empty timer. Final interest release cancels its wake.

A live queue stream retires the browser deadline/backstop contribution; stream
failure restores legacy revalidation/backstop while reconnect reacquires a fresh
replacement. Explicit reads and queue mutations pause pushed admission through
the accepted canonical snapshot and then reopen. Mutation failures also release
that hold. A REST-only query without retained stream interest cannot pause or
restart unrelated supported interests. Source changes cannot publish into the
replacement source.

The stable review corpus remains v0.8.0/v0.8.1 and the 60-day core releases
v0.9.0, v0.9.1, v0.9.2, v0.10.0, v0.10.1, v0.10.2, v0.11.0; latest two are
v0.11.0/v0.10.2. All lack the new extension and keep REST/events/queue backstop,
with no project query sent. Capability 157 starts in 0.12.0 and is withdrawn
without the collection event owner. Its fallback shares the recorded 2027-02-09
sunset; no supported fallback or existing capability contract is removed here.

### Collection-update compatibility review — 2026-11-11

The current supported v0.8.0 baseline through v0.11.0 lacks this endpoint. The
60-day core review corpus is v0.9.0, v0.9.1, v0.9.2, v0.10.0, v0.10.1,
v0.10.2 and v0.11.0; v0.11.0/v0.10.2 are the latest two. The broader standing
baseline also includes v0.8.0/v0.8.1. All retain existing collection behavior.
The plan 190 capability/full-reload rollout and maintainer's instruction to
proceed authorize this additive contract. Unknown, absent or denied support
issues no stream request and keeps existing retained/complete REST plus event
revalidation. Availability is withdrawn when the app has no event owner.
Fixed capability/fallback retirement is registered for 2027-02-09; no existing
capability meaning, hosted floor, authentication or transport format changes.
Projects, Project Queue and transcript/render delivery remain separate followups.

## Retained recent visits

Servers advertising `retained-recents` accept `summaryMode=retained` on
`GET /api/recents`. This joins the existing durable session catalog; the request
does not enumerate projects, resolve sessions through provider readers, or
prune visits that the catalog has not observed. The complete-request path stays
available for older clients.

The response separates authoritative `visits` (ordered session/project ids and
visit timestamps) from `recents` enriched with known titles and provider names.
Unknown titles are omitted. `catalog` carries the same completeness, refresh
and error state as other retained collections. New Session chooses its recent
project from visits immediately, independently of title discovery. Both arrays
carry project ids so limited-user list filtering applies to both; catalog
errors remain operator-only. Session ids ambiguous within a visited project
do not supply an enriched row. Working-project metadata and current project
names overlay retained provider facts.

Every persisted recents mutation publishes a coalesced `recents-changed`
notification. Mounted client consumers share one bounded source collection and
revalidate on it and on `session-catalog-updated`, without polling. Request
transport remains bound to the requested source. The initial read does not
await version acquisition: an unknown version sends the retained preference,
which supported older releases ignore. An absent `catalog` means a complete
response, and absent `visits` uses the returned recents as visit identities.
Known absent or withdrawn support omits the preference.
Incomplete enrichment preserves known titles and still-recorded visits, while
an authoritative empty visit list clears them even during reconciliation.
The final consumer releases its private in-memory rows and invalidates pending
work; this is not browser persistence or authority across logins.

## Retained project discovery owner

Hidden-project membership uses canonical identity lookup, rebuilt only after
hidden membership changes or metadata reload. Checking each discovered project
does not rescan the hidden-project list. Provider merging also indexes the
settled Claude projects by identity, preserving first-match/provider precedence
without searching the growing project array for each Codex project.
These indexes are memory-only; hiding still preserves native files and sessions.

Servers advertising `retained-projects` accept `summaryMode=retained` on
`GET /api/projects`. `ProjectScanner.readRetainedProjects` returns the last
accepted collection without awaiting a transcript scan or current sandbox
counts. Production retains accepted native discovery in profile SQLite, one compact
row per project, scoped to native roots, enabled providers and metadata store.
The scanner keeps its existing project-sized read projection. Standalone
consumers may still opt into the legacy snapshot file. Retained restoration
cannot certify a complete read before native startup reconciliation. Hidden projects are filtered and current
display names and ownership overlay saved rows. With no saved enumeration,
registered projects seed an incomplete collection. Once discovery has run, its
membership takes precedence over registrations, so a deleted registered
directory cannot reappear from metadata. Metadata membership mutations/reload
advance a local discovery revision. Complete reads validate registered-only
directory existence in bounded batches; point reads check only the requested
registration. Native points neither walk nor copy unrelated registrations.

A retained projects read also never waits long for facts beside the list.
Captions read files in every project, and session counts by card share the
one-at-a-time queue of the Sessions and Inbox reads, which can be seconds long.
Each gets 100 ms; after that the response carries the last known values (or
none after a restart), the read finishes in the background, and
`projects-changed` names the projects whose facts differ from what was served
(`LateProjectFacts`). Saved caption overrides are always current.
The list's App buttons come from `GET /projects/:id/app` per project. That read
accepts the last known project snapshot instead of starting discovery; actions
on the app still resolve the project afresh.

Reading one session (its detail, metadata, subagents, hydrated messages and
refreshed preview) also uses the project as last discovered, with current
hidden state, name and owner, and does not wait for a running discovery. It
waits when discovery has not listed the project yet, or when a session without
a stored identity has no transcript where the retained project says to look. A
session without a stored identity also waits whenever the project has other git
worktrees: one may have gained a transcript with the same id that retained facts
lack, and [the two are withheld](project-paths.md#a-worktrees-sessions-are-listed-under-its-project).

`ProjectScanner.listProjects` waits for the session catalog to reconcile, which
took four minutes after one restart. A request that shows something must not call
it while the retained projects suffice. Opening a path, naming a file's owner,
the review feed and Settings' app inventory read retained projects first; each
states when it falls back:
[opening a path](media-rendering-and-routing.md),
[file owner](project-path-links.md#new-session-from-a-host-path) and
[review feed](source-review-to-session.md). The app inventory falls back unless
the retained list is complete without a refresh error. Callers that must have
every project wait on purpose: public shares and published addresses (which
read `listSettledProjects`, without rows only a saved catalog names), filing an
artifact under its project, moving review storage, complete Sessions, Inbox and
Recents requests, and holding declared app ports at startup.

At startup, retained reads can return while the first complete discovery joins
eligible project watchers. Watcher startup remains asynchronous after listen.
The wait is finite and ends on app shutdown. Only an exact root epoch captured
before enumeration certifies coverage. An unavailable watcher leaves ordinary
discovery and subsequent repair intact. A changed epoch also repairs catalog
membership when a forced project refresh is the first to notice the gap.

`ProjectDiscoveryFacts` owns ordinary known Claude/Codex file modifications:
indexed catalog location/version evidence, bounded native metadata and stable
file identity qualify an update to the affected project activity only. Native
counts/path choices remain those established by discovery. Claude activity is
directory mtime; Codex activity is rollout activity. Missing/ambiguous membership,
creation/deletion/replacement/truncation, changed cwd and path elections retain
complete discovery. A changed cwd is another folder: on Windows, sessions of one
project may record its folder in different letter case, and an append to any of
them is an ordinary one. See [implementation and evidence](../docs/research/190-project-discovery-facts.md).

Complete-read freshness requires uninterrupted exact-root observer epochs
captured before enumeration. Capture precedes the cache-reuse decision; prior
epoch evidence survives structural invalidation, so a new watcher cannot certify
an earlier native inventory. A discovery that a concurrent change discards is
retried, and each retry drops only the native enumerations whose observer epoch
moved since the previous attempt. A store watched throughout is not walked
again: its reported changes stay queued and only those files or directories are
reread. An unwatched Claude store is relisted on every attempt. A moved epoch
rediscovers the catalog once, not once per attempt.
Unwatched nonempty roots keep the old TTL fallback;
empty/absent roots use negative evidence rechecked at that TTL. No new timer is
introduced. A batch owns at most 1,024 pending paths, processes at most 256 per
transaction, finalizes statements after each operation and fences late publication
on invalidation/disposal. Production no longer writes the legacy project JSON
cache. Structural fallback and other-provider native SQL aggregates can still
visit the population.

Server creation starts retained snapshot restoration and one finite discovery
refresh before any client request. A saved snapshot can serve readers while
that reconciliation is pending. Subsequent invalidation coalesces into a
300 ms refresh and one trailing pass when needed.
Accepted complete reads and retained reads share the scanner's snapshot and
persistence owner. Failed refreshes preserve it, expose the error and impose a
five-second admission backoff. A later read or event can retry; there is no
periodic scan timer. Refresh completion emits `projects-changed` with
`collectionRefresh: true`, naming only the projects whose facts changed since
the scanner last announced (added, removed, or any field changed); a refresh
that changed none still announces itself, with no ids. A catalog publication
that changes the native project view announces the same way, and not at all
when no project changed. Project pages refetch only when named; project lists
refetch on every announcement. Limited users receive this completion signal even
when no affected project is accessible, with an empty project-id list; they
never receive catalog error details. Disposal
cancels queued work, drains active retained work and prevents its publication.

Client consumers share one source-bound request. Incomplete responses preserve
known collection members and cannot replace an undiscovered preferred project
with an arbitrary first row. A complete empty response clears membership.
With known absent or withdrawn support, clients request the existing complete
enumeration. While the version is unknown they send the retained preference
without waiting; supported older releases ignore it and return complete data.
Response metadata determines completeness, not the requested preference.
External activity counts resolve directory identity from the retained scanner
index, avoiding an indirect foreground scan through the session tracker.

The local entrypoint declares New Session's initial settings, version, projects
and recent-visits reads together, before loading React. Selected-provider
acquisition follows the accepted settings defaults. Settings routes acquire
only settings and version. Project and recent query owners are independent of
mounted hooks; project acquisition overlaps loading its destination store, and
publication still passes through the query controller's generation check.
Mounted consumers join those reads and own later event-driven revalidation.
New Session negotiates a finite route bundle through
`GET /api/settings?bootstrap=new-session-v1` with `Accept: text/event-stream`.
The server starts settings, retained projects, retained recent visits and
version together; the selected provider follows settings, unless the URL
explicitly requests a provider. Each completed part is sent independently as
a `bootstrap` event containing `part`, HTTP `status` and JSON `body`. A slow
version or provider check cannot hold ready project rows. The stream closes
after all five parts settle; interruption fails missing parts without erasing
accepted ones. It has no polling or heartbeat loop.

The bundle dispatches only fixed canonical routes under the request's original
authentication context. Existing services own preparation, caching, visibility
and refresh; the bundle creates neither a second catalog nor an authorization
projection. Settings retain their limited-user projection, and projects and
visits retain their grant filtering. Client publication still uses each query
owner's source and generation fence. Explicit provider refresh uses its normal
named endpoint.

Older servers ignore the negotiation and return ordinary settings JSON; the
client accepts it and obtains the other parts through existing endpoints. See
[bundle negotiation](server-capabilities.md#new-session-bundle-negotiation).
The local entrypoint starts the bundle before loading React. Hosted direct and
relay clients start the same source-bound route owner when their authenticated
transport attaches, before publishing the connection to mounted consumers.
Streamed GET requests preserve content-negotiation headers. The relay carries
this finite bundle incrementally through its existing encrypted response
stream, with the same byte acknowledgement and cancellation ownership as file
downloads. Cancelling a quiet stream interrupts its pending body read.
Transports without streaming retain the existing independent requests.
Settings declares only settings and version in the same route owner; it does
not acquire New Session collections or providers.

New Session uses its current collection row as the selected project's server
record. It does not request selected-project detail while discovery is pending
or when that row is already present. After a complete collection omits the
requested project, the existing detail route validates directories without
sessions; a collection request failure also permits that independent lookup.
Browser display snapshots remain non-authoritative and cannot enable launch.

Claude discovery retains the unmerged result for each native project directory.
When a launch folder also contains `claude --worktree` transcripts, its owner is
the transcript cwd whose Claude native directory key matches the folder name,
regardless of transcript enumeration order or which cwd appears most often.
Discovery searches bounded batches until it finds that match. If none matches,
the first readable cwd remains the fallback, with regular sessions preferred
over agent transcripts. A folder key is lossy and is never decoded into a path.
A transcript's cwd is found even when its first record is far larger than the
256 KiB prefix normally read, as with inline images, and wherever the record
stores it. The scan holds one chunk at a time, stops at the cwd and never reads
past 32 MiB.
Discovery, registered/virtual projects and Claude copy operations use the same
native encoding, including punctuation, macOS Unicode normalization and the
pinned provider's long-path hash suffix. Older disk project snapshots are
invalidated on upgrade so an incorrect mapping is rebuilt without manual cache
deletion; transcripts and YA session identities remain intact.

File events reconcile only their owning directory, including nested agent files,
then rerun the existing in-memory identity/workstream merge. Creating or removing
the last session can add or remove a directory contribution; changing its native
cwd can merge it into another project. Unaffected contributions remain intact.
Events arriving during acquisition stay pending for the trailing refresh.
Explicit invalidation and a complete read's age-driven reconciliation rebuild
the directory inventory; source input retention does not certify a stale full
project snapshot as fresh. Failed directory reads preserve accepted inputs and
retain the affected directories for retry. Shutdown drains acquisition.

Codex file events reconcile only the affected physical rollout and
retain the other session contributions. Plain `.jsonl` and compressed
`.jsonl.zst` siblings share one discovery key, with plain-file precedence.
Compression, materialization and deletion therefore replace one contribution
without enumerating unrelated date directories. Concurrent readers share
acquisition, full invalidation fences publication, and pending file changes
survive failures or an in-flight scan. The scanner drains every admitted file
read before releasing a failed acquisition for retry.

An event-driven project refresh reuses unchanged Codex inputs even when
their short request cache has aged out. Pending file changes still reconcile
before grouping; a provider event never renews another provider by walking its
store. Explicit project-cache invalidation also invalidates provider inputs,
and complete-read age reconciliation keeps the existing discovery behavior.

Claude and Codex project inputs are acquired concurrently. Publication waits
for both acquisitions to settle, including on failure, then merges Claude
before Codex to preserve identity precedence.

An unreadable Codex root does not hide Claude projects. The scan is accepted
with the Codex projects last known, reports the failure as `refreshError`, and
is not certified as fresh, so later reads try Codex again. The session catalog
treats the Codex store as failed and keeps its rows. Settled project reads,
which decide what may be opened, still fail rather than trust remembered
projects.

Without any snapshot to display, initial retained discovery is queued for the
next event-loop turn. The 300 ms debounce applies only when a snapshot already
exists, coalescing subsequent file-event refreshes without delaying first use.

Project responses retain bounded metadata enrichment: code-name reconciliation
is in memory and saves only on change; derived captions are cached with input
stat validation, preserving the [next-read freshness contract](project-captions.md).
Selected-project detail for an unknown directory still uses complete discovery,
and standalone complete provider reads retain age-driven enumeration. These
paths must preserve complete inventory, including old sessions and empty
registered directories; the startup optimization does not truncate history.

**Design decision:** retain inside the existing project scanner rather than
constructing another project inventory from session rows. Registered empty
projects and the existing path/workstream identity rules belong to the scanner;
session catalog membership alone cannot enumerate them.

### New-tab acceptance

The maintainer's startup target is 3,000 ms to populated project, provider,
model and effort controls, including recent projects when no project URL or
browser selection is saved. An empty selector or pre-boot textarea alone is
insufficient. Settings measures populated controls separately. Parts may arrive
independently, but reserved geometry must keep controls stable and sequential
typing must acknowledge each key within 100 ms. Frontend updates remain
user-initiated; [built client delivery](reload-safe-provider-runtimes.md#built-client-for-everyday-source-checkout-use)
avoids development-mode module request fan-out.

Final isolated checks at `debb025bb` on 2026-10-10 used the native Claude/Codex
stores, authenticated Claude discovery, a saved recent project, and fresh
server/app-data/browser instances without an HTTP discovery warm-up:

| Case | Samples | Full controls from navigation |
| --- | ---: | ---: |
| Fresh server and browser, recent project selected | 3 | 1,019–1,742 ms |
| Returning New Session tabs | 6 | 198–227 ms |
| Three simultaneous tabs per fresh server | 9 | 1,067–1,166 ms |
| Fresh server and browser, Settings | 3 | 452–470 ms |
| Hosted relay tabs, authenticated warmed fixture | 3 | 244–307 ms |

The native New Session checks validated the selected project's membership,
seven live Claude models, provider-host health and local SQLite. Host load was
2–3 on sixteen cores with about 98 GB available RAM. Earlier concurrent native
checks at `6c4ad0710`, under load 25.87, placed all nine tabs within
1,206–2,601 ms. These observations meet the revised target in the measured
cases; changing shared-host contention prevents a controlled speedup claim or
a universal latency guarantee. Hosted fixtures used warmed discovery and login,
so their numbers do not establish cold native-provider or Internet latency.

Held-response browser checks cover independent bundle arrival, source/principal
isolation, less than 2 px control movement, and sequential typing below 100 ms.
The final focused transport/startup run passed thirty cases. The broad browser
run passed 392, skipped ten and failed ten; two obsolete older-server fixtures
were corrected and passed focused reruns. Eight remaining failures are tracked
under [artifact viewer readiness](../gaps/artifact-viewer-edit-mode-readiness.md)
and [instruction/App browser checks](../gaps/e2e-local-instructions-and-project-app-failures.md).
The full browser suite is not green. Final quick checks passed without warnings.
All isolated processes were removed. The live backend was not restarted for
these measurements; applying backend changes requires its normal restart.

## Continuous-observer model

Design session discovery as though one YA server remains alive and watches the
installation continuously, with brief restart intervals. This is a consistency
model, not a promise of process uptime: durable catalog state and bounded boot
reconciliation let a replacement server resume observation without making the
first client request rediscover the corpus.

The server owns a compact global catalog of every session it knows. Broad
client list snapshots may continue to contain many or all compact rows needed
by their surfaces; viewport interest does not make the browser the only copy of
a session and does not require the server to mirror pixel scroll coordinates.
Interest changes freshness priority and permitted derivation cost. It does not
define whether the session exists.

Make a continuing effort to keep the catalog fresh:

- provider/runtime events and exact YA ownership update live rows immediately;
- eligible provider file events update or invalidate the touched row;
- one bounded same-user process inventory at boot, followed by one
  process-wide periodic inventory when needed, detects external harness roots;
- background reconciliation repairs events missed during downtime or watcher
  uncertainty; and
- client interest promotes exact rows and projections for prompt refresh.

With default external-session discovery enabled (`YEP_EXTERNAL_SESSIONS` not
`"false"`), all supported provider catalog families are eligible automatically
so fresh installations and users running provider CLIs outside YA discover
existing sessions without first launching a session through YA or patching
`install.json`. When `YEP_EXTERNAL_SESSIONS=false` (such as the isolated
Android host), provider storage observation stays restricted to
install-eligible families recorded in `install.json` (excluding `copilot`).
The setting gates the catalog's adapters and the native watchers;
`ProjectScanner` still inspects the configured Claude and Codex roots, so
projects known only from those can be listed without their sessions.
Runtime aliases that share one native store collapse to one durable catalog
family. Migration uses existing YA session metadata only and performs no native
store probe. A durable completion marker makes that metadata pass a one-time
migration rather than restart work. A newly successful provider boundary
persists the actual session provider and catalog family before Supervisor
registration; persistence failure aborts that process instead of reporting an
untracked success. Repeated writes of an unchanged provider or catalog family
are no-ops.

Native file watchers use the same gate. The listener binds before eligible
watcher activation is queued, absent native directories start no watcher (one
created after startup is picked up after a restart, a YA launch of that
provider, or a later full discovery), ineligible families (when external
discovery is disabled) receive no directory existence check, and families with
no file-watcher adapter receive no probe. The one registry staggers eligible
watcher attachment after listener readiness and owns shutdown teardown. Each
attached watcher takes its initial file-mtime-and-size baseline asynchronously;
changes observed during that baseline win over the baseline snapshot, and a
fallback rescan requested during the build runs once after publication. Direct
callbacks and rescans compare the same `(mtime, size)` fingerprint. A size
change with a fixed `mtime` is a modify; only an identical pair is a duplicate.
This is required on Windows, where an append-only writer may hold a handle open
while the last-write timestamp stays unchanged.

A changed path publishes once its events pause for the watcher's debounce
(200 ms for provider stores). A path that never pauses publishes at least once
a second, and its last write always publishes. A path with nothing pending
owns no timer. A fallback rescan is likewise requested at most five seconds
after the first unnamed event, however many follow.

On macOS, adding or removing one main-loop directory watch can drop writes
still in flight to the others. Each surviving provider watcher then runs one
fallback rescan, so a lost write is published without waiting for the file's
next one. Nearby changes, such as staggered startup attachment, share a rescan.

A disappeared path (`ENOENT` or `ENOTDIR`) or an unexpected native watcher
close ends the observation epoch. Diagnostics report the failure and whether
recovery is queued or the circuit is open. Recovery reattaches directory and
metadata watches with up to five exponentially delayed attempts. An attachment
that lasts at least 30 seconds restores the full retry allowance. Resource,
permission, watch-budget and unclassified errors open the circuit immediately.
After reattachment, a gap scan compares file fingerprints and emits file changes
for additions, modifications and removals before the new epoch certifies
coverage. Shutdown cancels pending recovery.

Fallback and periodic tree rescans use asynchronous directory reads and stat
files in bounded batches. One rescan runs per watcher; overlapping requests
coalesce into one trailing fallback pass. Exact file events observed during a
scan own their paths, so a completed snapshot cannot overwrite newer state.
Focused session targets in the same directory share one native watch while
retaining per-target polling and trailing validation. Removing the final target
closes that native watch, and an asynchronous file-resolution result arriving
after the final unsubscribe must not recreate it. On macOS, focused-only
directories use one worker for native attachment and teardown. The final
lease immediately stops delivery; native registration holds its budget slot
until close is confirmed. An attachment-ready hint rechecks live target files,
and viewer polling covers delayed or failed attachment. Synchronous directory
consumers retain their attach-before-read guarantee when sharing the same path.
The idle sweep retires the empty, unreferenced worker. Stored Claude/Codex/OpenCode/Pi
identities resolve the exact native root/id before legacy watch discovery;
unbound or missing bound sources do not probe same-string ambient files.
Subscription/event ids and effective project remain public YA facts, while
event paths name the real native file. Final unsubscribe also aborts pending
stored-source resolution before it can acquire reader work; shutdown closes
the same interest owner. OpenCode DB targets include the same-directory WAL;
constant-size source snapshots include device/inode/mtime/ctime/size and WAL
presence. Watch events are possible-history-change evidence, never session
liveness or install-wide catalogue rebuild requests. One target watches at most
three additional files in the same directory, and all companions share the
existing reference-counted directory watch. Other native-family observation
remains pending.

Cache publication follows the same ordering rule as watcher reconciliation.
One mutable discovery or summary index scope has one process-local cold-load
owner, and scans acknowledge only the invalidation revision they observed at
start. A file event that arrives during a scan or summary parse remains pending
even if the older request returns a coherent pre-event result. Derived disk
snapshots publish through serialized atomic replacement.

Staleness is nevertheless an allowed state. An old, offscreen, unowned session
may remain at its last durable compact observation until a file/process event,
bounded reconciliation, hover, viewport promotion, or click makes it relevant.
Staleness must be represented by observation/source versions, not hidden by a
fresh HTTP response timestamp.

## One catalog, several fidelity levels

The global catalog stores bounded facts needed for collection membership and
cheap rendering: identity, provider/project mapping, title, recency, metadata,
ownership/liveness hints, and explicitly typed optional projections. It is not
a process-wide transcript store.

Use a disk/RAM hierarchy:

- YA app-data storage holds the durable compact catalog: the
  `session_catalog` tables of `discovery.sqlite`
  ([plan 189](../docs/tactical/189-session-catalog-in-sqlite.md) step 3),
  with the epoch, generation and tombstone horizon in `catalog_state` and
  store coverage in `catalog_sources`. A publication diffs the scanned rows
  against the published ones by row hash and writes only changed rows and
  tombstones, in one transaction that advances the generation; a scan that
  changes nothing writes nothing and advances nothing. A row's key is
  `(family, store, native id)`, so a session whose project changed is
  updated in place, never deleted and re-added. The `session-catalog/`
  files earlier versions wrote are imported once, keeping their epoch and
  generation, and then deleted;
- RAM holds the current generation's parsed rows (exactly one generation,
  loaded from the tables at startup and replaced at publication by the rows
  it wrote; about the size of the row JSON, and two generations while one
  is being built), each project's rows grouped on first project read,
  query memberships/counts, current indexes, in-flight work, and live/interest
  state under byte and age budgets;
- bounded head/tail projections may be retained with the exact provider source
  version that established them; and
- complete transcript summaries and parsed messages stay in their dedicated
  byte-bounded caches or explicit session-detail path.

A compact collection request must never become permission to populate every
complete-summary field. Absence from an incomplete or unreconciled shard is
unknown, not authoritative nonexistence.

A row's fidelity states what the adapter actually observed, not what its family
could in principle supply. `head` means the provider keeps its own title where
the scan already looks — Grok's `summary.json`, OpenCode's session row.
`identity` means id and times only, which is where pi stays: it has no native
summary, and a title would mean parsing a transcript, which belongs to explicit
per-session work. An adapter must not promote its own rows by doing that parse.

## What a catalog adapter owes the coordinator

An adapter enumerates one native store for the whole install; the coordinator
owns grouping, sharding, and persistence. Three rules keep families joinable:

- **Project membership is a canonical host path**, never the provider's own
  encoding of one. Grok percent-encodes a cwd into a directory name, pi flattens
  separators (lossy, so the path comes from each transcript header's `cwd`), and
  OpenCode hides the worktree behind an opaque project id. Only the decoded path
  joins rows across families, so adapters derive `projectId`/`projectIdentityKey`
  through the shared helper rather than each inventing a key.
- **`sourceVersion` is exact provider identity**, moving on every append,
  truncation, or replacement — a file's mtime and size, or the store's own
  updated timestamp. It is what a retained projection of that row stays valid
  for; a coarser value silently serves stale derived work.
- **A reused row must also be current in format.** An adapter that answers an
  unchanged source from its retained row (the Claude/Codex file
  adapter does) records the version of the projection that built it in
  `rowFormat`, and reuses a row only at its current format. When the facts a
  row stores change — the whole title, the summary's creation time — bumping
  that format makes each persisted row from an older build read once more on
  the next reconciliation, while `sourceVersion` stays the file's identity.
- **Native addresses stay native inside the catalogue.** File row format 3
  records `nativeStorageScope` when the reader supplies explicit native evidence,
  including the actual private root behind a merged reader. It does not change
  the adapter/store/native-id key or physical file location. Public collection
  and access projections use the profile identity owner to adopt Claude/Codex
  rows in one transaction and return an already bound YA id/launch variant.
  Existing bindings are found with one indexed read per provider store for
  just the projected ids, and only rows without a consistent binding enter that
  transaction; nothing is retained between projections.
  Old rows without that evidence are reread at the new format; they are not
  adopted by guessing a merged root. Other native families retain their existing
  projection until their scoped reader/adoption migration is qualified.
- **Recency may use a narrower provider/platform activity clock.** Plain Codex
  rollouts on Windows use the later of file modification and change time,
  because Windows can defer the last-write timestamp until Codex closes its
  session-long append handle. Other platforms and immutable compressed Codex
  rollouts keep modification time. This activity clock orders compact rows;
  it does not replace `(mtime, size)` as exact content/source identity.
- **Recent mode is a filter on rows, not a cache key.** It is applied before the
  adapter opens anything, so a store outside the window costs no read, and the
  same store scanned in complete mode yields a superset. A later complete pass
  therefore repairs whatever a recent pass skipped, and no range generation
  accumulates per store.

A never-created store is not an error: the adapter reports zero rows, because
eligibility — not directory existence — decides whether a family is scanned at
all.

## Freshness priorities

Scheduling uses these priorities while preserving bounded global progress:

1. **Explicit detail.** A clicked/open session and its live turn receive the
   exact detail work their surface requires.
2. **Live ownership.** YA-owned and exactly recognized external harness
   sessions keep current liveness and compact tail facts without waiting for a
   browser.
3. **Visible interest.** Visible list windows and a specifically requested
   hovercard receive prompt row/projection refresh. Hover opens immediately
   from compact state and fills reserved detail in place.
4. **Global baseline.** Inbox membership, navigation counts, recent/changed
   rows, and uncertain watcher shards reconcile asynchronously so they tend
   toward fresh even without a foreground reader.
5. **Cold history.** Old, offscreen, unowned rows remain durable and may be
   stale until targeted evidence or interest promotes them.

Client interest is a short-lived lease keyed by source plus stable session or
query/window identity. It is debounced and uses overscan/hysteresis rather than
reporting every scroll event. Disconnect, source switch, or TTL expiry releases
it. The server unions identical leases from tabs and devices, so twenty viewers
raise priority once rather than creating twenty refresh loops. Pointer-velocity
and adjacency prefetch remain optional optimizations justified by measured
hover latency, not baseline corpus work.

## Polling and subscription policy

Prefer source events when they are reliable. Polling is appropriate when the
source has no dependable event stream only if it has one process-wide owner,
fixed/bounded cost per pass, explicit cadence and teardown, and changed-result
targeting.

External-session file activity updates ownership promptly. Complete summary
derivation remains lower-priority batched work: equal session keys coalesce for
300 ms, at most five summaries run concurrently, and results publish only
changed fields. Maintenance diagnostics for that batch processor are fixed-cost
snapshots with cumulative queue/outcome counters and the latest 16 timing
events. Scheduling changes require mutation-time foreground evidence; a
headless polling wake-up correlated with a summary event is not such evidence.

A same-user operating-system process inventory satisfies that shape: its cost
is bounded by the host process table, it can be diffed against the prior
snapshot, and only changed recognized harness roots need catalog work. It is a
reasonable backstop for reliable external-session indication.

A periodic sweep of every provider transcript does not satisfy it. No external
or YA-owned process, file event, client interest, or changed source version
means an old session log is not reparsed merely because a timer fired. Provider
catalog enumeration may refresh bounded native metadata, but it must not use
that name/mtime inventory as a reason to parse unchanged cold transcripts.

## Generations and coherent projections

Every durable catalog lineage has a random `catalogEpoch` and a monotonic
`catalogGeneration`. Resetting/rebuilding incompatible catalog state changes
the epoch; restart over valid persisted state preserves it. Durable state is a
cache and must never keep the server from starting: a missing `catalog_state`
starts a lineage at a fresh epoch and generation 0, and so does a stored row
that can no longer be reassembled, or legacy catalog files proven damaged;
reconciliation refills it. Reads are served from memory, so nothing after
startup ends a lineage. A failed publication writes nothing, leaves the
published generation and memory unchanged, and is retried by the next
refresh. Each accepted row, membership and count identifies the catalog
generation from which it was derived.

The generation advances only when a row or the store coverage changed. Each
changed row carries the generation it changed in (`changed_gen`) and a
removed row stays as a tombstone with its generation, so "changes since
generation N" is one indexed query. Tombstones older than 10,000
generations are purged in steps, and `tombstone_horizon` names the oldest
generation from which every deletion is still known; a reader further behind
reads in full.

Server consumers follow publications through that log rather than walking
every row (plan 189 step 4): `readChanges(since)` returns the live rows written
and the keys removed after a reader's token, or every row (`full`) without a
token, for another epoch, behind the tombstone horizon, or behind a generation
stored whole over tables that had moved. Change readers keep their token in
memory, so each starts a process with one full read. The issue indexer, the
project view and speech-vocabulary learning read this way; the project view
folds only the projects its changed rows touch.

Unfiltered, starred, project/search, Inbox, queue-title, hover, and stats
projections read one accepted generation plus ordered overlay deltas. A client
may ask conditionally from its known `(catalogEpoch, catalogGeneration)` and
receive no-change, bounded deltas, or a replacement snapshot. A partial build
never replaces the last complete accepted generation, and a response cannot
mix an absence from a newer incomplete shard into an otherwise older complete
snapshot.

Clients do not ask conditionally yet (plan 189 step 8). When they do, a
client generation behind the tombstone horizon, or from another epoch,
receives a compact replacement snapshot; the server does not preserve an
unbounded history merely to satisfy a very old browser cache. An unrelated
row change may advance the global generation without changing a given query
membership, in which case conditional reconciliation advances the token with
no replacement rows.

### The session-collection generation is a different clock

`GET /api/sessions` has its own revision, in
`packages/server/src/sessions/sessionCollectionGeneration.ts`, and it is
deliberately not the catalog's. The catalog generation covers *rows*; the
global list also renders session metadata, notification read state, supervisor
ownership, external-process tracking, and workstream membership, none of which
the catalog owns. Answering a conditional read from a rows-only clock would
serve a stale star, unread badge, or ownership state while reporting no change
— an error a conditional response makes invisible, which is why the collection
clock advances on any bus event not proven unable to change a rendered row.

The conditional read only helps a client that already holds a generation, so
the collection walk is also single-flighted by `(query, generation)` through
`SourceVersionedSingleFlight`. That covers the cold herd — twenty tabs
reconnecting at once, none holding a token. Older clients that send no token
also share the retained walk.

`GET /api/inbox` shares that clock for its own walk, which is the same
enumeration over every project. It has no conditional read — that would need
its own gate — so the herd fix is the whole of it there. Inbox retains only the
*walk*: its tiers are wall-clock windows, so tier membership is recomputed per
request. A response whose shape depends on time, or on state the deny-list does
not cover, cannot be retained against this generation.

The client that sends the token is `useGlobalSessionsFeed`, and it does so only
on automatic revalidation. What makes that safe alongside the local patching
this feed does from `session-created` and `session-metadata-changed` is that
those same events advance the collection generation, so a patched client is
told `changed` on its next conditional read and re-reads the rows it guessed
at. A deny-list clock is what buys that: an event nobody thought about still
advances the generation, so the guess is still corrected.

It is also deliberately coarse where the catalog's is a vector: the unfiltered
global list genuinely depends on every project, so a single counter is the
right shape for it. A `project=`-filtered read is the case a vector component
would serve, and it waits for measurement rather than being added
speculatively. Wire contract and the caller's obligations:
[`server-capabilities.md`](server-capabilities.md) § Session-catalog gate.

The global generation orders server catalog publication; it does not replace
field fidelity or provider source versions. A newer compact title observation
still cannot masquerade as a complete transcript summary, and a pending-tool
tail fact is valid only for the file/database version that established it.

## Herd avoidance

All expensive refresh and derivation paths use server-side single-flight
ownership. A work key includes the catalog epoch, session or projection key,
required fidelity, and observed source version. The first caller admits one
asynchronous computation; later requests, events, tabs, devices, and background
reconciliation join it.

Admission and publication take only short state locks. Filesystem/provider work
runs outside the lock. Completion publishes once only if its source version is
still current; otherwise it is discarded or schedules the newest exact work.
Failure clears the in-flight owner, preserves last-known data, and applies one
bounded retry/backoff policy rather than allowing each waiter to retry.

Global concurrency and byte budgets prioritize live/visible work over cold
repair and yield between main-thread units. A slow provider shard cannot make
unrelated catalog reads wait behind one serialized request/transport queue.

### What a cold restart costs on the complete-request path

Each collection route has its own retention, so two routes reading the same
cold store could plausibly parse every transcript twice. They do not:
`SessionIndexService.getSessionsWithCache` joins in flight per
`(sessionDir, project, options)` and its index answers the second read, so a
fresh browser's opening burst across `GET /api/sessions` and `GET /api/inbox`
parses each transcript exactly once, and a second burst parses nothing. A
filtered read enumerates only the requested project's storage.
`test/routes/cold-start-collection-reads.test.ts` pins all three against the
real service over a real store with no persisted index, which is the actual
cold state rather than a stub of it.

That bounds the restart cost to one parse per transcript, not one per route
per transcript — and names what is left. Removing that remaining parse is what
the durable catalog is for, and it has no production caller, so a restart still
costs the routes a first read of every project.

### Stored rows of a removed provider

Point updates rescan only stores an adapter owns, so rows of a provider family
YA no longer reads would otherwise stay published for good. Loading the stored
catalog deletes those rows and their source entries once, as an ordinary
published change, and keeps every other family's rows without a rescan. See
[removed providers](provider-abstraction.md#records-of-a-removed-provider).

## Client and browser reuse

Within one tab, retained client queries have one `(sourceKey, queryKey)`
acquisition/revalidation owner. Component count must not multiply event
subscriptions, timers, invalidations, or requests. Query responses retain the
server catalog epoch/generation so later consumers can reuse accepted state or
conditionally reconcile it.

The local New Session entry primes project and recent collections while route
modules load, alongside settings. These reads use the same source-bound query
definitions as the mounted hooks, including version/preference selection,
generation fencing and snapshot publication. Pending and completed reads are
shared even for an empty complete collection. This moves acquisition before
form mounting; it adds no second cache and does not bypass server filtering or
the confirmed-identity requirement for browser project snapshots.

Once project and visit facts determine New Session's initial project, the form
renders that selection immediately; replacing the URL with its `projectId`
is subsequent bookkeeping, not a display dependency. An explicit query project
or detached selection takes precedence. Stored recent preference, visit order
and complete-list fallback keep their existing priority, and an incomplete
collection cannot disprove an undiscovered preference. Cached choices retain
the confirmation restrictions below.

Browser persistence is an optional accelerator, never a correctness
precondition. A source/auth-scoped, schema-versioned compact snapshot may live
in IndexedDB; a small `localStorage`/`BroadcastChannel` notice may advertise the
newest stored generation to sibling tabs. Where supported, Web Locks or a short
lease may elect one same-origin acquisition owner. Unsupported, private,
evicted, or crashed browser storage falls back to ordinary server requests.

Persist no provider transcript, credentials, pending tool arguments, or
unbounded catalog in this layer. Enforce byte/age eviction and revalidate any
restored snapshot against the server epoch/generation. Cross-tab coordination
does not remove server-side single-flight: different browsers/devices and lease
failover can still request the same work concurrently.

### New Session project display snapshot

New Session restores project names, paths, code names and ownership labels
from a schema-versioned `localStorage` snapshot, with recent project IDs for
ordering. The key includes the source and confirmed acting username (null for
the superuser). Identity must first resolve through the current server's
settings or `/users/me`; a remembered draft owner is not sufficient. Limited
users' restored rows are filtered through their current project and directory
grants. No transcript, caption body, live count or launch permission is cached.

The snapshot holds at most 256 projects and 256 KiB of UTF-16 storage, expires
after 24 hours, and prioritizes the selected project and recent project IDs
when bounding rows. Oversize
and expired entries are removed. Storage failure falls back to server reads.
The shared sidebar maintains accepted complete project rows in open tabs;
New Session also records accepted recent-project ordering. A storage event
refreshes another tab's display overlay, without starting another request.
Project-list consumers subscribe to project state alone, so unrelated session
activity cannot retrigger project rendering and persistence.

Restored rows remain outside the live summary store: they do not satisfy query
coverage, freshness or completeness. Partial collections preserve undiscovered
display choices; a complete collection replaces them, including an empty
collection. A selected cached row can remain visible while its detail request
is pending, but cannot hide a later server rejection. The form labels a cached
selection “Refreshing project…” and permits typing while withholding Start
and Queue until a current collection or detail response confirms the row.
Server authorization remains authoritative.
These client-only display semantics also work with older complete-list APIs;
they introduce no route or capability requirement.

An explicit `session-metadata-changed` project transition and a full session
snapshot are authoritative for a known row's working-project membership.
`session-created`, `session-status-changed`, and `process-state-changed` may
seed a project on a row that does not have one yet, but their process launch
project cannot move a known row back after reclassification. Sidebar project
copy resolves the current project name from the project collection by that
authoritative id, so an older name carried by the session row cannot leave a
relocated session visibly grouped under its former project.

## Tests that should fail on contract regressions

- Twenty simultaneous clients requesting one stale projection cause one
  provider/filesystem computation and one catalog publication.
- Unfiltered and starred list requests from several tabs reuse one catalog
  generation and start no provider corpus scans.
- An old offscreen session with unchanged source version performs no periodic
  transcript read; hover or click promotes only that session.
- An unresolved open-session watch uses exact catalog location repair and does
  not enumerate every provider session in its project on a fixed retry loop.
- A process inventory detects a newly launched external harness without
  sweeping unrelated session logs or manufacturing a session-id join.
- Server restart serves the last durable generation, then repairs changed or
  uncertain shards asynchronously without blocking the first list response.
- A fresh install with default external-session discovery enabled discovers
  pre-existing supported provider sessions in retained collections even after
  empty metadata migration leaves `install.json`'s `catalogFamilies` empty;
  when `YEP_EXTERNAL_SESSIONS=false`, never-used families remain excluded and
  receive zero directory probes or watcher starts. Eligible watcher attachment
  and baseline work begin only after the server listener is ready.
- A fresh install with a healthy Claude store and an unreadable optional store
  lists the Claude sessions with a `refreshError`. After an upgrade, that
  store's saved rows survive a full pass that cannot read it, beside sessions
  added since.
- Missing-filename and periodic rescans never recurse synchronously, overlapping
  rescans produce at most one trailing pass, and a stop during a scan publishes
  neither events nor completed-scan metrics.
- Two focused sessions stored in one directory own one native directory watch;
  removing both subscriptions ends delivery immediately. On macOS the worker
  confirms native close before the slot is reusable. Resolution after the final
  unsubscribe cannot reattach a watch.
- A late computation for an obsolete source version cannot overwrite a newer
  row or mark the newer generation fresh.
- Moving an active session from project A to B updates its sidebar project
  immediately, and a later lifecycle event carrying launch project A cannot
  move it back.
- A scan that changes nothing advances no generation and writes no row; one
  changed session writes one row (`SessionCatalogService.test.ts`).
- A `q` naming a word only the initial prompt carries returns that session in
  retained mode, and the retained and complete modes return the same rows for
  one query.
- One adapter pass over a provider-global store yields the same rows every
  per-project reader would, grouped by canonical host path, without the store
  being walked once per project.
- A row whose provider directory name encodes a path is still keyed by the
  decoded canonical path, so two families in one project land in one project.
- A recent-mode pass skips a stale entry before reading it, and a later
  complete pass over the same store still produces that entry.
- Stored rows that cannot be reassembled, or damaged legacy catalog files,
  start a new epoch and still serve requests, rather than failing
  initialization; the first ordinary read rebuilds by full discovery.
- The legacy `session-catalog/` generation is imported with its epoch and
  generation and the folder deleted only once the tables hold that
  generation or a later one, or the files are proven damaged; any other read
  error keeps it and fails the start, to be retried. Shard records are delimited
  by LF, so titles with U+2028 or U+2029 retain their original text on import.
- Loss/eviction of browser persistence changes only cold-fetch cost, not visible
  correctness or the ability to reconnect.


## Accepted session point lookups

Collection consumers may restore one project's accepted catalog rows without
starting reconciliation, summary enrichment or native history loading. They
read the published generation's rows from memory, grouped by project once per
generation. Point lookups neither adopt identities nor start provider
discovery; a row absent from the published generation leaves the title
unknown, and normal collection reconciliation owns recovery. A known public identity requires its exact family, original scope
and native ID, and validates any working-project assignment. Unbound legacy
lookups require unique project/provider membership and honor pending native
allocation quarantine; same-string rows in other stores cannot stand in for a
known binding. Missing or ambiguous facts remain unknown, not authority to
invoke another reader. Project Queue uses this path for target and named
blocker titles, preserving custom-title precedence and nullable unknown titles.

## SQL catalog ownership and partial publication

SQLite owns accepted native rows, live row counts and provider store coverage.
Startup reads the generation descriptor/coverage without decoding all native
rows. Point, changed-file and project reads use indexed SQL predicates. Explicit
complete reads remain available to discovery and consumers requiring a full
replacement; they do not expand the retained parsed cache.

A scoped publication distinguishes a complete scan of named stores from a delta
with explicit removed native keys. Unnamed stores and their coverage survive.
Only changed rows/deletions advance a generation, in one transaction with the
row count. A failed scan/write keeps the prior generation. Existing source
version guards reject stale optional enrichment. New Claude files may join a
store only when its direct-file rows agree on one canonical project; ambiguous,
empty or unrecognized stores conservatively rediscover. A new plain Codex
rollout can join an existing Codex project when its canonical root, header,
thread key, reader location and visible project election agree. Its date
directory supplies no project identity. Replacement, competing rollouts and
uncertain membership retain discovery. A Codex subagent's rollout, plain or
compressed, and any file below a Claude store's own sessions are never
catalogued, so their writes change no row and start no discovery. A subagent's
rollout still competes for its thread: with a published row, a known root
rollout, or another new rollout of that thread, in any order, it goes to
discovery. [Qualification](../docs/research/190-mixed-provider-navigation-audit.md#bounded-acceptance-of-a-new-codex-rollout)

Known changed files do not read/yield unchanged native rows. The optional Codex
question pass inspects changed rows; unarchiving explicitly reconsiders that
session. Initial discovery inspects unresolved Codex rows. Creation confirmation
and internally observed activity use native-ID lookups rather than full reads.
Native project views hydrate SQL aggregates and retain only project-sized
results. Aggregation still visits eligible native rows in SQL; it is not a
constant-cost per-project rollup guarantee.

Accepted source precedence is family/store order with stable SQL insertion order
within a store. This remains stable on restart, including duplicate aliases.
