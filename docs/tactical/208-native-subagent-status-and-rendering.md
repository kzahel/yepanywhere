# 208 — Native subagent status and rendering

Topic: unified-subagent-ui

Status: in progress (started 2026-12-23).

Owning contracts: [provider child sessions](../../topics/provider-child-sessions.md)
and [provider waits and background work](../../topics/provider-wait-and-background-work.md).
Behavior changes land in those topics in the same commit as the code.

## Goal

Every surface that shows a native subagent (composer rail, Inbox, sidebar and
session cards, Agents, the transcript's launch row and the child page) reports
the same name and the same status, and that status comes from the provider.
Claude, Codex and Antigravity are in scope. Pi has no native subagent tool.
Grok and OpenCode must not regress; they keep the fallback where they report
no lifecycle.

## Evidence

Real sessions on 2026-12-23 (Haiku 5.5, GPT-6.2 Sol, Gemini 4 Neon) each
launched three children: a benchmark of a few seconds, a 60 s sleep and a
210 s silent sleep. A second run ended the parent's turn while a 40 s child
was still working. Discovery was correct for all three providers. These were
not:

1. The rail infers "active" from `processState === "in-turn"` plus a child
   file write in the last three minutes (`useSessionSubagents.ts`,
   `providerChildSessions.ts`). About three minutes in, Claude's running child
   read Finished while two finished children read Generating. The provider
   phase bar directly above it was correct, so the two bars disagreed.
2. Codex transcript rows are titled with the encrypted `message` and marked
   `failed` with `{}`. Native records carry a readable `task_name`, an output
   of `{"task_name":"/root/<name>"}`, and `SubAgentActivity` items (`started`,
   `completed`, `interrupted`) with `agent_thread_id` and `agent_path`.
3. `inferAgentStatus` in `reader.ts` waits for a `result` record. None of 103
   sampled Claude child transcripts has one, so every Claude child page says
   Running forever and keeps refetching. 99 of them end in an assistant
   message with `stop_reason: "end_turn"`.
4. `inferCodexAgentStatus` treats any `turn_aborted` as failure. A forked
   child's rollout starts with its parent's copied, interrupted turn, so every
   such child reads `failed`, including a running one, whose page then never
   live-updates. The page also shows the parent's prompt as the child's own.
5. A Codex child that outlives its parent's turn reads "1 finished" and its
   session drops to Recent. `CodexProviderWorkTracker` always reports
   `retained: false`, so idle reaping can end the app-server under it.
6. Names disagree: Codex children show a random nickname ("Heisenberg") in the
   rail, `/root/probe_silent` in the phase bar and `wait_agent` in the Inbox.
7. A Claude background launch row stays on "pending · 0ms · 0 tokens" with an
   empty type badge after the child finishes. Antigravity rows say "spawned"
   until expanded.

## Decisions

- **Children stay parent-scoped.** They accept no input and already open in the
  regular read-only session shell. They do not become YA sessions.
- **One status authority.** `ProviderChildSessionSummary` gains an optional
  `status`: `running`, `completed`, `failed` or `interrupted`. The live
  provider work record decides `running`. For an owned process, a known child
  absent from a record that reports subagent lifecycle is not running. The
  settled outcome comes from provider evidence and is omitted when unknown.
- **No new scans.** Collection and process reads must not open parent or child
  transcripts to compute status
  ([provider child sessions](../../topics/provider-child-sessions.md#freshness-and-resource-use)).
- **Compatibility.** The field is optional. When it is absent (older server, or
  a provider without lifecycle evidence) the client keeps the three-minute
  inference. No capability is added and no new request is sent. The maintainer
  approved the field and this fallback on 2026-12-23.
- **One name.** Prefer the launch description or task name, then a nickname,
  then the agent type. Codex uses the last segment of `agent_path`.
- **The transcript row links to the child.** The inline nested transcript is
  removed with its client data path. The maintainer approved this on
  2026-12-23.
- **A running Codex child retains its session.** This narrows the 2026-10-15
  decision, which stays in force for Codex background terminals.

## Steps

### 1 — Child status and names on the server

Shared field and one derivation module; every projection of provider children
(`processes`, session detail, metadata, collections) uses it. Correct the
Claude and Codex child-page status, exclude the inherited parent prefix from a
forked Codex child's transcript and status, and return a title for Codex child
detail. Codex names follow the decision above in summaries, work items and
`wait_agent` waits. Fixtures come from the native record shapes above.

### 2 — Running Codex children retain their session

Report `retained: true` while a subagent thread is running, release it on
completion, interruption, thread close or app-server replacement, and keep
terminals non-retaining. Verify queued-message delivery, idle reaping, the
Inbox Background tier and v0 state at each transition.

### 3 — Composer rail, Inbox and outlines read one status

The rail, sidebar outline, session cards and Agents consume the status, with
the documented fallback. Update live as provider work changes, without new
polling or full process refetches. Work already listed in the rail is not
repeated by the phase bar above it; other waits still show there. Sequential
typing latency is measured with children changing state.

### 4 — One transcript launch row for every provider

One component replaces `TaskInline` and `SpawnAgentInline`: name, type, model
when known, status, duration and tokens when the provider reported them, and
Open. Status and name come from the child summary, joined by launch call or
child id. Codex rows never show encrypted text. Remove the inline nested
transcript, `AgentContentContext` and the client subagent content path when
nothing else uses them, keeping subagent frames out of the parent transcript.

### 5 — Real-session verification

Run a standalone profile from the integrated tree with real AAR-routed
sessions on all three providers, repeating both evidence runs plus: a failed
child, an interrupted parent, a page reload mid-run, and a server restart.
Compare every surface with provider evidence at each transition, on desktop
and phone. Update the topics, then retire this plan.

## Order and review

Steps 1 and 2 run in parallel; 3 and 4 follow step 1 and run in parallel; 5 is
last. Each implementation step is reviewed by a different model family before
it merges. A step is done when its topic contract, tests and full repository
checks pass and its review findings are resolved.
