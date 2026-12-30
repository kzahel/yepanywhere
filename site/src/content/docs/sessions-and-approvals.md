---
title: Sessions and approvals
description: Start and resume sessions, supervise tool requests, steer compatible agents, and queue safe follow-ups.
---

The session view combines the user/agent conversation with tool activity,
approvals, diffs, files, usage, and delivery controls. Agents run on the server,
so browser disconnects do not by themselves stop active work.

## Start and resume

Use **New session** to choose a project, provider, model, permission mode, and
thinking controls. Every existing Claude Code and Codex session appears in the
session inbox and can be opened or resumed with its history.

The inbox groups sessions by attention and activity so a waiting approval does
not disappear among recent but idle work. Star or archive sessions to keep the
working set useful.

### Inbox labels, visibility, grouping, and bulk actions

- **Session labels.** Attach up to 16 labels per session (the editor suggests
  `implementor`, `reviewer`, and `supervisor`, and accepts any lowercase label
  you type). Labels appear as pills on session cards and can be filtered with
  the multi-select label filter. Note: there is no "boss filter" in the Inbox
  UI—filtering by boss is an [HTTP v0 Agent API](/docs/multi-server-and-agent-api)
  query (`?boss=caller`) for boss sessions.
- **Inbox visibility.** Keep background or worker sessions out of your way
  with per-session visibility: `default` (every tier), `active-only` ("Hide
  when done": only Needs Attention and Active), or `attention-only` (only Needs
  Attention). Turn on **Show hidden** in the Inbox toolbar whenever you want to
  inspect hidden sessions.
- **Grouped Inbox.** Switch the single-host Inbox toolbar from **Flat** (the
  default) to **Grouped** to nest worker sessions under the session that
  created them. Trees with a waiting child expand automatically.
- **Multi-select and bulk actions.** Select multiple Inbox rows to mark read,
  star, or archive in one step, with **Undo** if you change your mind.

### Linked Git worktrees

Sessions started inside a linked Git worktree appear under their main project
with a **worktree badge**, and forks, clones, and restarts stay in that
worktree. If the worktree is later deleted on disk, Yep Anywhere offers a
one-step handoff to move the session back to the main project (changes that
existed only inside the deleted worktree are gone). Yep Anywhere discovers and
switches worktrees you create; it does not create or remove worktrees. See
[Files and source control](/docs/files-and-source-control).

## Continue in another desktop app

### Claude Desktop

Use an explicit resume link to import a local YA-created Claude Code session
into Claude Desktop. Its **Import CLI sessions** button and `/resume` picker
can omit sessions created through the Claude Agent SDK, including YA sessions.

1. Wait for the current response to finish. In the session menu, choose
   **Copy session id** to copy the full Claude session UUID.
2. If YA still owns the provider process, choose **Terminate** in that menu.
   Closing the browser tab or interrupting a turn does not release the process.
3. On the Mac where the session files live and Claude Desktop is installed,
   open this link, replacing the placeholder with that UUID:

   ```sh
   open 'claude://resume?session=YOUR_CLAUDE_SESSION_UUID'
   ```

Desktop imports the existing conversation even when it was absent from its
picker. Keep the normal SDK launch settings; no `CLAUDE_CODE_ENTRYPOINT`
override or transcript editing is needed. Continue from only one app at a time:
do not send another YA turn while Desktop owns the session.

This route was verified on macOS with Claude Desktop 2.37337.1 and Claude Code
2.1.296. Recent Claude Code CLIs also expose
`claude --desktop --resume <session-id>`; see Anthropic's
[Desktop handoff documentation](https://code.claude.com/docs/en/desktop#coming-from-the-cli).

### ChatGPT desktop

ChatGPT desktop can automatically import YA-created Claude Code sessions from
local Claude history. With automatic updates configured, no per-session import
action in YA is needed. If the sessions already appear, you can open them there
directly.

If they do not appear, check **Settings → Import** and its automatic updates
setting. OpenAI documents importing supported recent Claude Code history,
currently chats from the last 30 days; see
[Import from another agent](https://learn.chatgpt.com/docs/import). This imports
history into ChatGPT chats; it is separate from Claude Desktop continuing the
original Claude session.

## Choose the transcript detail

The full activity transcript preserves the conversation, every tool call, and
thinking when the provider makes it available. Expand individual tool and
thinking blocks when you need their detail.

Use **Conversation view** to condense routine activity into a calmer reading
flow. Collapsing a block or switching views changes only the presentation; the
underlying session detail remains available in the full activity transcript.

## Approvals and permission modes

When a provider asks to use a guarded tool, the session shows the proposed
action and available choices. Review paths, commands, and unsafe Unicode before
approving. Rejection returns control to the agent without pretending the tool
ran.

Permission modes are provider-dependent. More permissive modes reduce prompts
and increase risk; use them only in a project and environment where the agent
is allowed to make those changes.

## Give an idle session a new task

Put the command on its own first line and your prompt below it.

```text
/new-task
Check the mobile layout of the settings page.
```

If the session has used at least 150,000 context tokens, Yep Anywhere
compacts it first. Below that threshold, or when usage is unknown, your
prompt goes straight through. For a follow-up, just send your message.

- `/new-task compact 60%` uses the session's context window as the limit
  and compacts at 60% of it. Use `always` or `0` to skip the size check.
- `/new-task clear 100k` starts a fresh session at 100,000 tokens.
- `/clear` with a prompt starts a fresh session regardless of size.
  The previous conversation stays available. The new session keeps
  the project, provider, model and boot instructions.
- On Claude, `/clear 3` with a prompt keeps the conversation through
  turn 3 and sends the prompt after rewinding the same session.

Wait until the session is idle and its queue is empty. If compaction
fails, the new task stays unsent.

## Answer a question

Open **Questions** in the composer toolbar or select a question in the
sidebar to jump to its answer form. Choose an option or write a reply.
If the form says a choice sends immediately, selecting it submits your
answer. Otherwise use **Send reply**.

An asynchronous question lets the agent keep working. A blocking question
waits for your response. Agents can request these forms with
`[YA-ASK mode=async]` or `[YA-ASK mode=blocking]` blocks.

**Settings → Toolbar → Question reminders** controls when the count fades
and when the button moves to the overflow menu. Later user turns, including
your answers, and composer edits count toward these limits. Agent replies
and recognized automatic updates don't. Set the slider to zero to hide the
reminder. You can still answer in the transcript.

## Steer, queue, and interrupt

- **Steer** sends guidance into a compatible active turn.
- **Queue** preserves a follow-up for delivery after the current turn reaches a
  safe boundary.
- **Interrupt** asks the provider to stop the active turn.

The UI reflects provider differences. A missing steering control does not mean
the app will silently emulate mid-turn delivery. Queued text is delivered
verbatim by default.

While an agent that can be steered is working, **Steer now** on a queued message
sends it and everything queued ahead of it into the active turn. Some agents take
it only after a pending approval is answered. A message that needs a turn
of its own, such as a compaction, cannot be steered. To have a steer from the
message box bring queued messages along, set **Steer With Queued Messages** in
Message Delivery settings. **Combine Steered Messages** there chooses whether they
arrive as one message or separately.

If you enable queued message batching, a change of sender starts a new
batch, so your reply stays separate from messages sent by another session
unless you steer them together.
For a group of related sessions, a [project boss](/docs/project-boss)
can collect progress and questions for you.

Use [Project Queue](/docs/project-queue) when work should wait for the entire
project—not merely the current session—to become quiet.

## Search, recaps, and activity

Select **×** beside **Subagents** to hide finished rows for this session
in this browser. If none are running, the whole row disappears until a
new subagent appears or one resumes.

Session search helps locate older work. Recaps summarize bounded activity when
you return to long-running sessions. The global activity view shows
what active agents are doing across sessions without requiring every transcript
to remain open.

## Fork and clone

Conversation forking and cloning are experimental and provider-dependent. A
clone copies through the latest completed response; a boundary fork copies a
completed prefix. The source session remains available. Actions are disabled
when a safe completed boundary does not exist rather than copying a partial
provider turn.

## Attachments

Attach screenshots, photos, PDFs, or code files from the composer. Uploads are
staged with the draft and materialized for the target session when sent. Review
the destination session before sending sensitive material.
