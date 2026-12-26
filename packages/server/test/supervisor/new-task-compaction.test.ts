import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderName } from "@yep-anywhere/shared";
import type { ProviderCommandResult } from "../../src/sdk/types.js";
import { SessionCompactionCoordinator } from "../../src/supervisor/SessionCompactionCoordinator.js";
import type { SessionSummary } from "../../src/supervisor/types.js";
import {
  Process,
  MessageQueue,
  createControllableIterator,
  toUrlProjectId,
} from "../process.test-support.js";
import { advanceUntil } from "../support/fake-clock.js";

async function fixture(
  provider: ProviderName,
  response: ProviderCommandResult,
) {
  const controller = createControllableIterator();
  const queue = new MessageQueue();
  const dispatch = vi.fn(async () => response);
  const process = new Process(controller.iterator, {
    projectId: toUrlProjectId("/test"),
    projectPath: "/test",
    sessionId: "worker",
    provider,
    queue,
    supportedCommandsFn: async () => [
      { name: "compact", description: "Compact" },
    ],
    runProviderCommandFn: dispatch,
    compactAtContextWindow: 200_000,
  });
  const summary = vi.fn(
    async () =>
      ({
        contextUsage: {
          inputTokens: 150_000,
          contextWindow: 100_000,
          percentage: 150,
        },
      }) as SessionSummary,
  );
  const gate = new SessionCompactionCoordinator({
    isAutomationPausedUntilUserTurn: () => false,
    onSessionSummary: summary,
    schedulePatientDeferredCheck: vi.fn(),
    resolveProvider: () => null,
  });
  controller.push({ type: "result" });
  await advanceUntil(() => expect(process.state.type).toBe("idle"));
  return { controller, queue, dispatch, process, summary, gate };
}

describe("new-task native compaction", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["claude", "codex"] as const)(
    "waits for %s confirmation and turn end and ignores stale pre-compact usage",
    async (provider) => {
      const { controller, queue, process, gate, dispatch } = await fixture(
        provider,
        { handled: provider === "codex" },
      );
      try {
        await expect(gate.newTaskUsage(process)).resolves.toEqual({
          inputTokens: 150_000,
          contextWindow: 200_000,
        });
        const intent = process.inputIntentVersion;
        const completed = vi.fn();
        const pending = gate.compactForNewTask(process).then(completed);
        await advanceUntil(() =>
          expect(dispatch).toHaveBeenCalledWith("compact", ""),
        );
        if (provider === "claude") {
          const message = await queue[Symbol.asyncIterator]().next();
          expect(message.value?.message.content).toBe("/compact");
        }
        await expect(gate.compactForNewTask(process)).rejects.toThrow(
          /in progress/,
        );
        controller.push({ type: "system", subtype: "compact_boundary" });
        await vi.advanceTimersByTimeAsync(1);
        expect(completed).not.toHaveBeenCalled();
        controller.push({ type: "result" });
        await pending;
        expect(process.inputIntentVersion).toBe(intent);
        expect(process.state.type).toBe("idle");
        await expect(gate.newTaskUsage(process)).resolves.toEqual({});
      } finally {
        controller.finish();
      }
    },
  );

  it("accepts a confirmed atomic Antigravity command without instructions or a following result", async () => {
    const { controller, dispatch, queue, process, gate } = await fixture(
      "antigravity",
      { handled: true, completion: "completed" },
    );
    try {
      await expect(gate.newTaskUsage(process)).resolves.toEqual({});
      controller.push({
        type: "system",
        subtype: "token_usage",
        usage: { input_tokens: 170_000 },
        model_context_window: 200_000,
      });
      await vi.advanceTimersByTimeAsync(1);
      await expect(gate.newTaskUsage(process)).resolves.toEqual({
        inputTokens: 170_000,
        contextWindow: 200_000,
      });
      await gate.compactForNewTask(process);
      await expect(gate.newTaskUsage(process)).resolves.toEqual({});
      expect(dispatch).toHaveBeenCalledWith("compact", "");
      expect(queue.depth).toBe(0);
      expect(process.state.type).toBe("idle");
    } finally {
      controller.finish();
    }
  });

  it.each(["codex", "antigravity"] as const)(
    "rejects a declined bare %s compact without falling back to a literal prompt",
    async (provider) => {
      const { controller, queue, process, gate } = await fixture(provider, {
        handled: false,
      });
      try {
        await expect(gate.compactForNewTask(process)).rejects.toThrow(
          /declined/,
        );
        expect(queue.depth).toBe(0);
        expect(process.getDeferredQueueSummary()).toEqual([]);
      } finally {
        controller.finish();
      }
    },
  );

  it("rechecks input intent after summary and command discovery", async () => {
    const { controller, dispatch, process, gate, summary } = await fixture(
      "codex",
      { handled: true },
    );
    try {
      summary.mockRejectedValueOnce(new Error("missing"));
      await expect(gate.newTaskUsage(process)).resolves.toEqual({});
      const usage = gate.newTaskUsage(process);
      process.noteInputIntent();
      await expect(usage).rejects.toThrow(/idle/);
      const attempted = gate.compactForNewTask(process);
      process.noteInputIntent();
      await expect(attempted).rejects.toThrow(/idle/);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      controller.finish();
    }
  });
});
