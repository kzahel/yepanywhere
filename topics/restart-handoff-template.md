# Restart / Handoff Template

Topic: restart-handoff-template

The text a fresh session receives as its first user message when a running
session is restarted or handed off. Built server-side by
`buildRestartHandoff` in
`packages/server/src/routes/session-restart-handoff-text.ts` and
`buildRestartTranscript` in `session-restart-transcript.ts` beside it,
seeded via `startSession` from the `POST
/projects/:projectId/sessions/:sessionId/restart` route (handoff mode).

Distinct from two neighbours:
- **fork** mode copies the real provider transcript into a new session; it does
  not use this template.
- [`forged-transcript-handoff`](forged-transcript-handoff.md) is a proposed
  *replacement* for this template (write a filtered provider-format transcript
  and resume it). This doc governs the template that ships today.

Related: [`compact-and-handoff`](compact-and-handoff.md),
[`session-context-actions`](session-context-actions.md),
[`session-reactivation`](session-reactivation.md).

## Launch-settings inheritance

A same-provider restart may inherit the source session's durable model, service
tier, thinking, and effort settings. A cross-provider handoff does not: those
fields describe the source provider's catalog and controls, so omitted values
use the destination provider's defaults. Explicit destination values still
apply. Provider-neutral policy—including permission mode and sandbox
ownership—continues across the handoff unless the request supplies a valid
override.

## Where the successor starts

A handoff starts in the folder its source works in: the project's, a
[worktree](project-paths.md#continuing-a-worktrees-session) or a sandbox's. If
that is a worktree that was deleted, it starts in the project the source is
listed under instead. The client does not choose. `GET .../restart/handoff` and a handoff
`POST .../restart` both report the choice:

```ts
handoffTarget: {
  projectId: string; // the project the successor is listed under
  path: string; // the folder it runs in
  deletedWorktreePath?: string; // set only for that fallback
}
```

The worktree can be deleted or restored while the user edits the draft. The
dialog sends the previewed target back as `expectedHandoffTarget`. When the
handoff would now start elsewhere, the server answers 409 with
`code: "handoff_target_changed"` and the current `handoffTarget`, before it
compacts or interrupts the source. The dialog keeps the edited text, names the
new folder and asks the user to start again. A request without the field starts
wherever the source's folder leads, as before.

Starting agrees to that folder, so the dialog holds **Start handoff** until the
preview has loaded; the message can be written meanwhile. A server without the
`deleted-worktree-handoff` capability previews no target, and the handoff then
starts without one. When the preview fails, the dialog says why, offers **Try
again** and keeps holding the start. A fork needs no preview.

A deleted worktree whose path another repository has taken is refused with
`code: "worktree_unavailable"` before the targets are compared, because no
target could be agreed to.

After a fallback the text names both folders: `- Project path:` is the project
the handoff starts in, and a
`- Source worktree (deleted, …)` line says that the source's files and
uncommitted changes are not there. The session-turn hint stays, since the
source's transcript does. A fork copies a session that must go on in its own
folder, so it is refused (`deletedWorktreePath` tells the dialog to disable it).

## Why lean matters here

At handoff time the user often **cannot compact** (over provider quota), so no
`## Provider-Native Compact Summary` is present and this template is the *sole*
recovery payload. Every token spent on framing noise is a token unavailable to
real recent turns. The template therefore optimizes for signal density, and
leans on a pointer back to the source session for any detail it drops.

## Slimming contract (implemented)

The activity/transcript projection keeps only what a successor can act on
without the (dropped) tool output:

**Kept**
- Recent **user turns** — verbatim, the load-bearing directions. A light
  `### user` divider separates them; timestamps removed.
- Real **assistant prose** (conclusions/explanations the agent wrote).
- **Shell commands** (`Bash`/`shell` tools) rendered bare as `$ <command>` —
  the one tool class whose intent reads without its output.

**Dropped entirely**
- All timestamps (were on every turn/tool line).
- **Non-shell tool_use** lines (`Read`, `Edit`, `Write`, `WriteStdin`, …) — the
  call detail is in the source jsonl, not here.
- All **tool_result** lines (the `output omitted (N chars)` placeholders).
- All **thinking** blocks/placeholders.
- Per-item `### role`/timestamp headers in the **activity** section — assistant
  prose and `$ commands` are self-delimiting under the section header.

Rationale for aggression: detail is recoverable from the source jsonl (see
*Provider hint* below), so the handoff need not carry it.

Code: `summarizeToolUse` (shell-only), `renderRestartActivityContent`
(results/thinking → `""`), `formatRestartMessage` (bare activity, `### user`
divider), `shellCommandFromInput`. Size budgets remain the `RESTART_HANDOFF_*`
constants (40k total); slimming frees room within the same caps.

An edited draft is accepted only as a string no longer than that same 40,000
character total budget. The restart route rejects malformed or oversized
drafts before attempting compaction or interrupting the source process, so an
invalid replacement request cannot sacrifice the live session.

## Source Session block (implemented)

```
## Source Session

- Session ID: <id>
- URL: <the client URL the user was on>    (omitted if absent/invalid)
- Project path: <path>
- Provider: <provider>
- Model: <model>
- Full transcript on <YA hostname> (read or grep there …): <path>
  (omitted if unknown)
```

- **URL replaces the internal process id.** The client passes
  `window.location.href` as `sourceUrl` in the restart body
  (`RestartSessionModal` → `api.restartSession`); the server validates it to a
  single `http(s)` token (`formatRestartSourceUrl`) and renders it verbatim. It
  is self-documenting and clickable/resumable, unlike `Previous YA process:
  <uuid>`.
- **Transcript pointer** (see below) identifies both the YA host and the
  host-local path.
- **session-turn consult line** (`formatRestartSessionTurnHint`): when the
  source provider is a claude or codex family, one line offers
  `echo '<question>' | session-turn <harness> <session-id>` — a live
  alternative to grepping the transcript. The helper (an external tool over
  YA's provider-host protocol, `topics/provider-host-api.md`) submits the
  turn through the incumbent worker's own queue, or resumes an absent
  worker atomically, so the source session is consulted without a second
  writer or transcript fork. The line renders unconditionally for those
  providers and says the helper is optional; hosts without it lose nothing
  but the hint. Other providers get no line.
- **Dropped:** the `- Provider-native compact: …` status line (the compaction
  *attempt* still runs for its boundary effect — `tryRestartCompact` — its
  status is just no longer echoed) and the `- Restart reason:` line (always
  "Manual restart from Yep Anywhere" — no signal).

## Restart compaction observation lifetime

The restart/handoff compaction attempt releases its boundary subscription and
12-second deadline when it completes, times out, observes process error or
termination, or dispatch refuses or throws. A dispatch exception still
propagates; observation setup failure propagates before dispatch. Cleanup
does not cancel provider work or establish readiness for the next queued turn.
Restart and resume compaction retain their separate dispatch and result policies.

- Restart compaction checks idle once, before command discovery, waits 12
  seconds, and accepts only a compact boundary as completion.
- [Resume compaction](resume-compaction.md) rechecks input intent and idle
  after discovery, waits three minutes, and also accepts a success status.

Do not merge them without choosing a policy. A compact boundary alone does not
prove that the provider is ready for the next message.

## Provider transcript pointer (implemented)

The provider's **reader** — not the runtime `AgentProvider` — owns transcript
storage, so the pointer comes from `ISessionReader.getSessionFilePath(sessionId)`
(`packages/server/src/sessions/types.ts`), the same optional method already used
for cloning. It returns the source session's on-disk `.jsonl` (or `null`).
Layouts differ per provider, which is why it's reader-owned:
- Claude: `<sessionDir>/<sessionId>.jsonl` (added to `ClaudeSessionReader` in
  `reader.ts` — the one reader that lacked it; probes every `allSessionDirs`
  candidate and stats for existence).
- Codex: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (scan by id).
- Pi: `~/.pi/agent/sessions/--<cwd>--/<ISO-ts>_<uuid>.jsonl` (scan by id).
- opencode: DB-backed → returns `null` → no line.

Wiring: the restart route resolves the source reader via `resolveSessionReader`
(the renamed general resolver, formerly `…ForAgentContent`), calls
`getSessionFilePath(sessionId)`, and threads the result to `buildRestartHandoff`
as `sourceTranscriptPath` (rendered by `formatRestartTranscriptPath`).

The pointer references the **source** session and is a plain file on the YA
server host, so switching providers does not change which reader resolves it.
The line names `os.hostname()`.
Absent/`null` → no line.

## User-highlight marking (proposed, postponed)

**Not scheduled.** Design as agreed:

- **Motivation.** When handing off, the user highlights the region they care
  about. Since the handoff carries only the last-N turns and the highlight is
  almost always within that already-included region, no separate composer field
  is needed (an earlier "editable prefilled field" idea is superseded) — mark it
  **in place**.
- **Marking.** Wrap the highlighted span in regular XML-ish tags, e.g.
  `<user-highlight>…</user-highlight>`. Highlights can be intraline, so the
  tags are ordinary inline markers (split lines or inline as needed), not
  line-oriented open/close delimiters.
- **Granularity: message-range.** The browser selection is over the *rich* chat
  UI, but the handoff is a *summarized* projection, so an exact character span
  won't reliably appear verbatim. Identify which messages the selection
  intersects (via DOM message ids), include them, and wrap that message range.
  Optional substring-narrowing only when the selected text still appears in the
  rendered message; never rely on it.
- **Window extension.** If the highlighted region starts before the normal
  last-N cutoff, extend the included range backward so the whole highlight is
  present (bounded by `RESTART_HANDOFF_MAX_CHARS`).
- **Transport.** Client passes the selected message-id range (and optionally the
  selected text) in the restart body, alongside the existing `sourceUrl`.

## Tests

`packages/server/test/supervisor/restart-compaction.test.ts` protects observer
teardown, dispatch ordering and boundary-only completion independently of HTTP.

`packages/server/test/routes/sessions-metadata.test.ts` — "summarizes fallback
activity and appends queued turns last" asserts the slim format (URL line,
transcript-pointer line, `$` bash command kept, prose kept; timestamps /
non-bash tool_use / tool_result / thinking dropped) and is the guard for this
contract.

`packages/server/test/session-sandbox.test.ts` — "reconstructs a private
transcript reader after metadata reload" covers `ClaudeSessionReader
.getSessionFilePath` (found in an additional dir; `null` for a missing id).
