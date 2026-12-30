# Inbox

> Inbox is YA's session-attention view: it tiers sessions by pending input,
> active work, recent activity, and unread notification state rather than only
> by assistant replies awaiting response.

Topic: inbox

See also:

- [`agents-process-observability.md`](agents-process-observability.md) — the
  separate host process inventory and metrics surface.
- [`session-summary-fidelity.md`](session-summary-fidelity.md)
- [`session-catalog-observation.md`](session-catalog-observation.md)
- [`../docs/tactical/093-provider-session-reconciliation.md`](../docs/tactical/093-provider-session-reconciliation.md)
  — implementation handoff for install-gated provider catalogs and boot
  reconciliation.

## Route Contract

### Model and thinking display

Session cards keep their metadata on one stable-height bottom line. Project,
age, attention and current activity share the flexible left side; a compact,
display-only model/thinking badge stays at the right. Long activity text
truncates rather than wrapping or moving the badge. Phone widths use the
existing condensed model and effort labels, with the full values in the
tooltip and accessible name. Activity arriving or disappearing does not change
the line's height.

`modelConfig` is an optional Inbox response field. Live process model and
applied thinking/effort take precedence; stopped sessions use their saved,
last-applied launch settings. Unknown/default model identities are omitted.
No model catalog lookup, transcript parse or per-row request is introduced.
Missing effort does not imply Off or Auto: a known enabled thinking mode alone
shows On, and known effort alone can show its level. Off requires an explicitly
known disabled mode. With no useful settings, there is no badge.

This additive display has no capability advertisement. Supported older servers
(including v0.10.2 and v0.11.0) omit `modelConfig`; the client leaves the badge
out and sends the same existing Inbox request. A complete Inbox snapshot owns
these optional display facts; other collections cannot overwrite them, and an
incomplete catalog accepts newly observed healthy rows and tier moves, retaining
omitted rows as potentially stale within the existing twenty-row tier windows
rather than declaring them deleted. Fresh rows take precedence; fallback rows
and their model/phase details cannot accumulate during a persistent conflict. Missing
optional model/phase details preserve their last observation until a complete
snapshot supplies authoritative replacement. A catalogue failure/identity
conflict shows a nonblocking warning alongside readable sessions; it does not
show the all-caught-up empty state or hide healthy rows. A complete recovery
replaces membership normally and clears the warning. No new request or response
field is required: absent catalogue/error fields retain ordinary behavior.

### Client view filters

Inbox's **Started via** dropdown combines with the project filter across all
five session tiers. **All sessions** is the initial default; **YA UI** matches
web and desktop creation provenance, **API / automation** matches `api`, and
**Unknown / external** matches absent provenance. These describe creation
surfaces, not verified human or agent identity. Resuming a session does not
change its original provenance.

The browser remembers the last choice in localStorage, separately for each
server connection/source and independently of the project selection. It
restores the choice on return or reload; invalid stored values fall back to
All sessions. Unavailable storage does not prevent filtering in memory. The
selected choice stays visible; filtered empty results say **No matching
sessions** rather than **All caught up**. Servers without the existing
`session-creation-provenance` capability hide the dropdown and apply no source
filter, without overwriting the remembered choice.

Filtering changes displayed session rows and their section counts only. Shared
Inbox state, global attention badges, non-session Project Queue entries and
review outcome cards remain unchanged. This is a frontend view over the
server's returned, capped tiers; it does not fetch additional matching rows
beyond those caps.

### Active project pills

The global Inbox shows a pill row below its toolbar: **All**, then each project
with rows in the loaded tiers, by name. The row counts them before any view
filter, so choosing a project keeps the others on offer. It is the same in Flat
and Grouped: a project whose only session here is a parent from `parents` gets
no pill, because choosing it would show nothing. The selected project is always
offered, even with no rows, so it can be seen and cleared. At most eight
projects appear, keeping those with the most rows; longer names truncate and
show in full in a tooltip. Pills set the same project filter as the **Project**
dropdown, which stays and lists every project. A single project's own Inbox has
no pills. They need no server support.

A selected project without rows says **All caught up!** and that no sessions
need attention in this project. With a Started via or Labels filter as well, the
empty Inbox says **No matching sessions**.

### Grouped view

A **Flat | Grouped** control in the single-host Inbox toolbar chooses whether
sessions are nested under the session that created them. **Flat** is the
default: one row per session, as above. The choice is remembered in
localStorage per server source. Without the `inbox-hierarchy` capability the
control is hidden and Inbox is Flat, leaving a remembered choice unchanged.
Merged Multi-Host Inbox is always Flat.

Grouping rearranges the rows Flat shows; it requests nothing and hides none of
them:

- A tree sits in the most urgent section any member belongs to, in the order
  Needs Attention, Active, Background, Recent Activity, Unread (8h), Unread
  (24h). It takes that member's place there. Sections and children keep Inbox's
  stable row order, so a child changing phase does not move cards.
- With live work in the tree (needs attention, active or background), its
  topmost known ancestor heads it. An idle one is marked **parent idle**; a
  background one above a livelier child is marked **parent bg**. The card keeps
  the parent's own phase, activity and age.
- A parent from `parents` is in no tier, but may still be running or asking for
  input when its own row fell past a tier's cap. Its pending input, activity and
  provider phase decide how it is marked, and whether bulk Archive asks for
  confirmation. Only listed rows decide the tree's section.
- All listed descendants sit in one outline, whatever their depth, live ones
  first. Finished ones show **done · unread**, or **done** once read, and
  **also keep their own rows** in Recent Activity or Unread, so finished work
  stays directly reachable.
- With finished work only, the topmost session that is itself in a tier heads
  the tree, and nothing is repeated. An idle parent is not pulled in, so its
  finished children stay top-level rows.
- Children in no tier are never rows. `hiddenChildCounts`, summed over the tree,
  appears as **N hidden** on the card (not at phone width) and as **N other
  children not shown in Inbox** in the open outline. They may be finished, hidden
  by Inbox visibility, or live but past a tier's cap. View filters do not change
  that number. An idle session between the root and a listed descendant has no
  row and is counted.
- Creation cycles are cut at one member. A chain more than eight levels below
  its root continues as another tree.

View filters apply to parents as to any row. A parent that does not match is
not shown, its matching children become top-level, and an idle parent is never
shown without a listed child. [Inbox visibility](#session-labels-and-inbox-visibility)
applies too, by the parent's own state rather than its children's. Unless **Show
hidden** is on, a parent from `parents` is treated the same way when it is
`attention-only` without pending input, or `active-only` and idle. An
`active-only` parent that is itself running, past its tier's cap, still heads
its tree.

A card with children is the ordinary session card, with its menu, shortcuts
and selection, plus a strip that counts the children by state and previews an
only child. The strip opens the outline, whose rows link to each child.
**Expand all** / **Collapse all** appears while any tree has children.

A tree whose child needs attention opens by itself. Collapsing it dismisses what
its children ask for now, keyed by session and pending input type. The tree
opens again when another child asks, when the same child asks for the other type
(an approval followed by a question), or when it asks again after Inbox showed it
no longer waiting. Rows carry no request id, so a second approval that directly
follows the first does not reopen it. A dismissal lasts while the request is
unresolved, whatever filters or layout hide the child meanwhile. The rows of the
view on screen decide whether it is; the default view's stand in only until a
**Show hidden** that was just turned on has loaded. Open trees and
dismissals last only while Inbox stays open: after a reload or a return to the
page, an unresolved request opens its tree again.

Section counts and multi-select cover top-level cards. Outline rows are not
selectable, so no session has two selection keys, and archiving a selected
parent does not archive its children. The sidebar badge and browser-tab title
still count every session that needs attention.

### Live moves

A live update that moves a card to another section, in either layout, rebuilds
it there. Two things survive that:

- While a title is being edited in place, its card stays where it is, and moves
  when the rename ends. The rest of Inbox, and the card's own state, keep
  updating. Changing filters, layout or host ends the hold. If the session
  leaves Inbox or becomes a nested child meanwhile, only the title being edited
  stays: the card cannot be selected, and its outline drops children no longer
  listed under it.
- Keyboard focus returns to the same control on the moved card, so **r** and
  **u** still act on that session. If the session is now nested under its
  creator, focus goes to its outline row, or to the strip of a closed tree. The
  page does not scroll. Focus also returns to the card after a rename.

### Server tiering

`createInboxRoutes` returns session rows, not arbitrary project work. The route
collects non-archived sessions across provider scanners, optionally filtered by
`projectId`, enriches them with live process state and notification state, then
places each session in the first matching tier.

The tier order is:

1. `needsAttention`: sessions with pending tool approval or a provider question
   waiting for user input. The sidebar Inbox badge and browser-tab title count
   these sessions globally, independently of the Inbox's view filters.
2. `active`: sessions currently in turn, idle sessions retaining provider
   background work, or existing sessions targeted by queued or dispatching
   Project Queue work.
3. `recentActivity`: sessions updated in the last 30 minutes and not already
   assigned above.
4. `unread8h`: unread sessions updated within 8 hours and not already assigned
   above.
5. `unread24h`: unread sessions updated within 24 hours and not already
   assigned above.

Each tier is sorted by `updatedAt` descending and capped at 20 items. Archived
sessions are skipped before tiering.

### Session labels and Inbox visibility

The `session-labels` capability (ID 167, introduced in 0.15.2) adds optional
`labels` and `inboxVisibility` to session rows and details, including Inbox.
Missing labels mean an empty list. Missing visibility means `default`.
`session-created` events carry neither; their omission changes nothing.

- `default` allows every tier when the session qualifies.
- `active-only` allows Needs Attention and Active, including existing-session
  Project Queue work.
- `attention-only` allows Needs Attention. Pending tool approvals and user
  questions qualify for that tier at every visibility.

Both retained and unretained Inbox reads apply visibility before the
20-item tier caps. `GET /api/inbox?includeHidden=1` (also `true`) uses the usual
tier rules regardless of visibility. Retained Inbox subscriptions accept the
same parameter. Archive exclusion, project scoping and tier caps still apply.
Visibility affects Inbox membership. Labels are metadata and have no effect on
tiering.

`PUT /api/sessions/:sessionId/metadata` replaces either supplied field and
preserves omitted fields. Labels are trimmed, lowercased, and deduplicated in
first-occurrence order. Each label must match `^[a-z0-9][a-z0-9._-]{0,31}$`,
and at most 16 unique labels are allowed. Invalid values return HTTP 400.
Send `labels: []` or `null` to clear labels, and `inboxVisibility: "default"`
or `null` to restore default visibility. The `session-metadata-changed` event
reports normalized values for supplied fields and `null` for a clear. Rows
omit cleared fields. Resumes keep saved values, and forks and clones start
without inherited labels or visibility.

On servers without capability 167, use the existing Inbox query and omit both
fields from writes. Session rows from those servers use the same defaults as
older records on servers that support the capability.

### Creation lineage

The `inbox-hierarchy` capability (introduced in 0.15.2) adds three optional
fields to retained and unretained `GET /api/inbox` responses, and so to
retained Inbox subscriptions. They describe same-host sessions created through
v0 and never change tier membership, order or caps:

- `createdBySessionId` on a row is its creator, under the
  [creator id contract](session-relationships.md#creator-ids-on-session-summaries).
- `parents` maps session id to an ordinary Inbox row for each unarchived
  ancestor of a tier row that is in no tier itself. It covers up to eight
  creator hops. An archived or out-of-scope ancestor ends its chain, so nothing
  above it is listed. Cycles terminate, with each session listed once.
- `hiddenChildCounts` maps the id of a tier row or `parents` entry to its number
  of unarchived created children in no tier. That covers children that are
  finished and read, too old, hidden by Inbox visibility, or past a tier's
  20-item cap. A child listed in `parents` is in no tier, so it counts too; a
  client that shows it subtracts it.

With `projectId`, ancestors and counts are limited to that project, like the
tiers. Without it they may cross projects. Both maps are absent when empty.
Limited principals receive none of the three fields.

A session's project here is its working project when metadata sets one, and an
unarchived session is one neither archived explicitly nor past the auto-archive
cutoff. A project-filtered unretained read lists other projects' history only
when a session filed there is missing from that project's own. Retained and
unretained reads apply both rules alike, follow the cutoff across UTC midnight
without an event, and break equal times by session id, so the same children fall
past a tier's cap.

Reads are batched: one creator read per ancestor level and one read of child
totals, never one per row. The retained query reads totals its
[creator index](session-collection-queries.md#creators-and-child-totals) already
maintains and subtracts the children in tiers, so its cost does not grow with
how many sessions a creator has made. The unretained path reads the listed
creators' created sessions, on top of its walk of every session. A failed
relationship read omits lineage and leaves the tiers intact.

`InboxContext` exposes `parents` and `hiddenChildCounts`, both empty when a
server omits them. The client keeps parent rows with the Inbox membership they
came with, not among the shared session records, so loading an idle parent for
Inbox adds nothing to the sidebar. A complete response replaces the lineage. One
from an incomplete catalog decides everything about the rows and parents it
reports, including that a creator it names but does not list is gone. Neither
that creator nor a listed parent keeps a tier from an earlier response. Earlier
parents then remain only as ancestors of tier rows it left out, up to 200, and
counts remain only for rows and parents still held.

An additional optional `createdByPeer` on tier and parent rows identifies a
[peer launcher](session-relationships.md#peer-launchers). This field never
adds ancestors or changes counts, ordering or tier selection. Limited users
receive no creator fields. The [v0 Inbox](http-api-v0.md#inbox-snapshots-and-following)
uses the same rows under its own directional operation and project grants.

### Fleet Inbox

The optional `fleet-inbox` capability advertises the owner routes on the
ordinary application listener. The same independent owner proof as
[peer administration](peer-access.md#manual-owner-ceremony-and-management-api)
is required even when local sign-in is optional. Limited users, agent tokens
and incoming peers cannot read the aggregate or use its controls.

`GET /api/fleet/inbox` returns the local Inbox and the most recent authorized
snapshot of each selected outgoing peer. It makes no peer calls. The five
tiers keep each source's caps and sort by descending update time across
servers. The local host comes first in `hosts`. Rows have the owning profile's
UUID in `serverId`. Both `parents` and `hiddenChildCounts` use
`${serverId}:${sessionId}` keys, including for local sessions. Counts keep
their per-host meaning. The optional `createdBy` pointer prefers a local
creator, then a peer-attested creator, then a confirmed outbound creation on
the hub. Only this last fallback and same-host creators carry
`local-authenticated` trust. A cross-host pointer can resolve to a listed
row, a returned ancestor or an unarchived hub session outside the tiers.
Unresolved pointers never trigger remote reads or match by session id alone.
Browser link hints use the host's Remote Access username and the selected
route's direct HTTP origin or relay URL. The peer registration username
cannot substitute for a browser login. A relay username that is not a valid
registration name is dropped, by the hub and again by the client.

Each enabled outgoing Inbox grant owns at most one cached protected reply
(256 KiB, 64 targets). At most 24 snapshot or six-second follow requests
run concurrently. Changing routes or grants replaces the affected observer.
Removal and disablement immediately evict its data. A transient loss keeps
the last rows and marks them and the host stale. Reconnection waits 2, 4,
8, 15 and then 30 seconds per attempt. After three failures the host shows
`offline`. Expiry or an explicit authorization refusal clears the rows.
Missing or unsupported operations do not trigger repeated retries. A grant
for snapshots alone can show a stale snapshot with `unsupported` status.
A connected peer that reports no change is still reread once a row is due to
leave its tier, and at least about once a minute, so ages and health stay
current. A peer whose revision falls behind the hub's cursor has restarted
and is reread without a retry delay.
`POST /api/fleet/refresh` with `{}` or `{"serverId":"…"}` requests an immediate
attempt for all peers or one peer and returns `{"ok":true}` without waiting.
A connected peer stays `connected` and its rows current during the attempt.
Requests that arrive while a snapshot is being read share one more read
after it.

`GET /api/fleet/events` sends named SSE events. On an encrypted browser
tunnel request streaming with `stream: true`. The JSON data has the same
`type` as the event name. The first `fleet-snapshot` carries `snapshot`.
A coalesced `fleet-updated` carries the new `revision` and tells the client
to reread the snapshot. A `fleet-host-status` can also provide `host` and
`revision`. Slow subscribers may receive just the latest revision. Reconnect
always starts with a new snapshot. Revisions are local to a running hub.
A subscriber whose stream breaks is released without affecting the others.

Inbox rows can include `pendingRequestId` for a single pending request, even
before the first native history appears. Only `tool-approval` supports inline
Allow or Deny. Under `/api/fleet/servers/:serverId/sessions/:sessionId`,
`GET /requests` returns the current v0 `{items}` and
`POST /requests/:requestId/response` accepts `{"response":"approve"}` or
`{"response":"deny"}`. Both accept the hub's UUID or `self` for local work.
The target enforces its normal session, operation and command policy. The
POST returns the v0 receipt without peer authentication metadata and nudges
the corresponding Inbox. A receipt can still be dispatching. Retrying the
same decision reuses its command key. A conflicting decision cannot replace
it.

### Fleet Inbox in the client

The global Inbox header offers **Local | Fleet** when the server advertises
`fleet-inbox`, the viewer is not a limited user, and the server has at least
one paired peer. `?scope=fleet` selects Fleet and offers the control even
before a peer answers. Local is the default and is the single-host Inbox,
unchanged. To learn whether a peer is paired, Local reads the fleet snapshot
once per visit and follows nothing. A server without the capability is asked
nothing. A refusal (HTTP 401, 403 or 404, on either read) hides the control
and shows Local without an error, including when Fleet was requested. It also
ends the stream and its reconnects.

Fleet follows `GET /api/fleet/events` over direct HTTP or the encrypted relay
stream. The first snapshot shows at once. A host status event replaces that
host alone. Row updates are answered by one snapshot read at a time: any that
arrive during a read cost one more read, and a revision already shown costs
none. The page stays on Fleet, with its filters, open trees and scroll
position, while server settings or the viewer's identity are only read again,
as after a reconnect. A closed stream reconnects after 1 second, doubling to
30 and starting over once a snapshot arrives. A failed stream also reads the
snapshot once per attempt. If that read fails too, the last rows stay on
screen under a warning. Leaving Fleet or the page ends the stream and any
pending reconnect.

Each tier opens in the hub's order, most recently updated first. After that,
live updates and reconnects keep its rows where they are, so sessions that
work at the same time do not trade places: a row new to a tier goes at its
end, a row that is gone leaves, and a row that changes tier moves at once.
Cards hold their place in a section the same way: a tree stays put when the
member that placed it there finishes and others still keep it in that section.
**Refresh** in the toolbar reads the snapshot again and sorts every tier into
the hub's order; pressed while another read is under way, it gets a read of
its own, even if that one fails. Entering Fleet, however briefly it was left,
or viewing another server also starts from the hub's order. Changing the
layout or a filter places cards by the current row order again.

The page turns browser scroll anchoring off, so its scroll offset stays the
same when rows move, arrive or leave, above the visible ones too. The one
exception is ordinary clamping, when the page becomes too short for the
offset.

The host strip lists **All** and each server: its emoji (a generic mark when
it has none), its label or else hostname, a count of its loaded live rows, and
`load 1.3/24` while it is current. The count covers the server's rows in the
Needs Attention and Active tiers (Active includes Background here), whatever
the filters. While any need attention it is a filled badge with their number;
otherwise it is a muted badge with the active number, and a server with
neither has none. Its tooltip and accessible name spell out both
(`1 needs attention · 2 active`). It does not use the session count a server reports,
which includes idle processes with no live row. The load is the 1-minute CPU
load over the core count, as its tooltip says, and is left out when either is
unknown. Memory is not shown. A server whose rows are not current has a dashed
chip that says `reconnecting`, `cached`, `offline`, `unsupported` or
`sign-in needed`, with a **Retry** that asks the hub to retry that peer alone. Choosing
a chip keeps the rows that run on that server. The strip scrolls sideways on a
phone and wraps on a wide page. Beside the layout control, a summary counts
current servers (`5/5 warm`, `4/5 warm · 1 reconnecting`).

**Grouped | Flat** starts Grouped and is remembered in localStorage per hub,
apart from the single-host choice. Project pills offer up to eight project
names with loaded rows, most rows first; projects of one name on different
servers are one pill. Fleet has no selection, row menu, Started via or
Labels filter, and neither filter choice outlives the visit.

Rows, open trees, dismissals, ancestors and hidden-child counts are all keyed
by `${serverId}:${sessionId}`, so equal session ids on two servers stay
separate sessions. Grouped follows `createdBy` to a creator on any server,
through `parents` and through tier rows alike, under the
[Grouped view](#grouped-view) rules for sections, idle roots, cycles and
depth. A host filter says where work runs, not who started it: a creator on
another server, or one whose own row the filter left out, still heads its
tree. A creator outside the project filter, or one whose
[Inbox visibility](#session-labels-and-inbox-visibility) hides it, is not
shown, and its children become top-level.

A card leads with its server's emoji. A session launched from another server
leads with `☁️ → 🏋️` instead, and names its launcher as `via ☁️ title` when
that row is known, else by the launching server's name. A launching server
the hub is not paired with uses the row's own `createdByPeer` details. A tree
whose members run on more than one server lists their emojis on its strip. A
nested row
shows its own server's emoji and name, its model, one label (`implementor`,
`reviewer` or `supervisor` when it has one, else its first), **remote from
☁️** when its server is not its root's, and **cached** when its server is not
current. A tree whose child needs attention opens by itself, on whichever
server the child runs.

A row for a pending `tool-approval` has **Allow** and **Deny**. They answer
`pendingRequestId` through the hub, or read the session's requests first
when the row has none and answer its one answerable permission request. With
none, the row says to open the session. A sent answer replaces the buttons
with **Allowed** or **Denied** until the row's request changes, even if the
row updates otherwise; a failure shows its message and leaves both buttons. Questions have no inline answer.

A row on the viewed server is an in-app link. A row on a peer opens that
server's own session page in a new tab, marked `↗`. A viewer on the relay
uses `/-/relay/<relayUsername>` on its own origin, else the peer's direct
URL. A direct viewer uses the direct URL, else the relay route when its own
origin serves relay routes (the hosted client). Only `http` and `https`
direct URLs are followed. A peer with neither is plain content whose tooltip
says no web address is configured.

### Session labels in the client

Card rows on single-host and merged Multi-Host Inbox show labels as subdued
small pills in the bottom metadata line: at most three, then a `+N` pill whose
tooltip lists every label. A non-default visibility adds a muted **Active only**
or **Attention only** pill with an explanatory tooltip. The pills stay on the
single stable-height metadata line and truncate rather than wrap. A session
with no labels and default visibility renders no additional element.

With the capability, Inbox adds two controls beside **Started via**:

- A multi-select **Labels** filter appears once a loaded row has a label or a
  label selection is active. It offers **All labels** (clears), **Unlabeled**
  and each distinct label on loaded rows; selected labels remain offered after
  their rows leave. An empty selection shows every session. Otherwise a session
  matches when it has any selected label, or when it has none and **Unlabeled**
  is selected. Labels combine with project and Started via filters, and filtered
  empty results say **No matching sessions**.
- A **Show hidden** toggle adds a second query beside the default Inbox. It
  reads with `includeHidden=1` and subscribes to the retained collection with
  that exact query, under its own query key, so hidden completed sessions
  appear in their ordinary tiers. The default query and subscription keep
  running the whole time, because Multi-Host Inbox borrows the current host's
  default Inbox and the sidebar counts read it. Turning the toggle off stops
  the hidden query; a hidden read still in flight is discarded. Hidden-mode
  tier membership is stored apart from the default membership, which never
  contains hidden rows; session records stay shared. With the toggle off, no
  extra request or subscription runs.

The label selection and Show hidden choice are remembered in localStorage per
server source, like Started via. Merged Multi-Host Inbox remembers its own
Started via, Labels and Show hidden choices under a separate multi-host scope,
so neither Inbox's Show hidden turns the other on or off. Each filter
appears while any checked host advertises its capability, as read from that
host's own `/version`. That read is repeated for each connection: when a pooled
runtime reconnects or is replaced, the host counts as advertising nothing until
the new connection's read answers, so a downgraded host never receives label
fields. A reconnect counts even when the transport drops and returns before
the page renders in between. No read is made while the host's transport is
down, even if its listed status has not caught up. The read happens when the
transport is ready again. Rows from older hosts have no provenance or labels, so
they match **Unknown / external** and **Unlabeled**.

Merged Multi-Host Inbox's **Show hidden** toggle appears beside Labels under
the same condition, and applies only while it is shown. When on, each live host
whose current connection advertises the capability, including the route's
current host, keeps its own `includeHidden=1` Inbox live beside its default
Inbox, with the same query and retained collection subscription as single-host
Show hidden. The two toggles share that subscription when both are on for one
host; turning either off leaves the other's running. The current host's
single-host Show hidden setting has no effect here. Older hosts, and hosts
whose connection is still unconfirmed or reconnecting, are never sent
`includeHidden`. They keep contributing their default rows. A host's hidden
reads and subscription belong to the connection whose `/version` confirmed
the capability: when that transport stops being ready, an in-flight hidden
read is aborted and the hidden query leaves the collection subscription
before a replacement connection can carry it. Hidden reads resume
automatically once the new connection's own `/version` confirms the
capability, and stay off if it does not.

Every host's default Inbox query and subscription stay retained throughout,
and its membership and counts stay separate from the hidden membership,
which they never include. Sidebar counts and the single-host Inbox are
therefore unaffected. A host carries all of its retained collection queries
on one multiplexed stream, so adding or removing the hidden query
re-subscribes that stream. The default query's membership is kept
across that change, not reset.

Merged rows, host chip counts, offered labels and the Labels filter all use
each host's displayed membership. A host shows its default rows until its
current hold has a fresh hidden membership. That happens when its own hidden
read or streamed update lands, or when the hidden query is already live
through another reader's stream. Freshness never depends on comparing
timestamps. Loading therefore never empties the Inbox, and a hidden
membership left from an earlier toggle or reader is never shown, even if it
was written in the same millisecond. A hidden read is discarded in favor of
the streamed membership if it lands while the hidden query is live. It is
also discarded if the stream published a hidden update after the read
started, to this hold or to the route's own hidden query, even if the stream
has since been rebuilt. Turning the toggle off, or a host leaving or
reconnecting, stops that host's hidden reads and subscription at once. A
hidden read still in flight is then discarded. A host whose hidden read fails
keeps showing its default rows.

The row `⋯` menu adds **Labels & Inbox...** where the row's own host
advertises the capability. Its dialog normalizes typed labels as the server
does, rejects invalid labels and more than 16 before sending, suggests labels
already in use plus `implementor`, `reviewer` and `supervisor`, and chooses
**Default (all tiers)**, **Hide when done (active only)** or **Attention only**.
Saving sends only the fields that changed since the dialog opened, so a label
edit cannot overwrite a concurrent visibility change, and an unchanged dialog
closes without a request. An empty list and `default` clear the fields. Saving
then refetches because visibility can change Inbox membership. Each save
writes to, and records its result in, the host it started on: merged rows use
their own host, and a single-host save keeps its source even if the route
switches source before the write settles.

The client store keeps a cleared label list as `[]` and a cleared visibility
as `default`, not as absent. A read that started before the clear but settles
after it is older than the clear, so it cannot restore the old values.

Without the capability, the client shows no pills, Labels filter, Show hidden
toggle or menu item. It sends neither `includeHidden` nor label fields and
applies no remembered label selection, leaving that remembered selection
unchanged for when the server is upgraded.

**Retained tier selection is SQL-owned; time remains per request.** Retained
Inbox and global lists share the [collection query owner](session-collection-queries.md).
It updates affected rows, applies project grants before tier limits and decodes
at most 20 rows per tier. Active process and queued-ID selections are queried
separately, then merged before their shared limit. Attention wins over Active;
all later tiers exclude both. Each request supplies its clock and current
Project Queue, so 30-minute, 8-hour and 24-hour boundaries keep advancing even
without catalog changes. The unretained compatibility path retains its existing
shared collection walk and per-request tiering.

Inbox's collection read requires only session identity, title, and recency. A
provider with a bounded list-summary reader may use it for dirty or uncached
sessions instead of completing a transcript-tail summary. That projection must
not update the complete-summary index or clear its dirty state; complete
consumers must still receive exact message count and tail-derived metadata.

`providerPhase` is per-request live process state on Active rows, derived
from the owned process's provider snapshot. Clients split `background` rows
into their own Background section below Active; the Inbox page and the
browser extension's side panel split them identically. The client store keeps
phases from the latest complete inbox response only; session-list snapshots
neither carry nor clear them. The phase contract is in
[provider waits](provider-wait-and-background-work.md#contracts).

`providerRuntimeStatus` is likewise read per request, from the Supervisor's
session getter, so terminal failures it retains after reaping still show. It is
present only while a status exists and is an inbox projection, not the full
status: per-attempt counters, `details` and request ids are omitted, `message`
is capped, and `retryAt` is truncated to the minute the chip displays, so a
retry that leaves the chip unchanged leaves the row unchanged. Rows render it
as a "rate limited - retry at" (warning) or "stopped" (danger) chip. Older
servers omit it. The status contract is in
[provider runtime status](provider-runtime-status.md#inbox-rows).

`pendingInputType` is live process state, not durable session-summary state.
Inbox uses pending input as an attention reason only when the owned process is
currently in `waiting-input` with an actionable request. A stale provider
approval callback left behind by a stop/interrupt must be resolved or ignored;
it must not keep an active or idle session in the approval tier.

## Cross-Session Delivery Attention

The `non-human-user-turn` capability owns a durable delivery receipt for the
latest explicitly sourced cross-session user turn. A sender uses the ordinary
messages API with `messageMetadata.sourceSessionId`. This is caller-declared
provenance, never authentication or permission to access another session.
Unmarked API calls remain indistinguishable from typing. Tool results, forks,
`/btw` context imports, and wake automation do not implicitly set this flag;
a sender naming the receiving session itself does not set it either.

YA records `{messageId, timestamp, sourceSessionId}` when provider input consumes
the message, or when a provider accepts a direct steer. Claude steering still
uses its input queue: its acceptance alone does not count as delivery. Local
and SSH provider adapters preserve this distinction and the queued message's
identity. Cancelling an undelivered queue entry leaves no receipt. Combined
queue input links to the first message's UUID, the delivered combined turn's
identity. A combined turn that includes the user's own words is theirs: it leaves
no receipt and shows no sender link, though it may also carry agents' messages
([steering queued messages](queued-messages.md#steering-queued-messages)). YA does
not infer provenance from transcript text.

`SessionMetadataService` persists one latest receipt per session and keeps its
acknowledgement tombstone to prevent replay from raising the same flag again.
Session collections, detail, and Inbox expose pending `nonHumanUserTurn` or
explicit `null`; an omitted field means unknown and does not erase known state.
A pending receipt shows a clickable envelope on session rows, including Inbox
rows, but does not change tier selection or contribute to the sidebar Inbox
badge or browser-tab title count. Flagged sessions follow the same Active,
Recent and Unread rules as other sessions; an old/read session is not pulled
into Inbox solely because of a delivery. Questions and tool approvals still
place a flagged session in Needs Attention. Both retained SQL and unretained
queries use this rule. Archival filtering and the existing tier cap still apply.

The session flag and its Inbox row link to `?nonHumanTurn=<messageId>`. The
client loads older history when needed, scrolls to the rendered turn, then
acknowledges that exact ID with `nonHumanUserTurnMessageId` on the existing
mark-seen request. The flag disappears across the sidebar and Inbox together.
Right-clicking the envelope sends the same acknowledgement without opening the
session: the flag hides at once and returns with an error toast if the write
fails. Like opening the turn, this also marks the session read. A touch long
press keeps the browser's link menu. Merged Multi-Host rows write to their own host.
A normal mark-seen request does not acknowledge a delivery; an old-turn acknowledgement
cannot erase a newer delivery. A missing/unrenderable turn or failed acknowledgement keeps the receipt and
reports an error; an unavailable-turn toast offers an explicit Dismiss action
that acknowledges that exact ID so stuck receipts can still be cleared. A
request that names a turn is answered with `acknowledged`, true only when that
exact receipt was cleared, so a client learns that a stale or unknown id left
the flag standing; a request that names none omits the field, as does a server
predating it. There is no permanent quiet flag after acknowledgement and no
separate entry for every delivery.

Current clients assume this contract
([capability retirement](server-capabilities.md#december-2026-fixed-version-retirement)).
The server must be updated for delivery tracking;
surviving provider workers retain their original adapter code until replaced.
Exact links also depend on stable live-to-saved user-message identity. Claude
UUIDs, Codex `clientUserMessageId`, and Antigravity's verified `USER_INPUT`
step ID (`<conversationId>:step-<n>`, upgraded once the live prompt's step is
confirmed in `transcript.jsonl`) provide it, as does the
[UUID Pi saves](pi-provider.md#user-turn-identity) with each turn YA sends. A failed lookup leaves the receipt pending until
dismissed. See [provider user-turn identity](../gaps/provider-user-turn-durable-identity.md).

### Per-turn sender link

The receipt names only the latest delivery. YA also keeps the sender of each
session's 200 most recent cross-session turns, acknowledged or not, and a later
durable-ID upgrade moves the matching entry even after its receipt was
acknowledged or superseded. A session whose receipt predates this history gets
the link for that one turn.

Session reads add an optional `deliveredBySession` (`sessionId`, plus
`projectId` and `title` when known) to each matching user row. A row matches by
its own ID or any of its `inputMessageIds`; transcript text is never consulted.
The project and title come from saved metadata and session identity, so a sender
never costs a transcript read. A live echo carries just
`messageMetadata.sourceSessionId`, which is enough for the link to appear before
any reload.

The client shows "Sent by _title_" under the bubble, linking to the sender
within the current relay path. It prefers the sender's live title and project,
then the server's, then "another session" and the current project. A session's
message to itself has no link. Like creator IDs, senders are operator
provenance: session reads omit them, and the sender ID on buffered live echoes,
for limited users and public shares, and the client hides the link for limited
users. Older servers omit the field and no link appears after a reload; this
needs no capability because no request depends on it. Providers without stable
saved user-message identity, noted above, lose the link on reload.

## Startup Snapshot And Progressive Reconciliation

Inbox needs to discover provider activity that occurred outside YA or while YA
was down, but an ordinary page request must not become the trigger for a global
session scan. On startup, after retained provider runtimes reattach, the server
begins one eager background reconciliation. The route reads its retained
snapshot and never starts or waits for another corpus pass.

The initial response uses the last persisted tier/count snapshot immediately.
Each completed provider/project shard publishes a versioned delta in place, so
the sidebar count and Inbox rows become current as scanning progresses. This is
not user-triggered lazy loading: reconciliation begins at boot, but session and
project display stay independent of its completion. Provider file events update
touched sessions after the baseline; bounded later reconciliation covers events
missed while YA was down or a watcher generation was uncertain.

Discovery is provider-global, not project-by-provider. Each provider adapter
enumerates its native session store once in complete or recent-window mode,
exposes native session ids plus a bounded activity projection, and groups them
by canonical project. It must not rescan the same Pi, Grok, OpenCode, Codex, or
Claude store for every project. At the supported 10,000-project planning scale,
complete dormant projects may remain disk-backed while only changed/recent
shards enter live memory.

The provider-store pass is gated by install history. A provider enters the
eligible set only after this YA install successfully starts a session with it.
An adapter that has never been used is not asked whether it may have sessions
and its native store is not scanned. Migration seeds eligibility from existing
YA-owned launch/session metadata, never by probing native provider stores.
Selecting and successfully starting that provider records eligibility and
triggers its first provider-global catalog pass. Missing old sessions from a
never-used provider is an intentional heuristic trade-off: the user is unlikely
to expect YA discovery for a provider they have never used in YA.

The boot process snapshot is a separate projection. One same-user host scan
recognizes known provider harness roots and subtracts exact YA Supervisor or
retained-runtime ownership. It may recognize a never-used provider without
opening that provider's session store. A retained YA process establishes exact
session ownership. An external process may name a session only when a
provider-native session id, pid/lock record, or another exact provider contract
supplies the join. Cwd, mtime proximity, CPU, and “only one candidate” are
insufficient. Uncorrelated external harnesses remain useful in Agents but do
not manufacture Inbox session ownership or attention.

Reconciliation work is bounded and schedulable: coalesce identical store
versions, parse at bounded concurrency, yield between main-thread units or use
the parser worker, and expose shard/byte progress. No client is required to
remain connected for the boot pass, and no completed pass leaves a repeating
poll loop behind.

## Unread Meaning

Unread state comes from `NotificationService.hasUnread(session.id,
effectiveProviderUpdatedAt)`. For an unowned session this is the provider list
summary's transcript recency. For a YA-owned process it is the later of that
summary and nullable `Process.lastProviderContentTime`, because the live
runtime can observe a provider message before every supported filesystem
publishes its final write timestamp. Construction and reactivation leave that
clock null until a real provider message arrives, so process ownership alone
cannot manufacture recency or unread state. The same effective recency is
returned and used for sorting; recap overlays may still make a row newer for
display but never participate in the provider-unread comparison.

Provider receipt and provider content have separate clocks. Initialization,
command/skill inventory changes, configuration acknowledgements, token-usage
telemetry, and session-state notifications remain available for diagnostics
and live controls, but do not advance the content clock or make an idle session
unread. Actual provider output still advances recency before a filesystem flush.
Session detail, its metadata endpoint, project lists, global lists, and Inbox
all use this same effective content recency and keep recap-only freshness out
of the unread comparison.

Read/unread actions are server-owned. A `session-seen` event with an empty
timestamp means explicitly unread; a nonempty timestamp means read. Session
menus and list rows follow the current shared state without retaining a local
toggle that can mask a later server update. An unread session row shows a
bolder title and adds a visually hidden "Unread" to its link's accessible
name, so the state does not depend on seeing font weight.

### Read/unread keyboard actions

Unmodified **r** marks read and **u** marks unread. These explicit actions are
always available, authorized by the maintainer on 2026-10-18 for the frequent
session-triage workflow. They act on the keyboard-focused session row, or the
active conversation when focus is in its header/transcript or on the page body.
They keep the current route and focus, confirm the result briefly, and share
the existing menu actions and server-owned state. Menus show the relevant key.

Typing in inputs, editable content, search, dialogs, menus, and embedded viewers
must not change read state. Modified keys, IME composition and held-key repeats
do not trigger these actions. A focused row takes precedence over the open
conversation, including when the two name different sessions.

An explicit unread action cancels queued automatic reads and waits for any
automatic read already sent before writing unread. That mounted conversation
keeps its manual unread intent through later interaction and streamed content,
until an explicit read or a fresh visit restores normal engagement tracking.
Server events still determine the visible state; this hold never masks a later
read from another client. Rapid explicit actions are written in invocation order.
A failed explicit write reports an error and restores prior engagement tracking
unless a newer explicit action has superseded it.

Unread means YA believes the session changed after the user's last seen
marker. It is not limited to "an idle assistant produced output and now needs
a user response"; that narrower state belongs in `needsAttention` only when
the provider exposes pending input.

On Windows, a plain Codex rollout's list-summary recency uses the later of file
modification and change time. Codex retains its append handle for the session,
and Windows may defer the last-write timestamp until that handle closes even
though file size and change time advance. macOS/Linux and immutable compressed
Codex rollouts retain modification-time recency. A metadata-only Windows change
can therefore conservatively make an unowned Codex row unread; suppressing
visible output for the lifetime of an active rollout is the more serious
failure, and YA-owned sessions use the runtime clock as the stronger source.

When a mounted client receives `session-updated` for a row it currently shows
as read, the Inbox must re-evaluate the server-owned unread and tier state. New
agent activity therefore becomes unread without a manual refresh even when the
session was already present in an active or recent tier. An already-unread row
may patch additive content fields locally because the event cannot make it
more unread; `session-seen` remains the authority that clears that state.

Seen state is stored per session in the profile's required SQLite database.
Mark-seen/clear commits before the query invalidation or `session-seen` event;
a failed write publishes no success and remains retryable. Ordinary reads do
not load the full seen corpus. The one-time legacy JSON adoption and failure
contract are in [required SQLite](required-sqlite.md#session-seen-state).

Unread compares last-seen against provider-content freshness, not storage
freshness. Claude summaries derive `updatedAt` from the latest meaningful
`user`/`assistant` row on the active branch, so an mtime-only transcript touch
— such as the one an idle reap's SDK abort can cause — neither creates unread
attention nor false recent activity. Codex still derives `updatedAt` from
rollout mtime (`getCodexRolloutActivityTimeMs`), so that provider remains
exposed to the same class of false unread if a future teardown path touches the
file without appending a row.

That rule binds the durable session catalog too, not only the summary index.
A retained collection read compares last-seen against the catalog row's
`updatedAt`, and catalog rows are built for exactly the sessions the index
cannot answer for — any append leaves a session dirty for a beat. A file-backed
catalog family therefore needs a content-derived timestamp of its own for that
window: Codex uses its rollout activity time, Claude uses a bounded tail
read for the latest `user`/`assistant` row, and Antigravity uses the latest of
`conversation_summaries.last_modified_time`, `last_user_input_time`, and a
non-empty `brain/<id>/.system_generated/logs/transcript_full.jsonl` mtime
(anchored to the physical store, never reading the log). Antigravity ignores
0-byte `.db-wal` sidecars (which `agy` creates when reopening closed databases
in WAL mode during startup summary reconciliation, resume, or load) and falls
back to `.db` or non-empty `.db-wal`
mtime only when no content timestamp exists yet (such as never-prompted
`0001-01-01` sentinel rows). Storage time is the last resort, not the default,
because Claude writes a `last-prompt` metadata row at shutdown and `agy`
checkpoints `.db` 30 seconds after a turn, ticks idle WAL mtimes, and creates
0-byte `.db-wal` files on startup; using storage mtime would otherwise publish
those housekeeping touches as content recency. For Antigravity, an unlogged
`ERROR_MESSAGE` step (such as `QUOTA_EXHAUSTED`) still advances recency when
`conversation_summaries.last_modified_time` is current, and `step_count` in
`sourceVersion` tracks the summary change; if the summary lags behind the log,
the triggering user prompt in `transcript_full.jsonl` and live
`Process.lastProviderContentTime` remain the freshness sources rather than
falling back to SQLite mtimes. See
[`2026-07-06-claude-idle-reap-mtime-unread.md`](../docs/project/2026-07-06-claude-idle-reap-mtime-unread.md).

## Project Queue Visibility

`getActiveProjectQueueSessionIds` includes queued and dispatching Project Queue
items whose target is `existing-session`, and those sessions land in `active`
if they were not already in `needsAttention`. Inbox renders them as ordinary
session rows with a Project Queue `Q` decoration.

A pending Project Queue item targeting a new session has no session row yet.
The client renders the queue record itself at the start of the `active` tier;
it does not invent or return a placeholder session from the Inbox route. The
row shows the queued prompt, project, age, and queue status, links to the
Projects page with that item highlighted, and labels `New session` beside the
`Q` decoration so it remains distinguishable from existing-session rows.

These client-side queue rows and decorations make Inbox more informative, but
they do not change the server tiering contract.

## Card Actions And Multi-Select

Card-mode session rows across single-host Inbox, merged Multi-Host Inbox, and
All Sessions place their row actions in a quiet top-right cluster aligned with
the title line, keeping the bottom metadata/model row at full width:

- The `⋯` row menu trigger stays visibly tappable at subdued contrast on both
  desktop and touch (turning full-contrast on hover, focus, or while open),
  including on older servers that omit `modelConfig`. Compact sidebar rows keep
  their hover-only overlay and touch long-press menu behavior.
- Cross-session delivery envelopes (`nonHumanUserTurn`) on card rows sit inside
  that top-right cluster beside `⋯` rather than outside the card, so cards keep
  a uniform right edge.
- Single-host and merged Multi-Host Inbox support on-demand multi-select via a
  toolbar **Select** / **Done** toggle, a desktop hover-revealed select button
  beside `⋯` (two-step triage, no one-click mark-read button), the `⋯` menu's
  **Select** item, or a touch long-press on a session card. Mouse long-press is
  not used, and native link right-click remains untouched.
- While selection mode is active, checkboxes appear on selectable session rows
  (non-session Project Queue and Review Outcome items remain unselectable),
  clicking or tapping a card toggles its selection (with Shift-click range
  selection on desktop), Escape exits selection mode when no dialog or menu is
  open, and each tier header exposes **Select tier** / **Select rest** /
  **Deselect tier**.
- Live updates or filter changes prune vanished or hidden rows from the active
  selection so bulk actions never mutate out-of-view sessions.
- The bottom `BulkActionBar` prioritizes **Mark read** as the primary action on
  Inbox and collapses Star/Unstar into one toggle so narrow mobile viewports
  stay uncrowded. Marking sessions read removes rows whose tier requires unread
  state (`Unread (8h)`, `Unread (24h)`) while keeping `Recent Activity`,
  `Active`, `Background`, and `Needs Attention` rows in place with read styling.
- Completing a bulk action clears selection, exits selection mode, and presents
  a persistent dismissible **Undo** `Banner` above the tiers (used instead of a
  timed toast so the undo action stays reachable after rows disappear from the
  page) that restores the succeeded sessions' prior read, star, or archive
  state. Partial batch failures retain only failed rows selected, still record
  Undo for every session that succeeded, and report the failure count. Bulk
  archiving a selection that includes any `Needs Attention`, `Active`, or
  `Background` session asks for confirmation first because archiving aborts
  running provider processes.
- On merged Multi-Host Inbox, per-row menu writes and bulk actions dispatch to
  each row's own host runtime rather than the shell's current source.
