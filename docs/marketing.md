# Yep Anywhere Marketing Plan

Refreshed 2026-12-06, replacing the 2026-02-18 plan. Public copy rules live in
[website product communication](../topics/website-product-communication.md);
this plan covers positioning, audiences and channels. Current delivery work is
[Plan 202](tactical/202-marketing-onboarding-and-demo-refresh.md); it does not
displace the [roadmap's](roadmap/README.md) priority of publishing the desktop
and mobile apps.

## Goal

Make Yep Anywhere the default choice for developers who run official coding
agents on their own machines and want the complete workspace from any browser,
without handing session traffic to a hosted service.

## Positioning

### Category

A self-hosted, browser-first supervisor for official coding agents. Not a chat
wrapper, a recreated agent harness, or a phone-only companion.

### One-line pitch

Run Claude Code, Codex and other coding agents on your machines, then supervise
supported sessions from any modern browser, with your existing subscriptions.

### What sets it apart

The [comparison page](https://yepanywhere.com/compare) and
[feature matrix](competitive/feature-matrix.md) carry the dated evidence. Lead
with the combination, not any single feature:

1. **Private by architecture.** No hosted account. Direct LAN/Tailscale, or an
   SRP-6a + NaCl end-to-end encrypted relay that forwards ciphertext and can be
   self-hosted. Public shares are a separate, opt-in path the relay can read.
2. **The history you already have.** Provider-native transcripts from CLIs,
   IDEs and first-party apps appear automatically; projects stay clean by
   default.
3. **Official CLIs, existing subscriptions, many agents.** Claude Code and
   Codex stable; Antigravity, Grok Build, pi and OpenCode experimental;
   Copilot CLI read-only. Optional Agent Auth Router pools accounts for
   eligible local, unsandboxed Claude Code, Codex and Antigravity launches on
   macOS or Linux servers (Antigravity needs a compatible router).
4. **Agents across machines.** Server Connections and the alpha HTTP v0 Agent
   API.
5. **macOS, Windows and Linux, free remote access.** Servers on all three;
   signed desktop beta; free browser, relay and Chrome Web Store extension;
   Android Open testing in supported regions.

### Where others lead

Say so plainly: managed worktrees and forge workflows (T3 Code, Paseo,
Paradev), native store apps and audience (T3 Code, Happy, Paseo), integrated
terminal workbench and automation (Warp), first-party convenience (Claude Code
and Codex Remote Control). Engineers trust a page that admits this.

## Target users

- Developers already using Claude Code or Codex in a terminal, IDE or desktop
  app who want to keep going from another device.
- People running agents on several machines or accounts.
- Privacy-conscious engineers and teams who will not route session content
  through a third-party service.
- Windows and Linux users underserved by Mac-only or WSL-only tools.

## Messaging pillars

1. Keep your workflow: the sessions you already started are there.
2. The full workspace in any modern browser, not a cut-down phone view.
3. Your machines, your accounts, your keys.
4. Coordinate agents across providers and machines.

## Claims guardrails

- Every competitor claim cites a dated review in
  [docs/competitive/](competitive/README.md) and states when it was checked.
  Write "not established" rather than guess.
- Do not claim plan eligibility, bypassed limits, "every agent" or "every
  device". Scope "no provider proxy" to ordinary direct sessions.
- State distribution precisely: desktop beta; Android Open testing in 177
  countries and regions, France excluded; iOS internal TestFlight.
- Never use real Agent Auth Router accounts, pools or private email addresses
  in screenshots, demos or copy.

## Channels

- **Website:** home, `/features`, `/docs`, `/compare` and dated `/news` posts.
- **Hacker News, Reddit (`r/ClaudeAI`, `r/codex`, relevant dev subreddits),
  X:** technical posts and short clips; lead with the engineering story.
- **YouTube:** workflow walkthroughs and the security model.
- **GitHub:** README, releases, and community pull requests under
  [CONTRIBUTING.md](../CONTRIBUTING.md).
- **Stores:** Chrome Web Store and Google Play listings with current
  screenshots.

## Content

- Dated release recaps; the [Winter 2026 update](https://yepanywhere.com/winter-2026)
  covers July through December.
- "Pick up a session started elsewhere" demo: start in a terminal, open the
  session on a phone, approve an action, send review feedback.
- Security model explainer: direct, relay, self-hosted relay and public shares.
- Cross-machine coordination with the v0 Agent API.
- Comparison updates when a tracked tool changes materially.

## Assets (Plan 202)

| Step | Asset | Status |
| --- | --- | --- |
| 1 | Open community pull requests; factual fixes | Landed |
| 2 | README and home positioning; new feature guides | Written, in review |
| 3 | First-run onboarding with relay and provider detection | Open |
| 4 | `/compare`, Winter 2026 news post, refreshed competitive docs | Written, in review |
| 5 | Scripted, repeatable marketing screenshots | Open |
| 6 | Zero-backend interactive `/demo` | Open |
| 7 | Cross-linking, verification, website deployment | Open |

Screenshots and the demo use fictional projects and accounts and render real
client components, never a marketing-only copy.

## Measures

Cloudflare Web Analytics reports aggregate page paths only; there is no event
tracking and none in the hosted client.

- Paths: `/compare` and `/news` to `/docs/getting-started`.
- npm downloads, GitHub stars and release-asset downloads.
- Chrome Web Store installs and Google Play Open testing enrollment.
- Community pull requests and issues opened.

## Next actions

1. Finish Plan 202 steps 3–7 and deploy the website.
2. Share the Winter 2026 post and `/compare` on Hacker News, Reddit and X.
3. Record the "pick up a session started elsewhere" clip from the scripted
   screenshot fixture once step 5 lands.
