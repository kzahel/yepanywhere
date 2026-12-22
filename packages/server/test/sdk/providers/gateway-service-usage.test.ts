import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayService, UrlProjectId } from "@yep-anywhere/shared";
import {
  ClaudeGatewayProvider,
  noteGatewayServiceUsage,
} from "../../../src/sdk/providers/claude-gateway.js";
import { codexOSSProvider } from "../../../src/sdk/providers/codex-oss.js";
import { gatewayServiceUsage } from "../../../src/sdk/providers/gatewayServiceUsage.js";
import type { Supervisor } from "../../../src/supervisor/Supervisor.js";
import type { ProcessInfo } from "../../../src/supervisor/types.js";

function service(overrides: Partial<GatewayService> = {}): GatewayService {
  return {
    id: "vllm",
    label: "DeepSeek V4 Flash",
    shortName: "vllm",
    url: "http://127.0.0.1:8001",
    enabled: true,
    codexEnabled: true,
    codexWireApi: "responses",
    // Stating the levels keeps the catalog read from probing the endpoint for
    // them; this suite is about attribution, not effort.
    effortLevels: ["low", "high"],
    autoStop: false,
    autoStopAfterSeconds: 0,
    ...overrides,
  };
}

/** The rows a live vLLM server returns, minus the fields Codex ignores. */
function vllmCatalog(ids: string[]): Response {
  return new Response(
    JSON.stringify({
      data: ids.map((id) => ({ id, object: "model", owned_by: "vllm" })),
    }),
    { status: 200 },
  );
}

let processCount = 0;

function liveProcess(
  provider: ProcessInfo["provider"],
  requestedModel: string,
  launch: Pick<ProcessInfo, "gatewayServiceId"> = {},
): ProcessInfo {
  processCount += 1;
  return {
    ...launch,
    id: `process-${processCount}`,
    sessionId: `session-${processCount}`,
    projectId: "project" as UrlProjectId,
    projectPath: "/tmp/project",
    projectName: "project",
    sessionTitle: null,
    state: "idle",
    startedAt: "2026-09-18T00:00:00.000Z",
    queueDepth: 0,
    provider,
    requestedModel,
  };
}

function supervisorWith(
  processes: ProcessInfo[],
): Pick<Supervisor, "getProcessInfoList"> {
  return { getProcessInfoList: () => processes };
}

/** Let the CodexOSS catalog read learn which endpoint serves which model. */
async function readCodexCatalog(services: GatewayService[]): Promise<void> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => vllmCatalog(["deepseek-v4-flash"])),
  );
  codexOSSProvider.setGatewayServices(services);
  await codexOSSProvider.getAvailableModels();
}

describe("gateway service usage", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await ClaudeGatewayProvider.configureGatewayServices({ services: [] });
    ClaudeGatewayProvider.forgetGatewayCatalog();
    codexOSSProvider.setGatewayServices([]);
    vi.unstubAllGlobals();
  });

  it("counts a CodexOSS session against the endpoint serving its model", async () => {
    const services = [service()];
    await ClaudeGatewayProvider.configureGatewayServices({
      services,
      defaultServiceId: "vllm",
    });
    await readCodexCatalog(services);

    const counts = gatewayServiceUsage(
      supervisorWith([
        liveProcess("claude-gateway", "deepseek-v4-flash"),
        liveProcess("codex-oss", "deepseek-v4-flash", {
          gatewayServiceId: "vllm",
        }),
      ]),
    );

    expect(counts.get("vllm")).toBe(2);
  });

  it("keeps counting a CodexOSS session after a catalog read that times out", async () => {
    const services = [service()];
    await ClaudeGatewayProvider.configureGatewayServices({
      services,
      defaultServiceId: "vllm",
    });
    await readCodexCatalog(services);

    // A busy or restarting vLLM answering /v1/models slower than the read
    // allows: the model picker's refresh learns nothing about the endpoint.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }),
    );
    await codexOSSProvider.getAvailableModels();

    const counts = gatewayServiceUsage(
      supervisorWith([
        liveProcess("codex-oss", "deepseek-v4-flash", {
          gatewayServiceId: "vllm",
        }),
      ]),
    );

    expect(counts.get("vllm")).toBe(1);
  });

  it("counts a CodexOSS session against the endpoint its launch recorded", async () => {
    await ClaudeGatewayProvider.configureGatewayServices({
      services: [service()],
      defaultServiceId: "vllm",
    });
    // No catalog in this process places the model — as after a server reload
    // that reattached a worker — so only the launch record says where it runs.
    codexOSSProvider.setGatewayServices([service()]);
    expect(
      codexOSSProvider.resolveServiceForModel("never-listed-here"),
    ).toBeUndefined();

    const counts = gatewayServiceUsage(
      supervisorWith([
        liveProcess("codex-oss", "never-listed-here", {
          gatewayServiceId: "vllm",
        }),
      ]),
    );

    expect(counts.get("vllm")).toBe(1);
  });

  it("leaves a local CodexOSS session out of every endpoint's count", async () => {
    const services = [service()];
    await ClaudeGatewayProvider.configureGatewayServices({
      services,
      defaultServiceId: "vllm",
    });
    await readCodexCatalog(services);

    // A catalog may begin serving the same model after a local launch.
    const counts = gatewayServiceUsage(
      supervisorWith([liveProcess("codex-oss", "deepseek-v4-flash")]),
    );

    expect(counts.get("vllm")).toBe(0);
  });

  it("cancels a pending auto-stop when a CodexOSS session appears", async () => {
    const services = [
      service({
        serviceCommand: "vllm-serve start",
        autoStop: true,
        autoStopAfterSeconds: 300,
      }),
    ];
    await ClaudeGatewayProvider.configureGatewayServices({
      services,
      defaultServiceId: "vllm",
    });
    await readCodexCatalog(services);

    vi.useFakeTimers();
    noteGatewayServiceUsage(new Map([["vllm", 0]]));
    expect(vi.getTimerCount()).toBe(1);

    noteGatewayServiceUsage(
      gatewayServiceUsage(
        supervisorWith([
          liveProcess("codex-oss", "deepseek-v4-flash", {
            gatewayServiceId: "vllm",
          }),
        ]),
      ),
    );

    // The countdown is gone rather than merely deferred. Asserted by its
    // absence instead of by running the clock out: a fired timer would spawn
    // the configured stop command.
    expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps the non-default Claude Gateway service open across a model ID collision", async () => {
    const services = [
      service({ id: "svc-a", url: "http://127.0.0.1:8002" }),
      service({
        id: "svc-b",
        serviceCommand: "vllm-serve start",
        autoStop: true,
        autoStopAfterSeconds: 300,
      }),
    ];
    await ClaudeGatewayProvider.configureGatewayServices({
      services,
      defaultServiceId: "svc-a",
    });
    const provider = new ClaudeGatewayProvider({
      ensureReady: async () => null,
    });
    const model = "shared-model";
    let defaultModels: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        vllmCatalog(url.startsWith(services[0]!.url) ? defaultModels : [model]),
      ),
    );
    await provider.getAvailableModels();
    const route = await provider.resolveLaunchGatewayRoute(model);
    expect(route?.serviceId).toBe("svc-b");
    const session = {
      ...liveProcess("claude-gateway", model, {
        gatewayServiceId: route?.serviceId,
      }),
      state: "in-turn" as const,
    };
    const supervisor = supervisorWith([session]);

    defaultModels = [model];
    expect((await provider.getAvailableModels()).map((row) => row.id)).toEqual([
      `svc-a::${model}`,
      `svc-b::${model}`,
    ]);
    expect(ClaudeGatewayProvider.resolveServiceForModel(model)).toBeUndefined();

    vi.useFakeTimers();
    const counts = gatewayServiceUsage(supervisor);
    expect(counts).toEqual(
      new Map([
        ["svc-a", 0],
        ["svc-b", 1],
      ]),
    );
    noteGatewayServiceUsage(counts);
    expect(vi.getTimerCount()).toBe(0);
    noteGatewayServiceUsage(gatewayServiceUsage(supervisorWith([])));
    expect(vi.getTimerCount()).toBe(1);
  });
});
