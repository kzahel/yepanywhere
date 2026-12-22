import { HELPER_SIDE_MODEL_SAME_AS_MAIN } from "@yep-anywhere/shared";
import type { Process } from "./Process.js";

export function resolveRecapSideModel(
  selection: string,
  session: Pick<
    Process,
    "provider" | "requestedModel" | "model" | "resolvedModel"
  >,
): string | undefined {
  if (selection !== HELPER_SIDE_MODEL_SAME_AS_MAIN)
    return selection || undefined;
  return session.provider === "claude-gateway"
    ? (session.requestedModel ?? session.model ?? session.resolvedModel)
    : session.resolvedModel;
}
