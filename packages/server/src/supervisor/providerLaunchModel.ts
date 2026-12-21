import { parseGatewayModelId } from "@yep-anywhere/shared";
import { ClaudeGatewayProvider } from "../sdk/providers/claude-gateway.js";
import { ProviderStartupUnavailable } from "../sdk/providers/provider-startup-unavailable.js";
import type { AgentProvider } from "../sdk/providers/types.js";
import {
  isAntigravityEffortLevel,
  splitAntigravityLegacyModel,
} from "../sdk/providers/antigravity-models.js";
import type { ModelSettings } from "./SessionActivationCoordinator.js";

export async function resolveProviderLaunchModel(
  provider: AgentProvider,
  settings: ModelSettings | undefined,
  resuming: boolean,
): Promise<ModelSettings | undefined> {
  const requestedModel = settings?.model;
  if (
    provider.name === "antigravity" &&
    settings &&
    requestedModel &&
    isAntigravityEffortLevel(requestedModel.split("-").at(-1))
  ) {
    const legacy = splitAntigravityLegacyModel(
      requestedModel,
      await provider.getAvailableModels(),
    );
    if (legacy?.embeddedEffort) {
      const thinking = settings.thinking ?? {
        type: "adaptive",
        display: "summarized",
      };
      return {
        ...settings,
        model: legacy.modelId,
        requestedModel: legacy.modelId,
        thinking,
        effort:
          settings.effort ??
          (thinking.type === "disabled" ? undefined : legacy.embeddedEffort),
      };
    }
  }

  if (provider.name !== "claude-gateway") return settings;
  // Each refusal precedes any provider effect, so it is a known failure with
  // the caller's next step rather than an uncertain launch.
  if (resuming) {
    // A resume keeps its model without re-reading the catalog, so an endpoint
    // that is down cannot strand the session. A bare id that a second service
    // has since begun advertising names no route, though: launching it would
    // reach the default service, which may not serve it.
    if (requestedModel)
      refuseAmbiguousGatewayModel(
        requestedModel,
        ClaudeGatewayProvider.qualifiedIdsForBareModel(requestedModel),
      );
    return settings;
  }
  if (!requestedModel || requestedModel === "default") {
    throw new ProviderStartupUnavailable(
      "Claude Gateway requires a model from its current catalog",
    );
  }
  const models = await provider.getAvailableModels();
  if (models.some((model) => model.id === requestedModel)) return settings;
  // Two services advertising one id expose it only qualified, once per service.
  refuseAmbiguousGatewayModel(
    requestedModel,
    models
      .map((model) => model.id)
      .filter(
        (id) => parseGatewayModelId(id, () => true)?.modelId === requestedModel,
      ),
  );
  throw new ProviderStartupUnavailable(
    `Claude Gateway no longer advertises model ${JSON.stringify(requestedModel)}`,
  );
}

function refuseAmbiguousGatewayModel(
  model: string,
  qualified: readonly string[],
): void {
  if (qualified.length < 2) return;
  throw new ProviderStartupUnavailable(
    `Model ${JSON.stringify(model)} is served by more than one Claude Gateway service; name one of: ${qualified.join(", ")}`,
  );
}
