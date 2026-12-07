# Android wake-during-outage test intermittently sees a non-recoverable state

`YaNativeReconnectInstrumentedTest.wakingBeforeTheNetworkReturnsShowsNoSyntheticServerErrors`
(`packages/android/app/src/androidTest/java/com/yepanywhere/mobile/web/YaNativeReconnectInstrumentedTest.kt:246`)
sometimes fails `assertTrue(session.manager.state.value.recoverable)` on the
hosted emulator: after a 20 s server outage with the device asleep, a wake and
8 s more, the connection manager is not in a recoverable state although the
page shows `connecting`. It failed in the December 5 nightly
([run 47524695976](https://github.com/kzahel/yepanywhere/actions/runs/47524695976))
and in the first attempt of the `android-v0.1.5` tag run
([run 47816338300](https://github.com/kzahel/yepanywhere/actions/runs/47816338300)),
with every other instrumented and live test passing; most runs in between
passed.

Not fixed in place: it was hit while releasing 0.1.5, whose changes do not
touch app code. Compare the pulled `live-failures/` artifact's native phases
with a passing run to tell whether the manager reaches FAILED (retry
exhaustion) before the assertion, which would make the fixed 8 s wait a race
with the retry budget rather than a product regression. Prefer awaiting the
recoverable state over a fixed sleep if so; a rerun passing does not resolve it.

Found 2026-12-07 while releasing Android 0.1.5 to Play production.
