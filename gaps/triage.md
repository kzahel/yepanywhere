# Gap triage

Snapshot of 2026-12-24: 321 open gaps and 89 [sketches](sketches/).
Contributing-model: claude-opus-5-6.

The previous review, on 2026-09-14, left 61 active gaps. Of those, 8 have closed
and 53 are still open. The other 268 arrived since, so **most of the backlog has no
impact judgment yet**. This snapshot counts it by theme and keeps the earlier
judgments that still apply. Read the entry itself before acting.

[Plan 210](../docs/tactical/210-end-of-year-housecleaning-burndown.md) is the
active burndown and names the gaps each of its steps closes. The
[roadmap](../docs/roadmap/README.md) owns product priority.

## Open gaps by theme

Each gap is counted once, sorted by file name and title. The counts show where
the backlog sits, not how much each part matters.

| Theme | Open |
| --- | ---: |
| Tests, CI and developer tooling | 95 |
| Providers and provider host | 57 |
| Transcript, search, composer and session lists | 42 |
| Router, accounts and credentials | 25 |
| Performance, storage and resource use | 22 |
| Projects, templates, issues and the v0 API | 19 |
| Files, artifacts, viewers and source control | 17 |
| Access control, sharing and security | 14 |
| Duplicated or oversized code | 10 |
| Mobile, native and desktop apps | 8 |
| Speech and vocabulary | 7 |
| Documentation | 5 |

Tests, CI and tooling is the largest group, and much of it is intermittent
failures without a known cause. Check the latest CI runs
before working on one: several closed in this pass had been fixed for weeks.

## What Plan 210 takes on

| Plan 210 step | Gaps |
| --- | --- |
| 1 and 3 — lint, diagnostics gate and E2E hygiene | Named in the plan |
| 7 — duplicated helpers and timers | [copy flash timers](copied-flash-timers-have-private-copies.md), [one-second clocks](one-second-clocks-have-private-intervals.md), [math panels](fixed-font-math-panel-duplicates.md), [token counts](duplicate-token-count-formatters.md), [search highlight](transcript-search-highlight-duplicates-find-engine.md), [atomic writes](atomic-file-writes-have-many-private-copies.md), [process groups](process-group-signalling-copies.md), [replay bucket swap](replay-bucket-swap-is-a-per-session-interval.md) |
| 8 — test speed and platform coverage | [CI platform holes](ci-platform-coverage-holes.md) |
| 11 — diagnosed correctness fixes | About twelve, listed in the plan |

## Judgments kept from 2026-09-14

These 53 rows were judged on 2026-09-14. Entries that closed since are removed.
Rows marked "Narrowed 2026-12-24" were rechecked; the rest were not, and "checked
now" in a row means September.

**High** impact prevents loss, wrong content, crashes or blocked work; **Medium**
improves a recurring interaction; **Low** is an uncommon edge or polish; **Dev**
affects developers and CI. Scope is **S** (one mechanism), **M** (several related
boundaries) or **L** (migration, several providers or broad lifecycle work).

### Bounded enough to implement

| Entry | Impact | Scope | Evidence | Success condition or next step |
| --- | --- | --- | --- | --- |
| [Vocabulary live arrival](vocabulary-learning-has-no-live-tail.md) | Medium | M | Missing feed located; replay-only observe caller checked now | With look-back zero and no browser watching, finalized arrivals update both selections; later replay does not double count; deltas and disabled collection do not count. |
| [Slow-request presentation](client-requests-have-no-deadline.md) | Medium | M | Request deadline already exists; remaining presentation is concrete | Delayed responses show an explanatory waiting state and usable retry; stale responses cannot replace newer results; deadline errors are distinguished. Choose one shared presentation owner. |
| [Instruction discovery in private harness homes](sandbox-harness-instruction-read-access.md) | High for sandbox users | M | Omitted bootstrap entries located | Real sandboxed Claude/Codex discovers global and project instructions, including symlinks, while outside writes remain denied. Native harness behavior is part of acceptance. |
| [Speech storage placement signal](vocabulary-scratch-placement-is-never-surfaced.md) | High on network homes | M | Narrowed 2026-12-24: the files now always live in the data directory; only the warning is missing | A vocabulary storage problem reaches the existing placement banner with the correct reason, without duplicate banners; verify actual database behavior before adding a refusal. Separate from migration UI. |
| [Sessions saved under a link's spelling](link-spelled-projects-saved-before-path-resolution.md) | Medium; confined to sessions saved under a link before 2026-11-14 or kept there on purpose | M | Narrowed 2026-11-14: a project is now the folder its path names ([project paths](../topics/project-paths.md)), verified with real Claude and Codex on macOS and the sandbox characterization on Linux. Link-saved sessions still resume through the link, Claude still shows a second card for them, and their link project page is 404 while the link is missing. | A link-saved session resumes in the folder it ran in; one card per folder; the link project page lists its sessions without the folder. Extend the refusal for a missing folder to automatic resumes. |

### Need diagnosis, a decision or a larger slice

| Entry | Impact | Scope | Evidence | Success condition or next step |
| --- | --- | --- | --- | --- |
| [Zero-match search rows](conversation-view-zero-match-grep.md) | Medium | Uncertain | Checked now: Codex no-match normalization already succeeds; ordinary completed tools already fold into activity | Capture the affected tool result and media classification. No-match search must fold without a spurious image; genuine failures and intentional commentary must remain visible. |
| [Grok live duplicate output](grok-live-assistant-double-echo.md) | High | M, uncertain | Checked now: live/replay first-event identity exists; sampled project transcripts do not support an empty-chunk mismatch | Capture both duplicate identities and compare their buffering boundaries through live output, backfill and reload. Do not substitute approximate content deduplication for the missing cause. |
| [Preview Refresh disconnect](experimental-preview-refresh-disconnect.md) | High | M, uncertain | Checked now: two real browser runs pass repeated fresh-catalog and later live-update checks, including the reported grouping sequence | Preserve the regression and capture connection close/error evidence on recurrence. Passing current checks does not identify a repair for the intermittent incident. |
| [Unconfirmed send loss](unconfirmed-send-loss-across-reload.md) | High | L | Multiple incidents; missing durable receipt boundary | Design capability-gated submission receipts. Reload/restart must distinguish accepted, delivered, rejected and unconfirmed; resend must not duplicate delivery. |
| [Blank page after reconnect](background-relay-reconnect-blank-page.md) | High | M, uncertain | Real whole-shell blank; logging amplifier fixed, root cause unproved | Capture hidden-tab reconnect before manual recovery; shell and ongoing session updates must both recover after server replacement. |
| [Message-storm usability](session-stays-usable-under-message-storm.md) | High | M–L | Actual storm; original compaction loop fixed | Bound the workload and select an interaction budget; a user can open controls and terminate during sustained traffic, with bounded retained/rendered work. |
| [Slow sidebar after restart](sidebar-slow-after-server-restart.md) | High | M | Retained-catalog separation landed; affected-tab verification pending | Measure first usable sidebar after replacement with a large catalog and slow discovery; verify the landed separation on the reported path before new changes. |
| [Codex wake switch delay](codex-wake-session-switch-delay.md) | High | M, uncertain | Slow requests observed; no captured causal stall | Separate wake, catalog, detail and browser clocks; unrelated session navigation must remain usable while another session wakes. Fix the measured owner. |
| [Async reply reminder](async-question-reply-reminder-state.md) | Medium | S–M | Live report; existing browser tests pass | Capture exact question/storage/source identity across reply; acknowledged inline answer removes its reminder live and after reload without clearing other questions. |
| [Long-session motion recurrence](long-session-old-content-motion-recurrence.md) | Medium | M | Several proved causes fixed; trim-paint candidate unproved | Real-browser compaction-prefix trim and reattach show no intermediate painted jump or old-row reinsertion; distinguish data from geometry. |
| [Reload banner/control overlap](reload-banner-overlaps-delivery-during-width-transition.md) | Medium | S–M | Observed, exact width trigger not reliable | Sweep the sidebar-hide transition with frame geometry; banner never intersects visible send controls during transition or at rest. |
| [Session worktree file links](session-worktree-file-links.md) | High | M–L | Exact 403/wrong-source reproduction | Verified session worktree opens exact bytes in raw and in-app viewers; no arbitrary sibling grant or same-relative-path substitution. Coordinate with source identity work. |
| [Retired SSH sessions open local files](remote-session-project-views-use-local-files.md) | Low; old transcripts only | S–M | Narrowed 2026-12-24 after SSH removal; located in code | A path in a retired SSH session renders as text or refuses with the host name; it never opens a same-path local file. |
| [Global file-event fanout](global-activity-stream-file-fanout.md) | Medium–High at scale | L | Unfiltered fanout located | Define compatible subscriber interests, then measure serialization/bytes while preserving required updates for old and new clients. |
| [Cold-store startup](sqlite-backed-cold-storage-startup.md) | High at scale | L | Reported startup cost; candidate store, not measured attribution | Measure startup owners, select one cold store, and prove bounded reads plus restart/interrupted-migration durability before extending migration scope. |
| [Lower WebSocket admission](lower-websocket-message-admission.md) | High resource bound | L | Existing 100 MiB compatibility allowance | Finish the linked rollout decision; all direct/relay parsers enforce the lower limit while supported peers still transfer large content correctly. |
| [Native no-new-privileges](native-server-no-new-privs.md) | High security boundary | L | Missing native policy; deliberate privilege behavior undecided | Resolve the existing enforcement plan; prove effective policy before provider launch and supported platform behavior. Not a silent default change. |
| [Environment marker migration](agent-facing-env-markers.md) | Medium | M–L | Six outputs and consumers enumerated | Reader-first compatibility migration; spawn/resume/remote/Bash bridge preserve complete canonical pairs, legacy fallback and stale-value clearing without token disclosure. |
| [Late ACLI declaration](acli-commentary-late-declaration.md) | Medium | M | Live/replay discrepancy described | Deliver invocation capability before first preview across split streams; live and replay agree without reclassifying already painted content. Requires producer contract. |
| [Native skill metadata activation](workflow-skill-metadata-activation.md) | Medium | M–L | Provider path evidence; wire/provenance work required | Inert native skills activate metadata on Claude/Grok/Codex, including symlinks and replay; listings and disabled presentation do not activate it. |
| [Claude task resource links](claude-task-resource-links.md) | Medium | M | Live field currently skipped | Safe links correlate to the originating tool and survive live/persisted reconciliation without duplicate transcript truth. Decide URI contract first. |
| [Forwarded image duplication](code-mode-forwarded-image-duplication.md) | Medium | M | Observed nested/outer duplicate | Forwarded nested result presents once while independent intentional repeats remain visible; prove provenance before cross-call deduplication. |
| [Nested launcher backlink](nested-harness-session-not-linked-to-launcher.md) | Medium | M | Outbound edge exists; reverse index absent | Index known resumed-child launch edges and navigate child to launcher, with capability fallback. Fresh unknown-id discovery is a separate slice. |
| [HTML viewer inspection](html-document-viewer.md) | Medium | L | Interactive serving landed; concrete gesture/lifecycle remainder | Select viewport/zoom and pan/pinch slice; preserve controls, state and source identity across inline/expanded/parked forms; complete direct/relay/browser checks. |
| [Legacy frozen-share Markdown](legacy-frozen-session-shares-keep-plain-markdown.md) | Low–Medium | M | Historical immutable payload limitation | Choose safe local rendering or explicit replacement revision; old shares gain usable links without mutating snapshots or broadening file authority. |
| [Reviewed SVG bypass](svg-sanitization-for-unreviewed-renderers.md) | Medium preventive | M | Current reviewed renderers work; trust seam is copyable | First name and constrain the reviewed bypass with tests; only add an SVG allowlist when a real consumer requires it. Security review precedes policy widening. |
| [Artifact revocation management](artifact-grant-revocation-ui.md) | Medium | M | Explicitly deferred but concrete missing control | Select inventory/capability contract; owner can list and revoke one artifact grant without confusing it with a public share. Respect prior deferral. |
| [Native tool-display coverage](tool-display-native-provider-coverage.md) | Medium / Dev | L | Independent fixture coverage partially landed | Add independent specimens per missing conversion and exercise real reader/adapter seams; constructed display fixtures alone do not prove native shape. |
| [Provider side-effect controls](provider-session-side-effect-controls.md) | Medium cost/control | L | Several controls verified; others only believed absent | Audit one provider at a time, test located controls and replace unknown claims with bounded evidence; preserve initialization-only limitations. |
| [xAI timeout range](xai-smart-turn-timeout-range.md) | Medium | S–M | September 8 vendor range report; rejection untested | Reverify vendor contract, choose stored-value migration, and cover 5000/10000 ms through direct and server paths with older-client behavior explicit. |
| [Split-style URL links](ansi-styled-url-spans.md) | Low | S–M | Located renderer limitation; explicitly deferred | A URL crossing ANSI style runs forms one safe link and retains styles; control cases preserve plain text. Small but uncommon. |
| [Alias at pagination seam](project-path-basename-alias-pagination-seam.md) | Low | M | Known bounded-window tradeoff | If prioritized, carry bounded prefix facts; older-page loading restores intended alias without future text retargeting earlier rows or scanning hidden history. |
| [Native browser Find](transcript-render-window-native-find.md) | Low–Medium | M–L | Accepted windowing limitation | Select a browser-compatible contract; off-window matches become accessible without unbounded DOM. Existing YA search remains required. |
| [Quick Answer cache misses](quick-answer-fork-cache-efficiency.md) | High cost when enabled | External / M | Measured misses; maintainer disabled use pending evidence | Wait for usable upstream behavior, then measure first-child cache use with representative warm parents; no speculative runtime patch or automatic re-enable. |
| [CI platform holes](ci-platform-coverage-holes.md) | High release / Dev | L | Concrete coverage inventory; matrix cost/scope decision | Select platform-sensitive tests or cadence; actual native CI runs cover the chosen contract. Linux desktop/iOS scope is not implied by adding tests. |
| [Windows validation baseline](windows-validation-baseline.md) | High release / Dev | L | Hundreds of recorded failures; mixed independent families | First split path-setup, ACL, database cleanup and checkout-format ownership; each needs native regressions, followed by a truthful full aggregate. |

### Test and maintenance reliability

Do not buy green tests by hiding production failures, raising every deadline or
suppressing diagnostics.

| Entry | Impact | Scope | Evidence | Success condition or next step |
| --- | --- | --- | --- | --- |
| [Readiness-check startup budget](project-queue-readiness-test-startup-budget.md) | Dev, recurring CI | S | Strong maintenance candidate; shared 100 ms budget checked now | Hung child is killed; successful reuse gets justified startup headroom and passes under supported suite load. Runtime deadline unchanged. |
| [Git-status suite timeouts](git-status-tests-timeout-under-suite-load.md) | Dev | M | Loaded failure, isolated pass | Record subprocess timing under supported concurrency; meaningful deadlines pass without hiding hung Git. |
| [Completion watcher deadline](project-file-completion-watcher-test-deadline.md) | Dev | S–M | Loaded failure, isolated pass | Establish watcher readiness and observe the nested addition under suite load; no arbitrary sleep. |
| [Multi-host setup deadline](multi-host-e2e-setup-timeout.md) | Dev | M | Repeated near-budget startup | Identify contention or justify startup budget; both legacy and mux harnesses reliably start and tear down under the declared workload. |
| [Grok Bash environment probes](grok-acp-bash-session-env-probes.md) | Dev / possible provider | S–M | Focused macOS failures | Diagnose shell startup, then prove fresh/resumed Bash receives the exact session id; retain identity assertion. |
| [Relay sidebar update notice](relay-sidebar-test-update-notice.md) | Dev | S | Concrete unrelated overlay | Fixture controls/dismisses update state and ordinary click reaches sidebar; notice retains separate coverage, no force-click. |
| [Full-suite timer/diagnostic failures](full-suite-timing-and-diagnostics.md) | Dev | M–L | Several independent failures | Start with deterministic supervisor iterator/timer ownership, then assert intentional diagnostics individually; full suite ends without leaked timers or unexpected warnings. |
| [Session-detail timing warning](session-detail-test-timing-warning.md) | Dev | S–M | Overlaps preceding diagnostic family | Reproduce with resource evidence; control fixture timing or fix measured augmentation work, retaining production slow-request diagnostics. |
| [Bun Vitest loader](bun-vitest-shared-zod-loader.md) | Dev / Bun confidence | M | Repro command; production loader passes | Supported test-loader configuration collects affected schemas under Bun; do not rewrite production imports merely to satisfy Vitest. |
| [Runtime tooling warnings](runtime-cutover-tooling-warnings.md) | Dev | L | Umbrella of dependencies and console debt | Split by owning transport/build/logging boundary; each replacement preserves behavior and lowers real warnings, not the budget. |
| [Dependency advisories](production-dependency-audit-advisories.md) | Low current exposure / Dev | M | Recorded unreachable paths; conditional revisit | Re-audit when the recorded trigger fires and verify consuming paths before upgrades. No new vulnerability verification performed here. |
| [Proposal-topic placement](proposal-topics-bypass-sketches-companion.md) | Low / docs | M | Concrete doc-ownership inconsistency | Preserve approved decisions, move candidate mechanics and update all links; no product implementation implied. |

## Sketches judged on 2026-09-14

These are kept ideas, not discarded requirements. 25 of the 89 sketches were
judged then. Promote one when the decision or evidence in the last column exists.

| Entry | Potential impact | Scope | Why it is a sketch | What would make it actionable |
| --- | --- | --- | --- | --- |
| [Boot cache baseline](sketches/cache-miss-boot-baseline.md) | Medium cost visibility | L | Store, estimator and useful alert threshold unchosen | Select a bounded observation store and validate baseline behavior on known warm/cold and changed-boot examples. |
| [High-cadence sidebar catch-up](sketches/cached-sidebar-high-cadence-catch-up.md) | Medium–High | M | Hypothesized cross-product; no demonstrated failure | Run the stated cadence comparison and define convergence/resource ceilings; promote a reproduced failure or a bounded coverage task. |
| [Commit/session attribution](sketches/committed-change-session-attribution.md) | Medium | L | Git-notes direction authorized; detection, granularity and rewrite handling open | Choose first note granularity and commit-detection boundary; demonstrate correct mixed-session attribution without changing commits. |
| [Confusing settings umbrella](sketches/confusing-settings.md) | Medium–High | L | Many independent product/data-model decisions | Extract one approved interaction or diagnostic slice with an owner and test; do not implement the umbrella as one task. |
| [Full-stack degradation injection](sketches/full-stack-degradation-injection.md) | High diagnostic potential | L | Broad experiment infrastructure; useful first target unselected | Pick one observed failure and one perturbation boundary with a bounded recovery oracle before building a general framework. |
| [Live full-state backup](sketches/live-full-state-backup.md) | High | L | Complete store inventory and cross-writer barrier unresolved | Inventory authoritative state, choose availability/consistency boundary, then prove restore during concurrent mutation. |
| [Storage migration UI](sketches/network-filesystem-banner-offers-no-migration.md) | High for affected installs | L | Destination persistence and safe descriptor lifecycle undecided | Design recoverable whole-directory copy and next-start discovery; enumerate every writer and verify restart opens the new state. |
| [Oversized hub modules](sketches/oversized-hub-modules.md) | Indirect maintainability | L | No selected ownership split or observable user gain | Select a concrete leaking boundary and behavior-preserving extraction; size alone is not success. |
| [Per-session SQLite preference](sketches/prefer-per-session-sqlite-over-global-keyed-by-session.md) | Unmeasured | L | Architectural hypothesis; many current tables need global queries | Audit one candidate and compare contention, handles, space and query cost before choosing a migration or rule. |
| [Completion persistence](sketches/project-file-completion-persistence.md) | Medium on large projects | M | Explicitly optional; cold/restart benefit unmeasured | Measure cold inventory cost, select a disposable cache, and prove freshness across restart/checkout without project writes. |
| [Common-word basename aliases](sketches/project-path-basename-common-word-false-positives.md) | Low | S–M | Accepted tradeoff pending actual frustration | Collect disruptive false positives and intentional controls before choosing a filter. |
| [Extra basename replay scan](sketches/project-path-basename-replay-scan.md) | Unmeasured performance | M | Optimization hypothesis without measured cost | Measure no-link/early-link/collision cases; replace only if end-to-end improvement preserves prefix causality. |
| [Longer suffix aliases](sketches/project-path-suffix-aliases.md) | Low–Medium | M | Optional extension; memory/time bound unchosen | Select supported suffix behavior and budget; prove earlier links cannot be retargeted by later text. |
| [Project readiness overrides](sketches/project-queue-readiness-overrides.md) | Medium | M | Explicitly deferred extension plus separate blocking-mode proposal | Request the inherit/custom/none slice, test persistence and resolver behavior; keep blocking checks separate. |
| [Project speech vocabulary](sketches/project-specific-speech-vocabulary.md) | Medium–High | L | Ranking, project contributions and visualizer scope not selected | Choose transcript-only first slice and compare relevant selections across two projects with reset/fallback tests. |
| [Frozen file/revision shares](sketches/public-frozen-file-revision-shares.md) | Medium | L | Immutable target, payload, offline delivery and inventory unresolved | Select one immutable target and capability; prove captured bytes survive source change/deletion and revoke works. |
| [Quarto document rendering](sketches/quarto-aware-document-view.md) | Medium for document work | L | Useful outcome, but execution containment and first semantic slice unresolved | Choose inert preview support or explicit isolated render first; prove source binding, no project writes and missing-tool fallback. |
| [Cross-device scroll memory](sketches/server-synced-session-scroll-memory.md) | Medium | M–L | New server state and cross-device ordering decisions | Specify identity/order and capability fallback; two devices merge monotonically with bounded writes. |
| [Learned speech-error model](sketches/speech-recognition-error-modeling.md) | High potential | L | Requires reliable labels, retention and measured recognition benefit | Select consented correction evidence and held-out paired audio evaluation; distinguish edits from actual errors. |
| [Vocabulary ranking approximations](sketches/speech-vocabulary-ranking-approximations.md) | Unmeasured quality | M–L | Accepted approximations; reservation already addresses part of concern | Measure a concrete ranking miss or durability cost; compare one change against current selection and responsiveness. |
| [Transcript margin notes](sketches/transcript-margin-notes.md) | Unknown until content chosen | M | No note type or producer selected | Pick one useful note and responsive placement contract; verify dense notes and scroll stability. |
| [Suspected cut-off turn marker](sketches/unflagged-mid-sentence-turn-endings.md) | Low–Medium | M | No authoritative signal; heuristic fails across providers | Decide provider scope and false-positive tolerance, then validate held-out endings; display uncertainty honestly. |
| [Removing durable seen filter](sketches/vocabulary-seen-filter-may-be-redundant.md) | Potential simplification | L | Competing cursor/watermark/error-tolerance designs | Compare existing acquisition cursor first; choose exactness contract and prove replay/restart behavior against live learning. |
| [Future sandbox schema delivery](sketches/ya-facility-schema-delivery.md) | Conditional only | M | Explicitly no current defect; stricter sandbox is hypothetical | Reopen only when an actual harness-denied schema cannot use the existing authorized delivery path. |
| [Schedule management UI](sketches/yacron-scheduler.md) | Medium | M | Headless v0 Schedules exist; human CRUD, history and phone flows undesigned | Design the first-party-shaped UI over the v0 schedule operations; verify desktop and phone flows. |

## Keeping this current

- Reproduce a gap on current code before fixing it, and delete its entry in the
  commit that fixes it ([lifecycle](README.md#lifecycle)).
- Keep incidents and unfinished correctness work here even when diagnosis is
  hard. Move proposals that need a design into [sketches](sketches/).
- When a table row's gap closes, delete the row. Retake the counts at the next
  review rather than on every change.
