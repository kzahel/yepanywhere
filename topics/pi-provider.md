# pi Provider

> pi is Mario Zechner's provider-agnostic coding agent. This topic covers (a)
> integrating pi as a YA provider backend and (b) periodically tracking
> Zechner's pi work — the web-UI/TUI split and third-party remote web clients —
> because a remote pi supervisor overlaps YA's value proposition.

Topic: pi-provider

Related topics: [provider refresh](provider-refresh.md),
[provider state machine](provider-state-machine.md).

Candidate designs that are not current behavior, including YA-supplied web
search/fetch tools for pi, live in
[`pi-provider.sketches.md`](pi-provider.sketches.md).

## Current first-class contracts (2026-12-18)

pi is a first-class **local** provider. Its landed contracts, each owned by the
named module and summarized here:

- **Deterministic live↔durable identity.** YA's extension
  (`pi-yep-anywhere-extension.mjs`) stamps a `yaMessageId` on every assistant
  `message_start`/`message_end`, and pi saves it with the entry. Live
  snapshots, the commit, any Edit patch re-commit and the reader's row all use
  that uuid; tool results are `pi-tool-result-<toolCallId>` on both paths, and
  effort-retry notices use the saved `yep-anywhere.effort-retry` custom entry
  id on both paths. The client therefore sets `usesDurableOrderAnchors`,
  `usesDurableReplayIdentity` and `needsApproxMessageDedup: false`. User turns
  keep YA's queue uuid the same way ([user-turn identity](#user-turn-identity)).
  See [stream durable-id dedup](stream-durable-id-dedup.md#pi-deterministic-ids).
- **v0 API, `agent-self` and Machine Control.** `startSession` goes through
  `startAgentSelfSession`; ambient YA credentials (`AGENT_YA_V0_*`,
  `AGENT_YA_API_*`, `AGENT_SERVER_TOKEN`) are stripped from every pi subprocess
  (including `--version` and model-catalog probes) before adding the launch's
  own grants (`agentApiEnvironmentFor`, `agentServerEnvironmentFor`). Operator,
  v0 API and Machine Control instructions are passed to YA's extension via
  `YEP_PI_LAUNCH_INSTRUCTIONS` (removed from `process.env` on extension load
  and attached in `before_agent_start`), preserving pi's native global and
  trusted project `APPEND_SYSTEM.md` discovery and never treating literal text
  as a file path. Like Claude, local pi runs unsandboxed in the user namespace
  (so configured stdio MCP children inherit pi's launch environment). Remote
  SSH executors and session sandboxes are refused; pi needs its local session
  store.
- **Live controls.** `setEffort` and `setMaxThinkingTokens` confirm effective
  levels from `get_state` (handling model clamping and native `off`),
  `supportedCommands` surfaces extension commands, prompt templates, skills and
  `/compact` (hiding only YA's internal `yep-anywhere-effort-retry` and
  `yep-anywhere-user-turn` extension commands), and `getContextBreakdown` reports known context usage. `mapPiModels`
  publishes context window, input modalities and per-model effort levels to the
  picker.
- **Native gentle steering** (`supportsSteering: true`, `supportsSteerNow:
  false`): mid-turn input is sent as RPC `steer` and lands at the next tool
  boundary (`pi-steering.ts`). Settled-turn races clear pi's queue and fall
  back to normal queuing; graceful interrupts clear and preserve undelivered
  steers in chronological order ahead of the next turn.
- **Permission-mode bridge** (`supportsPermissionMode: true`): with
  `YEP_PI_PERMISSION_GATE=1` startup verifies that YA's extension loaded
  before accepting prompts (fail-closed). The extension's `pi.on("tool_call")`
  blocks if UI is unavailable, opens an `extension_ui_request` input dialog
  titled `yep-anywhere:tool-approval`, and calls `ctx.abort()` on a plain
  interrupting denial so mixed tool batches stop immediately. `pi-permissions.ts`
  answers every dialog from `onToolApproval` and cancels pending approvals on
  abort or teardown.
- **Compaction and schemas.** `PiSessionReader` renders saved `compaction`
  nodes as `compact_boundary` rows under the extension-announced entry id, the
  same id the live `compaction_end` boundary uses; idle manual `/compact`
  events drain live without waiting for the next user prompt. Pi 1.10.0 session
  entries and RPC events are typed in `@yep-anywhere/shared/pi-schema`;
  `npx tsx scripts/validate-jsonl.ts --pi` validates local session files.
- **Captured baseline.** `packages/server/test/fixtures/captured/pi-basic-2026-12-18`
  is the real Pi 1.10.0 CLI with YA's extension against a scripted local model
  (Read, Write, Edit, Bash success/failure, thinking, continuation). Replay
  asserts that the live and cold paths produce the same item ids; see
  [render parity](stream-persisted-render-parity.md#pi-baseline--2026-12-18).

## Bounded native history

Detail and v0 conversation reads can open a recent page by walking backward
from the saved leaf. The reader verifies parent links and keeps the same
message IDs and tool results as a complete active-branch read. A page can
stop at a compaction or a requested recent user turn. When an 8 MiB or
8,192-record limit cuts the page, its first message is the older-page cursor.
Older reads reuse the first message's observed offset while the file version
holds. If the cursor is no longer known to the reader, it resolves the
message against the complete active branch. A cursor absent from that branch
returns an empty older page.

Full history, small transcripts (up to 256 KiB), rewinds and windows that
cannot prove branch continuity or safe tool context use the complete reader.
An effort-retry notice stays with the prompt it precedes. If a compaction
arrives before the resend, the pending notice stays on the preceding page.
Window counts describe the rows available in that read. Absolute turn
ordinals are supplied when the preceding history was read. A hover excerpt
follows the saved branch within a 4 MiB tail and is absent when it finds no
assistant prose there.

The retained catalog reads up to 64 KiB of each eligible native file. The
header supplies cwd and creation time, and the first saved user prompt
supplies the title. A title settled within that prefix, including a complete
session with no prompt, earns head fidelity. A prompt beyond the prefix
leaves the row at identity fidelity. Sidebar snapshots and v0 session lists
both use these rows. A known transcript append, arrival or removal refreshes
only the affected file paths. A store or project-directory change can require
a store scan.

Detail reports the latest saved model change or assistant model on the active
branch. It can inspect records before the returned page to establish that model
and the latest usable usage after compaction. Older pages reuse the current
summary for the same file version. When the catalog prefix cannot settle the
title, detail tries a prefix of up to 256 KiB so a prompt with an inline image
can still supply its text. If those reads cannot establish the summary, detail
uses the complete active branch.

In-session content search is available when the server advertises bounded
Pi turn search. It walks saved user and assistant prose in resumable native
record batches. Saved turns from abandoned branches can match even though
detail only shows the active branch. A prompt resent after an effort refusal is
one hit, found if either copy matches the query and time range. Tool payloads, reasoning and Pi's
non-message entries are excluded.

The opt-in media gallery indexes physical Pi tool results, including images
from an abandoned branch and images Pi kept while giving a text-only model a
placeholder (`details.imageUnsupportedByModel`). A result can contain
multiple images. After restart, recent backfill associates each image with its
native record byte offset and verifies its content before rematerializing it.

## User-turn identity

A prompt or steer YA sends has one ID everywhere: YA's queue UUID. It is the
live echo's ID and, after reload, the ID in session detail, v0 conversation
reads, content search, fork points, page cursors and the media gallery.

Pi's `prompt` and `steer` RPCs carry no client ID, and Pi never reports the node
ID it saves a prompt under. So YA names each input through its extension:

- Just before each `prompt` or `steer`, YA sends the extension command
  `/yep-anywhere-user-turn` with that input's UUID and a hash of its text
  (`pi-user-turns.ts`). Pi runs it as it reads the line. It adds nothing to the
  session or the model context. YA sends it only if `get_commands` lists it.
- Pi's `input` hook fires for every user input. The extension gives a name only
  to an RPC input with the hashed text, so a lost input's name fits no other.
- YA's own inputs reach Pi in order. While only they are waiting, that order
  finds the message each became, even after templates, skills and image notes
  changed its text.
- Pi queues an input after every extension's `input` hook finishes, so another
  extension's message can overtake YA's. While one may be waiting, a message is
  named only if its text matches exactly one kind of waiting input.
- The extension sets `yaMessageId` on the user message Pi saves. Pi ignores the
  extra field when it builds a model request and keeps its own node IDs for the
  tree. Inputs YA did not send, including another extension's, stay unmarked.

A message that cannot be told apart keeps Pi's node ID rather than risk another
turn's UUID. That needs another extension's message waiting beside a YA input
that has the same text, or that a template, skill or hook changed. YA's next
prompt clears the doubt about its own inputs, and the prompt after that clears
what is left of the other extension's.

YA sends steers one at a time so each name stays beside its own steer. If Pi
rejects an input, or another extension handles it, YA withdraws its name. If Pi
never answers, YA withdraws it too, and a late message keeps Pi's node ID.

A delivered message without a UUID does not count as delivery of a named steer.
An interrupt keeps the steers Pi returns from its cleared queue for the next
prompt, so one Pi already delivered is not sent twice.

Two cases put several copies or inputs under one ID:

- **Effort retry.** The refused prompt and its resend are the same YA turn, so
  both saved copies have its UUID. The refused one is on an abandoned branch.
  Detail shows one row, content search returns one hit, and a fork uses the copy
  on the active branch.
- **Interrupted steers joined to the next prompt.** The saved row has the
  prompt's UUID, and `yaInputMessageIds` lists every input it holds. Readers
  publish those as [`inputMessageIds`](provider-abstraction.md#grouped-user-input-identity),
  so a link to a joined steer opens the joined row, and its UUID works as a
  `beforeMessageId` or `afterMessageId` cursor.

A message without `yaMessageId` keeps Pi's node ID. That covers sessions saved
before 2026-12-22, turns typed in Pi's terminal UI, a launch where the extension
did not load, and the ambiguous messages above. The web client folds an echo
into a saved row by text only when the row has no recorded identity.

## v0 conversation reads

`/v0/.../conversation` and `/conversation/follow` serve Pi sessions through the
same pooled `PiSessionReader` as the web client, so both show the active branch,
compaction boundaries, tool pairing, effort-retry notices, truncation notices
and saved images alike. A prompt set aside by an effort retry is off the active
branch and is not shown. Limits and coverage are the shared
[compact conversation contract](http-api-v0.md#compact-conversation-reads).

While a managed Pi session runs, its live rows join the saved ones and each
message appears once:

- Prompts, replies, tool results, recorded effort-retry notices and compactions
  share one id live and saved, and pair by it. A saved prompt also replaces the
  echo of every steer joined to it, and is shown as Pi saved it.
- A saved prompt with no YA identity pairs by time and text instead. It replaces
  an echo sent before it was saved when it holds the echo's text, as its own
  text or as one paragraph of an interrupted steer joined to the next prompt.
  An image-only echo pairs by its images, or by Pi's note that it resized,
  converted or left one out. Echoes pair oldest first and each saved copy
  replaces one, so a repeated prompt still shows twice. An echo starting with
  `/` can also pair with a later saved prompt no other echo claimed, because Pi
  saves a template or skill expanded.
- A prompt or steer Pi has not taken yet stays visible after everything saved,
  but before any compaction that followed it. Other unsaved rows show where they
  happened. A row from before the requested window is left out with the saved
  rows around it.
- Once Pi settles its file is authoritative: live replies and results it does
  not list are dropped, as are echoes older than a saved prompt that no earlier
  echo accounts for. YA's own notices stay, as does the effort-retry notice for
  a refused turn Pi could not set aside, which only the live stream holds.

Without a YA identity one pairing stays a guess: if a prompt's echo has left the
replay window, its saved copy can hide a later identical prompt sent before Pi
saved the first. Pi reports a steer it took as a user `message_start`; a steer
with a YA identity shows [there](http-api-v0.md#compact-conversation-reads),
after a reply that was already on its way.

A change to the session file by another program wakes a follow like any other
visible change.

## Queued native compaction completion

A successful Pi `compact` RPC is completion evidence: Pi writes the native
compaction entry and clears manual-compaction state before replying. YA validates
the returned summary, retained-entry identity and token count, then reports
`completion: "completed"` to the shared command owner. A dispatch acknowledgement
alone never releases following queued input. Claude/Codex keep their existing
native boundary plus terminal-event path.

The composer's queued `/compact` and v0 `type:"compact"` both accept Pi, with
optional instructions, and v0 provider descriptors report
`compaction: {supported: true, honorsInstructions: true,
continuesWithInstructions: false}`: Pi stops after compacting.

Queued compact holds later A/B until confirmed completion, then submits them as
separate turns. Native refusal leaves the failed compact visible and later input
held until explicit cancellation. Transport loss, timeout or malformed success
is uncertain and cannot release later input on guessed success. Hard shutdown
joins native abort; it does not turn an interrupted compact into success.
The native suite proves persisted compaction, its summary in the next request,
separate following turns, controlled model refusal and abort while summarizing.
Existing hosted workers adopt these provider changes only after worker restart;
this does not add a public Pi command inventory or new UI control.

## Live model selection acknowledgement

YA applies a live model selection only after native RPC `set_model` returns
`success: true`. A native refusal or transport failure propagates to the caller;
YA retains the previous requested/resolved selection. An unavailable model must
not be reported as successfully applied. The native integration scenario proves
invalid-selection refusal, a valid change in the next actual model request and
reapplication on cold launch. It does not add a new provider/model route.

## Durable ordinary text creation

The optional `session-creation-pi-text` capability (global id 145) selects the
owner-only [saved-intent acceptance lifecycle](session-identity.md#qualified-claude-text-acceptance--november-2).
YA commits its public UUID, prompt/settings/source and initial-input identity
before launch. Pi allocates its native session ID; `get_state` binds that handle
without replacing the public ID in URLs, events, metadata or collections.
History, discovery and cold continuation resolve the stored native address.

The canonical native scope is `PI_CODING_AGENT_DIR/sessions`, using Pi's native
home default when unset/empty. The configured YA reader root must match that
scope. New managed launches refuse a changed native home/storage environment
before spawning; native `get_state` must report a session file inside the
admitted scope, in the reader-discoverable `root/<project>/*.jsonl` layout,
before any prompt is delivered. Root-level or more deeply nested files refuse
without input. Pi may defer creating that file
until the first conversation message, so an absent file alone does not fail
startup. Unsupported input/caller shapes and older servers without this exact
optional bit retain the existing entry points; the global receipts capability
remains unadvertised.

Only a successful native RPC `prompt` response confirms the exact input UUID
associated with that request. Pi 1.4.0 emits it after prompt preflight succeeds
with started, queued or handled disposition. SDK echoes, queue pulls and stream
events are presentation only. Refused/unknown responses leave input unconfirmed;
owner loss preserves uncertainty and cannot replay the saved prompt. Turn
completion still follows the existing settled-turn boundary below. Native input
confirmation is not a promise of a successful model answer or persisted reply.
Hosting additionally requires `session-creation-pi-v1` from both host and worker;
older generations refuse before native effects without replacing incumbents.

Controlled local/hosted browser checks cover confirmation, streaming, both turns
after reload/restart/continuation, native refusal, owner loss and an outside-scope
file. Actual published 0.8.0/0.11.0 clients receive idle native-file updates under
the public ID after restart. The real Pi 1.4.0 executable also passes creation,
native JSONL reads and cold continuation against an owned local model endpoint,
including original conversation context and exactly two model requests. This is
Node 22/macOS qualification; no external model account, Linux/Windows or Bun
hosting qualification is claimed. The [implementation ledger](../docs/tactical/171-durable-session-identity-and-creation.md)
records bounded checks, sole review and remaining provider gates.

## What pi is (confirmed against the local checkout, 2026-06-21)

A TypeScript monorepo coding agent. The fork at `~/pi` (`origin
git@github.com:graehl/pi.git`, `upstream git@github.com:earendil-works/pi.git`,
`v0.79.9`) has four packages:

| Package | npm name | Role |
|---|---|---|
| `packages/agent` | `@earendil-works/pi-agent` | the **agent loop** + `AgentEvent` / `AgentMessage` types (`src/types.ts`, `src/harness/`) |
| `packages/ai` | `@earendil-works/pi-ai` | provider matrix, `ModelRegistry`, `transformMessages` cross-provider normalization, base message types |
| `packages/coding-agent` | `@earendil-works/pi-coding-agent` | the `pi` binary + `AgentSession` runtime, tools, sessions, modes |
| `packages/tui` | — | the interactive terminal UI |

This resolves the prior "treat the repo/org relationship as unconfirmed" note:
the live upstream is `earendil-works/pi` under the `@earendil-works/*` scope
(`badlogic/pi-mono` is the older home). The Feb research doc
([`../docs/research/opencode-vs-pi-mono-provider-backend-comparison.md`](../docs/research/opencode-vs-pi-mono-provider-backend-comparison.md))
still holds for the *recommendation*; the surface facts below supersede its
package/path details.

**The runtime is mode-agnostic.** `coding-agent/src/core/agent-session.ts`
(`AgentSession`) and `createAgentSessionRuntime()` are the shared layer; the docs
state outright that **interactive (TUI), print, and RPC modes are all peer
consumers of the same runtime**. The agent loop lives in `pi-agent`, not in the
TUI. The four modes (`src/modes/`):

- `--mode rpc` — headless JSON-RPC over stdin/stdout (`modes/rpc/`), strict
  LF-delimited JSONL framing. Commands in, responses + event stream out.
- `--mode json` — one-shot JSON event stream (`modes/print-mode.ts`).
- `interactive` — the TUI (`modes/interactive/` + `packages/tui`).
- in-process SDK — `createAgentSession()` / `createAgentSessionRuntime()`
  imported directly (`docs/sdk.md`), no subprocess.

**Sessions** are append-only JSONL trees at
`~/.pi/agent/sessions/--<cwd-with-/→->--/<timestamp>_<uuid>.jsonl`, v3 format
(`id`/`parentId` branching, in-place `/tree` navigation, `/fork`, `/clone`).
Header line `{"type":"session","version":3,"id","cwd",...}`, then `AgentMessage`
entries (roles: user, assistant, toolResult, bashExecution, custom,
branchSummary, compactionSummary).

**Events** (`AgentSessionEvent` = `AgentEvent` ∪ session-level): `agent_start/end`,
`turn_start/end`, `message_start/update/end` (with `assistantMessageEvent`
deltas: `text_delta`, etc.), `tool_execution_start/update/end`, plus
`queue_update` (full steering + follow-up queues), `compaction_start/end`,
`auto_retry_start/end`, and (from 0.80.4) `agent_settled`. This is already
close to a normalized envelope.

### Settled-turn boundary — compatible through Pi 1.1.0

The official `v0.79.9..v0.81.1` source diff changed the RPC lifecycle contract:
`agent_end` ends one low-level agent run and reports `willRetry`, while
`agent_settled` fires only after no automatic retry, compaction, or queued
continuation remains. Upstream's RPC client uses `agent_settled` for both
`waitForIdle()` and event collection.

For Pi 0.80.4 and newer, YA therefore treats only `agent_settled` as the
provider-turn boundary. `agent_end` must not emit a YA `result`, even when its
observed `willRetry` is false: later session-level listeners and queues still
own the decision to continue. The final `result` carries usage and cost
captured from the last `turn_end`. This keeps the YA session busy through the
complete provider run instead of exposing a false idle interval between
automatic phases.

Pi 0.79.9 through 0.80.3 do not emit `agent_settled`, so YA probes
`pi --version` before starting RPC and retains `agent_end` as the terminal
event only for those versions. An unrecognized version fails startup clearly;
guessing either event could hang an older session or prematurely settle a
newer one.

Evidence: official `earendil-works/pi` tag `v0.81.1`
(`20be4b18d4c57487f8993d2762bace129f0cf7c6`), especially
`packages/coding-agent/src/core/agent-session.ts` and
`packages/coding-agent/src/modes/rpc/rpc-client.ts`. The event first appears
in `v0.80.4` (`e9fa5a68`).

The 2026-07-25 refresh compared official tags `v0.81.1`
(`20be4b18d4c57487f8993d2762bace129f0cf7c6`) and `v0.82.1`
(`b4f293684bba718d59cc1157679bcf6157b3a7f5`), then passed the real-binary
contract against installed Pi 0.82.1. The flags and RPC responses YA consumes,
the lifecycle boundary, and session JSONL format are unchanged; model-catalog
additions preserve the `provider` / `id` / `name` fields YA reads. Pi 0.82.0
adds `bash_execution_update` only for the direct RPC `bash` command. YA does
not issue that command, while model-driven Bash continues to arrive through
the existing `tool_execution_update` path, so the provider needs no new event
branch.

The 2026-08-20 refresh compared official tags `v0.82.1` and `v0.84.2`,
confirmed the published `pi: dist/cli.js` entry and the RPC
`get_state`/`get_available_models` response shapes, and passed the zero-token
contract against Pi 0.84.2 on Windows. Pi 0.84.0 makes
`message_update.assistantMessageEvent` delta-only and removes the cumulative
message/partial fields. YA already accumulates `text_delta` and
`thinking_delta` between `message_start` and `message_end`; `turn_end` remains
the authoritative settled usage source. Pi 0.84.2 restores cumulative usage on
the delta event itself, which YA may ignore without losing settled usage. No
new lifecycle or normalization branch is required.

The 2026-10-11 refresh through Pi 1.1.0 keeps `agent_settled` as the boundary.
Pi 0.87.0 defers runs requested from settled handlers until every handler
finishes, so `agent_settled` still marks the end of all automatic work. Pi
1.1.0 adds `aborted` to it, which YA does not yet read. Evidence, transcript
format changes, and the launch-entry move are recorded in
[provider-refresh](provider-refresh.md#pi).

A prompt that starts no run has no `agent_settled`. YA therefore also reads
the `prompt` response:

- `success: false` (rejected before acceptance) ends the turn with Pi's error.
- `disposition: "handled"` (an extension command or input handler consumed
  it, Pi 0.99+) ends the turn without error, unless an `agent_start` arrived
  since the send or `get_state` reports Pi still streaming. A handled command
  may start its own run, and that run's `agent_settled` then ends the turn.
- A missing disposition (Pi before 0.99) or a missing response leaves the
  settled event as the only boundary, as before. On those versions a handled
  command still leaves the turn busy until it is stopped.

## Why YA cares

The research doc's conclusion stands: **pi is the better primary
agnostic-backend candidate than OpenCode** for YA's goal (provider/model
agnosticism, bring-your-own keys, transparent session persistence, flexible
local tool execution). Separately, pi's own remote/web-UI direction matters
competitively — a good remote pi supervisor overlaps YA directly, so tracking it
informs both "should YA add pi" and "what does YA's mobile supervisor offer that
a pi-native web UI does not."

## "Bypassing the TUI" is the supported design, not a fork hack

The framing motivating this work — Zechner's recent refactor *lets us bypass the
pi TUI* — is right, but the load-bearing correction is: **bypassing the TUI is
not extra work and does not require the fork.** Post-refactor (`earendil-works/pi#339`,
agent-loop → `pi-agent`, `AppMessage`/`AgentMessage` throughout), RPC mode, JSON
mode, and the in-process SDK are first-class peers of the interactive TUI on one
`AgentSessionRuntime`. None of them drive the TUI; none scrape a pty. So the
real decision is **which IPC boundary** to bind to, not whether headless is
possible:

- **Plan A — subprocess RPC** (`pi --mode rpc`): pi runs as its own process; YA
  speaks JSON-RPC. This is "pi exactly as shipped, in its headless front-door."
- **Plan B — in-process SDK**: YA imports `@earendil-works/pi-coding-agent` and
  drives `AgentSession` in the server process; no `pi` subprocess at all.

Both bypass the TUI. Per the user's steer: **if Plan A's RPC surface already
covers YA's usual provider patterns (it does — see the mapping below), the first
version uses Plan A**, mirroring how Codex (app-server JSON-RPC subprocess) and
OpenCode (`opencode serve` HTTP/SSE subprocess) are integrated. Plan B is the
documented deeper-bypass alternative, taken only when the subprocess boundary's
costs (below) justify it.

## The fork (`graehl/pi`) is the integration target

`~/pi` → `origin graehl/pi`, tracking `upstream earendil-works/pi`. We are
contributors, **not maintainers**, of upstream, and upstream review is slow/uncertain.
Pinning YA to the fork buys freedom to land **modest, YA-shaped changes** without
blocking on upstream:

- a bundled **YA permission-bridge extension** (see Permissions below);
- any event-metadata or RPC-field additions YA needs that upstream hasn't taken;
- a pinned, known-good version so a YA release isn't hostage to upstream churn.

Discipline (small, to keep upstream-mergeable): keep fork deltas as additive
extensions/flags where possible; rebase the fork on `upstream` periodically;
open the useful deltas as upstream PRs but do not gate YA on their acceptance.
This mirrors the kzahel-vs-graehl staging relationship YA already runs. **Do not**
assume a delta landed upstream — check the fork's actual `git log origin/main`
vs `upstream/main` before relying on a change.

Current state, 2026-10-11: the fork's `main` carries no deltas. It was
fast-forwarded to upstream `v1.1.0-22` (`ea448f454`). The only kept fork work
is the unmerged `login-github-oauth` branch, a Copilot sign-in hardening held
for a recurrence
([sketch](pi-provider.sketches.md#port-the-copilot-device-login-fix-if-pis-copilot-sign-in-fails)).
A server whose `PI_EXECUTABLE` names the `~/pi` build runs whatever was last
built there, not the checked-out commit.

## Plan A — subprocess RPC mode (likely first version)

**Status: LANDED (live path) 2026-06-21.** `PiProvider`
(`packages/server/src/sdk/providers/pi.ts`) + `PiRpcClient`
(`pi-rpc-client.ts`) spawn `pi --mode rpc` per session, learn the session id
via `get_state`, and stream each `prompt` turn's agent events until
`agent_settled`, normalizing `message_*` / `tool_execution_*` / usage into YA
SDKMessages.
Registered in `providers/index.ts`; `pi` added to `ProviderName` /
`ALL_PROVIDERS` (additive). Verified by the `pi-rpc-client` framing/correlation
test and a transport smoke against the real binary (39 `provider/id` models).
Durable `PiSessionReader` **LANDED 2026-06-22** (see § "Durable transcripts" —
pi sessions now survive a YA server restart). Both deferred follow-ups from
that initial landing — gentle steering (`supportsSteering=true`, `pi-steering.ts`)
and the permission-mode bridge (`supportsPermissionMode=true`,
`pi-permissions.ts` + `pi.on("tool_call")`) — **LANDED 2026-12-18**; see
[current contracts](#current-first-class-contracts-2026-12-18). Tool name **and
argument-field** normalization is **done** (`pi-tools.ts` `normalizePiTool`; see
[`provider-read-edit-disciplines.md`](provider-read-edit-disciplines.md)).

The original implementation used `agent_end` as the boundary. The 0.81.1
lifecycle refresh above supersedes that behavior for Pi 0.80.4 and newer;
older compatible binaries retain their original boundary explicitly.

Add a `pi` provider that spawns `pi --mode rpc --provider <p> --model <m>
--session-dir <dir>` per session and speaks the JSONL protocol. RPC maps onto
YA's `AgentProvider` / `AgentSession` (`packages/server/src/sdk/providers/types.ts`)
with no missing primitive:

| YA `AgentSession` surface | pi RPC | Notes |
|---|---|---|
| `queue` initial + user turns | `{"type":"prompt","message",images?}` | accepts/queues; failures arrive on the event stream, not a 2nd response |
| `steer(msg)` / `supportsSteering` | `{"type":"steer"}` + `set_steering_mode` | delivered after current turn's tool calls, before next LLM call — **true steering** (unlike OpenCode) |
| follow-up queue | `{"type":"follow_up"}` + `set_follow_up_mode` | delivered when agent idle |
| `abort()` / `interrupt()` | `{"type":"abort"}` | graceful turn abort without killing the process; SIGTERM stays the hard stop |
| `setModel` / `supportedModels` | `set_model` / `cycle_model` / `get_available_models` | full `Model` objects returned |
| thinking/effort | `set_thinking_level` (off…xhigh) / `cycle_thinking_level` | maps YA thinking + effort |
| `/compact` via `runProviderCommand` | `{"type":"compact",customInstructions?}` | native, returns summary + token deltas |
| liveness / `probeLiveness` | `get_state` (`isStreaming`,`messageCount`,`pendingMessageCount`) + event cadence | poll-cheap |
| `forkSession` | YA-written Pi JSONL fork file | real prefix fork, cache-warm |
| durable transcript | `PiSessionReader` over `~/.pi/agent/sessions` | see Durable transcripts |

Event normalization: pi `message_*` deltas → YA `text`/`thinking` blocks,
`tool_execution_*` → YA `tool_use`/`tool_result` (pair by `toolCallId`),
`queue_update` → YA queued-message UI, `compaction_*` → YA compaction indicator.
The `assistantMessageEvent.text_delta` stream is the high-rate path — apply the
same coalescing discipline YA already requires (see CLAUDE.local.md *Client
Performance Path Coverage*).

### Live message contract

`pi-event-mapping.ts` is the pure, IO-free live mapper; `pi.ts` owns the process
and turn loop. Its live shapes match what `PiSessionReader` reads back:

- **Deltas are streaming snapshots.** `thinking_*` / `text_*` events (placed by
  `contentIndex`, appended in order when absent) publish one combined
  assistant message, `[thinking, text…]`, under the step's uuid with
  `_isStreaming: true`. Streaming off (`wantsLiveDeltas: false`, client
  `streamingEnabled: false`) withholds them, and `StreamingSnapshotCoalescer`
  rate-limits them.
- **`message_end` commits.** The same uuid is re-sent without `_isStreaming`,
  built from pi's authoritative `message.content` (thinking, text, and
  `toolCall` → canonical `tool_use`, with `role` and `toolUse` as the reader
  sets them), else from the streamed blocks. An empty reply (an error with
  `content: []`) commits nothing.
- **Tool messages always carry a uuid.** `tool_execution_start` repeats nothing
  a commit already showed; a call no commit carried is sent as
  `pi-tool-<toolCallId>`. Results are `pi-tool-result-<toolCallId>`. When a
  result's `details.patch` gives an Edit its `_rawPatch`, the owning commit is
  re-sent under its uuid and timestamp so the diff renders live.
- **Bash output streams as a result.** `tool_execution_update` sends a
  streaming `tool_result` under the result's uuid (`toolUseResult` preview,
  `_isStreaming: true`), which the final result replaces in place. It is live
  tool output, so `wantsLiveToolOutput: false` and streaming-off viewers do not
  receive it, and the call's input stays as pi wrote it.

**Framing caveat (real bug source):** RPC is strict LF-only JSONL. Node
`readline` is **not** protocol-compliant (it also splits on U+2028/U+2029, valid
inside JSON strings) — the YA-side reader must split on `\n` only and strip a
trailing `\r`. The docs call this out explicitly.

### Installed-binary compatibility check

#### Executable selection

Pi discovery resolves one launch descriptor for every process call site. On
POSIX, a discovered executable remains the command with no argument prefix. On
Windows, YA does not pass npm's extensionless or `.cmd` shims to `spawn()` or
`execFile()`: npm global and project-local `.bin` layouts resolve to the known
`@earendil-works/pi-coding-agent/dist/cli.js` entry, and YA launches the current
Node executable with that entry as the first argument. A native `.exe` remains
directly launchable and wins when `where` reports one.

`PI_EXECUTABLE` / `PI_PATH` retain precedence over configured `piPath`. Any of
those explicit paths is authoritative: if it is missing or cannot resolve to a
shell-free target, Pi reports uninstalled and does not select a different PATH
copy. Model discovery, session startup, version probing, and the installed
binary contract all compose arguments through the same descriptor.

The normal Pi suite remains synthetic: provider lifecycle tests use fabricated
events, the RPC client uses fake streams, tool normalization uses known shapes,
and the durable reader uses checked-in JSONL fixtures. Those tests are the fast
default suite, but updating Pi on a test host does not exercise the installed
binary by itself.

The explicit zero-token check is:

```bash
PI_CONTRACT_TEST=true pnpm --filter @yep-anywhere/server test:e2e
```

`pi-contract.e2e.test.ts` resolves the production launch target, runs
`pi --version`, requires YA to recognize its lifecycle boundary, launches the
same `pi --mode rpc --no-session` command used for production model discovery,
and requires successful `get_state` and `get_available_models` responses with
the fields YA consumes. An empty `models` array is valid when the Pi profile has
no configured models; production model discovery converts that case to YA's
synthetic `Default` fallback. The contract sends no prompt and closes RPC stdin
only after both responses arrive; Pi must then exit successfully rather than
leaving a child process behind. The probe captures stdout, stderr, and extension
UI requests and fails with the emitted notice if either command reports an
`Update Available` / `New version ... available` banner. Its Windows deadline
allows for measured cold JavaScript startup in the VM; it is a protocol-shape
guard, not a startup-performance ceiling and does not change the provider's
runtime model-list fallback timeout.

Run this check after upgrading the Pi installation used for YA development.
It deliberately bypasses `PiProvider.getAvailableModels()` because that
production convenience path falls back to a synthetic `Default` model on RPC
failure and could otherwise make a broken protocol look healthy. An
authenticated one-turn check covering live events plus a real persisted JSONL
reload remains separate because it spends tokens and depends on credentials.

## Plan B — in-process SDK embed (alternative bypass)

YA imports `@earendil-works/pi-coding-agent` and drives the session directly:

```ts
const { session } = await createAgentSession({ sessionManager, authStorage, modelRegistry, ... });
session.subscribe(ev => /* map to YA blocks */);
await session.prompt(text);   // steer(), followUp(), abort(), compact(), setModel(), navigateTree(), dispose()
```

`createAgentSessionRuntime()` is the layer to use when YA needs to *replace* the
active session (new/resume/fork/import) and rebuild cwd-bound state — the same
layer the built-in modes use.

Pick B over A when the subprocess boundary's costs bite: no JSONL-framing
fragility, no per-session process/stdio management, lower latency, and direct
in-process access to the `tool_execution_start` "can block" hook for approvals
(no RPC round-trip). Costs of B: pi's deps load into the YA server process;
version/packaging coupling is tighter (the published `yepanywhere` bundle copies
`packages/server` deps verbatim and advertises zero external deps — same
constraint that pushed the OpenCode DB reader to `node:sqlite` over
`better-sqlite3`); a pi crash is in-process. Phase B behind a flag and A/B the
latency/memory/failure behavior before defaulting to it (the research doc's
Phase 2).

## Permissions (shared by A and B) — historical design vs. landed bridge

**LANDED without forking pi (2026-12-18).** Upstream pi's `tool_call` extension
event can block, so no fork was needed: YA's shipped extension
(`pi-yep-anywhere-extension.mjs`) gates `pi.on("tool_call")` and round-trips an
`input` dialog (`yep-anywhere:tool-approval`) through `pi-permissions.ts`, as
summarized in [current contracts](#current-first-class-contracts-2026-12-18).

*Historical initial design notes (superseded):* before `tool_call` + `input`
dialog bridging landed, the early plan considered forking pi to gate
`tool_execution_start` via `confirm` under Plan A or calling `onToolApproval`
in-process under Plan B.

## Durable transcripts — `PiSessionReader` (opencode-DB-reader analogue)

**LANDED 2026-06-22.** `packages/server/src/sessions/pi-reader.ts` reads
`~/.pi/agent/sessions/--<cwd>--/<ts>_<uuid>.jsonl`, resolves the v3 tree's
active-leaf→root path, and maps nodes to normalized YA messages (assistant
thinking/text/toolCall, `toolResult`→`tool_result`). Wired as a cross-provider
source in `provider-resolution.ts` (cwd filter is the membership test, like
Grok), in `session-readers.ts` `readerFactory` `case "pi"`, and as a fallback in the
sessions route's transcript-load chain. `UnifiedSession` gained a `pi` variant;
`normalizeSession` passes pi messages through. Verified against a real session
(reload of a restart-orphaned pi session now returns its full transcript, not
404). The original design notes below stand as the rationale.

Add `PiSessionReader` over `~/.pi/agent/sessions/--<cwd>--/<ts>_<uuid>.jsonl`,
returning the same normalized `{ message, parts }` shape the renderer already
consumes (so `normalization.ts` and the client need no change — same contract the
`OpenCodeDbReader` honored). pi's JSONL is **plain append-only files**, so unlike
OpenCode 1.16+ there is no SQLite hop and no `pi export` subprocess to truncate —
read the file directly; it is strictly the safer durable source. Honor the v3
tree (`id`/`parentId`): the durable view is the **active leaf's** path to root,
matching `/tree` semantics, not every branch. This makes reload / attach-to-an-
externally-(TUI-)owned pi session render without spawning pi, exactly as the
OpenCode DB reader did for unowned OpenCode sessions
([`opencode-backend.md`](opencode-backend.md) § *Direct SQLite reader*).

YA's initial and queued user echoes carry inline images immediately, under
the submission's existing UUID and any client temporary ID. Reload preserves
the same transcript attachment shape for images saved by Pi. Prompts without
images keep their plain text representation.

The reloaded context meter uses the active branch's latest usable assistant
request after the latest compaction. The meter stays unset after compaction
until a later assistant reply reports usable counts. Pi's usage total covers
input, output, and cached tokens. The summary also reports output and cache
counts separately. Observed or advertised model windows are matched by the
full `provider/modelId`, including model IDs that contain slashes. YA uses its
model-based estimate when no window is recorded.

### Scoped YA identity and native refresh

Pi history/discovery uses the canonical native sessions root and native file
handle; public lists, metadata and focused change events retain the YA id.
The app's existing scoped reader pool also covers private Pi roots. Original
transcript membership comes from the native header, while YA's working-project
overlay remains public metadata. Native catalogue/index keys and JSONL bytes
are unchanged. Discovery adopts verified native facts once; an existing scoped
binding wins over the native spelling, including across profile reopen.
Unqualified legacy readers retain their explicit compatibility path, while a
qualified cache row without native proof cannot invent a public native-id alias.

Discovery's five-second directory cache does not certify current file contents.
Selected files are re-statted before parsing; parsed entries are keyed by
physical device/inode/mtime/ctime/size, so an append with a fixed last-write
stamp and a replacement invalidate the previous parse. The bounded 64-file LRU
retains one version per file. Closing a pooled reader is terminal, clears its
caches and fences pending proof/parse results. Focused viewers share existing
native directory watches and release them on final unsubscribe; events use
the public id/current project and physical native path. A closed view creates
no Pi polling or new process. This does not enable differing-id Pi launches;
that remains in [plan 171](../docs/tactical/171-durable-session-identity-and-creation.md).

Scoped cold continuation passes the proved absolute native file to `--session`,
while YA Process, API and event identity stay public. Before CLI discovery or
launch, its canonical path must be inside the actual launch environment's
`PI_CODING_AGENT_DIR/sessions` (default `~/.pi/agent/sessions`) and match the
stored native scope. A configured `PI_CODING_AGENT_SESSION_DIR` must also contain
that file. A YA reader-only `PI_SESSIONS_DIR` override cannot certify a different
native launch namespace. The bounded session header must name the selected
native id and physical working project; a missing, invalid or conflicting file
refuses rather than letting Pi allocate a replacement.

An empty agent-directory override uses Pi's home default. Tilde expansion uses
the native process home; scoped continuation refuses a changed `HOME` or
`USERPROFILE` in its child-environment overrides before CLI effects. Explicit
agent-directory selection remains supported without changing that home.

Pi 1.1.0's CLI restores cwd from the opened header. Scoped continuation therefore
refuses any other folder before launch. YA resumes a session filed under another
project in the folder it
[started in](session-identity.md#folder-a-resumed-session-runs-in). After `get_state`, both returned native id and actual
file must match before any queued input or settings command is sent. A startup
failure retains its real child handle until exit; spawn/pipe errors reject
pending RPC requests. Process exit or abort releases an idle input wait, including
abort before the first iterator pull. This qualifies continuation only, not new
Pi creation ownership.

### Thinking replay parity — fixed 2026-06-24

Observed session `019ef653-92a0-7c29-83fc-7b7df7c89d06` in a local `pi` checkout
persisted 12 non-empty assistant `thinking` blocks. `PiSessionReader` and the
REST payload were correct: the blocks reached the client as normalized
`{type:"thinking", thinking}` render items. The visible mismatch was client
expansion policy: historical thinking blocks present when the view mounts load
collapsed under YA's Codex-oriented "all-new" policy, while browser/YA search
can still find their text inside closed `<details>` nodes.

PI parity is different from Codex reasoning summaries. PI's own TUI renders full
thinking text by default and its `hideThinkingBlock` toggle collapses it to a
`Thinking...` label. YA therefore auto-expands historical PI thinking rows when
they are rendered, while preserving the existing visibility gate and manual
per-row overrides. Codex historical reasoning summaries remain collapsed on
load.

## Action rendering hardening — implemented 2026-06-22

The pi provider is still rough-draft work, and action rendering should be
hardened as a provider-contract bug, not as client cosmetics. The regression
trace is session `019ef029-d5e1-7bfd-be5f-949333d5daf7` in project
`/local/graehl/trtllm-speculative/draft`: the REST payload for the reloaded
session contains raw pi tool names and fields (`read` + `path`, `edit` +
`edits[]`, `bash` + `command`) instead of the canonical `Read`/`Edit`/`Bash`
shape documented in
[`provider-read-edit-disciplines.md`](provider-read-edit-disciplines.md). In
that observed transcript, the durable reader returned 30 `bash`, 25 `read`, and
6 `edit` raw tool calls. The client registry is case/name-sensitive for these
names, so many rows fall through to the raw fallback and use the default
complete-result summary (`done`) even when expanded content is present.

**Target baseline.** pi's own TUI already has the product answer for core
built-ins: `read`, `bash`, and `edit` each define tool-local `renderCall` /
`renderResult` logic (`packages/coding-agent/src/core/tools/{read,bash,edit}.ts`)
that produces useful headlines and inspectable detail. YA does not need to
invent a new pi action vocabulary; it should match that headline/detail contract
while projecting it into YA's existing canonical `Read`/`Bash`/`Edit` cards.

**Primary diagnosis.** The live path and durable path have drifted. Live
`PiProvider.mapEvent()` calls `normalizePiTool()` on `tool_execution_start`,
but `PiSessionReader.mapNode()` currently maps persisted `toolCall` blocks
straight through. That contradicts the `PiSessionReader` note that durable
mapping mirrors the live mapper, and it means every reloaded/restart-survived pi
session can lose rich action rendering even if the live turn looked acceptable.
Name/field normalization alone is not enough: pi tool results are persisted as
text content (usually with no `details` on successful `read`/`bash` calls),
while YA's rich renderers expect structured result shapes for `Read`, `Write`,
`Bash`, and `Edit`.

**Secondary diagnosis.** YA ignores pi `tool_execution_update` events. The pi
agent API documents `tool_execution_update { partialResult }`, and pi's built-in
`bash` tool already streams stdout/stderr through `onUpdate`, throttles
snapshots, and records a `fullOutputPath` for truncated output. YA only maps
`tool_execution_start` and `tool_execution_end`, so live bash output cannot be
previewed progressively, and a future live-output implementation must
accumulate per-`toolCallId` output rather than forwarding only the latest delta
or snapshot as the final text. A separate unbuffered `tee` or tail watcher is a
fallback only if pi's existing `onUpdate` stream proves insufficient for
non-line-flushing commands.

**Implemented slice.** The 2026-06-22 rendering-normalization hardening landed
these pieces:

1. **Unified pi tool-use normalization at the source boundary.** Both
   `PiProvider.mapEvent()` and `PiSessionReader.mapNode()` use
   `normalizePiTool()`, and `message.toolUse` carries the canonical
   `{id,name,input}`. Acceptance check: the REST payload for the observed
   session should show `Read`/`Edit`/`Bash` with `file_path` where applicable;
   no pi built-in action reaches the fallback renderer merely because of lower
   case or pi field names.
2. **Added pi result normalization, not just tool names.**
   `normalizePiToolResult(...)` is keyed by canonical tool name plus the
   original tool input:
   - `Bash`: map text content to YA's `BashResult` shape
     (`stdout`/`stderr`/`interrupted`/`isImage`) and preserve any pi truncation
     or `fullOutputPath` evidence when present.
   - `Read`/`Write`: synthesize `type:"text"` file results from the tool input
     path and returned text (`filePath`, `content`, `numLines`, `startLine`,
     `totalLines`) so interactive file summaries and file viewers engage.
   - `Edit`: for single-element pi `edits[]`, keep the expanded
     `old_string`/`new_string` and let the existing edit augment compute the
     diff; for multi-edit, preserve pi `details.patch` as a raw patch so the
     existing raw-patch augment computes the diff. A non-vanilla pi
     `apply_patch` tool maps to the same canonical `Edit` raw-patch path as
     Codex `apply_patch`; vanilla pi sessions are unchanged because they never
     emit that tool.
   - `Grep`/`Glob`/`LS`: either parse into existing structured result shapes
     when trivial, or deliberately leave text with a useful summary; do not
     mislabel an unknown shape as a richer renderer contract.
   Acceptance check: row headers and collapsed summaries say the action target
   (`Ran <command>`, filename, match/file counts or explicit fallback), not
   generic `done`; expanded rows expose detail at least as discoverably as the
   pi TUI for reads, commands, and edits while preserving the same full text the
   raw pi transcript contains.
3. **Consumed live `tool_execution_update` deliberately.** The live mapper keeps
   a per-tool state map keyed by `toolCallId`; pi Bash partial results update
   the same pending row (since superseded by a streaming `tool_result`; see
   [Live message contract](#live-message-contract)), while the terminal result
   still arrives only on `tool_execution_end`. Acceptance check: a long-running pi `bash` command
   shows progressive output, final output is not only the last update, and
   truncated output exposes pi's `fullOutputPath` when available.
4. **Fixed stale advisories and docs in the same pass.** The client Pi provider
   metadata no longer says `PiSessionReader` is unwired, and
   `provider-read-edit-disciplines.md` records live/durable pi normalization.
5. **Added regression fixtures.** `pi-tools.test.ts`, `pi-reader.test.ts`,
   `transcriptProjection.test.ts`, and `ToolCallRow.test.tsx` cover canonical
   names/fields/results, durable reload parity, duplicate live tool snapshots,
   and pending Bash preview rendering.

### Pi 0.82.1 action-vocabulary refresh — 2026-07-29

The current release was exercised end to end with installed Pi 0.82.1 and
`github-copilot/claude-haiku-4.5` at low effort in a disposable project. The
prompt requested directory listing, file finding, content search, read, write,
edit, shell, image read, Markdown image linking, web fetch/search, interactive
question, and todos. Raw RPC, live YA normalization, persisted Pi JSONL, durable
YA normalization, and the rendered conversation were compared.

**Default tool vocabulary.** Pi's default coding-agent profile exposes
`read`, `write`, `edit`, and `bash`. Its `grep`, `find`, and `ls` tools belong
to a different/read-only profile, so the model used `bash` for listing,
finding, and searching. Web fetch/search, interactive questions, and todos
were not exposed. Those absences are provider/model-profile choices, not YA
normalization gaps. The exercised canonical YA actions were `Read`, `Write`,
`Edit`, and `Bash`, including progressive Bash previews and edit patches.

**Image-result contract.** Pi 0.82.1 returns an image read as a
`tool_execution_end` result whose `content` contains both a text block and an
`{type:"image", data, mimeType}` block. `normalizePiToolResult()` must preserve
the image block as YA's structured
`{type:"image", file:{base64,type,originalSize}}` result. The tool-result media
materializer then removes inline base64 from the API message, stores the bytes,
and emits `toolResultMedia`; live and durable readers use the same result
normalizer. The coverage fixture was a 6,071-byte, 192×192 PNG, retained
identically in both paths and rendered as the canonical `Read … (image)` row
at desktop and phone widths.

**Executable-selection caution.** `PiProvider.findPiPath()` gives
`PI_EXECUTABLE` / `PI_PATH` precedence over the configured `piPath`. A provider
refresh intended to test a newly installed release must unset an older shell
override or it will unknowingly exercise that override instead. The initial
probe encountered exactly this with a local 0.80.2 build; the recorded 0.82.1
coverage explicitly removed `PI_EXECUTABLE`.

## Thinking levels and refused turns

pi's own `THINKING_LEVELS` are `off`, `minimal`, `low`, `medium`, `high`,
`xhigh` and `max` (installed Pi 0.85.1; `--thinking` states the same set), so
every effort level YA names, `xhigh` included, passes through unchanged.

pi reports a failed turn as an ordinary assistant `message_end` (and
`turn_end`) carrying `stopReason: "error"` and `errorMessage`; it has no error
event of its own. That message is the YA turn result's `error`.

A reply ending with `stopReason: "length"` shows “Response truncated at the
output token limit.” after any existing blocks. The same text appears on reload
under the assistant message's saved `yaMessageId`, including when the entire
reply was thinking. Truncation is a completed turn. Other errors still use the
ordinary error and effort-retry paths.

A turn the model server refused over its thinking level is retried lower. The
refusal usually names the accepted set, and the retry takes the highest of
those at or below the level asked for; when the server says only that the level
is wrong, it steps down one level. At most three retries per turn. Observed
refusal, pi 0.85.1 over vLLM 0.29 serving Qwen3.8-Flash-Next:
`400: {"message":"Unexpected reasoning effort high. Supported types are xhigh
(default), medium, and low."…}`. Qwen4 on vLLM words the set as a tuple,
`expected one of ('xhigh', 'high', 'low', 'off')`, where `off` is no thinking.

The level retried from is YA's chosen effort, else pi's own active level (from
`get_state` `thinkingLevel` and `thinking_level_changed`), so a fresh session
refused at pi's default `medium` also retries lower. YA thinking off sends
`set_thinking_level` `off` at launch, and nothing is retried below it.

The retry holds the prompt once, in the model context and in pi's session file:

- YA launches every pi session with `--extension` naming
  `packages/server/src/sdk/providers/pi-yep-anywhere-extension.mjs`. It
  registers `/yep-anywhere-effort-retry`, which only YA sends. pi's RPC has no continue, retry or tree-navigation
  command; an extension command's context has `navigateTree`.
- On a refusal, YA sends that command. It moves pi's leaf to before the refused
  prompt, leaving the prompt and its error reply on an abandoned branch, and
  appends a `custom` entry (`customType` `yep-anywhere.effort-retry`, data
  `{refusedLevel, retryLevel, error}`), which never enters the model context.
  YA then sets the lower thinking level and sends the prompt again, so the
  level change and the resent prompt start the active branch.
- The transcript says the model refused the level and the turn was retried
  lower, quoting the refusal, right after the prompt. Live this is a streamed
  assistant message; on reload `PiSessionReader` renders the same text from the
  custom entry, placed after the prompt it precedes in the file.
- YA sends its commands only after `get_commands`, asked once per pi process
  before the first prompt, lists the extension, since an unknown `/name` would reach the model as prompt text. If
  the extension is not loaded, or the command fails (pi's `extension_error`
  line precedes the command's response), YA does not resend: the turn ends
  with the refusal, later turns ask for the lower level, and the transcript
  says so. That notice is live-only, because pi's session holds only the error
  reply.

`pi-effort-retry.e2e.test.ts` (opt-in with `PI_CONTRACT_TEST=true`) runs the
installed pi against a local server that refuses one level and checks the
retried request and the reloaded transcript.

## Model registry export

YA's configured gateway services can be published into pi's registry; see
[gateway-services](gateway-services.md) § Terminal export. pi is the one CLI
whose own file YA merges into, because `PI_CODING_AGENT_DIR` moves the whole
agent directory rather than the registry alone.

## Capability flags

Current server flags: `supportsSteering=true` (gentle only),
`supportsSteerNow=false`, `supportsThinkingToggle=true`,
`supportsSlashCommands=true` (wired command inventory),
`supportsPermissionMode=true` (extension bridge), `supportsInlineImages=true`,
`supportsNativeResumeSource=true`, `supportsBoundedTurnSearch=true`. `supportsRecaps` and
`supportsNativePromptSuggestions` remain absent.
`forkSession` implemented (real fork): YA writes a new Pi-format JSONL session
file containing the retained branch. Per CLAUDE.local.md *UI Changes Preserve
Non-Buggy Defaults*, gate the provider behind `ENABLED_PROVIDERS` and do not
change any existing provider's defaults.

## What to track (periodic)

Re-check and date-stamp:

- **`earendil-works/pi#339`** — agent-loop → `pi-agent`, `AppMessage`
  throughout — **confirmed landed** in the `~/pi` checkout (packages
  `agent`/`ai`/`coding-agent`/`tui`; `createAgentSessionRuntime` is the shared
  layer the modes consume). This is the refactor that makes the TUI-bypass clean.
- **`VVander/pi-remote-web-ui`** — third-party browser UI: in-process single
  `AgentSession`, WebSocket broadcast with `state_sync` full-history replay,
  SSH-port-forward access (binds `127.0.0.1`, key auth). A reference
  implementation of Plan B's embedding and a competitive data point for remote
  pi supervision. Desktop-oriented; modest traction.
- **pi-durable and pi's experimental server/client** — a committed-state agent
  harness plus a session-worker server serving `Transcript` and
  `AgentController` services; compared with YA in
  [`ya-vs-pi-durable.md`](ya-vs-pi-durable.md) (pinned 2026-10-05). Recheck
  whether the durable agent leaves `experimental/`.
- **General:** RPC protocol stability (`modes/rpc/rpc-types.ts`), any official pi
  web UI / TUI split, and whether refactors move the session/event surface a YA
  adapter binds to. Also: `git log origin/main..upstream/main` on `~/pi` before
  relying on a fork delta.

## Related

- [`opencode-backend.md`](opencode-backend.md) — the other agnostic-backend
  candidate; pi recommended primary, OpenCode secondary/fallback. Its direct-DB
  reader is the model for `PiSessionReader`.
- [`provider-abstraction.md`](provider-abstraction.md) /
  [`provider-state-machine.md`](provider-state-machine.md) — the
  `AgentProvider` / `AgentSession` contract a pi adapter must satisfy.
- [`deferred-roadmap.md`](deferred-roadmap.md) — item 7 places this in priority
  order (7.1 integration, 7.2 progress tracking).
