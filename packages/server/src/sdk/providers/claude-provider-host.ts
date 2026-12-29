import type { Options, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderName } from "@yep-anywhere/shared";
import type { SessionSandboxRuntime } from "../../session-sandbox.js";
import {
  type ClaudeBootLaunch,
  type GatewayRoute,
  claudeSessionToolOptions,
} from "./claude-session-settings.js";
import { claudeSessionSystemPrompt } from "./claude-system-prompt.js";

/**
 * The provider services that Claude code outside `ClaudeProvider` may use.
 *
 * `ClaudeGatewayProvider` and `ClaudeOllamaProvider` override the protected
 * hooks behind these members, so the provider builds the host from arrows that
 * call its own methods when invoked. The provider name is a function for the
 * same reason: a subclass assigns its `name` field after the base class has
 * built the host.
 */
export interface ClaudeProviderHost {
  providerName(): ProviderName;
  /** For helper queries and forks; `sessionEnvironment` resolves a launch's. */
  getEnv(model?: string): Record<string, string | undefined>;
  getSettings(model?: string, route?: GatewayRoute): Settings | undefined;
  modelForClaudeCode(model?: string, route?: GatewayRoute): string | undefined;
  getDisallowedTools(
    model?: string,
    route?: GatewayRoute,
  ): string[] | undefined;
  /** Settings and tool limits for a query that belongs to no session. */
  getHelperToolOptions(
    model?: string,
  ): ReturnType<typeof claudeSessionToolOptions>;
  getSystemPrompt(
    globalInstructions?: string,
  ): ReturnType<Parameters<typeof claudeSessionSystemPrompt>[0]>;
}

/** Apply at every confined query, including resumes and helper forks. */
export function claudeHostToolOptions(
  host: ClaudeProviderHost,
  launch: ClaudeBootLaunch,
  sandbox: SessionSandboxRuntime | undefined,
): ReturnType<typeof claudeSessionToolOptions> {
  return claudeSessionToolOptions(
    host.getSettings(launch.model, launch.gatewayRoute),
    host.getDisallowedTools(launch.model, launch.gatewayRoute),
    sandbox,
    launch.bootInstructions,
    launch.withoutMcpServers,
  );
}

export function claudeHostSystemPrompt(
  host: ClaudeProviderHost,
  launch: ClaudeBootLaunch,
  sandbox = launch.sessionSandbox,
): Options["systemPrompt"] {
  return claudeSessionSystemPrompt(
    (instructions) => host.getSystemPrompt(instructions),
    launch,
    sandbox,
  );
}
