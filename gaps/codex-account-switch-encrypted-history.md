# Switching a Codex session's router account may break its next turn

A router account switch resumes the same transcript on the new account. For
Claude that was tested on 2026-11-08. For Codex it was not: the only enrolled
account was exhausted, and the maintainer expects it to work.

Research on 2026-10-05 found a specific risk. Codex replays `encrypted_content`
reasoning and compaction items that belong to one organization, and another
organization can reject them with `invalid_encrypted_content`. YA does not strip
those items or handle that error.

Next step: switch a routed Codex session that has reasoning and a compaction to
an account in another organization, then send a message. If it is refused, either
strip the items on the first turn after a switch or refuse the switch with a
clear reason.

Found 2026-12-24 while retiring plan 185, which recorded the missing test.
