# Client and server work continues after its consumers lose interest

Several views suppress stale results but still finish requests and computation
after navigation, dismissal, or a newer query. These are individually fixable.
Adopting Effect, or building an equivalent lifecycle framework, is not a
prerequisite: start with explicit owners, AbortSignals, and cleanup at the
existing boundaries. Shared computations and transport changes need additional
care only where a particular fix crosses those boundaries.

## Verified evidence

Route evidence checked 2026-09-16. Transport status updated 2026-12-22. Paths
below are relative to `packages/`.

- `client/src/lib/connection/RelayProtocol.ts` now releases a request's pending
  slot on `init.signal` abort. This fixes transport support, not every caller:
  `client/src/pages/BlameView.tsx` and
  `client/src/pages/ReviewSubmitModal.tsx` still use only a `cancelled` latch
  for their file/blame and review-preview reads.
- `client/src/api/sourceApiFetch.ts` **already accepts `RequestInit`**, including
  a signal. The missing plumbing is in endpoint wrappers such as
  `fileApi.getFile`, `gitApi.getGitBlame`, and `reviewApi.previewReview` in
  `client/src/api/{fileClient,gitClient,reviewClient}.ts`.
- `client/src/components/session-search/ContentSearchScan.ts` is an existing
  example of cancelling both acquisition and browser work: it checks the signal
  between bounded refinement slices and makes `waitForCapacity` abortable.
- `server/src/routes/review-comments.ts` preview calls
  `server/src/review/relocateAnchors.ts`, whose workers (up to eight) read files
  and spawn line-blame commands until all anchors finish. Neither accepts a
  signal. `server/src/git/gitExec.ts` also lacks a signal option. Preview is
  read-only despite using POST; submission separately reuses relocation.
- `server/src/routes/session-content-search.ts` admits four requests and joins
  reads through `server/src/lib/sourceVersionedSingleFlight.ts`. The reader
  gets a 30-second timeout, not caller cancellation. This instance retains
  **no completed batches** (`shouldRetain: () => false`); an abandoned request
  occupies admission capacity until it finishes. The shared utility has no
  waiter-interest tracking.
- Authenticated WebSocket tunnels now pass a per-request signal to Hono.
  A supported client's explicit cancel or logical connection teardown aborts
  that signal. Preauth public shares retain their separate teardown controller.
  The installed Node HTTP adapter also aborts a materialized request's signal
  on premature connection close. Routes own propagation to the work they start.

The cases above establish missing cancellation; their actual savings still
need measurement.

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

Items 1–3 remain open. Items 4–5 are implemented for tunneled HTTP requests,
including the media thumbnail route. The remaining route and shared-work
propagation is covered by items 1–3.

1. **Cancel dismissed review previews.** Add an optional signal to
   `reviewApi.previewReview`, pass it through the existing `fetchJSON`, and
   abort from `ReviewSubmitModal` cleanup. Thread the direct HTTP request signal
   through `relocateAnchors`, file reads, and `runGit`; stop taking new anchors
   after abort. Preserve abort errors through the current best-effort catches,
   and leave submission's server-owned call unchanged. Test dismissal through
   the real preview route: no subsequent anchors start, active child processes
   exit, and submission still completes when its client disconnects.
2. **Cancel superseded file/blame consumers.** Add optional signals to
   `fileApi.getFile` and `gitApi.getGitBlame`; have `BlameView` abort on
   project/path/revision change and unmount. Retain stale-result guards. Test
   rapid A→B navigation with delayed A: A's caller settles, relay pending state
   is released, and A cannot start further client derivation or replace B.
   Choose server blame's cache-fill policy separately; client cancellation is
   useful even when the server deliberately finishes reusable work.
3. **Stop unused content-search batches.** Extend the existing single-flight
   owner with per-waiter cancellation and an explicit last-waiter policy. Use
   stop-on-last-waiter for the unretained batch read. Register each request's
   `c.req.raw.signal` as waiter interest; combine the compute owner's signal
   with the existing timeout. Detach an aborted waiter promptly and skip its
   match filtering/serialization. Test two joiners, one leaving, both leaving,
   timeout, and a fresh arrival during cancellation. Preserve source-version
   fencing and bound live compute independently of detached request slots, so
   early slot release cannot admit unlimited still-stopping reads.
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
