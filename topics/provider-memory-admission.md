# Provider memory admission

New managed provider launches and cold resumes check memory before spawning.
The provider host owns admission for its workers, including auxiliary launches.
The server's supervisor owns admission for processes it starts directly.
Reattaching to a live hosted worker does not require a new reservation.

## Headroom by who is waiting

By default a launch is refused only when it would leave the system too little
available memory. How much live providers already use does not matter: a host
that is 90% full of builds, virtual machines or other sessions still starts a
session for the person asking for one. The floor depends on the admission tier.

| Tier | Launches | Must stay available |
| --- | --- | --- |
| `interactive` | A person creates, resumes, reactivates, forks, clones or hands off a session | 1 GiB, or 1/16 of memory if smaller |
| `automated` | [v0](http-api-v0.md) callers, schedules, peers, scripts without a YA client identity, session wakes and Project Queue dispatch | 4 GiB, or 1/8 if smaller |
| `auxiliary` | Headless host launches and background recap revival | 6 GiB, or 1/6 if smaller |

As memory fills, optional helpers are refused first, automated launches next,
and people last. A launch keeps its tier while it waits in a worker queue or as
a saved creation. A launch whose origin is unknown counts as interactive.

Memory here is effective host memory, bounded by the process memory constraint
when the OS reports one. Each launch also reserves a startup estimate, 512 MiB
for a Claude-family provider and 384 MiB for others, until its process is
registered or its startup ends. Competing starts count against each other.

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
separately launched provider host reads its own environment. `MAX_WORKERS`
remains an independent operator limit.

The budget counts live worker trees and outstanding startup reservations. One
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
tries again. It takes the longest-idle one first, waits for verified shutdown,
retries for about a second, and stops at most four workers per launch. A stopped
session keeps its transcript and resumes normally. Clients see the same
`idle-reap` ending as an ordinary idle teardown.

A worker qualifies only under the
[ordinary idle-reap rules](reload-safe-provider-runtimes.md#configurable-idle-reap-courtesy),
without their long grace: verified idle, no viewer, no provider retention, no
prompt-cache keepalive lease, and no unverified teardown. It must also hold no
queued or deferred input and have been idle and unviewed for the worker
preemption threshold, 10 seconds by default. Setting idle reaping to **Never**
therefore also exempts workers from reclaim. Working sessions and sessions
waiting for an answer are never stopped.

An auxiliary launch never stops a session; it is refused.

## Refusals

A refused launch starts no provider. Ordinary routes that return the refusal
directly use HTTP 503 and the code `capacity_unavailable`, and the server logs a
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

## Limits of this guard

This guard bounds admission. Existing processes can grow after admission and
tools outside the managed trees can consume system memory. The
[memory-pressure gap](../gaps/provider-launches-can-exhaust-host-memory.md)
tracks responding to pressure between launches.
