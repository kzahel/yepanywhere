import { parseNativeSessionId } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import type { SessionMetadataService } from "../../src/metadata/index.js";
import type { NotificationService } from "../../src/notifications/index.js";
import type { AgentProvider } from "../../src/sdk/providers/types.js";
import { Supervisor } from "../../src/supervisor/Supervisor.js";
import { type BusEvent, EventBus } from "../../src/watcher/EventBus.js";
import {
  createLaunchSettingsMetadata,
  testProvider,
} from "../supervisor.test-support.js";

describe("Supervisor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("recaps", () => {
    it("persists a recap pause and clears only it on a fresh user turn", async () => {
      const metadata = createLaunchSettingsMetadata();
      let aborted = false;
      const provider = testProvider(async (options) => {
        const queue = new MessageQueue();
        async function* iterator() {
          yield {
            type: "system" as const,
            subtype: "init" as const,
            session_id: options.resumeSessionId ?? "recap-pause-session",
          };
          for await (const message of queue) {
            if (aborted) return;
            void message;
          }
        }
        return {
          iterator: iterator(),
          queue,
          abort: () => {
            aborted = true;
            queue.push({ text: "__abort__" });
          },
        };
      });
      const recapSupervisor = new Supervisor({
        provider,
        idleTimeoutMs: 100,
        sessionMetadataService: metadata.service,
      });
      const process = await recapSupervisor.reactivateSession(
        "/tmp/test",
        "recap-pause-session",
        undefined,
        { providerName: "claude", recapMode: "fork" },
      );
      metadata.writes.updateMetadata.mockClear();

      await recapSupervisor.pauseRecapsUntilUserTurn(process.id);

      expect(
        recapSupervisor.isRecapPausedUntilUserTurn("recap-pause-session"),
      ).toBe(true);
      expect(metadata.writes.updateMetadata).toHaveBeenCalledWith(
        "recap-pause-session",
        { recapPausedUntilUserTurn: true },
      );

      process.queueMessage({
        text: "continue intentionally",
        metadata: { serverReceivedAt: new Date().toISOString() },
      });

      await vi.waitFor(() => {
        expect(metadata.writes.updateMetadata).toHaveBeenCalledWith(
          "recap-pause-session",
          { recapPausedUntilUserTurn: false },
        );
      });
      expect(
        recapSupervisor.isRecapPausedUntilUserTurn("recap-pause-session"),
      ).toBe(false);
      expect(metadata.writes.updateMetadata.mock.calls).toEqual([
        ["recap-pause-session", { recapPausedUntilUserTurn: true }],
        ["recap-pause-session", { recapPausedUntilUserTurn: false }],
      ]);

      await process.abort();
    });

    it("clears a durable automation pause only on a fresh user turn", async () => {
      const metadata = createLaunchSettingsMetadata();
      let automationPaused = true;
      metadata.service.getMetadata = (() =>
        automationPaused
          ? { automationPausedUntilUserTurn: true }
          : undefined) as SessionMetadataService["getMetadata"];
      metadata.writes.updateMetadata.mockImplementation(
        async (_sessionId, updates) => {
          if (updates.automationPausedUntilUserTurn !== undefined) {
            automationPaused = updates.automationPausedUntilUserTurn;
          }
        },
      );
      let aborted = false;
      const provider = testProvider(async (options) => {
        const queue = new MessageQueue();
        async function* iterator() {
          yield {
            type: "system" as const,
            subtype: "init" as const,
            session_id: options.resumeSessionId ?? "done-pause-session",
          };
          for await (const message of queue) {
            if (aborted) return;
            void message;
          }
        }
        return {
          iterator: iterator(),
          queue,
          abort: () => {
            aborted = true;
            queue.push({ text: "__abort__" });
          },
        };
      });
      const doneSupervisor = new Supervisor({
        provider,
        idleTimeoutMs: 100,
        sessionMetadataService: metadata.service,
      });
      const process = await doneSupervisor.reactivateSession(
        "/tmp/test",
        "done-pause-session",
        undefined,
        { providerName: "claude", recapMode: "fork" },
      );
      metadata.writes.updateMetadata.mockClear();
      await doneSupervisor.pauseSessionAutomation("done-pause-session");

      process.queueMessage({
        text: "automatic project work",
        automaticSource: "project-queue",
      });
      process.queueMessage({ text: "automatic wake", automaticSource: "wake" });
      expect(automationPaused).toBe(true);
      expect(metadata.writes.updateMetadata).not.toHaveBeenCalled();

      process.queueMessage({
        text: "continue intentionally",
        metadata: { serverReceivedAt: new Date().toISOString() },
      });

      await vi.waitFor(() => {
        expect(metadata.writes.updateMetadata).toHaveBeenCalledWith(
          "done-pause-session",
          { automationPausedUntilUserTurn: false },
        );
      });
      expect(automationPaused).toBe(false);
      expect(
        doneSupervisor.isAutomationPausedUntilUserTurn("done-pause-session"),
      ).toBe(false);

      await process.abort();
    });

    it("commits /done immediately when no provider turn is active", async () => {
      const metadata = createLaunchSettingsMetadata();
      const markSeen = vi.fn(async () => undefined);
      const doneSupervisor = new Supervisor({
        provider: testProvider(async () => {
          throw new Error("provider should not start");
        }),
        sessionMetadataService: metadata.service,
        notificationService: { markSeen } as unknown as NotificationService,
      });

      const result = await doneSupervisor.requestSessionDone("idle-session");

      expect(result).toMatchObject({ queued: false, paused: true });
      expect(metadata.writes.recordSyntheticDone).toHaveBeenCalledWith(
        "idle-session",
        result.message,
      );
      expect(markSeen).toHaveBeenCalledWith(
        "idle-session",
        result.message.timestamp,
        result.message.uuid,
      );
    });

    it("finalizes a retained /terminate boundary before verified abort", async () => {
      const metadata = createLaunchSettingsMetadata();
      let sessionMetadata: Record<string, unknown> | undefined;
      metadata.service.getMetadata = (() =>
        sessionMetadata) as SessionMetadataService["getMetadata"];
      metadata.writes.updateMetadata.mockImplementation(
        async (_sessionId, updates) => {
          sessionMetadata = { ...sessionMetadata, ...updates };
        },
      );
      metadata.writes.recordSyntheticDone.mockImplementation(
        async (_sessionId, _message, options) => {
          sessionMetadata = {
            ...sessionMetadata,
            automationPausedUntilUserTurn: true,
            pendingSyntheticDone: undefined,
            ...(options?.archived ? { isArchived: true } : {}),
          };
        },
      );
      let providerAborted = false;
      const provider = testProvider(async (options) => {
        const queue = new MessageQueue();
        async function* iterator() {
          yield {
            type: "system" as const,
            subtype: "init" as const,
            session_id: options.resumeSessionId ?? "terminate-session",
          };
          for await (const message of queue) {
            if (providerAborted) return;
            void message;
          }
        }
        return {
          iterator: iterator(),
          queue,
          abort: () => {
            providerAborted = true;
            queue.push({ text: "__abort__" });
          },
        };
      });
      const doneSupervisor = new Supervisor({
        provider,
        sessionMetadataService: metadata.service,
      });
      const process = await doneSupervisor.reactivateSession(
        "/tmp/test",
        "terminate-session",
        undefined,
        { providerName: "claude" },
      );
      vi.spyOn(process, "isRetainingProviderWork").mockReturnValue(true);

      const result = await doneSupervisor.requestSessionBoundaryAndAbort(
        "terminate-session",
        "/terminate",
      );

      expect(result).toMatchObject({
        queued: false,
        message: { content: "/terminate" },
        resumeExemption: { autoResumeDisabled: true },
        termination: { sessionId: "terminate-session" },
      });
      expect(metadata.writes.recordSyntheticDone).toHaveBeenCalledWith(
        "terminate-session",
        expect.objectContaining({ content: "/terminate" }),
        { archived: true },
      );
      expect(metadata.writes.updateMetadata).toHaveBeenCalledWith(
        "terminate-session",
        expect.objectContaining({
          autoResumeDisabled: true,
        }),
      );
      expect(providerAborted).toBe(true);
      expect(doneSupervisor.getProcessForSession("terminate-session")).toBe(
        undefined,
      );
    });

    it("still aborts when a durable stop boundary cannot be finalized", async () => {
      const metadata = createLaunchSettingsMetadata();
      metadata.service.getMetadata = (() => ({
        automationPausedUntilUserTurn: true,
        pendingSyntheticDone: {
          message: {
            type: "user",
            content: "/done",
            message: { role: "user", content: "/done" },
            timestamp: "2026-08-22T10:00:00.000Z",
            uuid: "durable-stop-boundary",
            id: "durable-stop-boundary",
            isSynthetic: true,
            yaSyntheticSource: "done",
          },
          userTurnVersion: 1,
        },
      })) as SessionMetadataService["getMetadata"];
      const doneSupervisor = new Supervisor({
        provider: testProvider(async () => {
          throw new Error("provider should not start");
        }),
        sessionMetadataService: metadata.service,
      });
      const finalizeError = new Error("synthetic row write failed");
      (
        doneSupervisor as unknown as {
          sessionDone: {
            requestSessionBoundaryForStop: () => Promise<never>;
          };
        }
      ).sessionDone.requestSessionBoundaryForStop = vi.fn(async () => {
        throw finalizeError;
      });
      const abortSessionWithVerification = vi
        .spyOn(doneSupervisor, "abortSessionWithVerification")
        .mockResolvedValue(null);

      await expect(
        doneSupervisor.requestSessionBoundaryAndAbort(
          "failed-finalize-session",
        ),
      ).rejects.toBe(finalizeError);
      expect(abortSessionWithVerification).toHaveBeenCalledWith(
        "failed-finalize-session",
      );
    });

    it("reports a terminate resume-exemption failure after process cleanup", async () => {
      const metadata = createLaunchSettingsMetadata();
      metadata.writes.updateMetadata.mockRejectedValue(
        new Error("metadata is read-only"),
      );
      const doneSupervisor = new Supervisor({
        provider: testProvider(async () => {
          throw new Error("provider should not start");
        }),
        sessionMetadataService: metadata.service,
      });
      const abortSessionWithVerification = vi
        .spyOn(doneSupervisor, "abortSessionWithVerification")
        .mockResolvedValue(null);

      const result = await doneSupervisor.requestSessionBoundaryAndAbort(
        "terminate-exemption-failure",
        "/terminate",
      );

      expect(result.resumeExemption).toEqual({
        heartbeatDisabled: false,
        autoResumeDisabled: false,
        error: "metadata is read-only",
      });
      expect(abortSessionWithVerification).toHaveBeenCalledWith(
        "terminate-exemption-failure",
      );
      expect(metadata.writes.recordSyntheticDone).toHaveBeenCalledWith(
        "terminate-exemption-failure",
        expect.objectContaining({ content: "/terminate" }),
        { archived: true },
      );
    });

    it("queues /done locally during a turn and commits it at the boundary", async () => {
      const metadata = createLaunchSettingsMetadata();
      let automationPaused = false;
      metadata.service.getMetadata = (() =>
        automationPaused
          ? { automationPausedUntilUserTurn: true }
          : undefined) as SessionMetadataService["getMetadata"];
      metadata.writes.recordSyntheticDone.mockImplementation(async () => {
        automationPaused = true;
      });
      metadata.writes.updateMetadata.mockImplementation(
        async (_sessionId, updates) => {
          if (updates.automationPausedUntilUserTurn !== undefined) {
            automationPaused = updates.automationPausedUntilUserTurn;
          }
        },
      );
      const markSeen = vi.fn(async () => undefined);
      let finishTurn: (() => void) | undefined;
      const turnBoundary = new Promise<void>((resolve) => {
        finishTurn = resolve;
      });
      const providerMessages: string[] = [];
      let aborted = false;
      const provider = testProvider(async (options) => {
        const queue = new MessageQueue();
        async function* iterator() {
          yield {
            type: "system" as const,
            subtype: "init" as const,
            session_id: options.resumeSessionId ?? "queued-done-session",
          };
          for await (const message of queue) {
            if (aborted) return;
            providerMessages.push(
              typeof message.message.content === "string"
                ? message.message.content
                : "non-text provider message",
            );
            yield {
              type: "assistant" as const,
              message: { content: "working" },
            };
            await turnBoundary;
            yield {
              type: "result" as const,
              session_id: "queued-done-session",
            };
          }
        }
        return {
          iterator: iterator(),
          queue,
          abort: () => {
            aborted = true;
            queue.push({ text: "__abort__" });
          },
        };
      });
      const doneSupervisor = new Supervisor({
        provider,
        idleTimeoutMs: 10_000,
        sessionMetadataService: metadata.service,
        notificationService: { markSeen } as unknown as NotificationService,
      });
      const process = await doneSupervisor.reactivateSession(
        "/tmp/test",
        "queued-done-session",
        undefined,
        { providerName: "claude", recapMode: "fork" },
      );

      process.queueMessage({
        text: "work already in progress",
        metadata: { serverReceivedAt: new Date().toISOString() },
      });
      await vi.waitFor(() => {
        expect(providerMessages).toEqual(["work already in progress"]);
      });

      const result = await doneSupervisor.requestSessionDone(
        "queued-done-session",
      );
      expect(result).toMatchObject({ queued: true, paused: true });
      expect(process.getDeferredQueueSummary()).toEqual([
        expect.objectContaining({
          content: "/done",
          kind: "ya-command",
          yaCommand: "done",
        }),
      ]);
      expect(metadata.writes.updateMetadata).toHaveBeenCalledWith(
        "queued-done-session",
        expect.objectContaining({
          automationPausedUntilUserTurn: true,
          pendingSyntheticDone: expect.objectContaining({
            message: expect.objectContaining({
              content: "/done",
              uuid: result.message.uuid,
            }),
            userTurnVersion: 1,
          }),
        }),
      );
      expect(
        doneSupervisor.isAutomationPausedUntilUserTurn("queued-done-session"),
      ).toBe(true);
      expect(metadata.writes.recordSyntheticDone).not.toHaveBeenCalled();
      expect(providerMessages).toEqual(["work already in progress"]);

      process.deferMessage({
        text: "real user follow-up after done",
        tempId: "follow-up-after-done",
        metadata: { serverReceivedAt: new Date().toISOString() },
      });

      finishTurn?.();
      await vi.waitFor(() => {
        expect(metadata.writes.recordSyntheticDone).toHaveBeenCalledOnce();
      });
      await vi.waitFor(() => {
        expect(process.getDeferredQueueSummary()).toEqual([]);
      });
      const [recordedSessionId, recordedMessage] =
        metadata.writes.recordSyntheticDone.mock.calls[0] ?? [];
      expect(recordedSessionId).toBe("queued-done-session");
      expect(recordedMessage).toMatchObject({
        content: "/done",
        uuid: result.message.uuid,
        yaSyntheticSource: "done",
      });
      await vi.waitFor(() => {
        expect(providerMessages).toEqual([
          "work already in progress",
          "real user follow-up after done",
        ]);
      });
      expect(providerMessages).not.toContain("/done");
      expect(
        doneSupervisor.isAutomationPausedUntilUserTurn("queued-done-session"),
      ).toBe(false);
      expect(markSeen).toHaveBeenCalledWith(
        "queued-done-session",
        recordedMessage?.timestamp,
        result.message.uuid,
      );

      await process.abort();
    });

    it("keeps a queued /done pause after the live process dies", async () => {
      const metadata = createLaunchSettingsMetadata();
      let automationPaused = false;
      metadata.service.getMetadata = (() =>
        automationPaused
          ? { automationPausedUntilUserTurn: true }
          : undefined) as SessionMetadataService["getMetadata"];
      metadata.writes.updateMetadata.mockImplementation(
        async (_sessionId, updates) => {
          if (updates.automationPausedUntilUserTurn !== undefined) {
            automationPaused = updates.automationPausedUntilUserTurn;
          }
        },
      );
      const providerMessages: string[] = [];
      let finishTurn: (() => void) | undefined;
      const turnBoundary = new Promise<void>((resolve) => {
        finishTurn = resolve;
      });
      let aborted = false;
      const provider = testProvider(async (options) => {
        const queue = new MessageQueue();
        async function* iterator() {
          yield {
            type: "system" as const,
            subtype: "init" as const,
            session_id: options.resumeSessionId ?? "done-restart-session",
          };
          for await (const message of queue) {
            if (aborted) return;
            providerMessages.push(
              typeof message.message.content === "string"
                ? message.message.content
                : "non-text provider message",
            );
            yield {
              type: "assistant" as const,
              message: { content: "working" },
            };
            await turnBoundary;
            if (aborted) return;
            yield {
              type: "result" as const,
              session_id: "done-restart-session",
            };
          }
        }
        return {
          iterator: iterator(),
          queue,
          abort: () => {
            aborted = true;
            queue.push({ text: "__abort__" });
          },
        };
      });
      const doneSupervisor = new Supervisor({
        provider,
        idleTimeoutMs: 10_000,
        sessionMetadataService: metadata.service,
      });
      const process = await doneSupervisor.reactivateSession(
        "/tmp/test",
        "done-restart-session",
        undefined,
        { providerName: "claude", recapMode: "fork" },
      );
      process.queueMessage({
        text: "work already in progress",
        metadata: { serverReceivedAt: new Date().toISOString() },
      });
      await vi.waitFor(() => {
        expect(providerMessages).toEqual(["work already in progress"]);
      });

      const result = await doneSupervisor.requestSessionDone(
        "done-restart-session",
      );
      expect(result.queued).toBe(true);
      expect(automationPaused).toBe(true);

      const coldSupervisor = new Supervisor({
        provider: testProvider(async () => {
          throw new Error("cold supervisor should not start a provider");
        }),
        sessionMetadataService: metadata.service,
      });
      expect(
        coldSupervisor.isAutomationPausedUntilUserTurn("done-restart-session"),
      ).toBe(true);
      expect(metadata.writes.recordSyntheticDone).not.toHaveBeenCalled();

      aborted = true;
      finishTurn?.();
      await process.abort();
    });

    it("leaves automation paused after an idle /done commit with no later user turn", async () => {
      const metadata = createLaunchSettingsMetadata();
      let automationPaused = false;
      metadata.service.getMetadata = (() =>
        automationPaused
          ? { automationPausedUntilUserTurn: true }
          : undefined) as SessionMetadataService["getMetadata"];
      metadata.writes.recordSyntheticDone.mockImplementation(async () => {
        automationPaused = true;
      });
      metadata.writes.updateMetadata.mockImplementation(
        async (_sessionId, updates) => {
          if (updates.automationPausedUntilUserTurn !== undefined) {
            automationPaused = updates.automationPausedUntilUserTurn;
          }
        },
      );
      const providerMessages: string[] = [];
      let finishTurn: (() => void) | undefined;
      const turnBoundary = new Promise<void>((resolve) => {
        finishTurn = resolve;
      });
      let aborted = false;
      const provider = testProvider(async (options) => {
        const queue = new MessageQueue();
        async function* iterator() {
          yield {
            type: "system" as const,
            subtype: "init" as const,
            session_id: options.resumeSessionId ?? "done-hold-session",
          };
          for await (const message of queue) {
            if (aborted) return;
            providerMessages.push(
              typeof message.message.content === "string"
                ? message.message.content
                : "non-text provider message",
            );
            yield {
              type: "assistant" as const,
              message: { content: "working" },
            };
            await turnBoundary;
            yield {
              type: "result" as const,
              session_id: "done-hold-session",
            };
          }
        }
        return {
          iterator: iterator(),
          queue,
          abort: () => {
            aborted = true;
            queue.push({ text: "__abort__" });
          },
        };
      });
      const doneSupervisor = new Supervisor({
        provider,
        idleTimeoutMs: 10_000,
        sessionMetadataService: metadata.service,
      });
      const process = await doneSupervisor.reactivateSession(
        "/tmp/test",
        "done-hold-session",
        undefined,
        { providerName: "claude", recapMode: "fork" },
      );
      process.queueMessage({
        text: "work already in progress",
        metadata: { serverReceivedAt: new Date().toISOString() },
      });
      await vi.waitFor(() => {
        expect(providerMessages).toEqual(["work already in progress"]);
      });

      await doneSupervisor.requestSessionDone("done-hold-session");
      finishTurn?.();
      await vi.waitFor(() => {
        expect(metadata.writes.recordSyntheticDone).toHaveBeenCalledOnce();
      });
      expect(
        doneSupervisor.isAutomationPausedUntilUserTurn("done-hold-session"),
      ).toBe(true);

      await process.abort();
    });

    it("falls back to tailed recap generation when forked recap cannot fork", async () => {
      const generateSummary = vi.fn(async (request) => ({
        text:
          request.strategy === "side-session"
            ? request.recentAssistantText.join(" | ")
            : "",
      }));
      const startSession = vi.fn(
        async (options: Parameters<AgentProvider["startSession"]>[0]) => {
          const queue = new MessageQueue();
          let aborted = false;

          async function* iterator() {
            yield {
              type: "system" as const,
              subtype: "init" as const,
              session_id: options.resumeSessionId ?? "recap-fallback-session",
            };
            yield {
              type: "assistant" as const,
              message: { content: "assistant after start" },
            };
            yield {
              type: "result" as const,
              session_id: options.resumeSessionId ?? "recap-fallback-session",
            };
            while (!aborted) {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          }

          return {
            iterator: iterator(),
            queue,
            abort: () => {
              aborted = true;
            },
          };
        },
      );
      const provider: AgentProvider = {
        name: "claude",
        displayName: "Claude",
        supportsPermissionMode: true,
        supportsThinkingToggle: true,
        supportsSlashCommands: true,
        supportsSteering: false,
        supportsRecaps: true,
        isInstalled: async () => true,
        isAuthenticated: async () => true,
        getAuthStatus: async () => ({
          installed: true,
          authenticated: true,
          enabled: true,
        }),
        getAvailableModels: async () => [],
        startSession,
        generateSummary,
      };
      const supervisorWithProvider = new Supervisor({
        provider,
        idleTimeoutMs: 100,
      });

      const process = await supervisorWithProvider.startSession(
        "/tmp/test",
        { text: "hi" },
        undefined,
        { providerName: "claude", recapMode: "fork" },
      );
      if (!("id" in process)) {
        throw new Error("expected immediate process");
      }
      await vi.waitFor(() => expect(process.state.type).toBe("idle"));

      const result = await supervisorWithProvider.requestRecap(process.id, {
        sinceMs: Date.now() - 1_000,
      });

      expect(result).toMatchObject({
        supported: true,
        emitted: true,
        text: "assistant after start",
      });
      expect(generateSummary).toHaveBeenCalledWith({
        purpose: "recap",
        strategy: "side-session",
        recentAssistantText: ["assistant after start"],
        model: "cheapest",
      });
      await process.abort();
    });

    it("bypasses the recent-text gate for a revived process (forks from transcript)", async () => {
      const generateSummary = vi.fn(async (request) => ({
        text: request.strategy === "fork" ? "forked summary" : "",
      }));
      const forkSession = vi.fn(async () => ({
        nativeSessionId: parseNativeSessionId("revived-recap-fork"),
      }));
      // Message-less resume: yields init then idles, so nothing streams and the
      // in-memory recap buffer stays empty (as for a process revived for recap).
      const startSession = vi.fn(
        async (options: Parameters<AgentProvider["startSession"]>[0]) => {
          const queue = new MessageQueue();
          let aborted = false;
          async function* iterator() {
            yield {
              type: "system" as const,
              subtype: "init" as const,
              session_id: options.resumeSessionId ?? "revived-session",
            };
            yield {
              type: "result" as const,
              session_id: options.resumeSessionId ?? "revived-session",
            };
            while (!aborted) {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          }
          return {
            iterator: iterator(),
            queue,
            abort: () => {
              aborted = true;
            },
            supportedCommands: async () => [],
          };
        },
      );
      const provider: AgentProvider = {
        name: "claude",
        displayName: "Claude",
        supportsPermissionMode: true,
        supportsThinkingToggle: true,
        supportsSlashCommands: true,
        supportsSteering: false,
        supportsRecaps: true,
        isInstalled: async () => true,
        isAuthenticated: async () => true,
        getAuthStatus: async () => ({
          installed: true,
          authenticated: true,
          enabled: true,
        }),
        getAvailableModels: async () => [],
        startSession,
        generateSummary,
        forkSession,
      };
      const supervisor = new Supervisor({ provider, idleTimeoutMs: 60000 });

      const process = await supervisor.reactivateSession(
        "/tmp/test",
        "revived-session",
        undefined,
        {
          model: "gpt-5.6-sol",
          requestedModel: "gpt-5.6-sol",
          providerName: "claude",
          recapMode: "fork",
        },
      );
      await vi.waitFor(() => expect(process.state.type).toBe("idle"));
      // The in-memory recap buffer is empty for a freshly revived process.
      expect(process.getRecentAssistantText(null)).toEqual([]);

      const callForked = (revived?: boolean) =>
        (
          supervisor as unknown as {
            requestForkedRecap: (
              p: typeof process,
              prov: AgentProvider,
              since: number | null,
              opts?: { revived?: boolean },
            ) => Promise<{
              supported: boolean;
              emitted: boolean;
              reason?: string;
              text?: string;
            }>;
          }
        ).requestForkedRecap(
          process,
          provider,
          null,
          revived === undefined ? undefined : { revived },
        );

      // Without the flag, the empty buffer suppresses the recap.
      await expect(callForked()).resolves.toMatchObject({ emitted: false });
      expect(forkSession).not.toHaveBeenCalled();

      // With revived:true, the fork runs and emits the transcript summary.
      await expect(callForked(true)).resolves.toMatchObject({
        emitted: true,
        text: "forked summary",
      });
      expect(forkSession).toHaveBeenCalled();
      expect(generateSummary).toHaveBeenCalledWith(
        expect.objectContaining({ model: "gpt-5.6-sol" }),
      );

      await process.abort();
    });

    it("suppresses a recap with no assistant text since the last emitted recap", async () => {
      const generateSummary = vi.fn(async (request) => ({
        text: request.strategy === "fork" ? "forked summary" : "",
      }));
      const forkSession = vi.fn(async () => ({
        nativeSessionId: parseNativeSessionId("since-last-recap-fork"),
      }));
      const startSession = vi.fn(
        async (options: Parameters<AgentProvider["startSession"]>[0]) => {
          const queue = new MessageQueue();
          let aborted = false;
          async function* iterator() {
            yield {
              type: "system" as const,
              subtype: "init" as const,
              session_id: options.resumeSessionId ?? "since-last-recap",
            };
            yield {
              type: "assistant" as const,
              message: { content: "assistant after start" },
            };
            yield {
              type: "result" as const,
              session_id: options.resumeSessionId ?? "since-last-recap",
            };
            while (!aborted) {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          }
          return {
            iterator: iterator(),
            queue,
            abort: () => {
              aborted = true;
            },
          };
        },
      );
      const provider: AgentProvider = {
        name: "claude",
        displayName: "Claude",
        supportsPermissionMode: true,
        supportsThinkingToggle: true,
        supportsSlashCommands: true,
        supportsSteering: false,
        supportsRecaps: true,
        isInstalled: async () => true,
        isAuthenticated: async () => true,
        getAuthStatus: async () => ({
          installed: true,
          authenticated: true,
          enabled: true,
        }),
        getAvailableModels: async () => [],
        startSession,
        generateSummary,
        forkSession,
      };
      // Only the recap floor and the fork-archival path touch the metadata
      // service here; back the stub with a swappable recap row list.
      let persistedRecaps: unknown[] = [];
      const setSessionSandbox = vi.fn(async () => undefined);
      const metadataStub = {
        getMetadata: () => undefined,
        recordEffectiveLaunchSettings: async () => ({
          schemaVersion: 1,
          revision: 1,
          permissionMode: "default",
          requestedModel: null,
          serviceTier: null,
          thinking: null,
          effort: null,
        }),
        getRecapMessages: () => [...persistedRecaps],
        updateMetadata: async () => {},
        setProvider: async () => {},
        setRequestedModel: async () => {},
        setSessionSandbox,
        addRecapMessage: async () => {},
      } as unknown as ConstructorParameters<
        typeof Supervisor
      >[0]["sessionMetadataService"];
      const eventBus = new EventBus();
      const events: BusEvent[] = [];
      eventBus.subscribe((event) => events.push(event));
      const supervisorWithMetadata = new Supervisor({
        provider,
        idleTimeoutMs: 100,
        sessionMetadataService: metadataStub,
        eventBus,
      });

      const process = await supervisorWithMetadata.startSession(
        "/tmp/test",
        { text: "hi" },
        undefined,
        { providerName: "claude", recapMode: "fork" },
      );
      if (!("id" in process)) {
        throw new Error("expected immediate process");
      }
      await vi.waitFor(() => expect(process.state.type).toBe("idle"));

      const callForked = () =>
        (
          supervisorWithMetadata as unknown as {
            requestForkedRecap: (
              p: typeof process,
              prov: AgentProvider,
              since: number | null,
            ) => Promise<{
              supported: boolean;
              emitted: boolean;
              reason?: string;
            }>;
          }
        ).requestForkedRecap(process, provider, null);

      // A persisted recap newer than all buffered assistant text raises the
      // floor past the buffer: nothing new to say, so no second recap.
      persistedRecaps = [
        {
          type: "system",
          subtype: "away_summary",
          content: "Already recapped.",
          timestamp: new Date(Date.now() + 60_000).toISOString(),
          uuid: "recap-after",
          id: "recap-after",
          yaRecapSource: "ya-synthetic",
        },
      ];
      await expect(callForked()).resolves.toMatchObject({
        supported: true,
        emitted: false,
        reason: "no recent assistant activity to summarize",
      });
      expect(forkSession).not.toHaveBeenCalled();

      // A recap older than the buffered assistant text does not block a new one.
      persistedRecaps = [
        {
          type: "system",
          subtype: "away_summary",
          content: "Stale recap.",
          timestamp: new Date(Date.now() - 60_000).toISOString(),
          uuid: "recap-before",
          id: "recap-before",
          yaRecapSource: "ya-synthetic",
        },
      ];
      await expect(callForked()).resolves.toMatchObject({
        supported: true,
        emitted: true,
        text: "forked summary",
      });
      expect(forkSession).toHaveBeenCalled();

      Object.assign(process, {
        sandboxEnforcement: {
          requested: "project-write",
          effective: "project-write",
          state: "enforced",
          networkFirewall: false,
        },
        sandboxStateKey: "project-sandbox",
        sandboxProjectPath: "/tmp/test",
      });
      const sandboxPersistence = supervisorWithMetadata as unknown as {
        persistProcessSandboxOrAbort: (p: typeof process) => Promise<void>;
        archiveHelperFork: (
          childSessionId: string,
          sourceSessionId: string,
          title: string,
          providerName: "claude",
          p: typeof process,
        ) => Promise<void>;
      };
      await sandboxPersistence.persistProcessSandboxOrAbort(process);
      await sandboxPersistence.archiveHelperFork(
        "sandbox-helper-fork",
        process.sessionId,
        "Sandbox helper",
        "claude",
        process,
      );
      expect(setSessionSandbox).toHaveBeenCalledWith(
        process.sessionId,
        expect.objectContaining({
          level: "project-write",
          networkFirewall: false,
        }),
      );
      expect(setSessionSandbox).toHaveBeenCalledWith(
        "sandbox-helper-fork",
        expect.objectContaining({
          level: "project-write",
          networkFirewall: false,
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session-metadata-changed",
          sessionId: "since-last-recap-fork",
          title: "Recap generator",
          archived: true,
          forkedFromSessionId: process.sessionId,
        }),
      );

      await process.abort();
    });
  });
});
