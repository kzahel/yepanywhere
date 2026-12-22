import { afterEach, describe, expect, it, vi } from "vitest";
import {
  legacyGatewayServiceEntry,
  type GatewayService,
} from "@yep-anywhere/shared";
import { ClaudeGatewayProvider } from "../../src/sdk/providers/claude-gateway.js";
import {
  GatewayTokenCounter,
  gatewayTokenCounter,
} from "../../src/services/GatewayTokenCounter.js";

import { redirectingEndpoint } from "./redirecting-endpoint.js";

const url = "http://127.0.0.1:8001";
const messages = [{ role: "user", content: "hi" }];
const COUNT = "/v1/messages/count_tokens";
const TOKENIZE = "/tokenize";

/** An endpoint answering by path; any path not named is a 404. */
function endpoint(routes: Record<string, () => Response>) {
  const sent: { path: string; headers: Headers; body: unknown }[] = [];
  const clock = { now: 0 };
  const fetchImpl = async (input: unknown, init?: RequestInit) => {
    const path = String(input).slice(url.length);
    sent.push({
      path,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    return (
      routes[path]?.() ??
      new Response('{"detail":"Not Found"}', { status: 404 })
    );
  };
  const counter = new GatewayTokenCounter(
    fetchImpl as unknown as typeof fetch,
    () => clock.now,
  );
  return { counter, sent, clock, paths: () => sent.map(({ path }) => path) };
}

// Both answers as vLLM returned them.
const anthropicAnswer = () =>
  Response.json({
    input_tokens: 29,
    context_management: { original_input_tokens: 29 },
  });
const tokenizeAnswer = () =>
  Response.json({
    count: 7,
    max_model_len: 262144,
    tokens: [1, 2, 3, 4, 5, 6, 7],
    token_strs: null,
  });

describe("GatewayTokenCounter", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("counts messages through Anthropic's route", async () => {
    const { counter, sent } = endpoint({
      [COUNT]: anthropicAnswer,
      [TOKENIZE]: tokenizeAnswer,
    });
    expect(
      await counter.count(
        { url: `${url}/`, apiKey: "sk-one" },
        { model: "m", messages, system: "Be brief." },
      ),
    ).toEqual({ inputTokens: 29, source: "anthropic-count-tokens" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      path: COUNT,
      body: { model: "m", messages, system: "Be brief." },
    });
    expect(sent[0]!.headers.get("authorization")).toBe("Bearer sk-one");
    expect(sent[0]!.headers.get("anthropic-version")).toBe("2023-06-01");
  });

  it("falls back to /tokenize with the system prompt as a message", async () => {
    const { counter, sent } = endpoint({ [TOKENIZE]: tokenizeAnswer });
    expect(
      await counter.count({ url }, { model: "m", messages, system: "Brief." }),
    ).toEqual({ inputTokens: 7, maxModelLen: 262144, source: "vllm-tokenize" });
    expect(sent.map(({ path }) => path)).toEqual([COUNT, TOKENIZE]);
    expect(sent[1]!.body).toEqual({
      model: "m",
      messages: [{ role: "system", content: "Brief." }, ...messages],
    });
    // Only the Anthropic wire expects some token where none is configured.
    expect(sent[0]!.headers.get("authorization")).toBe("Bearer dummy");
    expect(sent[1]!.headers.has("authorization")).toBe(false);
  });

  it("sends a raw prompt only to /tokenize", async () => {
    const { counter, sent } = endpoint({ [TOKENIZE]: tokenizeAnswer });
    await counter.count({ url, apiKey: "sk-one" }, { model: "m", prompt: "x" });
    expect(sent).toMatchObject([
      { path: TOKENIZE, body: { model: "m", prompt: "x" } },
    ]);
    expect(sent[0]!.headers.get("authorization")).toBe("Bearer sk-one");
  });

  it("remembers unsupported routes per model until the answer expires", async () => {
    const { counter, clock, paths } = endpoint({});
    const ask = (model: string) => counter.count({ url }, { model, messages });
    expect(await ask("m")).toBeNull();
    expect(await ask("m")).toBeNull();
    expect(paths()).toEqual([COUNT, TOKENIZE]);

    // vLLM answers 404 for an unknown model too, so another model still asks.
    await ask("other");
    expect(paths()).toHaveLength(4);

    clock.now += 30 * 60 * 1000;
    await ask("m");
    expect(paths()).toHaveLength(6);
    counter.forget();
    await ask("m");
    expect(paths()).toHaveLength(8);
  });

  it("asks with a key after the same address refused a request without one", async () => {
    const sent: (string | null)[] = [];
    const counter = new GatewayTokenCounter((async (
      _input: unknown,
      init?: RequestInit,
    ) => {
      const authorization = new Headers(init?.headers).get("authorization");
      sent.push(authorization);
      return authorization === "Bearer sk-one"
        ? tokenizeAnswer()
        : new Response("", { status: 404 });
    }) as typeof fetch);
    const request = { model: "m", prompt: "x" };
    expect(await counter.count({ url }, request)).toBeNull();
    expect(await counter.count({ url, apiKey: "sk-one" }, request)).toEqual({
      inputTokens: 7,
      maxModelLen: 262144,
      source: "vllm-tokenize",
    });
    // Each credential still has its own remembered answer.
    expect(await counter.count({ url }, request)).toBeNull();
    expect(sent).toEqual([null, "Bearer sk-one"]);
  });

  it.each([302, 307, 308])(
    "does not follow a %i redirect with the prompt",
    async (status) => {
      const { origin, reached, close } = await redirectingEndpoint(status);
      try {
        const counter = new GatewayTokenCounter();
        const service = { url: origin, apiKey: "sk-one" };
        expect(
          await counter.count(service, { model: "m", messages }),
        ).toBeNull();
        expect(
          await counter.count(service, { model: "m", prompt: "x" }),
        ).toBeNull();
        expect(reached).toEqual([]);
      } finally {
        await close();
      }
    },
  );

  it("treats a success that is no count as an unsupported route", async () => {
    const page = () => new Response("<html></html>");
    const { counter, paths } = endpoint({ [COUNT]: page, [TOKENIZE]: page });
    expect(await counter.count({ url }, { model: "m", messages })).toBeNull();
    expect(await counter.count({ url }, { model: "m", messages })).toBeNull();
    expect(paths()).toHaveLength(2);
  });

  it("asks again after a refusal or a failure that may pass", async () => {
    const refused = endpoint({
      [COUNT]: () => new Response("", { status: 401 }),
      [TOKENIZE]: () => new Response("", { status: 503 }),
    });
    const ask = () => refused.counter.count({ url }, { model: "m", messages });
    expect(await ask()).toBeNull();
    expect(await ask()).toBeNull();
    expect(refused.paths()).toEqual([COUNT, TOKENIZE, COUNT, TOKENIZE]);

    const unreachable = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const counter = new GatewayTokenCounter(unreachable);
    expect(await counter.count({ url }, { model: "m", messages })).toBeNull();
    // An endpoint that is down is not asked the same thing a second way.
    expect(unreachable).toHaveBeenCalledTimes(1);
  });

  it("forgets its answers when a service's configuration changes", async () => {
    const fetchMock = vi.fn(async () => new Response("", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const service: GatewayService = legacyGatewayServiceEntry(url);
    const configure = (services: GatewayService[]) =>
      ClaudeGatewayProvider.configureGatewayServices({ services });
    const ask = () =>
      gatewayTokenCounter.count(service, { model: "m", prompt: "x" });
    try {
      await configure([service]);
      await ask();
      await configure([service]);
      await ask();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await configure([{ ...service, apiKey: "sk-one" }]);
      await ask();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      await configure([]);
    }
  });
});
