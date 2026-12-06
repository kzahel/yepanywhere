// Single source for the public /compare page. Every competitor cell must be
// backed by the dated review linked from its tool entry (docs/competitive/*.md)
// or by the vendor's own documentation; write "Not established" rather than
// guessing. Yep Anywhere cells must match the feature and provider registries.

export const comparisonCheckedOn = "December 6, 2026";

const reviewBase =
  "https://github.com/kzahel/yepanywhere/blob/main/docs/competitive";

export interface ComparisonTool {
  id: string;
  name: string;
  url: string;
  /** Public review or vendor documentation that backs this column. */
  sourceUrl: string;
  /** Date the backing source was reviewed. */
  reviewed: string;
}

export const comparisonTools = [
  {
    id: "yep",
    name: "Yep Anywhere",
    url: "https://github.com/kzahel/yepanywhere",
    sourceUrl: "/features",
    reviewed: "Dec 2026",
  },
  {
    id: "claude-rc",
    name: "Claude Code Remote Control",
    url: "https://code.claude.com/docs/en/remote-control",
    sourceUrl: `${reviewBase}/claude-code-remote-control.md`,
    reviewed: "Dec 2026",
  },
  {
    id: "codex-rc",
    name: "Codex Remote Control",
    url: "https://learn.chatgpt.com/docs/remote-connections",
    sourceUrl: `${reviewBase}/codex-remote-control.md`,
    reviewed: "Dec 2026",
  },
  {
    id: "t3",
    name: "T3 Code",
    url: "https://t3.codes/",
    sourceUrl: `${reviewBase}/t3code-remote-sessions.md`,
    reviewed: "Oct–Dec 2026",
  },
  {
    id: "paseo",
    name: "Paseo",
    url: "https://paseo.sh/",
    sourceUrl: `${reviewBase}/paseo.md`,
    reviewed: "Nov 2026",
  },
  {
    id: "warp",
    name: "Warp",
    url: "https://www.warp.dev/",
    sourceUrl: `${reviewBase}/warp.md`,
    reviewed: "Oct 2026",
  },
  {
    id: "paradev",
    name: "Paradev",
    url: "https://paradev.com/",
    sourceUrl: `${reviewBase}/paradev.md`,
    reviewed: "Nov 2026",
  },
  {
    id: "happy",
    name: "Happy",
    url: "https://happy.engineering/",
    sourceUrl: `${reviewBase}/happy.md`,
    reviewed: "Oct 2026",
  },
  {
    id: "cosmoremote",
    name: "CosmoRemote",
    url: "https://cosmoremote.com/",
    sourceUrl: `${reviewBase}/cosmoremote.md`,
    reviewed: "Sep 2026",
  },
] as const satisfies readonly ComparisonTool[];

export type ComparisonToolId = (typeof comparisonTools)[number]["id"];

export interface ComparisonRow {
  label: string;
  cells: Record<ComparisonToolId, string>;
}

export const comparisonRows: readonly ComparisonRow[] = [
  {
    label: "Where agents run",
    cells: {
      yep: "Your machines, under a server you install",
      "claude-rc": "Your machine, in a running claude process",
      "codex-rc": "A Mac or Windows PC running the ChatGPT desktop app",
      t3: "Your machines; optional remote environments",
      paseo: "Your machines, under the Paseo daemon",
      warp: "Your terminal; optional hosted or self-hosted cloud runs",
      paradev: "Your machines; paid hosted cloud workspaces",
      happy: "Happy's own agent runtime, local or on a server",
      cosmoremote: "Your Mac, through the bridge",
    },
  },
  {
    label: "Coding agents",
    cells: {
      yep: "Claude Code and Codex; experimental Antigravity, Grok Build, pi and OpenCode; read-only Copilot CLI history",
      "claude-rc": "Claude Code",
      "codex-rc": "Codex",
      t3: "Codex, Claude, Cursor, Grok, OpenCode, Antigravity",
      paseo: "Ten documented integrations plus generic ACP",
      warp: "Warp Agent plus 15 advertised local CLIs",
      paradev:
        "Any CLI in a terminal; structured chat for Claude, Codex, OpenCode, Pi",
      happy: "Claude, Codex and Grok inside Happy's own harness",
      cosmoremote: "Claude Code, Codex, Cursor Agent, terminal",
    },
  },
  {
    label: "Remote path and who can read it",
    cells: {
      yep: "Direct LAN/Tailscale, or SRP-6a + NaCl end-to-end encrypted relay; the relay sees ciphertext",
      "claude-rc": "Through Anthropic's API over TLS",
      "codex-rc":
        "OpenAI relay between authorized ChatGPT devices; end-to-end encryption not described",
      t3: "Direct, Tailscale, SSH, or T3 Connect tunnel; no application-layer E2E found",
      paseo: "Direct, Tailscale, SSH, or end-to-end encrypted relay (Noise NK)",
      warp: "Shared sessions are uploaded to Warp's service",
      paradev: "Hosted relay forwards readable HTTP traffic",
      happy:
        "Application-layer encrypted relay for mobile; Tailcat for remote Desktop",
      cosmoremote:
        "Same-LAN WebSocket, or a hosted TLS relay inside the content trust boundary",
    },
  },
  {
    label: "Sessions started elsewhere",
    cells: {
      yep: "Discovered automatically from CLIs, IDEs and first-party apps",
      "claude-rc": "Sessions you connect from a running claude process",
      "codex-rc": "Start or continue chats in projects on the host",
      t3: "Scanner and importer modules in October source; release availability not verified",
      paseo: "Explicit Import Session flow",
      warp: "Native transcripts for runs Warp manages",
      paradev: "Native history per workspace and supported agent",
      happy: "Sessions live in Happy's runtime",
      cosmoremote: "Scans Claude, Codex and Cursor history on the Mac",
    },
  },
  {
    label: "Host operating systems",
    cells: {
      yep: "macOS, Windows and Linux; desktop app beta on macOS and Windows",
      "claude-rc": "Wherever Claude Code runs",
      "codex-rc": "macOS and Windows (ChatGPT desktop app)",
      t3: "macOS, Windows and Linux",
      paseo: "macOS, Windows and Linux desktop packages",
      warp: "macOS, Windows and Linux desktop",
      paradev: "macOS; experimental Linux; no supported Windows",
      happy: "Desktop for macOS, Windows and Linux",
      cosmoremote: "macOS only",
    },
  },
  {
    label: "Phone and tablet",
    cells: {
      yep: "Any modern mobile browser; Android in Google Play Open testing (177 countries and regions, excluding France); iOS in internal TestFlight",
      "claude-rc": "Claude iOS and Android apps, claude.ai/code",
      "codex-rc":
        "ChatGPT iOS and Android apps; another Mac or Windows desktop where rolled out",
      t3: "Native iOS and Android store apps",
      paseo: "Native iOS and Android store apps, hosted web client",
      warp: "Mobile browser; no native app established",
      paradev: "Native iOS and Android apps on the Pro plan",
      happy: "Native iOS and Android apps, web",
      cosmoremote: "Native iOS and Android apps",
    },
  },
  {
    label: "Managed Git worktrees",
    cells: {
      yep: "No; use worktrees you create",
      "claude-rc": "Optional per-session worktree in server mode",
      "codex-rc": "Not established",
      t3: "Optional generated worktree and per-turn rollback",
      paseo: "Full worktree lifecycle from task to review",
      warp: "Worktree creation",
      paradev: "A worktree per task by default",
      happy: "Managed workspaces in Git worktrees",
      cosmoremote: "Not advertised",
    },
  },
  {
    label: "Several machines",
    cells: {
      yep: "Authorized cross-provider session commands across paired servers (Server Connections, alpha v0 Agent API)",
      "claude-rc":
        "Discovery and messaging between eligible Claude sessions connected through Remote Control",
      "codex-rc": "Pair each controller with every host it controls",
      t3: "Environment catalog and desktop-managed SSH",
      paseo:
        "Saved host profiles; CLI targets reachable daemons; optional Paseo Hub dispatch",
      warp: "Hosted and self-hosted cloud runs",
      paradev: "Machine selection and cloud workspaces",
      happy: "Several machines in one phone account",
      cosmoremote: "Multi-Mac fleet view (Pro)",
    },
  },
  {
    label: "License and price of remote use",
    cells: {
      yep: "MIT; free, no hosted account",
      "claude-rc":
        "Proprietary; Pro, Max, Ultra, Team or Enterprise plan, no API keys",
      "codex-rc": "Proprietary; needs Codex access in your ChatGPT workspace",
      t3: "MIT",
      paseo:
        "Apache-2.0; no account for core remote access; Paseo Hub is a separate service",
      warp: "AGPL client plus hosted services; free and paid plans",
      paradev:
        "MIT source; remote and mobile start at Pro: $20/user/month monthly, $16 billed annually",
      happy: "MIT; free core, paid mobile voice allowance",
      cosmoremote:
        "MIT-labeled bridge; closed apps and relay; free tier, Pro $2.99/month",
    },
  },
];

export interface ToolStrength {
  tool: string;
  strength: string;
}

/** Where other tools are ahead of Yep Anywhere today. */
export const otherToolStrengths: readonly ToolStrength[] = [
  {
    tool: "T3 Code",
    strength:
      "Native iOS and Android store apps with an offline outbox, an integrated terminal, file viewer and browser, per-turn Git rollback, full pull-request workflows across four forges, and—in its October source—native and portable forks, session import and scheduled tasks, all backed by a much larger audience.",
  },
  {
    tool: "Paseo",
    strength:
      "A managed worktree lifecycle that carries one change from task through preview and review, public mobile apps, a Docker image, and optional team and event automation through Hub.",
  },
  {
    tool: "Paradev",
    strength:
      "A worktree per task by default, integrated GitHub review and merge from desktop or phone, a smooth migration path from Conductor, and event-triggered automations.",
  },
  {
    tool: "Claude Code Remote Control",
    strength:
      "Nothing extra to install for Claude Code users, the Claude mobile apps they already have, server mode with many concurrent sessions, conversation, subagent and workflow progress kept in sync across terminal, browser and phone, and messaging between eligible Claude sessions.",
  },
  {
    tool: "Codex Remote Control",
    strength:
      "Built into the ChatGPT apps people already use: control a Mac or Windows host from the ChatGPT phone app or, where rolled out, from another desktop, and start new chats in the host's projects.",
  },
  {
    tool: "Warp",
    strength:
      "A complete terminal workbench with a broad local-CLI catalog, conversation forks, cloud continuation, scheduled and integration-triggered runs, and multi-agent Factories.",
  },
  {
    tool: "Happy",
    strength:
      "Mature native mobile apps with a deep rating history, encrypted sync, persistent bots, and human team mode for shared agent conversations.",
  },
  {
    tool: "CosmoRemote",
    strength:
      "A native multi-Mac fleet view and an integrated loop that builds an app on the Mac and streams an interactive simulator or emulator to the phone.",
  },
];
