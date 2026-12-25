# Follow delegated work in a read-only Live Share

The [implemented scope](../../topics/relay-origin-and-share-gating.md#delegated-sessions)
includes a fixed worker selection and optional subagents of the root and
selected workers. Automatic inclusion of future workers, fork navigation
and measurement on a busy boss remain open.

A colleague watching a boss investigate a problem should be able to follow
the handoff to a worker, read the evidence behind its answer and return to
the same place in the boss's conversation. A parent that calls a provider
subagent offers a smaller version of the same experience.

## What the owner shares

Keep one session as the default. Offer two independent ways to extend it.

- **Include subagents.** Include the selected session's existing and future
  [provider children](../../topics/provider-child-sessions.md), including
  nested calls. Say up front that their tool output and files can reveal
  work the parent never mentions. Follow only verified delegation links.
- **Select workers.** Let the owner pick named sessions from the
  [boss roster](../../topics/project-boss.md). Show the project and how
  much history each selection opens. Save the selection with the link.
  Changing the roster or replacing the boss leaves that selection alone.
  Start with a fixed set. Consider following new sessions started by this
  boss only if owners often have to extend a share by hand.

The distinction matters because a roster can include preexisting work in
other projects and can outlive the boss. Even a single-session share can
already expose roster details through folded boss notes and tool output.
Omit YA's private roster notes from the public projection by default.
Warn the owner that the agent can still quote another session in ordinary
text, including in future turns.

## What a reader can follow

Show each included delegation's task, state and result. Link the handoff
and return message to the corresponding transcript. Attribute messages
between included sessions. Preserve scroll position and search on return.
Show when a session needs its owner's attention, without approval details
or controls. Make a stale connection distinguishable from an idle worker.

Keep recaps and useful completion notices. A fork summary could link two
included sessions. Leave out `/btw`, bang commands, queued drafts and
composer controls. [Multiplayer participation](../../topics/relay-origin-and-share-gating.sketches.md#participatory-live-share)
can wait.

## Work that pays off even for one session

1. Define which fields reach a viewer. Today the public response can carry
   child summaries that the page never displays. Test the serialized
   response, including initial previews and frozen revisions. Derive file
   permissions from public attachments, viewable links and their required
   assets. Scanning every string can grant invisible mentions and still
   [miss visible links](../public-share-file-access-default.md).
2. Preserve history boundaries and distinguish append, correction and
   replacement after a missed cursor. A new live viewer can start with a
   recent window and have no way to reach the beginning. Reuse the existing
   message list, scroll handling and isearch. Supply older pages through
   the share and add a touch entry for search.
3. Try provider children first. Poll a compact list of states and load
   transcript updates for the session being read. Measure the cost on a
   busy parent before extending the same machinery to selected workers.

## Where the extra cost lies

The [bearer link](../../topics/relay-origin-and-share-gating.md#public-share-authorization)
would own the selection. Check membership on every transcript, search,
chunk and file read. Resolve names within the share and files within the
corresponding project. Test two workers with the same relative filename.
No link should gain access just because a transcript mentions a session ID.

Revocation must cover the whole set. Freezing must pin membership and
[capture](../../topics/public-share-persistence.md) each included history,
including for a per-viewer freeze. Report capture times and any live file
fallback. If one capture fails, leave the link unchanged and say why.
These are the expensive cases to settle before offering multi-session links.

Requested 2026-12-25 while reviewing Live Share for colleagues.
Contributing-model: 6.3-Astra
