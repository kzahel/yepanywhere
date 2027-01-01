# Media Rendering and Routing

> YA shows images, video, and file previews from many places in the UI. Every
> ordinary file/media surface must pull bytes *over the active connection* and
> display them from an object URL unless the transport declares its `/api` URLs
> addressable — never point an `<img>`/`<a>` straight at an `/api/...` URL
> without that check — or it silently 404s in relay mode. Separately, each file is served by the route
> that matches where it lives (in-project, allow-listed local path, uploaded
> attachment, or public share).

See also:
- [`active-content-security.md`](active-content-security.md) — why HTML, SVG,
  and other active files must remain source/download data or execute only in
  an isolated origin, regardless of which transport fetched their bytes.
- [`ui-architecture.md`](ui-architecture.md) — the render-boundary principle
  these surfaces are supposed to share instead of each re-solving fetching.
- [`rich-text-rendering.md`](rich-text-rendering.md) — how rendered Markdown/HTML
  produces the local-resource links that several of these surfaces consume.
- [`relative-filenames.md`](relative-filenames.md) — how the same paths are
  *displayed* (compacted to project-relative) across these surfaces.
- [`attachment-storage.md`](attachment-storage.md) — where uploaded attachments
  live and the allow-list behind `/api/local-image` and `/api/local-file`.
- [`session-media-handles.md`](session-media-handles.md) — materialized
  tool-result media and transcript media handles that are fetched lazily
  instead of retained as inline base64.
- [`relay-origin-and-share-gating.md`](relay-origin-and-share-gating.md) — why
  the relay origin has no API, and the public-share serving path.
- `docs/project/server-message-routing.md` — how relayed responses are
  framed, encrypted, and chunked on the wire.
- `docs/tactical/009-local-resource-link-routing.md` — the working log of the
  local-resource link/parser/modal build-out.

Topic: media-rendering-and-routing

## The connection rule (why media is different)

The client reaches the server two ways:

- **Direct** (`DirectConnection`) — localhost/LAN/Tailscale. The page origin
  *is* the YA server, so a plain `fetch("/api/...")` or `<img src="/api/...">`
  reaches it.
- **Relay** (`RelayProtocol` / `SecureConnection`) — the page is loaded from the
  hosted relay client (e.g. a static site), and the real server is on the far
  end of a WebSocket tunnel. **The page origin has no `/api` backend.** A native
  browser request to `/api/...` (an `<img src>`, an anchor navigation, a raw
  `fetch`) hits the static origin and 404s.

So in relay mode bytes can only arrive through the connection, over the tunnel.
The relay-safe pattern is therefore: **fetch the bytes as a `Blob` with
`connection.fetchBlob(path)`, wrap in `URL.createObjectURL`, render that object
URL.** Video and audio viewers first try a service-worker URL that
[streams ranges through the same connection](#relay-transfer-size). A `Blob` holds the whole file in the browser's Blob storage for as long
as anything references it, so a direct transport, whose
`capabilities.sameOriginUrls` says the browser can address `/api` URLs, should
hand the browser the URL instead and let it stream (the raw routes answer
`Range`, so players seek): `useRemoteImage`, downloads, the file viewer's
images, PDFs, audio, video and fonts, and `LocalMediaModal` and inline
transcript videos do. The viewer's URL carries the file's modification time
and size, so a reload after an edit refetches it. Local images in
`LocalMediaModal` and inline previews still fetch a `Blob` on every transport,
because SVG sizing and image actions read their bytes, as does any surface
whose media source supplies its own bytes. Helpers:

- `fetchMediaBlob` / `fetchLocalResourceBlob` (`components/LocalMediaModal.tsx`) —
  `transport.fetchBlob`, which returns the whole body as a `Blob` on every
  transport; a direct fetch reads it with `response.blob()`.
- `useFetchedImage` / `useRemoteImage` (`hooks/useRemoteImage.ts`) — the hook
  form, returns an object URL. Given a thumbnail request, `useRemoteImage`
  loads a [resized preview](#relayed-previews) over the relay.
- `RelayProtocol.fetchBlob` normalizes the `/api` prefix, so callers can pass
  either `/api/...` or `/...`.

The recurring bug is any surface that skips this and emits a bare API URL: it
works on the developer's own machine (direct mode) and 404s for everyone on a
phone through the relay. The base64 `data:` surfaces are immune (no network).

### Relay transfer size

On an encrypted (SRP) relay connection, a file or binary-media body streams:
`RelayProtocol.fetchStream` asks for it with `stream: true`, and the server
answers a successful body with `response_stream_start` (status, headers,
length when known), raw body chunks of at most 128 KiB, and
`response_stream_end`. The chunks are not base64 and the body has no size
limit.

- **Integrity.** Each chunk is its own encrypted envelope (format `0x06`)
  carrying the connection's outbound sequence number, so the client's replay
  check covers chunks and JSON messages alike. The client handles inbound
  messages strictly in arrival order.
- **Flow control.** The client reports body bytes its reader has consumed
  (`response_stream_ack`), and the server stays within 1 MiB of that report.
  Neither end buffers more than that window plus one read per stream. A slow
  reader slows the transfer. One stream stays under the relay's 2 MiB
  per-circuit queue, which closes an overflowing circuit; concurrent streams
  each have their own window, so many at once on a slow link can still
  approach it, though far less than whole single-message files did.
- **Deadline.** `RELAY_RESPONSE_STREAM_IDLE_TIMEOUT_MS` (120 s) replaces the
  single request deadline. It bounds a gap without progress, not the whole
  transfer. A server whose client stops consuming ends the stream with an
  error; a client that hears nothing fails the body and cancels.
- **Cancellation.** An authenticated WebSocket client sends `request_cancel`
  when its request signal aborts or its request deadline expires, including
  before response headers. Support comes from that socket's `/api/version`
  response. If support is unknown and the app has no version read in flight,
  the first request with a signal starts one background version probe for the
  socket. The caller can proceed while that probe is pending. Until support is
  established, the client releases its pending request locally and discards
  any late reply. The server aborts the matching request signal on that
  logical connection and stops reading its body. Unknown and repeated cancels
  have no effect. The same rule covers read-only POSTs. Accepted mutations
  and provider turns have a server-owned lifetime.
- After headers, an aborted signal or a cancelled body reader sends
  `response_stream_cancel` on any server that started the stream. A start
  arriving after the client gave up also gets a stream cancel. Browser streams
  drop queued body chunks when cancelled. Closing the logical connection
  aborts its active request signals and releases all its response readers.
  Each authenticated connection admits up to 256 active tunneled requests.
  Requests above the limit receive HTTP 503 through the tunnel.
- **Failure after the start.** The status has already been delivered, so a
  read failure arrives as `response_stream_end` with `error`, and the
  client's body read rejects with it.
- **What is not streamed.** Error statuses, JSON and text responses, plaintext
  direct WebSocket connections, and unauthenticated public-share reads keep
  the single `response` message.

The server lets interactive messages and JSON responses pass queued media
chunks. It sequences encrypted frames in send order and sends each stream's
end marker after that stream's last chunk. When the WebSocket has buffered
256 KiB or more, queued frames wait for capacity. Connection teardown
discards any frames that are still queued. When a response triggers
connection closure or deferred revocation, the server gives queued control
frames up to 750 ms to reach the socket before it proceeds.

Browser clients process authenticated envelopes in a dedicated Web Worker
when available and fall back to the same synchronous crypto when worker
startup or delivery fails. Decrypted frames are applied in arrival order,
and queued sends are scoped to the authenticated socket that accepted them.
A remote socket close lets already delivered frames finish processing before
pending requests are rejected. A local close or forced reconnect discards
that work immediately.

Native beta peers select `stream: "connection"` instead of `true`. This is a
coordinated native/server update without an echo negotiation or old-beta mode.
All such responses on one authenticated connection share a single 1 MiB body
window, with FIFO send admission so a large stream cannot repeatedly take
credit ahead of waiting small streams. Each of the eight native reader slots reserves one
64 KiB piece of progress space. A stream can borrow unused space beyond that
floor while preserving the other current/future slots' reservations; a lone
stream can send 576 KiB before an ACK. This avoids a one-chunk stop-and-wait
limit while leaving room for other readers when one is paused. A stream blocked
on these reservations leaves the connection FIFO head and wakes when credit
or producer lifecycle changes. Browser `true` requests retain the
per-response window above; their login, framing and stall deadlines are unchanged.

The shared window includes completed and cancelled tails until the client
acknowledges bytes actually consumed or received and discarded. Native
cancellation receives an end marker even though the file producer stops.
Up to 128 started/retained native stream records are allowed per connection,
plus the native reader slots' eight not-yet-started requests;
duplicate live/retained IDs are refused. Unknown late starts after a caller
abandons its response head acquire bounded discard-only records, never a new
consumer. A native reader's 120-second idle deadline cancels/discards its body;
a native server sender's wait deadline is 135 seconds without its own progress;
a completed server tail's receipt deadline is 135 seconds since completion or
its last advancing ACK. That margin allows native idle discard to settle first.
If receipt never arrives, the server closes that logical connection rather
than freeing credit for bytes that might remain in the relay. Source closure
releases waiters, receipt timers, retained records and producers. These are
body-byte bounds, not a claim about total process memory or non-body traffic.

Consumers:

- **Downloads** (`useSaveResourceDownload`) on a transport with `fetchStream`
  hand the streamed body to the service worker (`lib/streamedDownload.ts`,
  `public/sw.js`). The worker serves it at a one-time
  `__ya-download/<id>/<name>` URL that the page opens in a hidden frame,
  pulling each piece from the page only as the browser writes the last, so the
  file goes to disk without a page `Blob`. A page that no service worker
  controls, a worker that does not confirm the download within 5 s, or a
  browser that does not request the worker's URL within 60 s, falls back to
  collecting a `Blob`. Nothing has been read by then, so the same response
  supplies it. A failure after the worker confirms cancels the transfer and
  fails the download.
- **Video and audio viewers** (`LocalMediaModal`, the file viewer) play from a
  `__ya-media/<id>/<name>` URL (`lib/streamedMedia.ts`, `public/sw.js`). The
  worker passes each `Range` request of the player to the page, which relays
  it as its own stream and answers inline with the server's `206`, so playback
  starts, and a seek lands, without the bytes in between.
  - A range with an explicit start (`bytes=N-` or `bytes=N-M`) is cut to
    2 MiB. Players ask for open-ended ranges, and the short `206` makes them
    return for more only as they need it. Any other form, such as the suffix
    range `bytes=-N`, passes through at the length the player asked for.
  - A successful answer to a ranged `GET` that is not `206` means the server
    ignored the range. The page cancels that body unread and fails the
    request, because every further range would send the whole file again. The
    player's error then starts the `Blob` fallback below.
  - Each request is a separate stream. When the player drops one, as it does
    while scrubbing, the page cancels that relayed stream and no other.
  - One registration belongs to one open viewer. Closing the viewer, choosing
    another slide, or leaving the page releases it and cancels its streams;
    its URL then answers `404`. A page that returns from the back/forward
    cache registers its open viewer again, and playback starts over. The
    worker also drops a registration that the page has not renewed for 90 s.
  - The viewer loads the whole file into a `Blob` instead when no service
    worker controls the page, when the worker does not confirm the
    registration within 2 s, when the transport does not declare
    `streamedResponses` (native apps, plaintext connections), or when the
    player reports an error on the streamed URL. Only an error on that `Blob`
    is reported as unplayable.
  - This path is verified in Chromium only. WebKit, including Safari and
    installed iOS PWAs, has not been run against it.
- **`fetchBlob`** (images, PDFs, inline previews, and the fallback above) reads
  the same stream into its `Blob`, which removes the base64 copy and the size
  limit. The page holds the whole file while it is shown. Native apps whose
  shell streams response bodies declare `streamedBodies`: their viewers still
  load a `Blob`, but report its bytes and cancel it on close. Viewers pass
  `onProgress` and show received bytes, total and percentage
  (`lib/mediaDownloadProgress.ts`, `MediaDownloadProgress`). Inline video and
  audio previews still wait for the whole file with a plain loading label.
  Streaming PDFs, inline previews and native apps is a sketch:
  [relay streamed viewer media](../gaps/sketches/relay-streamed-viewer-media.md).
  A public share has [its own range reads](#media-in-public-shares), because
  its viewer has no authenticated stream.

Single-message responses keep their limits. A server that predates streaming
ignores `stream: true` and answers with one `response`, which the client
accepts in its place. A plaintext connection also gets one `response`. Such a
message must fit the 64 MiB transport reassembly limit and arrive within the
request deadline (`API_REQUEST_DEADLINE_MS`):

- A file or binary-media body larger than 64 MiB is refused with `413` before
  the server reads it (`RELAY_BINARY_RESPONSE_MAX_BYTES` in
  `routes/ws-relay-handlers.ts`), which also bounds what the server buffers.
- A `HEAD` has no body to limit. It is answered at any file size, and is the
  one relayed response that keeps its `Content-Length`.
- A smaller body whose encoded message still exceeds the limit fails with the
  same `413`. Base64 makes that roughly 48 MiB for incompressible bytes;
  encrypted connections that negotiate compression can carry larger
  compressible files.
- Either refusal fails only its own request. The relay connection, its other
  requests, and its live subscriptions continue; the error message tells the
  reader to open YA directly, and a download reports it in its error toast.

### Media In Public Shares

A share's media never uses `/api`. Every surface in a share reads through
`publicShareMediaSource` (`lib/publicShareMedia.ts`), which
`usePublicShareMediaSource` supplies to the media modal, inline previews and
link menus that have no source of their own. Which files a share serves, and
how a file crosses the relay in ranges, is in
[relay origin and share gating](relay-origin-and-share-gating.md#public-file-views).

- **Without a relay** the player and the download use the share's own URL.
- **Over a relay**, video and audio play through the service worker. The page
  reads the first range, which also surfaces a refusal, then gives the player a
  `__ya-page-media/<id>/<name>` URL (`lib/serviceWorkerMedia.ts`,
  `public/sw.js`). That path is separate from `__ya-media`, whose
  registrations need the authenticated transport.
  The worker turns each request into reads it asks the page for: one piece for
  an open-ended range, exactly the named bytes for a closed one, which Safari
  requires. It keeps no state, so a worker the browser stopped still answers
  the next seek, and the URL ends when the viewer closes or the page does. A
  page claims a read before it starts one; media that no open page claims
  within a second is a 404. The worker serves only `audio/*` and `video/*`,
  never a `+xml` or other suffixed type, which a browser could run as a page of
  the viewer's origin. Every answer carries `nosniff` and a sandboxing
  `Content-Security-Policy`, and a `Blob` of any other type is an
  `application/octet-stream`.
- **A download over a relay** streams the same ranges to disk as
  `__ya-download` does.
- **Without a controlling worker**, or with one too old to answer the page's
  greeting within 2 seconds, both collect the ranges into a `Blob` first. A
  player that fails on a worker URL is given such a `Blob` too, and only an
  error on that one is reported.

In a share, images start expanded and load near the viewport, a few at a time.
Video and audio start collapsed, because a transcript may link dozens of
recordings on someone's own machine: opening it reads none of them.

Interactive HTML artifacts have an explicit separate-origin delivery contract:
grant creation/revocation uses the active authenticated transport, while the
browser loads original HTML and neighboring assets directly from the configured
artifact host. See [interactive HTML artifacts](active-content-security.md#interactive-html-artifacts).
This exception does not permit embedding a raw YA API URL.

## Mutable path freshness

Filesystem paths are mutable coordinates, not content identities. Raw bytes
from `/api/local-image`, `/api/local-file`, and
`/api/projects/:id/files/raw` use `Cache-Control: private, no-cache` with a
weak stat validator (`ETag`) and `Last-Modified`. Every direct-client access
therefore reaches the server to revalidate the current file: unchanged bytes
may return `304 Not Modified`, while a changed size, mtime, or ctime returns the
new body. Each response opens the file once, derives its validator and length
from that descriptor, and streams that same descriptor, so a pathname
replacement cannot pair metadata for one file with bytes from another. The
localhost transport also requests `cache: "no-cache"` for these routes so an
older positive-TTL browser entry cannot hide the new policy after an upgrade.

The same three routes advertise `Accept-Ranges: bytes` and answer one
`bytes=` range with `206` (or `416` when it starts past the end), so a
URL-backed `<video>` or `<audio>` seeks without downloading the whole file.
Multiple ranges, malformed ranges, and an `If-Range` other than the current
`Last-Modified` date receive the whole file; the weak stat `ETag` never
satisfies `If-Range`. `createMutableFileResponse`
(`routes/mutable-file-cache.ts`) owns this for all three. Session media
handles (`/api/projects/:id/sessions/:sid/media/:mediaId`) select ranges the
same way, for preserved files and for bytes held in memory, and keep their own
`Cache-Control`.

Rendered `/api/local-file` Markdown documents are `private, no-store` rather
than stat-validated because their HTML also depends on the running renderer,
not only on source-file metadata. Relay fetches continue to request the source
server on every access; the relay protocol does not maintain a browser HTTP
cache. A cached [relayed preview](#relayed-previews) of a path is displayed
only after the server confirms its `ETag`. Opaque transient session-media handles remain `no-store`, while
content-addressed preserved media may remain explicitly immutable. An open
slideshow reuses the loaded bytes while it retains a slide. Closing the modal
releases that cache, so reopening a mutable path revalidates it.

## Where media appears in the UI

Each surface below is named by *what the user is looking at*, then the component
and the route it pulls from.

### Inline in the transcript

- **Image- and video-bearing tool results** — standalone and grouped `Read`,
  `ViewImage`, and provider-neutral media results use the same bordered
  `+ / −` toggle, link-styled filename, and muted media-type suffix as
  rendered Markdown. Dimensions, size, and path copy appear when available.
  The toggle controls the lazy inline preview, and the filename opens the
  full viewer. Rejected results show an unavailable reason and have no
  preview toggle. Materialized results keep their timeline rows and load:
  `/api/projects/:id/sessions/:sid/media/:mediaId`. Relay-safe. Legacy
  unmaterialized `Read` results retain their base64 renderer as a compatibility
  fallback. The same handle and row play Grok session `videos/*.mp4`
  tool results as `<video>` when the stored mime is `video/mp4`.
- **`Read` image result without inline bytes** — inline bytes are optional in
  the `Read` display contract, because a materialized result keeps its metadata
  and path and drops the provider's base64. `ReadRenderer` prefers inline bytes
  when present and otherwise reads the file back through `/api/local-image`,
  so the row shows the image instead of falling back to raw JSON. Requiring
  `base64` there was the reason a stripped result printed "Rich preview
  unavailable".
- **Images inside a grouped exploration** — `ExploredImageStrip`
  (`blocks/ExploredImageStrip.tsx`) lists the image reads a collapsed
  "Explored" group would otherwise show only by filename. It sits below the
  entry list rather than inside it, since that list is a short scrolling box.
  Its batch `+ / −` toggle takes its initial state from Expand Inline Media
  by Default. Each filename also has a separate, initially collapsed inline
  preview. The strip thumbnails and filenames open the session slideshow.
  A read whose bytes the server stored loads that copy
  through the session media route: it is the image the model saw, it is
  readable by anyone who may read the session, including a limited user, and
  it exists even when the path was a sandbox's private `/tmp`. Several reads
  of one path show one tile with the latest captured bytes. The slideshow
  retains individual read occurrences in transcript order. Reads without
  captured bytes use embedded bytes when available or `/api/local-image`
  by path.
- **Embedded media inside rendered Markdown/HTML** — an `![](...)` image or
  video that appears inline within an assistant/user message body.
  `useLocalMediaInlinePreviews` (`components/localMediaInlinePreviews.ts`)
  hydrates the `local-media-inline-preview` placeholders emitted by the server
  Markdown augment; it's wired from `blocks/TextBlock.tsx` and
  `renderers/blocks/TextRenderer.tsx`. Route: `/api/local-image`. Relay-safe.
  Within one mounted renderer and file version, repeated placeholders for the
  same path and media type share one in-flight or loaded blob and object URL.
  Replacing generated Markdown HTML, including glossary annotation, remounts
  those previews from the loaded entry without an empty or zero-height frame.
  Removing the last preview of an image, or changing the renderer source, tears
  the entry down and revokes its URL. This
  narrow renderer-lifetime reuse does not extend to modals, downloads, or
  other media surfaces.
- **Legacy path-backed ViewImage result** — a historical result without a
  media handle expands and opens through the same controls. It loads from
  `/api/local-image`. New live and durable results snapshot permitted paths
  into the session media store before rendering.
- **Explicit local media links in user prompts** — links such as
  `[Diagram](./diagram.png)` render with the same preview and open controls.
  The surrounding prompt retains its plain-text presentation and copy
  returns the original prompt.

### Modals opened by clicking a link

- **File viewer modal (tool-result filename links)** — click a filename in a
  text `Read` or an `Edit`/`Grep`/`Write` row and a modal opens showing the file: code with
  highlighting, a Markdown preview, or — for images — the picture in the modal
  body. `SessionFilePathLink` → `FilePathLink` → `FileViewer` (in
  `FileViewerModal`). Routes: `/api/projects/:id/files` (metadata) and
  `/files/raw` (bytes). Relay-safe **as of the `fetchRawFileBlob` fix**; before
  that the image `<img src>` used the raw URL directly and 404'd in relay mode.
  Authenticated rendered local-file links also converge here whenever an
  active session project exists, including allowed absolute files outside that
  project. App-data project attachments
  (`<data-dir>/projects/<key>/attachments/`) stay in that allow-set even when
  the uploads toggle is off. Public-share viewers use the share-scoped file
  route and only open attachments named in that share. The project supplies
  viewer/glossary context; the shared file-access allow-set remains the
  authorization boundary.
- **Local media modal (rendered-text media links)** — click an image, video, or
  audio link *inside* rendered Markdown/HTML and a modal shows it.
  `useLocalResourceClick` → `LocalMediaModal` → `/api/local-image`. Relay-safe.
  Audio (WAV, MP3, OGG/OGA/Opus, M4A, AAC, FLAC) is a third local media type
  alongside image and video: the link is labelled `(audio)`, its `+` expands
  an inline `<audio>` player, and the modal plays it. Like video, a direct
  transport hands the player the range-seekable server URL rather than a
  `Blob`, and a relay streams it where it can. The viewer's Download button
  saves the video or audio it plays. Images and videos in a session
  transcript open the [session slideshow](#session-slideshow-loading-and-caching);
  audio is never part of a slideshow. A share's modal follows
  [its own routes](#media-in-public-shares).
- **Image Read results and image attachments** — the filename in a grouped
  or standalone image `Read` result opens the same image viewer as an expanded
  preview. Grouped reads use the stored session media handle when present.
  Legacy inline bytes and the scoped local-image route cover reads without one.
  Image filenames retain image resource actions on right-click. An image
  attachment opens with fit, zoom, download, and image actions using the
  full-size cached upload or the applicable upload, local-file, or public-share
  route. Persisted session attachments can park and restore the viewer.
- **Local file modal (rendered-text file links without project context)** —
  click a non-media local file link on a surface with no active project; a modal
  renders text/JSON/log inline, PDFs from a blob URL, and an explicitly selected
  HTML/Markdown preview in a sandboxed iframe.
  `LocalFileModal` → `/api/local-file`. Relay-safe. HTML defaults to source;
  Markdown keeps its established preview default. The sandboxed modal is the
  only permitted HTML preview shape; open/new-tab actions must not escape it to
  an inline raw active response. See
  [`active-content-security.md`](active-content-security.md).

File-viewer modals own one same-URL browser-history entry: Back dismisses the
viewer without leaving the underlying session, while opening or React effect
replay must never traverse pre-modal history.

The project file metadata/content endpoint includes complete HTML documents
(`.html` and `.htm`) up to 200 MiB, including embedded assets. The ordinary
source/preview viewer can display them without enabling an artifact service;
the active-content delivery contract governs Preview, including managed
  first-party relay delivery when qualified. Source highlighting
uses at most the first 1 MiB and reports truncation independently of the complete
preview content. Other text files retain their 1 MiB inline limit and bounded
line-target windows. Above the HTML limit, metadata and the download remain
available. The document limit does not enlarge transport message limits;
particularly large relay responses remain subject to transport reassembly.

**Separate document and highlighting limits** (vs. applying the source-preview
limit to embedded assets): a self-contained paper must arrive intact for HTML
layout, while tokenizing its full asset payload adds work without helping source
inspection.

The visible file-viewer body is the document's normal scroll owner at every
supported width. When an input, textarea, select, or editable region does not
own focus, wheel/trackpad input and ordinary keyboard navigation scroll that
body at native browser speed. Selection and quote-reply handlers may observe
the document, but they must not retain hidden composer focus, consume
navigation keys, or turn a click in unselected viewer content into a composer
transfer.

An authenticated FileViewer modal can be parked without discarding loaded
content, presentation mode, scroll position, or quoteable source registration.
Its persistent session-level controller lets the user move between document and
live session without recovering the original transcript link. Presentation,
responsive allocation, and the alternative session-list drawer design live in
[`parked-file-viewer.md`](parked-file-viewer.md). Public-share viewers do not
offer parking because they have no authenticated session composer.

### DuckDB in the file viewer

Project file previews for `.duckdb` and `.ddb` databases show a searchable
catalog of base tables, estimated row counts, and column names and types.
With empty search the explorer lists every table, largest estimated row
count first, breaking ties by schema and table name. The desktop list
scrolls independently of the sample; each item includes its schema. The
selected table and its sample share the theme accent, and narrow viewers
use a table picker. Table names inherit the configured interface font.
Selecting a table reads up to five sample rows. Selecting a column and
submitting text searches that column for a case-insensitive literal
substring, including values beyond the initial sample. The preview returns
up to twelve columns including the searched column, with each displayed
value limited to 160 characters. The server runs the installed `duckdb`
CLI read-only in safe mode. Opening a database requests its catalog directly.
Appearance → DuckDB file previews is a default-on browser preference.
Turning it off skips the CLI query. Set `YEP_DUCKDB_PREVIEW=false` on the server to
disable it. Missing or incompatible tooling, locked databases, and catalogs
exceeding the time or output limit fall back to download. Public shares
retain their descriptor-bound file handling.

### PDFs in the file viewer

By default the file viewer frames a PDF for the browser's built-in viewer:
the raw file URL when the server origin is addressable, so the viewer reads
the response directly, otherwise a `blob:` URL of the relayed bytes.
Chromium refuses that viewer in some framings and when it is set to download
PDFs rather than open them, and substitutes a "This content is blocked" page.
`FileViewerEmbeddedMedia` treats a loaded frame that exposes no PDF document as
refused and shows the binary card plus an **Open in new tab** link. A new
tab has no framing ancestry, but a browser set to download PDFs downloads
there too.

**Draw PDFs with pdf.js** (Appearance, off by default) replaces the browser
viewer with pages drawn on canvases by pdf.js. YA does not bundle pdf.js:
`/api/pdfjs/<version>/` serves a pinned release that the server downloads on
first demand, verifies against the npm integrity hash before extracting, and
caches under `<data-dir>/pdfjs/<version>/` (`PdfjsAssetCache`;
the trust decision is in
[`active-content-security.md`](active-content-security.md)). The client
imports it only when a PDF is shown, from the same origin, so the app's
script policy is unchanged. The view is its own two-axis scroll area in the
same box as the frame it replaces. Pages are laid out at their own aspect
ratio when the document opens; a canvas is drawn while its page is within a
screen of view and released beyond that, so memory stays bounded on long
documents, and no canvas exceeds 16 megapixels. If pdf.js fails to load or
render, the browser viewer is tried next.

YA's viewport disables page-level pinch zoom app-wide, and that default
stays. The pdf.js view owns zoom instead (50–500%): a two-finger pinch,
ctrl+wheel (how trackpads report a pinch; a mouse notch is one 1.25× step),
or its −/percentage/+ buttons, where the percentage resets to fit-width.
A gesture previews with a transform about its focal point and redraws the
pages sharp at the new width when it settles, keeping the focal point in
place. pdf.js has no reflow, so a two-column paper on a phone is read by
zooming into a column.

Current pdf.js limits: it needs the same-origin server, so the relay client
and public shares keep the browser viewer; pages are images, with no text
selection, find, or links; and `LocalFileModal` still frames its PDFs
directly. These are tracked in `gaps/file-viewer-relay-pdf.md`.

### Resource actions and file presentation choice

Project-file links and rendered local-file links share one client context-menu
vocabulary even though their authorization routes remain distinct:

- Files with meaningful source and static preview representations use a
  touch-selectable **Open > Source / Preview** panel. Other files keep a direct
  **Open** action. This is an initial-presentation choice, not a different file
  permission or serving route.
- On a fine hover-capable pointer, hovering **Open** opens an adjacent flyout
  and highlights that branch. Click opens the same flyout. Coarse pointers and
  narrow viewports use the compact replacement panel with an explicit **Back**
  action, so hover is never the only route to the presentation choice.
- HTML defaults to a rendered Preview, a client-owned `srcdoc`
  document under an `allow-same-origin`-only iframe sandbox (scripts stay
  denied by both the sandbox and the CSP; see
  [active-content security](active-content-security.md)), no-referrer policy,
  and restrictive meta CSP. Markdown remains preview-first and may be opened as source. Both
  representations remain toggleable inside the project `FileViewer` through
  one **Raw source** icon button whose pressed state means the source is
  showing; the local-file modal takes its initial representation from the
  context menu in this first convergence step.
- The viewer does not watch the file, deliberately: a reader chooses when the
  view changes. A **Reload from disk** refresh button beside the mode toggles
  refetches the file in source and preview modes and remounts a running
  interactive frame on its existing grant so the document is fetched again.
  The loaded copy stays on screen until the fresh read arrives; a read that
  answers after the viewer has moved to another file, line range or view, or
  after a later reload, is discarded rather than shown under the new name.
  The session-opened artifact viewer and the session right pane carry the
  same reload among their window actions; the artifact origin serves from
  disk per request, so a remount is a fresh read and nothing refreshes
  without that click. In the right pane a running app's frame reloads the
  same way, labelled **Reload app** because nothing is read from disk.
  Hovering or focusing the button probes current metadata without reading
  content (`metadata=only`) and the tooltip reports whether the loaded copy
  is unchanged or was changed on disk at a given time; the icon takes the
  warning color when stale. Servers without `modifiedAt` in file metadata
  keep the plain tooltip.
- A file that cannot be loaded shows its error in the project `FileViewer`
  body beneath the normal header, so Back, close, minimize and **Reload from
  disk** stay reachable; an error never strands the right pane.
- **Find in this view.** The project `FileViewer`, the local-file modal, the
  session artifact viewer and artifact frames in the session right pane carry
  an isearch-style find field in their header. It searches only what that
  viewer shows: rendered source, text, Markdown or diff; the scriptless HTML
  preview, searched directly because it is same-origin; or a running artifact,
  through the shared find agent added by its artifact server or managed content
  worker. After the
  reader clicks or focuses inside the viewer's content, Ctrl/Cmd+F opens the
  field instead of the browser's page-wide find, which still owns every other
  part of the page; a proxied live app and PDFs keep the browser's own find.
  The idle field is shown only when the header has room for it on its first
  row; Ctrl+F shows it regardless. Matching is smart-case, lets any
  whitespace match any whitespace, and never spans two blocks. Enter or
  Ctrl+S steps forward, Shift+Enter or Ctrl+R back, and Escape clears the
  highlights and returns focus to the content. Matches are painted with the
  CSS Custom Highlight API, so the searched document is never modified. One
  engine, `packages/shared/src/find/documentFind.ts`, serves every host, and
  its matcher also marks the turn a transcript search lands on; the
  agent is generated from it (`pnpm find-agent:generate`, checked by a shared
  test).
- Authenticated ordinary file and artifact viewers offer
  [source editing](file-source-editing.md). HTML Edit mode selects producer-mapped
  original file locations; without mappings it edits HTML directly. Editing
  temporarily covers the session and sidebar, and saving leaves HTML at its
  pre-rebuild revision.
- When isolated artifact serving is enabled, the HTML preview offers an
  explicit square play toggle, **Run interactive preview**, beside the square
  Edit pencil in the viewer header. Both expose pressed state and real mode
  links: Shift-click or middle-click opens a new tab without changing the
  original viewer. Both static and interactive
  frames fill the file viewer's available document area beneath its controls;
  longer documents scroll inside the frame. The preview owns its internal
  toolbar/frame layout, so host placement styles must preserve that layout.
- The project `FileViewer` toolbar's **Open in new tab** action is a real link
  to the stable viewer route. Ordinary activation, middle-click, browser
  context-menu opening, and native modifier-click therefore keep their normal
  browser meanings instead of depending on a left-click handler.
- Copy actions are direct root-menu rows with a copy glyph and a full command
  label: **Copy project-relative path**, **Copy absolute file path**, **Copy
  file path** when the client cannot classify it more strongly, **Copy viewer
  link**, **Copy contents**, and, for files with a static preview, **Copy
  rendered contents**. **Copy contents** writes the authored source bytes as
  plain text. **Copy rendered contents** runs the existing static render path
  without navigating or mounting active content, then writes semantic
  `text/html` plus the same result's visible `text/plain`. Presentation-only
  attributes, scripts, stylesheet elements, and event handlers are absent from
  that clipboard HTML. Only available, non-duplicate coordinates appear;
  copying never requires entering a second panel.
- **Viewer link** means a stable YA application viewer route. A raw
  `/api/local-file` or project raw-file response is never presented as a
  viewer link. Relay and direct clients therefore use the same meaning rather
  than changing the label according to transport.
- **Download** is a direct root-menu action for every local-file and
  project-file link, saving the original bytes under the path basename;
  opening a viewer is not a prerequisite. On a direct transport, whose `/api`
  URLs the browser can address, the browser's own download receives the
  attachment URL and streams it to disk, so file size is bounded by the
  browser's download path rather than by an in-page buffer; a failure (file
  gone, outside the allow-set, connection lost) appears in the browser's
  download list and the page is not navigated. Over relay, and for public
  shares, the client fetches the bytes through the active source transport,
  and when they cannot be fetched nothing is saved and an error toast names
  the file and the reason. The project `FileViewer`'s download controls
  follow the same rule, and a viewer whose download fails keeps showing the
  file. Image menus' **Download** always saves fetched bytes with the same
  error toast.
- Public shares may expose their share-scoped viewer link and project-relative
  path, but the file action menu does not derive or copy the host's absolute
  project path.
- **Path segments.** In the authenticated project `FileViewer` header each
  folder of the displayed path is a link-colored segment, web-breadcrumb
  style; `/` separators are inert and muted, and the file name is plain text
  that still lists its own folder when clicked. A segment adds no space to the
  path, which wraps as before. Clicking a folder lists its direct children
  under the segment: folders first, then names, with size and age; the open
  file is marked, and **‹ ›** step to the previous or next file in that
  folder. `../` and folder rows move the list without leaving it; a relative
  path climbs no higher than the project root, which is listed under the
  project folder's name. Choosing a file shows it in the viewer's place,
  without the old file's line, range or diff target: the file page pushes a
  history entry, a session viewer's label and reload route follow the new
  file, and a viewer embedded in Source Control opens it in a nested viewer.
  Segments, the name and listing rows are real links, so a middle or modified
  click opens a new tab while a plain click acts in place. A file row links to
  its viewer page; a folder (segment, name, `../` or folder row) has no page
  of its own, so it links to the open file's page with `folder=<path>`, which
  lists that folder on arrival under its segment, else under the name.
  Right-click on a folder opens a folder menu headed by that folder's path:
  **Open** (its list), **Open in new tab** (that `folder=` page), **New
  session** (prefilled with the folder),
  **Copy project-relative path**, **Copy absolute folder path** and **Copy
  listing** (entry names, one per line). Source/Preview, viewer link, contents,
  public URL, download and GitHub link have no folder meaning and are absent;
  right-click on the name or a separator keeps the file menu. Listing uses
  `GET /api/projects/:id/files/list` (`file-folder-listing`): non-recursive,
  the file read's path resolution and symlink containment, at most 2000
  entries, host paths outside the project for the superuser only. Without the
  capability, or in a public share, the path is the old plain text and no
  listing or version request is made.

This convergence is client-only and uses existing fetch contracts. The server
still needs separate future work to provide a stable viewer route for an
arbitrary allow-listed file, resolve a rendered path to another scanned
project's owner, and broker relative preview assets across direct and relay
transports. Until those contracts exist, an outside-project local file has no
copyable Viewer link, and static preview assets are limited to data/blob
resources admitted by the client preview CSP.

Interactive artifact-domain links also expose **Download** beside **Open** in
their transcript context menu. The action requests the linked artifact entry
as an attachment from the isolated artifact origin, without first opening its
managed viewer, a modal, or a new tab.

Images use the same callback-driven resource menu without pretending that
every byte source is a file:

- Ordinary activation of an image link, name, thumbnail, or expanded preview
  opens the shared full image viewer. The adjacent `+ / -` control changes
  inline disclosure only; it is not a second copy or open gesture.
- Right-click on rendered Markdown/local-media links and hydrated pixels,
  normalized tool-result filenames and previews, legacy path-backed
  `ViewImage` and image `Read` results, compact-gallery thumbnails, project
  viewer images, and the full image viewer opens the same resource menu.
- **Open** is direct. **Open in new tab** follows it when the resource has its
  own app URL (a transcript file link's viewer page, a path folder's
  `folder=` page); a viewer's own menu omits it because its **Open** already
  opens a new tab. **Download** appears when the client has a byte source.
  **Copy image** and the available semantic-coordinate actions are direct
  root-menu rows: **Copy project-relative path**, **Copy absolute file path**,
  **Copy file path**, and **Copy viewer link**. An unavailable coordinate is
  omitted rather than disabled or inferred.
- Clipboard and download actions fetch through the active source transport.
  Copy image starts `ClipboardItem.write()` during the selecting gesture and
  supplies relay-delivered bytes as a pending PNG, so a slow relay round trip
  does not normally outlive browser user activation.
- A single normalized `ViewImage`, `ImageView`, or image `Read` result may use
  its unambiguous tool-input path as semantic source identity. Multi-image
  results and other image-producing tools do not inherit one guessed path.
- A semantic path inside the active project may derive the existing stable
  project `FileViewer` route and expose it as **Viewer link**. An allow-listed
  path outside that project still has no stable application viewer coordinate;
  its raw byte URL is not relabeled.
- JSONL-embedded data, opaque session-media handles, object URLs, and
  content-addressed preserved blobs are byte sources, not filesystem
  coordinates. Their menus still support Open, Download, and Copy image but
  do not manufacture path or viewer-link actions.
- Public shares may retain a safe project-relative coordinate and their
  share-scoped viewer URL. They never expose a host absolute path through an
  **Absolute file path** or fallback **File path** item.

Markdown image references remain compact prose while tool images remain
ordered activity rows with tool identity and status. Their disclosure control
uses the same compact, status-colored gutter `+`/`−` as Ran and other tool
rows. Each stored image owns its own expansion state; an unavailable image
does not show an expand control. Filename/suffix treatment, preview
border/background/containment, and full-screen viewer behavior remain aligned
with Markdown image references without flattening those two roles.

### Composer and new-session

- **Attachment chips** — image thumbnails on a sent user message, in the
  composer's pending-attachment row, and on the new-session form's pending
  files. `components/AttachmentChip.tsx` prefers a local object URL or the
  IndexedDB preview cache, including files just pasted or just uploaded, and
  does not fetch from the server while those bytes are already on the client.
  Only an upload still in flight is held in memory; once stored, an image lives
  under the cache's eviction budget alone, and its persisted path holds a
  blob-free pointer to the entry so a sent chip that knows only that path still
  resolves locally, including after a reload. Showing a cached chip records
  its access time without rewriting the stored image: the cache keeps blobs
  apart from the blob-free records it touches and evicts by, because
  Chromium writes a new file for every Blob in a put. Remote fallback is
  `useRemoteImage` →
  `/api/projects/:id/sessions/:sid/upload/:filename`. Over the relay the chip
  itself shows a [thumbnail](#relayed-previews) once it nears the viewport,
  and hovering or opening it loads the original. The project coordinate
  comes from logical session metadata because app-data project keys are
  intentionally irreversible. The session coordinate comes from the
  attachment path's physical directory, which remains stable when a
  provisional or forked session id differs from the viewed session. Legacy
  `.attachments` and central-upload paths retain path-based fallback routing
  when no current session context exists. Rendered from `MessageInput.tsx`,
  `ComposerTailRows.tsx`, `NewSessionForm.tsx`, and `blocks/UserPromptBlock.tsx`.
  Relay-safe.
- **Anchored full-size hover preview** — after a brief linger
  (`HOVER_PREVIEW_LINGER_MS = 450`), an image chip shows the full image
  anchored to the thumbnail, scaled to the remaining viewport with a small
  margin. Placement prefers below, then above, then left/right, and never
  creates page scrollbars or crops the image. It follows resize and scroll so
  it stays anchored to a thumbnail that moves under a resting pointer. Touch
  keeps the click-to-modal path; hover enlargement is a desktop affordance.
  Just-sent and still-pending chips reuse the local preview bytes rather than
  fetching. The remove control on every chip uses the localized
  `attachmentRemove` label.

### Read-only shares

- **Public-share transcript media** — live responses and newly captured frozen
  revisions carry the safe server-rendered Markdown augment, without private
  project-path discovery. The public client rewrites its semantic local-media
  links to share-scoped file routes before activation. Stored tool media with
  a transcript-visible source path uses that share's raw file route for its
  inline preview and full viewer. Recognized assets cover
  the supported image set (APNG, AVIF, BMP, GIF, ICO, JPEG, PNG, SVG, TIFF,
  and WebP) and video set (AVI, MKV, MOV, MP4, OGV, and WebM); authorization
  and served MIME types must remain aligned with Markdown recognition.
- **Public-share file viewer** — on a shared session page, clicking a file opens
  the same `FileViewer`, but backed by a share-scoped source
  (`publicShareFileViewerSource.ts`) that fetches `/public-api/shares/:secret/
  files/raw` through the relay+secret path. Relay-safe.

## Compact turn image galleries

Status: implemented.

When **Expand Inline Media by Default** is enabled, several tall images in one
assistant turn can consume the visible transcript and push the turn's
informative text above the viewport. A completed final response can then look
like an interrupted response on return: the visible tail is mostly screenshots,
while the actual completion text is offscreen.

Appearance exposes **Compact Multi-Image Galleries** beside **Expand Inline
Media by Default**. The gallery setting enables one gallery capability for
completed assistant turns with two or more eligible linked images. **Expand
Inline Media by Default** controls only its initial visibility: with inline
expansion enabled, the gallery starts open; otherwise the ordinary compact
image links remain and a small **+ Gallery** action follows the final eligible
link in source order. While open, that action remains visible as **− Gallery**.
Disabling the gallery setting removes that action and restores the existing
independent inline-preview behavior.

The gallery setting defaults on by explicit maintainer approval (graehl,
2026-07-29). This is a deliberate default-on exception under
[`vanilla-defaults.md`](vanilla-defaults.md): a gallery does not open unless the
user already requested automatic inline expansion, and the closed-state action
appears only where a turn has multiple images. It adds no provider behavior or
transcript content and avoids another global preference merely to govern that
one affordance.

The compact presentation is owned by the whole assistant turn, not by one text
block or the position of an image link within it. Eligible images are linked
images in rendered Markdown text items across that turn. Image-bearing
`ViewImage`, `Read`, and provider-neutral tool-result rows retain their own
independent media controls and are not gallery candidates. One eligible image
retains the existing inline presentation. With two or more eligible images and
the gallery setting enabled, every per-image `+` control opens the same turn
gallery centered on that image. While the gallery is open, all of those
controls become `−`; activating any one collapses the whole gallery. The
generic **+ Gallery** action opens it at the last featured image, or the first
source image when none has yet been featured, and becomes **− Gallery** while
open. With the gallery setting disabled, manual and automatic per-image
expansion retain their ordinary full inline presentation.

### Session slideshow, loading, and caching

Opening an image or video from a standalone tool result, explored group, turn
gallery, user attachment, or transcript Markdown starts the same slideshow. It
includes the images and videos in the loaded transcript in transcript order,
even when their rows are outside the visible render window. The slide list is
captured when the viewer opens. Clicking a transcript image or video while the
slideshow is parked opens the viewer at that item. The composer controller's
Restore action resumes the parked slide. A single item has no previous or next
controls. Audio opens its own player. So do uploaded video attachments and
videos in live content blocks, which the transcript catalog does not list.

Images and videos share the modal, its `MediaZoomStage` controls and its
parking. [`VideoViewer`](#video-viewer) supplies the playback bar. Parking the
viewer, or stepping to another slide, pauses the video. Until the next slide
is ready, an outgoing video stays as a still picture: its stream has ended and
its playback controls are disabled. Stepping back to it loads it again.

Media without a file path cannot be parked, so opening it replaces a parked
slideshow and removes its composer controller.

The previous and next controls wrap at the ends of the list, and arrow keys
advance from the requested position, including while a slide is still loading.
Arrow keys pressed in a menu, a radio group such as Fit/100%, or a form
control such as the seek slider do not change the slide. The bottom status shows that
position and the incoming filename while the outgoing image remains visible.
Image actions still apply to the displayed image. A failed slide leaves the
previous image and its actions available, identifies the failed filename,
and keeps navigation usable. While the first image of a viewer loads, the
viewer shows the thumbnail its preview left in the
[browser cache](#relayed-previews), if any, without sending a request for one.
Zoom, download, copy and the context menu wait for the original. If the
original fails, the viewer drops the thumbnail and shows only the error. **Jump to source** closes the viewer and scrolls
to the selected image's transcript row. Ordinary close returns focus to the
opening control. When a turn-gallery thumbnail opened the viewer, close
returns to a thumbnail in that gallery.

While the viewer is closed, streaming and composer updates do not rebuild a
session media catalog. Turn galleries and the slideshow share the same
per-item rendered Markdown references, and opening the slideshow does not
require the source rows to be mounted.

The modal retains up to 16 slides and 64 MiB of source blobs in a per-viewer
least-recently-used cache. A slide larger than the byte budget is displayable
while selected. After the active slide has loaded and decoded, its immediate
neighbors can prefetch and share the same request if selected during loading.
Only images are prefetched or retained. A video loads when its slide is
selected, and leaving the slide releases its stream or `Blob`.
Superseded requests are canceled where supported, and late responses cannot
replace the selected slide. Closing the modal releases its object URLs and
retires pending work.

### Proposed: galleries for adjacent image-producing activities

Status: proposal only; the implemented gallery still has the eligibility
boundary above.

Adjacent `ViewImage` actions and provider-neutral tool-result image rows should
eventually receive the same compact gallery and full-screen viewer treatment as
image links embedded in assistant text. This is not merely a matter of adding
their URLs to the turn-level image collector. A linked image is a reference
inside prose whose source position remains visible; a tool image is itself an
ordered activity row, with tool identity, status, disclosure state, and result
semantics that must not disappear when its preview moves into a gallery.

The proposed owner is therefore an outline-level image-activity group created
at the render-item/segment projection boundary:

- A contiguous run of completed image-bearing activities within one assistant
  turn forms one group when it contains at least two eligible images. One tool
  result may contribute several images. A single-image run keeps its ordinary
  row. Eligibility comes from normalized image media or an explicit
  `ViewImage` result, not filename or tool-name guessing.
- The group retains a source-ordered outline entry for every contributing
  activity and owns one gallery over their images. A non-image activity or
  prose boundary ends the run; the grouping must not pull separated actions
  together merely because they occurred in the same turn.
- Gallery packing may reorder thumbnails under the existing compact-layout
  rules, but it must never reorder the activity outline. Each thumbnail keeps a
  stable mapping to its source render item, tool/media identity, and original
  position. Captions and return-to-source navigation target that outline entry,
  while viewer previous/next order remains the original image order.
- Collapsing the gallery restores the source-ordered activity presentation and
  its normal media controls. Expanding it may relocate previews, but entering
  or leaving Conversation View must not erase user-selected disclosure state;
  keyed state restoration is sufficient and retaining the same mounted DOM
  instances is only a possible optimization.
- Conversation View treats the image-activity group as one activity-outline
  unit. Expanding that unit reveals both its ordered action entries and the
  related gallery rather than regenerating an unrelated collection of image
  rows.

This preserves the semantic trace while allowing the same compact visual
treatment for consecutive screenshot/view operations. The grouping and stable
image-to-action mapping need to land before broadening the gallery candidate
collector; scraping tool-result rows directly into the existing text-image
gallery would make ordering and disclosure behavior accidental.

The original image links remain at their original positions in the turn text.
Activating an image link opens that image directly in the full-screen viewer
with the complete turn gallery as navigation context. It does not change the
inline gallery's open or closed state. The gallery has one shared featured-item
caption rather than repeating captions below every thumbnail:

- On desktop, while the gallery is active, the pointer continuously features
  the nearest thumbnail across the browser viewport, including above or below
  the thumbnail rows and in their gaps. Opening the image viewer pauses this
  tracking so returning preserves the selected item. Keyboard focus features
  its item directly.
- In the horizontally swipeable phone row, the item nearest the row's center
  becomes featured as the user scrolls or drags.
- The original link label is the primary caption. The literal basename may
  appear as smaller, lower-emphasis secondary text when it differs and adds
  useful identity.
- Activating the featured caption scrolls back to and focuses that image's
  original link in the turn text.

Selecting a thumbnail also opens the full-screen image viewer at that image.
Navigation between the turn text and gallery therefore remains distinct from
full-size inspection.

The shared image viewer uses the useful viewport rather than the generic modal
preview ceiling. Selecting a thumbnail enters one maximized viewer state.
Activating the modal **×**, pressing Escape or an unmodified Backspace, or
using browser Back/back-swipe returns to the prior transcript/gallery state.
The header has no second text-labelled Close action. Clicking or tapping the
image stage never dismisses the viewer. Toolbar controls remain operable without
dismissing it. When a turn gallery supplies context, previous/next buttons and
the Left/Right arrow keys move through eligible images in original transcript
order and wrap at either end. The viewer shows the source-order position in
reserved space outside the image stage, even when compact packing visually
reorders the thumbnails.

In an authenticated session, a path-backed image viewer participates in the
shared managed-viewer state. Its header minimize control parks the same mounted
image and its fit/zoom position into the bottom composer controller; restore
does not reload or reconstruct it. Pathless media and public-share viewers do
not manufacture a file identity or parking control. An image opened from an
already managed file viewer parks that existing viewer rather than replacing
it, so closing or navigating Back from the image returns to the mounted parent.

The previous/next buttons and position are transient viewer chrome. They appear
briefly when the viewer opens. Fine-pointer movement over the image stage shows
both, and inactivity hides them so they do not obscure the image. Keyboard
Left/Right navigation reveals only the position; keyboard focus within the
previous/next controls keeps the full chrome visible. On touch screens, a tap
on the unzoomed or stationary image stage reveals the full chrome briefly
instead of closing the viewer. Touch movement used for pan or pinch does not
count as a tap.

The full-screen modal shell remains mounted and maximized throughout image
loading, decoding, navigation, and load failures; its geometry does not depend
on whether the image viewer child is currently ready. During gallery
navigation, the last decoded image, linked filename, and source-order position
remain visible until the requested replacement has decoded, then change
together. A superseded load must never replace a newer selection. If a
replacement fails, the current image stays visible with the error reported
over it rather than exposing or reflowing the transcript behind the modal.

Fit, 1:1, and stepped zoom are explicit inspection controls within that one
state, not further expansion levels. A 1:1 or otherwise zoomed image remains
scrollable and pannable instead of being clipped; trackpad pinch/wheel zoom
remains anchored near the pointer.

On touch screens, the gallery row retains its horizontal swipe behavior until
an image is selected. The selected image then owns a full-screen stage with
two-finger pinch zoom and one-finger pan, while closing it returns to the same
transcript/gallery position. The transient previous/next buttons remain
practical touch targets; tapping the stage reveals them and full-screen
horizontal swipe navigation is not required.

The viewer header exposes the basename as a link to the fetched full-resolution
image. When viewport width permits, Fit, 1:1, zoom, **Download**, minimize, and
the single **×** close action occupy that same title row. At phone width the
image controls move together to a second header row while minimize and close
remain beside the title. **Download** saves the fetched bytes under the
basename. The title link and Download both use the relay-safe object URL;
neither navigates the browser to a bare API route.

The compact-gallery goals, in priority order, are:

- Where the turn is short enough, keep all of its informative text and the
  gallery visible together. Long turns make that impossible, so this is a
  target rather than a guarantee.
- Give the gallery at most roughly one third of the transcript viewport while
  a useful compact preview is possible. It may use less height when that lets
  the turn text fit.
- Keep relative reduction reasonably even: one screenshot should not become
  illegible merely so another can remain close to its normal inline size.
- Choose among the viable row counts by maximizing the smallest thumbnail
  height, preferring fewer rows on a tie. Do not split a row when dividing the
  same vertical budget would only make its images smaller.
- A thumbnail's rendered height must never exceed its natural pixel height.
  Natural-size caps may leave unused space or produce ragged alignment; do not
  upscale an image merely to align it with its row or fill the gallery. The
  phone swipe presentation retains the same natural width and height ceilings;
  its target card width is not permission to enlarge a small image. A vector
  has no natural pixel height for this cap to read; see *Vector sources have no
  suggested size* below.
- Use the available vertical budget without treating complete content-width
  fill as a goal. Rows may have different heights.
- Present ordinary completed rows as justified image rows. The final or
  pathologically sparse row may remain ragged; dead horizontal space is
  acceptable rather than enlarging images solely to consume it. Roughly 100
  pixels of leftover row width is an initial tuning signal, not a persistent
  format constant.
- Preserve each image's stable filename/identity and full-size target, but do
  not preserve image occurrence order as a presentation constraint. The
  gallery may reorder a turn's automatically presented images to improve
  legibility and packing. Filename references in the prose remain in their
  original transcript order.

A deterministic greedy row fill with one-image lookahead is a plausible first
layout strategy. Small bounded exact searches are also acceptable, but the
observable contract is balanced, stable packing rather than a globally optimal
permutation. The same image dimensions and available space should produce the
same arrangement, and small resize changes should not cause gratuitous
reshuffling.

The gallery footer has a turn-level **Collapse gallery** action with an Escape
keyboard accelerator. The `−` beside every eligible source link and the
persistent **− Gallery** action collapse the same turn-level state. Collapsing
removes the reordered gallery and reinstates each image as the existing minimal
link and `+` affordance at that image reference's original inline position.
The generic action returns to **+ Gallery**. The transcript's original
text/image-reference order is therefore always recoverable even though gallery
packing may reorder thumbnails. Activating a specific `+` restores the same
deterministic gallery arrangement centered on that image; activating
**+ Gallery** restores it at the last featured image. There is no second
“collapse to expanded inline images” state.

### Phone presentation and deferred gesture

On phone, a single horizontally swipeable thumbnail row is a reasonable compact
presentation. It spends horizontal overflow instead of shrinking several
screenshots into nearly unreadable fixed columns. A partially visible next
thumbnail can disclose the swipe affordance. Selecting an image opens a
scrollable, pinch-zoomable full-screen view, and returning preserves the
transcript position.

A post-v1 interaction experiment may combine selection and enlargement in one
two-axis gesture: horizontal finger movement scrubs through the row, while
moving the same drag upward toward the top of the screen enlarges the currently
centered image. This is not required for the first gallery implementation. It
needs touch testing for accidental activation and conflict with ordinary
vertical transcript scrolling, plus a complete tap/full-screen path for users
who do not discover or cannot perform the gesture.

## Vector sources have no suggested size

Every sizing rule above assumes a raster: its pixel dimensions *are* its
suggested size, which is why a thumbnail never exceeds its natural height and
why the full-screen **Fit** shrinks but never enlarges. A vector has no pixel
grid, so those rules need an explicit vector case rather than an implicit
raster one.

An SVG carries a suggested size only when its root element declares absolute
`width` and `height`. Its `viewBox` declares vector-coordinate bounds and the
coordinate-to-viewport mapping; for CSS layout, a viewBox alone contributes an
aspect ratio but no suggested outer size. Likewise, `width="100%"` defers to
the container instead of declaring one. Both figure shapes are common:
matplotlib's `savefig(...)` emits declared point sizes, while mermaid, D3, and
hand-authored figures routinely ship viewBox-only.

The contract:

- **A declared size is honored.** A sized vector draws inline at its declared
  size, the same as a raster of those dimensions, and **Actual size** in the
  viewer means 1:1 against it. This is the only size channel: a Markdown image
  link carries no dimensions, and non-CommonMark extensions (`=600x400`,
  `?width=`) would break the same document read on GitHub or through pandoc.
- **An undeclared size is supplied by the container.** An unsized vector needs
  a definite width to resolve its ratio against; without one it collapses to
  zero and reads as a missing figure. Inline previews give it a bounded box
  (currently `min(100%, 640px)`) and let the ratio set the height. Sized
  vectors keep the ordinary shrink-to-fit frame so their declared size still
  decides.
- **The file-authored mapping and bounds remain authoritative.** The browser
  applies the SVG's `viewBox` and `preserveAspectRatio` inside the supplied or
  declared viewport. The default viewer may fit that viewport into available
  screen area, but does not crop, rewrite the viewBox, or recompute a tighter
  content box; deliberate whitespace and annotations remain in-frame.
- **Fit may enlarge a vector.** Filling the stage costs a vector nothing,
  whereas upscaling a raster shows interpolation rather than detail. The
  reported zoom percentage is relative to the declared size, or to the
  browser's ratio-derived default when there is none.

The failure mode is worth naming because it is invisible: a shrink-to-fit
ancestor gives an unsized vector an indefinite width, so the figure renders at
zero and the page looks like it simply has no image there. A `<button>` counts
as one — it sizes to its content even when set to `display: block` — so the
definite width has to be restated on the copy button that wraps the inline
preview, not only on the frame.

Sizing is all this section changes. Vectors continue to display through an
`<img>` fed by a relay-safe object URL, which is inert; nothing here permits
rendering an SVG as a top-level document or inlining its markup into the DOM.
See [active-content-security](active-content-security.md) — an SVG remains an
active document by that contract even where this one calls it an image.

Implemented in `lib/vectorImageSizing.ts` (classification),
`LocalMediaModal.module.css` (inline frame), and `MediaZoomStage.tsx` +
`MediaZoomStage.module.css` (viewer fit).

## Video viewer

`VideoViewer` shows a video in the same stage as `ImageViewer`
(`MediaZoomStage`): Fit, 100% and stepped zoom, two-finger pinch,
Ctrl/Cmd+wheel zoom anchored under the pointer, drag to pan while zoomed,
gallery arrows, Jump to source, and the status line. The media modal and the
file viewer use it. A file the browser cannot decode shows the binary card in
the file viewer and an error in the modal; Download works in both.

The video has no native controls, which would scale and pan with the picture.
A bar below the stage stays at normal size and holds play/pause, time, a seek
slider over the buffered ranges, mute, speed (1×, 1.5×, 2×, 0.5×), full screen,
and, where there is width and browser support, picture in picture. In a narrow
viewer the slider takes its own row. Full screen keeps the bar, except on
iPhone Safari, which can only show its native player full screen.

- A click or tap on the video toggles playback. The end of a pan does not,
  and neither does any touch that used two fingers, even if they never moved.
- Left and Right on the focused slider seek five seconds, or a tenth of a
  shorter video, and never change the slide.
- Parking the viewer pauses the video, and restoring it does not resume it.
  The same holds for the audio player in the modal and the file viewer.
- A stall during playback shows **Buffering…** over the stage.
- On a phone the toolbar wraps within its own header row, so no control leaves
  the screen.

`e2e/video-viewer.spec.ts` (client package) checks streaming, seeking, rapid
scrubbing, the `Blob` fallback, pinch zoom and stepping in Chromium.

While a tracked download runs, the status line of either viewer adds its bytes
and percentage. If nothing is displayed yet, the stage shows a progress bar,
indeterminate until the total size is known.

## Image thumbnails

Thumbnails are core server infrastructure. One `MediaThumbnailService` renders
and caches them for the image routes below and for the
[indexed media gallery](#indexed-media-gallery), whether or not the gallery is
enabled.

A GET with `?w=<pixels>` on one of these routes returns a WebP no wider than
the requested bucket (240, 360, 480 or 720 pixels), never enlarged:

| Route | Thumbnail identity | `Cache-Control` |
|-------|--------------------|-----------------|
| `/api/local-image`, `/api/sessions/:sid/local-image` | Physical path and file stat | `private, no-cache` |
| `/api/projects/:id/sessions/:sid/media/:mediaId` | Project, session and handle | `private, max-age=86400` if preserved, else `private, no-store` |
| `/api/projects/:id/sessions/:sid/upload/:filename` | Physical path and file stat | `private, no-cache` |

- **Marking.** A generated thumbnail carries `X-Yep-Thumbnail: 1`, which the
  relay forwards, and a strong `ETag`. A matching `If-None-Match` answers 304
  without rendering, even after the server evicted the thumbnail.
  `If-None-Match: *` waits for the thumbnail, since an image that falls back
  has none.
- **Fallback.** The route serves its ordinary original, without that header,
  for SVG, GIF, animated WebP and PNG, video and audio, images over 24 MiB,
  failed conversions, a full render queue, and an absent or malformed `w`.
  `rendezOriginal=1` is never resized. Servers that predate `?w=` ignore it,
  so clients send it without a capability check and read the header.
- **Authorization.** Each route authorizes the request exactly as it does for
  the original before looking for a thumbnail. The path allow-set, session
  scope, and active-content headers are unchanged. A tool-result handle's key
  includes its project and session, so another session's URL cannot reach it.
  An upload must resolve to its own place in the session's storage: a symlink
  below the data directory or project root returns 404, for the original too.
- **Lifetime.** The store must still hold a tool-result handle before its
  thumbnail is served, so an expired handle returns 404 even when the
  thumbnail is cached.

At most two thumbnails render at once. Up to 16 more wait in arrival order.
Requests for the same thumbnail share one render. A request that aborts while
waiting leaves the queue immediately, before its original is read. A render
continues while any request still wants it. Once every request has aborted, a
conversion that has not started is skipped and a finished one is not cached.

Finished thumbnails use a disk LRU under `<data-dir>/cache/media-thumbs/`,
with a default limit of 256 MiB. `YEP_MEDIA_THUMB_CACHE_MAX_BYTES` sets the
limit in bytes, with zero disabling disk retention. Cache hits do not wait for
cache writes, and a hit refreshes the file's modification time, which orders
the LRU after a restart, at most once an hour. Clearing the cache also keeps
renders admitted earlier, including queued ones, from being cached; their
requests still receive the thumbnail.

### Relayed previews

Over a transport without same-origin URLs, inline image previews request a
thumbnail instead of the original. Full-size views do not: the media modal,
the file viewer, Download, Copy image and the attachment hover preview always
load the original. Direct connections and public shares load previews as
before.

| Preview | `w` |
|---------|-----|
| Attachment chip, media gallery card | 360 |
| Explored image strip | 480 |
| Markdown image, tool-result image, `Read` image, path-backed image, turn gallery | 720 |

`lib/inlineThumbLoader.ts` owns the requests, for the media gallery as well:

- **Timing.** A preview loads once it comes within a screen of the viewport.
  It then stays loaded until it unmounts, because dropping it would move the
  text around it. Gallery cards have fixed frames and unload offscreen.
- **Concurrency.** Each source has at most four thumbnail reads in progress.
  A preview that unmounts leaves the queue or stops its download, including
  the body of a fallback original.
- **Browser cache.** `lib/mediaThumbCache.ts` keeps thumbnails for up to one
  day in one 64 MiB IndexedDB LRU, keyed by source, image and width.
  Access-time changes touch only metadata. Unavailable storage or quota
  failures fall back to the transport. Entries stored under an older key
  version are not displayed.
- **Originals are not cached.** A response counts as a thumbnail only when it
  carries `X-Yep-Thumbnail: 1`. `/api/media/:id/thumb` alone also accepts a
  strong `ETag`, because older servers do not mark its thumbnails. A fallback
  original, such as an SVG, is displayed with its ordinary sizing.
- **Freshness.** A cached tool-result thumbnail is shown without a request,
  since its URL names fixed bytes. A cached thumbnail of an upload or a path
  is revalidated with `If-None-Match` on every load, so a changed file shows
  its new content and a file the server now refuses shows an error.

A 720 pixel thumbnail covers the widest inline preview frame. An image the
layout sizes by its natural dimensions, as the turn gallery does, is therefore
at most 720 pixels wide over the relay.

## Indexed media gallery

The `media-gallery` server capability covers three authenticated routes.
`GET /api/media` returns newest media first with an opaque cursor. It supports
project and session scopes, image/video and source filters, substring search
over label, file path and session title, and optional deduplication by path or
inline content. Deduplication keeps the newest match within the caller's
authorized scope before pagination. Bytes and native transcript locations
stay out of the feed.

Session view grants and session ownership govern both list and item requests.
A path read follows the session's file-access scope and uses the resolved
file's image or video extension to determine its content type.
Managed attachments use their exact session's upload roots. Tool-result
handles use their existing store, with an indexed native byte range as the
fallback for supported inline formats. Disk originals support byte ranges.

Media Gallery is disabled by default. While disabled, all three routes
return HTTP 403 with `"Media gallery is disabled"`, and managed live messages
produce no gallery entries. The server setting `mediaGallery` can enable live
indexing for all managed providers, using their public session identities.
The list serves existing index entries with zero historical progress until
the operator chooses `backfill: "recent"`.

Recent backfill is demand-only. It considers sessions whose catalog update
time, or creation time when no update time is known, falls within the
configured window. The window defaults to 14 days and accepts 1–90 whole
days. It supports Claude, uncompressed Codex and Pi JSONL, Grok update logs,
and Antigravity's physical `transcript_full.jsonl` under the session's brain
directory. Antigravity history acquisition reads only that log. For a Codex
fork, backfill uses ancestor rollout paths already known to the server's
Codex index. A missing ancestor or insufficient budget for a Codex header
leaves that session pending while other eligible sources can still advance.

Backfilled Antigravity and Pi entries link to the same message IDs as their
session transcripts. Previously backfilled entries from the older projection
are rebuilt on demand within the configured backfill window.

The response counts eligible sessions in scope and how many have reached
the observed end of their source. Each pass runs up to eight batches, reads
up to 8 MiB of native transcript data, and checks its 200 ms time allowance
at batch and read boundaries. A subsequent list request continues from
the stored checkpoint. Disabling the gallery or turning backfill off
cancels the active pass. The gallery starts no startup scan or idle polling.

`GET /api/media/:id/thumb` returns a WebP image thumbnail or 204 for video by
default. When `mediaGallery.videoThumbnails` is opted in and `ffmpeg` is
detected on the server, video thumbnail requests extract a single bounded
frame (`-protocol_whitelist file`, `-threads 1`, 5 s timeout) and convert it
to WebP through the same disk cache; missing `ffmpeg` or extraction failures
return 204 rather than raw video bytes. Images follow the width buckets,
render queue, cache, marking and fallback rules of
[image thumbnails](#image-thumbnails). Thumbnail responses use a private
one-day cache with ETag revalidation. `GET /api/media/:id/content` serves the
original representation.

Media stored inline in a transcript is read and decoded only once its render
starts, or when it is served as the original. Its finished thumbnails, and
those of tool-result handles, are found by content hash or handle after
authorization, before the transcript or stored original is read. They can
therefore outlive the original in the cache, while `/content` returns 404.

Superuser maintenance routes `GET /api/media/status` (lazy `ffmpeg` detection
and index/thumbnail cache stats) and `DELETE /api/media/cache` (abort active
backfill and clear `media_index_items`, `media_index_checkpoints`, and
`<data-dir>/cache/media-thumbs/`) cover every thumbnail the server caches, not
only the gallery's. They remain reachable even while the gallery is disabled,
and refuse limited users with HTTP 403.

### Gallery views and browser thumbnails

Servers with the `media-gallery` capability show **Media** in the sidebar,
on project cards, in project-filtered Sessions, and in the session header
once `mediaGallery.enabled` is true
([Storage settings](storage-settings.md#media-gallery)).
The server-wide `/media` route adds a project filter. The
`/projects/:projectId/media` route and the session header restrict the gallery
to their respective scopes.
The session gallery uses the managed right pane when enabled, with a modal
when the pane is disabled. Direct and relay routes use the current source.
Clients hide these entry points on older servers and while the gallery is
disabled. Direct visits to a gallery route send no gallery request in either
state. They show an unavailable notice on older servers and a disabled notice
otherwise. The disabled notice links the superuser to Settings → Storage and
tells a limited user only that the gallery is off. Inline transcript media,
the shared viewer, and in-session slideshow do not depend on this setting.

Grid and List share a browser-local preference included in explicit browser
settings transfer. Both offer image and video filters, source filters for
attachments, tool outputs and Markdown links, and debounced text search.
Duplicate collapsing is on by default. **Load more** follows the active query's
cursor. An active index reports progress and offers manual refresh. The first
page can recheck up to three times while the tab is visible and connected.
Rechecks stop when browsing more pages, opening the viewer, changing filters,
or leaving the gallery.

Both layouts open the existing image/video viewer and link to the source
message using the session search jump when the index has a message ID.
Without a message ID, server and project galleries link to the session,
and the session gallery omits the jump. The viewer steps through loaded
filtered results and prefetches adjacent images using its slideshow cache.
Video playback loads on demand.

Image thumbnails load near the viewport through the source transport and share
the [relayed preview](#relayed-previews) queue and browser cache on every
transport. The gallery revokes thumbnail object URLs when their cards leave
the load window or unmount. Video cards show a play badge without issuing thumbnail requests.
An empty response (204) or a client error (4xx) leaves a placeholder for
the life of that card. A server error (5xx) can retry when the card re-enters
the load window.

The browser cache is not consulted for a gallery item until that item appears
in the authorized gallery feed.

## Which route serves the file (the "doors")

There are two routing systems and several serving routes. The serving route
determines the **permission model**, not just the URL.

Serving routes:

| Route | Access model | Source file |
|-------|--------------|-------------|
| `/api/local-image` | File-access allow-set (see below) | `routes/local-image.ts` |
| `/api/local-file` | Same allow-set (text/PDF/HTML/Markdown) | `routes/local-file.ts` |
| `/api/projects/:id/files` + `/files/raw` | Relative paths project-scoped; **absolute/`~` paths gated by the same file-access allow-set** | `routes/files.ts` |
| `/api/projects/:id/sessions/:sid/upload/:filename` | Files uploaded to that session | `routes/upload.ts` |
| `/api/projects/:id/sessions/:sid/media/:mediaId` | Authenticated session-scoped opaque tool-result handle | `routes/tool-result-media.ts` |
| `/public-api/shares/:secret/files/raw` | Share-scoped, capability-gated by secret | `routes/public-shares.ts` |

The authenticated project, local-file and local-media routes resolve a
leading `~/` against the server account's home, including on the
session-scoped local routes. The resulting path has the same file-access
checks as its absolute spelling. The project viewer reports
“Path is outside allowed folders” for host paths refused by the allow-set.
Copying a link that still carries `~/` copies that spelling as a file path.

**The file-access allow-set** is one effective list enforced by **both** doors
(media routes and the project-files route), shared via
`routes/local-resource-policy.ts` (drive-letter/symlink-safe). It is the union
of user-toggled sources — projects ∪ uploads ∪ temp ∪ home ∪ custom — held live
in `middleware/file-access.ts` and editable in Settings → Local Access → File
access. `ALLOWED_FILE_PATHS` (alias `ALLOWED_IMAGE_PATHS`) pins it from the
environment. Secure by default: out-of-project absolute paths are denied unless
their folder is in the set. See `docs/tactical/018-file-access-scoping.md`.

**Opening a path during project discovery.** Complete discovery can take
minutes after a restart. For a signed-in user's file, folder, image, preview,
edit and search:

- A path under a configured folder opens without reading projects.
- A path in a project YA already knows opens at once. Projects are read afresh
  for each path, so hiding one, excluding projects, or repointing a project's
  folder applies to the next open.
- YA waits for complete discovery only before refusing a path. The allowed
  folders are then read and the path resolved again, so what is judged and
  opened is what the path names after the wait.
- A malformed or missing path is reported as such without waiting.

Readers YA has not authenticated get no such shortcut: a link a public file
share follows out of its project, a published file address, and any artifact read
except a local link opened through YA's main listener wait for discovery. A
configured folder still opens without waiting. In code these take the policy's
`settled` form, which differs in three ways:

- **Only confirmed projects count.** It reads
  `ProjectScanner.listSettledProjects`, not `listProjects`. After a failed
  catalog refresh the latter still shows projects only the saved catalog names.
  The former drops every catalog project until this process has read the
  provider stores in full and no change since is unread. It reads again if a
  store changes meanwhile, but gives up after five passes, so steady writes can
  refuse a reader for a moment. It says when it had to drop them.
- **Containment is judged after the wait.** The artifact's folder, the published
  folder and a limited user's project are compared with what the path names then.
- **The admitted file is the one served.** The opened file must have the device
  and inode the policy checked, so a name repointed in between is not found.
  Documents read only for their links are held to the same rule. A
  [folder swapped during the check itself](../gaps/path-check-races-folder-swap.md)
  is not covered.

What a published page or shared document links to is remembered while its files
do not change. A walk refused a file while discovery could not vouch for every
project is not remembered, so the links work again as soon as discovery does.

No policy counts the home folder that is listed when no project is found:
reading it is its own setting.

Sharing a file by its project-relative path takes no such check: the signed-in
owner names the project, and the share is itself the grant, for reads confined
to that project's folder. Only an absolute path outside the named project is
looked up, among confirmed projects, to find the project that owns it.

Two client routing systems decide *which* surface a link opens:

- **Tool-result filename links** — `SessionFilePathLink` → `FilePathLink`. These
  always open the `FileViewer` against `/api/projects/:id/files`, regardless of
  whether the path is inside the project or an outside safe-dir path like
  `C:\tmp\...`. `getProjectViewerFilePath` only affects the *displayed* path, not
  the route.
- **Rendered-text links** — `useLocalResourceClick` parses each link into a
  `LocalResourceRef` (`local-media` | `local-file` | `project-raw-file`) using
  the shared `parseLocalResourceLink` (`packages/shared/src/local-resource.ts`).
  `normalizeResourceForProjectContext` sends *in-project* paths to the project
  `FileViewer`, and everything else to the `LocalMediaModal` / `LocalFileModal`
  (the allow-listed `/api/local-image` / `/api/local-file` doors).

The two routing systems still pick *different surfaces* for the same path, but
that no longer changes the **permission** outcome: both surfaces now resolve
against the same file-access allow-set. So a `C:\tmp` image that takes the
project-files route enforces the same allow-set as the media door would — the
historical "safe-dir image opened through the project files route" 404 is gone.

### Windows Markdown destinations

Agent-authored Markdown may use native drive paths such as
`D:\repo\.artifacts\capture.png`. CommonMark treats a backslash before
punctuation as an escape, so the Markdown lexer would otherwise turn
`repo\.artifacts` into the nonexistent `repo.artifacts` before YA can classify
the path.

The server Markdown boundary repairs this deterministically from the raw link,
image, or reference-definition token before rendering: any absolute
drive-letter destination (`A:` through `Z:`, case-insensitive) containing
backslashes is canonicalized to forward slashes. The original transcript text
is not rewritten. Code spans, code blocks, relative paths, URLs, and UNC paths
are not changed, and the resulting path still passes through the normal
project/file-access allow-set without fallback lookup or filesystem guessing.

## Known sharp edges

- **Bare API URLs in relay mode** — the canonical failure. Fixed in the
  `FileViewer` by giving the default source a `fetchRawFileBlob`; watch for it
  in any new surface.
- **In-project vs. out-of-project routing** — tool-result links always use the
  project files route; rendered-text links split by location. The two systems
  don't share the in/out-of-project decision. Their client action vocabulary
  now matches, but discovering that an outside path belongs to another scanned
  project remains a server-backed follow-up.
- **Stable viewer links for allow-listed local files** — the client does not
  call a raw `/api/local-file` URL a Viewer link. A real standalone viewer for
  those files requires a durable server/client coordinate that works across
  direct and relay connections.
- **Static preview assets** — unqualified scriptless previews still deny ambient
  network loads. Qualified first-party hosted Chrome uses the
  [managed relay viewer](active-content-security.md#managed-first-party-relay-previews)
  for bounded relative assets; other environments retain their fallback.
- **Both doors share one allow-set** — as of `docs/tactical/018`, the
  project-files route enforces the same file-access allow-set as the media
  doors for absolute/`~` paths (relative paths stay project-scoped). The set is
  secure-by-default, so absolute paths outside projects/uploads/temp are denied
  until the user adds the folder (Settings → File access) or sets
  `ALLOWED_FILE_PATHS`.
- **Context-specific media remains** — transcript tool results share inline
  media controls, and transcript images and videos share the session
  slideshow.
  Attachment chips, generated Markdown, and the project `FileViewer` keep
  their surface-specific presentation. Image actions converge through one
  capability-shaped client menu and shared clipboard/download operations.
  Further cross-surface byte reuse still belongs in a shared source adapter or
  the narrowest common rendering boundary.
- **Opaque media viewer links** — the authenticated session-media fetch route
  serves bytes, not a stable YA application viewer. Copying that raw route or
  a transient object URL as **Viewer link** would misstate its lifetime and
  relay behavior. A durable session-media viewer coordinate remains
  server-backed work.
- **Browser Blob budget** — Chrome keeps every live `Blob` in one
  browser-wide store shared by all tabs and extensions, in memory up to a
  budget and then in a disk-backed `blob_storage/` directory. On 2026-10-03 a
  direct tab's `fetch(...).blob()` of any body of about 17 MB or more rejected
  with `TypeError: Failed to fetch` within a second, while smaller reads and a
  streamed `getReader()` read of the same file succeeded and the same requests
  worked from another browser; restarting Chrome cleared it. YA's server and
  network were not involved. Revoking an object URL does not free a `Blob`
  that state, a cache, or a closure still references. If it recurs, record
  the `chrome://blob-internals` total and the failed request's `net::ERR_*`
  code (DevTools → Network) before restarting: a high total suggests
  retention, `ERR_OUT_OF_MEMORY` the memory budget, and
  `ERR_FILE_NOT_FOUND`/`ERR_FAILED` on a large body the disk-backed store.
  Flushing socket pools is not the remedy; fast errors beside successful
  reads to the same host are not connection-pool exhaustion. Closing a
  surface must release its Blobs: `e2e/blob-retention.spec.ts` (client
  package) opens the media modal, inline previews, and the file viewer
  repeatedly as a relayed client sees them, forces garbage collection, and
  requires the `chrome://blob-internals` total to return to its baseline.
  That page shows only the default browser context, so the check drives its
  own persistent profile.
- **Repeated client fetches** — an expanded preview, later modal, download, or
  copy action can independently fetch the same original. The full viewer reuses
  its already-loaded blob for its own actions, and relayed previews share a
  bounded [thumbnail cache](#relayed-previews), but originals have no
  cross-surface cache. Add one only with explicit lifetime,
  byte-budget, object-URL revocation, and source-runtime scoping.

## Interactive artifact relay verification

`packages/client/e2e/artifact-relay.spec.ts` starts a disposable YA app, relay,
hosted-client development server, and HTTPS artifact gateway. It exercises
real relay authentication and resume, the project file route, fonts, dynamic
modules, mocked data, menu/save controls, linked documents, and revocation.
The hosted development server must retain its remote entry when a route's
query string contains a filename; only the URL pathname identifies an asset.
It also checks that no direct grant API requests, YA cookies, Authorization
headers, or referrers reach artifact delivery, and that artifact code cannot
read YA DOM/storage. Desktop and phone frame dimensions are checked to catch
host CSS overriding the preview's internal layout.

Run with an isolated home so unrelated provider readers cannot inspect the
operator's history. Set `PLAYWRIGHT_BROWSERS_PATH` to the existing browser cache
before invoking the wrapper, since the temporary home has no installed browser:

```bash
pnpm --filter @yep-anywhere/client exec node ../../scripts/run-with-safe-home.js --temporary-home playwright test --config playwright.artifact-relay.config.ts
```

The HTTPS gateway requires OpenSSL; the test explicitly skips when it is
unavailable. Chromium on Linux is verified. WebKit, macOS, and Windows remain
unverified. This covers the hosted-client embedding path with local services;
it does not verify a particular published client build or external tunnel.
