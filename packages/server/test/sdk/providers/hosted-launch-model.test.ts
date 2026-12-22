import { afterEach, describe, expect, it, vi } from "vitest";

const startHostedProviderSession = vi.fn(async () => ({}));

vi.mock("../../../src/sdk/providers/provider-runtime-host.js", () => ({
  isProviderRuntimeHostAvailable: () => true,
  retainProviderRuntimeProcessGroup: vi.fn(),
  startHostedProviderSession,
}));

const { claudeProvider, codexOSSProvider, getProvider } = await import(
  "../../../src/sdk/providers/index.js"
);

describe("hosted provider launch model", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    startHostedProviderSession.mockClear();
  });

  it("hands the host the concrete model an alias resolves to", async () => {
    vi.spyOn(claudeProvider, "resolveLaunchModel").mockImplementation(
      (model) => (model === "opus" ? "claude-opus-5-5" : undefined),
    );

    await getProvider("claude")?.startSession({ cwd: "/tmp", model: "opus" });

    expect(startHostedProviderSession).toHaveBeenCalledWith(
      "claude",
      expect.objectContaining({
        model: "opus",
        launchModel: "claude-opus-5-5",
      }),
      expect.anything(),
    );
  });

  it("hands the host the endpoint this server resolved a CodexOSS model to", async () => {
    vi.spyOn(codexOSSProvider, "resolveLaunchGatewayRoute").mockImplementation(
      async (model) =>
        model === "deepseek-v4-flash"
          ? { serviceId: "vllm", modelId: "deepseek-v4-flash" }
          : null,
    );

    await getProvider("codex-oss")?.startSession({
      cwd: "/tmp",
      model: "deepseek-v4-flash",
    });
    await getProvider("codex-oss")?.startSession({
      cwd: "/tmp",
      model: "llama3.2",
    });

    // The worker reads no catalog, so both answers travel with the launch,
    // including the one binding a model to the local provider.
    expect(startHostedProviderSession).toHaveBeenNthCalledWith(
      1,
      "codex-oss",
      expect.objectContaining({
        gatewayRoute: { serviceId: "vllm", modelId: "deepseek-v4-flash" },
      }),
      expect.anything(),
    );
    expect(startHostedProviderSession).toHaveBeenNthCalledWith(
      2,
      "codex-oss",
      expect.objectContaining({ gatewayRoute: null }),
      expect.anything(),
    );
  });

  it("lets Codex OSS resolve an implicit hosted resume from its rollout", async () => {
    const gatewayRoute = { serviceId: "vllm", modelId: "saved-model" };
    const resolveRoute = vi
      .spyOn(codexOSSProvider, "resolveLaunchGatewayRoute")
      .mockResolvedValue(gatewayRoute);
    const options = {
      cwd: "/tmp",
      resumeSessionId: "11111111-1111-4111-8111-111111111111",
    };

    await getProvider("codex-oss")?.startSession(options);

    expect(resolveRoute).toHaveBeenCalledWith(undefined, options);
    expect(startHostedProviderSession).toHaveBeenCalledWith(
      "codex-oss",
      expect.objectContaining({ ...options, gatewayRoute }),
      expect.anything(),
    );
  });
});
