import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GatewayService,
  type ModelInfo,
  nativeSessionRef,
  parseNativeSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaudeProvider } from "../../../src/sdk/providers/claude.js";
import { ClaudeGatewayProvider } from "../../../src/sdk/providers/claude-gateway.js";
import { ClaudeOllamaProvider } from "../../../src/sdk/providers/claude-ollama.js";
import type { StartSessionOptions } from "../../../src/sdk/providers/types.js";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => ({
  ...(await original<object>()),
  query,
}));

const GATEWAY_URL = "http://127.0.0.1:8004";
const OLLAMA_URL = "http://127.0.0.1:11999";
const GATEWAY_ROUTE = { serviceId: "svc", modelId: "upstream-coder" };
const DEPTH = "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH";
const PLAN_TOOLS = ["EnterPlanMode", "ExitPlanMode"];

function gatewayService(): GatewayService {
  return {
    id: "svc",
    label: "",
    shortName: "",
    url: GATEWAY_URL,
    enabled: true,
    autoStop: false,
    autoStopAfterSeconds: 0,
    codexEnabled: false,
    codexWireApi: "responses",
  };
}

/** The options each `query()` received, and the models a session switched to. */
function recordQueries() {
  const queries: Array<Record<string, unknown>> = [];
  const switchedModels: unknown[] = [];
  query.mockImplementation(({ options }) => {
    queries.push(options);
    const stream = (async function* () {
      if (options.maxTurns !== 1) {
        await new Promise<void>((resolve) =>
          options.abortController.signal.addEventListener("abort", () =>
            resolve(),
          ),
        );
        return;
      }
      yield {
        type: "assistant",
        message: { content: [{ type: "text", text: "Generated." }] },
      };
      yield { type: "result", subtype: "success", session_id: "native" };
    })();
    return Object.assign(stream, {
      setModel: async (model: unknown) => switchedModels.push(model),
      supportedModels: async () => [
        { value: "sdk-model", displayName: "SDK model", description: "" },
      ],
    });
  });
  return { queries, switchedModels };
}

/** Every query these providers issue outside `ClaudeProvider` itself. */
type Boundary = "recap" | "fork summary" | "keepalive" | "live session";
const BOUNDARIES: Boundary[] = [
  "recap",
  "fork summary",
  "keepalive",
  "live session",
];

async function crossBoundary(
  provider: ClaudeProvider,
  boundary: Boundary,
  launch: Pick<StartSessionOptions, "model" | "gatewayRoute">,
): Promise<Record<string, unknown>> {
  const { queries } = recordQueries();
  const cwd = process.cwd();
  if (boundary === "recap") {
    await provider.generateSummary({
      purpose: "recap",
      strategy: "side-session",
      recentAssistantText: ["Did the work."],
      model: launch.model,
    });
  } else if (boundary === "fork summary") {
    await provider.generateSummary({
      purpose: "recap",
      strategy: "fork",
      cwd,
      generatorSessionId: parseNativeSessionId("native-session"),
      model: launch.model,
    });
  } else {
    const session = await provider.startSession({ cwd, ...launch });
    try {
      if (boundary === "keepalive") {
        await session.refreshPromptCache?.({ sessionId: "native-session" });
        return queries[1]!;
      }
    } finally {
      await session.abort();
    }
  }
  expect(queries).toHaveLength(1);
  return queries[0]!;
}

beforeEach(() => vi.stubEnv(DEPTH, undefined));
afterEach(async () => {
  query.mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await ClaudeGatewayProvider.configureGatewayServices({ services: [] });
  ClaudeGatewayProvider.setGatewayDisablePlanMode(false);
  ClaudeGatewayProvider.forgetGatewayCatalog();
  ClaudeOllamaProvider.setOllamaUrl(undefined);
  ClaudeOllamaProvider.setSystemPrompt(undefined);
});

describe("Claude Gateway hooks across the provider host", () => {
  async function configuredGateway<T extends ClaudeGatewayProvider>(
    provider: T,
  ): Promise<T> {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith("/v1/models")
          ? new Response(
              JSON.stringify({
                data: [{ id: "upstream-coder", object: "model" }],
              }),
              { status: 200 },
            )
          : new Response("", { status: 404 }),
      ),
    );
    // Configured after construction, as the settings route does.
    await ClaudeGatewayProvider.configureGatewayServices({
      services: [gatewayService()],
      defaultServiceId: "svc",
    });
    ClaudeGatewayProvider.setGatewayDisablePlanMode(true);
    provider.setSubagentMaxDepthGetter(() => 3);
    await provider.getAvailableModels();
    return provider;
  }

  const newGateway = () =>
    new ClaudeGatewayProvider({ ensureReady: async () => null });

  it.each(BOUNDARIES)(
    "applies its environment, settings, tools and model to the %s query",
    async (boundary) => {
      const provider = await configuredGateway(newGateway());
      const options = await crossBoundary(provider, boundary, {
        model: "svc::upstream-coder",
      });
      expect(options).toMatchObject({
        model: "upstream-coder",
        env: {
          ANTHROPIC_BASE_URL: GATEWAY_URL,
          ANTHROPIC_MODEL: "upstream-coder",
          [DEPTH]: "3",
        },
        settings: { env: { ANTHROPIC_BASE_URL: GATEWAY_URL, [DEPTH]: "3" } },
        disallowedTools: expect.arrayContaining(PLAN_TOOLS),
      });
    },
  );

  it.each(["keepalive", "live session"] as const)(
    "passes the launch's route to the hooks for the %s query",
    async (boundary) => {
      const provider = await configuredGateway(newGateway());
      // Only the route can name the upstream model here.
      const options = await crossBoundary(provider, boundary, {
        model: "unadvertised-alias",
        gatewayRoute: GATEWAY_ROUTE,
      });
      expect(options).toMatchObject({
        model: "upstream-coder",
        env: { ANTHROPIC_MODEL: "upstream-coder" },
        settings: { env: { ANTHROPIC_MODEL: "upstream-coder" } },
      });
    },
  );

  it("takes a recap's tool limits from the subclass's helper options", async () => {
    class LimitedGateway extends ClaudeGatewayProvider {
      protected override getHelperToolOptions(model?: string) {
        return {
          ...super.getHelperToolOptions(model),
          disallowedTools: ["Bash"],
        };
      }
    }
    const provider = await configuredGateway(
      new LimitedGateway({ ensureReady: async () => null }),
    );
    const options = await crossBoundary(provider, "recap", {
      model: "upstream-coder",
    });
    expect(options.disallowedTools).toEqual(["Bash"]);
  });

  it("answers a live session's catalog and model switch from the gateway", async () => {
    const provider = await configuredGateway(newGateway());
    const { switchedModels } = recordQueries();
    const session = await provider.startSession({
      cwd: process.cwd(),
      model: "upstream-coder",
    });
    try {
      const models = await session.supportedModels?.();
      expect(models?.map((model: ModelInfo) => model.id)).toEqual([
        "upstream-coder",
      ]);
      await session.setModel?.("svc::upstream-coder");
      expect(switchedModels).toEqual(["upstream-coder"]);
    } finally {
      await session.abort();
    }
  });

  it("launches in the session environment a subclass resolves", async () => {
    class MarkedGateway extends ClaudeGatewayProvider {
      protected override async sessionEnvironment(
        options: StartSessionOptions,
      ) {
        const resolved = await super.sessionEnvironment(options);
        return {
          ...resolved,
          baseClaudeEnv: { ...resolved.baseClaudeEnv, MARKED: "yes" },
        };
      }
    }
    const provider = await configuredGateway(
      new MarkedGateway({ ensureReady: async () => null }),
    );
    const options = await crossBoundary(provider, "live session", {
      model: "upstream-coder",
    });
    expect(options.env).toMatchObject({
      MARKED: "yes",
      ANTHROPIC_BASE_URL: GATEWAY_URL,
    });
  });

  it("checks a fork's source against the subclass's Claude home", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "ya-claude-host-fork-")),
    );
    try {
      class HomedGateway extends ClaudeGatewayProvider {
        protected override getEnv(model?: string) {
          return {
            ...super.getEnv(model),
            CLAUDE_CONFIG_DIR: join(root, "subclass-home"),
          };
        }
      }
      const inHome = join(root, "subclass-home", "projects", "-work");
      const elsewhere = join(root, "other-home", "projects", "-work");
      await mkdir(inHome, { recursive: true });
      await mkdir(elsewhere, { recursive: true });
      const provider = new HomedGateway();
      const nativeSessionId = parseNativeSessionId(
        "019a0000-aaaa-7aaa-8aaa-aaaaaaaaaaaa",
      );
      const fork = (storageScope: string) =>
        provider.forkSession({
          nativeSessionId,
          cwd: root,
          nativeSource: {
            native: nativeSessionRef("claude", storageScope, nativeSessionId),
            filePath: join(storageScope, `${nativeSessionId}.jsonl`),
            projectId: toUrlProjectId(root),
          },
        });
      await expect(fork(elsewhere)).rejects.toThrow(
        "outside the launch transcript store",
      );
      // Inside the subclass's home, only the transcript is missing.
      await expect(fork(inHome)).rejects.toThrow(/not found/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Claude + Ollama hooks across the provider host", () => {
  function configuredOllama(): ClaudeOllamaProvider {
    const provider = new ClaudeOllamaProvider();
    // Configured after construction, as the settings route does.
    ClaudeOllamaProvider.setOllamaUrl(OLLAMA_URL);
    ClaudeOllamaProvider.setSystemPrompt("Local model prompt.");
    provider.setSubagentMaxDepthGetter(() => 2);
    return provider;
  }

  it.each(BOUNDARIES)(
    "applies its environment and model to the %s query",
    async (boundary) => {
      const options = await crossBoundary(configuredOllama(), boundary, {
        model: "qwen3",
      });
      expect(options).toMatchObject({
        model: "qwen3",
        env: {
          ANTHROPIC_BASE_URL: OLLAMA_URL,
          ANTHROPIC_AUTH_TOKEN: "ollama",
          [DEPTH]: "2",
        },
      });
    },
  );

  it.each(["keepalive", "live session"] as const)(
    "gives the %s query its own system prompt",
    async (boundary) => {
      const options = await crossBoundary(configuredOllama(), boundary, {
        model: "qwen3",
      });
      expect(options.systemPrompt).toBe("Local model prompt.");
    },
  );
});
