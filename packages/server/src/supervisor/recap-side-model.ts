import {
  HELPER_SIDE_MODEL_SAME_AS_MAIN,
  parseGatewayModelId,
  qualifiedGatewayModelId,
} from "@yep-anywhere/shared";
import type { Process } from "./Process.js";

type SessionModel = Pick<
  Process,
  "provider" | "requestedModel" | "model" | "resolvedModel" | "gatewayServiceId"
>;

export function codexOSSModelSelection(
  session: SessionModel,
): string | undefined {
  return onLaunchGateway(
    session.requestedModel ?? session.model,
    session.gatewayServiceId,
  );
}

export function recapSideModelOptions(
  selection: string,
  session: SessionModel,
): {
  model?: string;
  gatewayRoute?: { serviceId: string; modelId?: string } | null;
} {
  const model = resolveRecapSideModel(selection, session);
  if (
    selection !== HELPER_SIDE_MODEL_SAME_AS_MAIN ||
    session.provider !== "codex-oss"
  )
    return { model };
  const { gatewayServiceId } = session;
  if (!gatewayServiceId) return { model, gatewayRoute: null };
  const route =
    model && parseGatewayModelId(model, (id) => id === gatewayServiceId);
  return { model, gatewayRoute: route || { serviceId: gatewayServiceId } };
}

function resolveRecapSideModel(
  selection: string,
  session: SessionModel,
): string | undefined {
  if (selection !== HELPER_SIDE_MODEL_SAME_AS_MAIN)
    return selection || undefined;
  if (session.provider === "codex-oss") return codexOSSModelSelection(session);
  if (session.provider !== "claude-gateway") return session.resolvedModel;
  return onLaunchGateway(
    session.requestedModel ?? session.model ?? session.resolvedModel,
    session.gatewayServiceId,
  );
}

function onLaunchGateway(
  model: string | undefined,
  gatewayServiceId: string | undefined,
): string | undefined {
  if (
    !model ||
    model === "default" ||
    !gatewayServiceId ||
    parseGatewayModelId(model, (serviceId) => serviceId === gatewayServiceId)
  )
    return model;
  return qualifiedGatewayModelId(gatewayServiceId, model);
}
