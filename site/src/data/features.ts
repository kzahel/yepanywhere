import type { ProviderId } from "./providers";

export type FeatureStatus = "stable" | "experimental";
export type FeatureCategoryId =
  | "supervise"
  | "coordinate"
  | "providers"
  | "review"
  | "connect";

export interface FeatureCategory {
  id: FeatureCategoryId;
  title: string;
  eyebrow: string;
  description: string;
}

export interface PublicFeature {
  id: string;
  title: string;
  summary: string;
  category: FeatureCategoryId;
  status: FeatureStatus;
  docsPath: `/docs/${string}`;
  providers?: readonly ProviderId[];
  availability?: string;
  image?: { src: string; alt: string };
  featured?: boolean;
  sourceRefs: string[];
}

export const featureCategories: FeatureCategory[] = [
  {
    id: "supervise",
    title: "Supervise from any screen",
    eyebrow: "Stay in the loop",
    description:
      "Keep agents moving from another computer, a tablet, or a phone without moving the work off the host.",
  },
  {
    id: "coordinate",
    title: "Run many agents without losing track",
    eyebrow: "Stay oriented",
    description:
      "See attention, activity, and queued work across projects in one place.",
  },
  {
    id: "providers",
    title: "Use the agents you already trust",
    eyebrow: "One interface",
    description:
      "Work across first-class providers and clearly labeled experimental integrations.",
  },
  {
    id: "review",
    title: "Review and ship from the same surface",
    eyebrow: "Close the loop",
    description:
      "Inspect files, diffs, Git state, artifacts, shares, and running apps remotely.",
  },
  {
    id: "connect",
    title: "Connect without giving up control",
    eyebrow: "Local by design",
    description:
      "Choose direct access or an end-to-end encrypted relay while sessions stay local.",
  },
];

export const features = [
  {
    id: "cross-device-control",
    title: "Any browser, any host",
    summary:
      "Use any modern web browser—on another computer, a tablet, or a phone—to supervise sessions running on another host.",
    category: "supervise",
    status: "stable",
    docsPath: "/docs/remote-access",
    featured: true,
    sourceRefs: ["README.md", "site/src/content/docs/remote-access.md"],
  },
  {
    id: "mobile-approvals",
    title: "Mobile approvals",
    summary:
      "Review tool requests, answer questions, and unblock an agent from a touch-friendly session view.",
    category: "supervise",
    status: "stable",
    docsPath: "/docs/sessions-and-approvals",
    providers: ["claude", "codex", "antigravity"],
    image: {
      src: "/screenshots/mobile-approve-edit.png",
      alt: "Approving a coding agent file edit from a phone",
    },
    sourceRefs: [
      "README.md",
      "packages/client/src/components/ToolApprovalPanel.tsx",
    ],
  },
  {
    id: "full-fidelity-transcripts",
    title: "Full-fidelity transcripts",
    summary:
      "See the complete conversation, every tool call, and available thinking—or condense routine activity when you want a quieter view.",
    category: "supervise",
    status: "stable",
    docsPath: "/docs/sessions-and-approvals",
    sourceRefs: [
      "packages/client/src/components/MessageList.tsx",
      "packages/client/src/i18n/en.json",
    ],
  },
  {
    id: "persistent-sessions",
    title: "Sessions survive disconnects",
    summary:
      "Agent processes belong to the server, so closing a tab or changing devices does not interrupt active work.",
    category: "supervise",
    status: "stable",
    docsPath: "/docs/sessions-and-approvals",
    sourceRefs: ["CLAUDE.md", "topics/session-reactivation.md"],
  },
  {
    id: "push-notifications",
    title: "Push notifications",
    summary:
      "Get notified when a session needs approval or attention, then return directly to the work.",
    category: "supervise",
    status: "stable",
    docsPath: "/docs/notifications-and-voice",
    availability:
      "Browser Web Push, with native push in the Android app on Google Play and internal iOS TestFlight.",
    sourceRefs: ["topics/notifications.md"],
  },
  {
    id: "uploads",
    title: "Files and photos from your phone",
    summary:
      "Attach screenshots, images, PDFs, and code files without moving them through a desktop first.",
    category: "supervise",
    status: "stable",
    docsPath: "/docs/sessions-and-approvals",
    sourceRefs: ["README.md", "topics/attachment-storage.md"],
  },
  {
    id: "voice-input",
    title: "Voice input",
    summary:
      "Use browser speech, hosted transcription, or local speech models from the microphone menu.",
    category: "supervise",
    status: "stable",
    docsPath: "/docs/notifications-and-voice",
    sourceRefs: ["README.md", "topics/pluggable-speech-recognition.md"],
  },
  {
    id: "localized-client",
    title: "Six-language interface",
    summary:
      "Use the client in English, Chinese, Spanish, French, German, or Japanese.",
    category: "supervise",
    status: "stable",
    docsPath: "/docs/getting-started",
    sourceRefs: [
      "site/src/pages/spring-2026.astro",
      "packages/client/src/i18n",
    ],
  },
  {
    id: "fleet-inbox",
    title: "Fleet Inbox",
    summary:
      "Watch this server and every paired server in one Inbox, see host load and attention counts, and allow or deny tool approvals inline without leaving the list.",
    category: "coordinate",
    status: "experimental",
    docsPath: "/docs/multi-server-and-agent-api",
    availability:
      "Owner-only; requires at least one paired server. Inline actions cover tool approvals (not questions). Ships in upcoming 0.15.2 / source.",
    image: {
      src: "/screenshots/desktop-fleet-inbox.png",
      alt: "Fleet Inbox grouping coding agent sessions from three servers, with approvals to allow or deny inline",
    },
    featured: true,
    sourceRefs: [
      "topics/inbox.md",
      "packages/server/src/routes/fleet-inbox.ts",
      "packages/client/src/components/FleetInboxView.tsx",
    ],
  },
  {
    id: "multi-session-inbox",
    title: "Multi-session inbox",
    summary:
      "See which sessions need attention, which are active, and which changed while you were away.",
    category: "coordinate",
    status: "stable",
    docsPath: "/docs/sessions-and-approvals",
    image: {
      src: "/screenshots/navigation.png",
      alt: "Inbox showing sessions that need attention and active work",
    },
    featured: true,
    sourceRefs: ["README.md", "topics/inbox.md"],
  },
  {
    id: "session-labels",
    title: "Session labels and Inbox visibility",
    summary:
      "Tag sessions with up to 16 labels, filter by label, hide noisy workers with active-only or attention-only visibility, nest child sessions in Grouped view, and run bulk actions with Undo.",
    category: "coordinate",
    status: "stable",
    docsPath: "/docs/sessions-and-approvals",
    availability: "Ships in upcoming 0.15.2 / source.",
    sourceRefs: [
      "topics/inbox.md",
      "packages/shared/src/server-capabilities-session-labels.ts",
    ],
  },
  {
    id: "search-and-recaps",
    title: "Search and recaps",
    summary:
      "Find an older session quickly and get a bounded recap when you return to work that continued without you.",
    category: "coordinate",
    status: "stable",
    docsPath: "/docs/sessions-and-approvals",
    sourceRefs: ["site/src/pages/spring-2026.astro", "topics/recaps.md"],
  },
  {
    id: "steer-and-queue",
    title: "Steer now or queue next",
    summary:
      "Redirect compatible agents mid-turn or line up verbatim follow-ups for the next safe delivery boundary.",
    category: "coordinate",
    status: "stable",
    docsPath: "/docs/sessions-and-approvals",
    providers: ["claude", "codex", "antigravity", "grok", "pi"],
    availability:
      "pi steering ships in upcoming 0.15.2 / source.",
    featured: true,
    sourceRefs: [
      "topics/message-control-steer-queue-btw-later-interrupt.md",
      "topics/steer-queue-provider-differences.md",
    ],
  },
  {
    id: "project-boss",
    title: "Project boss",
    summary:
      "Coordinate workers across providers and projects from one session, see who needs input, and fold away sessions you have finished using.",
    category: "coordinate",
    status: "stable",
    docsPath: "/docs/project-boss",
    availability:
      "Ships in upcoming 0.15.2 / source. Starting or messaging workers requires Agent session commands.",
    image: {
      src: "/screenshots/desktop-agent-coordination.png",
      alt: "A boss session coordinating Claude Code and Codex workers, with each worker's live status",
    },
    featured: true,
    sourceRefs: ["topics/project-boss.md"],
  },
  {
    id: "project-queue",
    title: "Project Queue",
    summary:
      "Queue durable project-level follow-ups that start only after the entire project becomes quiet.",
    category: "coordinate",
    status: "stable",
    docsPath: "/docs/project-queue",
    availability:
      "Optional: entry controls are opt-in and capability-gated for hosted clients.",
    sourceRefs: ["topics/project-queue.md"],
  },
  {
    id: "scheduled-sessions",
    title: "Scheduled sessions",
    summary:
      "Create durable one-shot or cron schedules that start a new session or prompt an active one on a time-zone-aware cadence.",
    category: "coordinate",
    status: "experimental",
    docsPath: "/docs/multi-server-and-agent-api",
    availability:
      "Alpha; HTTP v0 API and ya-v0 schedule CLI only (no web UI and no event triggers). Ships in upcoming 0.15.2 / source.",
    sourceRefs: [
      "topics/http-api-v0.md",
      "packages/server/src/schedules",
    ],
  },
  {
    id: "server-connections-agent-api",
    title: "Server Connections and Agent API",
    summary:
      "Pair your servers, then let agents start, message, approve, attach files to, and follow sessions across providers and machines.",
    category: "coordinate",
    status: "experimental",
    docsPath: "/docs/multi-server-and-agent-api",
    availability:
      "Server Connections and operator /v0 reads are available by default, but no server gains access until you pair it. Private agent discovery and agent session commands are separate default-off settings. The HTTP v0 API is alpha.",
    image: {
      src: "/screenshots/mobile-fleet-inbox.png",
      alt: "Fleet Inbox on a phone with approvals from several servers",
    },
    sourceRefs: [
      "topics/peer-access.md",
      "topics/http-api-v0.md",
      "scripts/ya-v0.mjs",
    ],
  },
  {
    id: "global-activity",
    title: "Global activity view",
    summary:
      "Watch active agents and file-changing work across sessions instead of cycling through terminal windows.",
    category: "coordinate",
    status: "stable",
    docsPath: "/docs/sessions-and-approvals",
    sourceRefs: ["README.md", "docs/project/differentiators.md"],
  },
  {
    id: "session-forks",
    title: "Fork and clone conversations",
    summary:
      "Branch from a useful point or copy a completed conversation so experiments do not disturb the source session.",
    category: "coordinate",
    status: "experimental",
    docsPath: "/docs/sessions-and-approvals",
    providers: ["claude", "codex", "pi"],
    sourceRefs: [
      "README.md",
      "topics/fork-from-turn.md",
      "topics/provider-fork-support.md",
    ],
  },
  {
    id: "provider-interop",
    title: "Claude Code, Codex, and Antigravity together",
    summary:
      "Start, stream, approve, and review sessions across your primary providers through the same workflow.",
    category: "providers",
    status: "stable",
    docsPath: "/docs/providers",
    providers: ["claude", "codex", "antigravity"],
    sourceRefs: [
      "README.md",
      "site/src/pages/spring-2026.astro",
      "topics/antigravity.md",
    ],
  },
  {
    id: "subscription-plan-access",
    title: "Use your existing subscriptions",
    summary:
      "Run through the official Claude Code and Codex processes using their signed-in subscription plans, and see usage limits when providers expose them.",
    category: "providers",
    status: "stable",
    docsPath: "/docs/providers",
    providers: ["claude", "codex"],
    availability:
      "Plan eligibility, credits, and API-key or pay-as-you-go charges remain provider-controlled.",
    featured: true,
    sourceRefs: [
      "site/src/pages/subscription-access-approaches.astro",
      "topics/provider-subscription-usage.md",
      "packages/server/src/sdk/providers/claude.ts",
      "packages/server/src/sdk/providers/codex.ts",
    ],
  },
  {
    id: "session-interop",
    title: "Pick up sessions from other tools",
    summary:
      "Find and resume every Claude Code and Codex session, including those started in the CLI, VS Code, or first-party desktop applications.",
    category: "providers",
    status: "stable",
    docsPath: "/docs/providers",
    providers: ["claude", "codex"],
    sourceRefs: ["README.md", "docs/project/differentiators.md"],
  },
  {
    id: "model-controls",
    title: "Model and effort controls",
    summary:
      "Change models and thinking effort from the session UI when the provider supports it.",
    category: "providers",
    status: "stable",
    docsPath: "/docs/providers",
    providers: ["claude", "codex", "antigravity"],
    sourceRefs: [
      "site/src/pages/spring-2026.astro",
      "topics/permission-mode.md",
    ],
  },
  {
    id: "experimental-providers",
    title: "Experimental provider integrations",
    summary:
      "Use Grok Build, pi, and OpenCode through the same session interface, with capability differences shown up front.",
    category: "providers",
    status: "experimental",
    docsPath: "/docs/providers",
    providers: ["grok", "pi", "opencode"],
    sourceRefs: [
      "topics/opencode-backend.md",
      "topics/grok.md",
      "topics/pi-provider.md",
    ],
  },
  {
    id: "agent-auth-router",
    title: "Multi-account pools with Agent Auth Router",
    summary:
      "Connect one or more optional open-source Agent Auth Routers to pool accounts, compare quota on the /routers dashboard, pin each new session to an account, and switch Claude, Codex, or routed Antigravity sessions between accounts.",
    category: "providers",
    status: "experimental",
    docsPath: "/docs/agent-auth-router",
    providers: ["claude", "codex", "antigravity"],
    availability:
      "Optional separate companion app; ordinary sessions use no proxy. Local-socket routers need macOS or Linux; multiple routers, /routers, routed Antigravity switching, and Windows hosted routers ship in upcoming 0.15.2 / source.",
    image: {
      src: "/screenshots/desktop-account-quota.png",
      alt: "Router dashboard comparing remaining quota across Claude, Codex and Antigravity accounts",
    },
    sourceRefs: [
      "topics/agent-auth-router.md",
      "packages/server/src/routes/agent-auth-router.ts",
      "packages/server/src/routes/agent-auth-router-session-switch.ts",
    ],
  },
  {
    id: "diffs",
    title: "Readable diffs",
    summary:
      "Review edits with syntax-aware diffs on a phone or a wide desktop layout.",
    category: "review",
    status: "stable",
    docsPath: "/docs/files-and-source-control",
    image: {
      src: "/screenshots/mobile-diff.png",
      alt: "A code diff rendered on a phone",
    },
    sourceRefs: ["README.md", "packages/client/RENDERING_PERFORMANCE.md"],
  },
  {
    id: "file-viewer",
    title: "Scoped file viewer",
    summary:
      "Open linked source and media with explicit server-side folder permissions for remote reads.",
    category: "review",
    status: "stable",
    docsPath: "/docs/files-and-source-control",
    sourceRefs: [
      "site/src/pages/spring-2026.astro",
      "packages/server/src/middleware/file-access.ts",
    ],
  },
  {
    id: "source-control",
    title: "Source control UI",
    summary:
      "Browse working-tree and commit diffs, search tracked files and blame, send line-comment review bundles to agents, and explicitly check remote, fast-forward pull, or push.",
    category: "review",
    status: "stable",
    docsPath: "/docs/files-and-source-control",
    image: {
      src: "/screenshots/desktop-diff.png",
      alt: "Source Control showing changed files and a syntax-highlighted diff",
    },
    featured: true,
    sourceRefs: [
      "topics/source-control.md",
      "topics/source-review-to-session.md",
      "site/src/pages/spring-2026.astro",
    ],
  },
  {
    id: "git-worktrees",
    title: "Git worktree support",
    summary:
      "Automatically file sessions started in linked Git worktrees under their main project with a worktree badge, switch worktrees in Source Control, and hand off sessions if a worktree is deleted.",
    category: "review",
    status: "stable",
    docsPath: "/docs/files-and-source-control",
    availability:
      "Discovers and switches worktrees you create; Yep Anywhere does not create or remove worktrees. Ships in upcoming 0.15.2 / source.",
    sourceRefs: [
      "topics/project-paths.md",
      "packages/client/src/pages/SourceWorktreeSelector.tsx",
    ],
  },
  {
    id: "isolated-artifacts",
    title: "Isolated HTML artifacts",
    summary:
      "Open agent-built HTML as source or a scriptless preview, then run it in a separate credential-free origin with its neighboring assets.",
    category: "review",
    status: "experimental",
    docsPath: "/docs/artifacts-and-sharing",
    availability:
      "Managed previews run automatically when opened on eligible hosted clients and are qualified in Chrome. Without a managed viewer or a usable configured artifact origin, HTML stays source or scriptless preview.",
    sourceRefs: [
      "topics/active-content-security.md",
      "artifact-host/README.md",
    ],
  },
  {
    id: "session-sharing",
    title: "Read-only public sharing",
    summary:
      "Share a live or frozen session with selected workers and subagents, or link to a single project file. Revoke access at any time.",
    category: "review",
    status: "experimental",
    docsPath: "/docs/artifacts-and-sharing",
    availability:
      "Opt-in: link holders and the current relay operator can read shared content. Where copy-on-write capture is unsupported, frozen links still serve linked project files live.",
    sourceRefs: [
      "site/src/pages/spring-2026.astro",
      "topics/relay-origin-and-share-gating.md",
      "topics/public-share-persistence.md",
    ],
  },
  {
    id: "machine-control",
    title: "Machine Control for agents",
    summary:
      "Offer a verified Machine Control installation to eligible Claude, Codex, or pi sessions so agents can operate the host's desktop and browser under that app's own approvals.",
    category: "review",
    status: "experimental",
    docsPath: "/docs/machine-control",
    providers: ["claude", "codex", "pi"],
    availability:
      "Off by default; requires the separately installed Machine Control app on macOS, Windows, or Linux. pi eligibility ships in upcoming 0.15.2 / source.",
    sourceRefs: [
      "topics/optional-computer-control.md",
      "packages/server/src/routes/machine-control.ts",
    ],
  },
  {
    id: "device-control",
    title: "Remote device control",
    summary:
      "Stream and control Android devices, Android emulators, and iOS Simulators from the browser.",
    category: "review",
    status: "experimental",
    docsPath: "/docs/machine-control",
    image: {
      src: "/screenshots/device-stream.png",
      alt: "An Android emulator controlled from a phone",
    },
    sourceRefs: ["site/src/pages/remote-device-control.astro"],
  },
  {
    id: "encrypted-relay",
    title: "Remote access without pairing",
    summary:
      "Enable the end-to-end encrypted public relay, set a password, and connect from any browser—no device pairing, VPN, or port forwarding.",
    category: "connect",
    status: "stable",
    docsPath: "/docs/remote-access",
    image: {
      src: "/screenshots/desktop-remote-access.png",
      alt: "Remote Access settings with the free end-to-end encrypted relay connected",
    },
    featured: true,
    sourceRefs: [
      "docs/project/relay-design.md",
      "topics/relay-origin-and-share-gating.md",
    ],
  },
  {
    id: "chrome-side-panel",
    title: "Sessions beside your issues and PRs",
    summary:
      "Find conversations mentioning the GitHub issue, pull request, or Jira ticket you are viewing, and start a session with its address ready.",
    category: "connect",
    status: "stable",
    docsPath: "/docs/chrome-extension",
    availability:
      "Free on the Chrome Web Store; connects through Remote Access only.",
    sourceRefs: [
      "topics/trusted-client-packaging.md",
      "packages/client/src/extension/sidepanel/SidePanel.tsx",
    ],
  },
  {
    id: "direct-access",
    title: "Direct LAN or private-network access",
    summary:
      "Connect straight to your own server over a trusted LAN or private network such as Tailscale.",
    category: "connect",
    status: "stable",
    docsPath: "/docs/remote-access",
    sourceRefs: ["README.md", "docs/project/remote-access.md"],
  },
  {
    id: "self-hosted-relay",
    title: "Self-hosted relay option",
    summary:
      "Run the relay infrastructure yourself when you want ownership of every network component.",
    category: "connect",
    status: "stable",
    docsPath: "/docs/remote-access",
    sourceRefs: ["docs/project/relay-design.md", "README.md"],
  },
  {
    id: "limited-users",
    title: "Limited users",
    summary:
      "Give trusted people their own login with per-project view, join, or start access, locked providers or models, and attributed usage.",
    category: "connect",
    status: "experimental",
    docsPath: "/docs/limited-users",
    availability:
      "Preview for trusted sharing, not hardened multi-tenant isolation. Starting sessions requires a Linux server with the session sandbox.",
    sourceRefs: [
      "topics/limited-users.md",
      "topics/session-sandboxing.md",
      "packages/server/src/routes/users.ts",
    ],
  },
  {
    id: "local-data",
    title: "Local data and open source",
    summary:
      "Sessions and server state stay on machines you control, and the complete project is MIT licensed.",
    category: "connect",
    status: "stable",
    docsPath: "/docs/security-and-privacy",
    sourceRefs: ["README.md", "site/src/pages/privacy.astro"],
  },
] as const satisfies readonly PublicFeature[];
