/**
 * How YA authenticates to a configured gateway service.
 *
 * A service without a key still gets a token where a client insists on one:
 * Claude Code refuses to start without a credential, and a local server that
 * checks none ignores whatever it is sent.
 */

import type { GatewayService } from "@yep-anywhere/shared";

/** Sent where some token is required and the service states none. */
export const PLACEHOLDER_GATEWAY_TOKEN = "dummy";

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

/** Whether a launch token is a real secret rather than the placeholder. */
export function isSecretGatewayToken(token: string | undefined): boolean {
  return Boolean(token) && token !== PLACEHOLDER_GATEWAY_TOKEN;
}
