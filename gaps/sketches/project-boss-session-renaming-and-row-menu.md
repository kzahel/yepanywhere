# Boss session renaming & direct row `...` menu in the Boss rail

Status: sketch (2026-12-25)
Where: `scripts/ya-v0.mjs`, `packages/shared/src/projectBoss.ts`, `packages/server/src/routes/v0/` (optional `title` on `createSession`), `packages/client/src/components/ComposerSubagentsBar.tsx`

## Problem

1. **Noisy worker titles under a boss:** Existing or adopted sessions often carry
   truncated raw first prompts as their title (e.g. `"my colleague's first attempt
   at AI-written code (his project). add any *substantial* comments..."`), and
   newly spawned worker sessions have no title at creation time. The v0 server
   already supports `POST /v0/servers/{serverId}/sessions/{sessionId}/metadata`
   (`{"title": "..."}`), but:
   - `scripts/ya-v0.mjs` exposes `/metadata` only for `adopt`/`release`, not for
     renaming;
   - `DEFAULT_PROJECT_BOSS_PROMPTS` (`packages/shared/src/projectBoss.ts`) never
     tells a boss it can improve unclear worker titles;
   - `createSession` does not accept an initial `title`, forcing a racy second
     `/metadata` call after `409 session_not_ready` clears.
2. **Manual management requires opening a new tab:** Each row in the Boss rail
   (`ComposerSubagentsBar.tsx`) currently offers only the row link and the
   open-in-new-tab icon (`↗`). Renaming, generating a title, starring, stopping,
   or removing a session from the boss roster requires navigating away or opening
   a tab first.

## Proposed design

### 1. Boss-driven renaming (`ya-v0` + `createSession` + boss prompt)

- **CLI (`scripts/ya-v0.mjs`):** Add `ya-v0 title <sessionId> <title>` (and
  `--clear` to pass `title: null`, restoring the native title) backed by the
  existing `POST .../sessions/{id}/metadata` endpoint.
- **Preserve provider-generated titles (e.g. Antigravity, 2026-12-25):**
  Antigravity already uses a model to generate a concise native title, so do
  not interfere with or preempt `agy` native titles by default (e.g. keep
  optional `title` on `createSession` / `ya-v0 new --title` opt-in for raw
  first-prompt harnesses rather than forcing a launch title on `agy`).
- **Title-provenance metadata (`hasCustomTitle` / `titleSource`):** Expose
  whether a session's title is intentional (`hasCustomTitle`, plus ideally
  distinguishing `"custom"` vs. `"provider-generated"` vs. raw
  `"first-prompt"`). **Class both Antigravity model-chosen titles and YA
  auto-title / generated titles as `hasCustomTitle: true` once received
  (2026-12-25)** so bosses treat them the same as a user custom title
  (appending ` - <current scope/status>` instead of replacing the stem,
  avoiding "where did the title go?" surprises).
- **Preserve custom title stems (`<custom> - <current scope/status>`,
  2026-12-25):** When a session already has a custom title, the boss should
  **never** freely replace the stem — instead append/update a concise
  ` - <current scope/status>` suffix (and replace only raw truncated
  first-prompt titles freely, noting renames briefly).
- **Boss prompt (`packages/shared/src/projectBoss.ts`):** Add one concise line
  documenting `ya-v0 title ID "..."` with those rules: replace ugly raw
  first-prompt titles, leave good provider-generated titles (like `agy`)
  alone unless updating scope, and on custom titles only append/update
  ` - <current scope/status>`.

### 2. Direct `...` (`SessionMenu`) button in the Boss rail

- **Placement (`ComposerSubagentsBar.tsx`):** Render a compact `...`
  `SessionMenu` trigger (`useEllipsisIcon`, small icon button) directly beside
  the existing new-tab (`↗`) button on each row representing a full YA session
  (`isBoss` members and `kind === "created_session"` rows — omit for lightweight
  native `provider_child` rows that are not standalone YA sessions).
- **Actions immediately reachable without opening a tab:**
  - **Rename** (reusing existing `SessionRenameEditor` / rename modal flow)
  - **Generate title** (provider helper)
  - **Remove from boss** (`ProjectBossMenuItems`)
  - Standard session actions already in `SessionMenu` (Star, Archive, Labels,
    Copy ID/prompt, Stop/Terminate, Open in new tab).
- **UI & performance constraints:**
  - Portal the menu popover outside `.details` so `overflow: auto` in the Boss
    rail never clips it on desktop or 375×812 mobile.
  - Keep row click targets cleanly separated (`stopPropagation` / sibling
    action cluster outside `<Link>`), with keyboard focus and narrow-width
    layout verified at 1200×600 and 375×812.
  - Mount rename dialog state at the rail/disclosure level (not per row) so a
    boss with 10+ workers stays lightweight.
- **Optimistic & live title freshness (verified stale-title paths today):**
  For running processes (`useProcesses.ts:320`) and sessions loaded in
  `clientSummaryStore`, custom renames (`session-metadata-changed`) already
  propagate live. Two real paths still go stale and should be fixed alongside
  renaming:
  1. **`useSessionSubagents.ts:285-290` ignores `member.title` for boss-created
     sessions:** `relationshipChildren(page, sessionId)` populates
     `children.set(id, { title: proof.title })` (a creation-time snapshot), and
     the subsequent loop `if (!children.has(member.sessionId))` skips merging
     `member.title` from the refreshed `ProjectBossRoster`. When a boss-created
     worker is stopped (not in `useProcesses`) and outside `clientSummaryStore`
     (e.g. cross-project or outside the loaded sidebar window), renames stay
     stuck on the creation-time `proof.title`. Merge `member.title` over
     `proof.title` whenever `underBoss.members` has a fresher title.
  2. **Native provider auto-titling (`useProjectBosses.ts:25-48`):**
     `REVALIDATE_EVENTS` listens to `session-metadata-changed` (custom titles)
     but not native title changes (e.g. Antigravity auto-titling after turn 1),
     leaving `roster.members[].title` stale until refresh/reconnect for
     unloaded cross-project workers.

## Verification plan (when implemented)

- Unit/API tests: `ya-v0 title` (set + `--clear`), optional `createSession`
  `title` field, and `hasCustomTitle` metadata visibility.
- Client tests + UI captures: `ComposerSubagentsBar` row `...` menu opens,
  triggers rename + remove-from-boss without navigating away, and renders cleanly
  at 1200×600 and 375×812 without popover clipping or button overlap; add a
  regression test in `useSessionSubagents.test.tsx` verifying a renamed stopped
  boss-created worker shows `member.title` instead of stale creation-time
  `proof.title`.

Contributing-model: 4-neon-high
