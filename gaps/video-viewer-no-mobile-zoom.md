# Video viewer cannot be zoomed on mobile and diverges from ImageViewer

Page-level pinch zoom is disabled app-wide in `packages/client/index.html`
(`maximum-scale=1.0, user-scalable=no`). Images (`ImageViewer` in
`packages/client/src/components/ImageViewer.tsx`) and the opt-in pdf.js viewer
implement their own pinch/wheel/pan zoom stages to compensate, whereas videos
render a bare `<video controls>` inside plain containers in both
`packages/client/src/components/LocalMediaModal.tsx` (`LocalMediaModalView`)
and `packages/client/src/components/FileViewerEmbeddedMedia.tsx`.

As a result, mobile users cannot pinch-zoom a video in the viewer, and the
video modal lacks the stage layout, zoom/fit controls, and visual consistency
of `ImageViewer`.

Not fixed in place because video zoom/pan interacts with native `<video>`
controls, pointer/gesture arbitration, and modal chrome design and needs design
discussion first.

Found 2027-01-01 while reviewing mobile video viewer behavior.
