# Browser typing stalls on shared CI

The November 7–14, 2026 survey of 78 CI runs found additional native key-to-two-
frame samples exceeding the 100 ms responsiveness target:

- `settings-search-navigation.spec.ts`: phone measured 112.8 ms in
  [43080010248](https://github.com/kzahel/yepanywhere/actions/runs/43080010248).
  Desktop/phone measured 189.8/185.3 ms in
  [43474508915](https://github.com/kzahel/yepanywhere/actions/runs/43474508915).
  That is one desktop and two phone first-attempt timing misses in 78
  executions per viewport. The separate duplicate `default-busy-send`
  selector failures are semantic failures, not evidence for a larger budget.
- `durable-session-creation.spec.ts`, background typing during delayed
  acceptance with 200 saved sessions: 105.4 and 142.1 ms on the first two
  attempts of [42970345183](https://github.com/kzahel/yepanywhere/actions/runs/42970345183).
  One of 78 executions needed retries at the timing gate. The native CLI and
  held-acceptance flow, newer draft and concurrent metadata writes are part
  of this scenario's workload.

The observations span changing revisions; these counts are not an unchanged-
source flakiness estimate. Every prefix remained present in the reported
timing failures. The historical failed attempts lack the browser phase
attribution needed to distinguish application work from runner scheduling.
The older [settings-search reconnect finding](settings-search-reconnect-first-key-latency.md)
has a different reconnect/visibility workload and is not this scenario.

On November 14 the maintainer explicitly authorized extending the existing
500 ms shared-CI input ceiling to these observed timing failures. Local runs
retain 100 ms, and `typing-target-miss` annotations keep over-100 ms samples
visible to `scripts/e2e-flake-report.mjs` even when the case passes. The new
JSON attachments preserve the original samples and event/input/frame phases.
Character retention, workload, navigation, acceptance ordering and recovery
assertions remain intact; other timing assertions are unchanged.

This test-policy change does not explain or repair the underlying stalls.
Use the next attributed occurrence before choosing a production change. No
new permanent browser case, retry, global timeout or artificial delay is added.

Focused verification on macOS/Node 22.23.3 passes all three scenarios without
retries in CI mode (31.6 seconds including startup/teardown, maximum 22.9 ms)
and local mode (31.1 seconds, maximum 22.4 ms). The attachments confirm limits
of 500/100 ms respectively and retain all eight search prefixes and twelve
draft prefixes. This local diagnostic control is not hosted qualification or
evidence of a production responsiveness improvement.

Found 2026-11-14 while auditing other observable CI timing failures after the
queued-compaction and field-ownership investigation.

On November 24, [CI 45407566083](https://github.com/kzahel/yepanywhere/actions/runs/45407566083)
recorded 332.0 ms during a stopped Antigravity log append and 221.9 ms during
a live-to-log move. Both passed on retry. With retries disabled,
[CI 45419932464](https://github.com/kzahel/yepanywhere/actions/runs/45419932464/job/138536371143)
recorded 159.4 ms on the live move. Its slow key waited 130.7 ms for dispatch,
its input event followed 1.2 ms later, and the 156.3 ms frame attributed 30 ms
to one React scheduler callback. The browser did not attribute the rest of
the delay to specific scripts. [CI 45420498734](https://github.com/kzahel/yepanywhere/actions/runs/45420498734/job/138538382714)
recorded 213.2 ms in the same case, with 171.2 ms before dispatch. Its
browser attributed 35 ms to the React scheduler callback. These two stalls
affected adjacent keystroke positions about 31–32 seconds after page load.
Every typed prefix remained present. A full local run of `533add9a4`
stayed at or below 18.2 ms across the Antigravity cases.

The append and move cases now use the documented 500 ms shared-CI ceiling
with first-attempt reporting of every 100 ms target miss. The controlled
local gate stays at 100 ms. The browser measurements leave the source of
the dispatch stall open.

The native WebView desktop bridge probe measured 229.9 ms from key dispatch
to the acknowledgement frame in [CI 45467406774](https://github.com/kzahel/yepanywhere/actions/runs/45467406774/job/138705891352)
while receiving 1 MiB frames at 20 Hz. The run kept the final draft and every
input event, but its probe recorded neither intermediate values nor browser
phase attribution. The probe now records each rendered prefix, focus,
native-event timing and browser diagnostics on desktop and phone. It uses the
same 500 ms shared-CI ceiling (2.2 times the observed sample) and keeps the
100 ms controlled-host gate and target-miss annotations. The cause of the
229.9 ms sample remains open.

On November 25, the goal editor retained every typed prefix during live
transcript updates but recorded 103, 132.3 and 127 ms native acknowledgements
in [45635181470](https://github.com/kzahel/yepanywhere/actions/runs/45635181470),
[45639697433](https://github.com/kzahel/yepanywhere/actions/runs/45639697433)
and [45644168035](https://github.com/kzahel/yepanywhere/actions/runs/45644168035).
The latest trace shows the failed timing assertion after every prefix check;
these runs did not record dispatch, input or frame attribution. The probe now
records those phases and checks focus on each acknowledgement. Its shared-CI
ceiling is 500 ms (3.8 times the observed maximum), with 100 ms target-miss
annotations and the 100 ms controlled-host gate.

On December 1, Local Access at phone width retained all 28 hostname prefixes
but recorded 236.5 ms on the sixth key after releasing an independent settings
save. The previous two phone runs measured 33.0 and 29.9 ms. Desktop maxima
were 33.4, 34.8 and 30.2 ms. See
[46606940659](https://github.com/kzahel/yepanywhere/actions/runs/46606940659),
[46610761677](https://github.com/kzahel/yepanywhere/actions/runs/46610761677),
and [46613280366](https://github.com/kzahel/yepanywhere/actions/runs/46613280366/job/142523691473).
The phone hostname window uses the 500 ms shared-CI ceiling (2.1 times the
observed maximum) and retains the 100 ms controlled-host gate. Both hostname
windows now record timing phases, focus, and every measured target miss.
The trace establishes when the stall occurred. Its cause remains open.

On December 22, the CLI installation path field retained all 34 prefixes at
phone width but recorded 143.0 ms in
[50995885960](https://github.com/kzahel/yepanywhere/actions/runs/50995885960/job/157437145088).
The trace places the stall on the first key after the page reload, before the
scenario starts its installation probe. Across 87 CI executions per viewport
the other maxima were at most 60.6 ms on desktop and 48.9 ms on phone. The
case recorded no phase attribution, so the cause remains open. It now attaches
the shared diagnostics, records every target miss and uses the 500 ms
shared-CI ceiling (3.5 times the observed maximum). The controlled-host gate
stays at 100 ms.

Also on December 22, settings search in `agent-api-settings.spec.ts` retained
all 19 prefixes but recorded 160.0 ms on the eighteenth key in
[51108201044](https://github.com/kzahel/yepanywhere/actions/runs/51108201044/job/157821169680).
The other 18 keys measured at most 19.3 ms. It was the only failure in 63 CI
runs on `main` since December 12; passing runs did not save their maxima. The
case ran first on its shard, and the trace shows Playwright's own key
round trips rising to 250-419 ms over the last four keys, 14 keys after the
held settings reply was released. That is consistent with a busy host but does
not establish the cause. The old probe timed one frame from the keydown
handler. The case now uses the shared two-frame probe from the event
timestamp, attaches its diagnostics, records every target miss and uses the
500 ms shared-CI ceiling (3.1 times the observed miss). The controlled-host
gate stays at 100 ms.

On December 25 dictation typing in the New Session box retained all 13
prefixes but recorded 112.9 ms in
[51755899789](https://github.com/kzahel/yepanywhere/actions/runs/51755899789/job/159999467113).
The trace places it on the ninth key, whose Playwright round trip took 109 ms
against 7-25 ms for the others. The case recorded no phase attribution, so the
cause remains open. Both boxes now attach the shared diagnostics, check focus
on each key, record every target miss and use the 500 ms shared-CI ceiling
(4.4 times the observed miss). The controlled-host gate stays at 100 ms.

On December 24 the local 100 ms gate failed three times in
`searchTyping.browser.test.ts` on a 16-core Linux host, each time while
unrelated work loaded it: twice in the full client suite (load 11 and above)
and once alone at load 17, where the last of 17 keys took 118.2 ms and every
other key at most 53.2 ms. Every prefix remained in the run whose keys were
logged. Four runs in a row passed once the load had fallen below 4. On December
25, two of six more runs missed at loads of 11.7 (389.1 ms) and 15.7 (105 ms).
The gate now takes the 500 ms ceiling while the load is at least half the CPU
count, and logs every miss with that load.
