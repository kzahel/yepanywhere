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
    // Pi saves YA's queue UUID with each prompt. Older sessions and servers have
    // only Pi's own node ID, so their echoes still fold by content.
    dedupSelfSendUserEchoes: true,
  };

  readonly metadata: ProviderMetadata = {
    description:
      "Mario Zechner's provider-agnostic coding agent, driven headless via `pi --mode rpc`. Bring-your-own keys across many model providers, with live model/effort controls, mid-turn steering, permission modes, compaction, and the Yep Anywhere agent API and Machine Control.",
    limitations: [
      "Requires the pi CLI to be installed",
      "Local sessions only — remote SSH executors and session sandboxes are not supported",
    ],
    website: "https://github.com/earendil-works/pi",
    cliName: "pi",
  };
}
