# Windows scripted Antigravity turns can lack cold history after Stop

With Windows x64 `agy` 1.5.25, the standalone native-provider fixtures for
queueing, steering, cancellation and cold resume have reached the scripted
model and delivered the live reply, then sometimes failed to read the
finished turn after immediate Stop. A live hosted-router turn on the same
version reopened with its full conversation after Stop and a YA restart.
The scripted failure still needs isolation at the native transcript and
summaries write boundary before the broader Windows lifecycle is qualified.

Found 2026-12-06 while qualifying Windows discovery and process teardown.
