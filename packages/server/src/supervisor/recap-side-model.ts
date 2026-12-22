import {
  HELPER_SIDE_MODEL_SAME_AS_MAIN,
  parseGatewayModelId,
  qualifiedGatewayModelId,
} from "@yep-anywhere/shared";
import type { Process } from "./Process.js";

export function resolveRecapSideModel(
  selection: string,
  session: Pick<
    Process,
    | "provider"
    | "requestedModel"
    | "model"
    | "resolvedModel"
    | "gatewayServiceId"
  >,
): string | undefined {
  if (selection !== HELPER_SIDE_MODEL_SAME_AS_MAIN)
    return selection || undefined;
  if (session.provider !== "claude-gateway") return session.resolvedModel;

  const model =
    session.requestedModel ?? session.model ?? session.resolvedModel;
  const { gatewayServiceId } = session;
  if (
    !model ||
    !gatewayServiceId ||
    parseGatewayModelId(model, (serviceId) => serviceId === gatewayServiceId)
  )
    return model;
  return qualifiedGatewayModelId(gatewayServiceId, model);
}
