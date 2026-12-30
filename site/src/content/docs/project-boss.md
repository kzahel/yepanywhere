---
title: Project boss
description: Coordinate sessions from one conversation, see who is working, and put finished sessions away without losing their history.
---

Use a project boss when you want one place to ask “What still needs me?”
while keeping each worker's conversation open for direct follow-up.

![A boss session coordinating Claude Code and Codex workers, with each worker's live status](/screenshots/desktop-agent-coordination.png)

## Set up a boss

1. In the session that will coordinate the work, open the session menu and
   choose **Make project boss**. You can also start a session with `/boss`.
2. Expand **Boss of** on the composer's top edge and choose **Add session…**.
   Select the sessions to coordinate. **Pending** means the boss hasn't
   read about that worker yet.
3. Ask the boss to summarize progress or give a worker its next task.
   Sessions the boss creates on this server join its roster automatically.
   Starting and messaging sessions requires [Agent API access](/docs/multi-server-and-agent-api).
   Making a session boss grants no additional permissions.

## Start a session under the boss

Write the new session's first prompt in the boss's composer, then select **+**
beside **Boss of** and pick a provider, model and effort. The session starts in
the boss's project and joins its roster, and the boss stays open.

Choose **…** in that menu to define a preset. Right-click **+** to use the last
one again.

## Use one boss for all your projects

A boss belongs to the project it was started in, and each project can have one.
That doesn't limit what it coordinates. You can keep a boss per project or use a
single boss for everything.

- To add a session from another project, open that session's menu and choose
  **Assign boss…**, then pick the boss. **Add session…** in the boss lists only
  recent sessions from the boss's own project.
- Ask the boss to start a worker in another project. It joins the roster
  automatically.
- The default prompt describes the boss's own project. To widen its role, add a
  line such as “Coordinate my work in every project” to **Your additions to the
  boss prompt** in **Settings → Agent Context → Project boss**.

## Read the roster

When a worker runs in another project, **Boss of** shows that project's
name beside the worker's status. You can ask the boss to start a worker
in a different repository and still follow its progress here.

![A boss session on a phone listing its Claude Code and Codex workers](/screenshots/mobile-agent-coordination.png)

| Status | What it means |
| --- | --- |
| Active | The worker is running, doing background work or waiting for input. |
| Idle | The worker is available for another task. It can also be waiting for a scheduled event. |
| Done | Someone explicitly put the session away with **Terminate** or `/done`. Expand **Done** to see these workers. |

For example, a worker that reports `[YA-DONE scope=all]` after fixing a bug
becomes **idle** when its turn ends. You can ask it to check a related bug.
An idle timeout also leaves it in the idle group.

Use the arrow beside a worker to open it in another tab. The **…** menu
lets you rename it, remove it from the roster, or terminate its running
process. With local session commands enabled, `/done` in the worker's
composer also stops its process and keeps it on the roster. The separate
`/terminate` command archives it and removes it from the roster.
Sending a new prompt
yourself or through the boss reopens the session. Simply viewing it leaves
it in Done.

Select **×** beside **Done** to hide the current Done workers in this
browser. They stay on the roster and reappear when they resume. Active
and idle workers stay visible.

Select **×** beside **Detach** to hide the boss banner across sessions in
this browser. The worker stays on the roster. In the worker’s **…** menu,
choose **Open boss** to visit the boss or **Show boss banner** to bring
the banner back.

**Detach from boss** leaves the worker running independently.
**Stop being boss** ends coordination for the project.

When the boss mentions one of its sessions by id, such as `d67e1bc5`, the id is a
link. Hover over it for a summary, click it to open the session, or right-click
it to put the id in the composer.

## Control when the boss gets updates

Your next message carries pending updates in a folded note. Expand the note
to see what the boss received. A single task or step report shows the
worker's name and status. Select it to read the summary.

If you don't write, automatic updates can cost a model turn. By default
Yep Anywhere groups them according to how soon they need attention.

- New workers are announced together after 20 seconds without another addition.
- Unanswered approvals and blocking questions wait five minutes.
- A worker's `[YA-DONE scope=all]` task report normally wakes an idle boss
  after five seconds.
- Intermediate steps, ordinary turn reports, removals and changes to Done
  are batched for up to 30 minutes.

In **Settings → Agent Context → Project boss**, adjust the waits for
questions and ordinary news. For ordinary news, Yep Anywhere can send
the batch about 30 seconds before the boss's estimated prompt cache expires.
This only happens when the boss is idle and has news to read. Cache hits
aren't guaranteed. Choose **Never** for ordinary news to disable both its
timer and this early delivery. Pending news can still accompany your next
message or another update.
