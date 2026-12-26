import { ProviderMemoryCapacityError } from "../sdk/providers/provider-memory-budget.mjs";
import { RouterRefusedBeforeProvider } from "../services/agent-auth-router-control.js";
import { routerTargetFailureCode } from "../services/router-target-resolution.js";
import {
  ClaudeExecutableUnavailable,
  ProviderStartupUnavailable,
} from "../supervisor/provider-launch-admission.js";
import type { ApiReceipt } from "./command-contracts.js";
import { WorktreeUnavailable } from "./worktree-target.js";

/**
 * What a creation's receipt says when the launch is known not to have started
 * a provider, whether it ran at once or left the queue. Undefined means the
 * outcome is uncertain.
 */
export function creationRefusal(
  error: unknown,
): NonNullable<ApiReceipt["failure"]> | undefined {
  if (
    error instanceof ProviderMemoryCapacityError ||
    error instanceof ClaudeExecutableUnavailable ||
    error instanceof ProviderStartupUnavailable
  )
    return { code: error.outcome, message: error.message };
  if (error instanceof WorktreeUnavailable)
    return { code: error.code, message: error.message };
  // Typed, so a caller can retry with routerAllowCredits or a routerId without
  // parsing prose.
  if (error instanceof RouterRefusedBeforeProvider)
    return {
      code:
        routerTargetFailureCode(error) ??
        (error.code === "credits-required"
          ? "credits_required"
          : "admission_rejected"),
      message: error.message,
    };
  return undefined;
}
