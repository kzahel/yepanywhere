import type {
  CacheMissBillingRecord,
  UrlProjectId,
} from "@yep-anywhere/shared";
import { describe, expect, it, vi } from "vitest";
import type { SessionMetadataService } from "../../src/metadata/index.js";
import type { SDKMessage } from "../../src/sdk/types.js";
import {
  CacheMissBillingMonitor,
  extractCacheMissBillingObservation,
  getCacheMissBillingFreshWindowMinutes,
  normalizeCacheMissBillingSettings,
} from "../../src/services/CacheMissBillingMonitor.js";
import type { Process } from "../../src/supervisor/Process.js";
import type { EventBus } from "../../src/watcher/EventBus.js";

async function waitFor(assertion: () => void): Promise<void> {
  const timeoutAt = Date.now() + 1000;
  while (Date.now() < timeoutAt) {
    try {
      assertion();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  assertion();
}

function fakeProcess(
  overrides: Partial<Process> & {
    provider?: Process["provider"];
    lastPromptCacheRefreshTime?: Date | null;
  } = {},
): Process {
  return {
    id: "process-1",
    provider: "claude",
    resolvedModel: "claude-sonnet-4-5",
    sessionId: "session-1",
    projectId: "project-1" as UrlProjectId,
    lastPromptCacheRefreshTime: null,
    ...overrides,
  } as Process;
}

/**
 * Shaped like a real `SDKAssistantMessage`: the Agent SDK carries usage on the
 * nested API message, never at the top level. A fixture that flattens it hides
 * exactly the defect this suite exists to catch.
 */
function claudeAssistantMessage(
  usage: Record<string, number>,
  frame: { responseId?: string; parentToolUseId?: string } = {},
): SDKMessage {
  return {
    type: "assistant",
    uuid: "assistant-1",
    session_id: "session-1",
    parent_tool_use_id: frame.parentToolUseId ?? null,
    message: {
      ...(frame.responseId ? { id: frame.responseId } : {}),
      role: "assistant",
      content: [],
      usage,
    },
  } as unknown as SDKMessage;
}

/** Shaped like the synthetic message Codex emits for `thread/tokenUsage`. */
function codexTokenUsageMessage(usage: Record<string, number>): SDKMessage {
  return {
    type: "system",
    subtype: "token_usage",
    session_id: "session-1",
    isSynthetic: true,
    usage,
  } as unknown as SDKMessage;
}

function compactBoundaryMessage(
  subtype: "compact_boundary" | "microcompact_boundary" = "compact_boundary",
): SDKMessage {
  return {
    type: "system",
    subtype,
    session_id: "session-1",
  } as unknown as SDKMessage;
}

function monitorWith(
  settings: Record<string, unknown>,
  metadata: Record<string, unknown> = {},
) {
  const addCacheMissBillingEvent = vi.fn(
    async (_sessionId: string, _record: CacheMissBillingRecord) => {},
  );
  const emit = vi.fn();
  const monitor = new CacheMissBillingMonitor({
    getSettings: () => settings,
    sessionMetadataService: {
      getMetadata: () => metadata,
      addCacheMissBillingEvent,
    } as unknown as SessionMetadataService,
    eventBus: { emit } as unknown as EventBus,
  });
  return { monitor, addCacheMissBillingEvent, emit };
}

describe("CacheMissBillingMonitor", () => {
  it("uses only the current model's top-level usage or a later refresh, even with billing disabled", () => {
    const { monitor } = monitorWith({ enabled: false });
    const session = fakeProcess();
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      vi.stubEnv("DISABLE_PROMPT_CACHING", undefined);
      vi.stubEnv("ENABLE_PROMPT_CACHING_1H", undefined);
      expect(monitor.promptCacheExpiresAt(session)).toBeUndefined();
      monitor.observeMessage(
        session,
        claudeAssistantMessage(
          { input_tokens: 15000 },
          { responseId: "first" },
        ),
      );
      const expiry = start + 60 * 60_000;
      expect(monitor.idleCacheDeadline(session, start + 50_000)).toBe(
        expiry + 60_000,
      );
      expect(
        monitor.idleCacheDeadline(
          fakeProcess({
            provider: "antigravity",
            resolvedModel: "gemini-pro",
            id: "other",
          }),
          start,
        ),
      ).toBe(start + 6 * 60_000);
      expect(monitor.promptCacheExpiresAt(session)).toBe(expiry);
      now.mockReturnValue(start + 60_000);
      monitor.observeMessage(
        session,
        claudeAssistantMessage(
          { input_tokens: 15000 },
          { responseId: "first" },
        ),
      );
      monitor.observeMessage(
        session,
        claudeAssistantMessage(
          { input_tokens: 3000 },
          { parentToolUseId: "child" },
        ),
      );
      expect(monitor.promptCacheExpiresAt(session)).toBe(expiry);
      expect(
        monitor.promptCacheExpiresAt(fakeProcess({ resolvedModel: "other" })),
      ).toBeUndefined();
      const refreshed = fakeProcess({
        lastPromptCacheRefreshTime: new Date(Date.now()),
      });
      expect(monitor.promptCacheExpiresAt(refreshed)).toBe(expiry + 60_000);
      monitor.observeMessage(refreshed, compactBoundaryMessage());
      expect(monitor.promptCacheExpiresAt(refreshed)).toBeUndefined();
      vi.stubEnv("ENABLE_PROMPT_CACHING_1H", "0");
      monitor.observeMessage(
        refreshed,
        claudeAssistantMessage({ input_tokens: 9000 }),
      );
      expect(monitor.promptCacheExpiresAt(refreshed)).toBe(start + 6 * 60_000);
      monitor.observeMessage(
        refreshed,
        claudeAssistantMessage({
          input_tokens: 350,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        }),
      );
      expect(monitor.promptCacheExpiresAt(refreshed)).toBeUndefined();
    } finally {
      now.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["codex", "gpt-6.2-sol", 10],
    ["antigravity", "gemini-4-neon", 5],
    ["antigravity", "unknown", undefined],
    ["codex-oss", "local", undefined],
  ] as const)(
    "estimates %s %s from token usage without billing automatic turns",
    (provider, resolvedModel, minutes) => {
      const { monitor, addCacheMissBillingEvent } = monitorWith({
        enabled: true,
      });
      const session = fakeProcess({ provider, resolvedModel });
      const start = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(start);
      try {
        monitor.observeProviderTurnStarted(session, "automatic");
        monitor.observeMessage(
          session,
          codexTokenUsageMessage({ input_tokens: 50000 }),
        );
        expect(monitor.promptCacheExpiresAt(session)).toBe(
          minutes ? start + minutes * 60_000 : undefined,
        );
        expect(addCacheMissBillingEvent).not.toHaveBeenCalled();
      } finally {
        now.mockRestore();
      }
    },
  );

  it("normalizes default-off settings with popup enabled when opted in", () => {
    expect(normalizeCacheMissBillingSettings(undefined)).toMatchObject({
      enabled: false,
      showToasts: true,
      freshWindowMinutes: 60,
      providerFreshWindowMinutes: {
        claude: 60,
        codex: 10,
      },
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 10,
      ignoreAfterMinutes: 0,
    });
  });

  it("uses provider-specific expected-free freshness windows", () => {
    const normalized = normalizeCacheMissBillingSettings(undefined);

    expect(getCacheMissBillingFreshWindowMinutes(normalized, "claude")).toBe(
      60,
    );
    expect(getCacheMissBillingFreshWindowMinutes(normalized, "codex")).toBe(10);
    expect(getCacheMissBillingFreshWindowMinutes(normalized, "grok")).toBe(60);
  });

  it("reads Claude usage from the nested SDK message", () => {
    const observation = extractCacheMissBillingObservation(
      claudeAssistantMessage({
        input_tokens: 2,
        cache_creation_input_tokens: 2324,
        cache_read_input_tokens: 78_673,
        output_tokens: 604,
      }),
      "claude",
    );

    expect(observation?.usage).toMatchObject({
      inputTokens: 2,
      cacheCreationTokens: 2324,
      cacheReadTokens: 78_673,
      outputTokens: 604,
      // Claude counts the three classes disjointly.
      totalContextTokens: 80_999,
      uncachedInputTokens: 2326,
    });
  });

  it("reads Codex usage from its token_usage system message", () => {
    // Real rollout numbers: cached input is a subset of input_tokens.
    const observation = extractCacheMissBillingObservation(
      codexTokenUsageMessage({
        input_tokens: 109_340,
        cached_input_tokens: 108_288,
        output_tokens: 795,
      }),
      "codex",
    );

    expect(observation?.usage).toMatchObject({
      inputTokens: 109_340,
      cacheReadTokens: 108_288,
      totalContextTokens: 109_340,
      uncachedInputTokens: 1052,
    });
  });

  it("ignores an assistant message with no usage anywhere", () => {
    expect(
      extractCacheMissBillingObservation(
        {
          type: "assistant",
          message: { role: "assistant", content: [] },
        } as unknown as SDKMessage,
        "claude",
      ),
    ).toBeUndefined();
  });

  it("does not fault a warm turn for the content it appended", async () => {
    const { monitor, addCacheMissBillingEvent } = monitorWith({
      enabled: true,
      minimumWastedTokens: 10_000,
    });
    const process = fakeProcess();

    // First turn establishes the prefix size; second appends 60k of new
    // content and pays for it as cache writes — expected, not a miss.
    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 5,
        cache_read_input_tokens: 100_000,
        cache_creation_input_tokens: 500,
      }),
    );
    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 5,
        cache_read_input_tokens: 100_505,
        cache_creation_input_tokens: 60_000,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    const misses = addCacheMissBillingEvent.mock.calls.filter(
      ([, record]) => record.outcome === "unexpected-recompute",
    );
    expect(misses).toEqual([]);
  });

  it.each([
    ["compact_boundary", 1],
    ["compact_boundary", 20],
    ["microcompact_boundary", 1],
    ["microcompact_boundary", 20],
  ] as const)(
    "resets the warm-prefix baseline across %s after %d minutes",
    async (subtype, idleMinutes) => {
      const { monitor, addCacheMissBillingEvent } = monitorWith({
        enabled: true,
        minimumWastedTokens: 10_000,
        recentActivityMinutes: 10,
      });
      const process = fakeProcess();
      const startedAt = Date.now();
      const now = vi
        .spyOn(Date, "now")
        .mockReturnValueOnce(startedAt)
        .mockReturnValue(startedAt + idleMinutes * 60_000);
      try {
        monitor.observeMessage(
          process,
          claudeAssistantMessage({
            input_tokens: 5,
            cache_read_input_tokens: 150_000,
          }),
        );
        monitor.observeMessage(process, compactBoundaryMessage(subtype));
        monitor.observeMessage(
          process,
          claudeAssistantMessage({
            input_tokens: 20_000,
            cache_read_input_tokens: 0,
          }),
        );

        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(addCacheMissBillingEvent).not.toHaveBeenCalled();
      } finally {
        now.mockRestore();
      }
    },
  );

  it("charges only the excess over expected new content", async () => {
    const { monitor, addCacheMissBillingEvent } = monitorWith({
      enabled: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 0,
    });
    const process = fakeProcess();

    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 5,
        cache_read_input_tokens: 100_000,
      }),
    );
    monitor.observeUserTurnStarted(process);
    // Prompt grew by 1000 tokens but nothing was served from cache: 100,005
    // uncached, of which only 1000 was expected.
    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 101_005,
        cache_read_input_tokens: 0,
      }),
    );

    await waitFor(() =>
      expect(addCacheMissBillingEvent.mock.calls.length).toBeGreaterThan(0),
    );
    const record = addCacheMissBillingEvent.mock.calls.at(-1)?.[1];
    expect(record).toMatchObject({
      outcome: "unexpected-recompute",
      wastedInputTokens: 100_005,
      expectedInputCost: {
        state: "expected-new-content",
        expectedUncachedPrefixTokens: 1000,
      },
    });
  });

  it("records but does not flag a miss inside recent activity", async () => {
    const { monitor, addCacheMissBillingEvent, emit } = monitorWith({
      enabled: true,
      showToasts: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 10,
      ignoreAfterMinutes: 30,
    });
    const process = fakeProcess();

    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 5,
        cache_read_input_tokens: 100_000,
      }),
    );
    monitor.observeUserTurnStarted(process);
    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 100_005,
        cache_read_input_tokens: 0,
      }),
    );

    await waitFor(() =>
      expect(addCacheMissBillingEvent.mock.calls.length).toBeGreaterThan(0),
    );
    const record = addCacheMissBillingEvent.mock.calls.at(-1)?.[1];
    expect(record?.outcome).toBe("unexpected-recompute");
    expect(record?.exception).toBe(false);
    expect(record?.elapsedSinceExpectedCacheMs).toBeLessThan(10 * 60_000);
    expect(record?.completeProbabilitySample).toBe(true);
    expect(emit.mock.calls.at(-1)?.[0]).toMatchObject({ showToast: false });
  });

  it("flags a miss after recent activity but inside the idle cutoff", async () => {
    const { monitor, addCacheMissBillingEvent, emit } = monitorWith({
      enabled: true,
      showToasts: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 10,
      ignoreAfterMinutes: 30,
    });
    const process = fakeProcess();
    const startedAt = Date.now();
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(startedAt)
      .mockReturnValue(startedAt + 12 * 60_000);
    try {
      monitor.observeMessage(
        process,
        claudeAssistantMessage({
          input_tokens: 5,
          cache_read_input_tokens: 100_000,
        }),
      );
      monitor.observeUserTurnStarted(process, startedAt + 11 * 60_000);
      monitor.observeMessage(
        process,
        claudeAssistantMessage({
          input_tokens: 100_005,
          cache_read_input_tokens: 0,
        }),
      );

      await waitFor(() =>
        expect(addCacheMissBillingEvent).toHaveBeenCalledTimes(1),
      );
      expect(addCacheMissBillingEvent.mock.calls[0]?.[1].exception).toBe(true);
      expect(emit.mock.calls.at(-1)?.[0]).toMatchObject({ showToast: true });
    } finally {
      now.mockRestore();
    }
  });

  it("ignores both hits and misses after a positive idle cutoff", async () => {
    const { monitor, addCacheMissBillingEvent } = monitorWith({
      enabled: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 0,
      ignoreAfterMinutes: 10,
    });
    const process = fakeProcess();
    const startedAt = Date.now();
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(startedAt)
      .mockReturnValue(startedAt + 12 * 60_000);
    try {
      monitor.observeMessage(
        process,
        claudeAssistantMessage({
          input_tokens: 5,
          cache_read_input_tokens: 100_000,
        }),
      );
      monitor.observeUserTurnStarted(process, startedAt + 11 * 60_000);
      monitor.observeMessage(
        process,
        claudeAssistantMessage({
          input_tokens: 100_005,
          cache_read_input_tokens: 0,
        }),
      );

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(addCacheMissBillingEvent).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("treats zero idle cutoff as unlimited", async () => {
    const { monitor, addCacheMissBillingEvent } = monitorWith({
      enabled: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 0,
      ignoreAfterMinutes: 0,
    });
    const process = fakeProcess();
    const startedAt = Date.now();
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(startedAt)
      .mockReturnValue(startedAt + 21 * 60_000);
    try {
      monitor.observeMessage(
        process,
        claudeAssistantMessage({
          input_tokens: 5,
          cache_read_input_tokens: 100_000,
        }),
      );
      monitor.observeUserTurnStarted(process, startedAt + 20 * 60_000);
      monitor.observeMessage(
        process,
        claudeAssistantMessage({
          input_tokens: 100_005,
          cache_read_input_tokens: 0,
        }),
      );

      await waitFor(() =>
        expect(addCacheMissBillingEvent).toHaveBeenCalledTimes(1),
      );
      expect(
        addCacheMissBillingEvent.mock.calls[0]?.[1].elapsedSinceExpectedCacheMs,
      ).toBe(20 * 60_000);
    } finally {
      now.mockRestore();
    }
  });

  it("records a miss after the provider freshness window as expected expiry", async () => {
    const { monitor, addCacheMissBillingEvent, emit } = monitorWith({
      enabled: true,
      showToasts: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 0,
      ignoreAfterMinutes: 0,
    });
    const process = fakeProcess();
    const startedAt = Date.now();
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(startedAt)
      .mockReturnValue(startedAt + 62 * 60_000);
    try {
      monitor.observeMessage(
        process,
        claudeAssistantMessage({
          input_tokens: 5,
          cache_read_input_tokens: 100_000,
        }),
      );
      monitor.observeUserTurnStarted(process, startedAt + 61 * 60_000);
      monitor.observeMessage(
        process,
        claudeAssistantMessage({
          input_tokens: 100_005,
          cache_read_input_tokens: 0,
        }),
      );

      await waitFor(() =>
        expect(addCacheMissBillingEvent).toHaveBeenCalledTimes(1),
      );
      expect(addCacheMissBillingEvent.mock.calls[0]?.[1]).toMatchObject({
        reason: "warm-session-cache-expiry",
        outcome: "expected-cache-expiry",
        exception: false,
        elapsedSinceExpectedCacheMs: 61 * 60_000,
        completeProbabilitySample: true,
        expectedInputCost: {
          freshEnough: false,
          providerFreshWindowMinutes: 60,
        },
      });
      expect(emit.mock.calls[0]?.[0]).toMatchObject({
        type: "cache-miss-billing-expected-expiry",
        showToast: false,
      });
    } finally {
      now.mockRestore();
    }
  });

  it("records a hit after the provider freshness window as expected evidence", async () => {
    const { monitor, addCacheMissBillingEvent, emit } = monitorWith({
      enabled: true,
      showToasts: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 0,
      ignoreAfterMinutes: 0,
    });
    const process = fakeProcess();
    const startedAt = Date.now();
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(startedAt)
      .mockReturnValue(startedAt + 62 * 60_000);
    try {
      monitor.observeMessage(
        process,
        claudeAssistantMessage({
          input_tokens: 5,
          cache_read_input_tokens: 100_000,
        }),
      );
      monitor.observeUserTurnStarted(process, startedAt + 61 * 60_000);
      monitor.observeMessage(
        process,
        claudeAssistantMessage({
          input_tokens: 50,
          cache_read_input_tokens: 100_500,
        }),
      );

      await waitFor(() =>
        expect(addCacheMissBillingEvent).toHaveBeenCalledTimes(1),
      );
      expect(addCacheMissBillingEvent.mock.calls[0]?.[1]).toMatchObject({
        reason: "warm-session-cache-hit",
        outcome: "expected-cache-hit",
        exception: false,
        elapsedSinceExpectedCacheMs: 61 * 60_000,
        completeProbabilitySample: true,
        expectedInputCost: { freshEnough: false },
      });
      expect(emit.mock.calls[0]?.[0]).toMatchObject({
        type: "cache-miss-billing-expected-expiry",
        showToast: false,
      });
    } finally {
      now.mockRestore();
    }
  });

  it("measures to provider input rather than assistant completion", async () => {
    const { monitor, addCacheMissBillingEvent } = monitorWith({
      enabled: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 0,
    });
    const process = fakeProcess();
    const startedAt = Date.now();
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(startedAt)
      .mockReturnValue(startedAt + 25 * 60_000);
    try {
      monitor.observeMessage(
        process,
        claudeAssistantMessage({
          input_tokens: 5,
          cache_read_input_tokens: 100_000,
        }),
      );
      monitor.observeUserTurnStarted(process, startedAt + 5 * 60_000);
      monitor.observeMessage(
        process,
        claudeAssistantMessage({
          input_tokens: 100_005,
          cache_read_input_tokens: 0,
        }),
      );

      await waitFor(() =>
        expect(addCacheMissBillingEvent).toHaveBeenCalledTimes(1),
      );
      expect(
        addCacheMissBillingEvent.mock.calls[0]?.[1].elapsedSinceExpectedCacheMs,
      ).toBe(5 * 60_000);
    } finally {
      now.mockRestore();
    }
  });

  it("places later provider requests in the same human turn at zero gap", async () => {
    const { monitor, addCacheMissBillingEvent } = monitorWith({
      enabled: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 0,
    });
    const process = fakeProcess();

    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 5,
        cache_read_input_tokens: 100_000,
      }),
    );
    monitor.observeUserTurnStarted(process);
    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 100_005,
        cache_read_input_tokens: 0,
      }),
    );
    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 5,
        cache_read_input_tokens: 100_005,
      }),
    );

    await waitFor(() =>
      expect(addCacheMissBillingEvent).toHaveBeenCalledTimes(2),
    );
    expect(addCacheMissBillingEvent.mock.calls[0]?.[1]).toMatchObject({
      completeProbabilitySample: true,
    });
    expect(addCacheMissBillingEvent.mock.calls[1]?.[1]).toMatchObject({
      elapsedSinceExpectedCacheMs: 0,
    });
    expect(
      addCacheMissBillingEvent.mock.calls[1]?.[1].completeProbabilitySample,
    ).toBeUndefined();
  });

  it("does not attribute an automatic turn to the preceding human turn", async () => {
    const { monitor, addCacheMissBillingEvent, emit } = monitorWith({
      enabled: true,
      showToasts: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 0,
      ignoreAfterMinutes: 0,
    });
    const process = fakeProcess();
    const startedAt = Date.now();

    monitor.observeProviderTurnStarted(process, "automatic", startedAt);
    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 5,
        cache_read_input_tokens: 100_000,
      }),
    );
    monitor.observeProviderTurnStarted(process, "human", startedAt + 60_000);
    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 100_005,
        cache_read_input_tokens: 0,
      }),
    );
    await waitFor(() =>
      expect(addCacheMissBillingEvent).toHaveBeenCalledTimes(1),
    );

    monitor.observeProviderTurnStarted(
      process,
      "automatic",
      startedAt + 2 * 60_000,
    );
    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 101_005,
        cache_read_input_tokens: 0,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(addCacheMissBillingEvent).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it("never flags a session's first turn, which has no measured prefix", async () => {
    const { monitor, addCacheMissBillingEvent } = monitorWith({
      enabled: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 0,
    });

    monitor.observeMessage(
      fakeProcess({
        lastPromptCacheRefreshTime: new Date(Date.now() - 30 * 60_000),
      }),
      claudeAssistantMessage({
        input_tokens: 150_000,
        cache_read_input_tokens: 0,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(addCacheMissBillingEvent).not.toHaveBeenCalled();
  });

  it("flags a fork whose first turn read no cache", async () => {
    const { monitor, addCacheMissBillingEvent, emit } = monitorWith(
      {
        enabled: true,
        showToasts: true,
        minimumWastedTokens: 10_000,
        freshWindowMinutes: 60,
      },
      { forkedFromSessionId: "parent-1" },
    );

    const process = fakeProcess();
    monitor.observeUserTurnStarted(process);
    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 150_000,
        cache_read_input_tokens: 0,
      }),
    );

    await waitFor(() => expect(addCacheMissBillingEvent).toHaveBeenCalled());
    const [, record] = addCacheMissBillingEvent.mock.calls[0]!;
    expect(record).toMatchObject({
      provider: "claude",
      model: "claude-sonnet-4-5",
      sessionId: "session-1",
      forkedFromSessionId: "parent-1",
      reason: "fork-prefix-cache-miss",
      outcome: "unexpected-recompute",
      exception: true,
      messageId: "assistant-1",
      expectedCacheSource: "fork",
      wastedInputTokens: 150_000,
      expectedInputCost: {
        state: "expected-free",
        expectedUncachedPrefixTokens: 0,
        source: "fork",
        prefixBasis: "provider-fork-byte-identical",
        freshEnough: true,
        providerFreshWindowMinutes: 60,
      },
      observedUsage: {
        inputTokens: 150_000,
        cacheReadTokens: 0,
        uncachedInputTokens: 150_000,
      },
    });
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      type: "cache-miss-billing",
      showToast: true,
    });
  });

  it("records a hit after a long gap as distribution evidence", async () => {
    const { monitor, addCacheMissBillingEvent, emit } = monitorWith({
      enabled: true,
      showToasts: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 0,
    });

    const process = fakeProcess({
      lastPromptCacheRefreshTime: new Date(Date.now() - 30 * 60_000),
    });
    monitor.observeUserTurnStarted(process);
    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 50,
        cache_read_input_tokens: 150_000,
      }),
    );

    await waitFor(() => expect(addCacheMissBillingEvent).toHaveBeenCalled());
    const [, record] = addCacheMissBillingEvent.mock.calls[0]!;
    expect(record).toMatchObject({
      reason: "warm-session-cache-hit",
      outcome: "expected-cache-hit",
      exception: false,
      completeProbabilitySample: true,
    });
    expect(emit.mock.calls[0]?.[0]).toMatchObject({ showToast: false });
  });

  it("records back-to-back hits for a complete probability sample", async () => {
    const { monitor, addCacheMissBillingEvent } = monitorWith({
      enabled: true,
      minimumWastedTokens: 10_000,
      recentActivityMinutes: 10,
    });
    const process = fakeProcess();

    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 5,
        cache_read_input_tokens: 100_000,
      }),
    );
    monitor.observeUserTurnStarted(process);
    monitor.observeMessage(
      process,
      claudeAssistantMessage({
        input_tokens: 5,
        cache_read_input_tokens: 100_500,
        cache_creation_input_tokens: 400,
      }),
    );

    await waitFor(() => expect(addCacheMissBillingEvent).toHaveBeenCalled());
    expect(addCacheMissBillingEvent.mock.calls.at(-1)?.[1]).toMatchObject({
      outcome: "expected-cache-hit",
      completeProbabilitySample: true,
    });
  });

  it("judges a streamed multi-block response once, not per block", async () => {
    const { monitor, addCacheMissBillingEvent } = monitorWith({
      enabled: true,
      minimumWastedTokens: 2000,
      recentActivityMinutes: 0,
    });
    const process = fakeProcess();

    monitor.observeMessage(
      process,
      claudeAssistantMessage(
        { input_tokens: 32, cache_read_input_tokens: 173_141 },
        { responseId: "msg_a" },
      ),
    );
    monitor.observeUserTurnStarted(process);
    // One API response, streamed as three content-block frames that all
    // repeat the same usage (observed 2026-09-18: cache write 7056, 174,981
    // read). Only the first frame carries new information.
    const usage = {
      input_tokens: 32,
      cache_read_input_tokens: 174_981,
      cache_creation_input_tokens: 7056,
    };
    for (let block = 0; block < 3; block++) {
      monitor.observeMessage(
        process,
        claudeAssistantMessage(usage, { responseId: "msg_b" }),
      );
    }

    await waitFor(() => expect(addCacheMissBillingEvent).toHaveBeenCalled());
    expect(addCacheMissBillingEvent).toHaveBeenCalledTimes(1);
    expect(addCacheMissBillingEvent.mock.calls[0]?.[1]).toMatchObject({
      outcome: "expected-cache-hit",
      wastedInputTokens: 0,
    });
  });

  it("ignores subagent frames so they cannot move the session baseline", async () => {
    const { monitor, addCacheMissBillingEvent } = monitorWith({
      enabled: true,
      minimumWastedTokens: 2000,
      recentActivityMinutes: 0,
    });
    const process = fakeProcess();

    monitor.observeMessage(
      process,
      claudeAssistantMessage(
        { input_tokens: 32, cache_read_input_tokens: 153_145 },
        { responseId: "msg_parent_1" },
      ),
    );
    monitor.observeUserTurnStarted(process);
    // A Task subagent's much smaller prompt streams through the same process
    // between two top-level responses.
    monitor.observeMessage(
      process,
      claudeAssistantMessage(
        {
          input_tokens: 2,
          cache_read_input_tokens: 78_180,
          cache_creation_input_tokens: 1262,
        },
        { responseId: "msg_sub_1", parentToolUseId: "toolu_task" },
      ),
    );
    monitor.observeMessage(
      process,
      claudeAssistantMessage(
        {
          input_tokens: 32,
          cache_read_input_tokens: 153_145,
          cache_creation_input_tokens: 1888,
        },
        { responseId: "msg_parent_2" },
      ),
    );

    await waitFor(() => expect(addCacheMissBillingEvent).toHaveBeenCalled());
    expect(addCacheMissBillingEvent).toHaveBeenCalledTimes(1);
    expect(addCacheMissBillingEvent.mock.calls[0]?.[1]).toMatchObject({
      outcome: "expected-cache-hit",
      wastedInputTokens: 32,
      expectedInputCost: { expectedUncachedPrefixTokens: 1888 },
    });
  });
});
