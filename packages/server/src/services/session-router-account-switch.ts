import type { SessionRouterAccountTarget } from "./session-router-account-target.js";
import { hasHostedProviderRuntime } from "../sdk/providers/provider-runtime-host.js";
import {
  ANTIGRAVITY_ROUTER_SWITCH_STORES,
  type AgentAuthRouter,
} from "./AgentAuthRouter.js";
import type { Supervisor } from "../supervisor/Supervisor.js";

export type SessionSwitchSupervisor = () => Pick<
  Supervisor,
  "getProcessForSession" | "abortSessionWithVerification"
>;

export class SessionRouterSwitchError extends Error {
  constructor(
    readonly code:
      | "session_not_found"
      | "invalid_provider"
      | "separate_stores"
      | "session_reconnecting"
      | "unsupported",
    readonly status: 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export function prepareSessionRouterAccountSwitch(
  router: AgentAuthRouter,
  getSupervisor: SessionSwitchSupervisor,
  sessionId: string,
  target: SessionRouterAccountTarget,
) {
  const saved = router.metadata;
  const metadata = saved?.getMetadata(sessionId);
  if (!saved || !metadata)
    throw new SessionRouterSwitchError(
      "session_not_found",
      404,
      "Session not found",
    );
  return async () => {
    const supervisor = getSupervisor();
    const process = supervisor.getProcessForSession(sessionId);
    const provider =
      metadata.routerBinding?.provider ??
      metadata.provider ??
      process?.provider;
    if (
      provider !== "claude" &&
      provider !== "codex" &&
      provider !== "antigravity"
    )
      throw new SessionRouterSwitchError(
        "invalid_provider",
        409,
        "Only Claude, Codex and Antigravity sessions can use router accounts",
      );
    if (provider === "antigravity" && (!target || !metadata.routerBinding))
      throw new SessionRouterSwitchError(
        "separate_stores",
        409,
        ANTIGRAVITY_ROUTER_SWITCH_STORES,
      );
    // A retained runtime not yet reattached would keep the old pin's token.
    if (!process && hasHostedProviderRuntime(sessionId))
      throw new SessionRouterSwitchError(
        "session_reconnecting",
        409,
        "This session's provider is still reconnecting. Try again in a moment.",
      );
    if (metadata.executor || metadata.sandboxLevel === "project-write")
      throw new SessionRouterSwitchError(
        "unsupported",
        409,
        "Router sessions require a local unsandboxed owner launch",
      );
    if (!target && !metadata.routerBinding) return { routerBinding: null };
    const settings = metadata.effectiveLaunchSettings;
    const requested = settings?.requestedModel ?? metadata.requestedModel;
    const result = await router.switchBinding(
      sessionId,
      target,
      {
        provider,
        models: [
          process?.resolvedModel,
          requested === "default" ? undefined : (requested ?? undefined),
        ],
        thinking: settings?.thinking ?? undefined,
        effort: settings
          ? (settings.effort ?? undefined)
          : metadata.requestedEffort,
        serviceTier: settings?.serviceTier ?? undefined,
      },
      () => supervisor.abortSessionWithVerification(sessionId),
    );
    // Stopping can save the old process's pending launch settings. Normalize
    // the model and effort together after that write has settled.
    if (result.model && (result.model !== requested || result.effort))
      await saved.setRequestedModel(sessionId, result.model, result.effort);
    return { routerBinding: result.routerBinding };
  };
}
