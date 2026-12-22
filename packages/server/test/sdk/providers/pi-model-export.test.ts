import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayService, ModelInfo } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLogger } from "../../../src/logging/logger.js";
import { parseClaudeGatewayModels } from "../../../src/sdk/providers/claude-gateway.js";
import { mapPiModels } from "../../../src/sdk/providers/pi-controls.js";
import {
  piModelsJsonPath,
  piProviderEntry,
  refreshPiModelExport,
  syncPiModelExport,
} from "../../../src/sdk/providers/piModelExport.js";

const service = (overrides: Partial<GatewayService> = {}): GatewayService => ({
  id: "vllm",
  label: "",
  shortName: "",
  url: "http://127.0.0.1:8001",
  enabled: true,
  autoStop: false,
  autoStopAfterSeconds: 0,
  codexEnabled: true,
  codexWireApi: "responses",
  ...overrides,
});

const model: ModelInfo = {
  id: "qwen3.8-flash-next",
  name: "qwen3.8-flash-next",
  contextWindow: 208896,
  supportedEffortLevels: ["low", "medium", "xhigh"],
};

/** A registry the user maintains by hand, as observed on a real machine. */
const HAND_WRITTEN = {
  providers: {
    "vllm-local": {
      baseUrl: "http://127.0.0.1:8001/v1",
      api: "openai-completions",
      apiKey: "none",
      models: [{ id: "deepseek-v4-flash", name: "DeepSeek", reasoning: true }],
    },
  },
};

let agentDir: string;
let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "ya-pi-models-"));
  agentDir = tempRoot;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tempRoot, { recursive: true, force: true });
});

async function readRegistry(): Promise<Record<string, unknown>> {
  return JSON.parse(
    await readFile(piModelsJsonPath(agentDir), "utf8"),
  ) as Record<string, unknown>;
}

describe("pi model registry export", () => {
  it("adds a ya- provider beside what the user wrote", async () => {
    await writeFile(
      piModelsJsonPath(agentDir),
      JSON.stringify(HAND_WRITTEN, null, 2),
    );

    await syncPiModelExport({
      services: [service({ maxOutputTokens: 32768 })],
      enabled: true,
      models: new Map([["vllm", [model]]]),
      agentDir,
    });

    const registry = (await readRegistry()).providers as Record<string, never>;
    expect(Object.keys(registry)).toEqual(["vllm-local", "ya-vllm"]);
    expect(registry["ya-vllm"]).toEqual({
      baseUrl: "http://127.0.0.1:8001/v1",
      api: "openai-completions",
      apiKey: "none",
      models: [
        {
          id: "qwen3.8-flash-next",
          // Where it runs, which is what tells two endpoints' copies of the
          // same model apart in pi's own picker.
          name: "qwen3.8-flash-next (127.0.0.1:8001)",
          // The same resolution that decides whether YA offers a thinking
          // level decides whether pi does.
          reasoning: true,
          thinkingLevelMap: {
            minimal: null,
            low: "low",
            medium: "medium",
            high: null,
            xhigh: "xhigh",
            max: null,
          },
          input: ["text"],
          contextWindow: 208896,
          maxTokens: 32768,
        },
      ],
    });
    // The user's own registry is recoverable from before YA first touched it.
    expect(
      JSON.parse(
        await readFile(`${piModelsJsonPath(agentDir)}.ya-backup`, "utf8"),
      ),
    ).toEqual(HAND_WRITTEN);
  });

  it("exports each model's advertised modalities and output limit", async () => {
    const models = parseClaudeGatewayModels({
      data: [
        {
          id: "local-vision",
          modalities: { input: ["text", "image", "audio"] },
          max_output_tokens: 48_000,
        },
        {
          id: "local-text",
          capabilities: {
            supports: { vision: false },
            limits: { max_output_tokens: 32_000 },
          },
        },
        { id: "bare-vllm", owned_by: "vllm", max_model_len: 208_896 },
      ],
    });
    await syncPiModelExport({
      services: [service()],
      enabled: true,
      models: new Map([["vllm", models]]),
      agentDir,
    });

    const registry = (await readRegistry()).providers as Record<
      string,
      { models: unknown[] }
    >;
    expect(registry["ya-vllm"]?.models).toEqual([
      expect.objectContaining({
        id: "local-vision",
        input: ["text", "image"],
        maxTokens: 48_000,
      }),
      expect.objectContaining({
        id: "local-text",
        input: ["text"],
        maxTokens: 32_000,
      }),
      {
        id: "bare-vllm",
        name: "bare-vllm (127.0.0.1:8001)",
        reasoning: false,
        input: ["text"],
        contextWindow: 208_896,
      },
    ]);
  });

  it("applies service settings to stock vLLM and overrides advertised metadata", async () => {
    const id = "Qwen/Qwen4-35B-A3B-FP8";
    const bare = parseClaudeGatewayModels({
      data: [{ id, owned_by: "vllm", max_model_len: 208_896 }],
    });
    const advertised: ModelInfo = {
      id: "local-vision",
      name: "Vision",
      inputModalities: ["text", "image"],
      maxOutputTokens: 2048,
    };

    async function exportedModel(
      config: Partial<GatewayService>,
      models: ModelInfo[],
    ) {
      await syncPiModelExport({
        services: [service(config)],
        enabled: true,
        models: new Map([["vllm", models]]),
        agentDir,
      });
      const registry = (await readRegistry()).providers as Record<
        string,
        { models: unknown[] }
      >;
      return registry["ya-vllm"]?.models[0];
    }

    expect(
      await exportedModel(
        { supportsVision: true, maxOutputTokens: 65536 },
        bare,
      ),
    ).toMatchObject({
      id,
      input: ["text", "image"],
      maxTokens: 65536,
      contextWindow: 208_896,
    });
    expect(
      await exportedModel({ supportsVision: false, maxOutputTokens: 32768 }, [
        advertised,
      ]),
    ).toMatchObject({ input: ["text"], maxTokens: 32768 });
  });

  it("offers pi exactly the levels a reasoning model accepts", () => {
    const id = "Qwen/Qwen4-35B-A3B-FP8";
    const entry = piProviderEntry(
      service(),
      parseClaudeGatewayModels(
        {
          data: [
            { id, owned_by: "vllm", max_model_len: 262_144 },
            { id: "deepseek-v4-flash", owned_by: "vllm" },
          ],
        },
        { declaredEffort: { levels: ["low", "high", "xhigh"] } },
      ),
    );

    const [qwen, deepseek] = entry!.models;
    expect(qwen!.thinkingLevelMap).toEqual({
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: "xhigh",
      max: null,
    });
    // Pi sends an effort for "off" only when the map names one.
    expect(deepseek!.thinkingLevelMap).toMatchObject({ off: "none" });

    // Read back through the mapping YA applies to Pi's own catalog.
    const [offered] = mapPiModels([{ provider: "ya-vllm", ...qwen! }]);
    expect(offered!.supportedEffortLevels).toEqual(["low", "high", "xhigh"]);
  });

  it("gives a reasoning model room to think when nothing states a limit", () => {
    const maxTokens = (
      changes: Partial<ModelInfo>,
      config: Partial<GatewayService> = {},
    ) =>
      piProviderEntry(service(config), [{ ...model, ...changes }])!.models[0]!
        .maxTokens;

    expect(maxTokens({})).toBe(32_768);
    expect(maxTokens({ contextWindow: undefined })).toBe(32_768);
    expect(maxTokens({ contextWindow: 32_768 })).toBe(16_384);
    // Pi refuses its whole registry over a limit of zero.
    expect(maxTokens({ contextWindow: 1 })).toBe(1);
    expect(maxTokens({ maxOutputTokens: 8_000 })).toBe(8_000);
    expect(
      maxTokens({ maxOutputTokens: 8_000 }, { maxOutputTokens: 4_000 }),
    ).toBe(4_000);
    expect(maxTokens({ supportedEffortLevels: [] })).toBeUndefined();
  });

  it("creates pi's agent directory when pi has not run yet", async () => {
    agentDir = join(agentDir, "not-yet", "agent");

    const result = await syncPiModelExport({
      services: [service()],
      enabled: true,
      models: new Map([["vllm", [model]]]),
      agentDir,
    });

    expect(result.changed).toBe(true);
    expect(Object.keys((await readRegistry()).providers as object)).toEqual([
      "ya-vllm",
    ]);
  });

  it("withdraws its providers when the export is switched off", async () => {
    const models = new Map([["vllm", [model]]]);
    await syncPiModelExport({
      services: [service()],
      enabled: true,
      models,
      agentDir,
    });
    await syncPiModelExport({
      services: [service()],
      enabled: false,
      models,
      agentDir,
    });

    expect((await readRegistry()).providers).toEqual({});
  });

  it("escapes a key pi would otherwise run or expand", () => {
    const exported = (apiKey?: string) =>
      piProviderEntry(service(apiKey ? { apiKey } : {}), [model])?.apiKey;
    expect(exported()).toBe("none");
    expect(exported("sk-plain")).toBe("sk-plain");
    // pi's own escapes: `$!` for a leading command marker, `$$` for a dollar.
    expect(exported("!touch x")).toBe("$!touch x");
    expect(exported("sk-$HOME$x")).toBe("sk-$$HOME$$x");
  });

  it("applies a changed or cleared key before the catalog is read again", async () => {
    const sync = async (
      overrides: Partial<GatewayService>,
      models: ModelInfo[],
    ) => {
      await syncPiModelExport({
        services: [service(overrides)],
        enabled: true,
        models: new Map([["vllm", models]]),
        agentDir,
      });
      const { providers } = (await readRegistry()) as {
        providers: Record<string, { apiKey: string; models: unknown[] }>;
      };
      return providers["ya-vllm"]!;
    };
    const first = await sync({ apiKey: "sk-one" }, [model]);
    expect(first.apiKey).toBe("sk-one");
    if (process.platform !== "win32") {
      const { mode } = await stat(piModelsJsonPath(agentDir));
      expect(mode & 0o777).toBe(0o600);
    }
    expect(await sync({ apiKey: "sk-two" }, [])).toEqual({
      ...first,
      apiKey: "sk-two",
    });
    expect(await sync({}, [])).toEqual({ ...first, apiKey: "none" });
  });

  describe("the backup of what the user wrote", () => {
    const readBackup = () =>
      readFile(`${piModelsJsonPath(agentDir)}.ya-backup`, "utf8");
    const sync = (enabled: boolean, overrides: Partial<GatewayService>) =>
      syncPiModelExport({
        services: [service(overrides)],
        enabled,
        models: new Map([["vllm", [model]]]),
        agentDir,
      });

    it("is not taken of a registry YA created", async () => {
      await sync(true, { apiKey: "sk-one" });
      await sync(true, { apiKey: "sk-two" });
      await sync(false, {});
      expect((await readRegistry()).providers).toEqual({});
      await expect(readBackup()).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("leaves YA's providers out when the user added theirs later", async () => {
      await sync(true, { apiKey: "sk-one" });
      const registry = await readRegistry();
      await writeFile(
        piModelsJsonPath(agentDir),
        JSON.stringify({
          theme: "dark",
          providers: {
            ...(registry.providers as object),
            ...HAND_WRITTEN.providers,
          },
        }),
      );
      await sync(true, {});
      expect(JSON.parse(await readBackup())).toEqual({
        theme: "dark",
        ...HAND_WRITTEN,
      });
      if (process.platform !== "win32") {
        const { mode } = await stat(`${piModelsJsonPath(agentDir)}.ya-backup`);
        expect(mode & 0o777).toBe(0o600);
      }
    });
  });

  it("publishes the current key when a catalog read overlaps a settings change", async () => {
    const models = new Map([["vllm", [model]]]);
    const sync = (enabled: boolean, overrides: Partial<GatewayService>) =>
      syncPiModelExport({
        services: [service(overrides)],
        enabled,
        models,
        agentDir,
      });
    const exportedKey = async () =>
      ((await readRegistry()).providers as Record<string, { apiKey: string }>)[
        "ya-vllm"
      ]?.apiKey;
    await sync(true, { apiKey: "sk-one" });

    // Another model makes each refresh a real rewrite.
    const refresh = (id: string) =>
      refreshPiModelExport(new Map([["vllm", [{ ...model, id }]]]));
    await Promise.all([refresh("a"), sync(true, {}), refresh("b")]);
    expect(await exportedKey()).toBe("none");

    await sync(true, { apiKey: "sk-two" });
    await Promise.all([refresh("c"), sync(false, {}), refresh("d")]);
    expect((await readRegistry()).providers).toEqual({});
  });

  it("keeps what pi was already told when a catalog is not read yet", async () => {
    await syncPiModelExport({
      services: [service()],
      enabled: true,
      models: new Map([["vllm", [model]]]),
      agentDir,
    });
    // A restart re-exports before any endpoint has answered; emptying the
    // provider would take a working registry away from a terminal session.
    const second = await syncPiModelExport({
      services: [service()],
      enabled: true,
      models: new Map(),
      agentDir,
    });

    expect(second.changed).toBe(false);
    const registry = (await readRegistry()).providers as Record<
      string,
      { models: unknown[] }
    >;
    expect(registry["ya-vllm"]?.models).toHaveLength(1);
  });

  describe("a registry YA cannot read as plain JSON", () => {
    // pi reads models.json as JSON with comments, so a hand-maintained one may
    // carry comments or a trailing comma that JSON.parse rejects.
    const COMMENTED = `{
  // local vLLM
  "providers": {
    "vllm-local": { "baseUrl": "http://127.0.0.1:8001/v1", "models": [] },
  },
}
`;

    async function expectUntouched(): Promise<void> {
      await expect(
        readFile(piModelsJsonPath(agentDir), "utf8"),
      ).resolves.toEqual(COMMENTED);
      await expect(
        readFile(`${piModelsJsonPath(agentDir)}.ya-backup`, "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }

    it("is left alone with the export off", async () => {
      await writeFile(piModelsJsonPath(agentDir), COMMENTED);

      const result = await syncPiModelExport({
        services: [service()],
        enabled: false,
        models: new Map([["vllm", [model]]]),
        agentDir,
      });

      expect(result.changed).toBe(false);
      await expectUntouched();
    });

    it("is left alone with the export on", async () => {
      const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
      await writeFile(piModelsJsonPath(agentDir), COMMENTED);

      const result = await syncPiModelExport({
        services: [service()],
        enabled: true,
        models: new Map([["vllm", [model]]]),
        agentDir,
      });

      expect(result.changed).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        { path: piModelsJsonPath(agentDir), error: undefined },
        expect.stringContaining("Left pi's model registry unchanged"),
      );
      await expectUntouched();
    });
  });

  it("creates no registry while the export is off", async () => {
    await syncPiModelExport({
      services: [service()],
      enabled: false,
      models: new Map([["vllm", [model]]]),
      agentDir,
    });

    await expect(
      readFile(piModelsJsonPath(agentDir), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves a disabled service out", async () => {
    await syncPiModelExport({
      services: [service({ enabled: false })],
      enabled: true,
      models: new Map([["vllm", [model]]]),
      agentDir,
    });

    expect((await readRegistry()).providers).toEqual({});
  });
});
