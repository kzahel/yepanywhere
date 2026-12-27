# Durable session relationships

Status: durable writers, bounded acquisition and operator presentation implemented;
[plan 176](../docs/tactical/176-durable-session-relationships.md) tracks delivery
and qualification. This document owns the design; completed runtime slices are
recorded in that plan. The public wire contract and its bounded compatibility
check are specified below; unsupported native evidence remains unknown.
This direction replaces a Codex-only child-cache proposal with one
provider-neutral relationship read model. It does not select a new scheduler,
delegation framework, authorization system, or transcript store.

Related owners:

- [Provider children](provider-child-sessions.md): native handles and existing UI.
- [Session identity](session-identity.md) and [plan 171](../docs/tactical/171-durable-session-identity-and-creation.md): public/native binding and common admission.
- [HTTP API v0](http-api-v0.md): trusted creator, receipts, peer filtering and retry semantics.
- [Creation provenance](session-creation-provenance.md): descriptive web/desktop/API source.
- [Principals and grants](principals-and-grants.md): identity, proof and authority are separate.
- [Provider session tree](provider-session-tree.md): branches *within* a transcript.
- [Nested harness launch](nested-harness-launch.md) and its [reverse-link gap](../gaps/nested-harness-session-not-linked-to-launcher.md).

## Problem and selected boundaries

Retained provider adapters wait for fresh child discovery before returning
messages. A compact-tail bound cannot bound that independent work. The former
Codex process-local projection also lost facts on restart and could consult the
broader listing to find a selected parent. Claude, Codex, Grok and OpenCode application reads now use the
durable nonblocking path below; plan 176 tracks the remaining adapters.

Meanwhile, durable relationships already have several owners:

- `ApiReceiptStore.relationships` reads the current server process's creation
  and initiated-command receipts, which are not persisted. The v0 route answers
  who initiated an API operation in this process.
- Common creation admission saves intent, source, ownership and copy context
  before native effects. `CreationCopySnapshot.kind` distinguishes fork/clone.
- Metadata distinguishes `/btw` parenting from `forkedFromSessionId`.
- Provider readers discover separately executed native children.
- Scoped live Claude shell launches have a durable command-evidence producer.
  Explicit POSIX destination-profile commands also support current owned Codex
  frames; parent identity and target namespace remain independent, while older
  workers and implicit cross-family inheritance stay unknown. Already acquired
  admitted, known never-confined history can supply bounded historical evidence.
  New Claude copies additionally require a durable provider-owned copied-row
  fence; legacy or missing fences stay unknown. Session Info now presents
  accepted local reverse links. Automatic unseen-corpus acquisition remains
  unqualified.

The shared design must coordinate these owners, not create another competing
creator, receipt or identity store. Native persistence and receipts remain
authoritative for their own facts. A durable SQL relationship store supplies
one application query service above them. YA-authored relationship facts commit
through their existing admission/operation owner; provider-derived projections
retain their source evidence and can reconcile from available native records.
The whole store must not be treated as a disposable cache: old source files may
no longer exist. All relationship consumers eventually use that service;
provider-specific in-memory child caches cease being independent read owners.

The existing v0 feature gate must not become a prerequisite for core mobile/web
provider-child navigation. V0 and the ordinary app API are adapters over the
same application service, with their own authorization and compatibility rules.

## Resources and relationship meaning

Use typed, directed relationships rather than one overloaded parent field.
Direction follows the predicate below; incoming and outgoing queries are indexed.
One session may participate in several relationship types and have several
initiators over time. There is no universal single-parent tree.

| Predicate | From → to | Evidence and meaning |
| --- | --- | --- |
| `created_session` | initiating YA session → created YA session | Trusted API/session creation evidence. Does not imply provider-child ownership. |
| `provider_child` | native parent → native child | Provider-owned delegation evidence, including the launching tool call when known. |
| `forked_from` | new YA session → source session | Explicit native/YA fork operation, with the source boundary when available. |
| `cloned_from` | new YA session → source session | Explicit clone operation. Legacy `forkedFromSessionId` alone cannot prove fork versus clone. |
| `derived_from` | derived session → source session | Known legacy copy lineage whose exact fork/clone operation is unknown. Preserve that uncertainty until stronger evidence exists. |
| `aside_of` | YA aside → YA Mother session | Existing `/btw` semantics. It may coexist with a fork/copy relationship. |
| `continued_from` | successor → earlier session | An explicitly recorded retained handoff/successor operation; never inferred from similar titles. |
| `launched_harness` | launching session → named harness session | Bounded shell-command evidence. Resuming an existing session does not prove its creation. |

The initial registry is explicit and versioned. Future types can add semantics
without adding another `parentX` column or rewriting every provider adapter.
Unknown types must remain non-authoritative and must not acquire UI parenting,
execution, or access-control behavior by accident.

Sending a message, steering, interruption and other initiated commands stay in
the existing receipt/audit history. A send to an existing session is not a
`created_session` edge. The v0 relationship view can present that history beside
structural relationships without duplicating all commands into graph rows.

An operator or peer principal is not fabricated into a session endpoint when
the trusted source session is unknown. Its creator attribution remains visible
through the receipt. `creationProvenance.surface` is descriptive client input;
it cannot establish an authenticated creator edge.

### Reuse public/native identity

Two internal resource references are necessary:

- YA session: owning public server id and canonical YA session id.
- Native session: owning server id, audited native storage family, exact
  canonical native storage scope, and native session id.

Launch provider and native storage family remain distinct. Claude variants and
Codex variants share namespaces only where the existing native binding contract
proves that they do. A storage scope is private local identity, never a path
accepted from a browser or sent to a peer.

Resolve these references through `SessionIdentityStore` and existing alias
owners; do not create a second identity registry. Adoption/binding makes native
evidence joinable to an existing public session without minting another public
id or rewriting its historical source evidence. Project moves do not change
relationship identity. Binding collisions remain conflicts rather than merges.

Provider children retain native handles beneath the canonical YA parent's
`/agents/:child` route. Recording an edge does not promote them into top-level
sessions or change project counts. A provider child can itself be a parent,
which the model must represent even when today's UI exposes only one level.
Native transcript nodes may anchor an edge's evidence or fork cutoff, but a
provider's intra-transcript branch tree remains its separate model.

## Persistence, source ownership and trust

Use the existing required profile SQLite database, prepared statements and
portable Node/Bun adapter. The logical storage has three responsibilities:

1. Typed edges with indexed source and destination resource keys. Identical
   endpoint ids in another server, native family or root cannot collide.
2. Evidence identifying the producer, source record/receipt and observation
   version. Replaying an observation is idempotent. Multiple observations can
   support one logical edge without erasing each other's evidence. Keep one
   row per distinct producer/source/record/edge, updating its last-observed
   version during fenced reconciliation, rather than retaining a new row for
   every unchanged re-observation. Superseded records retain their last known
   supporting version; this is structural history, not a version event log.
3. Per-source checkpoints with source identity, extractor version and durable
   progress through complete records. Store pending launch identifiers when a
   call and its result are separated; no fabricated child edge precedes a
   known destination.

This is a small relational index, not a graph database or arbitrary execution
event log. Titles/descriptions are bounded display metadata; full prompts,
transcripts, tool outputs, credentials and request objects do not belong here.
Current runtime status, current child activity and content availability are
separate observations, not mutable definitions of the historical relationship.

Evidence may refine an unknown subtype, but it must not silently overwrite a
conflicting native binding or another producer's relationship. Keep conflicting
observations inspectable and withhold an ambiguous resolved link. Superseding a
provider's current-membership observation affects only that producer/version;
it does not erase an independently recorded YA creation or API receipt fact.

| Producer | Source of truth | Publication rule |
| --- | --- | --- |
| YA creation, fork/clone, `/btw`, explicit successor | Existing common admission/copy owner and durable metadata | Record the known relationship in that owner's transaction when possible; publish only after commit. |
| Local v0 creation | Existing receipt plus authenticated launch identity | Materialize a creator edge when the durable destination is known. Preserve request/receipt/launch correlation and uncertain outcomes. |
| Incoming/outgoing peer creation | Existing immediate-peer receipts and source-side records | Preserve both server ids and the source-attested attribution level. Either end can remain unconfirmed; there is no cross-server transaction. |
| Provider child | Provider-native persistence and qualified live observations | Commit accepted facts and their checkpoint atomically. Re-stat/revalidate the source before publication. |
| Nested harness | Existing bounded command detector and exact source record | Keep it descriptive. A missing target id, unresolved project or quoted command produces no invented target. |

If source admission and projection cannot share one existing transaction, use
a source-owned durable reconciliation cursor/outbox. Do not add a second
launch journal or move provider effects into an index transaction. A failed
index projection never causes a provider command to be replayed. Existing
receipt capacity, retention, payload conflict and retry contracts stay owned
by the receipt store. The relationship index grants no extra idempotency window.

### Authoritative SQL writers

Common admission now records exact fork/clone and server-owned aside/successor
intent in its transaction with the permanent YA identity, saved operation and
metadata. Restart-by-fork can have both `forked_from` and `continued_from`;
neither predicate replaces the other. `/btw` records immutable aside intent at
copy admission only when the requested Mother is the authorized clone source.
Other caller pointers keep their existing descriptive metadata semantics and
cannot become immutable server-owned intent. The operation's typed copy intent determines
fork versus clone, including a provider implementation that uses native fork
for the existing clone endpoint. A known native cutoff remains an evidence
anchor. Descriptive provenance and limited-user ownership retain their existing
SQL owners and do not establish a session creator.

Legacy metadata imports explicit aside links and ambiguous copy links as
`derived_from`. A precise accepted copy prevents a later metadata save or
payload pruning from weakening it into an ambiguous relation. Metadata changes
reconcile only their own producer: explicitly clearing a lineage field retires
that producer's fact, while independent admitted intent remains. Deleting the
metadata row or losing content does not erase accepted historical lineage.
The metadata producer describes editable pointers, not authenticated source
session identity or server-owned creation intent. Reflexive or unrepresentable legacy
session references produce no graph fact and do not block unrelated metadata.

V0 materializes `created_session` when its trusted receipt has a known
destination, including common admission's exact server-owned receipt/input
correlation before the later receipt callback. The admission and graph commit
together. Receipts are process memory rather than SQL rows, so a later receipt
update commits its creator fact first and changes the receipt only after that
commit; a failed graph write leaves the receipt unchanged. The creator fact
outlives the receipt across restart. Notifications follow commit. Operator calls without a source session and sends
to existing sessions retain receipts without acquiring creator edges. Incoming
peer evidence preserves its source-attested trust and both server namespaces;
source-side intent gains a graph destination only after a correlated confirmed
peer result. Its local trust describes the authenticated source-side intent;
the remote target is a peer-reported outcome, not locally verified content.
An uncertain/pending operation without a known target does not
invent one. Once proved, creation remains known even if delivery later becomes
uncertain. Projection recovery neither changes that outcome nor dispatches work.

Existing SQL owners are reconciled once in finite primary-key pages of at most
100 rows per transaction, yielding between batches outside request context.
Each batch reads current source fields and commits its durable checkpoint in
the same synchronous transaction. New writes already participate in their
owner transaction, so a frozen per-table key frontier does not miss concurrent
admissions. Interruption resumes the saved frontier on restart; completion
ends the job. Reconciliation only adds or refreshes facts from rows it reads; a
missing source row retracts nothing. Its former receipts phase read the table
migration 39 dropped and is now empty, so creator facts recorded from those
receipts stay. A profile whose reconciliation had not finished that phase
before it reached migration 39, such as one upgrading directly from before
migration 26, gains no creator facts for those old receipts. Only relationship fields are selected, excluding prompts,
credential ids, peer proof payloads and native file paths. Historical local API
aliases resolve through the existing receipt owner, never against a peer's
session namespace. Required database connection ownership shares one lazy SQL
index across admission, receipts, peer outcomes and native acquisition.

A conflicting owner record or malformed authoritative source stops the batch,
retains its prior frontier and logs the failure. Reconciliation resumes after
source repair and restart; it never silently skips conflicting proof. Completion
belongs to this extractor version. A changed importer must version its producer
or explicitly rebuild progress. This is not a recurring detector for writes
by older binaries to a concurrently shared profile; downgrade does not add a
new reconciliation/replay guarantee.

This slice adds no public graph route, field, event or capability. Existing v0
relationship replies continue to report their authorized receipt/command
history. Generic authorized graph projection and the remaining legacy
consumers are separate follow-ups; the store itself is an internal interface.

Keep the evidence classes distinct: authenticated local launch, authenticated
immediate peer with source-attested session, provider-observed structural fact,
and descriptive command observation. Provider observation can authoritatively
describe native structure without granting the child any YA authority. A
caller-supplied session id never upgrades descriptive evidence to trusted proof.

Historical creation evidence does not disappear because a transcript file is
missing or a child is no longer active. Represent unavailable content,
superseded membership and explicitly retracted observations separately.
Truncation, replacement, rewind and deleted metadata trigger producer-specific
reconciliation; they must not erase unrelated v0 or YA-created edges. Preserve
source history when the producer's evidence supports it, and never interpret a
failed read as an authoritative empty set.

Indexed Claude detail supplies the same historical harness extractor with a
complete-source metadata projection in original parsed-row/content-block order.
It retains the eligibility flags, recognized scoped launch commands and result
success/error facts the extractor uses, excluding unrelated payload. Committed
row count, source identity/version and native copy witnesses remain required.
This prevents a bounded visible selection from silently suppressing historical
acquisition; it grants no new admission or authority. See the
[Claude reader contract](claude.md#transcript-acquisition-and-retention).

## Provider acquisition

Every adapter describes its source/version, enumeration semantics and accepted
progress. Providers are not forced through a JSONL byte-cursor interface.

| Provider/source | Existing evidence | Appropriate observation path |
| --- | --- | --- |
| Claude SDK family | Parent-scoped `subagents/agent-*` JSONL and metadata sidecars | Exact parent directory events and bounded sidecar reconciliation; retain native tool-call/type/depth facts. |
| Codex family | Each child rollout's own immediate-parent metadata; correlated native start records / older `spawn_agent` outputs enrich anchors | Reuse the shared scoped header catalog and its source invalidation. Persist structural observations without replaying the parent body. Optional tool-call enrichment must not gate a structural link. Never accept copied fork history without the child's own parent proof. |
| OpenCode | Native SQL `session.parent_id`, legacy file `parentID`, task parts | Bounded native row queries with logical DB/WAL versioning; task parts enrich launch anchors when available. A main-file mtime alone is insufficient. |
| Grok | Parent `subagents/*/meta.json` and child session records | Exact parent metadata directory observation; fork `parent_session_id` remains a different predicate. |
| Antigravity | Sibling `conversation_summaries.db` `parent_conversation_id`, `agent_name`, `nesting_depth` | Read-only bounded SQLite snapshot with logical DB/WAL versioning and companion watcher; running-child `.db`/`.db-wal` mtime overlay avoids SQL churn. Standalone 1.4.x stores without a summaries index remain unknown. |
| Pi | Explicit YA creation/fork evidence; native within-transcript parent links | Import proved session-to-session operations only. `parentId` entry links are not native child-session evidence. |
| Other retained/new providers | Shared YA/v0 creation evidence immediately; native structures only after audit | Omit unsupported native-child acquisition. Do not infer support from a related transport or provider name; preserve the legacy Gemini freeze. |

The adapter capability distinguishes observing relationships from controlling a
child, switching a branch or launching work. Adding a provider implementation
does not grant those operations or require the provider to implement them.

One process-wide coordinator coalesces work by exact source, requested
projection and source version. It uses existing file/provider observations and
explicit demand. No per-session polling timer or recurring full-corpus scan is
introduced. A cold large parent backfills in bounded resumable batches; detail
navigation does not synchronously acquire or await it. Bounded RAM caches can
evict without forgetting SQL facts/checkpoints. Durable checkpoints end at
complete records so a partial tail can be reread without persisting its body.

## Read and presentation contract

Session-detail messages must not await native relationship discovery, on a
first visit, a restart, a warm return, incremental catch-up or older pagination.
An exact SQL lookup may attach already-known children. Discovery continues
independently and only updates the applicable relationship projection.

Expose the distinction between unpublished/unknown, a known empty set,
partially indexed and caught-up-to-a-specific-source-version. A failed source
read can return last-known facts with an error/freshness indication; it cannot
publish a false empty list. New events or reads delivering relationship changes
must not reset the transcript, scroll position or composer.

The Codex integration uses the existing `session-metadata-changed` activity
event to invalidate the existing session metadata route. Metadata replies patch
only fields they actually contain; an omitted optional `providerChildren` does
not erase accepted children. Hold invalidations received during initial/warm
transcript loading until that load applies, coalesce in-flight reads with one
follow-up, and discard replies from retired routes/sources. Same-value replies
must converge without rebuilding the transcript. The event does not imply
that native discovery is complete or that messages need refetching. Only
structural changes publish durable facts and metadata events. Ordinary child
activity overlays timestamps from the already available native catalog, without
SQL writes or another global invalidation. A list-only first observation (also
after process restart or retired-reader replacement) registers finite background
acquisition within a 128-source capacity; background demand refuses eviction
when full, so large lists cannot evict a viewed parent or restart 128 catalog
observations on every refresh. Subsequent accepted registered reads do not
restart acquisition. Global enrichment follows pagination, retaining original
row order. Native file events reconcile configured aliases with canonical
storage scopes internally, including macOS `/var` and `/private/var`. Alias
resolution is bounded and tied to the watcher epoch; it runs on explicit
acquisition or real file events, without probing idle/ineligible stores. Both
lexical and canonical reader caches receive each invalidation once. A recovered
watcher epoch requires a new enumeration before complete publication; raw event
payloads remain unchanged. Qualified legacy Codex references batch their catalog/root lookup;
unmigrated providers keep their previous single-reader list path. Native changes
are coalesced per scope and changed child, then target proved current/previous
parents instead of every previously viewed session.

The qualified Codex navigation source covers native thread spawning. Explicit
review, compaction and internal/guardian delegates remain excluded until their
separate transcript formats and read-only navigation are qualified; a native
parent field alone does not expand this UI capability. Older `agent_type` aliases
remain valid display metadata. New clients retain old-server projections and
do not re-fetch metadata for field-bearing rename/star/archive events. Clients
released before this slice can show an unpublished parent without children until
reload when paired with a new server; they retain messages and existing child
routes. No extension-specific fallback is added.

The query service supports paginated incoming/outgoing edges and type filters,
plus bounded evidence references. No default transitive graph expansion or
whole-install materialization. Session status overlays and receipt outcomes
remain separate joins. Stable cursors/order and bounded page/query/cache work
must be exercised against large fan-out and concurrent source changes.

The internal `projectRelationshipBatch` adapter now centralizes endpoint and
evidence projection above the private index. A caller authorizes every query
anchor before SQL, resolves both endpoints through its existing identity/access
owner, and supplies an evidence allow-list separately. It can merge a canonical
YA resource and that identity owner's exact native binding without another
registry or additional prepared statements. Each finite batch selects at most
200 unique edges from at most two indexed anchor reads, with at most 20 active
evidence excerpts per edge. Both directions across two anchors execute at most
four list statements, read 804 raw rows and decode 400 edges before selecting
that batch, plus at most 200 evidence queries and caller-owned policy work.
These excerpts do not claim exhaustive proof history.

Provider-child projections use this adapter under their already authorized
exact-parent navigation scope. They additionally require one unambiguous
structural parent and provider-observed evidence, and preserve unknown versus
accepted empty. This grants neither access to another top-level session nor
access to creator receipts. Other adapters must supply their own existing
policy; endpoint access alone never authorizes receipt/proof visibility.

Navigation now batches this same provider-child policy over selected parents.
The store owns four lazy bulk statements: outgoing and incoming pages, evidence,
and checkpoints. Requests keep no durable result maps; 64 parents share an
outgoing read, each with its own 32-edge limit. Incoming ambiguity remains a
two-edge lookahead, evidence stays at the first 20 ordered active rows before
trust filtering, and checkpoints distinguish accepted-empty from unknown.
Legacy single-resource page/evidence shapes are also lazy (five fixed shapes),
so using the batch path does not allocate unused legacy reads. Disposal finalizes
only allocated statements and rejects later preparation, including via a held
bulk-reader reference. No statement ceiling is raised. See the
[navigation outcome](../docs/research/190-bounded-navigation-projection.md).

Batch scan progress is private control data, not a public pagination contract.
Its cursor may advance over withheld rows, so neither it nor a raw count or
inferred has-more bit may enter API replies. Progress is held in private class
fields, absent from JSON and object spreads. Raw edge ids hash private scoped
references and are also excluded from projected output; a hash is not path
redaction. A future API must establish
authorized-page lookahead/continuation before exposing pagination; a withheld
or bounded evidence result cannot establish known empty. No generic route,
client dependency or revised v0 resource is introduced by this internal adapter.

The internal authorized-page adapter now supplies visibility-filtered SQL
selection with bounded results and authorized lookahead. Its scoped source applies the existing
identity and working-project grant scope before LIMIT, so hidden projects do
not consume a page budget or expose their cardinality through continuation.
Creator edges retain a separate operator-authority switch; this does not grant
receipt access. Local bound identities and unique provider-observed native
children can participate; unresolved and remote endpoints stay with their
existing identity/receipt owners. A native child remains parent-scoped and
read-only rather than becoming an independent YA identity.

A page contains at most 100 projected relationships and issues a continuation
only after observing another visible relationship. Cursors use process-local
AES-256-GCM authenticated encryption over private position, exact resource/query
binding and server-established principal context. They expire after ten minutes
or API restart and grant no access; consumers start a fresh page on expiry.
Anchor authority is checked before SQL and after each batch yield. Retained
endpoint/evidence witnesses are rechecked before publishing, including the
lookahead row; an authority change discards the assembled page. No public
cursor, raw id, private scope, withheld count or scan frontier is exposed.

Each read selects at most 2,000 SQL-visible candidate edges in 200-edge batches.
This bounds returned candidates and JavaScript projection work, not SQL rows
examined or wall time. Each statement seeks the exact anchor/keyset range,
but may examine all hidden edges on that anchor before finding visible rows.
That cost is linear in examined anchor edges; no per-statement scan ceiling
or constant-time confidentiality is claimed, and latency weakly reflects
hidden cardinality. Unbound native children currently require a bound visible
immediate parent; an unbound child's own children need a separately qualified
parent-chain rule. Native storage scope equality is not assumed across that
edge: Claude's accepted child scope is its parent-owned subagents directory. A failure
to complete safe lookahead within that bound returns an unavailable outcome,
never partial data presented as known empty. Public adapters must use the
SQL-authorized source, not the private unfiltered index: the work bound is not
a substitute for filtering inaccessible projects before pagination. Their
factory accepts the nominal authorized-source type; the SQL scope and final
projection must derive from the same existing access owner. Cursor context
includes the resolved project/creator/server scope as well as the principal.
There is
one reused SQL statement per profile source, a fixed cursor key, no retained
session/page cache and no polling. Existing synchronous child projections do
not retain verification witnesses. The HTTP/v0 projection below applies this
internal adapter without exposing its private scan controls.

### Operator HTTP projection

The ordinary app exposes `GET /api/projects/:projectId/sessions/:sessionId/relationships`
independently of experimental v0 enablement. It reads accepted local SQL facts
without starting a provider, reading a transcript, adopting identities or
requesting discovery. Empty means no currently accepted matching SQL facts;
it does not certify a complete native inventory. Canonical YA anchors include
their exact existing native binding. Wrong-project, deleted and unknown anchors
return the same `404 session_not_found`. All responses are non-cacheable.
Ordinary API errors contain an `error` message string and a separate `code`;
v0 retains its existing `{error: {code, message}}` envelope.

This first provenance projection requires the existing superuser/operator
authority. Limited users retain their existing project-scoped session and child
views, and receive no new graph or proof access. Their eventual generic
projection must qualify SQL visibility against project grants, path grants,
creator access and revocation together; final browser filtering is insufficient.
Peer v0 views retain only their already-authorized creation receipt.

The query accepts `limit` (1–100, default 50), opaque `cursor`,
`direction` (`incoming`, `outgoing`, `both`) and a known relationship `type`.
Replies contain `relationships` and `nextCursor`. Invalid/expired cursors return
400 and require a fresh page; incomplete safe lookahead returns generic 503,
never partial or invented empty data. Concurrent insertions need a page-one
refresh; pages are keyset reads rather than snapshots.

Each edge carries a predicate, two allow-listed endpoints and at most twenty
proof summaries. A bound local endpoint is a canonical YA session reference with
server, project and provider. A cross-server `created_session` endpoint with
active `local-authenticated` or `peer-attested` evidence projects as a
`remote-session` reference carrying the remote `serverId` and `sessionId`, plus
optional locally known non-secret peer display metadata (`serverLabel`,
`serverHostname`, `serverIcon`, owner `relayUsername`) and remote `projectId`
when recorded on an outbound creation receipt. An unbound native child is a
read-only `provider-child` handle containing its canonical `parentSessionId`,
`childId`, project and provider. Only unique provider-observed children of a
bound local parent qualify. This does not promote native ids into YA session
URLs, grant cross-server access, or add independent child controls. Unknown
future predicates remain display-only. Proof summaries expose trust, observation
time and optional bounded title/type/tool/depth/source-time display metadata.
They omit private source keys/versions, native scopes, record keys, edge ids,
receipt/launch ids and copy boundaries. Unresolved non-creator endpoints remain
with their existing owners.

Actual native child specimens from the seven qualified launch variants also
pass this operator route in process, before and after SQL reopen. They retain a
canonical YA parent and a read-only native child handle with provider-observed
proof, never a promoted top-level child. The native-testing owner distinguishes
that projection proof from full-app launch/authentication and catalog adoption.

The public factory accepts only the nominal SQL-authorized source and fixes
both its SQL scope and cursor binding to the same local operator authority.
Deleted creation endpoints are filtered before LIMIT and rechecked at final
projection. The source owns one reused statement; API shutdown closes it.

The approved optional-feature corpus on 2026-11-06 is v0.11.0 (October 24) and
v0.10.2 (October 20). Neither tag has this route or projection. The named
`session-relationships` capability is version-implied from 0.11.1, with positive
advertisement on earlier source versions. Its source introduction is November
6; the temporary client support check expires February 4, 2027 under the
existing 90-day rule. Unsupported servers omit the new visualization without a
legacy loader. The Session Info consumer uses that support check below.

### Session Info and reverse navigation

The existing Session Info view shows recorded incoming and outgoing links at the
top of the pane on supported servers for a resolved superuser, so operator
reverse navigation is immediately visible without scrolling past long titles or
runtime metadata. It adds metadata inside that
deliberately opened view, with no new default-visible header control or provider
behavior. Opening the session, sidebar navigation, transcript rendering and
the model tab do not acquire the Session Info page. The
[composer rail and creator return link](provider-child-sessions.md#unified-composer-rail)
can independently acquire a bounded page filtered to creator relationships. Older servers and restricted
principals omit this section without an alternate loader or unsupported request;
ordinary session viewing and independently existing child features continue.

Opening Info acquires one 50-edge page from the current source's transport.
Canonical sessions link to their YA routes; unique native children use the
existing parent-scoped read-only route. Cross-server `remote-session` references
link to their relay route when the browser is on a relay route and both the
remote host's relay username and `projectId` are known (either from an already
loaded multi-host summary store or from server-supplied peer/outbound metadata);
otherwise they render the remote host label and selectable YA session ID with a
copy action rather than fabricating an incomplete URL. Incoming `launched_harness`
facts show "Launched by" and link back to the initiating session. Native children,
independent YA creation, copies, asides and continuations keep distinct labels
and observation trust. Unknown predicates remain display-only with respect to
native-child controls. Unknown reference kinds have a neutral label without
navigation, and unfamiliar trust values omit that label. Titles use
already-retained authorized summaries or bounded evidence; there is no per-row
metadata or transcript fetch.

Loading and generic failure stay inside the section, leaving the other Info
fields and transcript mounted. Empty means no matching links are recorded,
not a complete native inventory. The user can follow server-issued pages,
return to a previous page or refresh from the start after expiry/restart.
Only page one follows shared reconnect, refresh, metadata and completed catalog
notices; refresh-in-progress catalog notices do not cause another read. Later
keyset pages stay stable until explicit navigation/refresh.

One retained query owner shares each source/session/cursor acquisition and
revalidation. Its bounded page snapshot is shared by subscribers and discarded
when the last one releases it. Release also invalidates accepted coverage and
cancels that owner's request; a late response cannot repopulate a departed or
replacement owner. Switching source, session or project resets page cursors.
Catalog publication can heal an initially unresolved native anchor through the
existing identity owner; the graph request itself never adopts native ids.
Following a relationship link closes Info for ordinary in-tab navigation;
modifier-clicks retain the current view. Parked DOM-linger pages do not keep
the Model/Info modal or its relationship subscriptions mounted. There are no
idle pollers, per-row scans or retained whole-install graphs.

Adapt today's `providerChildren`, `/agents` navigation, fork and `/btw` fields
from this model as their owning writers migrate. They retain their established
semantics. A generic related-session view may show additional predicates, but
API-created independent sessions must not become provider-native read-only
children or inherit that UI's control limitations.

Retained global collections now read child projections from the same SQL owner,
using exact scoped native catalog identities or an admitted managed session's
binding. Agent mappings supplement fresh native anchors with unambiguous SQL
anchors after source loss, without removing pending native children. The
[provider-child contract](provider-child-sessions.md#freshness-and-resource-use)
owns these existing-wire projections and the bounded Claude legacy fallback.

The v0 `relationships` resource should reuse the query service while keeping
its creation receipt and initiated-command evidence. New normalized edge fields
or a revised resource version require an explicit contract. The ordinary app
must not depend on experimental v0 availability to obtain provider children.
No hosted client may depend on a new field/event/route until the compatibility
corpus, capability/version gate and older-server fallback are agreed. A newer
internal model can replace old internals without requiring parallel permanent
stores; supported wire projections remain adapters for their required horizon.

Already-parsed optional native metadata can request a finite exact-source
refresh through the same coordinator. Its subscription lifetime follows the
registered reader. Codex uses this to persist known launch ids from ordinary
transcript/mapping reads while structural acquisition remains header-only.
Per-child structural versions avoid rewriting unrelated siblings for an anchor
change; activity alone changes neither evidence nor metadata events.

### Creator ids on session summaries

Session summaries can carry an optional `createdBySessionId`. It lets the
sidebar and session page nest or list API-created sessions without one
relationship request per row. Retained global session pages, sidebar snapshots,
the non-retained global list fallback, session detail, `/metadata` and
[Inbox](inbox.md#creation-lineage) all supply it. It is the canonical YA id of the session's creator. That creator
must be a session on this same server, joined by an accepted incoming
`created_session` edge with active `local-authenticated` evidence. A peer's
session id is never presented in the local namespace. When two or more
creators qualify, the field is withheld rather than guessed. Self-edges and
non-YA ids never qualify.

The field follows the operator boundary above. Only a superuser principal
receives it. Limited users, public-share captures and older servers omit it,
so absence means unknown, not "no creator". Each list page reads its
creators in one batch, as SQL only. That batch uses the store's lazy bulk
incoming-page and evidence statements, over up to 64 anchors per read. It adds
no provider reads, identity adoption or receipts. A failed read omits the field
and does not fail the summary. The value is not stored in retained collection
rows; it is attached per request. Common admission commits the creator edge in
the same transaction as the creation itself, so the first summary read after
creation already includes it. Every bus event dirties live collection views,
so no new invalidation event exists for this field.

Clients treat the creator as immutable creation metadata. A row or event that
omits the field never clears a known value, and the value follows session-id
remaps like the parent and fork references do. API-created sessions nested by
this field remain independent YA sessions. They do not become read-only
provider children.

### Peer launchers

Operator Inbox, session detail and its metadata read may carry
`createdByPeer` for one unambiguous incoming `created_session` from another
server with active `peer-attested` evidence. Public shares and limited users
receive none. The [v0 Inbox](http-api-v0.md#inbox-snapshots-and-following)
also includes this summary on authorized rows. Its `serverId` and
`sessionId` form a pair, even if the same session id exists locally.
Local aliases and grouping never interpret the peer id. The local
`createdBySessionId` trust and namespace rules remain unchanged.

Remembered host details can supply `serverLabel`, `serverIcon` and
`serverHostname`. Only a selected outgoing route supplies `directUrl`
(the HTTP or HTTPS origin matching the direct peer WebSocket).
`relayUsername` is the browser login remembered when the servers were
connected over a relay, and only while it is a valid relay username. The
route's own relay registration is for peers and never appears here.
Incoming credentials alone imply no reverse route. No
network lookup is needed. These hints and the reserved optional `titleHint`
are for display only and grant no authority. Older servers omit the field.

A peer that reads the v0 Inbox receives only `serverId`, `sessionId` and
`titleHint`. How this server labels and reaches the launching server is not
disclosed to another one.

A session with `createdByPeer` and no local creator shows **Launched by**,
the launching server's emoji, its label or else hostname, and `titleHint`
when present, in the bar where a local creator is named. The summary names a
session without its project, so the bar links to the launching server's
Inbox in a new tab, at the address the
[Fleet Inbox](inbox.md#fleet-inbox-in-the-client) rules give for `directUrl`
and `relayUsername`. With no usable address it states the origin and links
nowhere. The Inbox card adds one `via ☁️ name` pill, preferring `titleHint`
over the server's name, on its existing metadata line. Neither needs the
Fleet Inbox or a capability, and limited users see neither.

### Sidebar nesting for created sessions

The composer rail lists a session's created sessions together with its native
subagents. The browser-local, default-off setting **List the sessions a session
starts** (`UI_KEYS.startedSessionsRailEnabled`) gives them a rail of their own,
**Started sessions**, for any session that is not a project boss. It uses the
same authenticated `created_session` evidence and confers no boss role. Its ×
hides finished rows for that session in this browser until they work again, so
a rail with nothing else left disappears.

Sidebar nesting for API-created (`created_session`) children is an opt-in
browser-local Appearance setting (**Nest created sessions under their creator**,
`UI_KEYS.sidebarNestCreatedSessionsEnabled`, default off; see
[vanilla defaults](vanilla-defaults.md)). When off, sidebar sections behave
unchanged.

When enabled:

- Each non-starred session whose `createdBySessionId` points to a visible
  session in the sidebar nests one level beneath its nearest top-level ancestor
  and is omitted from its top-level section (such as Last 24 Hours, `api:*`, or
  Older).
- Starred sessions remain visible in Starred and are never hidden, while still
  accepting non-starred children created from them.
- A project's boss leaves the **Boss sessions** section for the section its own
  row would be in, and its attached sessions stay listed under it there.
- A project's boss never takes children this way. What its row holds is
  [its roster](project-boss.md#where-the-user-does-it), with or without this
  setting.
- Reflexive edges (`id === createdBySessionId`), missing parents, and cycles
  never hide sessions: every cycle participant stays top-level, and deeper
  acyclic chains flatten to one level beneath their visible top-level ancestor.
- Nested v0 children and native `providerChildren` share one disclosure chevron
  (collapsed by default) and one unified outline beneath the parent row. While
  collapsed, the parent row shows a compact trailing status pill when any child
  is active or waiting for input, or a muted total count when all children are
  idle. Opening a nested v0 child or native `/agents/:agentId` child route
  auto-expands its parent row and highlights the active child row.
- Nested v0 children sort active-first (approval/question, then in-turn or
  waiting phase, then unread, then idle, newest `updatedAt` first within each
  tier) and link directly to their independent YA session routes.

### Authorization

Relationships describe causality, lineage and structure; they confer no grant,
ownership, permission to send input, or reverse/transitive server access.
Authorize both endpoints and the evidence before exposing ids, titles, counts,
receipts or pagination information. Filtering only the final browser view is
insufficient. Native scopes/paths and secret proof material never cross the API.

Preserve today's v0 operator restriction and peer projection: a peer sees only
its visible creation receipt, not the target's initiated command history.
Expanding those views is a separate authorization decision. A remote source
session id is resolved only within its source server; local aliases cannot
rewrite it. Unknown or inaccessible endpoints remain undisclosed under the
existing policy, and relationship traversal never bypasses project grants.

## Delivery and qualification

### Native harness and independent evidence

Use [native provider scenarios](native-provider-testing.md) and
[plan 175](../docs/tactical/175-native-provider-integration-scenarios.md) as the
primary acquisition test boundary. Real provider executables execute scripted
tool calls against owned loopback model APIs. Script parent delegation and
child replies explicitly; no model inference is intrinsically required to
exercise the provider's child-session machinery or its durable records.

Current coverage is a foundation, not complete relationship qualification:

| Boundary | Existing evidence | Required relationship extension |
| --- | --- | --- |
| Native execution | Actual launch, tools, queue/control, history and resume scenarios across qualified launch paths | Actual child-tool invocation, child model exchanges, returned native id, parent/child files or DB rows, and independent reopen through the production reader. |
| Child extraction | Constructed Claude/Codex/Grok/OpenCode persistence, scoped readers and route tests | Native-generated specimens for the exact qualified versions; independent expectations from native tool results and raw storage, not the same parser on both sides of an assertion. |
| YA/v0 creation | Real admission/SQLite, retry, creator, peer, remap and restart checks; actual Claude/Codex parents invoke launch-bound v0, launch real children and retain receipt/graph/native binding through API replacement | Cross-provider and peer-native dispatch remain separate; exercise other retained admission ingresses at their cheapest meaningful boundary. |
| UI and latency | Existing real Claude/Codex source-app/browser harness | Block relationship acquisition while the transcript loads, publish relationships later, and prove stable navigation/scroll and sequential typing under concurrent updates. |

A child request must remain on the owned model endpoint with synthetic
credentials, including child-specific model selection and nested child
launches. Verify the executable's actual tool inventory/configuration rather
than assuming a tool exists or that the parent's endpoint override propagates.
The general fixture disables some background features; relationship scenarios
must explicitly enable only the native behavior they intend to qualify.
Missing routing, unsupported native tools or unexpected external requests fail
the selected qualification; they do not silently switch to paid inference or
manufactured child files.

Live inference is a separate, small optional smoke boundary for real model
tool selection, subscription authentication, or a provider's child path that
cannot actually target a local model API. It is not the default regression
oracle and is not needed to test SQL transactions, scopes, checkpoints,
receipt outcomes or authorization. Until such a native path is demonstrated,
mark it unqualified rather than claiming that a constructed fixture proves it.

Before claiming current-native coverage, align executable pins, the root
compatibility markers and the versions actually exercised. The November 4
full-app Claude pin drift is repaired: Process and app fixtures now share
expectations derived from the root markers; four real full-app reload scenarios
passed against Claude 2.1.318 and Codex 0.166.0 at qualification. Native child scenarios exercise
Claude's actual `Agent` tool and Codex's v2 `collaboration.spawn_agent`, route
child replies locally, inspect raw native ids independently and reopen the
production reader. Codex's v2 output names a task path; its persisted correlated
`SubAgentActivity` start item identifies the native child id, and the child's
own immediate-parent metadata must agree before accepting the link. Copied
fork history is not evidence that the fork created an inherited child. Legacy call/output
pairs remain supported. Both families qualify SQL publication and reopen.
The inference-free child scenario also exercises Claude Gateway, Claude Ollama
and Codex OSS through their actual launch adapters. Gateway explicitly enables
its default-disabled Agent for the fixture; remote child-model availability
remains outside this local-routing qualification. Grok and OpenCode also have
actual direct-child specimens. The configured OpenCode depth-two scenario
qualifies immediate child/grandchild parentage, a refused deeper launch and
durable reopen after native loss. The [native qualification matrix](native-provider-testing.md#native-child-evidence)
owns remaining provider/depth/platform limits.
The captured corpus explicitly lacks child sidecars/subagent scenarios and
contains older baseline versions; keep it for historical parser regressions,
not as proof of current native spawning. OpenCode 1.x qualification does not
qualify its explicitly unsupported 2.x implementation.

Keep a provider × ingress × relationship-kind qualification matrix. Cover
distinct execution/storage mechanisms and deliberate unsupported cells;
avoid duplicating every UI scenario for every provider variant. Record
scenario/startup/cleanup cost and platform/version evidence. Current
macOS/limited Linux results do not establish the entire Windows or mobile
lifecycle matrix.

### Capabilities and compatibility

Internal SQL persistence/query changes need no client capability by themselves.
A normalized relationship resource, unknown/partial/complete status or a new
update event does need an explicit contract and a support/fallback review.
Existing `providerChildren` and creator receipts must not silently acquire new
required meanings. The provider observation capability remains independent
from YA/v0 creation, native fork, child control and transcript-tree support.

Maintainer decision, 2026-11-04: old Chrome-extension frontend against a newer
server is excluded from qualification for this relationship work. Do not build
or retain an extension-specific compatibility implementation for that case.
This does not waive current hosted/mobile clients against supported older
servers. They must use the existing supported projection or omit the new
relationship view when its contract is absent, without issuing unsupported
requests. Other persisted/native-mobile and client/server skew obligations
remain under [server capabilities](server-capabilities.md) and
[hosted compatibility](remote-hosted-compatibility.md).

Keep the SQL migration additive and existing authoritative records recoverable
through the migration. Provider extractor/checkpoint versions and historical
fixture formats have their own compatibility tests; a UI gate cannot repair an
incorrect native parser. Server downgrade to a database schema it cannot read
retains the existing explicit refusal/recovery policy.

### Approved relationship rollout, 2026-11-06

The maintainer approves a small temporary capability check for the new unified
relationship API and visualization. Missing support omits that visualization,
including subagent visualization if needed; normal session viewing continues.
Do not retain a legacy relationship loader or rendering implementation solely
as a fallback. The client check and omission path follow the existing 90-day
retirement rule, anchored to the first source introduction for unreleased code;
a later stable release does not reset the clock. Capability ID reservations
remain separate from runtime compatibility code. Earlier legacy-path removal
is allowed as consumers migrate within the supported contract.

The hosted streaming-input performance investigation is deferred from this
workstream. Its unchanged 100 ms contract and captured failures remain in the
[typing gap](../gaps/hosted-native-input-acknowledgement-over-100ms.md); this is
not a claim of full hosted browser acceptance.

### Implementation sequence

1. **Introduce the shared read model and source adapters.** Define the typed
   resources/predicates/evidence, SQL indexes, bounded queries and checkpoint
   protocol. Reuse the existing identity and receipt owners. Import current
   YA lineage without guessing fork versus clone from legacy metadata.
2. **Remove relationship acquisition from transcript delivery.** Adapt known
   provider children through SQL, exact-parent lookup and independent refresh.
   Support cold/unknown and later publication through an agreed wire contract.
   Retire superseded provider-specific query/cache ownership as each adapter
   migrates; retain each provider's extraction logic as an adapter.
3. **Coordinate trusted creation and reverse navigation.** Feed common
   admission and v0/peer receipt evidence into the same model; project both
   relationship directions. Add bounded nested-harness indexing where evidence
   exists, without broadening its command parser or assuming the target was new.
4. **Migrate remaining writers and surfaces.** Make old metadata fields and UI
   shapes projections, remove migrated dual writes, then expand relation kinds
   and providers through their own audited capabilities. Do not hold the
   loading fix hostage to every future provider/UI feature.

Required evidence includes real SQLite reopen and interrupted projection,
receipt retries/remaps/uncertainty, public/native and cross-root collisions,
source-versus-destination server identity, changed DB WAL with unchanged main
file, partial lines, append/truncate/replace/delete, nested grandchildren,
multiple relation kinds per pair and unsupported-provider behavior. Verify
that unauthorized endpoints/evidence cannot leak through either direction.

Benchmark selected relationship reads and complete session-detail latency
separately on Node and pinned Bun, with automatic host evidence. Include
restart with an existing durable index, first-ever cold discovery, a large
parent with no new child records, high fan-out and concurrent subscribers.
Hold discovery blocked and prove that the initial transcript still arrives;
then publish children and verify stable rows/scroll and sequential typing
within the existing 100 ms acknowledgement requirement. Linux/macOS/Windows
qualification and released-client/native-mobile compatibility remain explicit.

SQL-restored Claude detail exposes already acquired compact historical evidence
as original-row-ordinal lookups, with a source length and accepted generation
check. Historical extraction retains its record/block/command budgets and
native/copy/admission/version fences. The service holds the source weakly, and
checks that it is current before staging and before committing a historical
turn. Source retirement never substitutes a partial visible window for full
historical evidence or authorizes a native transcript rescan.
