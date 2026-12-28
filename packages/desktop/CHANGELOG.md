# Changelog

## [Unreleased]

## [0.18.0] - 2026-12-28

### Added
- Bundle Yep Anywhere 0.16.0: Fleet Inbox across paired servers, Project Boss
  coordination, session labels and visibility filters, Grouped Inbox, alpha v0
  schedules and CLI coordination, multiple Agent Auth Routers with the
  `/routers` quota dashboard, linked Git worktree support, Direct-only Remote
  Access, Antigravity on Windows, and `pi` / `CodexOSS` approval and steering
  controls.
- Let users on the published 0.17.x Latest builds switch to Stable and update
  through the signed updater.

### Changed
- Update bundled providers (Claude Agent SDK 0.3.357, Codex 0.180.0, pi 1.11.0,
  Grok 1.0.106), desktop/client Vite dependencies, and Windows provider-host
  reliability.

### Removed
- Remove the legacy Gemini CLI provider, including read-only viewing of past
  sessions; use Antigravity for Gemini models.

## [0.16.0] - 2026-12-04

### Changed
- Bundle Yep Anywhere 0.15.1 with improved Antigravity titles, subagents,
  native tool output, and queue handling. Direct account quota uses `agy usage`
  on macOS and Linux with `agy` 1.5.22 or newer.
- Let users on the published 0.15.x Latest builds switch to Stable and update.

### Fixed
- Follow Claude transcripts when Claude moves them into or out of a worktree.
- Update the desktop cookie dependency and the client diagram sanitizer.

## [0.14.1] - 2026-11-24

### Fixed
- Retry desktop dashboard sign-in when its one-time code is rejected. If the
  retry also fails, reopen the dashboard without restarting Yep Anywhere.

## [0.14.0] - 2026-11-23

### Added
- Bundle Yep Anywhere 0.14.0, with Antigravity model and thinking controls,
  native subagent links, and optional per-session Agent Auth Router pools.
- Allow users on the published 0.13.x Latest builds to switch to Stable and
  install this update.

### Changed
- Require Antigravity CLI `agy` 1.5.13 or newer. Read its conversation history
  from the native log and run live Antigravity sessions in the Provider Host.
- Keep saved Gemini CLI and Gemini ACP conversations readable after retiring
  execution. Let active Gemini turns finish before upgrading.
- Refresh compatibility for Codex, Claude Code, Pi, and Grok.

### Fixed
- Preserve Unicode in Codex streams and history, and keep provider message
  order in the session timeline.
- Retry cleanup when Windows briefly locks files from the Codex startup check.
- Serve reserved Project App addresses immediately.

## [0.12.2] - 2026-11-19

### Fixed
- Retry temporary-file cleanup when Windows briefly locks the Codex startup
  check's files, so the desktop app can start the session.

## [0.12.1] - 2026-11-16

### Added
- Select and verify provider CLI installations, including managed overrides
  and discovery of the default fnm installation.
- Pair with a hosted Agent Auth Router using a browser code, and use current
  peer session controls and bounded conversation history through the agent API.
- Stable 0.12.1 overtakes the 0.11.x Latest series, allowing those users to
  select Stable and upgrade through the signed updater.

### Changed
- Reduce repeated provider-history reads and move the Claude transcript index
  into a rebuildable cache.
- Improve Settings navigation, sidebar menus and session status controls.

### Fixed
- Preserve freshly typed prompts and staged files when the initial acting
  account lookup finishes, while keeping existing account drafts isolated.
- Preserve queued work through orderly server reloads and improve session
  catalog identity and project-path handling.
- Keep composer drafts and sent markers contained during session navigation,
  and preserve correctable user-prompt output.
- Recover from malformed legacy API receipts without blocking server startup.

## [0.12.0] - 2026-11-16

- Canceled before installer publication after failed-attempt CI review exposed
  an initial account-binding input-loss race. Superseded by 0.12.1.

## [0.10.0] - 2026-11-12

### Added
- Bundle Yep Anywhere 0.12.0's session identity and relationship work,
  provider-waiting Inbox section and current provider integrations.
- Stable 0.10.0 overtakes the 0.9.x Latest series, allowing those users to
  select Stable and upgrade through the signed updater. The prepared 0.8.0
  Stable was never tagged; it would have ranked below Latest 0.9.x.

### Changed
- Refresh shared controls, menus, forms, dialogs and status indicators.
- Store the session catalog in SQLite and reduce repeated discovery work.

### Fixed
- Preserve composer drafts and attachments through transitions and improve
  managed artifact viewing and nested provider output attribution.
- Bundle current dependency fixes and bounded log retention.

## [0.6.0] - 2026-10-24

### Added
- Bundle Yep Anywhere's current server and client: ticket-description search,
  existing-folder project setup, provider updates and improved microphone input.
- Stable 0.6.0 overtakes the 0.5.x Latest series, allowing those users to select
  Stable and upgrade through the existing signed updater.

### Fixed
- Preserve Codex steering, composer focus and drafts through active sessions.
- Improve public app links, PDF handoff, sandboxed previews and reply delivery.
- Bundle the patched JavaScript and Rust runtime/network dependencies.

## [0.4.1] - 2026-10-20

### Added
- Choose Stable or Latest nightly updates in the desktop updater. Returning
  from Latest waits for a newer Stable; this release supersedes the 0.3.x
  nightly series.
- Bundle the current server and client, including managed artifact viewers,
  sandboxed project apps and templates, project rendez uploads, and improved
  draft recovery and session navigation.

### Fixed
- Bundle markdown-it 15.0.2 for GHSA-r7fv-28h4-cvq7.
- Sign bundled macOS shared libraries before notarization and remove nested
  package executable links from the installed runtime.
- Preserve the exact bundled source identity and require complete signed
  installers and verified updater artifacts before publication.

## [0.2.2] - 2026-09-26

### Security
- Updated the desktop shell's Rust dependencies past published advisories: rustls and rustls-webpki (certificate revocation list and name-constraint handling), h2 (unbounded empty DATA frames), tar (PAX header handling when the macOS updater unpacks an update), serde_with, quick-xml and anyhow.

## [0.2.1] - 2026-09-22

### Fixed
- Windows releases and automatic updates now use only the per-user NSIS installer; the elevated MSI is no longer published.

## [0.2.0] - 2026-08-31

### Fixed
- Reopening the running macOS app now restores its dashboard instead of leaving the tray-only process hidden.
- The x64 Windows installer now includes and selects a native ARM64 Bun runtime on Windows ARM64, preventing the bundled server from crashing under x64 emulation.
- Desktop release builds now preserve workspace-level dependency overrides while assembling the bundled server, keeping frozen-lockfile CI builds reproducible.
- Windows runtime preparation now uses the built-in archive tool instead of legacy Windows PowerShell modules, including on ARM64 development and smoke-test machines.

## [0.1.3] - 2026-08-01

### Fixed
- Ordinary cloned and forked sessions no longer inherit `/btw` Mother badges or navigation; legacy session metadata is repaired when it loads.

## [0.1.2] - 2026-08-01

### Fixed
- Update results now foreground the trusted desktop updater window instead of appearing behind the active macOS application.
- Settings → About now distinguishes the desktop release from the exact bundled YepAnywhere build instead of reporting the packaged server as an unknown source checkout.

## [0.1.1] - 2026-07-30

### Fixed
- Hardened macOS releases now preserve the JavaScriptCore JIT entitlement required by the bundled Bun runtime, preventing a `SharedArrayBuffer is not defined` server startup failure.
- macOS release builds now smoke the Bun and server resources from the final signed app before artifacts are uploaded.
- Local macOS runtime preparation no longer crashes after a successful ad-hoc Bun signature.

### Changed
- Tagged macOS releases now require complete Developer ID signing and notarization credentials.

## [0.1.0] - 2026-07-30

### Added
- A commit-matched bundled server/client resource and hash-verified private Bun runtime.
- Reload-safe loopback dashboard authentication using one-time bootstrap codes and an HttpOnly session cookie.
- Desktop diagnostics with bounded server output, retry, quit, and stable/development runtime identification.
- Advisory Claude/Codex application detection with links to the official installers when neither is found.
- Windows Job Object ownership for the bundled server process tree.
- A packaged-runtime smoke test that exercises dynamic-port readiness, health, bootstrap, and authenticated API access.
- Explicit dashboard-close choices to unload the hidden WebView after five minutes, keep it loaded, or quit Yep Anywhere.

### Changed
- First launch now opens the bundled dashboard directly; the multi-page component installer and provider login wizard have been removed.
- Desktop updates replace the shell, Bun runtime, and YA server/client as one tested unit.
- Production builds ignore ambient `YEP_DEV_DIR`; debug builds retain the explicit checkout-backed development path.
- Tauri is pinned to 2.11.5 with explicit command manifests, per-window capabilities, and packaged/server content security policies.
- Windows installer shutdown targets only Yep Anywhere's process tree and never kills unrelated `bun.exe` processes.
- Tagged releases now require updater signing and complete Windows code-signing credentials.
- The default close behavior now keeps the bundled server running while unloading a dashboard that remains hidden for five minutes; reopening restores its last route.
- Existing `run_in_background` preferences migrate to the corresponding explicit close behavior.
- Clean desktop profiles now bypass the legacy web onboarding wizard as required by the v0 first-launch flow.
- Register the single-instance guard before all other Tauri plugins so rapid or repeated launches focus the existing dashboard without starting a competing app instance.

### Fixed
- Desktop runtime preparation now handles Windows archive paths and clean CI package stores without weakening lockfile-pinned dependency selection.
- Desktop CI now retries one failed macOS Tauri build or upload to absorb transient DMG assembly failures before requiring intervention.
- Signed macOS packages now sign and verify native modules nested in the bundled server before app notarization.

### Removed
- First-run downloads of Yep Anywhere, Bun, Claude Code, and Codex.
- Desktop PTY, general shell, provider authentication, and component installer commands.

## [0.0.5] - 2026-06-27

### Fixed
- Task and plan lists no longer render an undersized in-progress indicator.
- Patient message queue no longer merges multiple queued messages into a single turn.

### Changed
- Release builds are pinned to the macOS 26 CI runner image for reproducible signing and notarization.

## [0.0.4] - 2026-06-27

### Added
- Desktop auto-update checks and updater endpoint.
- Server output surface for viewing server logs in the desktop app.
- Codex CLI support wired into the desktop server.

### Changed
- Canonicalized startup environment variables to the `YEP_` prefix, with migration from legacy names.
- macOS builds are now signed with Developer ID and notarized; Windows builds are signed via Azure Trusted Signing.

## [0.0.3] - 2026-06-01

### Fixed
- Allow unsigned macOS desktop builds when Developer ID signing secrets are not configured.

## [0.0.2] - 2026-06-01

### Added
- Windows local installer script for testing the desktop app from a normal per-user installation.
- Claude child-process diagnostics for Windows session startup failures.

### Fixed
- Desktop startup health probe and allowed-host handling for Windows Tauri origins.

## [0.0.1] - 2026-06-01

### Added
- Disposable desktop release for validating CI artifacts, signing fallback, and release publishing.
