# Shared transcript semantics

This directory owns the browser-free semantic compiler used by the existing web
adapter and the server's experimental condensed-conversation producer. Import
from the owning module through `@yep-anywhere/shared/transcript/<module>`.
These are internal package interfaces, not the experimental wire schema.

| Concern | Owner |
| --- | --- |
| Ordered stage orchestration | `compiler.ts` |
| Per-message/block interpretation and user-input classification | `messageProjection.ts` |
| Normalized structural input and record identity | `message.ts` |
| Internal semantic rows and their source relationships | `items.ts` |
| Agent results, command/task parsing and shell-output metadata | `agentResults.ts`, `commandTurn.ts`, `parseTaskNotification.ts`, `shellToolOutput.ts`, `taggedText.ts` |
| Compact boundaries, slash-command bodies, shell folding, setup | Corresponding modules in this directory |
| Which rows Conversation View folds, and tool identity, failure and commentary | `conversationSurface.ts`, `toolNames.ts`, `toolError.ts`, `toolCommentarySource.ts` |
| Command text and result measurements that labels quote | `bashCommand.ts`, `bashResult.ts`, `commandActivity.ts`, `pathBasename.ts`, `rawPatchPaths.ts`, `shellPollResult.ts`, `skillRead.ts`, `toolOutputCounts.ts` |
| Local app links in tool output | `localAppUrls.ts` |
| Whether two copies of a Codex call are the same call | `codexCallIdentity.ts` |
| Removing hidden bodies from a window, and the facts and marker left behind | `conversationBodyTrim.ts`, `toolBodyReduction.ts`, `trimFacts.ts`, `trimmedToolOutput.ts`, `trimmedBody.ts` |
| Workflow markers | `workflowTags.ts` |
| Typed projection augment inputs | `types.ts` |
| Confirmed path-link data decoding | `projectPathLinks.ts` |
| Web identity cache, diagnostics, DOM path linking and UI grouping | `packages/client/src/lib/` and its existing adapters |
| New bounded Conversation model | `packages/server/src/experimental/conversation-projection.ts` |
| Provider storage and normalization | Existing server provider/session modules |

Preserve the existing web semantics when changing this shared core. Do not add
React, browser globals, state stores, transport, timers, filesystem access or
server APIs here. Do not bring web reconciliation or renderer registration into
the compiler. Internal HTML augment fields remain data for the web adapter; the
experimental producer never serializes them.

Web production callers continue through `getCachedWebTranscriptProjection`.
The same-input cache stays web-owned and must account for every augment field.
Server projection and parity tooling call `compileTranscriptProjection` directly;
that full rebuild retains no facts between calls. The web adapter owns one
`createTranscriptProjectionCompiler` instance across snapshots and across its
activity and display projections. Creating that factory per call loses reuse.
It memoizes only intrinsic result decoding and shell-output facts, with weak
immutable Message/block/result keys and one tool-name variant per block. It
holds no message arrays, render rows or session-ID index. Source envelopes,
nested blocks and returned result payloads must remain immutable; a replacement
object invalidates decoding even when its ID or nested block is shared.

Pairing, order, live/approval/orphan status, augments and every fold still derive
from the full current window. A later result can finish an older background
command, and a rewind, compaction, prepend or replacement must match a fresh
full rebuild without mutating an older projection. The factory shares the same
compiler stages; it adds no provider-specific path or protocol contract. New semantic
stages belong in the narrowest owning module and run exactly once in
`compiler.ts`; do not create compatibility facades or a second web pipeline.

The source boundary test under the client now checks this shared directory and
still enforces the canonical web adapter. Existing compiler, cache, workflow,
shell and native/live parity tests exercise these same modules after extraction.
The optional unmatched-tool-result diagnostic lets a scoped server projection
report unavailable content without emitting one warning per view; the default
web diagnostic behavior remains intact.

`trimConversationBodies` must leave Conversation View unchanged. A label or fold
that starts reading a tool body needs that fact in `TrimmedToolOutput`, or its
input field in `LABEL_FIELDS`; `packages/client/test/conversationBodyTrim*.test.ts`
compares the real view of full and trimmed windows for every provider.
