# Client and server work continues after its consumers lose interest

Items 1–5 below are now implemented (items 4–5 on 2026-12-22; items 1–3 on
2026-12-24). This entry remains narrowed to the undecided server-side blame
cache-fill policy and any future view-only endpoints that still omit
`AbortSignal` propagation.

## Verified evidence

Updated 2026-12-24. Paths below are relative to `packages/`.

- `client/src/lib/connection/RelayProtocol.ts` releases a request's pending
  slot on `init.signal` abort. `client/src/api/{fileClient,gitClient,reviewClient}.ts`
  and `client/src/pages/{BlameView,ReviewSubmitModal}.tsx` now thread
  `AbortController` signals (while keeping the two-minute API deadline via
  `viewReadSignal.ts` and preserving stale-result guards).
- `server/src/routes/review-comments.ts` preview threads `c.req.raw.signal`
  through `server/src/review/relocateAnchors.ts`, file reads, and
  `server/src/git/gitExec.ts` (`runGit` terminates active child `git`
  processes on abort); review submission retains its server-owned lifetime.
- `server/src/lib/sourceVersionedSingleFlight.ts` supports per-waiter
  cancellation and an explicit `stop-on-last-waiter` policy.
  `server/src/routes/session-content-search.ts` registers `c.req.raw.signal` as
  waiter interest, combines the owner signal with the 30-second timeout,
  detaches departed callers immediately (`499`) without filtering/serialization,
  and bounds unfinished reads (64 slots) independently of detached request
  admission slots.
- Authenticated WebSocket tunnels pass a per-request signal to Hono.
  A supported client's explicit cancel or logical connection teardown aborts
  that signal. Preauth public shares retain their separate teardown controller.
  The installed Node HTTP adapter also aborts a materialized request's signal
  on premature connection close. Routes own propagation to the work they start.
- **Remaining open question:** server-side blame (`server/src/git/blame.ts`)
  still finishes in-flight requests to populate its 32 MiB cache; whether to
  keep cache-fill completion for immutable revisions and cancel mutable working-
  tree blame remains an explicit policy choice, and production savings from
  items 1–3 are not yet measured on live traffic.

## Choose the lifetime by the work

View-only reads and queued browser derivations should stop when superseded or
unmounted. Keep stale-result guards for completion races; cancelling a promise
alone does not interrupt synchronous parsing or already-running computation.
Check before expensive stages and yield between bounded CPU-work slices.

Shared work must survive one waiter leaving while another still needs it.
After the last waiter leaves, stop unless a named cache/background owner elects
to finish under bounded concurrency, time, and retention budgets. Cache fills
can be worthwhile: `server/src/git/blame.ts` already retains completed blame
results in a 32 MiB cache. Prefer retaining reusable results, such as an immutable
revision, when their expected reuse justifies the remaining cost. Record that
choice per operation; merely having a cache is not a reason to finish every
obsolete request. Preserve source-version validation on publication.

Accepted mutations and provider turns have a server-owned lifetime. Keep Git
fetch/pull/push and review submission out of view-triggered cancellation; closing
their UI is not a request to undo or interrupt them. Classify by semantics,
not HTTP method.

## Concrete implementation plan

All five items below are now implemented. Only the server-side blame
cache-fill policy choice (immutable revision vs. mutable working tree) and
production savings measurement remain open.

1. **Implemented: Cancel dismissed review previews.** `reviewApi.previewReview`
   accepts `signal` and `ReviewSubmitModal` aborts on dismiss/unmount/project
   change. `review-comments.ts` preview threads `c.req.raw.signal` through
   `relocateAnchors`, file reads, and `runGit`, stopping new anchors and
   terminating active `git` children while preserving review submission's
   server-owned lifetime (`review-preview-abort.test.ts`,
   `abandonedSourceReads.test.tsx`).
2. **Implemented: Cancel superseded file/blame consumers.** `fileApi.getFile`
   and `gitApi.getGitBlame` accept `signal`, and `BlameView` aborts on
   project/path/revision change and unmount while keeping stale-result guards
   and releasing `RelayProtocol` pending slots (`abandonedSourceReads.test.tsx`).
   Server blame's cache-fill policy remains a separate decision.
3. **Implemented: Stop unused content-search batches.**
   `SourceVersionedSingleFlight` tracks per-waiter signals with a
   `stop-on-last-waiter` policy (`sourceVersionedSingleFlight.test.ts`).
   `session-content-search.ts` combines waiter cancellation with the 30 s
   timeout, detaches departed callers (`499`), skips filtering/serialization,
   and bounds unfinished reads independently of detached request slots
   (`session-content-search-cancellation.test.ts`, `searchTyping.browser.test.ts`).
4. **Implemented for WS and relay teardown.** Closing an authenticated
   logical connection aborts its tunneled request signals and releases its
   buffered and streamed response readers. Requests on other logical
   connections keep their own signals, including when the transport is
   multiplexed.
5. **Implemented for individual relay requests.** Clients send
   `request_cancel` only after the same connection establishes support via
   `/api/version`. Cancellation affects the matching active request and leaves
   the socket usable. Late and repeated cancels are harmless. Older servers
   retain client-only abort before response headers. A relayed gallery test
   confirms cancellation removes a queued thumbnail before reading its original
   or starting a render.

For each item, report work avoided (anchors, subprocesses, batches, or client
derivations), not just absence of stale UI. Cancellation tests must fail when
the signal is dropped. Cache-retention tests should instead prove bounded
completion and later reuse. Search changes also need sequential typing under
concurrent results, with every keystroke acknowledged within 100 ms.

This applies the existing [resource ownership and bounded shared-work
contract](../topics/architecture-mandates.md). It was left open during the
transport fix because these callers need separate edits and verification,
not because they require a system-wide redesign.

Found 2026-09-15 while auditing abort propagation after fixing the relay
transport's dropped `signal`.
