# Website Product Communication

> The public website explains shipped Yep Anywhere behavior honestly: the
> homepage tells the product story, the feature catalog owns capability claims,
> and public docs teach supported user journeys.

Topic: website-product-communication

Related:

- [`docs/tactical/077-website-feature-catalog-and-public-docs.md`](../docs/tactical/077-website-feature-catalog-and-public-docs.md)
- [`site/src/data/features.ts`](../site/src/data/features.ts)
- [`site/src/data/providers.ts`](../site/src/data/providers.ts)
- [`site/src/data/distributions.ts`](../site/src/data/distributions.ts)

## Public surface ownership

- The homepage is selective. It states the primary outcome, local execution
  boundary, trust model, and next steps, then renders a small set of registry-
  selected feature highlights.
- The homepage's primary promise is full access to supported agents and
  workflows from every device through the browser. Server-owned persistence is
  supporting proof, not the headline outcome, and the remote experience must
  not be framed as a cut-down phone companion.
- The first viewport identifies subscription-plan support as a primary benefit.
  Yep Anywhere launches the official Claude Code or Codex process and uses its
  active provider-managed authentication. Public copy must not imply that Yep
  Anywhere grants plan eligibility, bypasses provider limits, or prevents an
  API-key or pay-as-you-go configuration from incurring provider charges.
- The default workflow should feel familiar to people who already use Claude
  Code or Codex in a CLI or desktop app. Advanced coordination, review,
  sharing, voice, and device-control capabilities are product depth, not new
  concepts a first-time user must learn before starting.
- The application interface is available in English, Chinese, Spanish, French,
  German, and Japanese. The public website remains English-only until its
  dedicated localization roadmap includes translated routes, navigation,
  metadata, and an accessible language switcher; do not imply that the website
  is already localized.
- A prominent “Why Yep Anywhere?” section explains the combination that sets
  the product apart: multi-agent workflow breadth, a full browser client on
  every device, complete session and tool-call visibility with an optional
  condensed conversation view, local data ownership, direct and self-hosted
  access, and an end-to-end encrypted relay. Phrase landscape
  claims as what the project survey found, not as an unprovable guarantee that
  no competitor can ever match an individual feature.
- `/features` is the canonical public catalog of shipped capabilities. A
  capability is included once and rendered from the feature registry.
- `/docs` is the canonical user guide. Internal topics, architecture notes,
  tactical plans, and historical proposals are evidence for authors but are
  not published as customer documentation.
- News posts remain dated history. Current calls to action should point at the
  canonical catalog or docs when a dated article's product state has moved on.
- `/compare` is the public competitive comparison. It renders from
  `site/src/data/comparison.ts`, carries a visible checked-on date, and links
  every column to the dated review in `docs/competitive/` (or vendor
  documentation) behind it, with that review's date. A cell the review did not
  confirm reads "Not established" rather than a guessed absence. The page
  states where other tools are ahead and what Yep Anywhere does not do as
  prominently as its own distinctions, and keeps first-party remote options
  described positively. The data file and `docs/competitive/feature-matrix.md`
  are updated together. The home page Why section, the shared footer and the
  README link to it; it is not in the primary header navigation.
- The README stays concise and links to the public catalog/docs rather than
  maintaining another exhaustive inventory. Its opening leads with the
  supported providers (stable Claude Code, Codex, and Antigravity, plus the
  experimental integrations by name), access from any modern web browser and
  server-owned sessions. Native apps follow with their platform and
  distribution limits:
  desktop beta for macOS and Windows, iOS live on the Apple App Store in
  supported regions (173 countries and regions, excluding France and China
  mainland; iOS 17+), Android live on Google Play in supported regions (177
  countries and regions, excluding France).
  Do not claim every coding agent or every device. "No provider proxy" is scoped
  to ordinary direct provider sessions, because the optional Agent Auth Router
  forwards inference for routed sessions. The provider table labels each
  integration Stable, Experimental or Read-only.

Green uppercase eyebrow labels use the platform system sans at real 700 weight
with one shared restrained-tracking rule. Individual pages may own their local
spacing around the label but do not redefine its face, size, weight, tracking,
case, or color. Mixed-case display headings remain in the site's Inter face.

## Registry contract

The site has three editorial registries with distinct meanings:

- **Features** describe shipped user capabilities. `stable` means the public
  workflow is supported for its stated availability; `experimental` means it
  is shipped but may have rough edges or narrower maturity. Optional or opt-in
  exposure is an availability note, not an experimental status. Project Queue,
  for example, is stable and optional.
- **Providers** describe the integration maturity of agent backends. A stable
  provider is expected to support the primary session, streaming, approval,
  and diff workflow. Experimental provider capabilities vary and must not
  inherit blanket parity claims.
- **Distributions** describe ways to install or access Yep Anywhere. Their
  states are `available`, `beta`, and `development`.

These registries are editorial release claims, not runtime negotiation. They
must not replace server capability gates, provider adapter contracts, or
hosted-client compatibility checks.

Source Control is a stable feature. Its entry and guide present an inspection
and agent-direction workbench: working-tree and commit diffs, tracked-file
search and blame, and persistent line comments submitted as coherent
agent-session reviews. Its only direct repository mutations are explicit
fast-forward Pull and Push; Check remote updates observation without modifying
the working tree. Do not imply a general-purpose Git client with staging,
commit, branch surgery, integration, conflict resolution, discard, or recovery
controls.

Every registry entry has a stable id, concise public copy, an owning docs path,
and repository source references for review. A build fails on duplicate ids,
unknown relationships, missing docs destinations, nonexistent repository
source references, or an invalid status. A development-only distribution must
not have a download URL.

Repository source references are checked by a dedicated source-time validation
step before Astro bundles and prerenders the catalog. Rendered catalog modules
must not derive repository paths from their output location; bundling may move
them under `dist/`, while the validation script retains a stable repository
anchor.

Every server runtime provider id must map to one public provider entry, including
runtime aliases grouped under a single public integration. This build-time
coverage check prevents a shipped provider from disappearing from the website;
it is an editorial completeness check, not runtime capability negotiation.

Claude Gateway is an advanced opt-in route within the public Claude integration
and must be distinguished from ordinary first-party Claude routing. The legacy
Claude + Ollama compatibility runtime is deprecated and omitted from public
provider lists and documentation.

Pi is a shipped experimental provider. Public copy names its headless RPC
sessions, durable history, tools, models, thinking, compaction, fork support,
permission modes, tool approvals, and steering.

Antigravity is a first-class (`stable`) ACP provider, listed by default when
`agy` 1.5.13 or later is installed. The catalog and provider guide state its
paged native history with `session/resume`, model and thinking controls,
subagents, detached work, `/compact` and optional Agent Auth Router routing,
with their runtime limits: reload survival where the Provider Host is
available, permission modes as advertised by `agy` (Auto since 1.5.18), and
direct `agy usage` quota from 1.5.22. Fork, rewind and inline images or
documents are noted as not yet supported, alongside macOS and Linux x64
qualification and Windows support. It replaces the Gemini CLI provider, which
is fully removed (including past history viewing): public copy offers neither
Gemini CLI sessions nor their history.

The provider guide also documents two non-runtime or advanced paths. GitHub
Copilot CLI sessions are a read-only viewer: YA lists and follows existing
Copilot CLI transcripts and never starts or drives them. CodexOSS is an
advanced route for local Ollama/LM Studio models or a configured compatible
endpoint, grouped under the public Codex integration, with steering and
permission-mode controls.

Subscription-plan access is a stable Claude Code and Codex capability. The
feature registry and provider guide state that the official provider process
owns authentication and billing. Yep Anywhere may show normalized usage windows
when the provider exposes them, but missing usage data does not mean the plan is
unsupported and displayed limits are never presented as Yep Anywhere quotas.

Planned features are excluded from the feature catalog. A development-only
distribution may appear in an explicit platform-availability comparison so a
visitor is not misled, but it receives no download action or installation
instructions.

## Optional capability statements

The homepage's **Beyond one host and one account** section renders a fixed,
registry-selected list of optional capabilities from the feature registry with
clean title, summary, and guide link cards (without experimental badges or
footnote walls on the homepage); `/features` and each linked `/docs/*` guide
own the detailed status badges and availability caveats. Do not describe these
capabilities as uniformly default-off: name the specific opt-ins (pairing,
agent discovery, agent session commands, Machine Control, Device Bridge,
router connection, public sharing, limited users) and state that managed
artifact previews can run automatically on eligible clients. Each capability
has a canonical guide, and public copy keeps these boundaries:

- **Agent Auth Router** (`/docs/agent-auth-router`) is an optional,
  separately installed open-source companion
  (<https://github.com/kzahel/agent-auth-router>). Copy names native Claude,
  Codex and Antigravity routing, local socket or hosted HTTPS pairing,
  router-listed pool policies, cached quota with explicit refresh, and
  mid-session switching for Claude, Codex, and routed Antigravity, plus
  multiple routers per server, the `/routers` dashboard, and Windows hosted
  routers. It states local-socket routers need macOS/Linux servers, local
  unsandboxed launches,
  the router-host `agy` 1.5.22 floor for Antigravity quota collection, that
  switching stops the active process and has no automatic failover, and that
  the browser never receives credentials. Never name real accounts or pools.
- **Server Connections and the Agent API**
  (`/docs/multi-server-and-agent-api`) describe owner-initiated, directional
  pairing whose trusted-control grant permits OS-account execution on the
  target, over direct SRP with encrypted messages or the end-to-end encrypted
  relay. Server Connections and ordinary operator `/v0` reads are available by
  default, but no server gains access until paired; private agent discovery
  and agent session commands are separate default-off settings. The HTTP v0
  API is alpha and unstable. Idempotent retry is promised only with the same
  key and identical body while the target retains the receipt. Agent Auth
  Router inheritance applies only to same-provider creation by a local caller
  on the same server without an explicit routing override, and a pool policy
  may select a different account; peer launches use the target's routing.
  Do not imply automatic result delivery, onward routing or a sandbox.
- **Machine Control** (`/docs/machine-control`) is a default-off
  advertisement of a separately installed, signature-verified app that owns
  its own approvals and grants. YA does not install it, and offering it grants
  no access. Linux acceptance is limited to the tested x64 GNOME Wayland
  installed CLI and core desktop scope. Device Bridge streaming is a distinct,
  experimental review surface for Android devices/emulators, iOS Simulators
  and ChromeOS host aliases; it is not a native mobile companion app. Setup
  copy requires ADB on the server, including for simulator-only use, names the
  bridge runtime download action, and says WebRTC signaling follows the
  client's existing direct or relay connection.
- **Artifacts and sharing** (`/docs/artifacts-and-sharing`) state source-first
  handling, managed per-viewer artifact origins qualified in Chrome that run
  automatically when a preview is opened on an eligible hosted client, the
  source/scriptless fallback when neither a managed viewer nor a usable
  configured artifact origin is available, the folder-readable risk of
  running a page's scripts, and the public-share boundary above. Frozen
  session links keep linked project files live when copy-on-write capture is
  unsupported on the filesystems in use.
- **Limited users** (`/docs/limited-users`) are a preview for trusted sharing,
  not hardened multi-tenant isolation. Copy states that view access includes
  other people's sessions in granted projects, that sessions a user started
  stay readable after a grant is removed, that the freshness cutoff applies to
  provider-work actions including on their own sessions, and that join access
  needs a session running in the project-write sandbox with its network
  firewall. Starting or joining sessions requires the Linux project-write
  sandbox. Copy lists the personal
  workspace directory, write-scope modes and default template grants as not
  yet available, separate from the implemented None/Selected/Any template
  permission.

## Current distribution statements

- The npm/server install and browser client are available.
- The free Chrome extension is published on the Chrome Web Store, and its
  distribution entry is `available`. Its side-panel feature entry is `stable`
  with a relay-only availability note; the guide, homepage and download page
  describe it as published rather than experimental and call it a narrower
  client than the browser app. Its canonical guide at
  `/docs/chrome-extension` explains related-session lookup for GitHub issues,
  pull requests and Jira tickets, Slack channel-thread lookup and pasted
  GitHub, Jira or Slack links (extension 0.1.7 or later), new sessions from a
  ticket, optional per-site automatic lookup and badges, saved hosts and
  relay-only access. It links to the existing Chrome Web Store item and states
  the unsupported push notification, streamed download and direct-host
  features. Interactive HTML previews are documented as conditional: they need
  an extension build with managed-viewer support (0.1.5 or later), the
  matching viewer content-host policy and a server advertising managed relay
  previews, with the static source/scriptless fallback otherwise. The homepage, download page,
  feature and distribution catalogs, docs navigation and shared footer make
  this guide discoverable without JavaScript.
- Signed macOS and Windows desktop installers are published through GitHub
  Releases and are publicly labeled **Beta** while release-readiness work
  continues.
- /download is the canonical destination for desktop download actions. It
  offers the current Stable macOS Apple Silicon, macOS Intel, and Windows
  installers through update-server redirects to GitHub assets; it never offers
  nightly Latest builds. A visitor's platform chooses the prominent installer,
  while every supported installer and the GitHub Releases fallback remain
  reachable. With JavaScript disabled, all installer links remain visible.
- The iOS app is live on the Apple App Store
  ([App Store listing](https://apps.apple.com/us/app/yep-anywhere/id6818832768))
  in 173 countries and regions, excluding France and China mainland (iOS 17+),
  and the Android app is live in Google Play production
  ([Google Play listing](https://play.google.com/store/apps/details?id=com.yepanywhere.mobile))
  in 177 countries and regions, excluding France. Both distribution entries are
  `available` and link their store listings, as do the README, download page,
  and homepage. Copy states availability in supported store regions (with the
  regional exclusions) and never says "anyone can join". The normal phone
  experience remains the browser client (including Safari Home Screen on
  iOS/iPadOS for excluded regions or zero-install use).
- Remote Android device control is a separate capability and must not be
  described as either native mobile client app.

## Local data path statements

- npm and source installs default to `~/.yep-anywhere/` on macOS and Linux and
  `%USERPROFILE%\.yep-anywhere\` on Windows.
- Desktop installs use the separate `~/.yep-anywhere-desktop/` directory on
  macOS and `%USERPROFILE%\.yep-anywhere-desktop\` on Windows.
- Session transcripts stay in each provider's native directory, managed by
  that provider's CLI (for example `~/.claude/projects/` and
  `~/.codex/sessions/`); Yep Anywhere server state does not own them.
- `YEP_DATA_DIR` overrides the npm/source location. A named `YEP_PROFILE`
  creates a suffixed directory under the user's home directory.

## Cross-device and first-party positioning

- Yep Anywhere is not a phone-only companion. Anything with a modern web
  browser can supervise an agent host; examples such as another computer, a
  tablet, or a phone are illustrative rather than an exhaustive device list.
- The easiest public-relay path requires no manual device pairing, VPN, or port
  forwarding. Public copy describes the actual setup rather than claiming that
  nothing must be configured: install Yep Anywhere, choose Remote Access
  credentials, enable the relay, then sign in from any browser.
- The durable comparison with Claude Remote Control and Codex Remote Control is
  that Yep Anywhere is a provider-neutral, browser-first supervisor across the
  machines the user controls. It must not depend on a native controller app or
  a particular controller operating system.
- The homepage Why section acknowledges Claude Code and ChatGPT's useful
  first-party remote experiences by name, then states Yep Anywhere's positive
  distinction: the complete multi-provider workspace works in any browser
  across the user's connected hosts, not only on a phone.
- The homepage FAQ asks directly why a visitor would choose Yep Anywhere over
  the first-party remote apps. Its answer acknowledges those products
  positively, then names the durable difference: Claude Code and Codex share
  one complete browser workspace across hosts, without limiting the controller
  to one provider or a phone app.
- Do not claim that every current first-party Remote Control experience is
  universally phone-only. Provider device support and rollouts can change; use
  the positive browser, host, provider, session-management, and self-hosting
  distinctions that Yep Anywhere owns.
- The native Android and iOS apps should be described as companions that must
  add dependable native value—background notifications, deep links, trusted
  packaging, and multi-server triage—not as prerequisites for mobile use.
  iOS is live on the Apple App Store and Android is live on Google Play in
  supported regions.

## Navigation and fallback behavior

The primary public navigation exposes Features, Docs, News, GitHub, Log In, and
Get started at desktop and phone widths. Get started routes to
`/docs/getting-started`; Log In routes existing installations to `/remote/`.

A feature with no dedicated guide links to the nearest useful public docs
section. It never links to a missing route or uses an internal design document
as the sole user guide. Public pages must remain navigable without JavaScript.

## Analytics and privacy boundary

Cloudflare Web Analytics runs on the Astro marketing, news, and docs pages via
the shared base layout. It collects aggregate page/performance measurements.
The privacy page discloses that behavior.

The hosted `/remote/` application and the `/demo/` interactive demo do not
include the marketing analytics beacon. Product sessions, prompts, files, approvals, and application actions
are not marketing events. Changing that boundary requires a separate explicit
privacy and product decision.

Important journeys use distinct page paths, including `/features`, `/docs`,
and `/docs/getting-started`, so aggregate path traffic can answer navigation
questions without custom event tracking. Page views are not proof that an
installation or workflow succeeded.

## Security and maintainer statements

- Public security copy distinguishes architectural controls from maintenance
  practice. It may state that the runtime dependency surface is deliberately
  narrow and that maintainers regularly audit security-sensitive surfaces, but
  must call those reviews maintainer-led rather than implying independent
  certification.
- The public core maintainer set is Jonathan Graehl (`@graehl`) and Kyle Graehl
  (`@kzahel`). Link identities to their public GitHub profiles. Link additional
  professional profiles only when the exact URL has been verified.
- The homepage points readers to the public security guide and `SECURITY.md`
  remains the operator-facing vulnerability-reporting source of truth.
- The public security guide provides `graehlarts@gmail.com` as the private
  vulnerability-disclosure address and directs non-sensitive reports to GitHub
  Issues. It must warn against publishing exploit details, credentials, or
  other sensitive evidence in a public issue.

## Public-share privacy boundary

Public session sharing is opt-in because the current relay transport for shares
is not private from the relay operator. No public share exists until the owner
deliberately creates one. Anyone holding the secret link can read the shared
content while the share remains active, and a relay operator who inspects or
modifies the relay can see the request path, bearer secret, and response
contents.

Public copy must distinguish this path from end-to-end encrypted Remote Access,
whose application messages are end-to-end encrypted. Do not use blanket
statements such as “all relay traffic is private” or “the relay cannot read your
data.” Tell users to review content before enabling a share and revoke the share
when it is no longer needed.

## Product screenshots

- `pnpm tsx scripts/capture-marketing-screenshots.ts` regenerates the product
  screenshots in `site/public/screenshots/` (`--only <names>` for a subset).
  Hardware and browser-extension captures (`device-*.png`,
  `chrome-extension-side-panel.png`) are taken by hand and are not regenerated.
- Captures show the real client: a disposable, fixture-backed server with its
  own data directory, HOME and provider stores, fictional Git repositories and
  Claude Code, Codex and Antigravity transcripts. Browser overlays supply only
  live state the fixture cannot produce (pending approvals, running sessions, a
  boss's roster, provider sign-in, a connected relay, paired servers, a
  connected Agent Auth Router) and show paths under a fictional home.
  Never capture marketing images from a real server or real transcripts.
- Desktop shots are 1280 x 800 and phone shots 390 x 844, both at device scale
  2 in the dark theme, with onboarding and CLI-update overlays disabled.
  They use the app's bundled Inter and IBM Plex Mono, so text does not depend
  on the capture host's fonts.
- A capture fails, and writes nothing, when the fixture's real temporary path
  reaches the page in an API response or WebSocket frame, or when a stale
  server or update banner is visible.

## Interactive demo

`/demo/` lets a visitor try the real interface without installing a server.
The home page hero offers **Try interactive demo** beside **Get started**; the
shared footer, the README and the Winter 2026 post link to it. It is not in the
primary header navigation.

- **Real client, scripted source.** The demo mounts the client's own routes,
  pages and components (Inbox, sessions, New Session, Source Control,
  Settings) over an in-browser transport that implements the client's
  `Connection` and source-transport interfaces. Production components carry no
  demo branches; the demo supplies its connection the way the native shell
  does, through the connection context's supplied source. Its banner is the
  only demo-owned UI and is mounted through the navigation layout's banner
  slot.
- **Fictional, server-rendered fixture.** `pnpm --filter @yep-anywhere/client
  demo:fixtures` regenerates `packages/client/src/demo/fixtures/workspace.json`
  from the disposable fixture server and fictional workspace used for
  [product screenshots](#product-screenshots). Transcripts, Markdown, diffs and
  highlighting are therefore what the server renders; scripted continuations
  are read back through the same server. Paths read as `/Users/alex-dev/...`;
  the generator refuses to write when the temporary path, the OS user name,
  the host name or a host installation path reaches the output.
- **Zero backend.** The demo makes no request to another origin and no API or
  relay request at all; its content security policy limits connections and
  frames to its own origin. Every interaction is answered in the page, and it
  never shows the first-run wizard or CLI update prompt.
- **Behaviour.** It opens on the Inbox with sessions needing approval, a
  running Codex session, a Project Boss supervisor coordinating active and
  completed workers across Claude Code and Codex, and recent Claude Code,
  Codex and Antigravity work. The Inbox header's **Local | Fleet** switcher
  opens the Fleet Inbox across fictional paired servers (`macbook-pro`,
  `build-box`, `cloud-dev`) with live host filtering, cross-host worker trees,
  and inline tool approvals answered over an in-browser event stream; opening
  the Project Boss session exposes its **Boss of** worker rail and live worker
  navigation. Approving or denying a pending call finishes it and streams a
  follow-up;
  a typed prompt, in any session or a new one for any project and provider,
  appends at once and streams a scripted reply marked as a demo reply;
  opening the running session streams its remaining turn, and a new session's
  reply starts as soon as it is created; a prompt sent while a call awaits
  approval is delivered after the answer. Source Control shows the fixture's
  diffs, keeps review comments in memory and submits a review as a prompt to a
  session of the same project (or a new one), which answers. Transcript and
  Source Control file links open the fixture's files in the file viewer.
  Settings switches themes live and shows the providers signed in and a
  connected `alex-dev` relay; Notifications and Devices register no push
  service worker, because the demo's source declares that it cannot deliver
  Web Push. Leaving for a real host (Switch Host, Logout) opens
  `/remote/login`.
- **Isolation.** The demo shares an origin with `/remote/` on yepanywhere.com,
  so it keeps its storage in tab-scoped, demo-prefixed keys and never reads or
  changes the hosted client's saved hosts or preferences; `storage` events
  from other tabs never reach it. It creates no IndexedDB database: composer
  history stays in memory and other opens fail as they do without browser
  storage. If the browser will not let it install that isolation, it shows a
  notice instead of running. **Reset demo** clears only its own keys and
  reloads into the initial workspace.
- **Routing.** Routes live in the URL hash, so in-demo navigation and refresh
  always load `/demo/index.html`; the site's root 404 page belongs to
  `/remote/`. Raw links the client builds for new tabs (middle-click, file
  links, including server-rendered ones) keep the route after `/demo/#/`.
- **Viewport.** Pinch zoom stays available, and the page stays inside the
  safe area so the banner clears a phone's notch.
- **Deployment and size.** The demo is a separate Vite build
  (`vite.config.demo.ts`, `--base /demo/`, output `packages/client/dist-demo`)
  copied to `deploy/demo` by the Pages workflow; it adds nothing to the Astro
  site or the `/remote/` bundle. The fixture is loaded lazily.
- **Verification.** `pnpm --filter @yep-anywhere/client test:e2e:demo` builds
  the demo, serves it statically and checks zero failed, outbound or unhandled
  requests and zero console errors or warnings across the flows above
  (including every acme-api diff on a 375 × 812 phone), the storage, push and
  new-tab boundaries, and
  that sequential typing in a streaming session's composer retains every key
  within the [typing target](ui-testing.md#sequential-typing-latency).

## Verification contract

Before a website communication change is complete:

- `pnpm site:build` succeeds without warnings;
- the built-site validator checks catalog relationships, public internal links,
  canonical metadata, and the analytics inclusion boundary;
- homepage, feature catalog, docs, navigation, and privacy are inspected at
  1920 x 1080 and 375 x 812 in a real browser;
- light and dark themes remain readable;
- ordered and unordered docs lists keep their markers inside the article
  measure with a readable text inset;
- keyboard focus, mobile touch targets, code overflow, and long-doc navigation
  remain operable; and
- the site changelog describes externally visible changes.
