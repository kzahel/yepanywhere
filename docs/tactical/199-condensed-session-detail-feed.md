# Tactical Plan 199: Trimmed session detail for Conversation View

**Date:** 2026-11-28, revised 2026-12-23
**Status:** All steps done behind a default-off developer flag; default-on waits
for the conditions in [step 5](#5---isolated-acceptance-and-measurement)
**Research:** [Research 199](../research/199-condensed-session-detail-feed.md)
**Contracts:** [Conversation View](../../topics/conversation-view.md),
[Server capabilities](../../topics/server-capabilities.md),
[Hosted compatibility](../../topics/remote-hosted-compatibility.md),
[Performance contract](../../topics/performance-contract.md)

## Goal

When a reader has Conversation View on, stop sending tool bodies and old
thinking that the view hides. This reduces response bytes, server augmentation
work and client memory for every provider, without changing what the view shows.

The maintainer approved this direction on 2026-12-23: an experimental developer
flag, used only while Conversation View is on, so nobody else is affected.

## Evidence

Measured 2026-12-23 against a live source server with
`tailCompactions=2&tailTurns=20`: the five largest responses among 18 recent
sessions per provider. Savings are simulated from those responses.

| Provider | Gzip today | Active turn kept full | Active turn trimmed too |
| --- | ---: | ---: | ---: |
| Claude | 2,799 KB | 709 KB (-75%) | 605 KB (-78%) |
| Codex | 2,165 KB | 1,011 KB (-53%) | 288 KB (-87%) |
| Antigravity | 1,568 KB | 450 KB (-71%) | 327 KB (-79%) |

- Two of the five Codex windows were almost entirely one autonomous turn.
  Exempting everything after the newest user prompt saved them nothing.
- Failed results were at most 24 KB per session. They stay whole.
- `toolUseResult` often repeats `tool_result.content`. Both must be trimmed.
- Desktop `JSON.parse` was 2-6 ms per response. Transfer and the server's
  augment phase (about 50-1,650 ms) are the costs worth removing. The augment
  saving was a hypothesis until step 5 measured it.

## Who is affected

The client requests a trimmed response only when all of these hold:

1. **Settings > Development > Trimmed conversation loading** is on. It is
   browser-local, off by default and left out of settings backups.
2. Conversation View is on for that session view.
3. The server advertises the capability.
4. Workflow tags are off in this client, because their schemas are client-side
   and decide which rows are visible.

Otherwise requests and responses are the same as before this work. Public
shares never use trimmed responses: a frozen share has no server to fetch
bodies from.

## Compatibility

- **Release corpus:** the current client baseline v0.9.1 through v0.15.1,
  desktop builds, and source builds without the capability.
- **Capability:** a new permanent ID `condensedSessionDetail`
  (`condensed-session-detail`), `optional-bit`, covering the `view` query
  field, the hydration route and the response marker. Optional because this is
  a planned experiment; the version-implied 90-day clock does not start. Making
  the feature default would be a separate reviewed change.
- **Older server:** the client sends no `view` parameter and never calls the
  hydration route. Responses are today's, but request handling is not quite: with
  the flag on, a first load that has to wait for the server's version puts that
  view under the window lifetime below, even though it then loads complete.
- **Older client:** sends no `view` parameter and gets today's response.
- **Server replaced while trimmed messages are loaded:** if hydration is
  unavailable, the client reloads the window in full. An older server refuses a
  read-only user the request itself (`403`), so the client then asks that server
  for its version again before deciding.

## Wire contract

### Trimmed window

`GET /api/projects/:projectId/sessions/:sessionId?view=conversation`

- `view` is `full` (default) or `conversation`. Any other value means `full`.
- It applies to initial windows and `beforeMessageId` pages. It is ignored for
  `afterMessageId` catch-ups and for public shares.
- The response reports `view: "conversation"` when trimming was applied.
- Every message keeps its position, canonical ID, parent, timestamp, type,
  rewind group, block types, tool IDs and tool names.
- A message that lost anything carries `_bodyTrimmed: true`.

### What stays whole

- User prompts, session setup, system rows and assistant prose.
- A tool call without its result in the response, or a result without its call,
  regardless of who owns the session. A later failure must still have its call.
- Failed or incomplete calls, and failed task notifications. A nonzero exit
  code or interruption counts even where the provider reports success and
  whichever copy of the result states it, and so does a call with more than one
  result.
- A launch whose work is still running: a background command or agent, or a
  script that left a cell or shell session behind. It is trimmed once a later
  record says that the work ended. A Codex agent launch always stays whole
  because no record says so.
- Plan updates, goals and user questions, under every provider's tool names.
- Results with media, tool commentary, or an MCP App view.
- A wait that detached into a script cell: its row later takes the outcome of
  the wait that ends it.
- The last two completed thinking blocks, counted separately in each rewound
  group because a reader can reveal any set of groups.
- Messages without an ID, such as OpenCode's live tool messages, because they
  could never be hydrated.
- **The live edge:** anything not known to have finished two minutes before the
  window's newest message, and every message of a session whose transcript the
  provider has not written yet.

The live edge exists because a stream can bring its own copy of a recent call,
sometimes under another ID, and recognizing it takes both complete copies. A
stream replays about 30 seconds of output, and copies pair within 10 seconds of
their start times, so older messages never meet a live copy. Finished means
that a later message with a later time follows: some providers stamp a result
with the start of its message, so its own time does not show how long the call
ran. A message without a time stays whole. The rule compares times from one
transcript only, so a difference between two clocks does not affect it. It also
applies to the end of each older page, which costs little and needs no exception.

These exemptions apply equally to the active turn. Its older completed
successful routine calls are trimmed like any others.

### What is trimmed

- Completed successful routine tool inputs, results, and structured results
  (`toolUseResult` and its snake-case form), except small bodies and the facts
  the condensed view reads: paths, bounded command text, descriptions, search
  terms, result counts, exit status and shell session identity. A command that
  a later poll's row can quote stays whole, and so does every field a label or
  its tooltip quotes in full. A command is cut only where its preview, the file
  names in it and the skill it reads stay the same.
- Older thinking text, to its first 80 characters, marked on the block with
  `_thinkingCut`. The block envelope remains
  so counts and IDs match. Provider signatures, which no view reads, go with it
  and with blocks whose text the provider withheld.
- Highlighting, diff HTML and path links for trimmed bodies. The other blocks of
  the same message, such as a failed call or prose, are rendered as usual.

Facts that existed only in an omitted body travel beside it, as
`_trimmedOutput` on the `tool_result` block: output line and match counts, wall
time, process exit, shell session, cell and launch IDs, and the local app URLs
the client offers as links. Labels and links must use them and never read the
remaining text. Each is measured from the copy of the result the label reads,
not from the other copy or from fields the label ignores. Omitted result text
is `"…"`, inside a text block where the result was a list of blocks, so it is
neither empty nor plausible output. A message that would save under 256
characters stays whole.

Facts count only on a message with the marker, and consumers read them through
`trimFacts.ts`. Providers pass unknown fields through, so the Claude converters
drop these reserved fields from incoming records, and trimming drops them from
its window.

Trimming runs on the server's event loop over text an agent chose. Every scan
in its path is linear in that text; a regular expression must not skip newlines
after a line start or run lazily from a repeatable opening tag.

Citation sources are collected from the untrimmed window first, so visible prose
HTML equals the full response. Links for bare filenames are not in that HTML: the
client derives them from paths annotated on earlier commands and results. The
server therefore looks up, in trimmed bodies, only the paths whose filename a
later prompt or reply uses, and leaves those annotations on the trimmed block.
Trimming happens before media capture, response cloning and augmentation.
Provider-reader cache objects are never mutated.

### Hydration

`POST /api/projects/:projectId/sessions/:sessionId/messages/hydrate`

- Request `{ messageIds: string[] }`, at most 500 IDs. Response
  `{ messages, missingIds }`, with messages equal to their form in the full
  response for the page they are on.
- The reader fills only the omitted blocks. Visible blocks it already shows, and
  their HTML, stay as they are: a citation can resolve differently on another
  page than in the reader's window. The request carries no window context.
- A read, authorized exactly like session detail. It changes no session state.
- `missingIds` reports messages that no longer exist, such as after a rewind.
  With `searchLimitReached: true` the search ended early instead, and they may
  still exist. Either way the client reloads the window in full, once.
- Two searches run at a time per server and 16 wait; a further request gets
  `429` and offers retry. Each request is limited in pages, rows and copied text,
  and stops when its client leaves. The
  [topic](../../topics/conversation-view.md#what-the-server-sends) has the exact
  limits and what the client does for each answer.

## Client behavior

- **Self-describing messages.** The marker says whether a body is absent, so
  loaded and cached windows can hold a mixture. The view is not part of the
  session cache key: a second key would swap the coordinator, stream and scroll
  state on every toggle.
- **Full always wins.** A trimmed copy never replaces content already present
  for the same message, from either the stream, a catch-up or hydration.
- **Trimmed rows pair with live ones only when proven.** The live edge stays
  whole so recent calls reconcile as complete copies. A replayed Codex call
  whose saved copy fell behind the live edge pairs with its trimmed row only
  under the stricter same-run check in
  [Conversation View](../../topics/conversation-view.md#rows-without-their-body);
  otherwise a trimmed row gets its body by message ID only.
- **Hydration fills what was omitted.** Blocks that lost nothing keep the
  reader's rendering, whose citations come from the loaded window.
- **A failed or anchorless catch-up** is answered with a complete window,
  because it still joins live rows. A reprojection after a rewind is an ordinary window request
  and may be trimmed.
- **Expanding a turn** hydrates only that turn's trimmed messages. The summary
  shows progress, failure offers retry, and scroll stays anchored. Collapsing
  and expanding again needs no request.
- **Turning Conversation View off** hydrates every loaded trimmed message in
  batches and makes later loads full. Turning it on again reuses what is loaded.
  Turning Workflow tags on does the same, for the reason in condition 4. The
  loading layer follows both preferences itself, so no view has to ask.
- **Search pages** load full. In-session search shows older pages without adding
  them to the transcript, so hydration could not fill their rows.
- **Unknown server support** is resolved before the first window, but only when
  the other three conditions hold.
- **Turning the developer flag off** stops new trimmed requests. Already loaded
  trimmed messages can still be hydrated.
- **Missing messages** cause a clean full window reload, shared by everything
  that needs it. Every request made for the replaced window, hydration included,
  ends with it: the coordinator gives each window one lifetime. Its reply is
  dropped, and what is still needed is requested again only after the reload has
  settled.
- **Local app links** are read from tool output, under activity summaries and in
  the Apps menu. The trimmer keeps them, so they need no hydration.
- Other consumers of loaded messages must either work with trimmed bodies or
  hydrate what they need; none may present trimmed text as complete.

## Deliberately not included

- **A maximum message count.** One turn can hold over 1,600 messages, but
  trimming is estimated to reduce that example from 716 KB to 116 KB. A cap
  could split calls from results and make activity counts wrong. Reconsider
  after step 5, as a soft cap at a safe boundary with **Load earlier**.
- **Live stream trimming.** A call's outcome is unknown when it is first sent.
  Decide after step 5.
- **Whole-turn stubs.** They break stream reconciliation and cursors for a
  saving that is now small. See the research document.
- **Loading the feature's code only when it is on.** It adds about 7 KiB gzip to
  the client for everyone, also with the flag off. Accepted for the experiment;
  revisit before making it the default or keeping it as an option.
- **Provider read cost**, owned by
  [conversation window acquisition](../../gaps/conversation-window-acquisition-cost.md).

## Steps

### 1 - Shared body trimmer with view parity tests

A pure, browser-free module in `packages/shared/src/transcript/`, so the server
can run it and client tests can compare the real Conversation View projection
of full and trimmed windows. Move only the classification helpers it needs into
shared code; the client continues to use one implementation.

Parity must cover visible rows, activity counts and labels, elapsed time,
summary IDs and thinking previews for Claude, Codex, Antigravity, Pi and an
OpenCode-shaped window. Cases include an active turn, pending and unpaired
calls, late failure, media, commentary, plans, questions, shell polling,
rewinds, and an unmutated input.

**Done 2026-12-23** as `trimConversationBodies` in `conversationBodyTrim.ts`.
It takes pairing, status and failure from the projection the view uses, so run
it on the whole window. Parity held in the synthetic suite and in 800 local
Claude and Codex transcripts. A synthetic 3,240-message, 34 MB window took
about 53 ms (worst 56 ms) and became 1.6 MB; time grew linearly to 12,960
messages.

Two results for step 2:

- Media is captured after trimming. The trimmer recognizes data URLs, image
  blocks, image tools and captured media, but some normalizers have already
  moved image bytes into the private `TOOL_RESULT_MEDIA_CANDIDATES` symbol. The
  server must pass `hasPendingMedia` to report it.
- Claude image reads stay whole until they are captured. They were about four
  fifths of the characters left in the sampled Claude transcripts, so compare
  sizes only after capture.

### 2 - Trimmed window and hydration on the server

Wire the trimmer into session detail before cloning and augmentation, keep hub
files within source budgets, add hydration, and register the capability. Tests
prove that default responses are unchanged, prose HTML matches, hidden tool
bodies cause no highlighting work, hydration matches the full response, access
rules match session detail, and rewound IDs are reported missing.

**Done 2026-12-23.** The behavior is specified in
[Conversation View](../../topics/conversation-view.md#what-the-server-sends).
Session detail and hydration share one reader, one window cut and one response
projection (`routes/session-detail-source.ts`, `session-detail-window.ts`,
`session-detail-projection.ts`), so a hydrated message is built by the code that
builds the full one. Three points differ from the plan above:

- **Bodies are skipped per block, not per message.** One message can hold a
  trimmed call beside a failed one or prose, which must still be rendered.
- **Bare filenames needed a small lookup** instead of none, as described under
  [What is trimmed](#what-is-trimmed). It covers one page. A path that only an
  older page's omitted output names links a newer page's filename once the older
  message is hydrated
  ([accepted gap](../../gaps/project-path-basename-alias-pagination-seam.md)).
- **Hydration uses the context of the page, not of the reader's window,** so its
  prose is not authoritative. Step 3 must merge omitted blocks only.

On a synthetic 3,280-message window with 25 MB of command output, stored twice
as providers do, reading citations and filenames added about 10 ms to the
trimmer, and about 70 ms when every output line was a file path. Reading
citations without inline image bytes added about 15 ms more.

An independent review on 2026-12-23 moved the limits on concurrent hydration
work from step 5 into this step. Default responses were compared once with the
commit before this step: 48 session-detail responses from Claude, Codex,
Antigravity, Pi and a live process, including older pages, catch-ups, full
history and share reads, had the same status, headers and bytes apart from
timing values.

Left for step 5: hydrating old messages reads every newer page first, one after
another. Measure it before deciding whether the client should send a page hint.

### 3 - Client loading, merging and hydration state

Add the developer flag, make the Conversation View choice available to the
loading layer, request `view` under the four conditions, implement the
full-always-wins merge, and add coordinator hydration. Tests cover late, stale
and concurrent responses, replay, older pages, cache restore, session changes,
missing IDs, and an older server receiving no new request.

### 4 - Expansion, view switching and settings UI

Add the setting and connect turn expansion and the view toggle to hydration.
Focused browser tests cover expansion, retry, view switching, scroll anchoring,
sequential typing during hydration, and desktop and phone captures. Hydration
after the view toggle already happens in the loading layer; this step shows its
progress and offers retry.

**Done 2026-12-23.** The behavior is specified in
[Conversation View](../../topics/conversation-view.md#rows-without-their-body).
Points that differ from, or add to, the plan above:

- **Requests follow the revealed turns**, not the expand action. Load older, a
  reload and search can all put trimmed rows into a turn that is already open.
  A revealed turn is hydrated whole, with the groups inside it that are still
  collapsed: that is simpler than following each group, and opening one is then
  instant. Turns that search filters out or that progressive rendering has not
  reached are not requested.
- **One request at a time per window**, and each batch is sent only for what is
  still wanted by then. Separate requests for turns opened quickly could exceed
  the server's limit for one user, and kept going after a session was parked.
- **Each row says that its body is missing**, besides the summary. The full view
  has no summary, and an expanded turn is often taller than the screen.
- **Keyboard focus** is restored to a summary that expanding replaces, but only
  in sessions that loaded trimmed rows, to keep the default behavior unchanged.
  The general defect is recorded in
  [a gap](../../gaps/conversation-activity-toggle-drops-focus.md).

Typing while the bodies of a whole window arrived, with new messages coming in,
kept every character. On a 14-core Mac most keys took 5 to 20 ms, as they do
with complete messages. The one key that coincided with the bodies rendering
took 25 to 69 ms in four runs with 1,660 loaded messages, and 85 to 97 ms in
four with 540, against the 100 ms target.

### 5 - Isolated acceptance and measurement

Generate synthetic large sessions for each provider in a standalone profile on
its own port, never the maintainer's running server. Exercise the flag on and
off through a built client, including an active turn, and compare raw and gzip
bytes, server read/trim/augment time, client parse and projection time, and
visible content. Record the result here and decide on live-stream trimming, a
soft cap, the 7 KiB of client code and the default.

**Done 2026-12-23** with `pnpm perf:trimmed-detail`, on the feature as of
`b9a29f716` (harness revision `4e03c97a8`). The method and isolation are described
in the
[performance suite topic](../../topics/performance-regression-suite.md#trimmed-session-loading).
The run took 261 s on a 14-core Mac at 27% CPU. The 20 sessions are synthetic: up
to 3,000 messages, five shapes for each of four providers. Body sizes follow the
measurements for Codex and Antigravity; Claude's and Pi's mix of tools is assumed.

**Correctness: no difference found.** Both loads gave the same Conversation View,
and hydrating every trimmed message gave the complete transcript. Visible text
matched at all 168 points in 40 browser visits, on desktop and phone. With the
setting off, or on against a server without the capability, no request carried
`view=`. While bodies and live rows arrived, no key was lost and the slowest took
38 ms.

**Cost,** complete → trimmed. Bytes are exact, times are diagnostic medians of
three fresh processes:

| 3,000-message autonomous turn | Gzip KB | Cold server ms | Warm server ms | Client heap MB |
| --- | ---: | ---: | ---: | ---: |
| Claude | 1,929 → 116 | 2,436 → 203 | 361 → 170 | 39 → 2.3 |
| Codex | 986 → 80 | 511 → 156 | 239 → 95 | 16 → 1.3 |
| Antigravity | 1,053 → 78 | 870 → 111 | 256 → 101 | 16 → 1.5 |
| Pi | 1,539 → 87 | 1,797 → 120 | 214 → 95 | 31 → 1.6 |

- **Size:** 72-81% less gzip in the sessions made of failures, images, plans and
  questions, which stay whole, and 87-94% less in the others.
- **Server:** augmentation was most of the cold time and fell by 90-97% in the
  turns above, which confirms the hypothesis under [Evidence](#evidence).
  Trimming itself cost 47-59 ms there.
- **Client:** parsing fell from 11-24 ms to 2-3 ms. On loopback a session did not
  open visibly faster, because starting the app takes longer than either load.
- **Hydration:** the oldest of ten pages took 46-288 ms, so no page hint is
  needed. All of a 3,000-message turn took 0.5-2.9 s.
- **Expanding a turn was slower (fixed 2026-12-24).** In the initial
  measurement, every tool row forced a layout of the page
  (closed `gaps/tool-row-metrics-force-layout-per-row.md`), and unbounded
  `:has()` selectors restyled the whole page on insertion. A 500-message turn
  took 3-5 s to expand with complete messages and 8-12 s with trimmed ones. For
  the last turn of an ordinary session it was 0.5-0.6 s and 0.7-0.9 s.

Not covered: real transcripts, a slow or relayed connection, and a turn streamed
by a process that Yep Anywhere owns. Live rows came from files that grew, as in an
external session. Turns over 600 messages were compared through the projection
only, because expanding them freezes the browser with either setting.

**Recommendations,** for the maintainer to decide:

- **Live-stream trimming: no.** The run gives no reason for it: the savings are in
  loading history, where the same bodies are sent and augmented again each time. A
  streamed row is sent once, before its outcome is known, and trimming it would
  widen the delayed-replay pairing surface (closed
  `gaps/trimmed-codex-replay-crosses-live-edge.md`). The
  open question is memory in a tab that stays open for days; measure that first.
- **Soft message cap: no.** A trimmed window of 3,000 messages is 78-116 KB and
  takes about 0.1-0.2 s of server time. A cap would add a boundary inside a turn
  to save little. The remaining cost is showing thousands of rows, which the
  layout fix addresses for both settings.
- **Client code: keep it in the main bundle.** Even the smallest session here
  saved 61 KB on every load, against about 7 KiB once per release.
- **Default-on: not yet.** Merge with the flag off. Turn it on by default after:
  1. ~~the per-row layout is fixed, this command is run again without the limit of
     600 messages, and expanding is about as fast as with complete messages~~
     (**done 2026-12-24** — see follow-up below);
  2. ~~the Codex replay gap is closed~~ (**done 2026-12-24** in `4e7b4dfc7`);
  3. the maintainer has used it on real sessions, including over the relay and
     with a running turn.

**Follow-up (2026-12-24):** after closing the tool-row mount/restyle/Grep
measurement bottlenecks (`e1c11a9fc`..`20b0f85dd`) and delayed Codex replay
pairing (`921de67a9`..`4e7b4dfc7`), `pnpm perf:trimmed-detail` ran cleanly on
`4e7b4dfc7` (`ratchet`-eligible 14-core Mac, 238 s) **without** the 600-message
skip cap: 0 problems, 216/216 visible-text parity checks matched across all 40
desktop and phone visits, and live typing peaked at 19 ms (0 over 100 ms).
Desktop turn expansion improved from 3–5 s / 8–12 s down to **0.28–0.43 s**
(complete) and **0.49–0.59 s** (trimmed) on 500-message turns, **0.19–0.21 s** /
**0.25–0.29 s** on ordinary (`mixed`) turns, and **1.1–5.0 s** / **2.1–6.5 s**
on 3,000-message autonomous turns (1,156–1,576 messages hydrated in the newest
turn); switching to the full transcript matched closely between modes (e.g.
3.67 s vs 3.74 s on Claude, 4.74 s vs 4.74 s on Codex). Default-on now waits
only on criterion 3.

Opus 5.6 implements each step and GPT-6.2 Sol reviews it before the next step
depends on it. Work integrates on a branch and reaches `main` with the flag off.
