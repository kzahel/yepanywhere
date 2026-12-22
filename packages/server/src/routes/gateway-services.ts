/**
 * Asking a model-serving endpoint something on the user's explicit request.
 *
 * Mounted under `/api/settings/gateway-services`, which only the superuser
 * reaches. These requests carry a service's API key, so a stored key goes only
 * to the address it is configured for.
 */

import { Hono, type Context } from "hono";
import {
  type GatewayService,
  isLoopbackGatewayUrl,
  isValidGatewayServiceApiKey,
  normalizeGatewayServiceUrl,
  parseGatewayModelId,
} from "@yep-anywhere/shared";
import { ClaudeGatewayProvider } from "../sdk/providers/claude-gateway.js";
import { codexOSSProvider } from "../sdk/providers/codex-oss.js";
import { detectEndpointEffort } from "../services/GatewayEffortProbe.js";
import {
  type GatewayMessage,
  gatewayTokenCounter,
  type GatewayTokenCountRequest,
} from "../services/GatewayTokenCounter.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";

type Parsed<T> = { value: T } | { error: string };

async function readJsonObject(
  c: Context,
): Promise<Record<string, unknown> | undefined> {
  const body: unknown = await c.req.json().catch(() => undefined);
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : undefined;
}

function isGatewayMessage(value: unknown): value is GatewayMessage {
  const message = value as Partial<GatewayMessage> | null;
  return (
    typeof message?.role === "string" &&
    (typeof message.content === "string" || Array.isArray(message.content))
  );
}

/** What to count, still under the model id the caller used. */
function parseCountRequest(
  body: Record<string, unknown>,
): Parsed<GatewayTokenCountRequest> {
  const { model, prompt, messages, system } = body;
  if (typeof model !== "string" || !model.trim()) {
    return { error: "model must be a model id" };
  }
  if ((prompt === undefined) === (messages === undefined)) {
    return { error: "state either prompt or messages" };
  }
  if (messages === undefined) {
    if (typeof prompt !== "string" || !prompt) {
      return { error: "prompt must be non-empty text" };
    }
    if (system !== undefined) {
      return { error: "system applies to messages, not to a raw prompt" };
    }
    return { value: { model: model.trim(), prompt } };
  }
  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    !messages.every(isGatewayMessage)
  ) {
    return {
      error: "messages must be a list of messages with a role and content",
    };
  }
  if (
    system !== undefined &&
    typeof system !== "string" &&
    !Array.isArray(system)
  ) {
    return { error: "system must be text or a list of text blocks" };
  }
  return {
    value: {
      model: model.trim(),
      messages,
      ...(system === undefined ? {} : { system }),
    },
  };
}

/**
 * The configured service to ask, and the name it knows the model by.
 *
 * Only a configured service is ever returned; the caller names no address.
 */
function countingService(
  services: readonly GatewayService[],
  serviceId: string | undefined,
  model: string,
): Parsed<{ service: GatewayService; modelId: string }> {
  const qualified = parseGatewayModelId(model, (id) =>
    services.some((service) => service.id === id),
  );
  const route = serviceId
    ? {
        serviceId,
        modelId: qualified?.serviceId === serviceId ? qualified.modelId : model,
      }
    : (qualified ??
      ClaudeGatewayProvider.resolveServiceForModel(model) ??
      codexOSSProvider.resolveServiceForModel(model));
  const service = services.find((entry) => entry.id === route?.serviceId);
  if (route && service) return { value: { service, modelId: route.modelId } };
  return {
    error: serviceId
      ? "serviceId must name a configured model service"
      : "model does not name one configured model service; state its serviceId",
  };
}

export function createGatewayServiceRoutes(
  serverSettingsService: Pick<ServerSettingsService, "getSettings">,
) {
  const app = new Hono();
  const configuredServices = (): readonly GatewayService[] =>
    serverSettingsService.getSettings().gatewayServices ?? [];

  /**
   * POST /api/settings/gateway-services/effort
   * Ask one model-serving endpoint which thinking efforts it accepts.
   *
   * The URL must be loopback or already configured. Unlike model discovery
   * this sends a chat request, so it stays pointed at endpoints the server
   * already talks to rather than at anywhere a client names. `apiKey` states a
   * key not saved yet; without it a configured endpoint gets its own.
   */
  app.post("/effort", async (c) => {
    const body = await readJsonObject(c);
    // Normalized before the comparison below, because a stored service URL is
    // normalized too: the same endpoint typed with a trailing slash or a
    // default port is the configured one.
    const url =
      typeof body?.url === "string"
        ? normalizeGatewayServiceUrl(body.url)
        : null;
    if (!url) {
      return c.json({ error: "url must be an http(s) URL" }, 400);
    }
    const configured = configuredServices().filter(
      (service) => service.url === url,
    );
    if (configured.length === 0 && !isLoopbackGatewayUrl(url)) {
      return c.json(
        {
          error:
            "url must be one of the configured model services, or a localhost address",
        },
        400,
      );
    }
    let apiKey = configured.find((service) => service.apiKey)?.apiKey;
    if (body?.apiKey !== undefined) {
      const draft = typeof body.apiKey === "string" ? body.apiKey.trim() : null;
      if (draft === null || (draft && !isValidGatewayServiceApiKey(draft))) {
        return c.json({ error: "apiKey must be a printable ASCII key" }, 400);
      }
      apiKey = draft || undefined;
    }

    const detection = await detectEndpointEffort(url, apiKey ? { apiKey } : {});
    if (!detection.ok) {
      return c.json({ detected: false, reason: detection.reason });
    }
    return c.json({
      detected: true,
      modelId: detection.modelId,
      levels: detection.probe.levels,
      noThinking: detection.probe.noThinking,
      defaultLevel: detection.probe.defaultLevel,
    });
  });

  /**
   * POST /api/settings/gateway-services/count-tokens
   * Count a prompt or conversation with the serving endpoint's own tokenizer.
   */
  app.post("/count-tokens", async (c) => {
    const body = await readJsonObject(c);
    if (!body) return c.json({ error: "body must be a JSON object" }, 400);
    const { serviceId } = body;
    if (serviceId !== undefined && typeof serviceId !== "string") {
      return c.json({ error: "serviceId must be a service id" }, 400);
    }
    const request = parseCountRequest(body);
    if ("error" in request) return c.json({ error: request.error }, 400);
    const target = countingService(
      configuredServices(),
      serviceId,
      request.value.model,
    );
    if ("error" in target) return c.json({ error: target.error }, 400);

    const { service, modelId } = target.value;
    const count = await gatewayTokenCounter.count(service, {
      ...request.value,
      model: modelId,
    });
    return c.json({
      counted: count !== null,
      serviceId: service.id,
      model: modelId,
      ...count,
    });
  });

  return app;
}
