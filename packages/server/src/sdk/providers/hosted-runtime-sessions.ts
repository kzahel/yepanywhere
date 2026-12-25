import { verifyRuntimeRemoval } from "./provider-host-pool.js";
import type { HostedProviderRuntimeInfo } from "./provider-host-types.js";

// Keep launch routing pinned beyond the host's 30-second attach deadline.
const RUNTIME_OWNER_LOSS_GRACE_MS = 31_000;

export const hostedSessionIds = new Map<string, string>();
const hostedRuntimeForgetTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

export function rememberRuntime(runtime: HostedProviderRuntimeInfo): void {
  const pendingForget = hostedRuntimeForgetTimers.get(runtime.runtimeId);
  if (pendingForget) clearTimeout(pendingForget);
  hostedRuntimeForgetTimers.delete(runtime.runtimeId);
  if (runtime.sessionId) {
    hostedSessionIds.set(runtime.runtimeId, runtime.sessionId);
  }
}

export function forgetRuntime(runtimeId: string): void {
  const pendingForget = hostedRuntimeForgetTimers.get(runtimeId);
  if (pendingForget) clearTimeout(pendingForget);
  hostedRuntimeForgetTimers.delete(runtimeId);
  hostedSessionIds.delete(runtimeId);
  verifyRuntimeRemoval(runtimeId);
}

export function forgetRuntimeAfterOwnerLoss(runtimeId: string): void {
  if (hostedRuntimeForgetTimers.has(runtimeId)) return;
  const timer = setTimeout(
    () => forgetRuntime(runtimeId),
    RUNTIME_OWNER_LOSS_GRACE_MS,
  );
  timer.unref?.();
  hostedRuntimeForgetTimers.set(runtimeId, timer);
}
