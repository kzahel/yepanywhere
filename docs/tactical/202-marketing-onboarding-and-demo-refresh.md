# 202 — Marketing, documentation, onboarding and interactive demo refresh

Status: completed (2026-12-06); all seven steps landed and deployed in
`site-v1.19.0`. Durable contracts live in
[website product communication](../../topics/website-product-communication.md).

This plan refreshes how Yep Anywhere presents itself to a new visitor and a
first-time user. It does not displace the
[roadmap's](../roadmap/README.md) highest priority, publishing the desktop and
mobile apps with continuous delivery; website work ships through its own
release path and never blocks a mobile or desktop cut.

## Problem

The public site, README and first-run experience lag the product:

- The repository still auto-closed every outside pull request, which
  contradicts asking the community for documentation and bug-fix help.
- Public pages carried factual drift: an obsolete Node.js floor, a privacy
  policy that described only API keys and Claude transcript storage, "Vhosts"
  naming the UI no longer uses, a legacy provider listed as an experimental
  integration, and distribution cards that predate the Chrome Web Store
  listing and Android Open testing.
- Delivered features — Agent Auth Router (AAR), multi-server use through the
  v0 Agent API, optional Machine Control, artifacts and sharing, limited
  users — have no public user guide
  ([documentation coverage gap](../../gaps/user-documentation-map-and-coverage.md)).
- The first-run wizard's remote-access copy predates the free end-to-end
  encrypted public relay, and it does not report which providers it found.
- There is no maintained comparison page, the news page stops before the
  Antigravity, AAR and mobile work, and marketing screenshots are captured by
  hand and show older UI.
- A visitor cannot try the interface without installing a server.

## Constraints

- No repository file may contain private AAR pool identifiers, account names,
  or private email addresses. Screenshot and demo fixtures use fictional
  projects and accounts.
- The demo and screenshots exercise real client components; they must not
  fork the UI into a marketing-only copy that drifts.
- Onboarding changes that add YA-novel default behavior follow
  [vanilla defaults](../../topics/vanilla-defaults.md); optional power-ups
  stay opt-in.
- Client copy changes follow [client development](../development/client.md)
  (English-only i18n additions); UI changes take final desktop and phone
  captures per [UI testing](../../topics/ui-testing.md).
- Competitive claims cite a dated source and say when they were checked.
- Each step lands as its own warning-free commit (`pnpm lint`,
  `pnpm format:check`, `pnpm typecheck`, plus `pnpm site:build` for site
  changes and `pnpm test` for source changes).

## Steps

### 1 — PR policy opening and factual accuracy fixes

Landed 2026-12-06.

- Delete `.github/workflows/triage-prs.yml`; add root `CONTRIBUTING.md`
  welcoming focused pull requests, asking for an issue or discussion before
  architectural changes or new runtime dependencies, linking the
  [minimalist runtime ethos](../../DEVELOPMENT.md#contribution-ethos-minimalist-runtime),
  listing the checks, and stating the `Contributing-model:` attribution rule
  enforced by `scripts/check-no-agent-attribution.mjs`. Link it from the pull
  request template, README and `DEVELOPMENT.md`.
- `install-npm.md`: Node.js `^22.16 || ^23.11 || >=24.10`, matching
  `package.json`.
- `features.astro`: the six distribution cards sit in an even three-column
  desktop grid, two columns on tablets and one on phones.
- `privacy.astro`: provider requests go through locally installed agent CLIs
  using existing subscriptions or configured API keys; transcripts live in
  each provider's native directory. Last updated December 6, 2026.
- `project-apps.md` and its navigation title: **Hosted apps** replaces
  "Vhosts" except where older servers are described.
- `index.astro`: the legacy Claude + Ollama route is excluded from the
  experimental provider list; `providers.md` keeps the legacy note.
- `distributions.ts`: the Chrome extension is available on the Chrome Web
  Store; Android is public through Google Play Open testing (177 countries
  and regions, France excluded) and iOS is in internal TestFlight.
- `providers.ts`: Antigravity notes match
  [the Antigravity topic](../../topics/antigravity.md).

### 2 — README and website positioning, plus missing feature guides

- Rewrite the README opening and the home page hero around the current
  product: every major coding agent on every device, server-owned sessions,
  free end-to-end encrypted relay, desktop and mobile apps.
- Add user guides under `site/src/content/docs/` with navigation entries for
  delivered behavior only, reusing reviewed facts from their owning topics:
  - Agent Auth Router routing ([topic](../../topics/agent-auth-router.md));
  - multiple servers and the v0 Agent API
    ([multi-machine](../../topics/multi-machine-architecture.md),
    [peer access](../../topics/peer-access.md),
    [HTTP v0](../../topics/http-api-v0.md));
  - optional Machine Control
    ([topic](../../topics/optional-computer-control.md));
  - artifacts and sharing
    ([active content](../../topics/active-content-security.md),
    [public shares](../../topics/public-share-persistence.md));
  - limited users ([topic](../../topics/limited-users.md)), separating
    pending template grants from delivered behavior.
- Move matching [settings documentation links](../../topics/settings-ui-placement.md#documentation-links)
  from topics to the new guides, and shrink the coverage gap accordingly.
- Reconcile the Chrome extension's "experimental" wording in
  `chrome-extension.md` and the home page with its published store status.

Landed 2026-12-06:

- README opening, feature list and provider table (Stable / Experimental /
  Read-only, including Antigravity platform limits and read-only Copilot CLI).
- Home page hero, proof strip, FAQ, mobile and extension copy, plus a
  registry-driven **Beyond one host and one account** section.
- Catalog entries `server-connections-agent-api`, `agent-auth-router`,
  `isolated-artifacts`, `machine-control` and `limited-users`; sharing and
  device control now point at their new guides; the Chrome side panel is
  `stable` with a relay-only note.
- Guides `agent-auth-router`, `multi-server-and-agent-api`, `machine-control`,
  `artifacts-and-sharing` and `limited-users` with navigation entries;
  `providers.md` adds CodexOSS, read-only Copilot CLI and retired Gemini
  history. The website communication contract records the new claims.
- Remaining for this step: moving the matching settings documentation links
  in `packages/client` to the new guides, deferred to avoid colliding with
  step 3's concurrent client work, and shrinking the coverage gap once those
  links land.
- Review fixes (2026-12-06): provider-first README/home opening with native
  app limits and a scoped "no provider proxy"; region-limited Android wording;
  Antigravity version, Provider Host and unavailable-capability limits;
  specific opt-ins instead of a blanket default-off claim; bounded v0 retry
  and router-inheritance promises; Device Bridge ADB and signaling; frozen
  share live-file fallback; limited-user visibility, freshness and firewall;
  conditional extension HTML previews and Slack lookup.

### 3 — first-run onboarding wizard polish

`packages/client/src/components/onboarding/` currently has Theme and Remote
Access steps.

- Replace the obsolete relay-URL requirement copy in `RemoteAccessStep` with
  the free end-to-end encrypted public relay path (username, password, done).
- Add a provider detection status step that reports which agent CLIs the
  server found and links setup guides for missing ones, using existing
  provider discovery — no new server route.
- Keep the theme step; offer optional power-ups (notifications, voice,
  Agent Auth Router) as opt-in links, default off.
- Add the relevant contract to the owning topic and cover the step order and
  skip behavior with a focused browser check.

Landed 2026-12-06: a skippable three-step wizard (detected coding agents with
setup links and optional feature pointers, theme, then Remote Access copy that
leads with the free end-to-end encrypted relay), with provider status probes
pinned to the originating source transport.

### 4 — comparison page, winter news and competitive docs

- Add a public `/compare` page built from a single data source, covering the
  first-party remote options and the closest community projects.
- Add a Winter 2026 entry to `/news` covering Antigravity, AAR, the v0 Agent
  API, the mobile apps, the Chrome Web Store listing and artifacts.
- Refresh `docs/competitive/feature-matrix.md`, `all-projects.md` and
  `docs/marketing.md`; create `docs/competitive/claude-code-remote-control.md`
  as the dated source behind the existing `claude-code-remote-control` page.

Landed 2026-12-06:

- `/compare` renders from `site/src/data/comparison.ts`: six differentiators,
  a nine-row table for Yep Anywhere, Claude Code Remote Control, Codex Remote
  Control, T3 Code, Paseo, Warp, Paradev, Happy and CosmoRemote with
  per-column sources and review dates, "Where other tools shine", explicit YA trade-offs and a
  method/corrections section. Linked from the home page Why section, the
  footer and the README; the contract is in the website communication topic.
- `/winter-2026` and its `/news` entry cover npm 0.7.0–0.15.1, Desktop 0.16.0,
  the Chrome Web Store listing, Android Open testing and open pull requests.
  The Device Bridge itself predates this window and is mentioned only as its
  own release line.
- The new Remote Control note records Anthropic's 2026-12-06 documentation:
  server mode with on-demand sessions (default capacity 32), optional
  worktrees and Pro eligibility make the February post's "cannot create
  sessions" and "Pro unsupported" claims historical.
- A Codex Remote Control note records OpenAI's 2026-12-06 Remote connections
  documentation: macOS and Windows ChatGPT desktop hosts, ChatGPT mobile
  controllers and rollout-dependent desktop-to-desktop control.
- Review fixes (2026-12-06): T3 columns use the October 3 source findings
  (forks, session import, scheduled tasks, opt-in restart continuation) and
  its December release assets; Claude Remote Control cross-session messaging;
  Paseo, Happy, CosmoRemote and Paradev qualifiers; Omnara and Emdash Classic
  descriptions; winter-post release facts (0.6.1 start, `usage_update`
  context meter, public extension 0.1.7, prompted desktop updates); and
  eligibility limits on Agent Auth Router, artifact previews and browser
  claims.
- `feature-matrix.md` is a current December matrix with the February snapshot
  left in Git history; `all-projects.md` star counts and licenses for the
  first-party and funded tables come from the GitHub API on 2026-12-06.

### 5 — repeatable marketing screenshot capture

- Add `scripts/capture-marketing-screenshots.ts`: Playwright against a
  fixture-backed local server with fictional projects, fixed viewport sizes,
  theme and clock, writing `site/public/screenshots/`.
- Regenerate the existing screenshot set and add any images steps 2–4 need.
- Present the regenerated images through the repository's artifact capture
  facility for review before committing them.

Landed 2026-12-06:

- `scripts/capture-marketing-screenshots.ts` (implementation in
  `packages/client/scripts/marketing-screenshots.ts` and
  `marketing-fixtures.ts`) boots a disposable fixture server on a free port
  with its own data directory, HOME and provider stores, three fictional Git
  repositories (`acme-api`, `northstar-web`, `mobile-kit`) with history and
  uncommitted changes, and Claude Code, Codex and Antigravity transcripts.
  Browser overlays supply pending approvals, a running session, provider
  sign-in and a connected `alex-dev` relay, and show paths under a fictional
  home. A capture writes nothing if the real temporary path reaches the page.
- The eleven product screenshots are regenerated at 1280 x 800 and 390 x 844,
  device scale 2, dark theme, quantized to 27–145 KB each; the unused
  `response.png` is deleted. Hardware and extension captures are unchanged.
- The contract lives in
  [website product communication](../../topics/website-product-communication.md#product-screenshots).
- Observed while capturing: compact sidebar rows carry no provider badge (the
  inbox and session header do), and Antigravity history reports no human-turn
  time, so history-only Antigravity sessions file under the sidebar's Older
  section; the capture fills that time for the fixture.

### 6 — static interactive product demo

- Add a zero-backend `/demo` route that renders real client UI components
  over a scripted in-browser transport: a fictional project, a running
  session that streams, an approval, a diff and a completed session.
- The scripted transport implements the client's existing transport
  interface; it adds no demo branch inside production components.
- Keep the demo bundle out of the main site payload and verify sequential
  typing in its composer against the 100 ms target.

Landed 2026-12-06 (contract:
[interactive demo](../../topics/website-product-communication.md#interactive-demo)):

- `packages/client/demo.html`, `vite.config.demo.ts` and `src/demo/` build a
  separate `dist-demo` bundle with hash routing; the Pages workflow publishes
  it at `/demo/`. `DemoConnection` implements the connection and source
  transport interfaces over `DemoWorkspace`, an in-memory server answering
  the client's API paths and emitting session and activity stream events.
  Production code gains only a generic `banner` slot on `NavigationLayout`.
- `scripts/demo-fixtures.ts` captures the fixture from the step 5 fictional
  workspace through the real server, including scripted continuations seeded
  as extra transcripts, with a privacy gate on the output.
- Home hero CTA, footer, README, Winter 2026 post and privacy page link or
  describe the demo; the built-site validator treats `/demo/` like `/remote/`
  and checks its entry for analytics and external resources.
- `e2e/demo.spec.ts` (`test:e2e:demo`) covers the flows, network and console
  cleanliness and composer typing during a streamed reply.
- Found while testing: the phone Source Control diff modal crashes on a hunk
  whose height is near the viewport's, in the real client as well
  ([gap](../../gaps/phone-diff-hunk-layout-update-loop.md)).
- Review fixes (2026-12-06): in-memory composer history and no IndexedDB,
  foreign `storage` events filtered and a notice when isolation cannot be
  installed; a `browserPush` source capability so Notifications and Devices
  register no service worker; hash-aware raw hrefs (`toBrowserAppHref`,
  including server-rendered file links) and captured file-viewer data; review
  preview and submission; a compact demo `orders.ts` so no acme-api diff
  crashes on a 375 × 812 phone; prompts held behind a pending approval, new
  session replies that start at once, timers stopped on `pagehide`; pinch
  zoom and safe-area clearance; Pages checks the demo's asset base.

### 7 — integration, verification and website deployment

Landed 2026-12-06:

- Repointed matching in-app documentation links (`ProvidersStep`,
  `AgentAuthRouterControls`, `MachineControlSettings`, `EmulatorSettings`,
  `ArtifactSettings`, `RemoteAccessSettings`, and `UsersSettings`) to the new
  public guides under `site/src/content/docs/`, and trimmed the resolved items
  from [documentation coverage](../../gaps/user-documentation-map-and-coverage.md).
- Updated `docs/distribution/chrome-extension/README.md` with Chrome Web Store
  `0.1.7` live status and `docs/roadmap/README.md` with Plan 202 completion.
- Ran full lint, format, typecheck, unit tests, demo E2E, remote and demo Vite
  builds, and `pnpm site:build` after rebasing onto `origin/main`.
- Published `site-v1.19.0` via `scripts/release-website.sh` and verified live
  routes including `/`, `/compare`, `/winter-2026`, `/demo/`, `/remote/`, and
  the five new `/docs/*` guides.
