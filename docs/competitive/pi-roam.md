# Pi Roam versus Yep Anywhere (Competitive Analysis and Borrow-From Sketch)

Reviewed 2026-12-27 at `earendil-works/pi` `main`
[`295ba95efc37`](https://github.com/earendil-works/pi/tree/295ba95efc37a1096fe9aea1f6ee518447968008/apps/roam)
(`@earendil-works/pi-roam` `1.12.0`, 2026-12-26) and Yep Anywhere (YA)
`c4306ffd8`. The local checkout `~/pi` was at `ea448f454` (2026-10-10, pre-Roam),
so this review inspects upstream `apps/roam` directly from a sparse clone of
`earendil-works/pi`. Assessment is source- and doc-based; Pi Roam was not run
against live providers or Radius.

Status: competitive analysis and borrow-from sketch; implementation not
authorized.

Companion: [YA vs pi-durable](../../topics/ya-vs-pi-durable.md) owns the
underlying loop/storage comparison (`pi-durable` vs YA's vendor-harness
supervision) and [its sketches](../../topics/ya-vs-pi-durable.sketches.md)
cover the unified `SessionState` layer. This document covers **Pi Roam**
(`apps/roam`)—the full multiplayer server, plugin OS, UI, and Radius sharing
layer Earendil built on top of `pi-durable` and `chord`.

**Pi Roam's advantage is a unified, hot-reloadable plugin OS where agents and
humans share live documents, sandboxed widgets, canvases, terminals, and
fine-grained RBAC across one Pi server. YA's advantage is supervising
first-party harnesses (Claude Code, Codex, Antigravity, OpenCode, Pi) with
host-wide native history discovery, subscription-included billing, a
mobile-first attention inbox, and an end-to-end encrypted relay.**

## Architecture in brief

Pi Roam ("one Pi per person", development name `p4`) is a Node `>=26.15.1`
local server (`pi-roam`) with one forked worker process per active session,
built on `@earendil-works/chord` (replicated objects, cached SQLite tables,
live queries, flow-controlled links, hot plugin reload) and
`@earendil-works/pi-durable` (crash-resilient agent harness).

- **Thin immutable base (`src/`), everything else as 3-facet plugins
  (`plugins/`):** 44 built-in plugins run facets across `server.ts`,
  `worker.ts`, and `web.tsx`, importing only versioned `@earendil-works/pi-roam/v1*`
  contracts. `pi-roam apply` rebuilds and hot-reloads changed plugins without
  restarting the server; agents can scaffold (`pi-roam plugin new`) and apply
  new plugins mid-session.
- **Places, Things, Roles, and Ticks (`src/things/`):** Hierarchical workspaces
  (`Global` -> project -> `session`) hold typed `things` (documents, widgets,
  boards, tool switches, model providers, SSH hosts, instructions). Settings
  cascade downward with per-place `Override here` / `Disable here` and `Private`
  fences. Permissions are evaluated atomically inside the write commit, with
  uniform no-existence-oracle `denied` responses and time-bounded agent `Admin`
  elevations.
- **Per-session worker budget:** Workers are forked on demand, idle-reaped, and
  held to a **55 MiB settled USS** release budget (`--liftoff-only`, no server
  code bundled into workers, lazy-loaded model providers). Reading session
  metadata/lists (`AgentKind` desired vs observed split on the server) never
  starts a worker.
- **Tooling behind code mode:** Most agent tools live behind `pi-codemode`
  (QuickJS/WASI scripting) and are gated by per-place **agent tool sets**
  (toggleable per tool, overridable/disableable per place).

## What Chord is

`@earendil-works/chord` (`packages/chord/`, design spec `docs/design.md` ~550 KB)
is Earendil's custom distributed-object, reactive-state, and hot-reloadable
plugin runtime underneath Pi Roam. Closest mental model: an in-house fusion of
**actor / Durable-Object RPC** (addressable objects across server, workers, and
clients), **reactive SQLite sync** (Convex / Replicache-style transactional
tables, live queries, and JSON deltas with React hooks), and a **hot-reloadable
plugin container** (esbuild-compiled facets and typed extension registries).

Its load-bearing primitives:

- **Hosts, links, and principals:** Three roles — unaddressable clients
  (browser, TUI), one addressable server, and many on-demand addressable workers
  (`Session({ id })`). Links (`memoryLinkPair`, `ipcLink`, `webSocketLink`)
  stamp every call with an authenticated `principal`; clients reach workers only
  through the server. Portable by design (Node first, Cloudflare Durable Objects
  adapter included).
- **Contracts, facets, admission, and live references:** A plugin declares a
  *facet* per host kind serving typed object *contracts* (JSON Schema via
  `@earendil-works/pi-schema` with params, version, state members, methods, and
  events). Callers never hold an object directly: `get()` runs an **admission**
  check before construction and returns a hydrated live **reference** ("hold")
  that works identically in-process or over a WebSocket, ref-counts object
  lifetime, and re-holds automatically across disconnects/reloads. Remote objects
  are keyed per `(type, params, principal key)`.
- **Transactional SQLite, cached tables, and delta sync:** Objects own
  SQLite-backed JSON **documents** and **tables**, plus in-memory **cached
  tables** with declared indexes so `tx.check` (e.g., RBAC checks) runs
  atomically inside the commit step. Consumers subscribe to **named/live
  queries**, **lists**, **derives**, and ephemeral **events** (with React
  `useHold` / `useWatch` bindings). State updates travel via
  `@earendil-works/chord/delta` as structural JSON op batches that fold under
  backpressure (collapsing to a full root snapshot past 10,000 pending ops),
  with a per-origin wire flow window (`WINDOW = 2`) and raw deflate above
  16 KiB.
- **Jobs, registries, and live reload:** **Jobs** are persisted owned work
  (`intent` -> `run` -> `finish`) that outlive the triggering call and survive
  crashes; **registries** are typed extension points where plugins contribute
  entries; **reload** (`@earendil-works/chord/plugins`, esbuild-backed) rolls
  out changed plugin code host-by-host while preserving data, connections, and
  in-flight work.

This is why Pi Roam's 44-plugin architecture feels terse for plugin authors—and
why Chord is a non-goal for YA: adopting it would replace YA's entire Hono /
WebSocket / relay / client-state stack rather than incrementally improve it.

## Workflow and architecture comparison

| Axis | Pi Roam (`apps/roam` 1.12.0) | Yep Anywhere (`c4306ffd8`) |
| --- | --- | --- |
| **Execution loop & providers** | Owns the loop via `pi-durable` + `pi-ai` (44 lazy-loaded provider kinds + Radius gateway). Cannot supervise Claude Code / Codex / Antigravity harnesses; Anthropic Claude Pro/Max remains token-billed third-party usage (see [ya-vs-pi-durable](../../topics/ya-vs-pi-durable.md#the-crux-who-owns-the-loop)). | Supervises native vendor harnesses (Claude Code, Codex, Antigravity, OpenCode, Pi RPC) with host-wide discovery of externally started sessions and subscription-compatible billing. |
| **Process & memory model** | Supervisor -> server + 1 forked worker per active session (<=55 MiB settled USS budget, idle-reaped). Server holds desired vs observed `AgentKind` state so listings never wake workers. | Hono server + reload-safe provider host workers; provider-native transcripts remain authoritative. |
| **Extensibility & live reload** | 3-facet plugin system (`server.ts`, `worker.ts`, `web.tsx`), `pi-roam apply` hot reload, npm/git/folder plugin sources, admin device policy (`/etc/pi/pi.json`, macOS MDM, Windows registry) for pinning/denying plugins. | Lean minimalist runtime (`DEVELOPMENT.md`); no general plugin host. Extends via project apps, MCP servers, and HTTP v0 API. |
| **Multiplayer & RBAC** | First-class Places -> Things -> Roles (`Viewer`/`Participant`/`Editor`/`Admin`/`None`) -> Ticks, groups, roster sync, `Private` fences, time-bounded agent `Admin` elevations, and per-session invite links. | Single-user core by design ([PROGRAM.md](../../PROGRAM.md)); multi-user seats and shared live sessions remain sketches (`gaps/sketches/named-participant-seats.md`, `gaps/sketches/live-share-delegated-work.md`). |
| **Remote access & relay trust** | Optional **Radius** (`pi-server.host.v6`): "Pi decides, Radius mirrors" (`PUT /v1/servers/<id>/access` pushes `{ users, admissions }`), Rule 2 binds local token to channel principal, token-never-cookie local auth + Radius view/guest cookies. **Radius terminates/relays plaintext HTTP** (invite tokens travel in URL paths through Radius). Also supports `--host 0.0.0.0` + `--public-host` behind Caddy/nginx. | Direct LAN/Tailscale plus free/self-hosted relay using **SRP-6a + application-layer NaCl E2EE** (`topics/security.md`): relay sees routing metadata and ciphertext only. Public session shares are a separate opt-in boundary. |
| **Interactive artifacts & co-editing** | Four rich collaborative plugins with bidirectional agent tools: `html-widgets` (versioned opaque-origin iframes with live shared JSON `pi.state`, `pi.presence`, `pi.send` -> transcript, gated `pi.download`, and **auto runtime-error feedback to the agent**), `markdown-documents` (live co-editing + selection comments -> agent), `canvas` (shared whiteboard + cursors + selection -> agent), and `vcs` (PR-style revision stack + quote-anchored comments + agent `review__*` tools). | Project apps, isolated artifact viewing, Source Control diffs and line-anchored review handoff (`topics/source-review-to-session.md`), and Android/Apple Simulator streaming. Richer artifact review and direct editing are open sketches (`gaps/sketches/artifact-review-comments.md`, `gaps/sketches/direct-text-edit-in-viewer.md`). |
| **Terminals & port forwarding** | `terminals` backed by `pi-env` daemon (survives page close, `apply`, server restart, disconnect; humans and agent `terminal__*` tools share the same windows; machine Settings lists all live terminals). `ports` gives agents `open`/`close` with private/public URLs via Radius carrier. | Provider bash/terminal execution; project-app vhosts and reserved ports for local web previews. |
| **Agent-to-agent & context recall** | `agent-to-agent` forms scoped "agent networks" per Place with per-session `inbox: open \| replies` (`Private` defaults to `replies`). `context` gives agents `search`/`read` over their own pre-compaction history via shared `server/search.sqlite`, plus `handoff` for a fresh context in the same conversation. | Alpha HTTP v0 API (`topics/http-api-v0.md`) for authorized cross-session and cross-machine commands/receipts; durable Project Queue (`topics/project-queue.md`). |
| **Diagnostics & perf discipline** | `debug` Session Info pane (6 tabs: Overview with PID/memory/tasks, **waterfall Trace** of model calls + prompt-cache hit chart + tool/script calls, Prompt, Context, Data). Counted-work tests (`chord.query.runs`, `world-attaches`), **80 ms-RTT browser request-wave tests**, production React render-per-frame assertions, and A/B `bench:compare`. | `pnpm perf:trimmed-detail`, sequential typing latency gates (`topics/ui-testing.md`), timer-ownership lint, and `ARCHITECTURE.md` mandates. |
| **Platform & mobile** | Node `>=26.15.1`; requires browser Navigation API (Chrome 102+, Safari 26.2+, Firefox 147+); macOS desktop app via `host-bridge` + deep links (`com.earendil.pi-roam://open/...`); Windows explicitly in progress (`ERNDL-1059`: no graceful kill or SSH yet); responsive web for mobile (no native mobile store apps). | Node 22/24+; mobile-first browser PWA with Web Push, desktop beta installers (macOS/Windows), native mobile companion work, Android-host incubation, and native Windows support. |

## Borrow-from sketch: high-leverage ideas for Yep Anywhere

Ordered by value relative to YA's [Program](../../PROGRAM.md) (single-user core,
lean dependencies, provider-native supervision, E2EE relay):

### 1. Sandboxed HTML widget loop (`plugins/html-widgets`)

YA already isolates rendered artifacts and tracks
[artifact review comments](../../gaps/sketches/artifact-review-comments.md).
Pi Roam's `html-widgets` shows four small primitives that turn passive HTML
artifacts into a closed agent-human loop without adopting Chord or a plugin OS:

- **Bidirectional `postMessage` send (`pi.send`):** a sandboxed opaque-origin
  artifact iframe can emit a structured value back into the session transcript
  as the user's message.
- **Automatic runtime-error feedback:** uncaught errors/rejections inside an
  open artifact iframe are captured by the host frame and surfaced to the
  agent on its next turn, eliminating manual console copy-paste when iterating
  on interactive visualizations or mockups.
- **Gated downloads (`pi.download`):** the sandboxed iframe cannot trigger
  downloads directly; it requests a download and YA's parent frame prompts the
  user before saving.
- **Optional version-persisted JSON state:** if interactive artifacts need
  continuity across agent edits, a single bounded JSON object (`<=1 MiB`)
  keyed by artifact ID avoids bespoke backends.

Implementation fit: a small, audited `postMessage` bridge on YA's existing
sandboxed artifact route, zero new runtime dependencies.

### 2. Request-wave and production render-count regression tests (`docs/performance.md`)

Pi Roam's test discipline separates **work you can count** (unit/browser suite,
load-immune) from **time/memory** (quiet-machine `bench:compare`):

- **Injected-RTT request-wave tests (`test/open-request-waves.test.ts`):**
  delay the client-server link by 80 ms each way and pin the exact number of
  sequential round-trip waves required to open a session. Directly valuable for
  YA's mobile-over-relay UX, where serial round trips dominate perceived load
  time.
- **Production React render-per-frame assertions (`COUNT_RENDERS`):** install a
  lightweight DevTools hook before page load in Playwright to assert that
  streaming updates render only the active row (`<= drawnFrames + 2`) and
  trigger **zero** re-renders on committed rows. Complements YA's Plan 199
  trimmed-detail and typing-latency gates (`packages/client/RENDERING_PERFORMANCE.md`).

Implementation fit: dev/test-only harness additions; zero client bundle impact.

### 3. Session Diagnostics drawer with waterfall trace and cache-hit chart (`plugins/debug`)

Pi Roam's 6-tab Session Info pane puts worker PID/RSS, live tasks, a per-run
**waterfall trace** (model calls, tool calls, durations, token/cache-read
ratios, compaction boundaries), and raw state one click beside the chat.

YA cannot inspect internal prompt construction for opaque harnesses like Claude
Code, *but* YA already observes process PID/memory, provider token and
cache-read/write usage, tool-call spans, compaction events, queue state, and
liveness. A read-only **Session Diagnostics** drawer rendering:

1. Process/worker overview (PID, RSS/USS, storage path, ownership, liveness),
2. Turn/tool waterfall with a prompt-cache hit-rate chart across turns (making
   cache-busting regressions immediately visible), and
3. Live `SessionState` / queue / pending-input inspector

would speed up both provider debugging and relay/stall triage.

### 4. Quote-anchored review comments and bidirectional review API (`plugins/vcs`)

YA already supports line-anchored review handoff from Source Control
([source-review-to-session](../../topics/source-review-to-session.md)). Two
focused upgrades from Pi Roam's `vcs` plugin:

- **Quote-anchored comments:** store the exact quoted line text alongside
  `(path, side, line, endLine)` so comments re-anchor reliably across
  working-tree edits and commit-range shifts instead of drifting silently.
- **Bidirectional agent review tools:** expose open review threads (read,
  reply, leave line comments) through HTTP v0 / MCP so an agent can inspect
  unresolved threads and annotate code for the human rather than receiving only
  a one-way pasted prompt.

### 5. Disposable derived `search.sqlite` for human search and agent pre-compaction recall (`plugins/search` + `plugins/context`) — speculative / low priority

Pi Roam keeps one derived, rebuildable `server/search.sqlite` (explicitly
excluded from backups) serving both human `Cmd+K` cross-session search and the
agent's `context.search` / `context.read` tools over pre-compaction messages.

For YA (connecting to [duckdb-transcript-queries](../../gaps/sketches/duckdb-transcript-queries.md)
and [http-api-v0](../../topics/http-api-v0.md)), a bounded pre-compaction
`search` + `read` command (returning cursor + line matches before the last
compaction) is **speculative** rather than a clear win:

- Pi Roam owns both compaction and system-prompt assembly, so its `context`
  plugin injects a `history` prompt section cueing the model to search right
  after compaction. YA *does* have boot-level instruction channels that
  survive compaction and cold resume (Global Instructions plus the
  `[Yep Anywhere API]` bootstrap fragment via Claude system-prompt append,
  Codex `developerInstructions`, and Antigravity ACP system-prompt append;
  see [agent-context-injection](../../topics/agent-context-injection.md#http-v0-bootstrap-placement)),
  but provider compaction itself remains external to YA.
- Without the compaction boundary itself cueing the model, agents rarely reach
  for an out-of-band recall command—and human/ad-hoc recall is already covered
  by `sessions` (`search` / `read --around-seq`). Keep this low priority unless
  human cross-session search already justifies the derived index.

### 6. Scoped agent-to-agent inbox (`open` vs `replies`) and time-bounded elevations (`plugins/agent-to-agent`, `src/things/elevations.ts`)

Lower priority, relevant if YA's supervisor/multi-session APIs grow
([v0-supervisor-friendly-api](../../gaps/sketches/v0-supervisor-friendly-api.md),
[boss-directory](../../gaps/sketches/boss-directory.md),
[named-participant-seats](../../gaps/sketches/named-participant-seats.md)):

- **`inbox: open | replies`:** a simple per-session gate where `replies` lets
  another session answer a message this session initiated while blocking
  unsolicited cross-session messages—cleaner than ad-hoc peer allowlists.
- **Time-bounded elevations:** if YA ever adds delegated/shared roles,
  time-expiring elevation grants with automatic expiry and revocation notices
  avoid lingering privilege creep.

## What stays out (non-goals for YA)

- **Chord and the 3-facet hot-reloading plugin OS:** Violates YA's minimalist
  runtime and single-user supervisor scope (`DEVELOPMENT.md`, `PROGRAM.md`).
  Pi Roam's plugin/things contract spans >1.5 MB of normative specs
  (`target-api.md`, `things-decisions.md`), requires Node `>=26.15.1` and the
  Navigation API, and pays substantial startup esbuild overhead.
- **Owning the model loop:** Same boundary as
  [ya-vs-pi-durable](../../topics/ya-vs-pi-durable.md). Supervising native
  harnesses and discovering external host history remain YA's core wedge.
- **Radius-style plaintext-terminating relay:** Radius's "Pi decides, Radius
  mirrors" access-set push is clean, *but* Radius terminates HTTP and sees
  request payloads and invite path tokens. YA should keep SRP-6a + NaCl E2EE
  as the relay trust boundary.
- **Full Places/Things/Roles/Ticks RBAC and MDM device policy:** Enterprise
  multiplayer surface outside YA's single-user core.
- **Live CRDT Markdown co-editor and collaborative Canvas:** High client bundle
  and complexity cost; YA's viewer-edit and artifact-review sketches cover its
  actual review workflow more cheaply.

## Provider tracking note

Upstream `earendil-works/pi` has moved significantly since `~/pi` (`ea448f454`,
2026-10-10) to `295ba95efc37` (`v1.12.0`, 2026-12-26). Pi Roam is now a direct
supervisor competitor for Pi-only users (covering web/mobile access, terminals,
VCS review, search, and remote tunneling via Radius), while YA's `pi` provider
continues driving `pi --mode rpc`. Recheck when refreshing
[pi-provider.md](../../topics/pi-provider.md).

Contributing-model: 4-neon
