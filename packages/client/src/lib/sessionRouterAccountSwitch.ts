import {
  type AppSessionSummary,
  SERVER_CAPABILITIES,
  type ServerCapabilitySource,
  serverHasCapability,
} from "@yep-anywhere/shared";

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
