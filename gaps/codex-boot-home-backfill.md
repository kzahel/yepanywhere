# Cold Codex boot homes can exceed YA's startup deadline

YA gives a saved launch 60 seconds to establish a provider session ID. A
[Codex boot home](../topics/session-boot-instructions.md#codex-boot-home)
has a private SQLite database and links to the operator's rollout tree. On
Codex 0.172.0, a launch with `--boot-none` timed out before publishing a
provider session ID. The same launch settings without a boot override
completed. Starting the boot home's app-server directly exposed the pending
SQLite backfill before `initialize`.

Codex can retain a backfill lease when startup is interrupted. The next
process can reclaim it after expiry. A native initialization outside YA's
60-second deadline can then finish the backfill for that home. The next new
boot home can still hit the same deadline. Keep per-client state private when
addressing cold startup and verify against a populated rollout tree.
[Codex backfill issue](https://github.com/openai/codex/issues/37003)

Found 2026-12-01 while recovering a saved v0 launch.
Contributing-model: 6.2-Sol
