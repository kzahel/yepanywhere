# Provider memory admission

New managed provider launches and cold resumes check memory before spawning.
The provider host owns admission for its workers, including auxiliary launches.
The server's supervisor owns admission for processes it starts directly.
Reattaching to a live hosted worker does not require a new reservation.

## Headroom by who is waiting

By default a launch is refused only when it would leave the system too little
available memory. How much live providers already use does not matter: a large
host that is 90% full of builds, virtual machines or other sessions still starts
a session for the person asking for one. What counts is the memory left, so the
same percentage is tighter on a small host. On 8 GiB, a Claude start by a person
needs 1 GiB available: its 512 MiB estimate plus a 512 MiB floor. The floor
depends on the admission tier.

| Tier | Launches | Must stay available |
| --- | --- | --- |
| `interactive` | A person creates, resumes, reactivates, forks, clones or hands off a session | 1 GiB, or 1/16 of memory if smaller |
| `automated` | [v0](http-api-v0.md) callers, schedules, peers, scripts without a YA client identity, session wakes and Project Queue dispatch | 4 GiB, or 1/8 if smaller |
| `auxiliary` | Headless host launches and background recap revival | 6 GiB, or 1/6 if smaller |

As memory fills, optional helpers are refused first, automated launches next,
and people last. A launch keeps its tier while it waits in a worker queue or as
a saved creation. The ordinary create, resume and reactivate routes recognize a
YA client by its identity headers; the same request from a script is automated.
Any other launch whose origin is unknown counts as interactive.

Memory here is effective host memory, bounded by the process memory constraint
when the OS reports one. Each launch also reserves a startup estimate, 512 MiB
for a Claude-family provider and 384 MiB for others, until its provider has
started or its failed startup is cleaned up. A hosted launch holds it until the
worker reports ready, not just until the worker process exists. Competing starts
count against each other. After a successful start the estimate still counts
against headroom for two more seconds, because an earlier or shared reading
cannot show memory the provider is only now allocating.

Linux reads `MemAvailable` and also observes constrained-process availability.
For cgroup v2, inactive file cache counts as reclaimable within each memory
limit. macOS reads free, inactive, and purgeable pages from `vm_stat`, including
when the server runs under Bun or older Node versions. Windows uses the
runtime's available physical memory. Each platform probe coalesces concurrent
launch requests and has a bounded command timeout.

## Optional operator budget

`YEP_PROVIDER_MEMORY_LIMIT_MIB` in the server or provider-host environment sets
a budget for that owner's provider processes, as a positive whole number of
MiB. A launch must then fit both the budget and its tier's headroom. `0`
disables both checks for that owner. An unset or invalid value sets no budget. A
separately launched provider host reads its own environment.

Each provider host applies the budget to its own workers only. During a
[rolling host rollover](reload-safe-provider-runtimes.md#rolling-provider-host-rollover)
two hosts each admit up to the full budget, so providers can together use up to
twice the configured amount until the old host drains. Each tier's headroom is
measured on the whole system and still bounds both.

`MAX_WORKERS` remains an independent operator limit with its own preemption: a
launch at that limit may stop an idle worker even when memory is ample. The
tiers do not govern it. Background recap revival opts out of that preemption
too, and headless host launches never reach it.

The budget counts live worker trees and outstanding startup reservations; a tree
whose reservation is still held is charged only for its growth beyond it. One
shared, short-lived process snapshot covers live trees, including descendants
and hosted process groups. Linux charges each process its proportional set size,
which divides shared pages between the processes using them. A process whose
proportional size cannot be read, and every process on macOS, is charged its
resident size, which can count shared pages more than once. Windows uses native
process working-set sizes. Missing observations charge at least the startup
estimate. Closing hosted workers remain in the budget until their process groups
are verified stopped. Without a budget, no process listing is taken.

## Reclaiming idle workers

Before an interactive or automated launch is refused, YA stops idle workers and
tries again. It normally takes the longest-idle one first, waits for verified
shutdown, retries for about a second, and stops at most four workers per launch.
A stopped session keeps its transcript and resumes normally. Clients see the
same `idle-reap` ending as an ordinary idle teardown.

While a provider host is draining, the refusal decides which idle workers go
first. Within the preferred group, and among the rest when that group has none
to stop, the longest-idle worker goes first.

- **System headroom:** workers on the draining host. Any worker frees the same
  shared memory, and these also bring the old host closer to its exit.
- **Provider budget:** workers on the active host, which is the one launching.
  Its budget does not count workers on another host.

A server stops one worker at a time. Launches refused meanwhile wait for that
stop and try again before another worker is chosen, and the wait counts toward
their four. Before each retry, and again before spawning, YA rechecks the
authority of a v0 resume or saved creation, so one whose grant or permission
ended during the wait starts nothing.

For a hosted worker, only the provider host's own confirmation verifies the
shutdown. While the host reports a surviving process group, the session stays
fenced as an unverified teardown even though its worker process has exited.

A worker qualifies only under the
[ordinary idle-reap rules](reload-safe-provider-runtimes.md#configurable-idle-reap-courtesy),
without their long grace: verified idle, no viewer, no provider retention, no
[`keepAlive` wait](http-api-v0.md#keeping-an-idle-session-alive), no
prompt-cache keepalive lease, no input being prepared, and no unverified
teardown. Preparation covers the time between a message's arrival and its queue,
such as slash-command discovery or a settings change. The worker must also hold
no queued or deferred input and have been idle and unviewed for the worker
preemption threshold, 10 seconds by default. Setting idle reaping to **Never**
therefore also exempts workers from reclaim. Working sessions and sessions
waiting for an answer are never stopped.

An auxiliary launch never stops a session for memory; it is refused.

## Refusals

A refused launch starts no provider. Ordinary routes that return the refusal
directly, including reactivation, use HTTP 503 and the code
`capacity_unavailable`, and the server logs a
`provider_memory_capacity_refused` warning. Durable creation routes can
acknowledge the saved request before startup. In that case the saved attempt
fails with known non-delivery. The [v0 create receipt](http-api-v0.md) reports
`failed` with `failure.code: "capacity_unavailable"`; replaying its idempotency
key still returns that receipt.

## Automated launch rate

Memory admission cannot stop a loop that starts sessions faster than their
memory grows. Session creation and resume through v0, which schedules and peers
also use, therefore spend from two allowances: one per caller, with a burst of
12 and 3 more per minute, and one for all automated callers together, twice
that. A caller is an agent session, a peer server, or the local operator,
including their schedules. A session's children are separate callers, so the
shared allowance is what bounds a tree of sessions starting sessions.

A launch over either allowance is not dispatched and spends nothing. Its receipt
is `failed` with `failure.code: "automated_launch_rate_limited"`, the message
says when to retry, and the server logs a warning with the same name. Replaying
a request id returns its receipt without spending again. A launch that waits for
or fails memory admission has already spent its allowance.

People using a YA client are never rate-limited. Project Queue dispatch, session
wakes and scripts that call the ordinary `/api` routes are not counted either.
`YEP_AUTOMATED_LAUNCH_RATE_LIMIT` changes or disables the limit; see
[environment variables](ya-env-vars.md#providers--features).

## Provider hosts from before tiers

A provider host outlives server reloads and updates, and it applies its own
admission. A host that supports tiers advertises `admission-tier-v1`. When a
server attaches to one that does not, it logs
`provider_host_lacks_admission_tiers`: that host ignores the tier and still caps
providers at half of memory until it is restarted. In the other direction, a
launch from a server that names no tier counts as interactive.

## Limits of this guard

This guard bounds admission. Existing processes can grow after admission and
tools outside the managed trees can consume system memory. The
[memory-pressure gap](../gaps/provider-launches-can-exhaust-host-memory.md)
tracks responding to pressure between launches.
