# Multi-host E2E setup times out under full-suite load

`packages/client/e2e/multi-host-secure-coexistence.spec.ts` gives each mode's
shared relay harness 15 seconds to start. The full browser suite timed out both
the legacy and mux `beforeAll` hooks before any cases ran. An immediate isolated
rerun passed all 14 cases, with the two setup paths taking 13.4 and 13.6 seconds.
An earlier verification run also observed this only in the full suite.

This was not fixed alongside unrelated review findings because simply raising
the timeout would hide the setup's narrow margin. A fix should identify the
contended startup step or establish an evidence-backed setup deadline that is
stable under the supported full-suite workload.

Found 2026-09-04 while running full-suite verification.

## Follow-up 2026-09-27

The two transport modes now share one three-host startup. The legacy
disconnect test waits for the stopped host to exit, and mux setup restarts
only that host. An isolated run passed all 14 cases in 1.1 minutes including
the shared E2E build. This removes one full startup from the spec, but does
not establish that the remaining startup meets its deadline under full-suite
load. A full CI run and, if it still times out, a measurement of the contended
stage are needed.

The first full-suite CI run with the shared setup passed all 14 cases in both
modes without retries ([run 36325789955](https://github.com/kzahel/yepanywhere/actions/runs/36325789955)).
One run does not establish that the historical load-dependent timeout is gone;
keep this gap open while collecting a comparable CI window.

## Follow-up 2026-12-04

[Hosted shard 3](https://github.com/kzahel/yepanywhere/actions/runs/47326649567/job/145019397477)
exhausted the top-level hook's inherited 15-second budget during shared
three-host startup. The browser case never started. The hook now has 45
seconds, three times that measured lower bound. It reports server startup,
remote-access configuration and relay registration separately. Browser
case limits and relay assertions stay in their existing scopes. Collect a
comparable hosted window before closing this finding.

## Follow-up 2026-12-28

Contributing-model: opus-5.6

The "separate host tabs" case itself ran out of its inherited 15 seconds in
two hosted runs (15.2 and 16.0 seconds,
[one of them](https://github.com/kzahel/yepanywhere/actions/runs/52338189009));
a passing hosted run took 11.9. It now has 45 seconds. Its individual waits
keep their own limits.
