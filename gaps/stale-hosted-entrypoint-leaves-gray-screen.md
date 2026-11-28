# Stale hosted HTML can leave a gray screen after its bundles expire

On 2026-11-23, a relay Inbox tab on a Pixel 9 running Chrome 157 stayed
gray after returning to the foreground. DevTools found a completed, visible
document with zero children under `#root`, no loading UI, and a background
paint. The document reported a `back_forward` navigation. HTML arrived in
47 ms and the load event finished at 222 ms.

The document referenced `main-CINDhIZn.js` and `base-BtSUD7Z2.js`. The latter
received HTTP 200 with `Content-Type: text/html`. Chrome logged a module MIME
error and the app never mounted. Independent requests to both old asset URLs
returned bytes identical to the current SPA HTML. An ordinary reload picked
up the current entrypoint and dependency, received JavaScript for both, and
restored the Inbox with first contentful paint at 388 ms.

The latest hosted deploy includes the current build and copies assets listed
in the preceding deployment's manifest. The new manifest describes only the
current build. A bundle unique to a build can disappear after two subsequent
deploys. The incident confirms that a browser can still use HTML referencing
expired assets. The navigation timing recorded service-worker involvement.
The reason this navigation received the older document is still unknown.
[Retention script](../packages/client/scripts/retain-previous-asset-generation.mjs) ·
[Asset-generation contract](../topics/client-asset-delivery.md#deployment-generations)

Reproduce with an old hosted entrypoint and a missing static module dependency
that receives the SPA fallback. Verify that the page either renders with its
retained assets or recovers once with fresh HTML and preserves the route and
draft. If startup still fails, the initial HTML needs to offer a recovery action.
Choose a retention window and an HTML-level failure response before changing
the deployment. The [background reconnect gap](background-relay-reconnect-blank-page.md)
records a tab whose app was already issuing session requests while blank. The
shorter 5–10 second blackouts also need their own trace before attribution.

## 2026-11-28 Android emulator reproduction and cause breakdown

Reproduced against `packages/client/dist-remote` and `sw.js` (`SW_VERSION`
`1.0.11`) with four relay-connected YA hosts on Chrome 133 in an Android 36
Pixel 7 emulator (`adb reverse` to a local relay and Cloudflare-Pages-shaped
static server):

1. **One demonstrated path to `back_forward` + SW restore on mobile return:**
   Four open relay tabs consume ~270–370 MB RSS per sandboxed renderer
   (~1.2–1.5 GB total) with background `oom_score_adj` 250–900. Killing a
   background renderer with `kill -9` and foregrounding the tab triggers a
   silent Chrome restore reporting `navigation.type === "back_forward"` and
   `workerStart > 0` through `sw.js`. This demonstrates one way a killed
   background renderer enters that restore path; it does not by itself prove
   what evicted the Pixel 9 tab or why the Pixel 9 incident received an older
   HTML document.
2. **Permanent flat gray screen (expired assets + immutable SPA fallback):**
   Confirmed live on `https://latest.yepanywhere.com/assets/does-not-exist-probe.js`:
   Cloudflare Pages serves the SPA HTML fallback (`HTTP 200`,
   `Content-Type: text/html; charset=utf-8`) with
   `Cache-Control: public, max-age=31536000, immutable` because
   [public/_headers](../packages/client/public/_headers) matches `/assets/*`
   on `200` fallback responses. Reproducing this on a killed `/inbox` or
   session tab leaves `#root` empty with a pure flat `#2f2f2f` background, no
   progress bar, and no loading UI forever because the static module graph
   fails before `remote-main.tsx` or `ErrorBoundary` mounts. On `/new-session`,
   the same failure leaves `#yep-preboot-composer` stuck on `"Loading…"` once
   HTML and render-blocking CSS arrive. On desktop, resident tabs typically hit
   missing chunks later during dynamic route imports where the already-mounted
   `ErrorBoundary` renders an error/reload card instead of a blank page.
3. **Temporary 10s+ pure flat background on `new-session` (navigation/CSS
   stall during tab restore):** Killing a background `new-session` renderer and
   foregrounding it while `sw.js`'s `fetch(event.request, { cache: "no-cache" })`
   is stalled (6s server delay or 10s `iptables` TCP `DROP`) reproduces a pure
   flat background with no visible Chrome progress bar and no loading indicator
   for the entire stall (`responseStart: 11362ms`), after which the full page
   appears. The TCP-drop test establishes the stalled-navigation symptom;
   attributing a specific live phone stall to QUIC vs Wi-Fi resume would need
   a transport trace. `sw.js` currently has no timeout/fallback before
   `.catch(() => fetch(event.request))`, and render-blocking stylesheets in
   built `remote.html` also hold `#yep-preboot-composer` until CSS arrives.
4. **Live-tab controls and remaining uncertainty:** Plain live tab switches
   across four tabs (~20–150 ms), Doze/sleep while processes stay alive,
   `Page.setWebLifecycleState("frozen")` with 200 background appends, and
   `iptables` relay WebSocket blackholes on an already-mounted tab did not
   produce a 10s+ blank screen. Switching back to a live session tab before
   `MessageList` virtualization trimmed a 3.3 MB transcript (40–56 rows,
   18.8k–26.3k DOM nodes) did stall `rAF` for 2.0–2.8s (5.7s wall time in
   Blink layout/paint), dropping to 23 ms once virtualized to 3 rows. Because
   the API 36 emulator ships Chrome 133 while the Pixel 9 incident ran
   Chrome 157, a Chrome 143–157 Android compositor/tab-freeze stall on live
   non-reloaded tabs remains possible until a Pixel 9 DevTools trace captures
   `performance.getEntriesByType("navigation")[0]` during a 10s blackout.

Found 2026-11-23 while inspecting the affected phone tab before reloading it.
