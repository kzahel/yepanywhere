import {
  type AppSessionSummary,
  SERVER_CAPABILITIES,
  type ServerCapabilitySource,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { api } from "../api/client";
import type { SessionMetadata } from "../types";

export function canSwitchSessionRouterAccount(
  version: ServerCapabilitySource | null | undefined,
  provider: string | null | undefined,
  session?: Pick<
    AppSessionSummary,
    "routerBinding" | "executor" | "sandboxLevel"
  > | null,
): boolean {
  return (
    !session?.executor &&
    session?.sandboxLevel !== "project-write" &&
    serverHasCapability(
      version,
      SERVER_CAPABILITIES.agentAuthRouterSessionSwitch,
    ) &&
    (provider === "claude" ||
      provider === "codex" ||
      (provider === "antigravity" &&
        Boolean(session?.routerBinding) &&
        serverHasCapability(
          version,
          SERVER_CAPABILITIES.agentAuthRouterAntigravitySessionSwitch,
        )))
  );
}

/**
 * Show the binding the server saved after a switch that reported a failure:
 * the pin moves before the old process stops. Every server that can switch
 * also reports the binding here, so an absent one means Direct.
 */
export async function refreshSessionRouterBinding(
  projectId: string,
  sessionId: string,
  updateSession: (
    update: (previous: SessionMetadata | null) => SessionMetadata | null,
  ) => void,
): Promise<void> {
  try {
    const { session } = await api.getSessionMetadata(projectId, sessionId);
    updateSession((previous) =>
      previous?.id === sessionId &&
      previous.routerBinding?.id !== session.routerBinding?.id
        ? { ...previous, routerBinding: session.routerBinding }
        : previous,
    );
  } catch {
    // The switch error is already shown; the known binding stands.
  }
}
