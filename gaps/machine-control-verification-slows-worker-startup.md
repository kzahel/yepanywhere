# Machine Control verification is most of a Windows worker's startup

With `machineControlEnabled` on, every eligible launch verifies the installed
app again before its provider starts. After payload hashing moved to threads,
a warm Codex worker on an i7-13700KF still spends about 5 of its 8.6 seconds
there. Most of that is `Test-FileCatalog` over the 278 MB runtime copy (2.5 s)
and the signature of one 160 MB executable (0.6 s). In one run with a cold module
cache, during another checkout's full test suite, the worker became ready after
28.1 seconds, close to the 30-second `WORKER_READY_TIMEOUT_MS`.

[The contract](../topics/optional-computer-control.md#discovery-and-configuration)
requires revalidation at launch, so remembering a result between workers needs a
maintainer decision. Verifying outside the ready deadline would avoid that.

Separately, overlapping verifications can fail. When two started 600 ms apart,
the second PowerShell step exited with an error after 1.5 seconds. A live launch
on 2026-12-28 showed the same shape and started without Machine Control. Five
more overlapping runs passed, so the cause is unknown. A default-on launch now
logs the reason (`Installed Machine Control failed verification`).

Found 2026-12-28 while diagnosing Codex worker startup timeouts on Windows.
