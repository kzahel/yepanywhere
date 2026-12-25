import {
  HELPER_SIDE_MODEL_CHEAPEST,
  HELPER_SIDE_MODEL_SAME_AS_MAIN,
  type ProviderName,
  parseGatewayModelId,
  qualifiedGatewayModelId,
} from "@yep-anywhere/shared";

/** What a live session's process was asked to run and what it resolved to. */
interface SessionModel {
  readonly provider: ProviderName;
  readonly requestedModel: string | undefined;
  readonly model: string | undefined;
  readonly resolvedModel: string | undefined;
  readonly gatewayServiceId: string | undefined;
}

export function codexOSSModelSelection(
  session: SessionModel,
): string | undefined {
  const selected = session.requestedModel ?? session.model;
  const model =
    !selected || selected === "default" ? session.resolvedModel : selected;
  return onLaunchGateway(
    model === "default" ? undefined : model,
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
    session.provider !== "codex-oss" ||
    (selection !== HELPER_SIDE_MODEL_SAME_AS_MAIN &&
      selection !== HELPER_SIDE_MODEL_CHEAPEST)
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
