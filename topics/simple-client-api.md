# Simple Client API

Topic: simple-client-api

Status: The preview clients and their experimental wire API are retired
(2026-12-24). The server-side Conversation backend they introduced is retained
and serves the [v0 HTTP API](http-api-v0.md) conversation read and follow. This
topic owns that backend's projection, subscription and acquisition rules; v0
owns its public request and response contract.

## Retained v0 backend

| Module | Owns |
| --- | --- |
| `packages/server/src/core-api/conversation.ts` | v0 queries, response schema, cursors, deadlines and clamping |
| `packages/server/src/conversation/conversation-subscriptions.ts` | One shared, reference-counted source and projection per session and scope |
| `packages/server/src/conversation/conversation-projection.ts`, `conversation-groups.ts` | Grouping, window selection and byte limits |
| `packages/server/src/conversation/provider-conversation-source.ts`, `conversation-source.ts`, `live-rows.ts`, `pi-live-handoff.ts` | Native history joined with a managed process's live rows |
| `packages/server/src/conversation/conversation-acquisition.ts`, `conversation-reader.ts` | Bounded standalone Claude/Codex file reader |
| `packages/server/src/sessions/conversation-window.ts` | Newest whole-record window within the source budget |
| `packages/shared/src/conversation-snapshot.ts` | Zod schemas, types and bounds for the snapshot between the owner and v0 |

The snapshot is an in-process contract, not a wire API. Its schemas are written
by hand: the JSON Schema source and TypeScript/Kotlin generator were removed
with the last Kotlin consumer. The envelope still carries the preview's
`simple-client-spike-1` marker because the envelope counts toward the 256 KiB
limit, so dropping it would move where v0 trims an oversized window.

## Retired previews

Removed 2026-12-24 with maintainer authorization ("we dont need the
experimental uis, but we do need the v0"):

- `/-/preview` in the server-served and remote web bundles, with its controller,
  local SSE connection and grouping experiments;
- `GET /api/experimental/conversation`, its `/subscribe` SSE route and the
  WebSocket channel of the same name. The paths are now unknown routes, and the
  channel gets the ordinary unknown-channel answer;
- the Android preview models and the conversation binding in its connection
  manager, plus the matching reconnect case in the shared Rust core.

Capability `experimental-simple-client-conversation` keeps permanent ID 69 and
is marked retired; servers no longer advertise it or
`experimentalSimpleClientApiRevision`. A cached preview client therefore
reports that the server needs an update and sends no experimental request.

Plan 130 keeps the
[design and verification history](../docs/tactical/130-simple-client-api-and-three-client-demo.md).
A future simple client should start from v0, not from these routes.

## Related work

- [Provider history facts and queries](provider-history-facts.md) supplies the
  proposed source-fact/query architecture and full consumer inventory for
  indexed acquisition.
- [Portable transcript compiler](portable-transcript-compiler.md) owns the
  semantic compiler that the projection shares with the web client.
- [Conversation view](conversation-view.md) owns the meaning of condensed
  content: user/agent prose, media, important failures, and summarized activity.

## Server responsibilities

Each YA server owns provider reads, stable YA session identity, live/durable
reconciliation, message grouping, activity summaries, failure classification,
media references, and the selection of a bounded conversation window. Its
existing provider-native history remains authoritative; there is no shadow
transcript.

For a stored session binding, Conversation subscriptions and returned snapshots
keep the YA id. Native acquisition and Codex reference-backed ancestry use the
resolved native id and storage scope; a same-id rollout in the ambient store
cannot replace an ancestor in that scope. Stored catalogue evidence must match
the binding's original project and an equivalent project path; downstream
resolution uses that stored original path. Scope-less legacy Codex rows remain
unresolved until the existing catalogue rebuild publishes verified scope, then
the same subscription can retry without reopening. Missing scope never grants
ambient-store authority. Watches use the effective working
project while observing the original physical transcript. A stored unbound or
missing native source cannot fall back to a same-string ambient conversation.
Closing the source cancels catalogue resolution before it can acquire further
native work. Native catalogue rows and provider transcripts remain unchanged.

Server computations must follow [architecture mandates](architecture-mandates.md):
shared keyed work, bounded acquisition, no refetch per provider token, and
teardown after the final consumer leaves.

## Window and content rules

- Message limits count logical user-visible user or agent messages, not provider
  events, stream chunks, tool calls or turns. A message is one user submission
  or the agent response associated with it, and streaming growth of one message
  does not consume another slot.
- The compaction scope applies first, then grouping, then the `maxMessages` tail
  within it. The defaults are two compactions and 20 messages.
- `anchorMessageId: null` follows the latest tail. A fixed anchor is the newest
  included message while the count grows; new messages do not evict it, and an
  unavailable anchor is an explicit error rather than a jump to the tail.
- Coverage keeps its units separate: `earlierInScope`, `earlierOutsideScope`
  (`yes`/`no`/`unknown`; never scan older history just to settle an unknown),
  `completeForRequest` and `limitedBy`. A complete tail is not complete history.
- Content and pending requests are open unions. A malformed known kind rejects;
  an unknown kind is kept whole and never interpreted. Pending requests are
  read-only.
- Text bounds count Unicode code points. Count bounds alone do not bound bytes,
  so the encoded snapshot has its own 256 KiB limit.

## Implemented projection checkpoint (2026-09-12)

The internal producer compiles normalized active-branch messages into the
Conversation snapshot. The reusable semantic compiler, structural
message/row types and parsers live under `packages/shared/src/transcript`; the
web client retains its cache, reconciliation, rendering and DOM adapters. Both
consumers use the same tool pairing, failure classification and shell folding.

Preparation and window selection are separate. One prepared source revision can
serve multiple `maxMessages`/anchor requests without compiling again. This is
pure reuse, not a live fan-out benchmark. The producer reuses the existing server compaction selector before
compilation and grouping. Intake is capped at 10,000 normalized records and
8 MiB for the scoped input; over-budget input produces `unavailable`. The caller
must acquire bounded data and provide honest source coverage. This function
does not read provider files or schedule any work.

Observable projection rules:

- User submissions retain their normalized IDs; responses use `agent:<user ID>`.
  Long derived IDs use a deterministic SHA-256 suffix. Missing or ambiguous
  visible source/group identities return `unavailable`; no clock/index identity
  is invented. Input contains one current normalized snapshot per record ID.
- A response ID persists through thinking-only/empty working state, streamed
  prose, completed prose, interruption and a same-submission retry. An explicit
  interruption remains visible; later response content can resume the same ID.
  A new user input starts a new response. Completion metadata can end a reply
  even while coarse session activity still reports working.
- When a reader cuts through an existing response, it may supply the bounded
  `leadingUserMessageId` prefix fact. The producer can also recover only that
  ID from an already supplied pre-scope prefix; it does not compile or return
  older text. Without the fact, a leading agent response has a deterministic
  orphan ID and explicit incomplete coverage. Recovering that identity across
  real cold-reader/live transitions remains a service-integration obligation.
- Routine calls become factual activity counts. Failures stay in order with
  bounded original output and structured exit status. Missing results on an
  ended response are visible unavailable content, not successful completion.
  Pending results in a working response do not imply missing history.
- Agent prose is Markdown data, user text is plain data, and HTML augments are
  excluded. Unsupported content becomes a bounded opaque fallback identifying
  the unsupported type; raw provider objects are not forwarded. Inline media
  has an unavailable reference until a serving media adapter exists; stored
  tool-media handles retain their existing source-scoped identity.
- Current pending requests survive historical window selection. Unknown requests
  remain opaque; this read-only revision never enables an action. More than 16
  requests or 32 KiB of request models returns `unavailable`, rather than hiding
  a pending decision to make the snapshot fit.
- Content-count/text limits mark affected messages truncated. A message that
  reaches the 64-row content ceiling keeps its omission notice and its
  `truncated` flag, and coverage reports incompleteness without `bytes`: a row
  ceiling is not byte pressure, and a short reply with many rows must not tell
  a client the payload budget was reached. Text and failure-message length
  limits do report `bytes`. If the complete
  encoded snapshot exceeds 256 KiB, older selected rows are omitted first while
  retaining the requested newest anchor. An individually oversized remaining
  message becomes a visible omission notice that explicitly mentions omitted
  failures when present. Coverage records the byte limit and incompleteness.
  `serializeConversationSnapshot` restores the original kinds of opaque content
  and pending requests before validating the actual wire representation.
- Block order inside one source message comes from the compiler's
  `sourceBlockIndex`, not from parsing a composed row identifier, so merged
  unsupported blocks keep their position if the identifier format changes.

The Claude/Codex fixtures under `packages/shared/test/fixtures/conversation-snapshot`
are exact native-input producer outputs. Adapter replay also verifies grouped
identities, prose, counts and failure metadata after fixture assembly supplies
the recorded user IDs and coalesces repeated normalized snapshots. The adapter
recordings do not contain YA's input queue; this does not prove a live
queue/reader merger. Synthetic tests cover growth, interruption, scope cuts,
fixed anchors, missing results, unknown content and count/byte limits.

## Subscription-owner checkpoint (2026-09-12)

The internal `ConversationSubscriptions` service owns reference-counted
per-session/acquisition-scope acquisition and projection. Every v0 read and
follow is one of its consumers.

- Consumers of one session join one source lease and one in-flight read and
  compilation. A source installs invalidation observation before its initial
  read. An invalidation during acquisition rejects that completion and queues
  one coalesced follow-up; an obsolete snapshot is never sent to a late joiner.
- Content changes schedule at most one refresh, with 200 ms between completed
  acquisition and the next read. Unchanged selected views publish nothing.
  New consumers can receive a current prepared result without another read.
  Initial delivery uses sequence zero; only changed deliveries advance it.
- Last-consumer removal aborts acquisition, clears scheduled work, closes the
  lease and drops the prepared projection. Late opens are immediately closed;
  late reads cannot publish. Server shutdown also closes every consumer.
  Failed consumers are removed without blocking healthy peers. Source failures
  yield a bounded `unavailable` view and have no timer-driven retry loop.
- One service instance admits at most 16 source leases and 128 consumers.
  Admission rejects before opening another source. Canceled opens and reads
  retain their slots until they settle, so rapid reconnects cannot bypass the
  acquisition ceiling; settled released capacity is reusable.
  These bound service ownership, not all underlying provider memory or I/O.
- Source adapters must acquire bounded data, reconcile identity before returning
  input, honor cancellation, and release native observation on close. Provider
  token events must update owned memory rather than reload provider files.
  The service's `read` callback is not authorization for a full transcript read.

Deterministic tests cover ten consumers sharing one compilation, invalidation
races, changing and unchanged snapshots, source failure, consumer failure, admission, pending-open/read cancellation, queued timer
teardown and synchronous reconnect during abort. Real provider-loop queue/prefix
continuity and representative latency/bytes measurements remain gates.

## First live-operation checkpoint (2026-09-12)

The transport half of this checkpoint is retired; its acquisition rules remain.

- Native acquisition resolves an unambiguous session through the retained
  catalog and reuses the existing Claude active-branch and Codex normalizers.
  Acquisition scans at most 256 MiB / 100,000 physical records with 64 KiB
  chunks; individual rows remain capped at 1 MiB. Retained native input is
  bounded to 8 MiB / 10,000 records before the existing normalized-input cap.
  Unfinished rows and projection limits remain explicit in coverage; exceeding
  retained-input bounds returns `unavailable`, rather than dropping branch evidence. Unsupported providers, malformed rows or unverifiable lineage
  return `unavailable`. Claude branch connectors and queued prose stay exact.
  Codex inherited history uses native frozen byte/ordinal cutoffs and stable ids;
  metadata resolution is bound to the same file generation as the body read.
  Concurrent mutation rejects the acquisition. Tool outputs retain their native
  failure semantics through normalization; display filtering happens afterward.
  Four cached files share a 16 MiB retention budget. Warm unchanged reads reuse
  native records after descriptor/probe validation. Appends validate the complete
  committed prefix hash before parsing new rows, so rewrite-plus-append cannot
  report stale complete history. Four active reads and 128 cancellable FIFO
  waiters bound work; cache clearing fences old in-flight completions. There are
  no cache timers or watchers. The two-compaction scope precedes `maxMessages`.
- One source subscribes to its managed Process before replay/bootstrap. YA
  user echoes and finalized provider messages retain their IDs in bounded
  memory. Raw token frames and provisional `_isStreaming` frames are not yet
  assembled. A working managed session does not reread disk for provider
  events; idle reconciliation refreshes durable evidence. Unknown approvals
  remain opaque read-only rows. Unmanaged activity is `unknown`. A live record
  the source cannot keep — no stable identity, or over its memory budget —
  makes reads fail only until a durable reconciliation that can cover it
  succeeds: one that starts after the record was dropped, with the managed
  turn idle or ended rather than working or awaiting input. A record arriving
  while reads are refused is itself treated as dropped. The refusal is not
  permanent for the lifetime of the lease.
- An Antigravity owner's live rows carry IDs its brain log does not use.
  While an owner lives, the reader serves the log only through that
  owner's boundary and the owner's rows after it
  ([live memory](antigravity.md#live-memory)), so a durable snapshot and
  the owner's live rows never hold the same step under two IDs, whichever
  owner (or none) it was read under. When the owner moves rows past its
  soft budget into the log (or its cap evicts them), the source drops a
  live row only on the owner's evidence that it recorded the row and let
  it go (its ID is among the owner's last 10,000 retired IDs), never by
  time, at every message and at every durable read, including rows that
  arrived while that read was pending; and at a read taken after a row's
  process went, a row the read lacks. Each row carries a small token for
  its process, not the process. A queued echo the owner has not recorded
  stays. An owner attaching or departing forces the
  next durable read even while one is working, so a fallback owner's
  replay (whose `isReplay` rows the source never keeps) and a departed
  owner's turns take the reader's IDs at once. A read that a departure
  invalidated is not published (the subscription reads again). Claude and
  Codex keep their ID-based reconciliation.
- A newly created exact managed Claude/Codex session can precede its retained
  catalog row. Its bounded replay is available with incomplete coverage and
  unknown earlier history. Re-resolve on later reads/catalog invalidations and
  reconcile native durable history when materialized. No file is guessed, and
  unsupported or mismatched live owners stay unavailable. Retained summaries
  merge active owners before catalog catch-up, subject to the same grants and
  cross-project ambiguity rejection as durable rows.
- Existing focused file watches are shared with the full client and released
  with source demand. Native history is not polled by a new permanent loop.
  Activity/file observation can retry an unavailable source; absence of new
  evidence creates no retry timer.

## Native reader integration — 2026-11-14

Production Conversation observations now acquire normalized Claude/Codex windows
through the app's existing native readers. The standalone file
reader (`conversation-reader.ts`) keeps the scan/cache limits above as the source
module's default and in tests; the app always supplies the native readers.
Provider acquisition completes branch/lineage normalization before selecting a
bounded suffix; oversized rows become explicit unavailable content and source
budget omissions remain incomplete coverage. Projection and output limits stay
unchanged. The internal compaction scope is 1–20, default two. Observations are shared by session and
applied scope, with the existing global source/subscription ceilings and final
consumer teardown. v0 exposes requested/applied limits and clamping
through its own JSON coverage contract.

The native reader may still scan complete history or finish an already started
read after cancellation. Efficient per-provider message windows, shared index
facts and acquisition budget propagation remain in the
[acquisition cost gap](../gaps/conversation-window-acquisition-cost.md).
