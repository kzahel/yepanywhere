import type { ModelInfo } from "@yep-anywhere/shared";

/** What a provider launch needs to reach its account through the router. */
export interface RouterLaunch {
  models?: ModelInfo[];
  /** Codex's model catalog on the router, when the binding describes one. */
  modelCatalogUrl?: string;
  supportsWebsockets?: boolean;
  /**
   * Present the gateway token in AAR's dedicated header so Claude Code keeps
   * this computer's claude.ai login, and with it claude.ai connectors.
   */
  claudeAiConnectors?: boolean;
  /** Dedicated profile directory for AAR-routed Antigravity sessions. */
  profileDir?: string;
  bindingId: string;
  accountId: string;
  baseUrl: string;
  token: string;
}
