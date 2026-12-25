# v0 conversation reads are unavailable for a long-running Claude session

`GET /v0/servers/self/sessions/{id}/conversation` returns
`503 conversation_unavailable` ("exceeds its acquisition bounds") in about
0.26 s for an active, YA-owned Claude session whose transcript is 25 MB
(Fable 5.2, one manual compaction at roughly 470k tokens). Ordinary session
reads and the web UI work. The session agent therefore cannot read its own
conversation through v0, and neither can a supervising agent.

Suspected cause: the scoped intake cap for the conversation producer, 10,000
normalized records and 8 MiB within the recent-two-compaction scope
([Simple Client API](../topics/simple-client-api.md)), applied before routine
tool bodies and thinking are dropped. The quick failure rules out the
four-second first-publication deadline. Not diagnosed further because it was
found while investigating self-compaction.

Likely direction: count the budget after the projection discards content the
response excludes, or acquire only the requested visible-prose window, while
keeping truthful coverage and truncation flags.

Found 2026-11-14 while reviewing a tilefun session's self-compaction through
the v0 API.

## Related: 4s acquisition deadline under host load & stale `/scope` (2026-12-25)

Under heavy host load (`load avg ~90` on 16 cores while running a 5-worker
project boss on `~/draft`), `GET /v0/servers/self/sessions/{id}/conversation`
returned `503 conversation_unavailable` ("Conversation history is unavailable
or could not be acquired before its deadline") on 3 of 5 workers — two active
Claude sessions (`6c952cfa`, `cffa43b0`) and one Antigravity session
(`d67e1bc5`). At the same time, `GET .../scope` on the two active Claude
sessions returned `complete: false` pointing at `.md` conversation files that
were 6.5 hours stale. Meanwhile `~/bin/sessions sync` + SQL read all 5
sessions cleanly in 28 s.

Likely direction (in addition to post-projection budgeting above): raise or
make configurable the 4 s acquisition deadline on loaded hosts (or let `/scope`
refresh past the 4 s cap), and document a read-only fallback when `/scope`
stays `complete: false` or `/conversation` returns `503`.

Contributing-model: 4-neon-high
