# Retained session collection queries

Retained `/api/sessions?summaryMode=retained` and `/api/inbox?summaryMode=retained`
share one query owner per `RetainedSessionCollections` and dependency set.
`retained-session-query.ts` owns synchronization and lifecycle;
`session-index-rows.ts` builds the source and v0 rows it stores;
`session-collection-sql.ts` owns its portable SQLite working tables. The
unretained compatibility path and standalone `/api/sessions/stats` retain
their existing behavior. The retained REST response shapes are unchanged.

Localhost tabs use finite retained REST reads, refreshed by WebSocket activity
events. They do not acquire endless HTTP collection responses: tabs share the
browser's per-origin HTTP/1 connection pool, so several live responses can
prevent even an initial session list from loading. Secure/relay transports
continue to use multiplexed collection updates. This choice preserves list
availability across tabs at the cost of repeated bounded reads after changes;
it does not restore the complete provider-corpus walk.

## Authority and lifetime

Provider/catalog rows remain native facts. Identity projection, metadata,
creation control, notifications and live processes remain their existing
canonical authorities. The query index is disposable derived state, never a
second durable authority. Its TEMP tables live on the profile's portable
SQLite connection and disappear on owner retirement or process exit. Default
TEMP storage is unchanged (file-backed defaults in the checked Node 25/Bun 1.3.14
builds). A derived durable checkpoint can restore the working tables; it has
no authority over canonical facts.

Lists, Inbox, project cards and retained recents share the same owner across tabs. Replacing dependencies
retires it. Collection abort removes subscriptions, finalizes its bounded
8-statement LRU and drops its tables. Reads serialize through one promise
chain; a failed partial synchronization forces a full replacement next time.
Rebuild chunks yield so unrelated work can run. Row indexes and grouped
counters are constructed after initial insertion; subsequent changes maintain
them through triggers in the row-update transaction.

## Writers and query boundary

- Accepted catalog changes identify added/changed/deleted native keys. SQL
  records native-to-public source links. The first source in accepted catalog
  source order (family/store, then stable SQL row order) wins when aliases share a public ID.
  An ID whose sources are in different folders is withheld from lists, Inbox,
  counts and visits: nothing says which one it means, even when
  [both are listed under one project](project-paths.md#a-worktrees-sessions-are-listed-under-its-project).
- Metadata working-overlay changes and row writes/removals publish keyed
  invalidations. An overlay revision fences edit/revert races during builds. Dirty unsaved
  metadata overlays remain visible, including failed commits and cancellation
  back to an already committed value. Observers do not decide durability.
- Creation changes publish keyed invalidations; point queries read compact
  control projections without decoding saved prompts or retry requests.
- Notification mark-seen and clear invalidate that session's unread projection.
  Seen persistence is now canonical per-row SQL; events follow commit.
- Previous/current live process IDs refresh their runtime overlay. This work
  scales with the live set; cold external ownership is hydrated on page.
- Inbox's optional model settings share each changed row's metadata projection.
  Repeated cold-row polls do not reread launch settings. The private settings
  projection is omitted from ordinary global-session responses.
- Project display options are project-sized. Changes to a resolved project name
  invalidate that project's indexed members. Legacy unscoped, pending/conflicting
  identity rows and OpenCode alias overrides retain conservative revalidation.
  Withheld identity conflicts remain indexed as unstable sources, including in
  restart checkpoints. Revalidation recomputes their status and keeps response
  completeness false until resolved or removed. This adds no per-session timer
  or process-lifetime diagnostic map. Catalogue warnings do not stop All Sessions
  pagination through the remaining healthy rows.
  Checkpoint format 3 introduced this derived source meaning. Older checkpoints
  rebuild once; an older server also rejects the newer format rather than
  treating a withheld source as a definite missing session after rollback.

Filters, principal project grants, archive state and time cursors apply in SQL
before page or tier limits. Page JSON is decoded only after selection. Child
relationships are attached only to authorized selected parents. Grouped
project/provider/executor counters answer statistics without a session walk.
Starred counts include archived rows as before; other population/unread counts
exclude archived rows. Search normalizes each changed row with JavaScript's
Unicode lowercase rules and searches the four existing fields in SQL.

Identical list, sidebar and Inbox reads that are waiting their turn share one
run. A read stops accepting callers when it starts, so nobody is answered from
before they asked: a herd that keeps arriving during a run costs that run and
one more. Reads that differ in principal grants, project, queue IDs, hidden-row
visibility or creator visibility never share. Nothing is kept after delivery.

Different reads still run one after another, but they share synchronization: a
read skips it when one that began after its latest caller asked has completed
with the same archive cutoff. A queue of different reads therefore costs one
synchronization, not one each. On 2026-12-27, with host load near 75, each took
6-13 s and lists waited 45-55 s behind the queue after a restart.

Inbox queries current time and current queue IDs on every request. Waiting
Inbox reads share only within one clock minute. The shared run selects tiers,
and the response files them, at the latest caller's time. Exclusive
attention, active/queued, recent, unread8h and unread24h tiers each return at
most 20 rows. Attention is reserved for pending questions and tool approvals;
cross-session delivery receipts remain row data without changing selection.
Checkpoints from before this attention rule rebuild from canonical facts.
Active and queued selections use separate bounded queries before merging. Archive expiry visits indexed rows crossing the cutoff, in chunks without decoding response JSON, including
clock reversal or disabling automatic archive; explicit metadata wins.
Recaps advance display time, never provider unread time.

### Recent visits on New Session

The settings bootstrap and subsequent retained recents requests resolve the
saved visits in newest-first order. A visit needs exactly one public source
matching its saved or current working project. Archived sessions can resolve.
Missing and ambiguous visits remain in visit history. Current project names,
working projects and provider overrides apply on each read. A source with an
unknown title omits it, while a known null title remains null. Project grants
and personal visibility apply to both the visits and their enriched entries.

Once the shared index is current, a stable read selects sources by the saved
public IDs. An empty visit list needs only catalog status. Changed or unstable
identities synchronize through the ordinary query owner. An identity conflict
anywhere in the catalog still marks the response incomplete, including for an
empty list. Limited principals receive the completeness flag without error
details. Checkpoint format 5 keeps the source display title alongside its
identity and project so a concurrent publication cannot mix generations.
A missing or outdated checkpoint can require one shared build on the first
collection request, including when New Session opens first.

### Project card counts

The same query owner serves the project selector, project list and individual
project cards. A saved creation can precede its transcript or outlive its
publication. Each project counts their union by public ID, including archived
sessions, and retains creation activity separately from native activity.
An identity move updates both affected projects. Deleted creations contribute
no member and still identify a project whose published counts govern the card.
Detached and hidden projects retain the route's existing visibility rules.

Checkpoint format 4 includes the native provider and compact membership facts.
A valid restart restores the facts and derives grouped totals. Older checkpoints
rebuild once. Repeated reads of stable, resolved identities fetch totals by
project and provider. They do not enumerate creation records, load session
metadata, or request provider discovery. Withheld and unstable identities
retain the query owner's ordinary revalidation rule. A profile without creation
records uses scanner counts immediately. If the count index is unavailable,
cards use readable saved creation facts until the shared index recovers.
Native membership is unknown for managed projects during this fallback.

### Creators and child totals

The same owner indexes each session's confirmed same-host creator and, per
creator and effective project, how many unarchived sessions it created. Triggers
update a total when a row is written, removed, archived or refiled, and when a
creator fact changes. They also keep each creator's total across projects, and
drop a project's entry when it empties. Unfiltered Inbox lineage therefore seeks
one entry per listed creator, and a project filter one entry per creator and
project, whatever the number of created sessions or past projects.

Creator facts are not catalog or metadata changes, so migration 047 records them
in `session_creator_changes`: one row per created session, renumbered on every
change to its evidence. Database triggers write it, whichever connection commits
the fact. Each synchronization applies the rows after its saved position. An
owner without a saved position first reads every active `created_session` edge in
bounded chunks, through a partial index that holds no other edge type; the
migration itself copies nothing. Acceptance stays with
[creator ids](session-relationships.md#creator-ids-on-session-summaries): a
unique, local, `local-authenticated` creator. A failed update withholds lineage
until a later read succeeds, and never fails the rows.

The index holds the same facts for every principal. A route passes its principal
decision before any creator leaves the query. Checkpoint format 7 saves the
creators and that position; totals are derived on restore, and older formats
rebuild once. Format 8 saves each row under the project it is
[listed under](project-paths.md#a-worktrees-sessions-are-listed-under-its-project);
the rows are derived again when a worktree is linked or unlinked. Each source
also keeps the folder it was read from, because filing two worktrees under one
project does not make two transcripts with one id the same session. A checkpoint
is not reusable if a link changed while it was built.

## Bounded navigation enrichment

Known queued/selected session IDs drive primary-key seeks through `json_each`,
then the same grants, archive/search filters and locale cursor ordering apply.
An empty set returns immediately. The timeline index no longer scans unrelated
sessions to prove a queued ID absent. Normal timeline pages keep their existing
access path and equal-timestamp exception.

Selected parents join the profile-owned relationship store in chunks of 64,
with independently limited 32-edge pages per parent and two-parent ambiguity
lookahead per child. Existing relationship projection policy remains authoritative;
partial, unpublished, withheld and accepted-empty results remain distinct.
No provider storage is acquired or per-session result cache retained. Internal
complete reads also enrich only their selected parents through this boundary.
Project responses group visible queue counts from one `listAll()` result,
preserving the existing canonical project-path identity rules.

Collection streams can opt into `metadata=fields` only after the exact optional
`collection-metadata-fields` bit (159) is advertised. It adds `metaFields.set`
and `metaFields.removed` for changed top-level metadata fields. A catalog token
change no longer resends an unchanged project dictionary; the client preserves
that dictionary's reference. The server still supplies authoritative rows,
ordering and membership. Legacy and opt-in listeners share one acquisition and
revision. Initial/reconnect/backpressure replacements carry complete metadata,
and malformed or missed revisions use existing recovery. Older stable servers
and source builds without the bit keep complete metadata frames; no aggregate
sidebar client cutover or new refresh owner is introduced.

The client accepts every valid stream revision into its existing decoded query
view and advances the existing request/coverage fence, including counter-only
updates. A same-lineage nondecreasing catalog counter alone does not republish
the unchanged display snapshot or reobserve its rows. Row upserts/removals,
authoritative membership, other metadata (including loading/error state and
deadlines), lineage changes and complete replacements still publish. No row
membership is inferred on the client. Older metadata-replacement frames use
the same conservative comparison; unsupported servers keep existing fallback.

Sidebar and Inbox explicitly select initial-loading/error presentation. Once
both catalog observations are complete, a boolean background-refresh toggle alone
also leaves their display unchanged; raw status stays in the decoded query.
Cold/loading/error/complete transitions, unknown metadata and all row/membership
changes remain live. Consumers needing raw background-refresh state keep the
default presentation; the shared entry uses the union of its consumers' needs.
Changing that union reacquires an authoritative replacement, so a new raw-status
consumer cannot inherit a suppressed loading-only snapshot.

A scalar display version belongs to the retained query entry. Consumers mark a
version published only inside successful request-fence acceptance. If a later
counter update overtakes a pending row update, its complete decoded body still
publishes the outstanding display version. Reconnect/visibility/pagination
replacements advance it and heal local state even when their rows are identical.
No second row snapshot, per-session cache, timer or server contract is added.
[Display-publication outcome](../docs/research/190-collection-display-publication.md)
owns qualification and measurements.

[Navigation outcome](../docs/research/190-bounded-navigation-projection.md) owns
measurements and qualification. This reduces selected-row/project work; it does
not close restart, all-consumer memory or transcript-rendering targets.

## Sidebar snapshots

`GET /api/sessions/sidebar` returns bounded recent, starred and categorized
windows from the same retained SQL owner. The categorized window, like
`GET /api/sessions?categorized=true`, holds every session a named sidebar
section lists: a project's [boss](project-boss.md) or a session under one, or one
with a sidebar category, an `apiClient`, or a limited-user creator. It is how a section lists sessions older than the loaded recent page.
Servers before 2026-11-25 select only sessions with a category; a client
against one shows creator sections from the recent pages alone. The retained
query checkpoint carries the selection rule in its signature, so a checkpoint
saved under an older rule is rebuilt rather than reused. Each limit defaults to 50 and accepts
integers 1–500. One synchronization precedes all three canonical selections;
project grants and archive filters apply before limits. Rows are hydrated only
after selection in batches of at most 256 and deduplicated across windows.
The response has `rows`, `windows` (IDs and `hasMore` per feed), `catalog`, and an
optional `nextTransitionAt` archive deadline. It omits project dictionaries and
global stats. The limited-user middleware treats this as a collection and
projects authorized/visible rows and window IDs together.

The exact optional `sidebar-session-snapshot` bit names the aggregate endpoint
and retained timestamp/identity cursor contract. Absent or unknown support keeps
date cursors; source builds reporting 0.12.0 without the bit do not imply it.
Old clients and existing collection stream contracts continue to work.

The production sidebar retains its existing three feed/collection-update owners.
A whole-snapshot client cutover was measured and rejected: cheap server reads
did not make repeated full browser replacement cheaper. The aggregate GET is a
qualified API and a proposal for later adoption, not a new default polling path.
Its future adoption requires a browser CPU/data-movement win as well as fast SQL.
The existing stream still computes canonical membership on the server; no new
client membership engine or refresh queue was added.

On capable servers, starred/category rendering uses accepted query-window IDs,
including deep pages, so cached entities cannot restore an omitted session.
Pointer/focus does not hold membership. Hidden/closed navigation releases feed
acquisition. Windows retain existing independent pagination. Retained
`/api/sessions` reads accept an `after` JSON tuple `[updatedAt,id]`; continuation
compares identities with the canonical locale tie order, then fills from strictly
older timestamps. This prevents skipped rows without hydrating a whole tie group.
Older servers keep their existing selectors and date cursors. Expanded reads
cost their requested coverage; the default sidebar adds no whole-catalog mirror.

Compact session rows compare their rendered scalar/DTO props independently of
record freshness clocks. Their non-human delivery decoration subscribes to its
three value fields, not the whole session record. New callback references, React
content, changed DTO values, context and local input state remain live. Detailed
cards retain their existing relative-age refresh behavior; compact hover ages
recalculate on opening. There is no second row cache or provider-specific path.

The snapshot route exposes `Server-Timing` phases for synchronization, selection,
hydration, serialization and total route time. See
[sidebar investigation and evidence](../docs/research/190-sidebar-snapshot.md).
First projection construction/restoration and exceptional tie-key selection can
still depend on population size; this endpoint does not claim page-sized startup.

## Rows by id

`GET /api/sessions?summaryMode=retained&ids=a,b` answers with those sessions'
rows, up to 500, by primary-key seeks. Project grants apply; `limit` does not.
Archived rows are included and say so. Unknown ids are left out. The client asks
for at most 200 at a time, since Node refuses a request whose headers pass
16 KB, reads again when an incomplete catalog fills in, and asks only a
server with `session-rows-by-id`, because older ones ignore `ids` and answer
with the newest page. The sidebar uses it for [a boss's
folder](project-boss.md#where-the-user-does-it), once per roster and again on
reconnect. Before 2026-12-29 it paged the categorized feed until every member
had turned up, which on a server with thousands of API-created sessions kept
requesting pages for as long as the sidebar was open.

## Restart restoration

A completed query checkpoints its derived rows, native/public source links,
project facts, catalog token and ordering counters in profile SQLite. Changed
working rows mirror transactionally; a partially applied query invalidates the
checkpoint before it changes durable derived data. Metadata, seen, identity and
creation mutations advance a canonical revision in their own transaction.
Only a checkpoint at that exact revision, with a compatible format/dependency
signature and no observed pending metadata, may restore. Otherwise it rebuilds
from canonical facts. This deliberately rebuilds after a canonical change while
the owner was absent; keyed catch-up across absence is not implemented.

Each working owner remains isolated. A replacement claims the single checkpoint;
a superseded owner cannot overwrite or certify it. Real metadata/notification
services must name the same profile database before checkpoint reuse is enabled.
Fake or differently stored services retain normal full reconstruction. Restored
previous/current live IDs, project display names, archive cutoffs and selected
ownership/children are refreshed under the normal query rules. Inbox always
reads current queue IDs/time. A checkpoint never makes a saved process live.

Restoration copies and indexes SQL rows without decoding the cold catalog or
normalizing every metadata row in JavaScript. This is still population-sized
SQL work, not a page-sized restart guarantee. The first-ever build is also
population-sized. Stable checkpoint restores avoid repeating that JS build;
failed/partial builds and incompatible checkpoints use the same complete path.

## Costs still open

Other catalog consumers and client delta delivery remain plan 190 work.
Canonical metadata is now loaded on demand, with pinned dirty overlays and
bounded batch snapshots. The projection consumes those snapshots directly;
large or pinned batches do not depend on fitting in the clean LRU. Legacy
metadata acquisition during identity adoption is batched only for candidates
that need it; bound identities do not acquire metadata for repeat projection.
[Cold-state ownership evidence](../docs/research/190-cold-state-sql.md) records
restart/seen-write and retained-memory observations. First-ever or invalidated projection construction remains population-sized.

Optional substring search scans normalized SQL text. To preserve existing
`localeCompare` ordering across Node/Bun, a page expands keys at its boundary
timestamp, sorts those keys in JavaScript and hydrates only the selected page.
A large equal-timestamp group therefore still costs proportional key work.
Legacy unstable identity revalidation is another explicit bound exception.

### HTTP v0 session pages

The same owner checkpoints compact v0 ordering and access keys. It retains
the last eligible native source per public ID in catalog order, and withholds
cross-project collisions before applying the working-project overlay. The
browser collection retains its own source precedence and effective timestamp.
V0 merges live owners with the bounded SQL page selection, applies project
grants, creator visibility and hidden-project policy before the offset, and
hydrates selected native summaries by key. Path grants resolve against the
project set. Binary SQL ordering selects the window, then boundary timestamp
groups restore the existing locale-sensitive ID order. An offset can still
cost index traversal. The same source token and indexed identity conflict
status decide whether a miss represents absence. Checkpoint format 6 adds
these derived keys and rebuilds an earlier format once.
Do not claim that every possible query or restart is proportional to page size.

[Plan190](../docs/tactical/190-active-session-cost-at-scale.md) and
[query evidence](../docs/research/190-sql-collection-queries.md) own qualification.
