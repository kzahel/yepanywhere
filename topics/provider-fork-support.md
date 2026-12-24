# Provider fork-session support

> `forkSession` is YA's real transcript-fork primitive: make a new resumable
> session from a retained prefix of an existing one. Claude, Codex, and Pi
> implement it. This doc records the provider-specific mechanics and remaining
> constraints. It is the writable-primitive companion to
> [provider-session-tree](provider-session-tree.md), whose `canForkAtNode`
> resolves to "this provider implements `forkSession` anchored at a node."

Topic: provider-fork-support

Related topics:
[session-context-actions](session-context-actions.md) (fork-capability ground
truth and the per-turn fork decision),
[fork-from-turn](fork-from-turn.md) (the UI/jobs built on top of the
primitive),
[provider-session-tree](provider-session-tree.md) (the read-side tree model;
fork is its write side),
[session-ownership](session-ownership.md) (multi-writer hazard that bears on
file-copy forks),
[pi-provider](pi-provider.md),
[codex-api-provider](codex-api-provider.md),
[recaps](recaps.md) (fork-backed summary strategy that fails closed without a
fork primitive).

## The capability contract

There is no static `supportsForkSession` flag a provider sets. The capability
is *derived* purely from method presence:

- `routes/providers.ts:101` — `supportsForkSession: typeof
  provider.forkSession === "function"`.
- `Supervisor.supportsForkSession` (`Supervisor.ts:1919`) — same
  `typeof provider?.forkSession === "function"` test.

So enabling a provider means implementing the method; the flag flips on by
itself, and the fork endpoints (`routes/session-fork-routes.ts`,
`session-restart-routes.ts`, `session-retitle-routes.ts` and
`session-fork-summary-routes.ts`) unguard automatically. The interface
(`providers/types.ts:294`):

```ts
forkSession?: (options: {
  sessionId: string;       // source provider session id
  cwd: string;             // project working dir the session belongs to
  upToMessageId?: string;  // inclusive prefix slice; omit for full copy
  boundary?: ProviderForkBoundary; // typed server-resolved identity
  title?: string;          // title for the new session
  launchSettings?: EffectiveSessionLaunchSettingsValue; // resolved native launch choices
}) => Promise<{ sessionId: string; filePath?: string }>;
```

Contract obligations, not just the shape:

- **Immediate discovery.** After fork completion, direct detail and metadata
  reads can find the child without waiting for ordinary file discovery. Codex
  and Pi supply their durable file path internally; Supervisor registers a
  bounded, process-wide cache of the latest 1,024 fork paths before returning.
  Warm and newly constructed readers consult that cache independently of scan
  completion. They validate physical store containment and provider/session/
  project metadata before using a hint. Missing files still use ordinary
  discovery and can return not-found; a hint never supplies transcript data or
  fabricates a session. Claude retains its direct session-id filename lookup.
  Registration neither clears transcript caches nor adds polling, and paths
  are not added to the client/server fork response contract.
- **New, separately resumable session id.** The result is a top-level session
  YA can resume on its own — not a branch leaf inside the source file.
- **Provider-native retained prefix.** The kept transcript content must match
  the source so provider prompt-cache warmth survives the fork; provider-owned
  ids, parent links, and fork metadata may change only as required to make the
  new session self-consistent (the whole reason recaps and fork-after-summary
  use a real fork instead of a serialized replay — [recaps](recaps.md),
  [fork-from-turn](fork-from-turn.md)).
- **Inclusive slice.** `upToMessageId` keeps up to *and including* that id.
- **Typed intent path.** New server-owned turn intents pass a provider-specific
  message, turn, or entry boundary. `upToMessageId` remains only for legacy
  clients and internal callers. Browser display ids never substitute for a
  typed provider identity.
- **Same model, independent effort.** The first resumed turn uses the source
  session's model. An explicit selected model remains the launch identity; when
  the source selected `default`, YA pins the provider-reported model before
  persisting or resuming the fork. Fork-backed recap, retitle, and handoff
  helpers pass that model into their immediate generator turn. Effort is a
  separate setting and a helper may deliberately use a lower level. A fork
  request may carry an explicit `thinking` option, which becomes the fork's
  recorded launch settings ([mid-session effort change](mid-session-effort-change.md)
  § Fork launch settings). Without an override, thinking and effort inherit
  from the source along with its permission mode and service tier. Browser
  defaults do not replace those inherited settings on first send.
- **Never emulated when absent.** Absence means the capability does not exist;
  YA must not ship a fork-labeled button backed by replay/forgery on a provider
  that cannot truly fork (`session-context-actions.md` § Fork; `types.ts:291`).

## Launch settings inheritance

Clone, ordinary prefix forks, and legacy aside clones save a complete child
`effectiveLaunchSettings` snapshot before reporting success. Permissions,
model, thinking/effort and service tier inherit from the source's current
settled configuration, even when the transcript is cut at a historical turn.
Each explicit validated successor override wins. Null/provider-default choices
remain intentional defaults. The child has its own revision sequence; later
source or child changes are independent.

An owned source is sampled after preceding configuration changes and pending
snapshot writes settle, using standing permission policy and last applied
effort. A stopped source uses its durable snapshot. A pre-snapshot source uses
existing read-only launch recovery, YA requested-model metadata and conservative
server/provider fallbacks. Ambiguous legacy permission evidence never infers
Bypass. Clone does not activate or migrate the source, copy unsent browser
choices or grant a new host sandbox/Computer Control boundary. Existing operator
policy and provider/model capability restrictions still apply.

Summary, retitle and recap generators retain their deliberate native helper
policy/effort overrides. The final summary child carries the original source
snapshot captured for the generator, with any explicit target override; it
never adopts temporary helper settings or a later source edit.

A child snapshot-write failure fails creation acknowledgement. The native
transcript may already exist, so the error states that a child was created but
its settings could not be saved; diagnostics retain its actual identity. YA
keeps the source unchanged and does not delete independently usable children.
A retry can create another child.

The existing optional `session.effectiveLaunchSettings` response controls client
restoration. Older servers retain field-absence fallback; older clients that
submit defaults as explicit overrides can still replace saved choices. No new
browser request fields, capability or compatibility floor are introduced.
Implementation and verification: [clone-settings repair](../docs/tactical/140-clone-session-settings-inheritance.md).

## Reference implementation: Claude

`ClaudeProvider.forkSession` (`claude.ts:1325`) delegates to the agent SDK's
`forkSession(sessionId, { dir, upToMessageId, title })`. The SDK copies the
jsonl into a new session file, remaps UUIDs, preserves the parent chain, and
slices inclusively at `upToMessageId`. No provider runtime is spawned — it is a
pure durable-file operation. Forks drop undo/file-history snapshots. This is the
model the other providers should match: produce a self-consistent durable file
under a fresh id without needing a live agent process.

## Codex

**LANDED 2026-06-23.** `CodexProvider.forkSession` uses the native app-server
`thread/fork` RPC and returns the forked Codex thread id as YA's provider
session id. YA vendors the generated `ThreadFork*` and `ThreadReadResponse`
protocol types through
`scripts/update-codex-protocol.mjs`.

Current Codex stores a durable fork in paginated mode by writing canonical
child metadata and a `history_base` reference to the retained source prefix;
`excludeTurns` controls only RPC response hydration and does not restore the
legacy copied-file storage shape. YA therefore resolves that provider-owned
lineage for listing, detail reads, resume settings, turn-boundary resolution,
and later nested forks. It does not copy/materialize the inherited transcript
or force `thread/start` into legacy mode. See `codex-sessions.md` for the
bounded reader contract and `server-capabilities.md` for the independent-client
upgrade gate.

Codex models forks natively in its app-server protocol. The vendored v2
`Thread` type (`codex-protocol/generated/v2/Thread.ts`) carries:

- `sessionId` — "Session id shared by threads that belong to the same session
  tree" (Codex already models a session as a *tree of threads*);
- `forkedFromId` — "Source thread id when this thread was created by forking
  another thread";
- a docstring naming `thread/fork` as a real method (turns are populated on
  `thread/resume`, `thread/fork`, and `thread/read`).

Implementation:

1. For a full fork, YA calls `thread/fork` with the source `threadId`, `cwd`,
   and the inherited Codex approval/sandbox policy, model, service tier and
   effort configuration. The native response's
   `thread.id` becomes `{ sessionId }`.
2. For a new sliced fork, durable response normalization preserves Codex's
   `internal_chat_message_metadata_passthrough.turn_id` as non-enumerable,
   server-only metadata. The route resolves the completed human turn and passes
   `{ kind: "turn", provider: "codex", turnId }` to the adapter.
3. The adapter sends that id directly as inclusive
   `thread/fork.lastTurnId`. This is the stable boundary in the pinned Codex
   `0.145.0` protocol and requires neither `thread/read` nor rollback.
4. Legacy `{ upToMessageId }` requests keep the `thread/read` mapping from a
   message id to the turn that contains it, then fork through that turn with
   the same `lastTurnId`. An anchor in the last turn forks the whole thread
   without `lastTurnId`, so an in-progress final turn still copies. YA still
   rejects an item anchor inside a turn rather than silently retaining later
   items. Codex 0.156.1 removed `thread/rollback`, which this path used to
   call on the fork child; `lastTurnId` needs no such method.

The 2026-08-01 addressability repair deliberately preserves synthesized
`codex-N-<timestamp>` ids as renderer identities. They no longer cross the
provider control boundary. See the incident and verification record in
[`docs/tactical/075-session-fork-clone-unification.md`](../docs/tactical/075-session-fork-clone-unification.md).

Why not copy the rollout file like Claude does: `session-context-actions.md`
already flags Codex multi-writer behavior as open and calls a rollout-file copy
"plausible but unverified." A hand-copied file also misses the `sessionId` /
`forkedFromId` tree fields and risks schema drift on a format Codex owns.
The native method is the supported path.

**Constraint vs. Claude:** `thread/fork` needs a live app-server client, unlike
Claude's process-free file copy. The fork endpoint must therefore tolerate
spawning/holding an app-server connection — acceptable, since YA already manages
one per Codex session, but it is a behavioral difference from the
"durable-file-only" reference.

## Pi

**LANDED 2026-06-23.** `PiProvider.forkSession` creates a YA-authored Pi JSONL
session file and returns its new filename id. Pi v3 JSONL stores top-level
`id` + `parentId` on every entry; YA already reads this through
`PiSessionReader`.

Implementation:

1. Locate the source file with `PiSessionReader({ sessionsDir, projectPath:
   cwd }).getSessionFilePath(sessionId)`.
2. Build the source branch from the requested anchor (`upToMessageId`) or the
   active leaf (last appended entry) back to root.
3. Write a new Pi session file in the same project session directory, with a new
   session header/id, `parentSession` pointing at the source file, and the
   retained branch re-chained into one self-contained root-to-leaf path. Entry
   ids are preserved, matching Pi's own `createBranchedSession` behavior; only
   the new header and parent links change.
4. Return the new file's id as `{ sessionId }`.

A separate file is *better* than Pi's in-file branch here: the
provider-session-tree doc documents that two Pi runtimes sharing one file
accrete sibling branches (the external-writer hazard,
[session-ownership](session-ownership.md)). A YA fork that emits a distinct file
sidesteps that entirely rather than adding another in-file leaf.

## Relationship to the session-tree proposal

[provider-session-tree](provider-session-tree.md) is the **read** model:
`canReadTree` (enumerate nodes/parent links from durable storage without a
runtime), `canSwitchActivePath`, `canForkAtNode`. `forkSession` here is the
**write** primitive, and **readable tree ≠ forkable**:

- Claude: implements `forkSession` (write) but tree navigation is not
  first-class (read side is weaker).
- Pi: has the richest readable tree (native `id`/`parentId`, `/tree`) and now
  implements `forkSession` by writing a new top-level session file. Active-path
  switching/tree UI is still separate work.
- Codex: models a thread tree (`sessionId`/`forkedFromId`) and implements new
  both typed boundaries and legacy message anchors through native
  `thread/fork.lastTurnId`. Tree UI is still separate work.

The tree doc's `canForkAtNode` should be defined as "the provider implements
`forkSession` anchored at a tree node id" — i.e. it is satisfied exactly when
this doc's primitive exists and accepts a node-resolved `upToMessageId`. Keep
the two docs in sync: a provider gains `canForkAtNode` only after landing
`forkSession`.

## Summary of gaps

| Provider | Native primitive exists | Wired in YA | Blocking gap |
|----------|-------------------------|-------------|--------------|
| Claude   | yes (SDK `forkSession`) | **yes**     | — |
| Codex    | yes (`thread/fork`)     | **yes**     | slices remain whole-turn only |
| Pi       | yes (JSONL tree file)   | **yes**     | `/tree` UI / active-path switching remain separate |
