import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type GatewayService,
  nativeSessionRef,
  parseNativeSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { CodexOSSProvider } from "../../../src/sdk/providers/codex-oss.js";
import { gatewayEffortProbeCache } from "../../../src/services/GatewayEffortProbe.js";
import type {
  AgentSession,
  StartSessionOptions,
} from "../../../src/sdk/providers/types.js";
import type { CodexSessionInit } from "../../../src/sdk/providers/codex-session.js";
import {
  createThreadStartParams,
  createThreadResumeParams,
  createTurnStartParams,
} from "../../../src/sdk/providers/codex-session-config.js";
import { mapPermissionModeToThreadPolicy } from "../../../src/sdk/providers/codex-thread-params.js";

let launch: CodexSessionInit;
const setNativeModel = vi.fn();
vi.mock("../../../src/sdk/providers/codex-session.js", () => ({
  CodexSession: class {
    constructor(init: CodexSessionInit) {
      launch = init;
    }
    readonly runtimeState = {};
    readonly setModel = setNativeModel;
    toAgentSession(): AgentSession {
      return {
        abort: () => launch.installationLease.release(),
      } as AgentSession;
    }
  },
}));

/** These cases exercise launch wiring without starting a provider subprocess. */
class TestCodexOSSProvider extends CodexOSSProvider {
  constructor(localProvider?: "ollama" | "lmstudio") {
    super({ codexPath: process.execPath, localProvider });
  }
  async launch(model?: string, settings: Partial<StartSessionOptions> = {}) {
    const session = await this.startSession({
      cwd: process.cwd(),
      model,
      ...settings,
    });
    const { host, options } = launch;
    const policy = mapPermissionModeToThreadPolicy(options.permissionMode);
    const config = host.configSource;
    await session.abort();
    return {
      args: host.appServerArgs,
      env: host.getCodexEnv(),
      secrets: host.appServerSecrets,
      start: createThreadStartParams(config, options, policy),
      resume: createThreadResumeParams(config, options, "thread-1", policy),
      turn: createTurnStartParams(config, "thread-1", [], options),
      serviceId: session.gatewayServiceId,
    };
  }
}

function service(overrides: Partial<GatewayService> = {}): GatewayService {
  return {
    id: "vllm",
    label: "DeepSeek V4 Flash",
    shortName: "vllm",
    url: "http://127.0.0.1:8001",
    enabled: true,
    autoStop: false,
    autoStopAfterSeconds: 0,
    codexEnabled: true,
    codexWireApi: "responses",
    ...overrides,
  };
}

/** The rows a live vLLM server returns, minus the fields Codex ignores. */
function vllmCatalog(ids: string[], maxModelLen = 252_000) {
  return new Response(
    JSON.stringify({
      data: ids.map((id) => ({
        id,
        object: "model",
        owned_by: "vllm",
        max_model_len: maxModelLen,
      })),
    }),
    { status: 200 },
  );
}

async function withRollout(
  modelProvider: string,
  model: string,
  run: (options: StartSessionOptions) => Promise<void>,
) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "ya-oss-route-")));
  const scope = join(home, "sessions");
  const id = parseNativeSessionId("11111111-1111-4111-8111-111111111111");
  const filePath = join(scope, `rollout-2026-11-14T00-00-00-${id}.jsonl`);
  const timestamp = "2026-11-14T00:00:00.000Z";
  try {
    await mkdir(scope);
    await writeFile(
      filePath,
      [
        {
          type: "session_meta",
          timestamp,
          payload: { id, cwd: home, timestamp, model_provider: modelProvider },
        },
        {
          type: "turn_context",
          timestamp,
          payload: { cwd: home, model, approval_policy: "on-request" },
        },
      ]
        .map((row) => `${JSON.stringify(row)}\n`)
        .join(""),
    );
    vi.stubEnv("CODEX_HOME", home);
    await run({
      cwd: home,
      resumeSessionId: id,
      nativeResumeSource: {
        native: nativeSessionRef("codex", scope, id),
        projectId: toUrlProjectId(home),
        filePath,
      },
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

describe("CodexOSS gateway services", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    // The probe cache is process-wide and keyed by endpoint, so one test's
    // answer about 127.0.0.1:8001 would otherwise stand in for the next's.
    gatewayEffortProbeCache.forget();
  });

  it("refuses a qualified recap after its gateway service is removed", async () => {
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service({ id: "gone" })]);
    provider.setGatewayServices([]);
    await expect(
      provider.generateSummary({
        purpose: "recap",
        strategy: "side-session",
        model: "gone::m1",
        recentAssistantText: ["Keep this on the selected endpoint"],
      }),
    ).rejects.toThrow("The selected Codex OSS gateway service is unavailable");
  });

  it("refuses a native fork from a built-in provider to a keyed gateway", async () => {
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service({ apiKey: "owned-test-key" })]);
    await withRollout("ollama", "local-model", async (options) => {
      await expect(
        provider.forkSession({
          nativeSessionId: parseNativeSessionId(options.resumeSessionId!),
          nativeSource: {
            ...options.nativeResumeSource!,
            filePath: options.nativeResumeSource!.filePath!,
          },
          cwd: options.cwd,
          launchSettings: {
            permissionMode: "default",
            requestedModel: "vllm::local-model",
            serviceTier: null,
            thinking: null,
            effort: null,
          },
        }),
      ).rejects.toThrow(
        /built-in ollama provider, which cannot send the API key/,
      );
    });
  });

  it("lists models from a configured endpoint instead of ollama", async () => {
    const fetchMock = vi.fn(async () =>
      vllmCatalog(["deepseek-v4-flash", "deepseek-v4-flash-0731"]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service()]);

    // The catalog states no effort vocabulary — no OpenAI-compatible row does —
    // so the levels come from what YA knows about the model family.
    const deepseekEffort = {
      supportsEffort: true,
      supportedEffortLevels: ["low", "high", "max"],
      supportedReasoningEfforts: [
        { reasoningEffort: "none" },
        { reasoningEffort: "low" },
        { reasoningEffort: "high" },
        { reasoningEffort: "max" },
      ],
      defaultEffortLevel: "high",
      defaultReasoningEffort: "high",
      supportsAdaptiveThinking: true,
    };
    await expect(provider.getAvailableModels()).resolves.toEqual([
      {
        id: "deepseek-v4-flash",
        name: "deepseek-v4-flash",
        contextWindow: 252_000,
        ...deepseekEffort,
      },
      {
        id: "deepseek-v4-flash-0731",
        name: "deepseek-v4-flash-0731",
        contextWindow: 252_000,
        ...deepseekEffort,
      },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:8001/v1/models",
      expect.anything(),
    );
  });

  it("reports itself usable with a configured endpoint and no ollama", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => vllmCatalog(["deepseek-v4-flash"])),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service()]);

    await expect(provider.isAuthenticated()).resolves.toBe(true);
  });

  it("launches through a model provider override, not --oss", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => vllmCatalog(["deepseek-v4-flash"])),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([
      service({ codexWireApi: "responses", contextWindowTokens: 252_000 }),
    ]);
    await provider.getAvailableModels();

    const { args, start, resume } = await provider.launch(
      "vllm::deepseek-v4-flash",
      {
        permissionMode: "bypassPermissions",
      },
    );
    expect(args).toEqual([
      "-c",
      'model_providers.ya_vllm.name="DeepSeek V4 Flash"',
      "-c",
      'model_providers.ya_vllm.base_url="http://127.0.0.1:8001/v1"',
      "-c",
      'model_providers.ya_vllm.wire_api="responses"',
      "-c",
      'model_provider="ya_vllm"',
    ]);
    for (const params of [start, resume]) {
      expect(params).toMatchObject({
        model: "deepseek-v4-flash",
        modelProvider: "ya_vllm",
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      });
    }
  });

  it("keeps an endpoint's routes when a later catalog read fails", async () => {
    const fetchMock = vi.fn(async () => vllmCatalog(["deepseek-v4-flash"]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service()]);
    await provider.getAvailableModels();

    // Unreadable answers teach nothing; the session's next turn still goes to
    // the endpoint it was using rather than to the local provider.
    for (const unreadable of [
      async () => new Response("overloaded", { status: 503 }),
      async () => new Response(JSON.stringify({ object: "list" })),
      async () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    ]) {
      fetchMock.mockImplementationOnce(unreadable);
      await expect(provider.getAvailableModels()).resolves.toEqual([]);
      expect(
        provider.resolveServiceForModel("deepseek-v4-flash")?.serviceId,
      ).toBe("vllm");
    }

    // A successful read is authoritative, including one that no longer lists
    // the model.
    fetchMock.mockImplementationOnce(async () => vllmCatalog(["other-model"]));
    await provider.getAvailableModels();
    expect(
      provider.resolveServiceForModel("deepseek-v4-flash"),
    ).toBeUndefined();
  });

  it("underscores a hyphenated service id into the provider key", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => vllmCatalog(["deepseek-v4-flash"])),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service({ id: "local-vllm" })]);
    await provider.getAvailableModels();

    // The same key the export writes into ya-local-vllm.config.toml, which is
    // why both spell it through the shared `codexProviderKey`.
    expect((await provider.launch("deepseek-v4-flash")).args).toContain(
      'model_provider="ya_local_vllm"',
    );
  });

  it("quotes a label and a model id that carry TOML metacharacters", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => vllmCatalog(['deepseek\\v4 "flash"'])),
    );
    const provider = new TestCodexOSSProvider();
    // Both are values the user or the endpoint can supply: a label only has to
    // be trimmed and free of control characters, and a model id is whatever
    // the catalog row says.
    provider.setGatewayServices([service({ label: 'My "vLLM" \\ box' })]);
    await provider.getAvailableModels();

    const model = 'deepseek\\v4 "flash"';
    const { args, resume } = await provider.launch(model);
    expect(args).toContain(
      "model_providers.ya_vllm.name=" + JSON.stringify('My "vLLM" \\ box'),
    );
    expect(resume.model).toBe(model);
  });

  it.each([
    ["max", undefined, "max"],
    ["medium", undefined, "low"],
    ["xhigh", undefined, "high"],
    [undefined, { type: "disabled" }, "none"],
    [undefined, undefined, undefined],
  ] as const)(
    "maps launch effort %s and thinking %j across RPCs",
    async (effort, thinking, expected) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => vllmCatalog(["deepseek-v4-flash"])),
      );
      const provider = new TestCodexOSSProvider();
      provider.setGatewayServices([service()]);
      const { start, resume, turn } = await provider.launch(
        "deepseek-v4-flash",
        { effort, thinking },
      );
      expect(start.config?.model_reasoning_effort).toBe(expected);
      expect(resume.config?.model_reasoning_effort).toBe(expected);
      expect(turn.effort).toBe(expected);
    },
  );

  it("takes configured levels over the model family YA knows", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => vllmCatalog(["deepseek-v4-flash"])),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([
      service({ effortLevels: ["low", "medium"], defaultEffortLevel: "low" }),
    ]);
    const [model] = await provider.getAvailableModels();

    expect(model?.supportedEffortLevels).toEqual(["low", "medium"]);
    expect(model?.defaultEffortLevel).toBe("low");
    expect(
      (await provider.launch("deepseek-v4-flash", { effort: "medium" })).turn
        .effort,
    ).toBe("medium");
  });

  it("states no effort for a model nothing describes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => vllmCatalog(["qwen3-coder-30b"])),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service()]);
    const [model] = await provider.getAvailableModels();

    // Said explicitly rather than left unstated: the client offers a thinking
    // control for a model that says nothing, so silence would show one here.
    expect(model?.supportsEffort).toBe(false);
    expect(model?.supportsAdaptiveThinking).toBe(false);
    expect(model?.supportedEffortLevels).toBeUndefined();
    expect(
      (await provider.launch("qwen3-coder-30b", { effort: "high" })).turn
        .effort,
    ).toBeUndefined();
  });

  it("offers the effort a copilot-style row advertises, as Claude Gateway does", async () => {
    // The asymmetry this covers: CodexOSS used to ignore a row's own claim, so
    // the same endpoint offered effort through one provider and not the other.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          data: [
            {
              id: "gpt-5-codex",
              capabilities: { supports: { reasoning_effort: ["low", "high"] } },
            },
          ],
        }),
      ),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service()]);
    const [model] = await provider.getAvailableModels();

    expect(model).toMatchObject({
      supportsEffort: true,
      supportedEffortLevels: ["low", "high"],
      supportsAdaptiveThinking: true,
    });
    expect(
      (await provider.launch("gpt-5-codex", { effort: "high" })).turn.effort,
    ).toBe("high");
  });

  it("drops cached effort when a service ID is moved to a different endpoint", async () => {
    const provider = new TestCodexOSSProvider();
    const original = service({ effortLevels: ["high"] });
    provider.setGatewayServices([original]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/v1/models")
          ? vllmCatalog(["shared-model"])
          : new Response("Reasoning effort is unsupported", { status: 400 }),
      ),
    );
    await provider.getAvailableModels();

    expect(
      (await provider.launch("vllm::shared-model", { effort: "high" })).turn
        .effort,
    ).toBe("high");
    provider.setGatewayServices([service({ url: "http://127.0.0.1:8002" })]);
    expect(
      (await provider.launch("vllm::shared-model", { effort: "high" })).turn
        .effort,
    ).toBeUndefined();
  });

  it("offers what the endpoint answered when nothing else describes the model", async () => {
    // A vLLM row for an unknown family states nothing, so without the probe
    // this model would carry no effort control at all.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith("/v1/models")
          ? vllmCatalog(["qwen3-coder-30b"])
          : new Response(
              JSON.stringify({
                error: {
                  message:
                    "{'loc': 'body.reasoning_effort', 'msg': \"Input should " +
                    "be 'none', 'low', 'high'\"}",
                },
              }),
              { status: 400 },
            ),
      ),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service()]);
    const [model] = await provider.getAvailableModels();

    expect(model).toMatchObject({
      supportsEffort: true,
      supportedEffortLevels: ["low", "high"],
      supportsAdaptiveThinking: true,
      // The Responses API carries "none", so thinking-off is expressible.
      supportedReasoningEfforts: [
        { reasoningEffort: "none" },
        { reasoningEffort: "low" },
        { reasoningEffort: "high" },
      ],
    });
    // A launch must reach the same answer the catalog read published, which it
    // cannot re-derive from configuration alone.
    expect(
      (await provider.launch("qwen3-coder-30b", { effort: "high" })).turn
        .effort,
    ).toBe("high");
  });

  it("does not ask an endpoint whose levels are already configured", async () => {
    const fetchMock = vi.fn(async () => vllmCatalog(["qwen3-coder-30b"]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service({ effortLevels: ["low", "high"] })]);
    await provider.getAvailableModels();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining("/v1/chat/completions"),
      expect.anything(),
    );
  });

  it("still emits the legacy chat wire API when one is configured", async () => {
    // Current Codex refuses `chat`, but an older CLI needs it, so an explicit
    // choice is passed through rather than silently upgraded.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => vllmCatalog(["deepseek-v4-flash"])),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service({ codexWireApi: "chat" })]);
    await provider.getAvailableModels();

    expect((await provider.launch("deepseek-v4-flash")).args).toContain(
      'model_providers.ya_vllm.wire_api="chat"',
    );
  });

  it.each(["ollama", "lmstudio"] as const)(
    "selects Codex's built-in %s provider when no service is pinned",
    async (localProvider) => {
      const provider = new TestCodexOSSProvider(localProvider);
      const { args, start } = await provider.launch(undefined, {
        gatewayRoute: null,
      });
      expect(args).toEqual(["-c", `model_provider="${localProvider}"`]);
      expect(start).toMatchObject({
        modelProvider: localProvider,
        model: "gpt-oss:20b",
      });
    },
  );

  it("ignores an endpoint that did not opt into CodexOSS", async () => {
    const fetchMock = vi.fn(async () => vllmCatalog(["deepseek-v4-flash"]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service({ codexEnabled: false })]);

    // No endpoint is available to it, so it falls back to asking Ollama.
    await provider.getAvailableModels();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an ambiguous bare model and names its qualified choices", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => vllmCatalog(["shared-model"])),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([
      service({ effortLevels: ["low"] }),
      service({
        id: "second",
        url: "http://127.0.0.1:8002",
        effortLevels: ["low"],
      }),
    ]);

    await expect(
      provider.resolveLaunchGatewayRoute("shared-model"),
    ).rejects.toThrow(
      /more than one.*vllm::shared-model.*second::shared-model/,
    );
  });

  it("refuses an unresolved bare model when its gateway catalog cannot be read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 503 })),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service()]);

    await expect(provider.launch("unavailable-model")).rejects.toThrow(
      /No Codex OSS gateway service.*unavailable-model/,
    );
    await expect(
      provider.launch("unavailable-model", { gatewayRoute: null }),
    ).rejects.toThrow(/No Codex OSS gateway service.*unavailable-model/);
  });

  it.each([
    { catalog: "only-on-a", secondary: "only-on-b", expected: "second" },
    { catalog: "only-on-b", secondary: "only-on-b", expected: "vllm" },
    { catalog: null, secondary: "only-on-b", expected: "second" },
    { catalog: null, secondary: "only-on-a", expected: "vllm" },
    { catalog: "only-on-a", secondary: "only-on-a", expected: null },
  ])(
    "resolves the saved model from catalogs $catalog / $secondary to $expected",
    async ({ catalog, secondary, expected }) => {
      let switched = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          url.startsWith("http://127.0.0.1:8002")
            ? vllmCatalog([switched ? secondary : "only-on-a"])
            : !switched
              ? vllmCatalog(["only-on-b"])
              : catalog === null
                ? new Response("", { status: 503 })
                : vllmCatalog([catalog]),
        ),
      );
      const provider = new TestCodexOSSProvider();
      provider.setGatewayServices([
        service({ effortLevels: ["low"] }),
        service({
          id: "second",
          url: "http://127.0.0.1:8002",
          effortLevels: ["low"],
        }),
      ]);
      await provider.getAvailableModels();
      switched = true;
      await withRollout("ya_vllm", "only-on-b", async (options) => {
        for (const model of ["only-on-b", undefined]) {
          const route = provider.resolveLaunchGatewayRoute(model, {
            ...options,
            model,
          });
          if (expected) {
            await expect
              .soft(route)
              .resolves.toEqual({ serviceId: expected, modelId: "only-on-b" });
          } else {
            await expect
              .soft(route)
              .rejects.toThrow(/No Codex OSS gateway service/);
          }
        }
      });
    },
  );

  it.each(["ollama", "lmstudio", "local"] as const)(
    "keeps an unadvertised saved %s model local and routes a switched gateway model to its gateway",
    async (modelProvider) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => vllmCatalog(["gateway-model"])),
      );
      const provider = new TestCodexOSSProvider();
      provider.setGatewayServices([service({ effortLevels: ["low"] })]);

      // Unswitched local rollout: saved model is not advertised by any gateway.
      await withRollout(modelProvider, "llama3", async (options) => {
        const local = await provider.launch("llama3", options);
        expect(local.serviceId).toBeUndefined();
        expect(local.resume).toMatchObject({ modelProvider, model: "llama3" });
        const gateway = await provider.launch("vllm::gateway-model", options);
        expect(gateway.serviceId).toBe("vllm");
        await expect(
          provider.launch("unavailable-model", options),
        ).rejects.toThrow(/No Codex OSS gateway service.*unavailable-model/);
      });

      // Local rollout that previously switched to an enabled gateway model:
      // Codex retains the original built-in provider key, so cold resume must
      // consult live gateway catalogs before falling back to local.
      await withRollout(modelProvider, "gateway-model", async (options) => {
        for (const model of ["gateway-model", undefined]) {
          const resumed = await provider.launch(model, options);
          expect(resumed.serviceId).toBe("vllm");
          expect(resumed.resume).toMatchObject({
            modelProvider,
            model: "gateway-model",
          });
        }
      });
    },
  );

  it("launches a collision-qualified model under its plain name", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.startsWith("http://127.0.0.1:8001")
          ? vllmCatalog(["shared-model"])
          : vllmCatalog(["shared-model"], 32_768),
      ),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([
      service(),
      service({ id: "second", label: "", url: "http://127.0.0.1:8002" }),
    ]);

    const models = await provider.getAvailableModels();
    expect(models.map((model) => model.id)).toEqual([
      "vllm::shared-model",
      "second::shared-model",
    ]);

    const { args, start, resume, turn } = await provider.launch(
      "second::shared-model",
    );
    expect(args).toContain(
      'model_providers.ya_second.base_url="http://127.0.0.1:8002/v1"',
    );
    for (const params of [start, resume, turn])
      expect(params.model).toBe("shared-model");
    const session = await provider.startSession({
      cwd: process.cwd(),
      model: "second::shared-model",
    });
    try {
      await session.setModel!("second::other-model");
      expect(setNativeModel).toHaveBeenLastCalledWith("other-model");
      await expect(session.setModel!("vllm::shared-model")).rejects.toThrow(
        "requires restarting",
      );
    } finally {
      await session.abort();
    }
  });

  it("launches a worker that never read its catalog against the endpoint the server chose", async () => {
    // A provider-host worker: the same configuration, and no catalog read.
    const fetchMock = vi.fn(async () => {
      throw new Error("a worker must not read the catalog");
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service()]);
    const chosen = { serviceId: "vllm", modelId: "deepseek-v4-flash" };
    const { args, serviceId } = await provider.launch("deepseek-v4-flash", {
      gatewayRoute: chosen,
    });
    expect(args).toContain('model_provider="ya_vllm"');
    expect(serviceId).toBe("vllm");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads its catalog once to place a model it has not seen", async () => {
    const fetchMock = vi.fn(async () => vllmCatalog(["deepseek-v4-flash"]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TestCodexOSSProvider();
    // Stated levels keep the read from also probing the endpoint's efforts,
    // so every request counted here is a catalog read.
    provider.setGatewayServices([service({ effortLevels: ["low", "high"] })]);

    // After a server restart nothing has read the catalog yet.
    const session = await provider.startSession({
      cwd: "/tmp",
      model: "deepseek-v4-flash",
    });
    expect(session.gatewayServiceId).toBe("vllm");
    await session.abort();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(
      provider.resolveLaunchGatewayRoute("deepseek-v4-flash"),
    ).resolves.toEqual({ serviceId: "vllm", modelId: "deepseek-v4-flash" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps a session on its launch endpoint after a second one starts serving its model", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => vllmCatalog(["deepseek-v4-flash"])),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service()]);
    await provider.getAvailableModels();
    const route = await provider.resolveLaunchGatewayRoute("deepseek-v4-flash");

    provider.setGatewayServices([
      service(),
      service({ id: "second", label: "", url: "http://127.0.0.1:8002" }),
    ]);
    const models = await provider.getAvailableModels();
    // The catalog now names the model only with a service prefix, so the bare
    // id the session launched with places nowhere.
    expect(models.map((model) => model.id)).toEqual([
      "vllm::deepseek-v4-flash",
      "second::deepseek-v4-flash",
    ]);
    expect(
      provider.resolveServiceForModel("deepseek-v4-flash"),
    ).toBeUndefined();

    expect(
      (await provider.launch("deepseek-v4-flash", { gatewayRoute: route }))
        .resume.modelProvider,
    ).toBe("ya_vllm");
  });

  it("passes a service's key through the environment, not the arguments", async () => {
    const fetchMock = vi.fn(async () => vllmCatalog(["deepseek-v4-flash"]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service({ apiKey: "sk-one" })]);
    await provider.getAvailableModels();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:8001/v1/models",
      expect.objectContaining({ headers: { Authorization: "Bearer sk-one" } }),
    );

    const keyed = await provider.launch("deepseek-v4-flash");
    expect(keyed.args).toContain(
      'model_providers.ya_vllm.env_key="CODEX_GATEWAY_API_KEY"',
    );
    expect(keyed.args?.join()).not.toContain("sk-one");
    expect(keyed.env.CODEX_GATEWAY_API_KEY).toBe("sk-one");
    expect(keyed.secrets).toEqual(["sk-one"]);

    provider.setGatewayServices([service()]);
    const open = await provider.launch("deepseek-v4-flash");
    expect(open.args?.join()).not.toContain("env_key");
    expect(open.env).not.toHaveProperty("CODEX_GATEWAY_API_KEY");
    expect(open.secrets).toBeUndefined();
  });

  it("refuses to move a built-in provider's thread to a service with a key", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => vllmCatalog(["deepseek-v4-flash"])),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service({ apiKey: "sk-one" })]);
    await withRollout("ollama", "gpt-oss:20b", async (options) => {
      await expect(
        provider.launch("vllm::deepseek-v4-flash", options),
      ).rejects.toThrow("cannot send the API key");
    });
  });

  it("routes a forked history_base local rollout to an unqualified gateway model while keeping its own model local", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => vllmCatalog(["deepseek-v4-flash"])),
    );
    const provider = new TestCodexOSSProvider();
    provider.setGatewayServices([service()]);

    const home = await realpath(await mkdtemp(join(tmpdir(), "ya-oss-fork-")));
    const scope = join(home, "sessions");
    const parentId = parseNativeSessionId(
      "11111111-1111-4111-8111-111111111111",
    );
    const childId = parseNativeSessionId(
      "22222222-2222-4222-8222-222222222222",
    );
    const timestamp = "2026-11-14T00:00:00.000Z";
    try {
      await mkdir(scope);
      const parentContent = [
        {
          ordinal: 0,
          type: "session_meta",
          timestamp,
          payload: {
            id: parentId,
            cwd: home,
            timestamp,
            model_provider: "ollama",
            history_mode: "paginated",
          },
        },
        {
          ordinal: 1,
          type: "turn_context",
          timestamp,
          payload: {
            cwd: home,
            model: "gpt-oss:20b",
            approval_policy: "on-request",
          },
        },
      ]
        .map((row) => `${JSON.stringify(row)}\n`)
        .join("");
      const parentPath = join(
        scope,
        `rollout-2026-11-14T00-00-00-${parentId}.jsonl`,
      );
      await writeFile(parentPath, parentContent);
      const childPath = join(
        scope,
        `rollout-2026-11-14T00-01-00-${childId}.jsonl`,
      );
      await writeFile(
        childPath,
        `${JSON.stringify({
          ordinal: 0,
          type: "session_meta",
          timestamp,
          payload: {
            id: childId,
            cwd: home,
            timestamp,
            model_provider: "ollama",
            history_mode: "paginated",
            history_base: {
              thread_id: parentId,
              end_ordinal_exclusive: 2,
              end_byte_offset: Buffer.byteLength(parentContent, "utf8"),
            },
          },
        })}\n`,
      );
      vi.stubEnv("CODEX_HOME", home);
      const baseOptions: StartSessionOptions = {
        cwd: home,
        resumeSessionId: childId,
        nativeResumeSource: {
          native: nativeSessionRef("codex", scope, childId),
          projectId: toUrlProjectId(home),
          filePath: childPath,
        },
      };
      await expect(
        provider.resolveLaunchGatewayRoute("deepseek-v4-flash", {
          ...baseOptions,
          model: "deepseek-v4-flash",
        }),
      ).resolves.toEqual({
        serviceId: "vllm",
        modelId: "deepseek-v4-flash",
      });
      await expect(
        provider.resolveLaunchGatewayRoute("gpt-oss:20b", {
          ...baseOptions,
          model: "gpt-oss:20b",
        }),
      ).resolves.toBeNull();
      await expect(
        provider.resolveLaunchGatewayRoute(undefined, baseOptions),
      ).resolves.toBeNull();
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });
});
