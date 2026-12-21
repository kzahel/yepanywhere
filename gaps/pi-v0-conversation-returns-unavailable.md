# v0 conversation reads return 503 conversation_unavailable for Pi sessions

`GET /v0/servers/self/sessions/{id}/conversation` returns
`503 conversation_unavailable` (*"Conversation history is unavailable or could
not be acquired before its deadline"*) for active and completed `pi` sessions,
even when the session transcript on disk (`backingStore.path`,
`~/.pi/agent/sessions/.../*.jsonl`) is small (59 lines) and readable
(`packages/server/src/core-api/conversation.ts:266`,
`packages/server/src/core-api/service.ts:1104,1130`).

Because of this, supervisors launching `pi` workers through v0 cannot inspect
assistant prose, tool counts, or final replies through `/conversation`, and
must fall back to parsing `backingStore.path` JSONL directly on the host
(which also does not work remotely over peer v0).

Not fixed in place because it was observed while supervising live `pi` outfit
worker runs.

Cheap fix: connect `pi`'s native JSONL reader/normalizer into the v0
conversation acquisition path so `/v0/servers/{id}/sessions/{id}/conversation`
projects `pi` user/assistant/activity records with the same contract as
Claude, Codex, and Antigravity.

Found 2026-12-21 while monitoring local `pi` workers on `thor-04` through the
v0 API.
