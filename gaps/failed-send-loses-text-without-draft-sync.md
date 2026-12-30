# A failed Send can lose its text when draft sync is off

Contributing-model: opus-5.6

Without draft sync, the only copy of a sent message while its request is
pending is the composer's saved draft, marked `pendingSendAt`. Anything saved
to that draft meanwhile replaces it: the next message typed after Send
(`setValue` in `packages/client/src/hooks/useDraftPersistence.ts`), or the
prompt of a refused start under a boss
(`returnToSessionDraft` in `packages/client/src/lib/sessionDraftStorage.ts`).
If the Send then fails, `restoreFromStorage` finds only the newer text.

With draft sync the submission keeps its own copy and is not affected. Servers
that have the boss's **+** also have draft sync, so in practice this needs an
older server.

Found by reading and by an independent review of `3053e3ad9`, which reproduced
the boss case with the `draft-sync-v1` capability hidden. The typing case is
read from the code, not reproduced.

A fix would keep the text with the send attempt and return it ahead of the
newer draft, as a start under a boss does (`lib/bossStarts.ts`).
