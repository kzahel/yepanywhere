# Relayed media viewers show no download progress while buffering a Blob

When a transport cannot serve direct same-origin media URLs (relay and native
mobile), video, audio, and image viewers download the entire file into a `Blob`
before displaying it (`packages/client/src/lib/fetchMediaBlob.ts`,
`packages/client/src/hooks/useMediaSlideLoader.ts`,
`packages/client/src/hooks/useFileViewerRawObjectUrl.ts`). While that transfer
runs, users see only plain `Loading...` text (`LocalMediaModal.tsx`,
`FileViewerContent.tsx`, `TranscriptPathMediaRef.tsx`) or an indeterminate
small `<Spinner />` (when stepping from an image to a video in
`MediaGalleryView`), with no bytes downloaded, total size, or percentage.

The relay stream already carries total byte length:
`packages/server/src/routes/ws-relay-response-stream.ts` sends `length` in
`response_stream_start`, and
`packages/client/src/lib/connection/RelayProtocol.ts` sets `content-length` on
the streamed `Response`. However, `fetchMediaBlob` awaits `response.blob()`
directly and neither `MediaSlideCache` nor `useFileViewerRawObjectUrl` threads
an `onProgress` callback to the viewer UI.

Not fixed in place because streamed Range playback
(`gaps/sketches/relay-streamed-viewer-media.md`) and blob-fallback progress UI
should be designed together.

Found 2027-01-01 while reviewing relayed video loading UX.
