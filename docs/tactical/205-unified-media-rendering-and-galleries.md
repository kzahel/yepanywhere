# Unified Media Rendering, Slideshow UX, and Scoped Media Galleries

Topic: media-rendering-and-routing

Status: completed (2026-12-21). Durable behavior contracts migrated to
[`topics/media-rendering-and-routing.md`](../../topics/media-rendering-and-routing.md),
[`topics/provider-history-facts.md`](../../topics/provider-history-facts.md), and
[`topics/storage-settings.md`](../../topics/storage-settings.md).

Parent contracts:
- [`topics/media-rendering-and-routing.md`](../../topics/media-rendering-and-routing.md)
- [`topics/session-media-handles.md`](../../topics/session-media-handles.md)
- [`topics/provider-history-facts.md`](../../topics/provider-history-facts.md)
- [`topics/storage-settings.md`](../../topics/storage-settings.md)
- [`topics/project-directory-storage.md`](../../topics/project-directory-storage.md)
- [`topics/server-capabilities.md`](../../topics/server-capabilities.md)

## Goal

1. Eliminate divergent transcript image rendering and click-to-view behavior so
   every image/video reference uses one consistent inline presentation (`[+]
   Label (image)` with optional metadata slots) and opens the same full-featured
   viewer (`LocalMediaModal` + `ImageViewer`).
2. Make slideshow navigation crisp and responsive even over encrypted relay or
   busy server CPUs: keep the outgoing image visible while loading the next,
   show immediate target feedback and loading state in a bottom status bar,
   retain a bounded LRU object-URL cache, and prefetch adjacent slides.
3. Add a server-side incremental media index (`cache.sqlite`) and bounded
   `sharp` thumbnail cache (`<data-dir>/cache/media-thumbs/`) powering three
   scoped gallery views — **Server-wide (`/media`)**, **Project-wide**, and
   **Session-wide** — backed by a browser IndexedDB thumbnail cache and
   first-class filtering by media kind (`image` / `video`) and source
   (`attachment` / `tool_result` / `markdown_path`).

## Steps

### 1 — Slideshow loading status, LRU cache, adjacent prefetch, and modal unification

- Add a dedicated modal slide cache + prefetch helper beside
  `LocalMediaModal.tsx` (bounded entry + byte LRU, revoking evicted object URLs
  and cancelling in-flight fetches on navigation/close; prefetches `current + 1`
  and `current - 1` once the active slide settles).
- In `LocalMediaModal` / `ImageViewer`, keep the previous image mounted while
  the next slide loads, immediately reflect the requested slide index and
  filename in a bottom status bar (`2 / 8 · Loading filename…` with spinner),
  and keep arrow-key / button stepping responsive while a fetch is in flight.
- Route image clicks from `ExploredToolGroup` (`ReadInteractiveSummary` when
  `result.type === "image"`), legacy `ReadRenderer` `ImageFileResult`, and
  `AttachmentChip` to `LocalMediaModal` (`ImageViewer`) instead of
  `FileViewerModal` or a bare `<Modal>`.

### 2 — Unified inline media control and session-wide slideshow

- Extract a shared inline media control (`InlineMediaRef`) matching the
  bordered `[+] Label (image)` pattern with optional tool prefix, dimensions,
  copy-path action, and unavailable state, and adopt it across
  `ToolResultMediaRows`, `ExploredToolGroup` image `Read` rows, legacy
  `ReadRenderer` `ImageFileResult`, and `ViewImageRenderer` (aligned visually
  with Markdown `.local-media-link-group`).
- Provide a session-scoped `SessionMediaGalleryContext` collecting loaded
  transcript media in chronological order (user attachments, tool-result media,
  explored image reads, and Markdown local media) so clicking any image in a
  session transcript provides consistent prev/next navigation and a
  jump-to-source affordance.

### 3 — Server media index (`cache.sqlite`), `sharp` thumbnails, and `/api/media`

- Add `version: 2` schema step to `packages/server/src/storage/cache-sqlite.ts`
  for `media_index_items` and `media_index_checkpoints` (metadata and source
  locators only — never copying raw image/video bytes into SQLite or project
  directories).
- Implement an incremental `MediaIndexService` under `packages/server/src/media/`:
  - Extracts references for `markdown_path`, `tool_result`, and `attachment`
    items (`image` and `video`), recording `dedup_key`, dimensions, MIME,
    `session_id`, `project_id`, `provider`, `message_id`, `timestamp_ms`, and
    byte-offset `source_locator` for O(1) on-demand rematerialization of inline
    base64 tool results.
  - Reuses `sessions/transcript-append-source.ts` + catalog `readChanges(since)`
    for Claude & Codex incremental indexing plus live managed-session capture;
    backfills lazily on demand when queried (no startup corpus scan, no
    per-session timers).
  - Enforces existing principal / session authorization on every query and
    content/thumbnail fetch.
- Implement `MediaThumbnailService` using the existing `sharp` dependency with
  a bounded disk LRU under `<data-dir>/cache/media-thumbs/` (graceful fallback
  to original bytes on unsupported formats or `sharp` failure) and
  `Cache-Control: private, max-age=86400` + `ETag`.
- Expose `/api/media` (paginated list with `projectId`, `sessionId`,
  `mediaKind`, `sourceKind`, `search`, `dedup` filters + indexing status),
  `/api/media/:id/thumb`, and `/api/media/:id/content`.
- Register a new version-implied server capability (`mediaGallery`) in
  `packages/shared/src/capability-ids.ts` and the capability area registry.

### 4 — Browser IndexedDB thumbnail cache and scoped gallery views

- Add a bounded browser IndexedDB thumbnail cache (`mediaThumbCache.ts`,
  reusing the split metadata/blob store architecture from
  `attachmentPreviewCache.ts`) with bounded relay-safe fetch concurrency and
  `IntersectionObserver` lazy loading.
- Build a reusable `<MediaGalleryView />` supporting:
  - Grid (thumbnails) and List modes;
  - Filters for media kind (`All` / `Images` / `Videos`), source kind
    (`All` / `Attachments` / `Tool outputs` / `Markdown links`), project
    (server-wide scope), search, and duplicate-path collapsing;
  - Clicking any item opens `LocalMediaModal` with prev/next over the active
    filtered gallery plus a "Jump to message in session" action.
- Wire `<MediaGalleryView />` into all three scopes (capability-gated for older
  servers):
  1. Server-wide `/media` page in `Sidebar.tsx`;
  2. Project-wide gallery view from the Project surface;
  3. Session-wide gallery view accessible from the Session header (using the
     Session Right Pane when enabled, or a modal otherwise).

### 5 — Documentation, contracts, and end-to-end verification

- Update `topics/media-rendering-and-routing.md` and
  `topics/provider-history-facts.md` with the durable contracts and consumer
  inventory entry.
- Run `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm css:check`,
  `pnpm css:classes`, `pnpm css:hooks`, `pnpm test`, and focused Playwright
  verification (including desktop and narrow/mobile captures).

## Follow-up: opt-in gallery (2026-12-21)

The indexed gallery is now opt-in. **Settings → Storage → Media gallery**
(`mediaGallery.enabled`, default off) gates live indexing, all three
`/api/media` routes (403 while disabled), and every client entry point: the
sidebar, project cards, project-filtered Sessions, and the session header.
Direct gallery visits show a disabled notice and send no gallery request.
Historical backfill is a separate choice. `"off"` is the default; `"recent"`
covers a 1–90 day window, 14 by default. Each demand-driven pass is bounded
to eight batches, 8 MiB of native reads, and a 200 ms allowance. Recent
backfill reaches parity for Antigravity (`transcript_full.jsonl`) and Pi
JSONL alongside Claude, Codex, and Grok, using provider-native message IDs.
Inline media, the shared viewer, and in-session slideshow stay always on.
**Settings → Storage → Media gallery** also includes a **Clear media cache**
action (`DELETE /api/media/cache` + browser IndexedDB clear, available even
when the gallery is off, without touching attachments or preserved tool-result
images) and an opt-in **Video preview thumbnails** switch
(`mediaGallery.videoThumbnails`, default off, gated on lazy `ffmpeg` detection
via `GET /api/media/status`) that extracts bounded single-frame WebP posters
for indexed videos.
Contracts:
[`topics/storage-settings.md`](../../topics/storage-settings.md#media-gallery)
and
[`topics/media-rendering-and-routing.md`](../../topics/media-rendering-and-routing.md#indexed-media-gallery).
