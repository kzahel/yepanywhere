# Project Boss

> A boss is an ordinary session the user brings work to, which coordinates other
> sessions. It is filed under one project, but the sessions under it can be in
> any project, so one boss can serve them all. YA records which session is boss
> and which sessions are under it, tells the boss when that changes, and shows
> the relation. It grants the boss nothing.

Topic: project-boss

Status: shipped, on by default, 2026-12-25 (directed by graehl).

See also:
[`boss-mode.md`](boss-mode.md) — the general working mode this serves;
[`provider-child-sessions.md`](provider-child-sessions.md) — the composer rail;
[`sidebar-session-ordering.md`](sidebar-session-ordering.md#sections);
[`emulated-slash-commands.md`](emulated-slash-commands.md);
[`session-defaults.md`](session-defaults.md);
[remaining ideas](../gaps/sketches/project-boss-session.md);
[bosses that know of each other](../gaps/sketches/boss-directory.md).

## Contract

- **On by default, and idle until used.** Nothing is recorded, sent or written
  until the user makes a boss; until then only the menu entries and `/boss`
  show it. The shared `projectBoss` setting turns it off. While it is off no
  entry, bar or section appears, `/boss` is ordinary text, nothing is added to
  any message, and changes are refused. Recorded relations are kept.
- **One boss per project, one boss per session.** Making a second is refused;
  the user stops the first one. Archiving a boss frees the place, and making a
  new one clears the archived session's part so restoring it cannot leave two.
  The sessions the former boss created stay on the project's roster.
- **A boss's project is where it is filed, not a limit** (graehl, 2026-12-27).
  One boss can coordinate every project, or each project can have its own.
  Managing only its own project is advice: the default first prompt speaks of
  the project's sessions, and nothing enforces it. To add a session from another
  project, use **Assign boss…** in that session's menu, or have the boss start
  it. The boss's own **Add session…** list offers only its project's recent
  sessions. For a boss over everything, say so in the user's additions to the
  prompt.
- **The roster belongs to the project.** It holds the sessions the user added
  and the sessions the boss created through the API. It can have members while
  the project has no boss, and the next boss gets them. A member may run in
  another project. Archived sessions are not listed.
- **Relations are not authority.** The boss reaches other sessions only through
  the API access it already has. Questions stay with the user, and so does every
  approval except one that what the user told the boss already settles
  (graehl, 2026-12-25). The boss may answer a question that the user's words or
  its view of all the sessions settles (graehl, 2026-12-31). These limits are in
  its prompt; YA does not enforce them.
- **Starting sessions needs the API.** The boss can start sessions only with
  Agent session commands on, and only if it was launched after that. Codex
  gets the connection only in Bypass permissions mode
  ([gap](../gaps/project-boss-without-api-connection.md)).
  For work in another repository, the launch instructions point the boss
  to `ya-v0 projects` for that repository's `--project` ID.
- **Superuser only.** The routes are not in the limited-user policy, a limited
  user's activity stream carries no change of a relation, since a boss can be in
  a project hidden from them, and a message they sent never starts a boss.
- **Ending a part leaves every session running.** Removing a session the boss
  created keeps its `created_session` fact and records only that it is off the
  roster.

## What the boss is told

YA sends five prompts, edited in Settings → Agent Context: becoming boss (with
the roster), sessions added, sessions removed, news of its sessions, no longer
boss. No skill has to
be installed. The first prompt also says how to read what a session is about and
how to start a session the user can open and type in. The default start prompt
explains how to triage news (including staying silent when the user is clearly
already active in an over-reporting session). Later digests carry only a light
one-line reminder. Custom prompts replace their respective defaults. If you
customize the start prompt and use the default news reminder, include any
triage rules you want the boss to follow in your start prompt.

**How it reaches other sessions** is written by YA for that one session, where
the prompt says `{{api}}` (`agent-api/command-instructions.ts`), so that what
it says works (graehl, 2026-12-25):

- With a connection it names the bundled `ya-v0` command in full, run by YA's
  own runtime from its installed path, quoted for the platform. A bare name on
  PATH is not enough, because shell profiles rebuild PATH.
  Antigravity is also told what to do when its command sandbox hides that path
  ([gap](../gaps/antigravity-sandbox-hides-host-processes.md)).
- With Agent session commands off, it has only the parts that read. What counts
  is the credential the session was launched with, which a session kept over a
  server restart reports itself, not the setting now.
- It changes with the boss's reach, the message prefix, a wait or YA's own
  wording, and a running boss is then told (below).
- `ya-v0 roster` gives the boss the sessions under it as they are now, from
  every project, including which wait for an approval or an answer.
- With commands, it says how to reach a session that is working (graehl,
  2026-12-30), because follow-ups once sat unread behind a turn of over 20
  minutes while the boss took `accepted` for delivered:
  - Check state, turn age and queued inputs before a follow-up or a judgement.
  - `accepted` with `delivery=unknown` is not delivery.
  - Change a working session's course with `--steer-after` or
    `--delivery steer`.
  - Cancel superseded queued messages and send one that says it all.
  - A steer based on what the boss saw mid-turn names what it saw and how long
    the turn had run, and treats the work as unfinished, not failed.
  - Refresh a conversation file with `ya-v0 scope` before every read.
- With commands, it says never to give a session a reading list of only a task
  file or a `_PROGRAM/*.md` packet (graehl, 2026-12-30). Models take such a list
  to mean that the boss already walked `PROGRAM.md`, and skip its router table.
  The boss names the governing `PROGRAM.md` chain too, or tells the session to
  follow its repo boot first. The same goes for resuming, "resume from" and
  steering after a compaction, when the session enters a program area or has not
  cited its governing `PROGRAM.md`.
- With no connection it says so, gives the reason and the remedy for the boss to
  pass on, and tells it not to look for another way in: a session started
  without the caller's identity is not listed under it.
- With commands, it also tells the boss to start each follow-up with the
  message prefix from the boss settings and one space, by default
  `User representative: `. The receiving session's model sees only the bare text,
  so without it the boss's words pass for the user's. An empty prefix lets the
  boss write as the user. It is an instruction, not something YA enforces, and
  the first prompt of a session the boss starts goes without it, because that
  prompt also becomes the session's title (graehl, 2026-12-25).

The Windows form has been checked only as text, not run on Windows.

**Each listed session** has its title, id, provider and live state, the start of
its first prompt when the title does not already say it, its project when that is
another one, and two file paths: YA's readable copy of the conversation (Claude,
Codex and Pi) and the native transcript. The title and prompt tell sessions
apart; the conversation file tells the boss their scope. It has
[everything both sides said](http-api-v0.md#session-scope), with one line for
the tools between and each item's line number in the transcript, where exact
commands and output are. YA starts bringing the listed files up to date as it
sends the note. For one that is not there yet, and later on, the boss calls the
scope read; without a file it uses the conversation read. The boss then says in a line what it takes each scope to be,
so the user can correct it before it sends anything. The latest reply is not in
the note itself, because a note can wait long enough for it to be out of date.

The prompts do not promise a compaction summary: many Codex sessions save theirs
encrypted, so the file shows one only where the harness left it readable.

**What a session the boss starts runs on.** The boss turns the user's words into
the launch's own arguments: "have opus high look at X" is
`--model opus --thinking on:high`. The server, not the boss, supplies
[what is left out](http-api-v0.md#what-a-launch-can-leave-out), first from
**Sessions a boss starts** in the boss settings and then from the New Session
defaults, and resolves short model names. The boss tells the user what the
receipt says was used.

**Where a question stands.** A question in the news ends with its place:
`[ask=<messageId>:<index>]` for one in the session's text, or
`[request=<requestId>]` for one its harness waits on. A line names at most
eight. With it the boss can:

- read what the session said before it asked:
  `ya-v0 read ID --around <messageId>`
  ([contract](http-api-v0.md#messages-around-one-message));
- answer it, with a follow-up that quotes it or with `ya-v0 respond --answer`;
- [pass it on to the user](#questions-passed-on-to-the-user).

The transcript shows a question icon there instead of the brackets.

**Delivery:**

- What the boss is owed is stored, and goes ahead of the session's **next user
  message**, in a `<ya-boss>` block the transcript shows as a note under that
  message. A message the user starts with that same block is shown the same way.
  Opposite changes made before then cancel out.
- **Adding a session asks something of the boss, so YA does not wait for the
  user to write** (graehl, 2026-12-25). After 20 seconds without another
  addition (`JOINED_QUIET_MS`) it sends the boss one short message that carries
  the note on all of them. A working boss gets it when its turn ends, and an
  ended one is resumed. If the user writes first, that message carries the note
  and YA's own is dropped. A wait cut off by a server restart starts over. If YA's message is cancelled or cannot be
  delivered, the note goes with the next one.
- **News of its sessions reaches the boss without its watching** (graehl,
  2026-12-25). News is a turn that ended, failed or was stopped, a session the
  user removed, and an approval or question still waiting for the user. All of
  it goes with the user's next message. If the user writes nothing, YA sends one
  message of its own when the first wait runs out.
  - Approvals and blocking questions wait five minutes by default.
  - A task report (`[YA-DONE scope=all]`) waits five seconds by default.
  - Ordinary news waits 30 minutes from the oldest item by default. This
    includes step reports, async questions and changes into or out of Done.
    The boss gets the latest change for each worker.

  With ordinary news pending and its timer enabled, an idle boss can read
  the batch about 30 seconds before its estimated cache expiry.
  `CacheMissBillingMonitor` uses the provider and model, observed usage
  and successful refreshes. A refresh reschedules the batch. If the cache
  cools or the boss is busy, the normal deadlines still apply. YA never
  sends an empty digest to keep a cache warm.

  Any wake brings everything waiting, because each message costs a turn that
  rereads the boss's context. "At once" is 5 seconds, so that what happens
  together goes together. The transcript shows the message as the note alone,
  with no user message. The note starts open (graehl, 2026-12-29), because a
  reply such as "No action needed" makes the reader want its cause. It lists
  each session with its latest news. Its title links to it, open or collapsed,
  as any link: a middle click opens a new tab. `…` on the note's title row
  shows the instructions and file paths meant for the boss. A collapsed single
  task or step report shows the worker's name and status.
- **YA's own message waits for the boss to be at rest.** It is not queued behind
  a working boss, so a message the user has queued is read first and brings the
  news. It is an automatic turn, not a word from the user: it does not end a
  pause that lasts until the user writes. After Kill or Done, automatic news
  waits for a deliberate prompt. Once the boss is running again it can receive
  wakes while idle. Kill still prevents YA from restarting it for news if its
  process later exits. Additions, which the user makes, are still told.
- **An answer the user gave a session directly is told, but never wakes the
  boss** (graehl, 2026-12-31). `User answered <short id> (<place>): "<answer>"`
  goes with whatever reaches the boss next, in at most 300 characters. The
  latest 50 are kept, one for each question. Those of a session that leaves the
  roster are dropped. A boss that has not had its first
  prompt is not told.
- **News is dropped when it is no longer news:** an approval once answered, and
  either kind once the boss has read that session through the API and got an
  answer. Each session has one report, its latest, due from its first ending the
  boss has not heard of, so a session that keeps starting turns does not put the
  news off. A turn that starts again within 5 seconds was not an end.
- If YA's own message is lost, refused or taken out of the queue, it waits 10
  minutes before trying again. Reports are stored, and a restarted server takes
  them up after 30 seconds; a wait for an approval starts over with the server.
  YA sees only the sessions this server runs, so a member running in a terminal
  or on another host brings no news.
- Making a session boss from its menu sends that session a short message right
  away, queued if it is working, so the prompt goes too. If
  that message cannot be delivered, or no worker is free to resume the session,
  the prompt stays owed. Stopping the boss, or turning the feature off, takes
  that message back while it still waits in YA's queue.
- **A note stays owed until the provider reads the message that carries it.** If
  that message is cancelled, refused or lost with its process or the server, the
  note goes with a later one. Each session has at most one unread note, so notes
  are read in order. After a server restart, or when a message is cancelled just
  as it is read, a note can arrive twice. The remaining way to lose one is in
  [the gap](../gaps/project-boss-note-stop-races.md).
- After a compaction the boss prompt and the current roster are owed again.
- **When a boss's standing instructions change, it is told with the next message
  to it** (graehl, 2026-12-25), whether the user or an update of YA changed them.
  Session metadata keeps digests of what it last read. A changed first prompt is
  sent whole, with the roster and a request not to start over; otherwise only the
  changed part is sent: the user's additions, or how it reaches other sessions.
  This never starts a turn. The other prompts are not standing instructions, so a
  change to one shows when it is next used.
- The block is not added to hidden or automatic messages, to messages sent
  through the API (whose receipts promise exact text), or to a message that
  begins with `/`, since a provider command must come first. It waits.
- An edited prompt without `{{sessions}}` still gets the list after it.
- The user's additions in the boss settings go at the end of the first prompt,
  under "The user adds:", whether that prompt is edited or not. A prompt never
  edited is stored as absent, so it follows changes to the default; additions
  are the way to add to it without giving that up (graehl, 2026-12-25).

A session's first message `/boss <prompt>` (or the same typed later) makes it
the boss and sends `<prompt>`. In a project that has another boss the text is
sent as typed. A provider's own `boss` command wins once the provider has
reported its commands; a session's first message goes out before that, so there
`/boss` is always YA's.

## Questions passed on to the user

A boss passes on a worker's question by naming it (graehl, 2026-12-31):

```text
[YA-ASK mode=async session=<session ID> ask=<messageId>:<index>]
Q: Merge the two carts?
Options: Merge | Keep apart
[/YA-ASK]
```

`request=<requestId>` takes the place of `ask=` for a request the harness waits
on. `Q:` and `Options:` may be left out, and the card then shows the worker's
own. The boss's advice stands above the block, as prose.

- **The answer goes to the worker, not through the boss.** The card says
  **Answers `<short id>` directly**. An `ask=` gets a message that quotes the
  worker's own question, also where the boss reworded it, because only that
  quote [closes it there](provider-output-contract.md#answering-and-discovering-questions).
  A `request=` is answered as in the worker's own panel; one with several
  parts, several choices or a secret shows that panel in the card. The answer
  to a secret is not kept or told.
- **Only for sessions on this boss's roster**, by their full id or its start. A
  block that names any other session is an ordinary question, and its answer goes to the boss. Text in a
  transcript must not send the user's words where the user did not put them.
- **An answer given anywhere closes the card everywhere.** One given in the
  worker shows as **Answered in `<short id>`** on the boss's card. The
  `User answered` line closes the card for a browser that did not send it.
  It counts only for the session it names, since two can have a question at the
  same place. A later user turn does not close a passed-on question that blocks, since the
  user may be talking to the boss about something else.
- **The question icon** stands in the card's heading and after each question in
  the news. Hovering shows what the worker said before it asked, read when it is
  first needed. It adds the worker's own words where the boss changed them.
  The pointer can move into it to scroll or select. A click opens the worker at
  that question and a middle click opens a new tab there, by
  `?ask=<messageId>:<index>` in the address. A phone has no hover, so there the
  icon only opens it.
- **A boss's own question that only names the session in words gets the icon
  too** (graehl, 2026-12-31), since a boss can leave out `session=` and `ask=`.
  The question, or else the message around it, must name exactly one session on
  the roster, and that session must have an open question with clearly similar
  words, asked before. The card then says **Answers this boss**: words are only
  a likeness, so they decide what is shown and never where an answer is sent.
  The browser keeps the match with the card, so it outlasts the worker's
  question. It finds nothing for a harness's own request, for one answered
  before the card was first seen, or in scripts without spaces between words.
- **Reply in composer** lends the boss's composer to that reply, with the
  question quoted. **Replying directly to `<short id>` (`<title>`)** stands
  under the text with **Cancel**. Sending or cancelling gives the composer back
  to the boss with the draft it had; a cancelled or failed answer stays on the
  card. Commands, asides, recalled messages, attachments, dropped files and queues
  belong to the boss session and are not offered meanwhile. Whatever takes the
  composer for the boss ends the reply first, as Cancel does: editing a sent or
  queued message, or a fork's instructions. The mode survives a reload in this
  browser, but nothing is sent until the roster shows the session still under
  this boss. If it has left, the reply ends with a notice.

A server without `project-boss-direct-answers` (0.16.1) puts no places in the
news. There an icon opens the worker without showing what it said, a card with
no words of its own says that the question could not be read, and the answer to
a worded `ask=` still goes to the worker, but the boss is not told. A `request=`
card works as usual, except that nothing shows what was said before it.

## Where the user does it

- **Session menu**, in sidebar rows, session lists and the session header. A
  session with no part offers **Make project boss** and **Assign boss…**, or
  **Add to boss** where the project's is the only one; otherwise **Detach from
  boss** or **Stop being boss**.
- **Assign boss… → New session** puts the session on the roster and starts a
  boss at once with the saved launch choices, which fall back to new-session
  defaults where unset. If the saved provider or model is not offered, the New
  Session form opens instead; nothing is substituted. **New session with
  options…** always opens the form, with `/boss ` in the composer.
- **The boss's composer rail** lists the sessions under it, and ends with **Add
  session…**, a list of the project's latest sessions to tick.
  When the worker's project differs from the roster's project, its short
  project name sits beside its model badge, using the sidebar's project
  code name when enabled. The worker link opens its own project. Age tracks
  session updates and provider content. Reattaching an idle process on
  server reload or refreshing its available commands leaves its age alone.
  **Boss of** counts active, idle and done workers. A task report leaves
  the worker available. Neither a report nor an idle timeout marks it Done.
  **Terminate** in the worker row or `/done` in its composer sets
  `members[].done` and moves it into the collapsed **Done** group.
  A deliberate prompt from the user or boss reopens it. Archiving takes
  the session off the roster while it is archived.
  A row says **Pending** ahead of the session's own status until the boss has
  read about it. The roster reports that as `members[].pending`; an older server
  omits it and the row shows only the status.
  Collapsed, the rail takes no height: **Boss of** and its counts sit on the
  composer's top edge, left of the control that collapses the composer
  (graehl, 2026-12-30). On a narrow screen it reads **Boss** with active over
  total. Expanded, the list opens in the page above the composer. The **×**
  that hides Done workers is beside the **Done** group in the list.
- **+ beside Boss of** starts a session under the boss, in the boss's project,
  with the composer's draft and attachments as its first message (graehl,
  2026-12-30). Its menu lists saved presets, named only by their provider, model
  and effort; **…** defines or removes one. A right-click uses the last preset
  chosen in this browser. The boss stays open, and a notice links to the new
  session.
  - The permission mode comes from **Sessions a boss starts**. Under a sandboxed
    boss the session gets the same sandbox.
  - An unavailable provider or model is refused, and nothing is substituted. An
    empty draft starts nothing, nor does a command meant for the boss itself,
    such as `/done`.
  - Pressing it takes the draft, its files and its unfinished uploads at once,
    so what is written or attached next belongs to the next draft, and several
    starts can be under way. Until the server answers, a start keeps them in a
    record of its own in this browser (`lib/bossStarts.ts`), not in the draft.
    It goes on if the user leaves the page, and after a reload it is settled
    with the server. A start that was refused or never sent puts them back ahead
    of the draft written since, also when the boss's page is not the one
    showing. When the server cannot be reached they come back too, with a notice
    that the session may have started; the same prompt pressed again is then a
    retry. A tab that is closed leaves its start to the next one that opens the
    boss, after two minutes.
  - The request that creates the session also names the boss's project
    (`bossProjectId`), so the session is on the roster once its creation is
    accepted, even if the reply is lost and before its process has started.
  - Presets are `projectBoss.presets` in the server's settings, shared by every
    browser. A server without `project-boss-presets` (0.16.1) knows neither
    them nor `bossProjectId`, and there the **+** is not shown.
- **Session ids in the boss's prose and questions are links** (graehl,
  2026-12-30): eight or
  more characters found in the id of exactly one session on its roster. Other
  hashes, ids of sessions not on the roster, code blocks, pieces of paths or
  addresses, and an id only partly in bold or other formatting stay text.
  Hovering shows the sidebar's session card. A click opens the session, and a
  middle click opens it in a new tab. A right-click puts the reference at the
  composer's caret, with a space where it would touch other text;
  Shift+right-click and a long press keep the browser's menu. In a question's
  options such a link acts as an [issue link](issue-session-associations.md#user-contract)
  does there: it never chooses or sends the option.
- **Asking the boss.** The boss can put a session under itself or let it go
  (`ya-v0 adopt`, `ya-v0 release`), and the rail, folder and header show it as
  they do the user's own change (graehl, 2026-12-25). Its prompt says to do this
  when the user asks, and otherwise only to offer. It cannot take a session from
  another boss. It gets no note about a change it made.
- **An added session** shows **Boss:** in its header with a link and **Detach**.
  **×** hides this banner across sessions in this browser. The session menu
  then offers **Open boss** and **Show boss banner**.
- **The sidebar** has a collapsible **Boss sessions** section above Starred
  (with [nesting under creators](session-relationships.md#sidebar-nesting-for-created-sessions)
  turned on, each boss is instead listed where its own row would be). A
  boss is listed there only, however old it is. Its row is a folder: it opens to
  the sessions under it, which are listed there instead of in their usual
  sections, as ordinary rows with their own menus and badges. The rows keep the
  sidebar's [chronology](sidebar-session-ordering.md). A folder starts closed,
  showing how many sessions it holds, or that some are working or need the user;
  this browser remembers which are open. Opening a session inside opens it.
  - The folder lists every session under the boss, starred or not. A starred
    one is also in Starred. A line down the folder's side shows what it holds.
  - The boss's own native subagents are not among them. They have
    [a line of their own](provider-child-sessions.md#presentation-contract)
    above, closed until opened.
  - A session that leaves the boss, or whose boss ends or is archived, returns to
    its usual section, an old one once the list has loaded that far.
  - What the folder holds is the roster, however old a session is, and it is
    complete as soon as the roster is known. A session whose row has not arrived
    is listed by the roster's title and link, without badges or a menu. One
    [read by id](session-collection-queries.md#rows-by-id) brings the rows; no
    list is paged to find them. A server without `session-rows-by-id` (0.16.0)
    brings an old session's row only when the reader scrolls that far.
  - The server records a session the boss creates as a member when it starts.
  - The all-hosts Recent list is not divided into sections, so it still shows
    every recent session.

## Implementation map

- Relation and owed notes: `projectBoss` and `projectBossPending` in session
  metadata, read by the partial index of migration 049.
- Rules and prompts: `packages/server/src/services/ProjectBossService.ts`,
  connected in `project-boss-runtime.ts`. `Supervisor.sessionInput` calls it
  for each message on its way to a provider and after each compaction, and
  `Process` reports when the provider reads or loses a message's `heldNote`.
- Turns and approvals as news: `project-boss-asks.ts`; when to send a message of
  YA's own: `project-boss-wakes.ts`.
- Shared types, default prompts and the block format:
  `packages/shared/src/projectBoss.ts`.
- Conversation file: `conversation/conversation-files.ts` writes it from the rows
  of `sessions/conversation-rows.ts`; `core-api/session-scope.ts` is its v0 read.
- Launch defaults: `core-api/launch-resolution.ts`.
- Passed-on questions: `yaAskBlocks.ts` and `askPointers.ts` in
  `packages/shared/src/transcript/` own the block and the news line;
  `conversation/message-window.ts` reads around a message.
  `GET /api/sessions/:sessionId/ask-context` serves it to the card with its
  prose rendered, and `POST /api/sessions/:sessionId/project-boss/answers`
  records what the boss is told. In the client, `lib/workerQuestions.ts` reads
  and answers, `useWorkerCard` decides whose question a card is,
  `useNamedQuestion` finds the one that only words point to, and
  `useWorkerReply` lends the composer.
- API: `GET /api/project-bosses`; `PUT` and `DELETE
  /api/sessions/:sessionId/project-boss`; the `project-boss` capability. The
  client asks nothing of a server without it.
- Client: `useProjectBosses` is the one roster query; `useProjectBossActions`
  makes the changes. `BossPresetButton` sends through the composer's own
  delivery. `lib/bossSessionLinks.ts` finds ids, and `BossSessionLinksProvider`
  handles the links, for sessions that are bosses only.
