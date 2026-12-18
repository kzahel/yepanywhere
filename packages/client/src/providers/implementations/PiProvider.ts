import type {
  Provider,
  ProviderCapabilities,
  ProviderMetadata,
} from "../types";

export class PiProvider implements Provider {
  readonly id = "pi";
  readonly displayName = "pi";

  readonly capabilities: ProviderCapabilities = {
    supportsDag: false,
    usesDurableOrderAnchors: true,
    usesDurableReplayIdentity: true,
    supportsCloning: false,
    needsApproxMessageDedup: false,
    // Pi assigns its own saved user IDs, independently of YA's queue UUIDs.
    dedupSelfSendUserEchoes: true,
  };

  readonly metadata: ProviderMetadata = {
    description:
      "Mario Zechner's provider-agnostic coding agent, driven headless via `pi --mode rpc`. Bring-your-own keys across many model providers.",
    limitations: [
      "Requires the pi CLI to be installed",
      "Some provider-specific controls are still rough-draft compared with the pi TUI",
      "Tools run autonomously — YA permission-mode approval bridge not wired yet",
    ],
    website: "https://github.com/earendil-works/pi",
    cliName: "pi",
  };
}
