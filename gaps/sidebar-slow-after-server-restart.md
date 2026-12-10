# Sidebar session list can take over a minute after restart

The September 7, 2026 report observed at least a minute before the sidebar
populated after a plain YA restart. The same incident exposed archived recap
forks after session-metadata truncation; atomic metadata replacement fixes that
data-loss mechanism, but is not evidence that the list latency is fixed.

The successful replacement logged retained-provider reattachment in 1,725 ms
and started listening about 2.7 seconds after startup began. The preceding
generation was replaced again before completing startup. A 30-second request
timeout/retry remains a user hypothesis, not an established cause. Server logs
also showed individual Codex fork-summary/detail reads taking seconds during
list recovery. A warm global list request during diagnosis took about six
seconds, without controlled contention measurements.

Trace the next slow restart through browser request timing, global-session
routes, session indexes, and Codex fork-history reads before changing resume
or retry behavior. Distinguish initial provider reattachment from list
hydration, and coordinate with the session-reader/async-question work in
`topics/session-summary-fidelity.md`. Do not hide same-title sessions to reduce
list work: they may be independently active sessions.

Retained collection mode now serves saved catalog rows without waiting for
provider discovery or optional question badges; the real route test serves
twenty requests while discovery is deliberately blocked. See
`topics/session-catalog-observation.md` for the contract and work-count checks.
The reported live restart still needs a browser timing check after the user
restarts with this change. Keep that verification open: the isolated checks
prove work separation, not an end-to-end latency bound on the affected tab.

On 2026-09-21, a full restart reached application startup in about 528 ms, then
14 WebSocket clients reconnected together and one event-loop delay reached
1.148 seconds. The affected session detail was 3.28 MB and took about 720 ms to
serve. The steered prompt reached the provider during that interval; its missing
visibility instead came from artifact-viewer transcript freezing. The reconnect
herd remains a separate, shorter latency source covered by this gap.

On 2026-12-10 (host load average about 40 on 16 cores), a SIGHUP reload
listened 19 s after the signal: retained-runtime reattachment took 8.9 s for 20
sessions. The sidebar then showed only one new session, and no starred sessions,
for about four minutes. During that time about 25 relay clients reconnected at
once and the cold Codex reader scan took 25 s (1,559 rollouts). Antigravity
session-detail requests took about 8 s each, split roughly evenly between
`projectMs` and `readMs`, and repeated about every 30 s. Event-loop stalls
reached 1.8 s. Three `GET /api/inbox` requests were still pending when the next
SIGHUP aborted them. No log event records list- or inbox-route latency, so the
blocking request is inferred rather than measured. Add route timing for
`/api/inbox` and the global list first. The next reload, under the same load,
was usable in about 20 s.

Found 2026-09-07 while fixing metadata loss exposing recap-helper duplicates.
