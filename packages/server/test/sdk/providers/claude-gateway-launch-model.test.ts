import type { GatewayService } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeGatewayProvider } from "../../../src/sdk/providers/claude-gateway.js";
import { ProviderStartupUnavailable } from "../../../src/sdk/providers/provider-startup-unavailable.js";
import { resolveProviderLaunchModel } from "../../../src/supervisor/providerLaunchModel.js";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => ({
  ...(await original<object>()),
  query,
}));

const SHARED = "Qwen/Qwen4-35B-A3B-FP8";
const THOR_04 = "http://127.0.0.1:8004";
const THOR_05 = "http://127.0.0.1:8005";

function service(id: string, url: string): GatewayService {
  return {
    id,
    label: "",
    shortName: "",
    url,
    enabled: true,
    autoStop: false,
    autoStopAfterSeconds: 0,
    codexEnabled: false,
    codexWireApi: "responses",
  };
}

function vllmRow(id: string) {
  return { id, object: "model", owned_by: "vllm", max_model_len: 262_144 };
}

/** One SDK query per launch: its options, and the live switches it saw. */
interface Launch {
  options: Record<string, unknown> & { env: Record<string, string> };
  setModel: ReturnType<typeof vi.fn>;
}

function recordLaunches(): Launch[] {
  const launches: Launch[] = [];
  query.mockImplementation(({ options }) => {
    const setModel = vi.fn(async () => {});
    launches.push({ options, setModel });
    // A one-shot keepalive answers at once; a session stays open until
    // aborted, like a live Claude process awaiting input.
    const stream = (async function* () {
      if (options.maxTurns === 1) {
        yield { type: "result", subtype: "success", session_id: "native" };
        return;
      }
      await new Promise<void>((resolve) =>
        options.abortController.signal.addEventListener("abort", () =>
          resolve(),
        ),
      );
    })();
    return Object.assign(stream, { setModel });
  });
  return launches;
}

async function configure(
  catalogs: Record<string, string[]>,
  defaultServiceId = Object.keys(catalogs)[0],
) {
  const urls: Record<string, string> = {
    "thor-04": THOR_04,
    "thor-05": THOR_05,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (!url.endsWith("/v1/models")) return new Response("", { status: 404 });
      const id = Object.keys(catalogs).find((key) =>
        url.startsWith(urls[key]!),
      );
      return new Response(
        JSON.stringify({ data: (catalogs[id!] ?? []).map(vllmRow) }),
        { status: 200 },
      );
    }),
  );
  await ClaudeGatewayProvider.configureGatewayServices({
    services: Object.keys(catalogs).map((id) => service(id, urls[id]!)),
    defaultServiceId,
  });
  return new ClaudeGatewayProvider({ ensureReady: async () => null });
}

describe("Claude Gateway launch model", () => {
  afterEach(async () => {
    query.mockReset();
    await ClaudeGatewayProvider.configureGatewayServices({ services: [] });
    ClaudeGatewayProvider.forgetGatewayCatalog();
    vi.unstubAllGlobals();
  });

  it("hands Claude Code the upstream id while routing a qualified id to its service", async () => {
    const launches = recordLaunches();
    const provider = await configure({
      "thor-04": [SHARED, "shared-coder"],
      "thor-05": [SHARED, "shared-coder"],
    });
    await provider.getAvailableModels();

    const session = await provider.startSession({
      cwd: process.cwd(),
      model: `thor-05::${SHARED}`,
    });
    try {
      expect(launches).toHaveLength(1);
      const [launch] = launches;
      expect(launch!.options.model).toBe(SHARED);
      expect(launch!.options.env).toMatchObject({
        ANTHROPIC_BASE_URL: THOR_05,
        ANTHROPIC_MODEL: SHARED,
      });
      // A switch within the service reaches Claude Code under the plain id.
      await session.setModel!("thor-05::shared-coder");
      expect(launch!.setModel).toHaveBeenLastCalledWith("shared-coder");

      // Another service's model cannot be reached by the running process,
      // whose endpoint was fixed at spawn.
      await expect(session.setModel!(`thor-04::${SHARED}`)).rejects.toThrow(
        /runs on thor-05/,
      );
      expect(launch!.setModel).toHaveBeenCalledTimes(1);

      // The keepalive resumes the session against the same service and model.
      await session.refreshPromptCache!({ sessionId: "native-session" });
      const keepalive = launches[1]!;
      expect(keepalive.options).toMatchObject({
        model: SHARED,
        resume: "native-session",
        env: { ANTHROPIC_BASE_URL: THOR_05 },
      });
    } finally {
      await session.abort();
    }

    // A resume launches the same way.
    const resumed = await provider.startSession({
      cwd: process.cwd(),
      model: `thor-05::${SHARED}`,
      resumeSessionId: "native-session",
    });
    try {
      expect(launches.at(-1)!.options).toMatchObject({
        model: SHARED,
        resume: "native-session",
        env: { ANTHROPIC_BASE_URL: THOR_05, ANTHROPIC_MODEL: SHARED },
      });
    } finally {
      await resumed.abort();
    }
  });

  it("refuses to resume an ambiguous bare id, naming the qualified ids", async () => {
    // A new launch is refused against a fresh catalog (native-commands.test.ts);
    // a resume skips that read but must not fall through to the default service.
    const launches = recordLaunches();
    const provider = await configure({
      "thor-04": [SHARED],
      "thor-05": [SHARED],
    });
    await provider.getAvailableModels();
    const refusal = resolveProviderLaunchModel(
      provider,
      { model: SHARED },
      true,
    );
    await expect(refusal).rejects.toBeInstanceOf(ProviderStartupUnavailable);
    await expect(refusal).rejects.toThrow(
      `name one of: thor-04::${SHARED}, thor-05::${SHARED}`,
    );
    await expect(
      resolveProviderLaunchModel(
        provider,
        { model: `thor-04::${SHARED}` },
        true,
      ),
    ).resolves.toEqual({ model: `thor-04::${SHARED}` });
    expect(launches).toHaveLength(0);
  });

  it("launches a bare id unchanged when one service advertises it", async () => {
    const launches = recordLaunches();
    const provider = await configure({
      "thor-04": ["other-model"],
      "thor-05": [SHARED],
    });
    await provider.getAvailableModels();

    const session = await provider.startSession({
      cwd: process.cwd(),
      model: SHARED,
    });
    try {
      expect(session.gatewayServiceId).toBe("thor-05");
      expect(launches[0]!.options.model).toBe(SHARED);
      expect(launches[0]!.options.env).toMatchObject({
        ANTHROPIC_BASE_URL: THOR_05,
        ANTHROPIC_MODEL: SHARED,
      });
    } finally {
      await session.abort();
    }
  });
  it("honors the supplied route after the worker's catalog re-keys the launch model", async () => {
    const launches = recordLaunches();
    const catalogs = { "thor-04": ["other-model"], "thor-05": [SHARED] };
    const provider = await configure(catalogs);
    const route = await provider.resolveLaunchGatewayRoute(SHARED);
    expect(route).toEqual({ serviceId: "thor-05", modelId: SHARED });

    catalogs["thor-04"].push(SHARED);
    await expect(provider.getAvailableModels()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: `thor-04::${SHARED}` }),
        expect.objectContaining({ id: `thor-05::${SHARED}` }),
      ]),
    );
    await expect(
      provider.resolveLaunchGatewayRoute(SHARED),
    ).rejects.toBeInstanceOf(ProviderStartupUnavailable);

    const session = await provider.startSession({
      cwd: process.cwd(),
      model: SHARED,
      gatewayRoute: route,
    });
    try {
      expect(session.gatewayServiceId).toBe("thor-05");
      await session.refreshPromptCache!({ sessionId: "native-session" });
      expect(launches).toHaveLength(2);
      for (const { options } of launches) {
        expect(options).toMatchObject({
          model: SHARED,
          env: { ANTHROPIC_BASE_URL: THOR_05, ANTHROPIC_MODEL: SHARED },
          settings: { env: { ANTHROPIC_BASE_URL: THOR_05 } },
        });
      }
    } finally {
      await session.abort();
    }
  });
});
