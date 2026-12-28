import {
  ALL_PROVIDERS,
  type ProviderName,
} from "../../../packages/shared/src/types";

export type ProviderStatus = "stable" | "experimental";

export interface PublicProvider {
  id: string;
  name: string;
  status: ProviderStatus;
  summary: string;
  notes: string;
  runtimeIds: readonly ProviderName[];
  sourceRefs: string[];
}

export const providers = [
  {
    id: "claude",
    name: "Claude Code",
    status: "stable",
    summary:
      "The primary integration, with an advanced opt-in route for compatible LLM gateways.",
    notes:
      "Sessions, streaming, approvals, diffs, steering, recaps, and model controls; gateway routing stays separate from regular Claude sessions.",
    runtimeIds: ["claude", "claude-gateway"],
    sourceRefs: [
      "packages/server/src/sdk/providers/claude.ts",
      "packages/server/src/sdk/providers/claude-gateway.ts",
      "README.md",
    ],
  },
  {
    id: "codex",
    name: "Codex",
    status: "stable",
    summary:
      "First-class Codex CLI support with live and replayed session parity.",
    notes:
      "Sessions, streaming, approvals, apply-patch diffs, steering, recaps, and effort controls. CodexOSS adds steering and permission-mode controls in upcoming 0.15.2 / source.",
    runtimeIds: ["codex", "codex-oss"],
    sourceRefs: [
      "packages/server/src/sdk/providers/codex.ts",
      "site/src/pages/spring-2026.astro",
    ],
  },
  {
    id: "antigravity",
    name: "Antigravity",
    status: "stable",
    summary:
      "First-class Antigravity support through agy acp, available automatically when agy 1.5.13 or later is installed.",
    notes:
      "Paged native history with session/resume, reload survival via Provider Host, model and thinking controls, advertised permission modes (Auto since 1.5.18), subagents, detached work, /compact, agy usage quota (1.5.22+), and optional Agent Auth Router routing. macOS and Linux x64 qualified; Windows support is new (upcoming 0.15.2 / source). Fork, rewind, and inline images are not yet supported.",
    runtimeIds: ["antigravity"],
    sourceRefs: [
      "topics/antigravity.md",
      "topics/agent-auth-router.md",
      "packages/server/src/sdk/providers/antigravity.ts",
    ],
  },
  {
    id: "grok",
    name: "Grok Build",
    status: "experimental",
    summary: "Use the Grok Build CLI through the Agent Client Protocol.",
    notes:
      "Includes prompt suggestions, effort controls, approvals, and steering where upstream supports them.",
    runtimeIds: ["grok"],
    sourceRefs: [
      "topics/grok.md",
      "packages/server/src/sdk/providers/grok-acp.ts",
    ],
  },
  {
    id: "pi",
    name: "pi",
    status: "experimental",
    summary:
      "Drive pi's provider-agnostic coding agent through its supported headless RPC mode.",
    notes:
      "Sessions, streaming, tool rendering, model and thinking controls, compaction, forks, and durable history. Yep Anywhere permission modes, tool approvals, and steering ship in upcoming 0.15.2 / source (npm 0.15.1 runs pi tools without a Yep Anywhere approval bridge).",
    runtimeIds: ["pi"],
    sourceRefs: [
      "packages/server/src/sdk/providers/pi.ts",
      "topics/pi-provider.md",
    ],
  },
  {
    id: "opencode",
    name: "OpenCode",
    status: "experimental",
    summary:
      "Start, resume, and inspect OpenCode sessions through its native server.",
    notes:
      "Permissions, questions, tools, images, and history are supported; capability parity varies.",
    runtimeIds: ["opencode"],
    sourceRefs: ["topics/opencode-backend.md"],
  },
] as const satisfies readonly PublicProvider[];

export type ProviderId = (typeof providers)[number]["id"];

export { ALL_PROVIDERS };
