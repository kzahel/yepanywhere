# Conversation View

> Conversation view is the default transcript projection that keeps user prompts,
> agent-authored text, images, and important failures visible while replacing
> routine tool activity with one compact, expandable elapsed/activity summary
> per agent turn.

Topic: conversation-view

Status: **landed** (2026-07-28).

See also:
[collapse-expand-mode.md](collapse-expand-mode.md) for richer action-outline
grouping rather than wholesale conversation condensation;
[session-ui-customization.md](session-ui-customization.md) for the configurable
toolbar surface; [ui-architecture.md](ui-architecture.md) for the render-item
boundary; [session-media-handles.md](session-media-handles.md) for transcript
media ownership.

## Motivation

YA's full transcript is valuable while an agent works, but reads, searches,
edits, commands, and tool results can make it hard to scan back to the actual
exchange—especially on a phone where scrollbar bookmarks are not practical.
The compact view must still show that work happened and allow one-step recovery
of the exact rows. It is a different view of the same loaded transcript, not a
provider-history rewrite and not deletion.

## Observable contract

- The feature and its two-bubble Session Toolbar control are **on by default**.
  The control uses the `last` narrowing tier and switches between the condensed
  conversation and full activity transcript. This is a deliberate
  [Vanilla Defaults](vanilla-defaults.md) exception approved as matching the
  normal condensed presentation of the Codex and Claude harnesses.
- The mode is browser/device-local, persists across sessions and tabs, and is
  included in browser-settings backup. The toolbar-presence choice for this
  control is also client-only: it is not sent as a
  `clientDefaults.sessionToolbarPresence` key to servers that may not recognize
  it. The last owner toggle on this browser profile is the default for newly
  opened sessions and tabs on that device; there is no duplicate default-state
  setting or cross-device last-writer synchronization. Existing stored mode and
  presence choices remain authoritative. Explicitly changing the toolbar
  control from hidden to shown activates Conversation view; merely changing a
  shown control's narrowing tier does not overwrite the current mode.
- A session or share that opens with Conversation view already active condenses
  the entire currently loaded transcript; default-on does not itself truncate
  history. Explicitly switching Conversation view from off to on in a mounted
  view starts at the latest 100 user turns. **Toolbar → Conversation View
  history** configures this browser-local activation limit from 10 to 500 turns
  in steps of 10 and includes it in browser-settings backup. The boundary is a
  user prompt: its corresponding assistant response and all following
  standalone display objects remain in order.
- When older loaded turns exist above that boundary, the ordinary top history
  affordance reports the visible turn count and reveals up to another configured
  window. If the canonical session also has unloaded history, the same action
  may request the next older page as the local boundary approaches it. Revealed
  history is ephemeral to the mounted view: it does not change the configured
  default, delete transcript data, or persist a provider/session mutation.
- Conversation view retains user prompts, session setup, transcript display
  objects, agent-authored text, ordinary system notices, warnings, and errors.
  Tool calls with media remain visible, using their existing media renderer, so
  images stay associated with the agent turn's text.
- Tool invocations declaring ACLI commentary also remain at their transcript
  position, including declarations inside code-mode output blocks. Their
  human-facing links, reports, and capture tables must not require expanding
  routine activity. The existing Tool commentary setting and server capability
  still govern rich presentation; when unavailable, the original output remains
  accessible through the ordinary tool row.
- Recognized schema-rendered workflow output has the same prose-level status.
  Tool rows containing workflow markers remain visible; merely running under
  a workflow's parent stage does not exempt unrelated routine activity.
- Routine tool calls (pending, complete, or aborted), Thinking rows,
  non-failing task notifications, and subagent-activity notices condense.
  Provider plan-checklist updates rendered through the canonical `UpdatePlan`
  tool remain top-level at their transcript position: they are supervision
  state rather than routine execution and do not count as hidden activity.
  A blocking question put to the user through the canonical `AskUserQuestion`
  tool stays visible for the same reason: the options offered and the answer
  the user chose are the user's own decision, and the transcript is the only
  record of it once the popup closes.
  Tool errors, incomplete calls, and task notifications whose structured
  status is `failed` or `error` also retain their ordinary rows because their
  summary or output path may be the only human-readable failure detail.
  Notifications without a structured failure status remain routine activity;
  YA does not infer failure from unconstrained summary prose.
- Each assistant turn with condensed activity ends in one summary button. A
  completed summary reads like `4m · 17 activities hidden`; the live
  edge reads like `Working 4m · 17 activities`. Once expanded, the completed
  summary drops `hidden` and reads `4m · 17 activities`, because the rows it
  counts are on screen directly below it. A durable completion marker in
  the latest turn—provider `turn_complete`, or a Stop-hook summary that did not
  prevent continuation—ends stale coarse `in-turn` presentation. A marker from
  an older turn does not apply after a newer user prompt, and explicitly
  provider-retained background work remains active after turn completion. If
  source timestamps are unavailable, the label keeps the activity count without
  inventing a time.
  Durations below 10 seconds retain one decimal place; durations from 10
  seconds onward use whole seconds (or the existing compact minute/hour form).
  Its disclosure triangle stays legible at the compact text size and is
  optically centered beside the live-status dot in both directions without
  changing the button's hit target.
- Clicking the summary restores every condensed row in its original transcript
  position. The summary remains at the turn end as the one-click collapse
  control. Direct expansion or collapse pauses tail-follow and keeps that
  clicked summary at the same viewport position from the first painted frame,
  including at the live edge, even though document height and scrollbar change.
  Late renderer content or styles keep the same disclosure anchor through
  subsequent size changes; a new scroll gesture releases that anchor.
  If that offset is
  unreachable, scroll position clamps to the new document bounds.
  New output does not pull the reader away from the disclosed activities;
  ordinary scrolling to the live edge or **Follow** resumes following.
  Manual expansion remains sticky while that session view stays mounted.
  A coarse-pointer browser may enlarge or adjust the target of a nearby tap,
  but disclosure changes only when the
  initiating touch lies within the summary's rendered bounds; a transcript
  gesture beginning in the neighboring blank area remains a scroll gesture.
- Switching the whole mode preserves bottom-follow when already at the live
  edge; otherwise it restores the visible render-row anchor (with height-delta
  fallback) so the reader does not jump to an unrelated passage.
- Switching the whole mode also preserves manual disclosure state for ordinary
  tool rows, tool-result media previews, and explored-tool outline groups while
  the session view remains mounted. The state records explicit per-control
  intent separately from each control's computed default. Returning a control
  to its current default removes its entry, but a later default change that
  happens to match the remembered value does not: reads never rewrite intent.
  Presentation-only hiding, including Conversation view and ordinary scrolling,
  does not discard an entry. An explored group is owned by its first semantic
  tool parent, so appending adjacent exploration cannot reset its disclosure.
  Active-window trimming prunes entries only when that semantic owner has left
  the loaded transcript; revealing an older still-loaded turn through **Load
  earlier** therefore retains its state, while refetching an evicted turn starts
  from the normal default.
- Search follows the currently projected transcript. Condensed tool/thinking
  text does not produce hidden matches; expanding its turn makes those rows
  searchable again. Arrowing to a match and pressing Enter jumps to the same
  render row as clicking that highlighted preview. Enter then closes search
  while pinning that row, so unhiding non-matches — including conversation
  activity, recap, and other synthetic rows that change height — cannot leave
  the reader at the pre-search place. Opening search leaves tail-follow.
  Closing search does not restart progressive reveal.
- The thinking-transcript visibility control composes with Conversation View
  instead of being shadowed by it. When thinking is visible, a compact preview
  follows the final activity summary on the same wrapping row. A completed turn
  keeps only its latest thinking block. While the next block streams, its
  immediately preceding completed block returns as the expanded previous
  preview, preserving live-turn context without leaving two completed cards
  behind. When that completed turn also has visible agent-authored
  conversation text after the thinking, the thinking preview and the
  thinking-height activity names hide after
  `CONVERSATION_THINKING_AUTO_HIDE_MS` (5s). Prose the turn has already gone
  back to work after is stronger than that: once agent-authored text is
  followed by condensed activity, thinking from before that text is no longer a
  candidate for either preview slot, so the resumed run shows its activity
  count alone. Prose with nothing after it keeps its thinking, because that
  thought is still the most recent thing the turn said about itself and the 5s
  glance and rollup below are what carry it away. The hide is a
  `CONVERSATION_THINKING_AUTO_HIDE_ROLLUP_MS` (1.5s) CSS height rollup of
  the activity+thinking row down to the compact summary: overflow clips
  from the bottom while a bottom-edge mask fades the clipping line, and
  the extras ease-in to `opacity: 0` over the same 1.5s so the shrink
  stays visible. The summary pill does not fade. After the 1.5s the extras
  unmount. The delay runs from turn completion, or from the moment the card
  appeared when that is later — a live turn's first thought, or thinking
  switched back on, is glanceable for its own 5s rather than vanishing on
  arrival. A turn already rendered as complete more than 5s ago starts
  compact, with no flash of the card. Live turns, and completed turns whose
  latest content is still thinking, keep the preview. Turning thinking
  visibility back on restores the preview even after auto-hide. A new turn
  interrupting the rollup returns the row to its natural height. A block
  restored by expanding its ordinary activity summary is not duplicated in
  the preview. Preview text participates in the projected search scope. The
  row packs the activity summary and available previews together whenever
  their measured target widths fit, then wraps whole cards when they do not.
- The activity list and the superseded *previous* thinking preview each cap
  their height to the current/latest preview's rendered content height, measured
  and published on the row as `--conversation-thinking-height`. Neither sibling
  may claim more vertical space than the current thinking block requests, and
  the previous preview's height is `min(natural, current)`, growing with the
  current block as it streams. Because the current block thus owns the row
  height, the previous preview disappearing at turn completion causes no
  shrink — and so no main-conversation autofollow flicker. The same cap covers
  the activity names, which shorten at turn completion as the bound below moves
  to the newly completed block. Growth of the published cap is applied at
  once; shrinks of two CSS pixels or less keep the previous value so a
  wrap/subpixel/scrollbar flap cannot restyle siblings at ResizeObserver
  cadence and, under follow, bounce the whole transcript. Larger shrinks
  (collapse, a replaced block) still publish. The current card's max-content
  width is measured once per thinking block, not on every streaming token.
- **A previous preview that wrapped below the current one gets a vertical
  budget instead.** The cap above is free only while the two cards share a flex
  line, where the previous card fits inside the height the current one already
  claims. Wrapped below it — the common tablet width, where the activity column
  and the current card fill the first line — its height adds to the row, the
  pair can outgrow the transcript viewport, and because the current card comes
  first it is the one that leaves the top of the screen under follow. So a
  wrapped previous card takes the smaller of the current height and the room
  left once the whole row still fits the viewport with two lines of the
  preceding paragraph showing. The transcript's own trailing content — later
  rows, bottom padding and fade — sits below the row inside the viewport at the
  live edge, so it is subtracted rather than spent. When even a two-line
  thought does not fit what remains,
  the previous card is dropped rather than shown clipped to nothing; the
  current card and the activity summary keep their ordinary treatment.
  Policy lives in
  `packages/client/src/lib/sessionDetail/thinkingPreviewBudget.ts` as pure
  functions; `RenderItemComponent` measures the geometry and publishes
  `--conversation-previous-thinking-budget` with `data-previous-thinking`
  `stacked` or `dropped` on the row. Four invariants make the decision
  stable, since dropping a card changes the space the next decision sees:
  - **Measure the first line and the current card, never the previous card's
    own height.** The wrap position, the card chrome, and the prose line height
    all come from siblings that are never dropped.
  - **A dropped card keeps its box in the flex layout at zero height.**
    Removing the item would change the wrap the budget was measured from, and
    the drop would then flap on and off.
  - **Same-line vs wrapped uses a deadband, not a 1px ceiling.** Cards share
    a flex line at a top delta of 1px or less and leave that state only once
    the previous card is more than 4px below. A 2px baseline wobble must not
    flap stacked vs side-by-side.
  - **The held reserve below is bounded by the same budget.** After the
    viewport shrinks — rotation, a taller composer — the row must not go on
    claiming a height the viewport no longer has.
- **The row keeps its high-water height for a cooling-off period.** The cap
  above stops the row growing past the current thinking block, but says nothing
  about shrinking: a long streamed block followed by a short one hands the
  height straight back, and under follow mode that drags the passage the reader
  is on down the viewport. So the row claims its tallest measured height as a
  `min-height` and gives it up only after wanting less continuously for
  `CONVERSATION_ACTIVITY_RESERVE_HOLD_MS` (30s). The hold is anchored at the
  moment content *first* fell below the reserve, so content that grows back
  into the reserve restarts the wait rather than spending it — a turn that
  alternates thinking and activity never releases mid-stream. Policy lives in
  `packages/client/src/lib/sessionDetail/activityHeightReserve.ts` as a pure
  reducer; `RenderItemComponent` publishes the result on the row as
  `--conversation-activity-reserved-height` and a `ResizeObserver` re-measures.
  Two invariants make it safe:
  - **Measure the children, never the row.** The reserve is applied to the
    row's own box, so measuring that box would feed the reserve back into
    itself and the row could never shrink. The natural height is the greatest
    child bottom relative to the row's top. For the same reason the observer
    watches the children as well as the row: while the reserve holds, the row's
    box is pinned, and only a child's resize reveals that content wants less.
  - **Reader gestures release it at once.** Collapsing a card (chevron) or
    dismissing the last card — which hides thinking entirely — is a request for
    the space back, so the reserve resets instead of leaving a 30s hole.
    Dismissing a non-final card gets no special handling: under rapid
    alternation a dismissal would not have saved the space anyway.
- A thinking card carries its **placement in the turn** beside its controls:
  how far before the turn's end that block last spoke, in the same compact
  form as the activity summary's elapsed time (`4.7s ago` against a
  `34s · 8 activities hidden` summary). This is placement, not duration — the
  summary already says how long the turn took, and this says where in that
  span the thought happened. The turn's end is the reference, which is the
  live clock while the turn runs, so the age advances on an active turn.
  A streaming block gets none: it is happening now. Sub-second ages are
  omitted, since the pulsing dot already carries recency at that scale, and a
  block whose provider gave no timestamps shows none rather than inventing
  one — the same rule the activity summary follows.
  The card label is what yields when the header is tight; the age and controls
  are fixed-size and carry state.
- Each thinking-preview slot can be collapsed or dismissed independently.
  Streaming updates to the block occupying a slot do not reopen a collapsed
  card. Dismissing the final visible card switches the thinking-transcript
  control off; switching that control on again restores both available cards
  expanded. Scrolling an expanded preview away from its live edge pauses
  follow for that logical block while it grows; when a new block replaces it
  in the same slot, that new block starts at its own live edge. A lone remaining
  card may use the width released by its dismissed peer.
- When at least one thinking preview is expanded, the activity column may show
  concrete activity kinds below its count. The visible count is decided by
  layout, not a fixed number: the list is newest-first and fills the height the
  current thinking block requests, so a short thinking block shows few names and
  a tall one shows more. The newest row stays whole at the top; when the list
  overflows, the oldest rows clip at the bottom behind a fade rather than a hard
  cut. File operations may add a basename and commands may add a bounded
  description or verb-first command fragment. These previews remain whole single
  lines and may truncate; by default they cannot widen the activity column. The
  complete ordinary tool summary remains available as a tooltip. The turn's
  compact activity summary keeps its ordinary expand/collapse hint on hover; a
  secondary click enlarges that hint into the same one-line count/duration
  headline in stronger weight plus the newest available ordinary activity
  summaries. The detail list is bounded to the same 24-row preview budget and
  newest-first order as activity names; the headline's activity count remains
  authoritative, and an ellipsis marks hidden thinking, semantic sub-actions,
  or older summaries that the preview cannot enumerate. Shell separators divide
  a command preview only outside quoted or escaped text, so a
  quoted regular-expression alternation or semicolon remains part of its
  argument while a real pipeline still supplies separate command segments.
  Because the names cap to the current/latest card's rendered height, collapsing
  that card clips them away; they never reserve vertical space.
- **The last complete thinking block bounds the list.** The names answer "what
  has happened since the thought I just read", so only activities after that
  block are named; everything earlier is already accounted for by the thought
  and stays folded into the count. The bound is deliberately the last
  *complete* block rather than the last block: while a new one streams the
  reader is still working out of the previous completed thought, so the
  activities that thought led to must remain visible rather than vanishing the
  moment new thinking begins.
  The bound is global rather than per-turn, so a turn that did no thinking of
  its own still measures from the thought the reader last saw. With no complete
  thinking block anywhere, nothing bounds the list and every activity in the
  turn qualifies; with no thinking at all there is no preview to attach to, so
  the turn shows only its count.
  Turn completion does **not** clear the names — an earlier revision hid them
  at turn end, which discarded exactly the activities the reader had not yet
  accounted for. Because the names cap to the current/latest card's height, a
  finished turn keeping them cannot grow the row.
- **Appearance → Wider activity previews** is a browser-local, default-off
  option included in browser-settings backup. In Conversation view it lets the
  activity column consume otherwise unused inline space and aligns thinking
  cards to the trailing edge, exposing more of long command and file previews.
  The rounded activity summary remains intrinsic-width. Thinking-card target
  widths, wrapping, height caps, and complete-summary tooltips do not change.
- A thinking card begins at a compact target width. Its target may grow as the
  same thinking block streams but never shrinks until that slot receives a new
  block; the card may then reset to a narrower measured target. Targets remain
  clamped by the card and row bounds. This per-block hysteresis avoids
  paragraph-by-paragraph layout oscillation without retaining a cross-turn
  moving average.
- Standalone bold lines that the thinking renderer recognizes as Codex outline
  headings use a smaller, lighter subhead treatment than ordinary Markdown
  headings. The treatment belongs to the shared thinking renderer, so it is
  identical in transcript expansion and Conversation previews without
  rewriting the source Markdown.
- Public session shares are the explicit default-state exception. Their
  independent read-only shell starts in Conversation view and exposes a compact
  floating icon toggle regardless of the owner's toolbar customization or last
  local mode. Owner and public views call the same window and conversation
  projection, so later visibility rules—such as meaningful documentation
  edits—take effect in both places.
- Live public shares use the normal session viewport's follow machinery.
  Incoming output follows while the viewer remains at the live edge (including
  its near-bottom continuation band); scrolling away preserves the reading
  position and adds **Follow** to the floating control cluster. Frozen shares
  show the Conversation toggle but no Follow action.

## Trimmed loading (experimental)

Plan: [trimmed session detail](../docs/tactical/199-condensed-session-detail-feed.md).
Off by default, and invisible when off: requests and responses are the same as
without it. **Settings > Development > Trimmed conversation loading** turns it
on for this browser only: it is stored apart from the other developer settings,
and settings backups neither carry nor change it. The setting says when the current server does not support
it; sessions then load complete, and the choice stays for other hosts.

The loading layer asks for `view=conversation` only when, at the moment of the
request, the browser-local developer flag is on, Conversation View is on,
Workflow tags are off, and the server advertises `condensed-session-detail`. It
waits for an unresolved version answer only when the other three already hold,
and stops waiting as soon as one of them no longer does. A view that has used
trimming asks only its own source for windows and bodies, even if another
source is selected meanwhile, and sends nothing once it closed. Version answers
always come from the source they are stored for.
Only whole windows and older pages are eligible. These always load complete:

- catch-ups after a known message, including the whole window a server sends
  when it no longer knows that message, and the windows the client requests when
  a catch-up fails or has no known message to start from;
- older pages read for in-session search, whose rows are outside the loaded
  transcript, where hydration could not fill them;
- subagent transcripts, asides, previews and public shares.

A message without its body carries `_bodyTrimmed`. The client then guarantees:

- **Full always wins.** Block content, structured results and the marker come
  from one copy. A complete copy from the stream, a replay, a catch-up,
  hydration or the window being replaced is never overwritten by a trimmed one,
  while the durable row still supplies metadata. A streaming partial, or a live
  copy with different blocks, does not count as complete.
- **A late window does not show one run of a call twice, or another run's
  output.** The server keeps the [live edge](#what-the-server-sends) whole, so
  live and saved copies of a call normally meet complete, and the ordinary
  reconciliation of each provider applies. When a read is answered minutes after
  the stream opened, the stream can already have replayed a Codex call that
  arrives trimmed, under another ID. The two then become one complete row with
  the saved ID if their own records show one run:
  - the same turn, tool and input, as far as trimming kept it;
  - the saved call started first, by at most 10 seconds, and had not ended when
    the live one started (one second is allowed for event handling);
  - if the turn was running the same command more than once at that moment, both
    copies ended within 50 ms of each other, and no other of those runs can have
    ended then. A run whose own live copy is already proven no longer counts.

  Codex often saves the results of parallel calls together. Identical runs are
  then indistinguishable, and each live copy keeps its own row beside the saved
  ones: a repeated row is preferred to a wrong output
  ([gap](../gaps/codex-repeated-command-merges-into-saved-run.md)). A row
  completed since it was loaded trimmed follows the same rule. Any other live
  call that looks like a trimmed one is another run and keeps its own row.
  The times compared are those the server and Codex wrote on the server's
  machine, never the browser's clock, and no request is added. The input is
  compared as it is between complete copies, so commands that already show twice
  in a complete window do so here too: those
  [naming a project file](../gaps/codex-linked-command-shows-live-and-saved-copies.md)
  and those [saved without a directory or with execution
  settings](../gaps/codex-bash-without-turn-cwd-or-with-login-still-duplicates.md).
- **Hydration changes bodies only.** It fills rows that are still loaded and
  still trimmed, by ID, without adding or moving any. Within a message it
  replaces the blocks that lost something and leaves the others as rendered,
  because prose rendered on another page can cite fewer sources. A result whose
  structured form lost something, such as an edit's patch, counts as such even
  where its text is short enough to have stayed whole. If the blocks do not
  match one to one, the hydrated copy replaces them all. Requests hold at most
  500 IDs, are shared between overlapping groups, and end with the window they
  were sent for. Each group can read its own loading or error state, and asking
  again retries. A busy server (429 or 503) is such an error; only a missing
  route or message leads to a reload.
- **Showing bodies completes them.** Turning Conversation View off, or Workflow
  tags on, hydrates every loaded message and anything a trimmed request already
  in flight still brings, whatever is revealed or parked. Going back stops the
  batches that were not sent yet. Turning the developer flag off only stops new
  trimmed requests.
- **Broken windows are replaced.** If a loaded message no longer exists, or the
  server cannot hydrate, the client reloads the window complete, once, without
  unmounting the view. Requests that need the same recovery wait for that reload
  and hydrate only what it left trimmed.
- **A reply counts only for the window it was requested for.** Replacing or
  giving up the window ends its life, and with it every request made for it: a
  first or cached-session load, a catch-up, an older page, hydration. A reply
  that arrives later is dropped, complete or not, before anything reads it. So
  is an older page that no longer ends where the window begins. The client then
  asks again for the window now loaded, after any recovery has settled and at
  most three times per demand. After that **Load older** offers to continue,
  hydration offers a retry, and a load reports an error. Closing the view ends
  the last window: nothing queued runs, and no request starts. These rules, and
  the binding to its own source, hold from the first load that asked for a
  trimmed window or waited to learn whether the server offers one. That includes
  a view that then loads complete because the server is older. Every other view
  accepts each reply, as it does with the flag off.

A session that never loaded a trimmed row does no extra work per stream frame.

Trimmed results keep their local app URLs, so the Apps menu is complete before
hydration. Only finished, saved output is trimmed, so an app it names counts as
history even once hydrated: it is offered but never opens the pane by itself.
A trimmed subagent launch keeps its description and the child it names; its
[launch row](provider-child-sessions.md#transcript-launch-row) returns with the
body. Codex's launches and its later calls to a child are never trimmed: their
row reads the answer, which is JSON text that no cut leaves readable.

### Rows without their body

A revealed turn gets its trimmed bodies requested as a whole, including the
groups inside it that are still collapsed. A turn is revealed when the timeline
shows its rows: expanded in Conversation View, or in the full view. That one
rule covers expanding a turn, rows that load older or a reload adds to an
expanded turn, search opening one, and turning Conversation View off. Turns that
search filters out, or that progressive rendering has not reached yet, are not
revealed. Neither is a collapsed turn, nor anything in a parked session. A turn
without trimmed rows sends no request, and collapsing and expanding a loaded
turn is instant. A session that never loaded a trimmed row is never searched for
one.

- **One request at a time.** The bodies of one loaded window are requested in
  batches, one after another, however many turns are opened at once. Whether a
  batch is still wanted is checked again when its turn comes: what was collapsed,
  filtered out or parked meanwhile is left out, without counting as failed.
  Revealing it again asks again. A failure ends the other batches of the same
  request only.

- **An absent body never looks complete or empty.** Until it arrives, a tool
  call shows its name, its ordinary one-line summary and **Loading…**; a
  thinking block shows only its name, never its shortened text. Neither can be
  opened. An explored group keeps its paths and counts, but a file cannot be
  opened from it yet, whether one call or one command read it, and its raw
  command details show the same loading row. A shell poll shown with the result
  of a later wait waits for that body. Failures, media, questions, whole
  thoughts and other rows the server keeps whole show as usual, even when their
  message is marked trimmed for something else.
- **Progress sits beside the expanded summary**, from the first frame. A failure
  replaces it with **Couldn't load** and **Retry**. Each affected row and group
  offers the same, since a turn can be taller than the screen and the full view
  has no summary. Retry asks for every failed body on screen. A failure stays
  until then, or until the turn is collapsed: expanding it again asks again.
- **Late bodies do not move the reader.** Following the tail continues. After a
  disclosure its anchor holds, in the same commit, through loading, failure and
  arrival. Otherwise the first visible prose stays where it is, or the first
  complete row where no prose is visible; rows after it can still grow. The
  position is measured when the bodies render, so a scroll made while they were
  loading counts.
- **Keyboard and assistive technology.** One polite status region announces
  loading, loaded and failed, once for the whole view. Focus stays on the summary
  through expansion, on a row through its retry and into its complete form, and
  moves to the owning summary or group whenever its focused Retry button goes
  away, whether it was pressed or not. On touch screens a pending row has one
  height in every state, large enough to tap.

In-session search looks only at text that has arrived, so it cannot find a word
inside a trimmed body in the loaded window. Older pages read for search are
complete.

### What the server sends

`view=conversation` on session detail trims initial windows, explicit
`fullHistory` windows and `beforeMessageId` pages, and the response then reports
`view: "conversation"`, even when nothing in it was worth trimming. Any other
value means the complete response. So does a request with `afterMessageId`,
found or not, or with `publicShare=1`.

- Every message keeps its position and fields except the omitted bodies. A
  message without `_bodyTrimmed` equals its copy in a complete response.
- Visible prose equals the complete response: citations are collected before
  trimming, from tool results without their inline image bytes, as a complete
  response reads them. Paths that a later bare filename needs
  ([basename aliases](project-path-links.md#recent-basename-aliases)) stay
  annotated on the trimmed command or result. No other path in a trimmed body is
  looked up, and no diff or highlighting is produced for it.
- A path that only an older page's omitted output names is not carried to a
  newer page, so with basename aliases on, a bare filename there can lack the
  link two complete pages would give it. Hydrating the older message restores
  it ([accepted](../gaps/project-path-basename-alias-pagination-seam.md)).
- Trimming happens before images are captured, messages are copied and prose is
  rendered. A provider reader's cached messages are never changed.
- Messages near the live edge stay whole: those not followed by a later message
  that is itself at least two minutes older than the newest one. A live stream
  may still deliver its own copy of them. This applies alike to every trimmed
  window and older page, whether or not a stream is open, and the request does
  not describe the reader's stream: a view usually sends it before its stream
  has replayed anything. For the same reason a session whose
  provider has not written a transcript yet is not trimmed at all.

`POST /api/projects/:projectId/sessions/:sessionId/messages/hydrate` takes
`{ messageIds }`, 1 to 500 IDs of at most 512 characters in a body of at most
512 KiB, and returns `{ messages, missingIds }`. Messages come in transcript
order, complete, with the media handles, links, sender and interruption source
that session detail gives them. It follows the same project redirects and is
authorized as a read ([limited users](limited-users.md#delivery-v1--settings--users)).
It changes no session state.

**The reader's copy of a visible block is authoritative.** A hydrated message is
complete, but the reader takes from it only the blocks and structured results
that were omitted, and keeps the visible blocks already loaded with their
rendered HTML. Citations and the latest task list in the answer are those of the
page a message is on, which can be cut elsewhere than the reader's window, such
as one narrowed by `tailTurns`: the same citation ID can then name another
source or none. The request does not describe the reader's window.

The route reads the same bounded pages session detail serves, newest first,
until it has every message. The work is bounded:

- **Per server,** two requests search at a time and 16 wait in order. One user
  holds at most 9 of those places, so others can still queue. Another request is
  refused with `429` before its search starts, project lookup included. The
  limit covers the search, which follows authorization: checking a limited
  user's access can refresh the retained session catalog first.
- **Per request,** the search ends after 32 pages, before searching a page that
  passes 50,000 rows, or before copying one that takes the named messages past
  32 Mi characters. The rows of the newest page are always searched.
- A request whose client has left gives up its place in the queue. Once started,
  it stops before the next page is read, the next image captured, or anything is
  copied or rendered (`499`). It keeps its slot until work under way has ended.
- To a safe restart it is a read: it does not hold the restart up. Closing the
  server's readers ends queued and running requests (`503`), including one that
  is already rendering its answer.

| Answer | Meaning | What the client does |
| --- | --- | --- |
| `200`, `missingIds` empty | every message is complete | fills them |
| `200` with `missingIds` | the whole history was searched; those messages are gone, for instance after a rewind outside YA | reloads the window complete, once |
| `200` with `missingIds` and `searchLimitReached: true` | the search stopped at a limit, or a branch change between two reads removed its place in the history; those messages may still exist | the same single reload |
| `429`, or `503` while the server restarts | no answer | marks the group failed and offers retry; no reload and no automatic retry |
| `403` | the user may not read the session, or an older server refuses a read-only user every `POST` | asks the same server for its version again; without the capability, reloads the window complete, once; otherwise marks the group failed and offers retry |
| `404`, `405`, `501` | no such session or route | reloads the window complete, once |

The reload cannot repeat by itself: a complete window has nothing to hydrate.
Messages further back than the search limit are then no longer loaded, and
become available again when the reader loads older pages.

A rewind made in YA does not remove messages. They move to a rewound group,
keep their IDs and can be hydrated. A live message can also go missing when the
provider saves it under another ID.

## Time and count semantics

The duration is an **elapsed activity span**, never CPU time, focused-work time,
or billing time. It starts at the earliest source-message timestamp among the
activities represented by the summary, so an older compact-history or other
retained turn-boundary row cannot inflate the result. For a completed assistant
turn it ends at the latest observed source-message timestamp in that turn. While
the latest assistant turn is active, its end is the current client clock.

The count is the number of activities hidden by this view. A tool parent counts
its ordered semantic display actions when the provider projection supplies
them; otherwise each hidden render item counts once. Media and retained
failure rows are not included because they are still visible.

## Deferred: meaningful documentation prose

There is a plausible middle ground between hiding every edit and showing raw
code-edit machinery: a documentation edit authored by the agent can itself be
conversation-relevant prose. This is deliberately **not v1 behavior** because a
filename or tool name alone cannot reliably distinguish prose from generated,
mechanical, or code-like changes.

A future implementation should prefer a compact `document name + bounded added
prose` card, with the whole edit block available only on expansion. It may emit
that card only when all of these are true:

- the target is classified as documentation by a conservative path/type policy
  (for example Markdown or another explicitly registered prose format), not
  merely because the filename happens to contain `doc`;
- the provider/compiler supplies trustworthy structured edit hunks and target
  paths, rather than YA scraping terminal output or rendered DOM;
- added lines are predominantly prose and fit a bounded excerpt after removing
  diff markers; code fences, generated sections, bulk formatting, vendored
  text, and large mechanical rewrites fail closed;
- the excerpt is agent-authored addition, not surrounding source context,
  deleted text, command output, or user-authored content.

When a doc edit is meaningful but no safe excerpt can be derived, the compact
form may say `Document edited: <name>`. Open questions are the excerpt bound,
whether multiple doc hunks form one card, and how to mark mixed prose/code
documents. Images remain ordinary visible media associated with the turn; this
extension must not absorb them into edit summaries.

## Implementation boundary

The history-window projection and `projectConversationView` run after the
stable provider transcript projection and before turn grouping, timeline rows,
search, and React rendering. The window selects a user-turn-aligned suffix;
`projectConversationView` then adds a synthetic `conversation_activity` render
item rather than hiding DOM nodes. Its output is identity-stabilized before turn
grouping: an unchanged synthetic activity summary must keep its render-item
identity while the live tail changes. This keeps owner/public behavior,
ordering, media retention, search scope, progressive rendering, scroll
anchoring, and historical turn memoization attached to the same render-item
model as the full transcript.

**Grow within a block, reset between blocks** (vs. an exponential moving
average over recent blocks): a complete thinking turn is normally only a few
seconds, so an occasional reset/reflow is acceptable. Slot-local monotonic
growth gives stable streaming layout while letting two later compact blocks
return to one row promptly.
