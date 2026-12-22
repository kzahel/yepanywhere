/**
 * How YA authenticates to a configured gateway service.
 *
 * A service without a key still gets a token where a client insists on one:
 * Claude Code refuses to start without a credential, and a local server that
 * checks none ignores whatever it is sent.
 */

import { createHash } from "node:crypto";
import type { GatewayService } from "@yep-anywhere/shared";
import { secretRedactor } from "../utils/secretRedaction.js";

/** Sent where some token is required and the service states none. */
const PLACEHOLDER_GATEWAY_TOKEN = "dummy";

export function gatewayAuthToken(
  service: Pick<GatewayService, "apiKey">,
): string {
  return service.apiKey || PLACEHOLDER_GATEWAY_TOKEN;
}

export function gatewayAuthHeaders(service: Pick<GatewayService, "apiKey">): {
  Authorization: string;
} {
  return { Authorization: `Bearer ${gatewayAuthToken(service)}` };
}

/** Identifies a key in a cache key or a comparison without holding it. */
export function gatewayKeyFingerprint(
  service: Pick<GatewayService, "apiKey">,
): string | null {
  return service.apiKey
    ? createHash("sha256").update(service.apiKey).digest("hex")
    : null;
}

/**
 * Marks a Claude launch whose token is a configured key. The token itself
 * cannot say: a user may configure any text, the placeholder's included.
 */
const KEYED_LAUNCH_ENV = "YEP_CLAUDE_GATEWAY_KEYED";

/** Claude Code's credential for a service, as its launch environment. */
export function claudeGatewayAuthEnvironment(
  service: Pick<GatewayService, "apiKey">,
): Record<string, string> {
  return {
    ANTHROPIC_AUTH_TOKEN: gatewayAuthToken(service),
    ...(service.apiKey ? { [KEYED_LAUNCH_ENV]: "1" } : {}),
  };
}

/** The configured key a Claude launch environment carries, if any. */
export function claudeGatewayLaunchKey(
  env: Readonly<Record<string, string | undefined>> | undefined,
): string | undefined {
  return env?.YEP_CLAUDE_GATEWAY === "1" && env[KEYED_LAUNCH_ENV] === "1"
    ? env.ANTHROPIC_AUTH_TOKEN
    : undefined;
}

let redactConfiguredKeys = secretRedactor([]);

/** Follows the configured services, for text saved outside YA's control. */
export function setRedactedGatewayKeys(
  services: readonly Pick<GatewayService, "apiKey">[],
): void {
  redactConfiguredKeys = secretRedactor(
    services.flatMap(({ apiKey }) => apiKey ?? []),
  );
}

/** Replaces every configured service key in a text shown to the user. */
export function redactGatewayKeys(text: string): string {
  return redactConfiguredKeys(text);
}
