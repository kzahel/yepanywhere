# 201 — Slack thread references in Issues & PRs

Status: steps 1–4 landed (2026-12-01); deferred items open.

## Problem

A follow-up reply in a Slack thread does not say which agent session last
worked on that thread. On 2026-11-27 a reply landed in a TF-5315 thread that an
earlier session had started; finding that session took a manual search of
every transcript for the thread timestamp.

## Evidence for the scope

A scan of 60 days of local Claude and Codex transcripts (2026-12-01) found 71
Slack links pasted into user prompts, covering 63 threads. For each paste, the
earlier sessions that already referenced the same thread were:

| Earlier session referencing the thread | Pastes |
| --- | --- |
| None | 59 |
| Had it in a user prompt | 8 |
| Had it only in assistant prose | 3 |
| Had it only in tool calls or output | 1 |

Prompts and assistant prose — what [Issues & PRs](../../topics/issue-session-associations.md)
already reads — would have found the earlier session in 11 of 12 cases. The
remaining case is a thread the agent itself started through a tool. Tool-output
mining stays deferred, as the topic already records.

## Design

A Slack message link is one more reference the existing extractor recognizes,
next to Jira browse URLs and GitHub issue/PR URLs. It needs no Slack API,
credential or tool-specific knowledge: the link format is Slack's own.

- Recognized form: `https://<workspace>.slack.com/archives/<channel>/p<ts>`,
  optionally with `thread_ts=<seconds>.<micros>` (a reply's link). Enterprise
  Grid hosts (`<workspace>.enterprise.slack.com`) are included.
- The tracked item is the thread. Its root timestamp is `thread_ts` when
  present, otherwise the linked message's own timestamp (a root message's link
  names its own thread).
- Identity `slack:<host>:<channel>:<thread ts>`; key `<channel>/<thread ts>`
  (dotted, so a pasted timestamp searches); canonical URL is the root
  message's link. Provider `slack`, kind `thread`.
- Evidence keeps the specific message's link as its observed value, so a reply
  link is not reduced to its root in the mention record.
- Pasting any message link of a thread into the Issues search box, or sending
  it as `ref`, resolves to the thread, because both already go through
  `issueUrl` / `issueLookupUrl`.

## Steps

### 1 — recognize Slack message links

`issueUrl` in `packages/shared/src/issues.ts` parses the Slack form above.
`extract.ts` carries the message link as the observed value and bumps
`EXTRACTOR_VERSION` to 4.

### 2 — keep Slack threads out of tracker requests

Slack threads never queue a tracker confirmation and are not content-refresh
candidates; nothing is fetched for them. GitHub status already ignores
non-GitHub identities. The issue-number sort splits a Slack key at `/`.

### 3 — show Slack threads in the issue UI

A Slack type badge and `thread` kind label in the Issues page, session header
menu and extension panel. Threads sit in the header menu's existing **Issues**
section. Selecting a thread does not request a tracker content refresh.

### 4 — contract and roadmap

Update the topic's user contract and extraction rules, and the roadmap row.

## Compatibility

No route, field or capability changes. `provider` and `kind` are already
strings. Older clients show the raw `slack` label for these rows; newer
clients connected to older servers see no Slack rows, and an old server
answers a Slack `ref` with no match. The feature remains inside the
experimental, default-off Issues & PRs setting.

## Deferred

- Historical backfill. Background cursors are not tied to extraction rules, so
  text indexed before step 1 yields its Slack links only when a session window
  is viewed again. An automatic re-read at startup was implemented and
  withdrawn after review: it rescans the corpus at startup, which
  [provider history facts](../../topics/provider-history-facts.md) forbids, and
  an older binary resuming a tagged cursor would replay that source twice. A
  backfill needs an explicit, resumable, bounded operation, and must not queue
  tracker confirmations for references it redelivers.
- Extension automatic lookup of Slack links. A nonempty lookup allowlist
  accepts only Jira and GitHub key patterns, so Slack threads are manual-only
  there.
- Tool calls and tool output as evidence (agent-started threads).
- Slack `app.slack.com/client/...` URLs and mrkdwn `<url|label>` forms.
- Extension link context menu for Slack links (tactical 151, deferred).
- A separate header-menu section for threads.
