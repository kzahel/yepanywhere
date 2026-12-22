import type {
  Provider,
  ProviderCapabilities,
  ProviderMetadata,
} from "../types";

export class CodexProvider implements Provider {
  readonly id = "codex";
  readonly displayName = "Codex";

  readonly capabilities: ProviderCapabilities = {
    supportsDag: false, // Linear history
    usesDurableOrderAnchors: true,
    usesDurableReplayIdentity: true,
    supportsCloning: true,
    needsApproxMessageDedup: false,
  };

  readonly metadata: ProviderMetadata = {
    description:
      "OpenAI's Codex CLI. Full editing capabilities with cloud-based reasoning.",
    limitations: [
      "Edit details not visible (black box)",
      "Best for fire-and-forget tasks",
    ],
    website: "https://openai.com/index/introducing-codex/",
    cliName: "codex",
  };
}

export class CodexOssProvider implements Provider {
  readonly id = "codex-oss";
  readonly displayName = "Codex OSS";

  readonly capabilities: ProviderCapabilities = {
    supportsDag: false,
    usesDurableOrderAnchors: true,
    usesDurableReplayIdentity: true,
    supportsCloning: true,
    needsApproxMessageDedup: false,
  };

  readonly metadata: ProviderMetadata = {
    description:
      "Codex with local models and OpenAI-compatible gateway services.",
    limitations: [
      "Requires a local model server or configured gateway",
      "Model quality varies",
    ],
    website: "https://github.com/openai/codex",
    cliName: "codex",
  };
}
