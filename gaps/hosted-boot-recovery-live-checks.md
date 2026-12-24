# Two hosted boot recovery behaviors are not confirmed on the live site

[Boot recovery and asset retention](../topics/client-asset-delivery.md) are
covered by unit, Wrangler Pages, Playwright and emulator checks, and the deploy
workflow checks missing assets on `latest.yepanywhere.com`. Two behaviors have
no recorded check on that domain:

- restoring a tab with a cold cache, or with a cached shell older than 24 hours;
- a tab that was already open loading a lazy chunk from two deploys earlier.

Try both on a phone after two consecutive deploys, then delete this entry or
narrow it to what failed.

Found 2026-11-28 while finishing hosted boot recovery (plan 200, now retired).
