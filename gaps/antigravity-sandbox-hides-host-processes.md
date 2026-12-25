# Antigravity's command sandbox misreports jobs on the host

Outside Bypass permissions, `agy` 1.6.4 runs a shell command in its own network
and process namespaces unless the command asks for `BypassSandbox`. Tested
2026-12-25:

- YA's socket works from inside, so `ya-v0` needs no bypass once the session has
  its [connection](project-boss-without-api-connection.md).
- Loopback HTTP does not, which is what a session without the connection falls
  back to.
- Host processes are not visible. A boss reported that `agentctl list` showed
  running host jobs as FAILED. This was not reproduced here.

The first two need nothing more. For the third, a tool that judges a job by its
process id should say it cannot tell when it runs in another process namespace.
That belongs to `agentctl` in `~/agents`. YA could tell Antigravity sessions
outside Bypass permissions that commands which inspect host processes need the
bypass.

Contributing-model: claude-opus-5-6
