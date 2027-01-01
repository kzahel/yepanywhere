# Stream the remaining relay viewer media instead of holding it in a Blob

Video and audio viewers in the web client and PWA now stream over the relay.
The service worker serves `__ya-media/<id>/<name>` inline and answers the
player's `Range` requests with relayed `206` responses, cut to 2 MiB each. A
dropped request cancels its relayed stream, and a `Blob` with byte progress
remains the fallback. The contract is in
[relay transfer size](../../topics/media-rendering-and-routing.md#relay-transfer-size).

These surfaces still collect the whole file into a `Blob` before showing it,
and hold all of it while it is open:

- **PDFs in the file viewer.** The browser's PDF viewer needs the response in a
  frame. `__ya-media` answers with a `sandbox; default-src 'none'` policy so
  that a direct navigation stays inert, and Chromium does not run its PDF
  viewer in a sandboxed document. A PDF route needs its own policy, and a check
  that the viewer issues `Range` requests to a worker URL.
- **Native mobile apps.** `NativeSourceTransport` sets `sameOriginUrls: false`
  and does not declare `streamedResponses`, so its viewers never register a
  worker URL. Viewer media needs a native scheme or intercept route, like the
  one for artifact previews, that maps each range to a relayed `GET`.
- **Inline transcript previews.** An expanded inline video or audio player
  loads the whole file with a plain loading label. It could register the same
  worker URL. A transcript can hold many players, so each needs a release when
  it collapses or unmounts.

Found 2026-10-03 while closing `gaps/chrome-client-blob-buffering.md`;
narrowed to viewer media on 2026-10-04 when streamed downloads landed;
narrowed on 2027-01-01 when web video and audio viewers began streaming.
