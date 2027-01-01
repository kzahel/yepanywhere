# Provider Child Sessions

> Provider child sessions are provider-launched units of delegated work that YA
> discovers from provider persistence and displays beneath their canonical YA
> parent session without promoting provider-native child IDs into YA session IDs.

Topic: provider-child-sessions

Related topics: [provider-session-tree](provider-session-tree.md),
[session-detail-data-layer](session-detail-data-layer.md),
[vanilla-defaults](vanilla-defaults.md),
[codex-sessions](codex-sessions.md)

The [durable relationship contract](session-relationships.md) selects a shared
SQL model coordinating native children, trusted v0 creator links, forks,
`/btw` and other relationships. [Plan 176](../docs/tactical/176-durable-session-relationships.md)
tracks migrated sources and remaining qualification. Claude, Codex, Grok, OpenCode and Antigravity application reads
use this durable model; retained provider paths are described below.

## Identity contract

The parent YA URL session ID remains canonical. Claude child transcript IDs and
Codex child thread IDs are provider-native handles used to find child content;
they must not become top-level `AppSessionSummary` rows, URL session IDs, or
process identities merely to make the child visible.

This differs from a provider session tree. A tree projects parent links within
one provider transcript. Provider child sessions are separately executed work
launched by a parent tool call, possibly with their own provider transcript.
They also differ from YA-owned `/btw` asides, which are real YA sessions with
their own canonical YA session IDs.

`ProviderChildSessionSummary` is the shared navigation shape. It carries the
provider-native child ID, canonical parent ID, launch tool-call ID and provider
description/type when available. `ISessionReader.listProviderChildSessions`
is the provider boundary that supplies native summaries. Application process,
collection and detail projections resolve the bound native parent/root once and
replace the returned parent id with the canonical YA id. Stored unbound parents
do not enumerate an ambient same-string native parent; child handles remain
native beneath the public parent-scoped `/agents/:child` route.

## Who may open a child

A child page is authorized through its parent, so a reader returns a child only
when it belongs to that parent. An `agentId` that is not a single path segment
(a separator, `.`, `..` or NUL) answers 400 and reaches no reader.

- **Claude** gives each session a directory of its children, and serves only
  regular files that really lie in the parent's own. A link, or a directory that
  is one, is neither listed nor opened, even when it leads to another session of
  the same project. Older layouts put every session's children in one
  directory; there the child's first records must name the parent as their
  `sessionId`. A child that names another session, or none, is neither listed
  nor opened.
- **Codex** keeps every project's threads in one root, so an id proves nothing.
  The child must have run in the parent's project, or where one of the parent's
  own turns ran. Turns a fork inherited do not count, and neither do any turns of
  an older fork that copies its source without marking where the copy ends. Then
  its native parent headers must lead to the parent, at any
  depth. A fork also opens a child that its own history, including inherited
  history, launched. Any other id answers 404.
- **OpenCode** checks the parent recorded where the transcript is read from: the
  database, else the older JSON files, else a CLI export. They can disagree about
  one id.
- **Other providers** check their own parent records.

## Codex live notification ownership

Codex subagents share the app-server connection with their parent. A native
child can send command items, token usage, agent text and turn completion on
that connection with its own `threadId`; these frames have no Claude-style
`parent_tool_use_id`. Transport membership alone does not make them parent
messages or relationship evidence owned by the parent.

The Codex adapter checks an explicit thread id against its actual native root
before turn-id resynchronization, usage updates, background tracking and SDK
normalization. `thread/started` uses its nested thread id. Foreign-thread
frames follow the existing raw diagnostics policy, while global notifications
without a thread id retain their existing handling. Child requests and parent-owned delegation
items are unaffected. This prevents a child's command from being relabelled as
a managed parent's live Bash call. Native child headers and the child's own
transcript remain the discovery/content authorities.

The existing current-native child scenario now makes the actual child execute
a command through the scripted model endpoint. The command must be in the
child's native persistence and absent from the parent's Process stream; parent
wait/completion and the reopened SQL relationship projection still pass. No
new native startup or paid model call is added. The assertion fails before the
thread boundary and passes after it.

## Provider persistence

Claude's current SDK stores child JSONL and metadata sidecars below
`<native project session dir>/<native parent session id>/subagents/`. The metadata sidecar
is authoritative for `toolUseId`, description, agent type, and spawn depth.
The older project-level `subagents/` and `agent-*.jsonl` layouts remain readable
for inline transcript compatibility, but do not provide enough parent scope for
the navigation summary contract.

Claude's SQL acquisition reads only the exact physical parent's directory and
bounded metadata sidecars (64 KiB each), never the parent or child JSONL body.
Native children keep the physical `subagents` directory as their identity
scope. A failed or missing parent is unavailable, while an existing parent
without child files can establish an empty observation. Missing or malformed
optional metadata makes the observation partial and preserves previously
accepted titles and launch anchors. Scope ownership must survive merged
readers, including nested merges; a failure in the selected scope cannot fall
through to another root containing the same native id.

This directory proves ownership by the native session. `spawnDepth` is display
metadata; it does not by itself prove which internal agent launched another
agent. Deeper actor-to-actor nesting needs independent native evidence and
remains unqualified by the direct-child scenario.

Codex stores a child as a separate rollout. Its own immediate-parent header
proves structure, with bounded nickname/role/depth metadata. Current v2 native
`SubAgentActivity` start records correlate the launch call with the child id;
older `spawn_agent` outputs also carry a native id. Review/compaction and
internal delegates remain outside the qualified navigation source. Those records enrich launch
anchors, but copied fork history alone cannot establish parenting. Child
rollouts remain excluded from top-level session and project counts.

Grok stores `SubagentMeta` at
`<parent session dir>/subagents/<id>/meta.json` and a sibling child session
directory under the same encoded cwd. `child_session_id` equals `subagent_id`.
`GrokSessionReader.listProviderChildSessions` reads only those metas.
`getAgentSession` replays the child's `updates.jsonl`. Those child ids are
excluded from Grok top-level `listSessions` / `listSessionFiles`. Fork
`parent_session_id` on `summary.json` is not a subagent link.

Grok application enrichment uses the durable SQL source. Its explicit sidecar
parent/child ids must agree with the physical parent's canonical native header;
failed, oversized or copied mismatching metadata never establishes an empty
set or a new parent. The [Grok owner](grok.md#native-source-identity-and-observation)
defines its bounded acquisition and internal watcher channel. Existing legacy
top-level child exclusion still has its native metadata reader; migrating that
consumer is separate from nonblocking enrichment.

OpenCode application enrichment also reads accepted SQL facts immediately.
Its native 1.x `session.parent_id` proves the immediate parent; copied Task
parts and native fork history do not. One read-only statement acquires the
selected parent, descendants and necessary ancestors from a committed native
SQLite snapshot. A WAL-only change is visible without a changed main-file
mtime. Legacy JSON headers remain readable in their existing native namespace;
current database rows take precedence over frozen headers for the same id.
Missing/unreadable stores never establish an empty observation. Older schemas
without parent ids and malformed/cyclic metadata remain partial. Independently
valid siblings can still be accepted, and source loss preserves history.
Descendants keep their immediate parents rather than being flattened beneath
the viewed root. The [OpenCode owner](opencode-backend.md#durable-child-relationships)
defines bounded legacy acquisition and native observation.

Actual OpenCode 1.18.9 nesting is qualified at depth two with an explicit
fixture-only Task permission and depth setting. A grandchild stays beneath its
immediate child parent in SQL and parent-scoped content reads; it neither
becomes a direct root child nor a top-level session. A refused deeper Task
allocates no fourth session or structural edge. The default child Task policy
and production depth selection are unchanged; broader depths/platforms remain
separate qualification.

Antigravity (`agy` 1.5+) records subagent lineage in its sibling
`conversation_summaries.db` (`parent_conversation_id`, `agent_name`,
`nesting_depth`, `title`) while storing child `<uuid>.db` files beside parents
in `conversations/`. `AntigravitySessionReader.getProviderChildSource` reads
bounded read-only SQLite snapshots (using indexed wave BFS when SQLite plans an
index seek, or a source-row-capped fallback otherwise), preserves immediate
parents for nested descendants, treats a missing summaries index as unknown, marks truncated/older-schema/cyclic observations as
partial, and derives running-child freshness from local `.db`/`.db-wal` mtimes
when `last_modified_time` holds the `0001-01-01` sentinel. Companion summaries
DB/WAL events coalesce across active parents on the reader and update activity
overlays without SQL commits when structure is unchanged.
`AntigravityTranscript` normalizes `invoke_subagent` to `spawn_agent` so
existing clients render inline expand and Open links with no wire change;
`getAgentSession` authorizes only verified descendants of the parent (revalidating
before returning) and shows the latest page of the child's brain log, running
or settled, without starting ACP; a settled child whose log is missing or
unreadable shows one row saying so
([history YA cannot show](antigravity.md#history-ya-cannot-show)).
`getAgentMappings` correlates
already-loaded calls against bounded `brain/<parentId>/.system_generated/logs/transcript.jsonl`
tails anchored to the physical native store and cross-checked with
`conversation_summaries.db`.

## Status contract

`ProviderChildSessionSummary` carries a live status overlay with three
readings:

| Fields | Meaning |
|---|---|
| `status` | `running`, `completed`, `failed` or `interrupted`, as the provider reported it |
| `settled: true`, no `status` | The provider reported that the child stopped, but not how it ended |
| neither | Unknown. Clients keep the three-minute activity inference |

Only positive evidence sets a field. A child that no record names is unknown,
never finished: the activity inference is wrong for at most three minutes,
while a running child shown as finished stays wrong.

`providerChildStatus` in `@yep-anywhere/shared/provider-child-status` is the
only derivation. The server applies it to every projection of children, and a
client can apply it to a newer `providerRetention` from the session liveness
stream; it replaces an earlier overlay. It joins on the native child id, which
is the Claude `local_agent` task id, the Codex child thread id and the
Antigravity conversation id. In order:

1. A state in the record's [`subagents` list](provider-wait-and-background-work.md#subagent-states)
   decides. A reported end precedes removal of the work item.
2. Otherwise a `subagent` item among the foreground waits or background work
   means running.

For a Codex child both come from the one tracker that watches the child's own
thread, so its list also covers what the parent's thread never reports: a
failed or aborted child, a follow-up run, and a child that outlives the
parent's turn. The status its rollout suggests is only the page's fallback.

The overlay needs a live process owned by this server. A terminated or dead
process, an external session and an unowned session give no evidence; the last
record of a dead process still lists work that died with it. After a server
restart the reattached host worker supplies its own current record. It sends
that once with the attachment and once with the last replayed event, for a
server that resets the record on every event; the other replayed events carry
none.

The overlay reads memory. It opens no transcript, writes no SQL and starts no
native reconciliation: it reads the provider's record with `reconcile: false`.
Collections apply it per request, after any cache of the rows. It is not part
of the stored relationship facts and a status change publishes no structural
update; it republishes the row-only `session-provider-phase-changed` event and
advances the token that conditional collection reads compare.

### What a client shows

`providerChildDisplayStatus` in the client's `lib/providerChildStatus.ts` is
the only place that turns those fields into a shown status. The composer rail,
the sidebar outline and its count, session cards, Agents and transcript launch
rows all use it, and no component decides for itself. Inbox rows carry no native children; their
provider phase shows that work.

| Reading | Shown |
|---|---|
| `status` | Running, Completed, Failed or Interrupted, whatever the parent's turn or the clock says |
| `settled`, no `status` | Finished |
| neither | Running while the parent is in a turn and the child was active in the last three minutes of that turn, else Finished |

"Finished" says that a child is not running and nobody reported how it ended.
The last reading is the fallback for older servers, for providers without
lifecycle evidence and for unowned sessions:

- An approval or question is part of the turn. A parent that is idle and only
  retained by background work is not in a turn.
- A child whose last activity precedes the turn is not revived by it. The turn
  start is the time of the last state change in server-reported liveness. It is
  not used after an approval, which changes the state in the middle of a turn;
  then only the three minutes apply. A stream without liveness (an older
  server) takes the time from the process list, when that has it.
- One timeout per surface ends the window. A reported status arms none.

The open session overlays its liveness stream on its children, so a change
shows without a session or process read. Only server-reported liveness is
evidence; liveness the client infers from stream activity is not. Until the
stream connects, the summary's own status stands, which keeps a reload from
passing through another state. A session read names the owner but not its turn,
so on a page load a child of unknown status has no row until the stream opens,
and its transcript launch row says only **Launched**.
Children with a reported status do not wait for it.

The record belongs to one process and is the authority while that process runs.
When the stream breaks, the last record stands whole, running and ended children
alike, until the stream reports again. Child state changes do not refresh the
session detail, so its summaries are usually older. When the process is
replaced or the server no longer owns the session, the record is dropped
entirely and the summaries stand. A summary's own `running` does not outlive
the process it was read under, and a later resume does not bring it back; a
new read does.

A server that restarts is not evidence that the process ended. It hands a
hosted process to the provider host, and reports the ownership `none` with
`unconfirmed: true`, on the session stream's `complete` event as well. A client
whose stream broke marks its own ownership the same way when the read that
follows gets no answer or any error but a 404: only an answer about this session
confirms that no process runs.
Until the server names a process or says `none` without that mark, the last
record and the parent's last known turn stand. The server listens again only
after it has reattached its processes, so its first answer is final. That
answer carries the ownership and the child summaries together, and the client
applies both at once. A process that ended is never marked, and settles at
once.

One lost read must not keep that record forever. While the ownership is
unconfirmed, every successful read of the session settles it, transcript and
metadata reads alike, with the children it carries. Evidence is ordered by when
it was asked for, or when a live event arrived, and not by when an answer came:
an answer older than the evidence in hand changes nothing, neither the ownership
nor the composer. A `none` that came from a read therefore yields to a later read
that names a resumed process, which reattaches the stream. A failed read
after a reconnect asks for a transcript catch-up through the existing throttle.
A page that was parked during the reconnect settles with the catch-up that
opening its session watch makes. There is no timer for this: while the server
answers nothing, the last record stands.

The session detail and the process list both carry summaries; the response
received later supplies them. A read whose contents are unchanged is newer all
the same.

Lists have no liveness stream. A child state change refreshes the session's row
but not the process list, so a row and the process list each keep the time they
were read and the newer one supplies the children. Neither source is requested
again for this. In both places a present list counts even when it is empty; an
absent one is unknown. A collection stream republishes its whole window when one
row changes. Only the rows in that update count as read then, so a window
holding an older copy of a session cannot bring its children back.

The process list follows `session-provider-phase-changed` instead. The event
carries `subagents`: every child that the live process reports on, with its
state, as a list read at that moment would show it. The client applies it by id
to the listed process's children, and to an older row of that session. A list
requested after the event arrived replaces it, and one requested before does
not undo it. The field is absent when no live process reports, when more than
`PROVIDER_SUBAGENT_STATE_LIMIT` children are named, and on older servers. The
event then drops `running` from a child only when a `background` phase carries
its complete list of held work and does not name the child; no other phase names
the children, so an ended one can keep `running` until the next list read.

Each status is a word, or a mark with that word for screen readers. Color never
carries it alone. `ProviderChildStatus.tsx` owns the words and the badge.

### Child page status

`GET .../agents/:agentId` starts from the status its reader infers from the
transcript. The live record then outranks it:

- A reported status is the page's status at once, even over a transcript that
  says otherwise.
- A child reported stopped without an outcome keeps a finished transcript's
  status; an unfinished transcript reads as `interrupted`.
- When no record names the child, an unfinished transcript reads as running
  while a live owner is in its turn, the session is externally active, or the
  transcript's last record is under three minutes old, and as `interrupted`
  after that. A terminated owner counts as no owner.
- Only a status inferred from a transcript ages (Claude and Codex). One the
  reader took from a native record, such as Antigravity's summaries, stands.

A Claude transcript has no closing record. Its last user or assistant row
decides: a text row with `stop_reason: "end_turn"` completes it, an API error
row fails it, and a tool call, tool result or thinking-only row leaves it
unfinished. A Codex rollout takes the state of its own latest turn: an aborted
turn is `interrupted`, and a recorded error is `failed`.

### Inherited history in a forked Codex child

A forked child's rollout begins with a copy of its parent's history, including
the parent's own header and interrupted turn. The child page and its status
exclude that prefix. The boundary is `subagent_history_start_ordinal` in the
child's own header, a position in the per-record `ordinal`. Header and records
come from the same read. Without that field, or when the records' ordinals do
not strictly increase, everything is shown. A child whose rollout references
its history instead of copying it is read without its own header, so its page
also shows everything.

### Codex child names

A Codex child is named by the last segment of its native `agent_path`, which is
the task name the parent chose, then its nickname, then its role. Summaries and
the child page use the same name. The name is part of the child's structural
version, so a title stored under an older rule is replaced at the next
observation.

## Presentation contract

Every reader returns children most recently active first, through the one
`sortProviderChildSessions` owner in `sessions/types.ts`; a merged reader
re-sorts across roots rather than concatenating per-root runs. Surfaces present
that order as given.

Provider child summaries are nested beneath the parent process on **Agents**.
Session-list cards repeat the child descriptions. Both mark a child that is
running, failed or interrupted. A compact sidebar row keeps
its number-only count pill, which counts running children, and, only when children exist, adds a disclosure
button. The outline is collapsed by default; expanding it renders child
title/type links beneath the parent without navigating the parent row.

The outline is a dense sub-list, not a second session list. Its row height,
the disclosure chevron, the overlay menu, and the unread dot all derive from
`--sidebar-row-min-height`, so a session with subagents is exactly as tall as
its siblings in either sidebar density. The indent is shallow, and the gutter
it creates carries a per-row activity rail: the freshest sibling is accented
and full height, siblings within five minutes of it are half-tinted, and older
ones stay muted. Those levels are relative to the freshest sibling rather than
the wall clock, so the rail repaints only when the summaries change and needs
no per-minute timer. A running child shows the pulsing dot instead of the
rail, and a failed or interrupted one names that in place of its type. The row
title carries the status and the absolute age. The
pill's tooltip begins with an explicit "N provider subagent(s)" label, followed
by the child descriptions. The pill uses ordinary sidebar text sizing and
retains a visible gap before the project label; neither glyph density nor title
truncation may make the count or project name overlap. A read row uses a quiet
grey pill; the existing session unread state strengthens its fill and weight,
then viewing the session settles it again without a separate child-count
acknowledgement state. The session's hover card shows over its own row only,
not over the disclosure button or the open outline.

Under a [project boss](project-boss.md), whose row opens to the sessions it
holds, the native children have a disclosure of their own above those sessions:
"N subagents". It starts closed, shows how many are running while closed, and
opens by itself while one of its children is on screen. Opening or closing it
leaves the sessions alone. Its **×** hides the ended children, never a running
one, and is the same clear as the [composer rail's](#unified-composer-rail)
**Subagents** ×: either one takes effect in both at once, and in this browser's
other tabs. A child that is new, or active after the clear, shows again. With
nothing left to show, the line is gone. A cleared child that is on screen stays
listed until the reader leaves it. Other rows, and a boss with no sessions under
it, keep their single outline, which has no ×.

### Transcript launch row

`SubagentLaunchRow` is the only row for a native subagent launch: Claude's
`Task`/`Agent`, Codex's `spawn_agent`, and the Antigravity, Grok and OpenCode
calls mapped to them. The two tool renderers only translate a provider's record
into its fields.

The row joins its child by identifiers only: the launch call id in the child's
summary, else the child id that the result, a live child frame or the
agent-mapping route names. Two children can share a name, so a name never joins
them. A Codex answer names only the task, but Codex reports the call id next to
the child's thread id when the child starts. That reaches the summary as
`toolUseId`, and the server adds the thread id to the call's result. It adds the
model that Codex reports there too, which the row shows when the call names
none.

A child's own record that names the launch call proves that the call started:
the row then takes its status from the child and keeps Open, whatever the call's
result says. Without such a record a refusal outranks every association: a call
that Codex refused, or that was declined or invalid in Claude, started no child
and never offers Open. A child that launched and then failed or was interrupted
keeps its link.

Claude answers a call that was stopped while it ran with the words of a declined
one ("User rejected tool use"). Only the full text of the answer adds that "this
call was stopped while running". Such a launch reads **Interrupted**, not
declined, also when no child is known.

Codex streams neither the `spawn_agent` call nor its answer, only the start.
The live conversion turns the start into that call and answer, under the ids
that the saved messages have, so the row appears at once and the saved call
later replaces it in place. The row also makes the other activities redundant:
YA shows no notice for `started`, `interacted` or `completed`, live or on
reload. `interrupted` stays a short notice with the child's name.

The client asks the mapping route once after a load if a launch is unmatched,
and again only when an unmatched launch ends or an unclaimed child appears. An
empty or failed answer waits for the next such change. The lookup and the row
read a launch's result with the same code, so quoted text cannot pass for a
child id. OpenCode depends on this route, since its summaries name no launch
call.

Name and type come from the child summary, then from the call. The status is
the one [every surface shows](#what-a-client-shows). A row that already joined
a child follows it through later runs too, as the rail does. The row adds only
what the call or the saved transcript can say:

- An outcome in the call's own result, such as `completed` or a refusal,
  replaces an unreported or **Finished** status.
- So does the outcome in the latest `<task-notification>` that Claude saved in
  the parent's transcript, also when only that and the launch name the child.
  It no longer counts once the parent messaged the child again or the child was
  active after it. Claude saves it after the child's last record. It names the
  call whose run ended and decides only that call's row, so the end of a run
  that another launch or a message started leaves the row at **Finished**.
- **Running** while the call is pending and its child is known; **Launching**
  before that.
- **Launched** once the call returned, while nothing is known of the child: a
  background launch returns at once and says nothing about the outcome.

A live report on a child id counts before that child has a summary.

A refused launch reads failed, shows the provider's words and offers no Open.
Codex does not flag such a call: any `spawn_agent` answer that is plain text,
other than Antigravity's acknowledgement, is a refusal. Model, duration and
tokens appear only when reported. The child's final answer, where the call
returns it, is readable in the row's disclosure; its transcript is on the child
page only. A row whose body was
[trimmed](conversation-view.md) shows the launch name and no status until the
body loads.

Codex encrypts the `message` of `spawn_agent`, `send_message` and
`followup_task`. The transcript projection drops that argument when it is an
encrypted token of any length, so no row, tooltip, search, copy or expanded view
presents it.
Developer debug data and shared transcripts keep the raw record as before:
there it is opaque provider ciphertext, not presented as a prompt.

The calls to an existing child, from `send_message` to V1's `close_agent` and
`resume_agent`, are one line each: what was done, to which child, and the
outcome when it is not the expected one. The past tense needs a call that took
effect. Codex refuses in plain text without flagging an error, and answers an
interrupt of a child that had already ended with that child's status; both keep
the plain verb ("Interrupt") beside the reason. Details such as each agent's
name in a list or a wait stay in the raw view.

Rows read children through `SubagentLaunchContext`. Its value changes only
when a row could show something else, not on each liveness update.

A child's own frames never enter the parent's transcript. `isChildFrame`
decides, once for every way in: the stream, the live-history fallback after a
reload, catch-up and older pages.

The parent session header has no provider-child control and the session has
no managed child window. The composer rail, sidebar outline, session-list
cards, Agents and the transcript's Task / spawn-agent rows provide navigation.

### Unified composer rail

The session composer shows a collapsed Subagents rail when the session has
native provider children or [v0-created sessions](session-relationships.md#creator-ids-on-session-summaries).
The rail is always on, uses no space for an empty inventory, and yields its
space to a composer approval or question. It stacks with the provider phase
bar above the same composer collapse handle.

A [project boss](project-boss.md) shows its current workers in **Boss of**
and native children separately in **Subagents**. Creator records provide
worker details but cannot put an archived or removed worker back on the roster.
Collapsed, **Boss of** sits on the composer's top edge and takes no height.

Active rows put approvals and questions first, then sort by newest activity.
A v0 child counts as active while its server-owned process is generating,
waiting for input or work, or retained for background work. A native child
counts as active while its [shown status](#what-a-client-shows) is Running,
including after the parent's turn ended. Ended and idle rows sort unread first,
then newest activity. They appear under an inline disclosure when work is active
and directly in the expanded rail when all work has ended.

The collapsed header counts every row once and leaves out zeros: "1 active ·
1 failed · 1 interrupted · 2 finished". Finished includes completed children and
idle v0 sessions. A single active row shows its title instead and names its
status for screen readers. A child changing state never changes the height of
the rail. The [provider phase bar](provider-wait-and-background-work.md#contracts)
above it leaves out work that the rail shows as running.

Rows link to the child's own session. Native rows use the parent-scoped
read-only page. A v0 child opens its ordinary session, whose header has a
“Created by:” return link with a “v0 session” badge. The rail uses retained
summary and live process updates. On supported servers, a resolved superuser
can also see older local v0 children from one bounded outgoing relationship
page. A creator outside the loaded summaries can use the matching incoming
page to resolve its project. These lookups do not poll. Other principals and
older servers use the child facts already present in their session views.

Child links on Agents, session-list cards, the compact sidebar outline, and the
Task / spawn-agent "Open" control navigate to the read-only nested page
`/projects/:projectId/sessions/:sessionId/agents/:agentId`. It uses the
existing `GET .../agents/:agentId` loader and adds no capability. The parent YA
session ID stays in the URL; the sidebar highlights that parent while the child
page is open.

The nested page is the regular session shell rather than a page-only layout:

- The 44 px session header carries the overlay-sidebar opener on narrow
  layouts (the desktop sidebar keeps its own toggle), the project breadcrumb,
  the child title (the parent's summary title for it, as on the launch row,
  else description, else agent type), an agent-type badge when it differs from the title, and the
  parent's provider badge when the parent summary is known.
- A compact bar under the header links back to the parent ("Subagent of:" and
  the parent's title, or a generic label before its summary loads), with a
  Read-only badge and the child's status in the words of the launch row.
- The transcript renders through the session `MessageList`, with the parent's
  project path for file links. Loading, failure and empty transcripts are
  stated in place; the return links stay available in every state.
- A read-only notice with an "Open parent" link takes the composer's place
  below the same hairline that separates the transcript from the composer.
  Provider children have no YA input channel, so there is no composer.

Until the first read succeeds, and while the loaded child reports running or
pending, the page reloads it when the global activity stream reports a change
to a file naming that child, a process, session, phase or status update of the
parent, a reconnect or refresh, or a newer summary timestamp for that child.
Reloads coalesce to one in-flight read and one follow-up, wait while the tab is
hidden, and keep the shown transcript on a failed refresh. Watching stops once
the child settles. A settled child can get another turn: when its summary turns
to `running` or shows newer activity, the page reads once more and resumes
watching if the child is live. If that read fails, it keeps watching until one
succeeds.

Two single delayed reads cover what no event announces; neither repeats until
an event asks for another read. The page rereads 3 s after it first sees a
settled status, because the final records can reach the file after the
reported end. While the child reads as live, it also rereads once the
three-minute activity window has passed, because an unowned child that goes
quiet causes no event. The page adds no polling loop or stream. A child the
activity stream cannot observe (for example, for a limited principal that does
not receive file events) otherwise refreshes only through parent events or a
reload.

This is not optional YA-novel behavior under
[vanilla-defaults](vanilla-defaults.md): it restores visibility for work the
user explicitly caused through a first-party provider feature, and it adds no
new action or provider state mutation. A future interactive child-management
surface would need its own capability and default analysis.

## Freshness and resource use

Child discovery is filesystem- and rollout-backed; it does not spawn a provider
runtime. Claude JSONL and metadata creation events are both classified as
`agent-session` changes. The retained process snapshot also revalidates for
generic process and session progress, including `session-updated`; therefore a
provider-child implementation must make unchanged transcript versions cache
hits and must not turn ordinary token/file churn into a full parent-transcript
parse. Child creation may invalidate the bounded child projection. An append
with no child lifecycle record must cost at most incremental append inspection,
not a replay from byte zero.

Claude, Codex, Grok and OpenCode application detail, metadata, incremental catch-up and older pagination
read accepted profile SQLite facts without awaiting native acquisition. Unknown
or partial-empty observations omit enrichment; an accepted empty observation
returns `[]`. Known facts survive restart, missing native files and failed
reads. A later metadata event patches children without replacing messages,
scroll memory or the composer draft. Process and collection projections consume
the same SQL facts through the stored scoped native binding. Stored activity
times describe the last structural observation. Current activity overlays do
not become durable merely because an unrelated sibling changes.

An exact indexed native binding remains authoritative when its reader is absent,
retired or rejects that storage scope. Return that binding's accepted SQL facts,
including known empty versus unknown, without bare-id discovery or registration
of a mismatched source. A same-string parent in another native store cannot
replace those facts. Only an explicitly unindexed legacy lookup may retain the
older reader-only path.

One profile coordinator owns a bounded source queue and finite coalesced work,
with no per-session timer. Explicit detail demand and native file observations
schedule acquisition outside request context. The Codex adapter reuses the
shared header catalog instead of reading the parent body. Source validation
checks the catalog identity, logical child version, watcher epoch and pending
changes; another reader consuming an invalidation cannot make stale proof
current. Incomplete enumeration stays partial across cache hits. Child facts
and discovery progress commit together in bounded SQL transactions. Ordinary
child mtime changes overlay activity from the catalog without SQL commits or
metadata broadcasts; only structural changes publish. File changes coalesce by
scope and target the proved current/previous parents. First list-only reads
register finite acquisition, including revalidation after restart. Subsequent
accepted reads return SQL immediately. For an already registered parent, a
request after 30 seconds may schedule one bounded metadata refresh; concurrent
requests coalesce with native events and foreground demand under the same
128-source/two-worker ceiling. Queued foreground/native work runs before aged
metadata work; already running acquisitions remain finite. Age alone schedules
nothing, and there is no per-session timer or added watcher. Normal native
observations remain the prompt update path. Unwatched private scopes can
remain stale until the next aged request or explicit fresh demand. An explicit
corrected native parent supersedes that child's older structural observation;
absence from a later enumeration does not erase historical facts.

A request-driven metadata refresh may inspect only the exact parent's native
metadata. Claude and Grok read that parent's child directory and sidecars;
Grok never falls back to project/root enumeration in this mode. OpenCode reads
the selected native SQLite lineage without loading its legacy JSON catalog.
Codex uses the pinned native `state_5.sqlite` parent index only as a locator,
then reads bounded, terminated, plain child-owned headers in the exact
physical session scope and project. Cross-project child headers are withheld
by this partial refresh. Attached actors whose own creation-parent header
differs are withheld. Parent bodies, prompts and provider-wide walks are not
inputs. A missing/older Codex index, nonconventional session-root layout or
custom SQLite-home location without a scoped locator can leave this cheap
refresh stale or unavailable; ordinary foreground discovery remains supported.
[Codex's native thread index](../docs/research/codex-native-thread-index.md)
records how Codex writes and repairs that index. The sessions watcher also
reads it as a change signal
([thread-index change hints](codex-metadata-scanner.md#thread-index-change-hints));
a listing role is proposed, not adopted.
YA never borrows an ambient SQLite-home override for a different native scope.

Native SQLite connections are read-only, finite acquisition leases with reused
statements; SQLite may create WAL/SHM reader sidecars. File identity and fresh
logical selected rows fence replacement and WAL-only changes; bounded
own-header proofs fence file replacement while allowing ordinary body appends.
Reader retirement releases pending leases. Codex locator observations and
OpenCode's SQL-only refresh are partial, so they cannot certify an absent
legacy child or turn unknown into accepted empty. Metadata progress has a
separate checkpoint from full discovery and emits the existing metadata event
only when child facts change. Unsupported or failed cheap reads preserve
accepted facts and never escalate into a provider-corpus walk. Newly available
launch metadata may request ordinary finite discovery when cheap refresh is
unavailable or misses verified already-read anchors. Aged reads still publish
partial positive facts without escalating. No new client contract is used.

Claude reuses the existing provider FileWatcher and its native-root hint.
Aliased watch roots must resolve to the bound physical scope before accepting
events. Child creation/deletion and sidecar changes schedule reconciliation;
an event naming only the exact parent or `subagents` directory does too. Some
native watchers collapse a newly created subtree to that directory event.
Ordinary child appends update a bounded activity overlay without SQL writes or
metadata broadcasts. The coordinator retains at most 128 pending native events
and shares two workers with acquisition. Overflow requests a finite source
refresh, and pending acquisition can progress during sustained event traffic.
Fresh requests share the registered reader lifecycle and its activity overlay;
they do not replace it with an empty factory instance or overlap acquisitions.
The watcher's initial baseline hands over once to registered source acquisition,
so a child created between a first read and deferred watcher activation is
reconciled without waiting for another native change. This is an internal
notification, not a client wire event or recurring scan.
Retiring a reader fences later batches and releases its source registration;
durable progress resumes after the last committed batch. Root locations outside
the configured provider watcher still reconcile on explicit detail demand;
continuous observation of those private roots remains separate qualification.

Direct Codex reader calls now use that same validated native header source.
There is no separate parent-body child projection or its process cache.
Explicit fresh reads share header acquisition, while synchronous accepted reads
perform no I/O and start no background work. Cold, expired, invalidated or
partial-empty header state remains unknown until explicit freshness is requested.
The application still uses durable SQL immediately; reader acceptance is a
native-adapter boundary, not another durable read authority. If unrelated
streaming invalidates both finite fresh attempts, the raw adapter preserves its
last proved view rather than returning a false empty list. Native read loss is
tolerated, and retirement returns no raw data. This historical fallback is never
used to publish SQL; durable acquisition still requires current source proof.
Raw project discovery checks the parent's cwd, while an already authorized
exact binding remains valid when its original YA project differs from a
fork/worktree's native working directory.

Own native parentage establishes structural visibility even when the parent's
launch record is missing, unfinished or lost to a rewrite. Titles, roles and
depth come from the child's native header. Already-read verified mappings can
supply launch anchors; an explicit agent-mapping request can acquire older
anchors independently. Accepted anchors are historical hints guarded by the
cached header's size/activity; pure accepted reads cannot revalidate file
identity. Fresh acquisition and SQL publication retain their physical-file
fences. Listing children never starts that parent-body read.
A fork that also explicitly carries a qualified native parent can have both
lineage and child relationships; copied launch history alone proves neither.

`pnpm --filter @yep-anywhere/server benchmark:codex-child-projection` now runs a
metadata/SQL diagnostic with automatic host evidence: twenty cold reader callers,
205 children and an 8 MiB parent, empty transcript caches, indexed SQL reads
and reopen after native content deletion. A negative control qualifies the
stream counter: Node verifies zero measured body streams; Bun reports the
counter unavailable when its module bindings cannot be intercepted. The
historical parent-body projection benchmark is retired. The
[older startup investigation](../docs/tactical/089-main-thread-startup-cpu-investigation.md)
explains why replaying parents from process snapshots was unacceptable. Current
detail scaling and restart evidence remain in plan 176.

The retained global session collection joins accepted SQL children using the
catalog's exact native id and storage scope after public-id projection. A
managed creation can use its SQL native binding before a catalog row exists.
An unscoped legacy catalog row does not guess a binding. These reads neither
open provider persistence nor register discovery, and still distinguish unknown
from accepted empty children. Only the authorized, filtered response page needs
child SQL queries; Inbox performs none. A new collection read sees structural
publication even when the native catalog generation has not changed.

The lazy agent-mapping route merges fresh native mappings with accepted SQL
launch anchors. Fresh non-placeholder anchors and provider aliases win; SQL
can restore missing anchors after source loss or replace an agent-id placeholder.
Ambiguous stored child or call ids produce no guessed mapping. Missing native
files do not erase stored anchors. Native failures still fail when no accepted
observation exists; accepted facts remain available when native reads fail.
This preserves pending-child discovery for existing clients without changing
the mapping response or requiring a new client preference. Actual native
fresh-plus-SQL launch anchors are qualified for Claude and Codex variants.
Grok and OpenCode currently publish no SQL launch anchor.

Codex lazy mappings and direct child projections share the audited native
started-item interpretation, including its legacy output fallback. Only a
started record correlated with an observed spawn call supplies an anchor;
interaction/completion records do not. Candidate outputs use parsed call-id
lookups rather than scanning every prior launch id for every output.

Already-read terminated parent records, including positive records in bounded
windows, may enrich SQL children. Empty or partial windows never certify
whole-file absence. The bounded relationship coordinator subscribes to exact-
parent metadata handovers while that native source is registered and releases
them with the reader. Discovery never starts another parent-body read to
acquire optional launch ids. An anchor is accepted only beside the child's own
scoped parent proof. Copied fork history cannot introduce a structural edge.
Stable native file identity/version checks and a bounded plain-file footer
check fence new durable extraction. Known historical anchors may survive
ordinary appends in that physical file. Replacement, unavailable enrichment
and source loss preserve accepted SQL history rather than fabricate an empty
set. Unterminated start records are not accepted by the lazy reader. Activity
with unchanged anchor sets does not notify the coordinator. Historical
metadata comes from the exact scoped SQL edge when the transient parser cache
is absent; it never supplies native parent proof. Validation reuses the
observation without repeating SQL lookups. A registered source remembers
accepted hints only for currently observed children, refreshing them when
transient native enrichment disappears before its newly emitted anchor was
remembered. Unchanged child versions retain their SQL revisions. A lazy read
can return its terminated prefix during ordinary same-inode growth without
caching that reply as complete-file proof. Physical replacement or shrink
remains a failed read. SQL stores bounded launch ids alongside native header
metadata, excluding delegated prompts and outputs.

All Claude reader sidecar consumers require a regular metadata file of at most
64 KiB, with no-follow opening where supported. Mapping reads use it first.
A current sidecar launch id does not require a nonempty child transcript or
reading its body. Older sidecars fall back to streaming the first five header
lines after initial blank lines, retaining large legacy records with linear
chunk processing and without reading the rest of a long child. Invalid or
oversized optional sidecars leave that legacy fallback available. Retired readers return no fresh mappings.

The client also drops child frames that a server sends, as
[the launch row's section](#transcript-launch-row) describes. A frame that
names both its parent tool call and its child id records which child the call
started. Child content loads on the child page, through an endpoint that passes
the canonical parent ID into the reader, which makes current-layout discovery
parent-scoped.

The Agents projection still comes from the process snapshot. Project and
global session lists attach children for idle parents too. Indexed Claude,
Codex, Grok and OpenCode reads use accepted SQL child facts and schedule finite
acquisition independently when a source is available. They never wait for a
fresh native child listing. Unindexed legacy callers retain the reader-only
path. `providerChildren` is optional on those existing
payloads; an omitted metadata field preserves any already accepted children. The nested child page uses the existing agent-session GET and does
not add a capability. A later indexed historical projection may replace the
per-parent readdir, but list reads must not parse child or parent JSONL.

## Other providers

Claude is the first provider with the nested page and idle-list summaries.
Codex child rollouts already feed those surfaces: list attach and session
metadata use durable SQL facts, child content uses
`getAgentSession(childThreadId)`, and an unpublished cold miss stays distinct
from a published empty projection. Optionally overlaying live
`subagent_activity` text onto child detail while the parent is in-turn remains
open. Grok nested child discovery is landed: parent `subagents/*/meta.json`
feeds the existing page / idle-list surfaces, and child session dirs stay out
of the top-level Grok list. TUI tasks-pane kill remains out of scope.

OpenCode (including Copilot-via-OpenCode) stores task/subagent work as
sibling `ses_*` rows with `session.parent_id` (and legacy file-tree
`parentID`). `OpenCodeSessionReader.listProviderChildSessions` lists those
rows without walking messages. `getAgentMappings` maps parent `task`
parts to the child id so Task Open works. `getAgentSession` replays the
child's own messages. Child ids stay out of top-level OpenCode lists and
the session catalog. There is still no first-class YA `copilot` provider;
Architecture C live `subagent.started` events remain a later path.


### Owned Codex command evidence across API upgrades

The app-server adapter marks a live command only when the notification's
explicit native thread id matches its owned root thread, after the existing
foreign-child filter. This private marker lets internal relationship acquisition
withhold frames produced by older, still-running hosted workers. Presentation
correlation alone does not prove that an old worker attributed a frame to the
correct native owner. This changes neither provider-child membership nor its
public navigation projection; shell-launched harnesses remain a distinct
`launched_harness` relationship with command-observed trust.
