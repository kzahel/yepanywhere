# Opening many distinct HTML previews can exhaust artifact grants

Local HTML auto-run uses the same durable borrowed grants as Run.
`packages/server/src/artifacts/ArtifactServer.ts` reuses a grant for the
same entry but caps all live grants at 256. Opening many distinct files
before expiry can therefore leave even manual Run and new agent artifacts
receiving HTTP 429. File Viewer falls back to a paused preview with Retry.

Closing or stopping a preview cannot safely revoke a grant another tab
may be using. Evaluate a separate lifetime or capacity for automatically
started previews alongside the server's grant reuse and expiry rules.

Found 2026-12-26 while reviewing local HTML auto-run.
Contributing-model: opus-5.6
Contributing-model: 6.3-Astra
