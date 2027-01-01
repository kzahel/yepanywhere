# Public shares could not play or download linked video

A live session share of a remote host listed 76 `.mp4` recordings, and its
viewer could neither play nor save any of them.

Reproduction: open
`https://yepanywhere.com/remote/share/rFW8VFfx3Ajh7kjiCybI8Q?h=workdesktop#v=2`
and click a video. The project root is `/home/kgraehl/kzahel/realsim`; the
links name `/scratch/captures/realsim/...`, outside it.

Causes:

1. **Outside paths were refused.** The client rewrote only project-relative
   links, so each click said "This file link is outside the public share", and
   the server answered an absolute path with `400 Invalid file path`.
2. **Files over 8 MiB could not cross the relay.** A share read is one
   plaintext response of at most 8 MiB, `Range` was dropped on the way to the
   raw file route, and the client replaced the server's reason with a generic
   failure.
3. **Transcript media used private routes.** The media modal and inline
   previews in a share read `/api/local-image` from the viewer's own origin,
   and the share's file viewer took that origin for the project's server. The
   media modal had no Download for video or audio.
4. **A share needed a relay.** The locally served app had no share routes, and
   the share pages refused a link without `h=`.

All four are fixed in this repository. A live session share serves media its
transcript shows outside the project, within the
[local file policy](../topics/relay-origin-and-share-gating.md#media-outside-the-project);
a relayed file is read in ranges, which a service worker feeds to the player
and a download writes to disk; and a link without `h=` is read from the server
that serves the page.

What remains is deployment. The server that holds the share decides what it
serves, so `workdesktop` must run a server with this change before these links
work; the hosted client alone changes only what it says. Until then its outside
links fail with the server's `Invalid file path`, and a project file over 8 MiB
with its size refusal. The recordings' directory must also be one its local
file policy admits.

Close this entry once the link above plays and downloads a recording.

Found 2027-01-01 while opening a shared session's recordings.
