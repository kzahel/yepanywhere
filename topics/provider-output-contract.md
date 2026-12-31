# Provider Output Contract

> The provider output contract is the single spec for the normalized objects
> every provider integration must produce — message envelope, content blocks,
> structured tool results, status, and lineage links. The named TS types are
> the type definition; runtime validation stays off hot paths.

Topic: provider-output-contract

See also:
[provider-authoring](provider-authoring.md) (the workflow map — *how to add*
a provider; this topic is the output half, *what a provider should attempt
to produce*),
[provider-abstraction](provider-abstraction.md) (when a provider/model
conditional gets promoted to the `AgentProvider` seam),
[stream-persisted-render-parity](stream-persisted-render-parity.md) (the
convergence contract between the two delivery paths),
[stream-durable-id-dedup](stream-durable-id-dedup.md) (id stability across
stream and durable copies),
[provider-state-machine](provider-state-machine.md) (the status half of the
contract),
[provider-session-tree](provider-session-tree.md) (lineage capability audit),
[transcript-display-objects](transcript-display-objects.md) (display-only
objects that are *not* provider output).

## Rule: normalize in the provider layer, against this spec

All provider-specific shape conversion happens in the provider seam — the
session reader, the stream adapter, and their normalization helpers — and
produces the shapes named here. Routes, renderers, and the client must not
carry provider conditionals that repair output shape; a shape defect in what
a provider emits is fixed in that provider's normalization helper, behind
this contract. ([provider-abstraction](provider-abstraction.md) governs when
an existing scattered conditional gets promoted into the seam.)

Where normalization lives today:

- **Persisted path.** Readers (`packages/server/src/sessions/*-reader.ts`)
  return provider-raw payloads inside `UnifiedSession`
  (`packages/shared/src/session/UnifiedSession.ts`, a tagged union by
  provider). `normalizeSession`
  (`packages/server/src/sessions/normalization.ts`) is the central
  per-provider switch that converts raw entries to normalized `Message`s,
  delegating to provider-specific helpers
  (`packages/server/src/codex/normalization.ts`,
  `packages/server/src/sdk/providers/opencode-tools.ts`,
  `packages/server/src/sessions/claude-messages.ts`).
- **Stream path.** Provider stream adapters under
  `packages/server/src/sdk/providers/` emit messages that
  `normalizeStreamMessage` (`packages/server/src/subscriptions.ts`) touches
  only lightly; heavy provider-specific transforms belong upstream in the
  adapter.

New provider work extends those helpers; it does not add conversion logic
downstream of them.

## Two delivery paths, one durable-corresponding output

A session reaches the UI live from the **stream** and again later
re-read from **persisted** storage. Both feed the same render pipeline, and
[stream-persisted-render-parity](stream-persisted-render-parity.md) requires
items with durable counterparts to converge — same semantic tool calls and
*structured* result fields, not merely similar visible text. Useful live-only
tail events are allowed; they do not justify a YA-owned shadow transcript.
Message ids must match deterministically across the two paths wherever the
provider allows ([stream-durable-id-dedup](stream-durable-id-dedup.md)); a
provider whose ids genuinely cannot align sets the `needsApproxMessageDedup`
capability and accepts the tight content+timestamp reconcile backstop.

Pi projects an output-limit stop as a visible text block in the associated
assistant message, even for thinking-only replies. Live and saved views use
the same notice and saved assistant identity. Pi user image attachments use
base64 image source blocks in both views, with neighboring prompt text
preserved. The attachment preview decodes inline image bytes locally, including
in read-only shares. A reloaded Pi session reports context usage from the active
branch's latest usable assistant request after its most recent compaction.
[Pi provider contract](pi-provider.md#durable-transcripts--pisessionreader-opencode-db-reader-analogue)

## Typing stance: rigidly described, loosely enforced

The runtime representation is deliberately dict-like. The hot read path
casts (`JSON.parse(line) as ClaudeSessionEntry` in the Claude reader); the
client `Message` is an all-optional interface with an open
`[key: string]: unknown` index signature. There is no hot-path schema
validation, and none should be added — transcript reads and stream fan-out
are the highest-rate surfaces in the server.

The rigid description lives in named types, which are this contract's type
definition:

- `AppMessage`, `AppMessageExtensions`, `AppContentBlock` —
  `packages/shared/src/app-types.ts` (persisted entry + app extensions; the
  main app-side message type).
- Client `Message` — `packages/client/src/types.ts`.
- Server `Message`, `SessionSummary`, `Session` —
  `packages/server/src/supervisor/types.ts`.
- Zod schema families — `packages/shared/src/claude-sdk-schema/`
  (`entry/`, `message/`, `content/`, `tool/`, `guards.ts`), validated
  offline via `scripts/validate-jsonl.ts` and
  `scripts/validate-tool-results.ts` and in tests.

TS-only types are erased at compile time, so naming and expanding them has
**zero runtime cost**; the cost line is runtime `.parse()`, which stays in
offline validation and tests. Where a Zod schema exists, prefer the
`z.infer`-derived named type (as `claude-sdk-schema/types.ts` already does)
so the doc, the type, and the validator cannot drift three ways. A new
normalized shape gets a named exported type in `packages/shared` and a
mention here.

### Optional client schema diagnostics

The browser's developer **Schema Validation** setting is default-off. When it
is off, tool renderers do not run their advisory provider-result schemas and the client shows no
schema-diagnostic chrome. It is a provider-contract diagnostic, not a stream
health check or a response-delivery mechanism.

When enabled, mounted tool results run their renderer-owned schemas. Every
distinct issue detected during the browser page lifetime is retained even when
its row is outside the scroll viewport, keyed by tool name, issue path, code,
and message. A fixed center-bottom warning summarizes the unique issues by
sorted tool type and opens their details. Ignoring a tool suppresses its inline
warning/toast but does not remove its issues from the global summary; the
detail marks that group ignored. Disabling validation clears the diagnostic
registry. When rich offscreen row content is deferred, the mounted tool row
runs the same schema so deferral does not leave a summary gap; the renderer
still owns its inline warning once hydrated. Results that have never entered
the mounted transcript have not been parsed and therefore cannot appear in the
summary.

Bounded client display checks run independently of this setting. They grant
access only to checked callback data and never reject retained server records.
The 14 diagnostic entries and the deliberately omitted display tools are
accounted for in the registry inventory test; a provider diagnostic cannot
substitute for a display contract. Malformed rows still contribute diagnostic
issues even when rich content cannot mount.

Older servers sent Gemini CLI tool results as their routing envelope
(`tool_use_id`, `content`), which is not a structured tool result. Clients
still accept that envelope as checked text.

## The normalized message envelope

What a provider's normalization must attempt to supply per message. Unknown
fields are **passed through, never stripped** — consumers tolerate extras;
they rely only on the fields below.

- **Identity**: `uuid` (preferred) or `id`; consumers resolve identity as
  `uuid ?? id` (`getMessageId`). The id must be stable between the streamed
  copy and the durable copy of the same message (see parity/dedup above).
  Dedup and incremental fetch (`afterMessageId`) key on it; there are no
  content hashes anywhere in identity judgment.
- **Kind**: `type` — `user` | `assistant` | `system` | `summary`, plus
  provider-specific subtypes discriminated further by `subtype`. `role` is
  set for user/assistant.
- **Content**: canonical location is `message.content` (string or
  `AppContentBlock[]`); a top-level `content` convenience copy is added by
  the reader. Block types consumers render: `text`, `thinking`
  (+`signature`), `tool_use` (`id`, `name`, `input`), `tool_result`
  (`tool_use_id`, `content`, `is_error`). Unknown block types pass through.
- **Timestamp**: ISO-8601 `timestamp`. Load-bearing, not decorative: the
  approx-dedup backstop windows, pending-echo reconciliation, and ordering
  fallbacks all compare timestamps.
- **Structured tool results**: `toolUseResult` (and/or a `tool_result`
  block). The parity harness compares these as structured objects; a field
  present in the stream copy must survive the persisted copy.
- **Lineage**: `parentUuid` when the provider has entry-level parent links
  (see next section). Null/absent for linear providers.
- **App extensions** (added by YA downstream, never by the provider
  normalization itself): `_source` (`sdk`/`jsonl`), `_isStreaming`,
  `isSubagent`, `orphanedToolUseIds` — documented in
  `AppMessageExtensions`.

### Asynchronous Codex questions

Codex `request_user_input_async` produces an assistant message while the
originating turn keeps running. It is not a blocking input request or approval:
the user answers later through an ordinary message. YA keeps Codex's readable
fallback text as normal assistant content and preserves these fields on both
the live and persisted copies:

- `codexAgentMessageDelivery: "async"` identifies the asynchronous delivery;
- `codexAsyncQuestions` keeps the ordered question titles and nullable answer
  options.

Persisted normalization reads the canonical `item_completed` record whose
`AgentMessage` item has asynchronous delivery, retaining its provider item id.
Ordinary completed agent items and legacy `agent_message` events remain
suppressed because they duplicate full response items.

#### Completion blocks

Server Markdown shows each complete top-level `[YA-DONE]` block as a row: a
check in an open ring and "Done" for `scope=step`, a check in a solid disc and
"All done" for `scope=all`. The label's tooltip explains the scope. The
summary is ordinary inline Markdown. The end of the message also closes a
block that starts a paragraph, and the summary may be missing, so a last
paragraph of `[YA-DONE scope=all]` is enough, here and for boss wakes. Examples in code fences, lists and
quotes stay as written, as do Markdown files open in the viewer and a block
that has not finished streaming. The message remains one text block, so
copying it and its source view keep the original markers.
`augments/done-blocks.ts` owns the markup and `generated.css` its appearance.

#### Answering and discovering questions

The web client renders structured async questions as answerable transcript
content by default. It never guesses controls from arbitrary Markdown lists.
Servers without the two optional fields retain ordinary readable text; the
client uses existing message submission and steering routes and introduces no
endpoint or capability requirement. This optional-field compatibility plan and
the default-on behavior were explicitly approved by the maintainer on
2026-09-07. Blocking questions and approvals keep their separate lifecycle.

Each supplied option is a clickable, wrapping bullet row with a filled,
bordered button treatment and hover feedback matching the blocking interview
panel. Async options send immediately; they are not multi-select checkboxes.
A deliberate click
sends that exact option, except on an
[issue link](issue-session-associations.md#user-contract) or URL in it, which opens; no suggested selection submits itself. Selecting a
question from its menu reveals the original transcript context, highlights
the question, opens a separate inline free-form composer, and focuses it once.
Focus remains free to leave. Stream updates and transcript virtualization
preserve the inline draft and the main composer's independent draft.

In the inline reply composer, Enter sends the reply and Shift+Enter inserts a
newline. Enter during text composition does not send. Empty replies, repeated
held-Enter events, and submission while a reply is already sending do not send
another reply.

Choice and inline free-form replies send the complete question as a Markdown
blockquote followed by the exact answer, using steering during an active turn
and ordinary input after it ends. Source message id plus question index identify
the local question; neither a `Q:` prefix nor a random subsequent user turn
establishes answer identity. Successful submission shows **Reply sent**, which
does not assert provider consumption. Failure retains the draft and pending
state. **Reply in composer** is a secondary action: reveal the
question, insert its full quote through the existing composer insertion/undo
path, preserve existing text, and focus the main composer. Moving the reply to
the main composer immediately marks the question answered locally and clears
its reminders, including cross-session counts. The transcript says the reply
was moved to the main composer; it does not claim delivery to the provider.
The card's actions are worded buttons, not icons: **Write a reply** (or, with
the inline composer open, **Cancel**), **Reply in composer**, and **Dismiss**,
with **Send reply** at the trailing edge of the open composer.

**Dismiss** on the card is the same local dismissal as in the menu. A
dismissed, unanswered card keeps its question text, muted, and replaces the
options and actions with **Dismissed** and **Restore**. Opening a dismissed
question from the menu still shows its inline composer.

Before visiting a question, save the reading anchor, offset, and Follow intent.
Navigating among questions retains that first return destination. Successful
inline submission, **Cancel**, Escape in the inline composer, or dismissing
the open question closes the inline composer and restores the saved
anchor with Follow off, or the current live bottom with Follow restored, then
focuses the main composer without browser-induced scrolling. Cancel and Escape
keep the inline draft. Failure does not
perform this transition. New navigation, focus movement, or pointer/wheel
interaction while submission is pending takes precedence over stale return
state. A render row without connected, measurable geometry is not a completed
navigation target; reveal it through the transcript's normal bounded path.
Initial progressive transcript loading must finish revealing the rows before
the question jump consumes its scroll and focus request.

The persistent composer toolbar, including its collapsed form, offers a muted
amber outlined speech-bubble button whose question mark is drawn heavier than
the bubble and fills most of it. With room it reads
**3 questions · 1 turn ago**, using the youngest counted question's age,
and omits the age while that question is still in the current turn.
Actual toolbar space removes the age first and then the noun, retaining the
icon and count with a full accessible label. There is no pulse or focus theft.
The wider, viewport-capped menu opens upward and may cover the composer.
Oldest questions appear at the top, newest at the bottom. Each ellipsized,
single-line preview has an outlined background, a right-side worded
**Dismiss** button, and a separator between rows. When the question's time
is known, the row shows how long ago it was asked (**2h**, **3d**) at its
trailing edge; the row tooltip adds the question's age in turns once it is at
least one turn old. **×** appears only in the menu heading, where it closes
the menu.
Opening focuses the newest row; arrow keys navigate and Escape closes.

**Dismiss** silently dismisses a reminder without navigating, deleting
transcript content, or asserting an answer. Right-click or long-press opens a
one-action dismiss menu; holding alone deletes nothing. With two or more
undismissed questions listed, **Dismiss all** in the menu footer dismisses
every one of them: one session's in the composer menu, every listed session's
in the Inbox and sidebar menus. **Show dismissed** permits recovery, where
each row's button reads **Restore**. Opening or closing the menu resolves
nothing. An unseen dot clears
only after at least 60% of the actual question title is visible in an active
tab. Seen and sent are independent states.

#### Reminder duration and local state

One searchable **Question reminders** slider lives in **Toolbar** settings.
It ranges from 0 through 12 and defaults to 3. Zero hides both dedicated and
overflow reminder controls; transcript answering remains available. There is
no separate feature-enable setting. For a positive value `n`:

- The count and amber emphasis disappear per question after `n` subsequent
  user turns or `round(n × 160 / 3)` main-composer text changes.
- The quiet **Questions** button moves to ordinary toolbar overflow after
  `ceil(n × 8 / 3)` turns or `n × 200` text changes. At the default these two
  stages are 3 turns / 160 edits and 8 turns / 600 edits.
- A text change counts once; unchanged notifications and clearing to empty
  do not count. Inline answer typing does not age reminders. Whichever turn
  or edit threshold arrives first governs each stage.
- Turns never advance in a session left idle, so a question also reaches the
  retired stage three days after it was asked, whatever its turn and edit
  ages. A question without its own time is aged from its session's last
  activity, which it cannot postdate; with neither, only turns and edits
  age it.
- A focused button or open menu is not retired underneath the interaction.
  New questions restore visibility without reviving old aged/dismissed counts.

The transcript menu covers loaded history only, without background history
fetches. Aging affects reminders, never answer state or transcript content.
Per-question drafts, seen/sent/dismissed state, and edit ages are browser-local,
keyed by source, session, message id, and question index. Reloads retain them;
storage events synchronize tabs on the same browser origin. Other devices are
independent. When browser storage is unavailable, the current visit still
works in memory. Receiving the live and durable copy of one question must not
create duplicate controls or duplicate replies.

Sent quote replies also establish answered state independently of browser
records. A later user prompt must quote the complete question title (with
whitespace folded) and include nonempty reply text after that quote block.
Partial quotes, quote-only prompts, ordinary later messages, and quotes inside
code fences do not establish an answer. Each quote resolves only the nearest
preceding question with that title. The original card shows **Reply sent** with
the added reply text, superseding the local moved-to-composer label, and the
recovered answer is saved in client storage without clearing an unsent draft.
This recovery uses loaded transcript history and fewer than 32 subsequent user
turns; it never fetches history in the background. Cached answers survive that
window aging out. Dismissal without a sent quote reply remains local state.

A quote reply that another session sends for the user, such as a boss's
follow-up, answers a question the same way. It is not a user turn, so it leaves
the other questions as old as they were. A question that a boss
[passes on](project-boss.md#questions-passed-on-to-the-user) is answered in the
session it names.

The server's existing bounded recent-question scan excludes questions answered
by this same quote-reply rule, so unopened-session reminders also recover after
client storage loss. It compares full titles before clipping previews and
introduces no new capability. Each preview carries an optional `askedAt`, the
question message's recorded time; absent from older servers and from
projections persisted before it existed, it falls back to session activity as
described under reminder duration. Older servers may still show
collection reminders until the new client opens that transcript and saves its
recovered answers locally.

#### Discovery from Inbox and session navigation

Inbox rows and sidebar session rows show the
same local unanswered count as the transcript reminder. Inbox's toolbar and
sidebar navigation entry also expose aggregate counts. These controls are
default-on and share the existing reminder slider; zero hides them. Ordinary
unread-session counts remain separate. Unknown question inventories never
masquerade as a known zero.

Session-row question counts sit outside the title area's hover-menu overlay.
The menu and count retain separate, non-overlapping click targets on desktop
and touch layouts, including compact sidebar rows. A compact row's trailing
project name and status letter sit inside the title area, so the overlay
covers them and its trigger keeps one horizontal position on every row; they
reappear when the overlay hides and stay a link to the same session.

Click or right-click a count to open previews directly. Aggregate menus group
questions by session, with the most recently updated session last; questions
within each group remain oldest-first. Each session heading shows how long ago
that session was last active. Compact counts retain an icon and
accessible description. Where space is tightest — a sidebar session row, the
sidebar Inbox entry, a crowded composer — the control is the icon plus any
current count and never spells out its name, so it cannot crowd out the title
beside it. Menus may be wider than the button and choose the
available space above or below it. Dismissal and successful inline submission
update all mounted surfaces in the same tab, including sessions whose
transcripts have never been opened. Draft typing does not redraw every count.

The additive `asyncQuestions` list/Inbox/activity projection carries source
message id, question index, preview title, subsequent-user-turn age, and an
`omitted` flag. The current Codex reader scans at most the final 2 MiB of an
uncompressed rollout, retains at most 128 questions younger than 32 user turns,
and clips preview titles to 320 characters. Canonical completed async items
define identity; duplicate items do not create duplicate previews. Compressed
rollouts or an observation invalidated by a concurrent file change leave the
field absent. An `omitted` inventory tells the menu that earlier questions may
be missing and directs the user to the transcript. This bounded recent window
is not a complete historical question count.

Selecting a preview opens the source session with the existing 32-turn tail
request and resolves the exact question in that transcript. Replies always use
the full source title, never its clipped preview. Cross-session submission or
Return resumes Follow at the live bottom and focuses the main composer;
ordinary in-transcript visits retain their saved-position behavior. A missing
source question is not replaced by guessed text or an unrelated question.

This optional contract uses permanent capability ID 60, version-implied from
0.8.2 and explicitly advertised by source builds before that release. The
maintainer approved the plan on 2026-09-07 against v0.8.0 and v0.8.1, both of
which lack this projection. Current clients show collection counts wherever the
field is present, without checking the capability.
[Capability retirement](server-capabilities.md#december-2026-fixed-version-retirement).
No reply route or older capability meaning changes.

### Standalone tool output

A provider output that has no call id is visible context, but it is not a
`tool_result`: there is no honest `tool_use_id` with which to pair it. Codex
`function_call_output` records without `call_id` and live
`functionCallOutput` items therefore normalize to a `system/tool_output`
message. The row names the provider tool with its optional namespace and keeps
the output expandable on its own. It must never attach to the preceding tool
call by position or a fabricated id.

The provider item id is the row identity in both live and persisted paths when
Codex supplies it. `codexToolName` and `codexToolNamespace` retain the display
name, top-level `content` holds the readable output, and `toolUseResult` keeps
the structured value. For Codex function outputs whose structured value is a
nonempty array of only `input_text` items, readable content is the concatenated
text. Mixed, image, audio, resource, and encrypted arrays retain their
structured JSON envelope (with the ordinary inline-media sanitization rules).

Codex OSS command-execution messages forward the shared normalizer's
`_displayActions`, matching rollout-derived file actions. Shell-recognized Read
calls keep the same file affordances before and after reload. Native OSS parity
uses the durable `exec_command_end` record for result text and exit code;
function-output wrappers alone are not the authoritative execution record.

## Command execution metadata and clean output streams

Command-like tool results (Bash and shell-session polls such as Codex
`write_stdin`/`wait`) normalize per-command execution metadata and clean
unwrapped output streams into the structured tool result (`toolUseResult`)
when the provider reports them, instead of leaving provider headers/envelopes
embedded in output text or raw provider records:

- `stdout?: string` / `stderr?: string` — unwrapped command output stream(s)
  with provider headers (exit-code banners, timestamps, JSON wrappers)
  removed.
- `exitCode?: number` — the command's exit status.
- `durationSeconds?: number` — provider-reported wall time for the command.

**No commentary obligation in providers:** providers do not parse or understand
[ACLI tool commentary](acli-commentary.md) or workflow tags. Exposing clean
unwrapped `stdout` (and `stderr` when separated) on `toolUseResult`—either via
the canonical `Bash` structured result or as ancillary `stdout`/`stderr` fields
alongside a custom tool renderer's structured payload—is the single
provider-contract surface that downstream commentary/workflow presentation
reads (`packages/shared/src/transcript/toolCommentarySource.ts`).

Provider sources normalized today: Codex unified-exec chunk records
(`{chunk_id, wall_time_seconds, exit_code, output, session_id}` printed as
tool output — the chunk's `output` becomes the result text, raw chunk fields
pass through structured per the pass-through rule, and a `stdout` alias
rides alongside so renderers need no chunk knowledge), Codex shell text
envelopes (`Wall time[:] N seconds`, `Process exited with code N`,
`Exit code[:] N`), Antigravity `run_command` envelopes (`Command exited with
code N.` / `Command output:\n...` in both persisted logs and live ACP
`{ output }` wrappers), Grok `Bash` results (`buildBashResult`), Pi `Bash` results including nonzero exits
(`normalizePiToolResult`), and Claude SDK Bash successes
(while Claude failures may carry `is_error: true` plus a string beginning
`Error: Exit code N`, which transcript projection normalizes into combined
output and `exitCode`; without `is_error: true`, identical text remains
command output). Remaining provider gaps are tracked in
[`gaps/provider-shell-result-normalization-audit.md`](../gaps/provider-shell-result-normalization-audit.md).

Pi exposes its combined Bash output as `stdout` and supplies `exitCode` when
reported in result details or in Pi's trailing exit-status message. The
status footer is removed from structured output on failure so a line-one
ACLI declaration can still be read live and on reload.

Display rules (client, `getCommandResultMeta`/`formatCommandDuration` in
`packages/shared/src/transcript/shellToolOutput.ts`):

- **Exit code 0 is never shown** — success is the default; a visible exit
  code always means failure. Every nonzero command result shows `rc=N` in the
  collapsed row header, whether or not the command produced output.
- **Failure state does not recolor combined output** — the row's error-status
  dot and `rc=N` carry command failure. Known stderr remains error-colored;
  its foreground must retain strong contrast in dark and light themes.
  Combined provider output uses the normal output color.
- **Command output remains fixed-width** — source and enriched renderings of
  stdout, stderr, and combined output use the same fixed-width metrics. File
  links, glossary terms, and other annotations may change color or decoration,
  but do not switch the surrounding output to the prose face.
- **Runtime is a detail-view fact**: shown in the command detail surfaces —
  the Bash output modal, the expanded result body — not in collapsed row
  summaries, except alongside a nonzero exit code (`rc=1 in 12.5s`).
- Renderers read metadata through `getCommandResultMeta`, which accepts
  both the normalized fields and raw provider spellings
  (`exit_code`, `wall_time_seconds`), so a provider whose normalization
  lags still displays correctly once its fields pass through structured.
- A pending command call reads **Run**. A pending `write_stdin`/`wait` poll
  reads **Waiting**, while a completed poll keeps the historical **Shell**
  label. Its linked command/session summary supplies the execution context, so
  a long-lived command and the current wait are visible as distinct activity
  rather than two apparently equivalent running commands.

### Compact shell poll results

A completed `WriteStdin` poll with no submitted input and one short output
line (at most 500 characters) displays that line directly beside **Shell**,
without an expansion control or a repeated result body. Failures use the same
presentation and retain their nonzero `rc=N`; an error without a reported
exit code retains **Error**. Output uses fixed-width text and can scroll
horizontally on a narrow screen without expanding the row.

One known wait outcome is informational: `rc=1` with the complete line
`timeout waiting for <target> to reach not-running; current status=running`
means the observation window ended while the target remained active. Its
single line reads `Waiting <target> · running`, with yellow
text and a yellow timeline dot, no `rc=1`, and no error label. This exact
recognizer does not reinterpret other exit-code-1 failures or other timeout
messages as harmless waiting. The original result remains intact in provider
data; only this display is simplified.

The timeout sentence comes from `agentctl`, rather than from Codex itself,
which reports it on stderr, so recognition reads a result's combined
stdout/stderr rather than stdout alone. Recognition follows envelope decoding
and applies to normalized Bash commands and WriteStdin polls alike. Other
provider envelopes can feed this same interpretation without introducing
provider-specific message types.

One recognizer decides both presentations: `shellPollOutcome` in the shell
renderer module classifies a result as the recognized wait outcome, an
ordinary compact line, or neither. Its callers own only what a *call* can
hold — which tools and call states can carry a poll, and whether the call
submitted input or read a file — so a change to the line's length bound,
envelope handling, or the recognized sentence lands once. A renderer or row
that displays this outcome translates its own labels; the recognizer returns
data, never display copy.

File-backed reads, submitted input, multiple output blocks, multiline output,
and longer lines keep their existing detailed presentation. Recognized
code-mode execution envelopes use the shared output decoder; their command
exit code survives removal of envelope boilerplate.

This is a presentation of the existing normalized `tool_use` / `tool_result`
pair, not a new normalized message or content-block type. IDs, source records,
failure status, and complete result data are unchanged. Keeping this decision
in the client allows an updated hosted client to display existing server
results without a new protocol capability.

## Web browsing results (Codex `web.run`)

Codex's namespaced browsing tool (`web.run`; `web__run` when flattened into
a code-mode `exec` script) normalizes to canonical tool name `Web` with the
structured result `CodexWebRunResult`
(`packages/shared/src/codex-web-run.ts`). The provider prints one text blob
— a script envelope (`Script completed` / `Wall time N seconds` /
`Output:`) followed by page blocks separated by an exact 80-dash rule. Each
block is a `Title (URL)` line plus a marker line carrying a follow-up
reference (`turn0search4`), `[wordlim: N]`, and `Key: value;` metadata
(Published, Crawled, Content type, Source, Redirected to URL, Total lines);
the body is either windowed page lines (`L0: …`, several may share one
physical line) or a prose search snippet.

The parser (`packages/server/src/codex/webRun.ts`) treats the U+E200–E202
private-use citation wrappers as format-significant markup:
`cite<id>†<label>[†<domain>]` reduces to its visible
label, bare page references drop. It fails closed — output without the
envelope or a page block keeps its raw-text presentation — and the
normalized `content` string drops the envelope, so "Script completed" never
reaches rendered text. The client `Web` renderer
(`packages/client/src/components/renderers/tools/WebRenderer.tsx`) renders
page content in the prose output font (it is web prose, not terminal
output) and mirrors the shell-output preview affordances via the shared
primitives in `renderers/tools/outputPreview.tsx` (first-N-lines clamp,
tail tooltip, hidden-line badge, hover copy button, click-for-modal).

### Citations in assistant answers

Assistant Markdown resolves complete `\uE200cite\uE202turn…\uE201` markers to
ordinary external links labeled with the source hostname; the link title holds
the source page title and optional line locator. Multiple source IDs produce
separate links. Inline and fenced code retain literal markers. Malformed or
incomplete markers remain literal until complete. Missing, evicted, conflicting,
or unsafe source URLs render a readable `[turn…]` reference without an invented
link. Original provider text and transcripts remain unchanged.

Sources come only from tool results in the available transcript window:
normalized Web pages, raw browsing page headers, or nested MCP/code-mode JSON
output. User prompts and assistant prose cannot introduce source facts. URLs
must be HTTP(S) without embedded credentials; titles and destinations are escaped
and pass through the existing Markdown sanitizer. A source outside the loaded
history/replay window stays unresolved; citation rendering does not start a
transcript scan, network request, or provider call to recover it.

Persisted responses collect source facts once before parallel message
augmentation. A live subscription collects each result once and releases its
index with the augmenter. Each index retains at most 1,024 sources and 512 KiB of
UTF-16 source text, evicting oldest entries; one result's extraction is capped
at 4,194,304 visited characters, 4,096 values and twelve nesting levels. Markdown cache
keys snapshot only the current answer's cited source facts, so another session
or an arriving source cannot reuse a stale or wrong link, and unrelated sources
do not invalidate the answer. The existing server block renderer produces the
links for both streaming and completed HTML. No React history scan, browser-side
citation index, new protocol field, or additional dependency is involved.

File and line references use the [Codex assistant directive contract](rich-text-rendering.md#codex-assistant-directives).

## Inline base64 is interchange-only

JSON is the interchange representation, and base64 is how binary survives
inside it. The API wire format and the persisted jsonl legitimately carry
images as inline base64 content blocks — JSON has no binary type, and the
transcript is a replayable log. That legitimacy ends at ingest: past the
boundary where wire messages become retained client/session state, binary
payloads belong behind refs/handles (server-served media refs, or client
`Blob` + object URL), never as inline base64 strings held in memory. A heap-resident base64 string costs ~2.7x
the raw bytes (base64 overhead x UTF-16), is pinned to the JS heap where a
`Blob` could be spilled by the browser, and re-streams at full weight to
remote clients on every fresh transcript load.

Direction: the **server** owns the conversion, not the client. Whatever
the harness emits with inline base64 — user-pasted screenshots, tool
results, or assistant-*generated* images — is extracted at the server's
provider seam; the client receives either binary over the existing
authenticated channel or a media URL. The URL form carries security
obligations, not just plumbing:

- same authn/authz as the transcript itself — an unguessable capability
  URL is not authorization (URLs leak via logs, history, referers, and
  shared screens);
- opaque media ids mapped server-side, never client-supplied paths;
- correct `Content-Type` with sniffing disabled, and script-capable
  formats (SVG) served neutralized — generated media is untrusted input;
- must work over both transports: direct HTTP and the relay tunnel,
  where a side-channel HTTPS fetch would bypass the end-to-end
  encryption — media on the relay path rides the encrypted channel.

Known debt: today the client `Message` model retains wire-shaped blocks,
so inline base64 rides through to render and into the session-detail
transcript cache. The measured retention charges
([session-detail-data-layer](session-detail-data-layer.md)) count that
payload at true weight, which contains the damage but does not fix the
representation. The intended client seam is the session-detail ingest
boundary once the store-authoritative migration completes, consuming the
server-served refs above (which also cut transcript transfer to mobile
clients). [`session-media-handles.md`](session-media-handles.md) records
the problem statement, measured local evidence, and a possible opaque
media-id lookup model. When it lands, resume/replay and the offline Zod
validation paths must reconstitute or tolerate handles.

## Status

The status half of the contract is
[provider-state-machine](provider-state-machine.md): `processState`
(`idle`/`in-turn`/`waiting-input`), `sessionLiveness.derivedStatus`,
compacting, and ownership. Providers supply raw process/stream events; the
seam derives these normalized states — the same
normalize-in-the-provider-layer rule applies.

## Lineage: forest links at two levels

Provider lineage appears at two distinct levels, and the contract keeps them
separate:

- **Entry-level parent links** (a message forest inside one transcript):
  Claude `parentUuid` (single-parent branching forest — see the
  `packages/shared/src/dag.ts` module header), Pi v3 `id`/`parentId`.
- **Session-level source links** (lineage between session ids): Codex
  `forked_from_id`, OpenCode session `parentID`, and YA-created transcript
  copies. YA surfaces ordinary copy provenance as `forkedFromSessionId`.
  `parentSessionId` is a different, interactive relationship reserved for a
  YA `/btw` aside's Mother and is explicit through
  `parentSessionKind: "btw-aside"`.

Distinguish **harness-native data model** from **what YA currently
surfaces**. Capability flags describe the latter only: Pi natively maintains
a tree (`/tree`, per-entry `parentId`) while YA reads just the active-leaf
path, so Pi's `supportsDag` is `false` without contradicting Pi's data
model. The audit and the proposed `sessionTree` capability live in
[provider-session-tree](provider-session-tree.md).

**Traversal rule**: any parent-link traversal — linearization, reorder
repair, walk-to-root, tree projection — uses the shared facility in
`packages/shared/src/dag.ts` (`orderByParentChain`, `needsReorder`, over the
`DagOrderable` view) rather than a hand-rolled per-provider walk. The
facility is deliberately a small family, because the traversals differ by
intent: conservative reorder repair (never invents order), active-leaf path
selection, and lineage/tree projection. Extend it by generalizing the
id/parent accessors (today it hardcodes `parentUuid`), not by copying the
loop. Known debt predating this rule: the Pi reader's walk-to-root and the
Claude reader's DAG handling are self-contained.

## Capabilities registry

Client-side capability flags (`ProviderCapabilities`,
`packages/client/src/providers/types.ts`): `supportsDag`,
`supportsCloning`, `needsApproxMessageDedup`, `approxDedupExcludesTools`.
Each flag is a claim about how far the provider's normalization satisfies a
section of this contract; when a provider's normalization improves (e.g.
deterministic id alignment lands), flip the flag in the same change.
