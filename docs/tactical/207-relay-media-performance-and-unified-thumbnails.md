# Relay Media Performance, Unified Thumbnail Service, and Transport Hygiene

Topic: media-rendering-and-routing

Status: Steps 1–4 completed (2026-12-22); Step 5 (Service Worker virtual media
URLs) deferred for discussion and review now that Steps 1–4 have landed. Durable
contracts live in [`topics/media-rendering-and-routing.md`](../../topics/media-rendering-and-routing.md),
[`topics/storage-settings.md`](../../topics/storage-settings.md), and
[`topics/session-media-handles.md`](../../topics/session-media-handles.md).

Parent contracts and related records:
- [`topics/media-rendering-and-routing.md`](../../topics/media-rendering-and-routing.md)
- [`topics/storage-settings.md`](../../topics/storage-settings.md)
- [`topics/session-media-handles.md`](../../topics/session-media-handles.md)
- [`topics/server-capabilities.md`](../../topics/server-capabilities.md)
- [`gaps/abandoned-work-outlives-the-client-that-wanted-it.md`](../../gaps/abandoned-work-outlives-the-client-that-wanted-it.md)
- [`gaps/sketches/relay-streamed-viewer-media.md`](../../gaps/sketches/relay-streamed-viewer-media.md)
- [`docs/tactical/205-unified-media-rendering-and-galleries.md`](205-unified-media-rendering-and-galleries.md)

## Goal (North Star)

Make relayed images and media feel indistinguishable from direct local access:

1. **Thumbnails by default for previews; full originals on demand.** Never send
   multi-megabyte full-resolution images for grid cards, inline transcript
   previews, or attachment chips. Load full resolution only when the user opens
   the full-screen viewer, downloads, or copies the image — keeping the cached
   thumbnail visible while the full image loads.
2. **Always-on core thumbnail service, optional gallery indexing.** Consolidate
   server-side thumbnail generation and bounded LRU caching in
   `MediaThumbnailService` as always-on core server infrastructure, decoupled
   from optional gallery capabilities (`mediaGallery.enabled` live indexing,
   `backfill: "recent"`, and `videoThumbnails`).
3. **Consolidated, non-polluted caching.** Keep one bounded server thumbnail
   cache (`<data-dir>/cache/media-thumbs/`, 256 MiB LRU) and one consolidated
   client IndexedDB thumbnail cache (`mediaThumbCache`, keyed by `sourceKey`
   and route/variant, never storing unresized fallback originals) rather than
   proliferating separate caches across surfaces. Retain
   `attachmentPreviewCache` only for local just-uploaded composer previews and
   `mediaSlideCache` for the open modal's short-lived full-image LRU.
4. **Cancel abandoned work promptly.** Scrolling past media cards or switching
   sessions cancels queued thumbnail renders and stops in-flight server reads
   over the relay.
5. **Keep the UI and control plane responsive under bulk media load.** Move
   client NaCl encryption/decryption off the browser main thread into a Web
   Worker, and prioritize interactive control/JSON/event frames ahead of bulk
   response chunks on the single encrypted relay WebSocket (avoiding extra
   parallel relay sockets and waiting-pool churn).
6. **Progressive Service Worker posture (Step 5, deferred).** Treat the Service
   Worker as a progressive baseline when available (never crashing or breaking
   media when unavailable in private browsing, first load before claim, or
   native WebViews). Revisit SW virtual media streaming after Steps 1–4 land.

## Why Not 6 Parallel Relay Connections

YA's encrypted WebSocket already multiplexes concurrent HTTP requests
(`void handleRequest(...)` in `ws-relay-handlers.ts`) and streams binary
responses in 128 KiB raw chunks with a 1 MiB sliding window. Opening 6 parallel
relay sockets per tab would exhaust `RelayClientService`'s waiting pool
(`MAX_WAITING_POOL_SIZE = 4`) and relay mux limits (`5` circuits/socket, `6`
opens/min), multiply SRP handshakes, and fail to address the primary causes
(cold-cache fallback to full originals, unresized inline images, missing client
caching, and main-thread TweetNaCl). Fixing payload sizes, caching,
cancellation, Web Worker crypto, and server-side frame priority solves the real
bottlenecks on the existing single encrypted connection.

## Steps

### 1 — Fix the Media Page cold-load thumbnail cliff and cache hygiene

- **Bounded abortable render queue in `MediaThumbnailService`:** Replace the
  immediate `return undefined` when `rendering.size >= MAX_CONCURRENT_RENDERS`
  with a bounded FIFO wait queue (e.g., max 2 active `sharp` renders, bounded
  queue up to 16 waiters) that honors an `AbortSignal`. When a caller aborts
  while queued, remove it immediately without calling `readOriginal()` or
  `sharp`. Only fall back to the original image on unsupported formats
  (GIF/SVG), `sharp` failure, oversized inputs, or genuine queue saturation.
- **Check thumbnail cache before decoding inline JSONL media:** Add a cache
  lookup path in `MediaThumbnailService` so `serveMediaGalleryItem` checks
  `<data-dir>/cache/media-thumbs/` using the item's already-known inline
  `contentHash` (or `mediaId` / stat validator) *before* reading and
  base64-decoding inline transcript bytes via `readLocatedMedia`.
- **Non-serialized cache reads and throttled `utimes`:** Stop funneling
  read-only disk cache hits through the serialized `this.disk` mutation queue
  once initialized, and throttle `utimes` mtime refreshes (e.g., at most once
  per hour per entry) while preserving LRU eviction order.
- **Prevent cache pollution with unresized originals:** Tag generated WebP
  thumbnails with `X-Yep-Thumbnail: 1` (already forwarded by relay's `x-*`
  header allowlist). In `mediaGalleryClient.ts` / `useMediaThumb.ts`, do not
  write unresized fallback originals into the 64 MiB `mediaThumbCache`
  IndexedDB (with a safe size/WebP fallback heuristic for older servers without
  the header).
- **Contracts & tests:** Unit tests for queued concurrent renders, abort while
  queued, cache-hit-before-decode, and client fallback non-caching. Update
  `topics/media-rendering-and-routing.md`.

### 2 — Always-on `MediaThumbnailService` and unified thumbnails + caching for all inline images

- **Make `MediaThumbnailService` core server infrastructure:** Instantiate
  `MediaThumbnailService` as a top-level always-on server service (independent
  of `mediaGallery.enabled`) and pass it to the media gallery runtime AND the
  existing image serving routes:
  - `/api/local-image` and `/api/sessions/:sessionId/local-image`
  - `/api/projects/:projectId/sessions/:sessionId/media/:mediaId`
  - `/api/projects/:projectId/sessions/:sessionId/upload/:filename`
  Keep gallery indexing, backfill, and video thumbnails as optional
  capabilities/settings under **Settings → Storage**, while keeping
  `GET /api/media/status` and `DELETE /api/media/cache` working consistently
  across the unified thumbnail cache.
- **Additive `?w=` thumbnail support on image routes:** Extract a shared server
  helper (`packages/server/src/media/serveImageThumbnail.ts`) so image routes
  accept an optional `?w=` width query parameter (bucketed by
  `MediaThumbnailService`, returning WebP with `X-Yep-Thumbnail: 1`, and
  gracefully falling back to the original for SVG/GIF/non-image/failures).
  Because `?w=` is an additive query parameter, older servers safely ignore it
  and return the full image without breaking hosted-client compatibility.
- **Client inline previews use thumbnails + shared cache + lazy concurrency:**
  - Extend `mediaThumbCache` (same 64 MiB IndexedDB store, keyed by
    `sourceKey` + canonical cache key + width) to serve both Media Gallery and
    inline transcript/attachment image previews (`useRemoteImage` /
    `LocalImageThumbnail` / `TranscriptPathMediaRef` / `ReadRenderer` /
    `AttachmentChip` remote fallback).
  - Add bounded per-source concurrency and `IntersectionObserver` lazy loading
    for relayed inline previews.
  - Keep full-resolution fetches for `LocalMediaModal`, `FileViewer`,
    **Download**, **Copy image**, and full-size hover preview; show the
    already-cached thumbnail immediately in `LocalMediaModal` while the full
    original loads.
  - Preserve `e2e/blob-retention.spec.ts` guarantees (revoke object URLs on
    unmount/eviction; do not leak live Blobs in memory).
- **Contracts & tests:** Server route tests for `?w=` thumbnail generation and
  auth preservation, client cache/preview tests, and updated
  `topics/media-rendering-and-routing.md` and `topics/storage-settings.md`.

### 3 — Capability-gated relay request cancellation (`request_cancel`)

Closes item #5 of
[`gaps/abandoned-work-outlives-the-client-that-wanted-it.md`](../../gaps/abandoned-work-outlives-the-client-that-wanted-it.md)
for media and read routes:

- **Wire message & capability:** Add `RelayRequestCancel` (`{ type: "request_cancel", id }`)
  to `packages/shared/src/relay.ts` and allocate a version-implied server
  capability in `packages/shared/src/capability-ids.ts` (so hosted clients only
  send `request_cancel` to servers that advertise it; older servers keep
  existing client-only abort behavior).
- **Server per-request `AbortController`:** Add a small sibling module
  (`packages/server/src/routes/ws-relay-request-cancel.ts`, respecting
  `ws-relay-handlers.ts` source-file budget) tracking active in-flight
  `handleRequest` controllers per connection, passing `controller.signal` into
  `app.fetch(fetchRequest)`, aborting on `request_cancel` and on connection
  teardown, and making late/duplicate cancels harmless no-ops.
- **Client wiring:** When an `AbortSignal` fires in `RelayProtocol`
  (`fetchStreamOnce` or `fetchWithRedirects`), send `request_cancel` if the
  transport/server supports it (in addition to `response_stream_cancel` once a
  stream has started).
- **End-to-end cancellation into `MediaThumbnailService`:** Verify that
  cancelling a queued thumbnail request over relay aborts the server handler
  before `readOriginal()` / `sharp` executes.

### 4 — Offload client crypto to a Web Worker and prioritize control frames over bulk chunks

- **Client Web Worker for NaCl crypto:** Add a dedicated Web Worker + thin
  client bridge (`packages/client/src/lib/connection/cryptoWorker.ts` and
  `cryptoWorkerClient.ts`, respecting `SecureConnection.ts`'s source-file
  budget) that performs `tweetnacl` secretbox encrypt/decrypt (and binary
  envelope framing) off the main thread using transferable `ArrayBuffer`s.
  Gracefully fall back to synchronous main-thread `nacl-wrapper` when `Worker`
  is unavailable (Node/Vitest unit tests, restricted environments). Preserve
  strict inbound sequence ordering and zero wire-format changes.
- **Server relay frame priority queue:** Add a small sibling module
  (`packages/server/src/routes/ws-relay-priority-queue.ts`, respecting
  `ws-relay-handlers.ts`'s budget) that schedules outbound encrypted frames on
  a connection into two priority lanes:
  1. **Interactive / control lane** (JSON API responses, events, pongs,
     `response_stream_start`, `response_stream_end`, small thumbnails)
  2. **Bulk chunk lane** (`BinaryFormat.RESPONSE_CHUNK` 128 KiB pieces)
  Assign `nextOutboundSeq` at dequeue/emit time so sequence numbers stay
  strictly monotonic while interactive frames preempt queued bulk chunks when
  the socket is busy (`ws.bufferedAmount` backpressure or multi-chunk bursts).
- **Contracts & tests:** Unit tests for worker encrypt/decrypt parity, fallback
  when `Worker` is undefined, strict sequence ordering under interleaved
  control/bulk traffic, and priority preemption behavior.

### 5 — Service Worker virtual media URLs and `Range` streaming (Deferred — discuss after Steps 1–4)

- Extend `packages/client/public/sw.js` (building on `__ya-download` and
  [`gaps/sketches/relay-streamed-viewer-media.md`](../../gaps/sketches/relay-streamed-viewer-media.md))
  to serve virtual same-origin URLs backed by `CacheStorage` + pull-streamed
  `MessageChannel` transfers for progressive `<img>` decode and `Range`-seekable
  `<video>`/`<audio>`/PDFs over the relay, with transparent fallback to the
  Step 1–4 Blob/IndexedDB path whenever a Service Worker is unavailable.
- Scope, security isolation, and cache invalidation policy will be reviewed
  separately once Steps 1–4 are complete.

## Verification

Every step must pass in its own worktree before integration, and `main` must
pass after integrating the series:

- `pnpm lint`
- `pnpm format:check`
- `pnpm typecheck`
- `pnpm test` (plus targeted unit/integration tests for each slice)
- Focused browser checks for client media changes (including blob-retention
  and gallery specs where touched)
- `node scripts/check-no-agent-attribution.mjs --range origin/main..HEAD`
