# Feature Comparison Matrix

Current comparison as of **2026-12-28**. Each competitor column summarizes its
dated source review; when a review and this table disagree, the review is
authoritative, and its date bounds the claim. "Not established" means the
review did not confirm the behavior, not that it is absent. The public
[`/compare`](https://yepanywhere.com/compare) page renders a subset of these
rows from [`site/src/data/comparison.ts`](../../site/src/data/comparison.ts);
update both together.

The original 2026-02-03 matrix (Codex App, Claude Desktop, emdash, Conductor,
HAPI and the February Happy) is preserved in Git history at
[`c996e07fa`](https://github.com/kzahel/yepanywhere/blob/c996e07fa/docs/competitive/feature-matrix.md).
Its YA cells for desktop distribution, Source Control, diffs, voice and
providers were already obsolete; do not use it as a gap list.

## Sources

| Tool | Review | Checked |
| --- | --- | --- |
| Claude Code Remote Control | [claude-code-remote-control.md](claude-code-remote-control.md) | 2026-12-28 |
| Codex Remote Control | [codex-remote-control.md](codex-remote-control.md) | 2026-12-28 |
| T3 Code | [t3code.md](t3code.md), [remote environments](t3code-remote-sessions.md) (supersedes September absence claims), [v0.1.14 release assets](https://github.com/pingdotgg/t3code/releases/tag/v0.1.14) for host OS | 2026-09-04 source; 2026-10-03 source; 2026-10-17 follow-up; 2026-12-06 release check; 2026-12-28 v0.1.18 documentation |
| Paseo | [paseo.md](paseo.md) | 2026-11-26; 2026-12-28 release notes |
| Warp | [warp.md](warp.md) | 2026-10-02 |
| Paradev | [paradev.md](paradev.md) | 2026-11-25; 2026-12-28 release notes and docs |
| Happy | [happy.md](happy.md) | 2026-10-17 |
| bb | [bb.md](bb.md) | 2026-09-13; 2026-12-28 README |
| CosmoRemote | [cosmoremote.md](cosmoremote.md) | 2026-09-20 |

YA cells follow the [feature](../../site/src/data/features.ts),
[provider](../../site/src/data/providers.ts) and
[distribution](../../site/src/data/distributions.ts) registries and the
[roadmap](../roadmap/README.md). **Unreleased** marks a YA capability that is on
`main` but not in the latest npm release, 0.15.1 (2026-12-04).

## Execution and providers

| | Yep Anywhere | Claude RC | Codex RC | T3 Code | Paseo | Warp | Paradev | Happy | bb | CosmoRemote |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Where agents run | User's servers | Local `claude` process | ChatGPT desktop app on the host; SSH hosts it manages; `codex remote-control` daemon | User's machines; remote environments | Paseo daemon on user's hosts | Local terminal; hosted or self-hosted cloud runs | User's machines; paid cloud workspaces | Happy Agent daemon, local or server | Host daemons | Mac bridge |
| Runtime model | Official provider CLIs/SDKs; provider-native transcripts | Claude Code itself | Codex app server | Provider drivers; T3 event store | Provider integrations plus generic ACP | Warp Agent; third-party CLIs in terminal | Terminal CLIs; ACP chat | Happy's own unified harness | Provider bridges; bb SQLite threads | Provider CLIs, one-shot or persistent |
| Providers | Claude Code, Codex, Antigravity stable; Grok Build, pi, OpenCode experimental; Copilot CLI read-only | Claude Code | Codex | Ten named, including Claude, Codex, OpenCode, Grok, Antigravity and Copilot, plus any ACP agent | Ten documented at review, Mistral Vibe since, plus generic ACP | Warp Agent plus 15 advertised CLIs | Any CLI; chat for Claude, Codex, OpenCode, Pi, Antigravity | Claude, Codex, Grok | Claude, Codex, Pi, five ACP + custom | Claude, Codex, Cursor, terminal |
| Multi-account | Optional Agent Auth Router pools for Claude, Codex and Antigravity; mid-session switch for Claude/Codex; several routers at once (unreleased) | Not established | Not established | Provider instances for separate accounts | Not established | Not established | Several logins per agent, switch at a usage limit; Managed logins route through Paradev | Not established | Experimental account pooler | Not established |
| Survives client disconnect | Yes | Yes, while local process runs | Yes, while the desktop app stays open and the host awake | Yes | Yes | Viewer may leave; owner keeps running | Yes (host service / PTY daemon) | Yes | Yes | No: transport loss can end owned sessions |
| Survives server reload | Provider Host on supported launches | N/A | N/A | Eligible threads can resume through the opt-in Continue threads after restarts setting | Opt-in resume prompt after restart | Not established for desktop PTY | Not established | Persisted sessions resume after daemon restart | Not established | No |

## History and session management

| | Yep Anywhere | Claude RC | Codex RC | T3 Code | Paseo | Warp | Paradev | Happy | bb | CosmoRemote |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Sessions started elsewhere | Automatic discovery across CLIs, IDEs, first-party apps | Published or server-created sessions | Start or continue chats in host projects | Imports projects and recent conversations, best-effort | Explicit Import Session | Native capture for managed runs | Per-workspace native history | Happy runtime sessions | bb threads with resume ids | Scans Claude/Codex/Cursor history |
| Attention triage | Tiered Inbox, global activity; session labels (unreleased) | Session list; push when Claude needs a decision | Notifications when a task finishes or needs attention | Pin, snooze, settle, thread groups | Not established | Mailbox, tab status | Board, attention badges | Project grouping | Unread/pending, sections | Fleet status filters |
| One view across machines | Fleet Inbox over paired servers (unreleased) | Sessions from connected machines in one list | Switch between connected hosts | Threads from every connected environment | Saved host profiles; merged view not established | Not established | Mobile Home **All hosts** view | Several machines per phone account | One server, enrolled hosts | Multi-Mac fleet (Pro) |
| Conversation forks | Native fork/clone from completed turn (provider-dependent) | Fork from claude.ai/code | Not established | Native and portable forks, `/fork`, checkpoint rollback | History-attachment forks | Earlier-turn Warp forks | Supported CLIs | Not implemented in new harness | Fork API/CLI/UI | Not established |
| Project-directory writes | App-data-only by default | Optional worktrees | Optional managed worktrees | Hidden checkpoint refs | Managed worktrees | Worktree creation | Worktree per task by default | Managed worktrees | Managed worktrees | Not established |

## Coordination and automation

| | Yep Anywhere | Claude RC | Codex RC | T3 Code | Paseo | Warp | Paradev | Happy | bb | CosmoRemote |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Agents working with agents | Alpha, opt-in HTTP v0 Agent API and `ya-v0` CLI: start, message, approve and follow sessions across providers; Project Boss (unreleased) | Messages between a user's own Claude sessions | One chat can hand another to a connected host | Delegation across providers and linked machines; MCP server and `t3 thread` CLI for outside agents | CLI, TypeScript SDK, opt-in MCP tools for mixed-provider workers | Coordinated multi-agent runs, API | CLI, SDK and MCP | Mixed-model delegation and agent messaging | CLI, SDK, delegation across harnesses | Not established |
| Schedules | Project Queue when a project goes quiet; cron and one-shot Schedules through the v0 API, no management UI (unreleased) | Claude Code `/loop`, Desktop and cloud tasks | Scheduled tasks in the desktop app | Scheduled tasks on web, desktop and mobile | Cron schedules and heartbeats, in the app, CLI and MCP | Cron | Schedules (Pro) | Durable scheduling | Recurring and one-shot jobs | Not established |
| Event triggers | None | Channels push outside events into a session | App events on ChatGPT web and mobile, not on the host | Webhooks; Workflows (Labs) | GitHub, Linear, Slack, Discord and webhooks through Hub | Integration triggers | GitHub, Slack, Linear, Sentry, webhooks | Not established | Not established | Not established |

## Remote access and privacy

| | Yep Anywhere | Claude RC | Codex RC | T3 Code | Paseo | Warp | Paradev | Happy | bb | CosmoRemote |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Remote paths | Direct LAN/Tailscale; free relay; self-hosted relay | Anthropic API | OpenAI relay between authorized ChatGPT devices; SSH to managed hosts | Direct, Tailscale, SSH, T3 Connect | Direct, Tailscale, SSH, relay | Warp sharing service | Hosted relay | Encrypted relay for mobile; Tailcat for remote Desktop | bb connect proxy; Tailscale Serve | Same-LAN WebSocket; hosted TLS relay |
| Application-layer E2E | Yes: SRP-6a + NaCl secretbox | Not described (TLS); transcript stored by Anthropic | Not described | Not found for Connect | Yes: Noise NK, legacy NaCl | No: content uploaded | No: relay reads HTTP | Yes, for the mobile relay | No: proxy reads traffic | No: TLS relay |
| Hosted account for remote | None | Claude plan; no API keys | ChatGPT workspace with Codex access | T3 account for Connect and mobile push; free accounts link three hosts | None for core remote access; Paseo Hub has its own organizations | Warp account | Paradev identity; Pro | Phone account (QR pairing) | GitHub login for connect | Hosted account/pairing |
| Push payload | Generic bounded native push; Web Push | Claude app push | ChatGPT app notifications; payload not established | Sanitized activity metadata to relay | Expo push with preview text; opt-in to hide previews | Not established | Live Activities; push forthcoming | Notifications | Titles and previews via Expo | Pro push |
| Multi-machine | Authorized cross-provider session commands across paired servers (Server Connections, alpha HTTP v0 Agent API) | Discovery and messaging between eligible Claude sessions connected through Remote Control | Pair each controller with every host; hand a chat between hosts | Linked machines, SSH, moving a thread with its code | Saved host profiles; CLI targets reachable daemons; optional Paseo Hub dispatch | Cloud and self-hosted workers | Machines, cloud workspaces | Several machines per phone account | One server, enrolled hosts | Multi-Mac fleet (Pro) |

## Distribution and licensing

| | Yep Anywhere | Claude RC | Codex RC | T3 Code | Paseo | Warp | Paradev | Happy | bb | CosmoRemote |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Host OS | macOS, Windows, Linux (npm); signed desktop beta on macOS/Windows | Wherever Claude Code runs | macOS, Windows (ChatGPT desktop app); Linux used but not listed as supported ([note](codex-remote-control.md#linux-and-headless-hosts)) | macOS, Windows, Linux | macOS, Windows, Linux | macOS, Windows, Linux | macOS; Linux experimental | macOS, Windows, Linux | Apple Silicon; Linux and Windows alpha; WSL2 | macOS only |
| Mobile | Browser; Android app on Google Play (177 countries and regions, excluding France); iOS internal TestFlight | Claude iOS/Android apps | ChatGPT iOS/Android apps; another Mac or Windows desktop where rolled out | iOS/Android store apps | iOS/Android store apps | Mobile browser | iOS/Android apps (Pro) | iOS/Android apps | Expo shell, early access | iOS/Android apps |
| Browser extension | Chrome Web Store side panel (GitHub, Jira, Slack) | N/A | N/A | Not established | Not established | Not established | Not established | Not established | Not established | Not established |
| License | MIT | Proprietary | Proprietary | MIT | Apache-2.0 | AGPL client; hosted services | MIT source | MIT | MIT | MIT-labeled bridge; closed apps/relay |
| Remote/mobile price | Free | Included in Claude plans | Requires Codex access in ChatGPT | Not established | Not established | Free and paid plans | Starts at Pro: $20/user/month monthly, $16 billed annually | Free core; paid voice allowance | Connect pricing not established | Free tier; Pro $2.99/month |

## Adjacent YA surfaces

These have no direct column equivalent above and are listed so comparisons do
not omit them: isolated managed HTML artifact viewing, interactive over encrypted
remote connections on eligible hosted clients and verified in Chrome; experimental Device Bridge streaming of Android devices,
emulators and iOS Simulators; default-off Machine Control hand-off to a
separately installed, verified app; local speech-to-text backends; read-only
public session and file shares (relay-readable, opt-in); limited users
(preview; starting or joining sessions requires the Linux project-write
sandbox). CosmoRemote's integrated simulator build/test loop and Paradev's
Design Mode and Pages are the closest competitor analogues.

## Where YA trails

- Managed worktree lifecycle and integrated forge workflows (T3, Paseo,
  Paradev, bb). Both first-party tools also offer worktrees.
- Integrated terminal and browser workbench (T3, Warp, bb).
- Public native iOS App Store distribution (Android is live on Google Play in supported regions; iOS is in internal TestFlight; T3, Paseo, Happy, CosmoRemote, and Paradev ship public store apps on both platforms).
- Scheduling with a management UI (T3, Paseo, Warp, Paradev, bb and both
  first-party vendors) and event-triggered automation (T3, Paseo Hub, Warp,
  Paradev). YA Schedules are API-only and unreleased.
- Moving a session and its code to another machine (Codex Handoff, T3).
- Agent coordination maturity: YA's v0 API is alpha and opt-in, while T3, Paseo
  and Paradev ship released MCP and CLI surfaces.
- Offline mobile outbox (T3).
- Distribution and audience size: at 2026-12-28 YA had 574 GitHub stars
  against T3 Code's 115,005, Warp's 66,457, Paseo's 29,104 and Paradev's 17,756.

## Last Updated

2026-12-28. Warp, Happy and CosmoRemote cells still rest on their September and
October reviews.
