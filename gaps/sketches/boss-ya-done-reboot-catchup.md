# Boss `[YA-DONE]` catch-up across YA server restarts

- **Date:** 2026-12-26
- **Contributing-model:** 4-neon
- **Priority:** Low (restarts are infrequent)
- **Status:** Sketch (unassigned)

## Problem

`ProjectBossService` currently extracts `[YA-DONE scope=all|step]` summaries
and triggers immediate `scope=all` boss wakes only on live in-memory turn-end
transitions. When a bossed worker finishes just before or across a YA server
restart, its completion degrades to a plain `ended a turn X min ago` notice on
the next user turn, losing the `[YA-DONE]` summary and immediate wake.

## Idea

On server startup (after initial boss-roster / catalog hydration and a short
settle delay), scan only the **latest** unseen assistant message of each
bossed worker whose `updatedAt` advanced past what the boss last saw:
- Keep only the latest message per worker (never replaying older historical
  `[YA-DONE]` blocks).
- If that latest unseen message carries a `[YA-DONE]` block, record its
  structured completion summary (`Task complete` / `Step complete`) and fire
  the normal coalesced completion notice / wake for `scope=all`.
- Idempotent across repeated restarts via the existing boss last-seen marker.
