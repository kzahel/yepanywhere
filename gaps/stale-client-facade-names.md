# Stale client facade alias and modal filename mismatch

Two small leftover naming warts in `packages/client/src/`:

1. `packages/client/src/lib/sessionDetail/sessionDetailStore.ts:19-21` keeps a
   thin alias `createSessionDetailStore()` that only forwards to
   `createSessionDetailMemoryCache()` and is only referenced from
   `packages/client/src/lib/sessionDetail/__tests__/sessionDetailStore.test.ts`.
   Inline or retire the alias once callers are checked.
2. `packages/client/src/components/ProcessInfoModal.tsx` (and
   `ProcessInfoModal.module.css`) exports `ProcessInfoBody` rather than a
   modal wrapper (`SessionPageModals.tsx:13` wraps it in a modal). Rename the
   file and CSS module to `ProcessInfoBody` when next touching that area.

## Why not fixed in place

Cosmetic follow-ups noticed during Wave 4 review; deferred so they do not add
churn to unrelated slices.

Found 2026-12-24 during Opus review of Plan 210 Slice 5C.
