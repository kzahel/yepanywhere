import { getLogger } from "../logging/logger.js";
import { RouterUnavailable } from "../services/AgentAuthRouter.js";
import type { SupervisorOptions } from "./supervisor-options.js";

type RouterPinHost = Pick<
  SupervisorOptions,
  "agentAuthRouter" | "sessionMetadataService"
>;

/**
 * Why a successor that starts a fresh session (restart, handoff, a helper)
 * is refused for a router-pinned session: that session would launch without
 * the pin, on the owner's direct provider login.
 */
export function routedSessionUnsupportedMessage(action: string): string {
  return `${action} is not available for sessions that use an Agent Auth Router account yet: a new session cannot inherit this session's account pin. Start a new session instead.`;
}

/**
 * Refuse a copy of a router-pinned session whose pin a child could not
 * inherit, before any transcript is written.
 */
export function assertRouterBindingInheritable(
  host: RouterPinHost,
  sourceSessionId: string,
): void {
  if (!host.sessionMetadataService?.getMetadata(sourceSessionId)?.routerBinding)
    return;
  if (!host.agentAuthRouter)
    throw new RouterUnavailable(409, "Router integration unavailable");
  host.agentAuthRouter.assertInheritable(sourceSessionId);
}

/**
 * Pin a new copy of a router-pinned session to the same account through its
 * own binding. Call right after the copy exists: until this returns, the
 * child has no pin. A copy that cannot keep the account is discarded with
 * `discard`, so it can never launch on the owner's direct login.
 */
export async function inheritRouterBinding(
  host: RouterPinHost,
  sourceSessionId: string,
  childSessionId: string,
  discard: () => Promise<void>,
): Promise<void> {
  if (!host.sessionMetadataService?.getMetadata(sourceSessionId)?.routerBinding)
    return;
  try {
    if (!host.agentAuthRouter)
      throw new RouterUnavailable(409, "Router integration unavailable");
    await host.agentAuthRouter.inheritBinding(sourceSessionId, childSessionId);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const discarded = await discard().then(
      () => true,
      () => false,
    );
    getLogger().error(
      {
        event: "routed_copy_binding_failed",
        sourceSessionId,
        childSessionId,
        discarded,
        error: reason,
      },
      discarded
        ? "A copy of a router-pinned session could not inherit its account and was discarded"
        : "A copy of a router-pinned session could not inherit its account, and discarding it failed",
    );
    throw new RouterUnavailable(
      409,
      `The copy could not keep this session's router account${
        discarded ? ", so it was discarded" : ""
      }. ${reason}`,
    );
  }
}
