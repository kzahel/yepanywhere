# Antigravity's command sandbox misreports jobs on the host

Outside Bypass permissions, `agy` 1.6.4 runs a shell command in its own network
and process namespaces unless the command asks for `BypassSandbox`. Tested
2026-12-25. With 1.6.7 on 2027-01-01, Ask had no sandbox and Auto did
([modes](../topics/antigravity.md)); accept-edits and plan were not tried.

- YA's socket works from inside with `curl`. The `ya-v0` command does not where
  YA's Node or checkout is in a directory the sandbox hides: a boss got exit 127
  for a Node under `~/.local/share/mise`. The boss prompt gives Antigravity both
  ways around it.
- Loopback HTTP does not, which is what a session without the connection falls
  back to.
- Host processes are not visible. A boss reported that `agentctl list` showed
  running host jobs as FAILED. This was not reproduced here.

A copy of the command that runs from the socket's own directory would remove the
first. The second needs nothing more. For the third, a tool that judges a job by
its process id should say it cannot tell when it runs in another process
namespace. That belongs to `agentctl` in `~/agents`. YA could tell Antigravity
sessions outside Bypass permissions that commands which inspect host processes
need the bypass.

Contributing-model: claude-opus-5-6
