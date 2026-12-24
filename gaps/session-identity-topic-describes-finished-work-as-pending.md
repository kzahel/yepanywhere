# Session identity topics describe finished work as pending

[Plan 171](../docs/tactical/171-durable-session-identity-and-creation.md) is
landed, but several topics still call parts of it proposed or remaining and
name the plan as the authority. Its ledger is what settles the contradiction,
so it cannot be retired until the topics are corrected:

- `topics/session-identity.md`: the opening status, and the later passages that
  call consolidation, attachments or hosted creation pending.
- `topics/session-identity.md` documents
  `POST /api/session-creations/:requestId/retry`. No such route exists. Retry is
  internal, used by Project Queue's Retry; the browser offers Start fresh.
- `topics/project-queue.md`, `topics/session-creation-provenance.md` and its
  sketches, `topics/pi-provider.md` and `topics/opencode-backend.md` have
  shorter passages of the same kind.

The corrected status should also say what was not qualified: Grok, frozen
Gemini and Codex OSS creation used controlled native peers only, and hosted
creation was not covered for every adapter.

Found 2026-12-24 while retiring completed plans.
