# Hosted Boot Recovery And Asset Delivery

> Prevent blank gray screens on restored mobile and desktop remote-client tabs
> by returning real 404s (`Cache-Control: no-store`) for missing assets,
> retaining multiple deploy generations with strict integrity and size bounds,
> adding non-CSS-blocked HTML boot feedback with single-shot recovery, and
> bounding service-worker navigation stalls.

Topic: client-asset-delivery

Status: Implemented (2026-11-28; verified via unit tests, Wrangler Pages dev, Playwright E2E, and Android 36 Pixel 7 emulator Chrome 133; live `latest.yepanywhere.com` custom-domain smoke checks run automatically in `latest-remote-client.yml` on push to `main`)

Related:
- [Client Asset Delivery](../../topics/client-asset-delivery.md)
- Retired gap: `gaps/stale-hosted-entrypoint-leaves-gray-screen.md` (retired 2026-11-28 after implementation and Android emulator verification)
- [Background relay reconnect gap](../../gaps/background-relay-reconnect-blank-page.md)
- [Client Route Module Loading](096-client-route-module-loading.md)

## Problem Statement

On Android Chrome (reproduced on Android 36 Pixel 7 emulator Chrome 133 and
observed on Pixel 9 Chrome 157), keeping several hosted relay tabs open
(`https://latest.yepanywhere.com/-/relay/<host>/...`) consumes ~270–370 MB RSS
per sandboxed renderer (~1.2–1.5 GB across four tabs). Killing a background
renderer and foregrounding that tab demonstrates one path that triggers a silent
`back_forward` navigation through `sw.js` (the emulator does not prove what
evicted the Pixel 9 tab or why the Pixel 9 incident received an older HTML
document).

Two confirmed defects turn a restored navigation into a blank flat background
with no progress indicator:

1. **Permanent flat gray screen when an older entrypoint's chunks expire:**
   - `packages/client/scripts/retain-previous-asset-generation.mjs` writes a
     manifest containing only the current deploy's assets, so any chunk unique
     to build `N-2` disappears after two subsequent pushes to `main`.
   - `https://latest.yepanywhere.com/assets/<missing>.js` currently returns
     `HTTP 200`, `Content-Type: text/html`, and
     `Cache-Control: public, max-age=31536000, immutable` because Cloudflare
     Pages falls back to root `/index.html` (HTTP 200) and `public/_headers`
     matches `/assets/*` on that `200` fallback response.
   - When a restored tab loads stale HTML pointing at an expired static entry
     dependency (e.g. `base-*.js`), module evaluation fails before
     `remote-main.tsx` or `ErrorBoundary` mounts. `#root` remains empty
     (`#2f2f2f` forever) on `/inbox`, `/projects`, and session routes, and
     `#yep-preboot-composer` stays stuck on `"Loading…"` on `/new-session`.
   - On desktop, resident tabs typically hit expired chunks later during dynamic
     route imports where the already-mounted `ErrorBoundary` renders an error
     card.
2. **Temporary 10–30s+ pure flat background during navigation or CSS stalls:**
   - `packages/client/public/sw.js` intercepts every `mode === "navigate"`
     request with an unbounded `fetch(event.request, { cache: "no-cache" })`
     followed on error by a second unbounded `fetch(event.request)`, with no
     timeout and no shell fallback.
   - When navigation stalls (reproduced with 6s server delay and 10s `iptables`
     TCP `DROP`), Android Chrome displays a pure flat background with no visible
     progress bar and no loading UI until `responseStart` arrives.
   - In addition, Vite emits render-blocking `<link rel="stylesheet">` tags in
     `<head>` ahead of `<body>`. While those external stylesheets stall, first
     paint and classic body scripts (including `#yep-preboot-composer` and any
     body-level boot watchdog) are blocked even after HTML arrives.

## Design Goals And Invariants

1. **Never leave a blank screen without feedback or recovery — even if CSS or JS stalls:**
   - The boot watchdog runs in `<head>` **before** any external stylesheet.
   - Production entry stylesheets (`<link rel="stylesheet">`) are loaded
     non-render-blocking (`<link rel="preload" as="style">` + `media="print"`
     promoted to `media="all"` on load) so `#yep-boot-shell` and
     `#yep-preboot-composer` paint immediately when HTML arrives; React waits
     for entry stylesheets to settle before mounting so there is zero FOUC.
   - Non-`/new-session` routes render a subtle, theme-matched inline loading
     shell inside `#root` if boot takes longer than ~300 ms (delayed CSS fade-in
     so fast loads do not flash).
   - If the entry module or entry stylesheet fails, or boot stalls before React
     actually commits, the document performs **at most one** state-preserving
     fresh-entry reload via `__ya_reload` (preserving full URL and preboot
     composer state), and renders an explicit themed recovery UI with a CSP-safe
     Reload button if offline, already retried, or the user is actively typing.
2. **Never interrupt active typing or IME composition on `/new-session`:**
   - Autofocus does not count as typing; real input/edit/composition state is
     tracked explicitly and persisted through `prebootComposer.ts`'s full
     stash format (preserving `draftKey` and `edited`, including intentional
     empty edits).
   - While the user is actively typing or composing, recovery never silently
     navigates away or removes the textarea; it keeps the same textarea in place
     and displays an inline status message + Reload button beside it.
3. **Never serve SPA HTML or immutable caching on missing `/assets/*`:**
   - Missing `/assets/*` paths on Cloudflare Pages return HTTP `404` with
     `Cache-Control: no-store` (verified empirically in `wrangler pages dev`
     using scoped `assets/404.html` + `_headers`), while non-asset SPA routes
     retain root `/index.html` fallback.
4. **Keep multiple deploy generations alive within strict, fail-closed bounds:**
   - Multi-generation retention preserves complete generations with verified
     size, SHA-256, and path-derived content type, rejects conflicting bytes at
     reused immutable URLs, enforces explicit deployment file/asset/byte caps
     (including `.map` files), and serializes CI promotion so superseded SHAs
     cannot overwrite newer deploys.
5. **Bound navigation stalls in `sw.js` without poisoning non-SPA routes:**
   - Only recovery-capable build-owned app HTML (identified by an explicit
     `<meta name="ya-app-shell" ...>` marker in `<head>`, outside comments) on
     a strict scope-relative SPA allowlist is cached, with an explicit `24-hour`
     expiry (strictly inside the 7-day retention window).
   - Extensionless `/design` and `/play`, `/login`, `__ya_reload`, `/share/*`,
     `/api/*`, private/attachment responses, and unknown paths are never cached
     as the SPA shell and never receive it.
   - All SW cache/preload bookkeeping fails open so storage errors never break
     `clients.claim()` or live navigations.

## Implementation Plan

### 1 — Cloudflare Pages Missing-Asset 404, Multi-Generation Retention, And Serialized Promotion

**Files:**
- `packages/client/scripts/retain-previous-asset-generation.mjs`
- `packages/client/scripts/retain-previous-asset-generation.test.ts`
- `packages/client/public/_headers`
- `packages/client/scripts/hosted-asset-headers.test.ts`
- `.github/workflows/latest-remote-client.yml`

**Changes:**
1. **Scoped `/assets/404.html` and verified `no-store` headers on misses:**
   - Empirically verified against local `wrangler pages dev` (Cloudflare's
     Pages asset router): placing `dist-remote/assets/404.html` while keeping
     root `dist-remote/404.html` absent causes:
     - `GET`/`HEAD /assets/<existing>.js` → `200`, `Cache-Control: public, max-age=31536000, immutable`
     - `GET`/`HEAD /assets/<missing>.js` and `/assets/nested/<missing>.js` → `404`, `Cache-Control: no-store` (Pages strips immutable caching on 404 responses automatically with zero Worker invocations)
     - `GET /-/relay/macbook/inbox` → `200`, root `/index.html` SPA fallback
   - Add explicit detach + `no-store` rules in `packages/client/public/_headers`
     for `/assets/404.html` and `/assets/404` (`! Cache-Control` followed by
     `Cache-Control: no-store`) so direct requests to those paths never receive
     `immutable` either.
   - Reserve `assets/404.html` in `retain-previous-asset-generation.mjs`: skip
     it in `collectAssetFiles()`, reject any manifest listing it, and write
     `dist-remote/assets/404.html` after collecting current assets.
   - Gate verification on `GET` and `HEAD` checks against real
     `wrangler pages dev` for existing assets, missing and nested assets, direct
     `/assets/404.html`, `/design`, and SPA deep links.
2. **Multi-generation retention (`schemaVersion: 3`) with fail-closed integrity and caps:**
   - Upgrade `asset-generation.json` to `schemaVersion: 3`:
     - `schemaVersion: 3`
     - `generatedAt`: ISO-8601 UTC timestamp
     - `commitSha`: optional Git commit SHA (passed via `--commit-sha` in CI)
     - `assets`: sorted current-generation asset metadata
       (`{ path, size, sha256, contentType }`)
     - `retainedGenerations`: array ordered newest-first of
       `{ generatedAt, assets }`, where each retained asset is owned by the
       newest prior generation that needs it (deduplicated against `current` and
       newer retained generations).
   - Accept `schemaVersion: 1` and `2` as valid transition inputs so live
     `latest.yepanywhere.com` migrates without `--bootstrap`. Document that a
     v2 predecessor manifest describes only its current generation (`N-1`), so
     the first v2→v3 publish retains `N-1` and subsequent publishes accumulate
     the full multi-generation window. For v1 path-only manifests (which lack
     prior digests), compute `{ size, sha256, contentType }` from the verified
     downloaded bytes when populating v3 `retainedGenerations`.
   - **Strict metadata and integrity checks:**
     - Validate every manifest entry's `contentType` matches
       `assetContentType(path)`.
     - Before skipping any prior asset whose `path` already exists in `current`
       or a newer retained generation, verify identical `{ size, sha256, contentType }`;
       fail closed on any disagreement (reused immutable URLs must never change
       bytes).
     - Require exact HTTP `200` (not arbitrary `response.ok`), bounded per-fetch
       timeout (`30_000 ms`), manifest byte cap (`5 MiB`), and per-asset byte
       cap (`24 MiB`, below Cloudflare Pages' 25 MiB limit).
     - Require a fresh build output tree: fail if `asset-generation.json`
       already exists in `distPath` before running, preventing a partial retry
       from promoting retained files into `current`.
   - **Explicit limit precedence (counting complete Wrangler upload):**
     - Hard limits (configurable via CLI):
       - `--max-deployment-files` (default `15_000`, counting **all** files in
         `distPath`, including `.map` source maps and root files, leaving 5,000
         headroom below Cloudflare Pages' 20,000 limit; current build is ~1,551
         files: 866 runtime + 672 `.map` + 13 other)
       - `--max-total-assets` (default `5_000` runtime assets in manifest)
       - `--max-retained-bytes` (default `134_217_728` = 128 MiB)
       - `--max-asset-bytes` (default `25_165_824` = 24 MiB)
       - `--max-age-hours` (default `168` = 7 days)
       - `--max-generations` (default `20` prior generations)
     - **Precedence:** Mandatory floor is `current + N-1`. If `current` alone or
       `current + N-1` violates `maxDeploymentFiles`, `maxTotalAssets`,
       `maxRetainedBytes`, or `maxAssetBytes`, **fail publication** with an
       explicit diagnostic (never silently violate a cap or drop `N-1`). For
       older generations (`N-2` … `N-k`), accept each generation atomically
       newest-first only while it satisfies age, generation count, deployment
       file count, total asset count, and retained byte caps; stop at the first
       generation that exceeds any cap so no generation is ever half-retained.
3. **Serialize CI promotion (`.github/workflows/latest-remote-client.yml`):**
   - Set `concurrency.cancel-in-progress: false` so active Wrangler publishes are
     never cancelled mid-upload.
   - Pass `--commit-sha "$HEAD_SHA"` to `retain-previous-asset-generation.mjs`.
   - Before running retention and again right before `wrangler pages deploy`,
     read live `asset-generation.json`'s `commitSha` (if present): if `HEAD_SHA`
     is strictly an ancestor of an already-deployed `commitSha` (a delayed older
     CI run completing out of order), skip deployment cleanly instead of
     overwriting a newer production build; if the predecessor manifest changed
     between retention and upload, fail so the job does not publish over a
     different predecessor.
   - Assert `test -f packages/client/dist-remote/assets/404.html` and
     `test ! -e packages/client/dist-remote/404.html`.

**Tests:**
- `retain-previous-asset-generation.test.ts`: v2→v3 transition, multi-generation
  chaining across 3+ deploys, asset disappearing and reappearing across
  generations, conflicting metadata at a reused path (fails closed), limit
  precedence (`N-1` over hard cap fails; `N-2` pruned atomically by age, count,
  deployment files including `.map`, and bytes), dirty-output rejection,
  `assets/404.html` creation/reservation, exact `200` status requirement, and
  invalid path-vs-contentType rejection.
- `hosted-asset-headers.test.ts`: verify `_headers` rules for `/assets/*`,
  `/assets/404.html`, `/assets/404`, and mutable entrypoints.
- Wrangler Pages dev verification (`GET` and `HEAD` for existing asset, missing
  asset, nested missing asset, `/assets/404.html`, `/design`, SPA deep link).

### 2 — Non-CSS-Blocked HTML Boot Shell And Single-Shot Stale-Entrypoint Recovery

**Files:**
- `packages/client/preboot/boot-recovery.js` (new, bundled by esbuild)
- `packages/client/vite-plugin-boot-recovery.ts` (new, runs after
  `prebootComposerPlugin()` and before `cspPlugin()`)
- `packages/client/vite.config.remote.ts` and `packages/client/vite.config.ts`
- `packages/client/src/lib/bootRecovery.ts` (boot commit notification,
  stylesheets-ready promise, `__ya_reload` cleanup helper, typed globals)
- `packages/client/src/lib/prebootComposer.ts` (shared stash helper exposed to
  preboot scripts so account/edit metadata is always preserved)
- `packages/client/preboot/new-session-composer.js` (track real user edits &
  IME composition state; never treat autofocus alone as typing)
- `packages/client/src/components/BootCommitNotifier.tsx` (new tiny component
  calling `markBootMounted()` in `useLayoutEffect` and stripping `__ya_reload`
  via React Router `useNavigate(..., { replace: true })` so router location
  stays in sync)
- `packages/client/src/remote-main.tsx` (wait for non-blocking entry CSS to
  settle before `renderApp()`, mount `<BootCommitNotifier />`)
- `packages/client/src/local-entry.ts` & `packages/client/src/main.tsx`
  (report `import("./main")` failure to boot recovery, wait for entry CSS, mount
  `<BootCommitNotifier />`)
- `packages/client/src/components/ErrorBoundary.tsx` (use cache-busting
  `buildFrontendReloadUrl` on Reload Page so manual reload bypasses stale HTML)
- Unit tests + Playwright E2E spec (`packages/client/e2e/hosted-boot-recovery.spec.ts`)

**Changes:**
1. **Non-render-blocking entry stylesheets + `<head>`-first watchdog:**
   - In production builds (`command === "build"` only — untouched in `vite dev`
     so HMR is completely unaffected), `vite-plugin-boot-recovery.ts`:
     - Injects `<meta name="ya-app-shell" content="<buildId>">` into
       `remote.html` and `index.html` (never `design.html` or `play.html`).
     - Rewrites Vite's emitted `<link rel="stylesheet" ... href="/assets/...">`
       tags into:
       `<link rel="preload" as="style" crossorigin href="...">` +
       `<link rel="stylesheet" media="print" data-ya-app-css crossorigin href="...">`
       + `<noscript><link rel="stylesheet" crossorigin href="..."></noscript>`.
     - Tags the generated entry `<script type="module" ... src="/assets/...">`
       with `data-ya-entry` so the error handler filters strictly to the entry
       module.
     - Injects minimal critical CSS in `<head>` for `#yep-boot-shell` (centered
       spinner + `"Loading…"` with `opacity: 0` + `300ms` delayed fade-in so
       fast loads never flash, plus `prefers-reduced-motion`) and
       `#yep-boot-recovery` (explicit error card + Reload button) and inline
       preboot composer recovery bar.
     - Injects the bundled `preboot/boot-recovery.js` `<script>` in `<head>`
       **before** any external stylesheet link (after the inline theme script),
       so the watchdog and stylesheet-promotion listeners start immediately
       without waiting on network CSS.
     - Injects `<div id="yep-boot-shell" role="status" aria-live="polite">...</div>`
       inside `<div id="root">...</div>` (running after `prebootComposerPlugin()`
       has matched `<div id="root"></div>`, and before `cspPlugin()`'s `post`
       pass hashes every inline `<script>`).
   - As each `data-ya-app-css` stylesheet loads (or if `link.sheet` is already
     populated from memory cache), `boot-recovery.js` flips `link.media = "all"`
     and resolves a shared `window.__yaWaitForAppCss()` promise. On stylesheet
     `error`, it triggers the boot-failure path immediately.
   - `remote-main.tsx` and `main.tsx` await `waitForAppCss()` before
     `createRoot(rootElement).render(app)` so React never renders unstyled DOM
     (zero FOUC), while `#yep-boot-shell` and `#yep-preboot-composer` paint and
     accept typing immediately even when external CSS stalls!
2. **Scoped failure detection & true React commit handoff:**
   - Capture-phase `window` `error` listener reacts ONLY to:
     - `<script data-ya-entry>` load/transitive-import failures (`404`, `200 text/html`
       MIME error, network error), and
     - `<link data-ya-app-css>` stylesheet load failures.
   - Also exposes `window.__yaReportBootError(reason)` so `local-entry.ts`'s
     `import("./main").catch(...)` reports entry load failures explicitly.
   - Speculative `<link rel="modulepreload">` failures, optional background SW
     registration errors, and post-mount lazy route errors are NOT treated as
     entry boot failures (they remain owned by `RouteModule` / `ErrorBoundary`).
   - Visibility-aware boot timeout (`10_000 ms` while
     `document.visibilityState === "visible"`, deferred while hidden).
   - Watchdog and listeners remain active until `<BootCommitNotifier />` runs
     its `useLayoutEffect` on actual React DOM commit (NOT at `root.render()`).
     In that same commit effect, `<BootCommitNotifier />` strips `__ya_reload`
     via React Router `navigate(..., { replace: true })` so `useLocation()` stays
     in sync and the single owner removes `__ya_reload` only after a real
     commit.
3. **Typing-safe recovery & single-shot loop guard:**
   - In `preboot/new-session-composer.js`, track `isComposing` (`compositionstart`/
     `compositionend`) and `lastUserInputAt` on actual `input` events (never
     using autofocus alone). Reuse `prebootComposer.ts`'s full `stashComposer`
     persistence (preserving `draftKey` and `edited`, including intentional
     empty edits).
   - Loop guard in `sessionStorage` (`yep-boot-recovery-v1`): allows at most
     **one** automatic `location.replace(reloadUrl)` (adding
     `__ya_reload=<Date.now()>`, preserving `pathname`, existing query params,
     and `hash`) when:
     - `navigator.onLine !== false`,
     - the current URL does NOT already contain `__ya_reload`,
     - no automatic recovery ran for this `routeKey` within the last 60s, AND
     - the user is NOT actively typing or composing in `#yep-preboot-composer`.
   - When auto-reload is unsafe or ineligible (user is typing/composing,
     offline, already retried, or post-reload failure):
     - If `#yep-preboot-composer` is present and the user has typed or is
       composing, **keep the textarea in place and focused** and render an
       inline status message + CSP-safe **Reload** button inside the preboot
       status area (stashing full draft metadata when clicked).
     - Otherwise, render `#yep-boot-recovery` with a clear reason and a CSP-safe
       **Reload** button (wired via `addEventListener("click")`, zero inline
       `onclick`), hiding `#yep-preboot-composer` only after stashing if no
       active typing is in progress.
4. **`ErrorBoundary.handleReload` cache-busting:**
   - Update `ErrorBoundary.handleReload` to navigate via
     `location.replace(buildFrontendReloadUrl(window.location.href, String(Date.now())))`
     (falling back to `window.location.reload()` if URL construction fails) so
     reloading after a dynamic-import mismatch on desktop/mobile always bypasses
     stale cached HTML.

**Tests:**
- Unit tests for boot-recovery state machine, loop prevention, typing/IME
  safety, stylesheet promotion, and built `remote.html` / `index.html` CSP hash
  verification.
- Playwright E2E (`packages/client/e2e/hosted-boot-recovery.spec.ts`) against
  built `dist-remote`:
  1. Transitive `base-*.js` returning `404` and separately returning `200 text/html`
     triggers exactly one `__ya_reload` recovery, preserves route + query + hash
     + draft, cleans `__ya_reload`, and mounts with zero CSP violations.
  2. Module evaluation error vs persistent failure after `__ya_reload` stops
     without looping and renders `#yep-boot-recovery` with working Reload
     button.
  3. Fast HTML + stalled CSS (`5s` delay): `#yep-boot-shell` (on `/inbox`) and
     typeable `#yep-preboot-composer` (on `/new-session`) appear immediately
     without waiting for CSS, then hand off cleanly without FOUC once CSS
     arrives.
  4. Active sequential typing & IME composition during timeout/failure keeps
     the same textarea alive, preserves every typed prefix after paint, and
     offers non-destructive inline Reload.
  5. `ErrorBoundary` Reload Page navigates with `__ya_reload`.
  6. Existing `new-session-preboot-composer.spec.ts` passes unchanged.

### 3 — Harden Service Worker Navigation Restores

**Files:**
- `packages/client/public/sw.js`
- `packages/client/src/__tests__/serviceWorkerFrontendReload.test.ts`
- Real-SW browser test in `packages/client/e2e/hosted-boot-recovery.spec.ts`

**Changes:**
1. Increment `SW_VERSION` (`1.0.11` → `1.0.12`).
2. **Fail-open activation (`activate`):**
   - `event.waitUntil(Promise.all([self.clients.claim(), disableNavigationPreloadSafe(), cleanupOwnedShellCachesSafe()]))`.
   - Disable `navigationPreload` on activate (wrapped in `try/catch`) so
     explicit bounded fetches enforce `cache: "no-cache"` / `cache: "reload"`
     and abort semantics end-to-end without leaving dangling preload promises.
   - Scope cache names to registration pathname
     (`ya-nav-shell-v1:<scope.pathname>`) and prune only older
     `ya-nav-shell-*:<scope.pathname>` caches belonging to this registration's
     scope, failing open on storage errors.
3. **Strict SPA allowlist + verified recovery-capable shell caching:**
   - Keep `POST /share-target` and `GET /__ya-download/...` handlers ahead of
     navigation dispatch, unchanged.
   - Only handle same-origin `GET` navigations within `scopeUrl` with timeout/
     fallback; cross-origin or non-GET requests pass through unmodified.
   - Define `isAppShellRoute(url, scopeUrl)` using a strict scope-relative
     allowlist (`""`, `"/"`, `"/projects"`, `"/projects/..."`, `"/sessions"`,
     `"/sessions/..."`, `"/inbox"`, `"/agents"`, `"/issues"`, `"/git-status"`,
     `"/bang-commands"`, `"/devices"`, `"/devices/..."`, `"/settings"`,
     `"/settings/..."`, `"/new-session"`, `"/file-view"`, `"/activity"`,
     `"/provider-sign-in/..."`, `"/-/relay/..."`, `"/-/monitor"`,
     `"/-/preview"`). Explicitly excludes `/login`, `/login/...`, `/design`,
     `/design.html`, `/play`, `/play.html`, `/share/...`, `/remote/share/...`,
     `/api/...`, `/public-api/...`, `/assets/...`, `/__ya-download/...`, and
     unknown paths.
   - **Cache admission (`cacheVerifiedAppShellHtml`):** Inside `event.waitUntil(...)`,
     serialize per-scope cache updates through an in-memory promise queue and
     store a `200`, non-redirected, non-`private`, non-attachment `text/html`
     response for an allowlisted SPA route ONLY if its `<head>` (with HTML
     comments stripped) contains `<meta name="ya-app-shell" content="<hex>">`
     and the existing entry is not newer (ordered strictly by in-worker
     monotonic `X-YA-Shell-Nav-Seq` / `X-YA-Shell-Worker-Id` so same-ms ties
     and clock rollbacks stay deterministic, falling back to
     `X-YA-Shell-Started-At` across worker restarts). Store it under
     `new URL("./", scopeUrl).href` while preserving server
     `Content-Security-Policy` (`frame-ancestors`) and `Referrer-Policy`
     headers, plus `Cache-Control: no-store`, `X-YA-Shell-Cached-At`,
     `X-YA-Shell-Started-At`, `X-YA-Shell-Worker-Id`, `X-YA-Shell-Nav-Seq`, and
     `X-YA-Shell-Build`. Fail open on any Cache Storage / quota error.
   - **Cache expiry (`NAV_SHELL_MAX_AGE_MS = 24 * 60 * 60 * 1000`):**
     Before serving a cached shell, verify `X-YA-Shell-Cached-At` is present,
     non-future, and within `24 hours` (strictly inside Step 1's 7-day retention
     window). Expired or malformed entries are ignored and cleaned up via the
     same per-scope serialized queue after re-checking that no fresher shell
     replaced them concurrently.
4. **Bounded navigation fetch (`NAVIGATION_TIMEOUT_MS = 3500`, `CACHE_LOOKUP_TIMEOUT_MS = 300`):**
   - Track network elapsed budget using a monotonic clock (`performance.now()`
     with `Date.now()` fallback) so backward wall-clock jumps never extend
     retry budgets.
   - **Forced reload (`isLoginRoute` case-insensitive `/login` and `/login/*`, or `__ya_reload`):**
     - Run bounded `fetch(event.request, { cache: "reload", signal })` covering
       both response headers and bounded initial HTML body reads
       (`MAX_APP_SHELL_BYTES = 256 KiB`) on all bootable app/login documents
       within a single `3500 ms` monotonic budget (at most one fast retry if
       the first attempt throws a network error with `>= 500 ms` remaining;
       never a second full 3.5s stall).
     - NEVER serve from or write to the SPA shell cache for `/login`, `/login/*`,
       or `__ya_reload`. Preserve real redirects (`3xx`) and real HTTP error
       responses (`4xx`/`5xx`) from the server. If network fails or stalls past
       budget (headers or body), return a self-contained themed `503` recovery
       HTML document (`Cache-Control: no-store`, no inline JS, properly
       HTML-escaped same-origin Retry `href` with `__ya_reload`).
   - **Ordinary `no-cache` navigation:**
     - Run bounded explicit `fetch(event.request, { cache: "no-cache", signal })`
       covering both response headers and bounded initial HTML body reads
       (`MAX_APP_SHELL_BYTES = 256 KiB`) within the same `3500 ms` monotonic
       budget.
     - Preserve real redirects (`3xx`) and real HTTP error responses from the
       origin.
     - If the network attempt times out or fails:
       - If `isAppShellRoute(url, scopeUrl)` and a fresh, verified cached shell
         exists in `ya-nav-shell-v1:<scope.pathname>` within the separate
         `300 ms` Cache Storage lookup timeout, return it immediately with
         `X-YA-Shell-Fallback: cache` (so the tab paints `#yep-boot-shell` /
         `#yep-preboot-composer` in `<= 3.8s`).
       - Otherwise, if a fast network error left `>= 500 ms` in the `3500 ms`
         monotonic budget, perform one immediate retry within the remaining
         budget.
       - If still unreachable, return the self-contained themed `503` recovery
         HTML document (worst-case `<= 3.8s` total across network + cache
         lookup on warm, expired, and cold caches alike).

**Tests:**
- `packages/client/src/__tests__/serviceWorkerFrontendReload.test.ts` with real
  `Request`/`Response`, mock Cache Storage, and fake timers covering:
  - `activate` fail-open preload disable + scope-local cache cleanup + `clients.claim()`
  - `/login`, `/LOGIN`, `/remote/login`, `?__ya_reload=...` using `cache: "reload"`,
    never receiving or writing a cached shell, and bounding stalled HTML bodies
  - extensionless `/design`, `/play`, `/share/...`, `/api/...`, unknown paths,
    comment-spoofed markers, `Cache-Control: private`, and
    `Content-Disposition: attachment` never admitted to `ya-nav-shell-v1`
  - warm valid shell fallback preserving server CSP & Referrer-Policy on
    stalled headers or stalled HTML bodies, expired shell (>24h) falling
    through to `503` recovery HTML with escaped same-origin Retry URL
  - monotonic retry budget remaining bounded when `Date.now()` steps backward
  - serialized per-scope cache writes (newer `startedAt` wins even under
    overlapping async reads) and expired-entry cleanup never deleting a
    concurrently written fresh shell
  - Cache Storage hangs/failures failing open within 300 ms without breaking navigation
  - preserving real `3xx` redirects and origin `4xx`/`5xx` responses
- Real-SW Playwright E2E in `packages/client/e2e/hosted-boot-recovery.spec.ts`
  covering real SW registration, warm cached-shell fallback under an HTTP stall
  (`X-YA-Shell-Fallback: cache`), and `/design.html` exclusion.

### 4 — Contract Updates, Upgrade-Boundary & Android Emulator Verification, And Gap Tracking

**Files:**
- `topics/client-asset-delivery.md` (document scoped `/assets/404.html`,
  v3 multi-generation retention bounds, non-CSS-blocked boot shell + single-shot
  recovery, and bounded SW navigation restores)
- Retired `gaps/stale-hosted-entrypoint-leaves-gray-screen.md` and updated
  `gaps/background-relay-reconnect-blank-page.md` to track the remaining
  live-tab Chrome 157 compositor/background-reconnect uncertainty.

## Verification Record (2026-11-28)

### Automated & Local Verification
- **Step 1 (Cloudflare Pages + v3 retention):** 16 unit tests (`retain-previous-asset-generation.test.ts`, `hosted-asset-headers.test.ts`), `typecheck:test`, and local `wrangler pages dev` `GET`/`HEAD` matrix (existing asset `200 immutable`, missing and nested missing asset `404 no-store`, direct `/assets/404.html` `no-store`, `/design` and SPA deep links `200`).
- **Step 2 & 3 (Boot recovery + SW navigation resilience):** Client/shared/relay unit tests, `serviceWorkerFrontendReload.test.ts`, `bootRecovery.test.ts`, `ErrorBoundary.test.tsx`, and Playwright E2E (`hosted-boot-recovery.spec.ts` including real-SW HTTP-stall fallback and `new-session-preboot-composer.spec.ts`).
- **Repo gates:** `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm console:scan`, and `node scripts/check-no-agent-attribution.mjs --range origin/main..HEAD` all passed.
- **Step-by-step Codex reviews:** Plan and Steps 1–4 reviewed via Yep Anywhere v0 API with Codex `gpt-6.2-sol` (`thinking: "on:high"`, bypass).

### Real Android Emulator Verification
Verified against freshly built `dist-remote` (`<meta name="ya-app-shell" content="097bda67f53fee5b">`) and `packages/client/public/sw.js` (`SW_VERSION = "1.0.12"`) on an Android 36 Pixel 7 emulator (`Chrome 133.0.6943.137`; temporary AVD `ya-verify-chrome-api36` deleted afterward):
- **A1 (LMK kill + expired `base-*.js` returning `200 text/html` on `/-/relay/host-alpha/inbox`):** auto-recovered once (`reloadDocHits: 1`, `expiredBaseHits: 1`), stripped `__ya_reload`, mounted (`responseStart: 62 ms`).
- **A2 (LMK kill + expired `base-*.js` returning `404` on `/-/relay/host-beta/new-session?...`):** auto-recovered once (`reloadDocHits: 1`, `expiredBaseHits: 1`), mounted (`responseStart: 18 ms`).
- **B (LMK kill + persistent `404` `base-*.js` on `/inbox`):** stopped after 1 auto-retry (`reloadDocHits: 1`), rendered `#yep-boot-recovery` (`recoveryReason: "entry-script-error"`), manual Reload button click mounted in `9 ms`.
- **C (LMK kill + 10 s HTML stall on `/new-session`):** `back_forward` navigation hit SW (`workerStart: 33 ms`), fell back to cached shell at `responseStart: 3795 ms`, and mounted cleanly at `4194 ms` instead of a 10 s+ blank screen.
- **D (LMK kill + 3.5 s entry CSS stall on `base-*.css`/`main-*.css` on `/new-session`):** at `1.5 s` while CSS was still stalled, `#yep-boot-shell` and `#yep-preboot-composer` were already painted and focused (`hasPreboot: true`, `prebootFocused: true`); React mounted cleanly without FOUC once CSS finished.

### Remaining Live Post-Deploy Confirmation (`latest.yepanywhere.com`)
1. Custom-domain `GET`/`HEAD` missing-asset `404` + `Cache-Control: no-store` smoke check (runs automatically in `.github/workflows/latest-remote-client.yml` on push to `main`).
2. Cold-cache and expired-cache (`>24h`) live navigation restore behavior on `latest.yepanywhere.com`.
3. Multi-publish dynamic chunk retention (`N-2` chunk served cleanly to an already-loaded older tab after two deploys).
