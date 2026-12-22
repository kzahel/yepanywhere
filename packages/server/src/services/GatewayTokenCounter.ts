/**
 * Exact token counts from a gateway service's own tokenizer.
 *
 * Messages go to Anthropic's `/v1/messages/count_tokens` first, then to vLLM's
 * `/tokenize`; a raw prompt has only the latter. Nothing here runs unless a
 * caller asks: an ordinary turn takes its usage from the provider and never
 * waits on a count.
 */

import type { GatewayService } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import {
  gatewayAuthHeaders,
  gatewayKeyFingerprint,
} from "./gatewayServiceAuth.js";

const log = getLogger().child({ component: "gateway-token-counter" });

/** How long a route the endpoint does not serve is left alone. */
const UNSUPPORTED_TTL_MS = 30 * 60 * 1000;
/** Bound on remembered answers, since callers name the models. */
const MAX_UNSUPPORTED_ENTRIES = 256;
const COUNT_TIMEOUT_MS = 10_000;
/** Statuses that say the route, rather than this one request, is the problem. */
const UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

export interface GatewayMessage {
  role: string;
  content: unknown;
}

export type GatewayTokenCountRequest =
  | { model: string; prompt: string }
  | {
      model: string;
      messages: readonly GatewayMessage[];
      /** Anthropic's form: text, or a list of text blocks. */
      system?: string | readonly unknown[];
    };

export interface GatewayTokenCount {
  inputTokens: number;
  /** The model's whole window, which only `/tokenize` states. */
  maxModelLen?: number;
  source: "anthropic-count-tokens" | "vllm-tokenize";
}

interface CountRoute {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  parse(payload: Record<string, unknown>): GatewayTokenCount | undefined;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** Chat messages carry the system prompt as their first message. */
function chatMessages(
  messages: readonly GatewayMessage[],
  system: string | readonly unknown[] | undefined,
): readonly GatewayMessage[] {
  return system?.length
    ? [{ role: "system", content: system }, ...messages]
    : messages;
}

function countRoutes(
  service: Pick<GatewayService, "apiKey">,
  request: GatewayTokenCountRequest,
): CountRoute[] {
  const { model } = request;
  const tokenize: CountRoute = {
    path: "/tokenize",
    headers: service.apiKey ? gatewayAuthHeaders(service) : {},
    body:
      "prompt" in request
        ? { model, prompt: request.prompt }
        : { model, messages: chatMessages(request.messages, request.system) },
    parse(payload) {
      const inputTokens = tokenCount(payload.count);
      const maxModelLen = tokenCount(payload.max_model_len);
      return inputTokens === undefined
        ? undefined
        : {
            inputTokens,
            ...(maxModelLen ? { maxModelLen } : {}),
            source: "vllm-tokenize",
          };
    },
  };
  if ("prompt" in request) return [tokenize];
  return [
    {
      path: "/v1/messages/count_tokens",
      headers: {
        ...gatewayAuthHeaders(service),
        "anthropic-version": "2023-06-01",
      },
      body: {
        model,
        messages: request.messages,
        ...(request.system?.length ? { system: request.system } : {}),
      },
      parse(payload) {
        const inputTokens = tokenCount(payload.input_tokens);
        return inputTokens === undefined
          ? undefined
          : { inputTokens, source: "anthropic-count-tokens" };
      },
    },
    tokenize,
  ];
}

export class GatewayTokenCounter {
  /** Routes an endpoint does not serve, by expiry. */
  private readonly unsupported = new Map<string, number>();
  private generation = 0;

  constructor(
    private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Drop every remembered answer, e.g. because the services list changed. */
  forget(): void {
    this.generation += 1;
    this.unsupported.clear();
  }

  /** The endpoint's own count, or null when it cannot give one now. */
  async count(
    service: Pick<GatewayService, "url" | "apiKey">,
    request: GatewayTokenCountRequest,
  ): Promise<GatewayTokenCount | null> {
    const baseUrl = service.url.replace(/\/+$/u, "");
    for (const route of countRoutes(service, request)) {
      // Keyed by model too: vLLM also answers 404 for a model it lacks, which
      // must not hide the route from the models it does serve. Keyed by
      // credential, because a server may hide a route from the wrong one.
      const key = JSON.stringify([
        baseUrl,
        gatewayKeyFingerprint(service),
        route.path,
        request.model,
      ]);
      if ((this.unsupported.get(key) ?? 0) > this.now()) continue;
      const { generation } = this;
      let response: Response;
      let payload: unknown;
      try {
        response = await this.fetchImpl(`${baseUrl}${route.path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...route.headers },
          body: JSON.stringify(route.body),
          // The prompt goes to the configured address and nowhere it points.
          redirect: "error",
          signal: AbortSignal.timeout(COUNT_TIMEOUT_MS),
        });
        payload = await response.json().catch((error: unknown) => {
          if (error instanceof SyntaxError) return undefined;
          throw error;
        });
      } catch (error) {
        // The endpoint did not answer, so its other route will not either.
        log.debug({ error, baseUrl, path: route.path }, "Token count failed");
        return null;
      }
      const answer =
        response.ok && payload && typeof payload === "object"
          ? route.parse(payload as Record<string, unknown>)
          : undefined;
      if (answer) return answer;
      log.debug(
        { baseUrl, path: route.path, status: response.status },
        "Endpoint gave no token count",
      );
      // A success that is no count comes from a server answering every path.
      if (
        (response.ok || UNSUPPORTED_STATUSES.has(response.status)) &&
        generation === this.generation
      ) {
        if (this.unsupported.size >= MAX_UNSUPPORTED_ENTRIES)
          this.unsupported.clear();
        this.unsupported.set(key, this.now() + UNSUPPORTED_TTL_MS);
      }
    }
    return null;
  }
}

export const gatewayTokenCounter = new GatewayTokenCounter();
