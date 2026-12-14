# v0 Schedules have no YA management UI

The headless [v0 Schedules](../../topics/http-api-v0.md#schedules) operations
replace the generally running scheduler that
[`topics/yacron.md`](../../topics/yacron.md) proposed: a durable profile-scoped
store, one in-process runner, one-shot and cron schedules, run history, and
dispatch through the existing v0 `createSession` and deferred `createInput`
paths, forwarded to peers like other server-addressed operations. Agents and
other API clients can create and manage schedules; people using YA cannot.

Missing feature: the first-party-shaped human surface the yacron review
required — schedule list, create/edit form, pause/resume, Run now, delete, and
run history linked to the resulting sessions, on desktop and phone. Build it as
a client of the v0 schedule operations rather than a separate store or policy.
A dedicated `yacron` CLI for shell agents is optional now that the v0 HTTP
operations and their help are available to agent launches.

The earlier `~/agents` `at/` queue remains prior art and a possible explicit
import format; nothing reads it automatically.

Why not fixed in place: the UI needs its own information architecture and
mobile design review under [UI design](../../topics/ui-design.md), plus a
client capability gate for servers without schedules.

Found 2026-08-22 while removing the agents-side session-start `at/` probe
mandate (`~/agents` commit 24a9a3c). Narrowed 2026-12-14 when v0 Schedules
landed.
