# Late replies can briefly or lastingly show a superseded custom title

Four races remain around a custom title that changes while a request or
frame is in flight:

- **Late rename acknowledgement.** If another writer clears or changes the title
  after a rename's event but before its HTTP reply, the reply restores this
  tab's name. `SessionListItem` sets its local title and, without
  `onUpdateMetadata`, also emits a local event; `useSessionTitleEditing` does
  both, so the summary store and header take the old name too. The store heals
  at the next list or Inbox read that returns the row; a conditional read
  answered `unchanged` does not repair it. A row's local title stays until its own title
  next changes or it remounts. The fix is to apply the acknowledgement only if
  the title has not moved since the rename was sent.
- **Late first load.** While a session's first load is in flight there is no
  open session to patch, so `useSession` drops a title event, and a reply read
  before it shows the old title until the next catch-up. A title event in the
  moment between a cached session's reply arriving and being applied is lost the
  same way. `SessionDetailCoordinator` settles the title of every other reply as
  it arrives.
- **Rename and clear within one read.** The coordinator compares the title at
  request time with the title on arrival. If a session is renamed and cleared
  back while one catch-up is in flight, both are absent, so a reply read in
  between shows the short-lived name until the next catch-up. A title revision
  counter instead of the value comparison would close it.
- **Stale collection frame.** The client stamps a live collection frame with its
  arrival time, so one the server read just before a rename overrides it. An
  omitted title counts as a clear, so this can also hide a first rename.
  The rename makes the server send another frame, which restores the title:
  about 100 ms plus one collection read later (112 ms measured with a 20 ms
  read, 504 ms with 400 ms). Skipping unchanged cached rows would not cover a
  frame in which the renamed row itself changed; a sound fix needs the server's
  read time on the frame.

Found 2026-12-23 while reviewing the cleared custom title fix.
