import { controlledProvider } from "../support/scripted-provider.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import { getLogger } from "../../src/logging/logger.js";
import type { AgentProvider } from "../../src/sdk/providers/types.js";
import { createControllableIterator } from "../process.test-support.js";
import { Supervisor } from "../../src/supervisor/Supervisor.js";
import type { SessionSummary } from "../../src/supervisor/types.js";
import { type BusEvent, EventBus } from "../../src/watcher/EventBus.js";
import { assertStartedProcess } from "../supervisor.test-support.js";

describe("Supervisor on a fake clock", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("message-less reactivation", () => {
    it("reaps a message-less reactivation that receives no turn", async () => {
      vi.useFakeTimers();
      let aborted = false;

      try {
        const startSession = vi.fn(
          async (options: Parameters<AgentProvider["startSession"]>[0]) => {
            const queue = new MessageQueue();
            async function* iterator() {
              yield {
                type: "system" as const,
                subtype: "init" as const,
                session_id: options.resumeSessionId ?? "new-session",
              };
              for await (const sdkMessage of queue) {
                if (aborted) return;
                void sdkMessage;
              }
            }
            return {
              iterator: iterator(),
              queue,
              abort: () => {
                aborted = true;
                queue.push({ text: "__abort__" });
              },
              isProcessAlive: () => !aborted,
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
          isInstalled: async () => true,
          isAuthenticated: async () => true,
          getAuthStatus: async () => ({
            installed: true,
            authenticated: true,
            enabled: true,
          }),
          getAvailableModels: async () => [],
          startSession,
        };
        const supervisorWithProvider = new Supervisor({
          provider,
          idleTimeoutMs: 100,
        });

        const process = await supervisorWithProvider.reactivateSession(
          "/tmp/test",
          "claude-reap",
          undefined,
          { providerName: "claude" },
        );

        expect(process.state.type).toBe("idle");
        await vi.advanceTimersByTimeAsync(150);

        expect(
          supervisorWithProvider.getProcessForSession("claude-reap"),
        ).toBeUndefined();
        expect(aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("promotes recovered patient work after message-less reactivation", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-07-31T10:11:23.000Z"));
      const delivered: string[] = [];
      let aborted = false;

      try {
        const startSession = vi.fn(
          async (options: Parameters<AgentProvider["startSession"]>[0]) => {
            const queue = new MessageQueue();
            async function* iterator() {
              yield {
                type: "system" as const,
                subtype: "init" as const,
                session_id: options.resumeSessionId ?? "new-session",
              };
              for await (const sdkMessage of queue) {
                if (aborted) return;
                const content = sdkMessage.message.content;
                delivered.push(typeof content === "string" ? content : "");
                yield {
                  type: "result" as const,
                  session_id: options.resumeSessionId ?? "new-session",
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
              isProcessAlive: () => !aborted,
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
          isInstalled: async () => true,
          isAuthenticated: async () => true,
          getAuthStatus: async () => ({
            installed: true,
            authenticated: true,
            enabled: true,
          }),
          getAvailableModels: async () => [],
          startSession,
        };
        const supervisorWithProvider = new Supervisor({
          provider,
          idleTimeoutMs: 60_000,
        });

        const process = await supervisorWithProvider.reactivateSession(
          "/tmp/test",
          "claude-patient-recovery",
          undefined,
          { providerName: "claude" },
        );
        expect(process.state.type).toBe("idle");

        const deferred = process.deferMessage(
          {
            text: "recovered patient turn",
            tempId: "temp-recovered-patient",
            metadata: {
              deliveryIntent: "patient",
              patienceSeconds: 2,
            },
          },
          {
            promoteIfReady: true,
            persistedQueueId: "persisted-patient-row",
          },
        );
        expect(deferred).toMatchObject({ success: true, deferred: true });

        await vi.advanceTimersByTimeAsync(1_000);
        expect(delivered).toEqual([]);
        expect(process.getDeferredQueueSummary()).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1_500);
        expect(delivered).toEqual(["recovered patient turn"]);
        expect(process.getDeferredQueueSummary()).toEqual([]);

        await expect(
          supervisorWithProvider.abortProcess(process.id),
        ).resolves.toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("patient scheduling and liveness", () => {
    it.each(["claude", "antigravity"] as const)(
      "promotes %s patient deferred messages after verified quiet",
      async (providerName) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-05-06T00:00:00.000Z"));
        let aborted = false;
        let retained = providerName === "antigravity";
        let settledAt: Date | undefined;
        let retentionChanged: (() => void) | undefined;

        try {
          const realSdk: Pick<AgentProvider, "startSession"> = {
            startSession: async (options) => {
              retentionChanged = options.onProviderRetentionChange;
              const queue = new MessageQueue();
              async function* iterator() {
                yield {
                  type: "system",
                  subtype: "init",
                  session_id: "patient-deferred-maintenance-session",
                };
                await queue[Symbol.asyncIterator]().next();
                yield {
                  type: "result",
                  session_id: "patient-deferred-maintenance-session",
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
                isProcessAlive: () => !aborted,
                getProviderRetention: () => ({
                  retained,
                  reasons: retained ? ["test-detached-reply"] : [],
                  ...(settledAt
                    ? {
                        lastUpdatedAt: settledAt,
                        detachedReply: { status: "settled", at: settledAt },
                      }
                    : {}),
                }),
              };
            },
          };

          const supervisorWithPatientQueue = new Supervisor({
            provider: Object.assign(controlledProvider(realSdk), {
              name: providerName,
            }),
            idleTimeoutMs: 100,
          });

          const started = await supervisorWithPatientQueue.startSession(
            "/tmp/test",
            {
              text: "start",
            },
          );
          if (!("id" in started)) {
            throw new Error("expected process");
          }

          await vi.advanceTimersByTimeAsync(0);
          expect(started.state.type).toBe("idle");
          if (retained) retentionChanged?.();

          const deferred = started.deferMessage(
            {
              text: "patient follow-up",
              tempId: "temp-patient",
              metadata: { deliveryIntent: "patient" },
            },
            { promoteIfReady: true },
          );
          expect(deferred).toMatchObject({ success: true, deferred: true });
          expect(started.getDeferredQueueSummary()).toMatchObject([
            {
              tempId: "temp-patient",
              content: "patient follow-up",
              metadata: { deliveryIntent: "patient" },
            },
          ]);

          if (retained) {
            // An elapsed patience window cannot bypass native retention.
            await vi.advanceTimersByTimeAsync(5_000);
            expect(started.queueDepth).toBe(0);
            expect(started.getDeferredQueueSummary()).toHaveLength(1);
            retained = false;
            settledAt = new Date();
            retentionChanged?.();
          }

          // Still inside the (default 2s) quiet window: not yet promoted.
          await vi.advanceTimersByTimeAsync(1_000);
          expect(started.state.type).toBe("idle");
          expect(started.queueDepth).toBe(0);
          expect(started.getDeferredQueueSummary()).toHaveLength(1);

          // Past the quiet window: promoted.
          await vi.advanceTimersByTimeAsync(1_500);
          expect(started.state.type).toBe("in-turn");
          expect(started.queueDepth).toBe(1);
          expect(started.getDeferredQueueSummary()).toEqual([]);

          const abortPromise = supervisorWithPatientQueue.abortProcess(
            started.id,
          );
          await vi.advanceTimersByTimeAsync(5000);
          await expect(abortPromise).resolves.toBe(true);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("treats a Codex patient message as plain deferred", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-05-06T00:00:00.000Z"));
      let aborted = false;

      try {
        const startSession = vi.fn(async () => {
          const queue = new MessageQueue();
          async function* iterator() {
            yield {
              type: "system",
              subtype: "init",
              session_id: "codex-patient-session",
            };
            await queue[Symbol.asyncIterator]().next();
            yield { type: "result", session_id: "codex-patient-session" };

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
            isProcessAlive: () => !aborted,
          };
        });
        const provider: AgentProvider = {
          name: "codex",
          displayName: "Codex",
          supportsPermissionMode: true,
          supportsThinkingToggle: true,
          supportsSlashCommands: false,
          supportsSteering: false,
          isInstalled: async () => true,
          isAuthenticated: async () => true,
          getAuthStatus: async () => ({
            installed: true,
            authenticated: true,
            enabled: true,
          }),
          startSession,
          getAvailableModels: async () => [],
        };

        const supervisorWithProvider = new Supervisor({
          provider,
          idleTimeoutMs: 100,
        });

        const started = await supervisorWithProvider.startSession("/tmp/test", {
          text: "start",
        });
        if (!("id" in started)) {
          throw new Error("expected process");
        }

        await vi.advanceTimersByTimeAsync(0);
        expect(started.state.type).toBe("idle");

        // On Claude this exact call defers and waits the verified-idle quiet
        // window (see "promotes patient deferred messages after verified
        // quiet"). Codex has no quiet window, and with no subagent running
        // nothing retains the session, so the patient tag is downgraded to a
        // plain deferred turn that promotes immediately — no timers advanced.
        const result = started.deferMessage(
          {
            text: "patient follow-up",
            tempId: "temp-patient-codex",
            metadata: { deliveryIntent: "patient" },
          },
          { promoteIfReady: true },
        );
        expect(result).toMatchObject({
          success: true,
          deferred: false,
          promoted: true,
        });
        expect(started.hasPatientDeferredMessages()).toBe(false);
        expect(started.getDeferredQueueSummary()).toEqual([]);
        expect(started.queueDepth).toBe(1);
        expect(started.state.type).toBe("in-turn");

        const abortPromise = supervisorWithProvider.abortProcess(started.id);
        await vi.advanceTimersByTimeAsync(5000);
        await expect(abortPromise).resolves.toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("never sweeps while there is no patient maintenance work", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-05-06T00:00:00.000Z"));

      try {
        const supervisorWithoutHeartbeat = new Supervisor({
          provider: controlledProvider({
            startSession: async () => ({}) as never,
          }),
        });

        await vi.advanceTimersByTimeAsync(10 * 60_000);

        const metrics =
          supervisorWithoutHeartbeat.getMaintenanceScheduleMetrics();
        expect(metrics.sweeps).toBe(0);
        expect(metrics.armedAtMs).toBeNull();
        await supervisorWithoutHeartbeat.stopBackgroundTasks();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("active liveness probes", () => {
    it("probes provider status for long-silent active sessions", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-05-06T00:00:00.000Z"));
      let aborted = false;
      const probeLiveness = vi.fn(async () => ({
        status: "active" as const,
        source: "test:probe",
        checkedAt: new Date(),
      }));

      try {
        const realSdk: Pick<AgentProvider, "startSession"> = {
          startSession: async () => {
            async function* iterator() {
              yield {
                type: "system",
                subtype: "init",
                session_id: "liveness-probe-session",
              };

              while (!aborted) {
                await new Promise((resolve) => setTimeout(resolve, 10));
              }
            }

            return {
              iterator: iterator(),
              queue: new MessageQueue(),
              abort: () => {
                aborted = true;
              },
              isProcessAlive: () => !aborted,
              probeLiveness,
            };
          },
        };

        const supervisorWithProbe = new Supervisor({
          provider: controlledProvider(realSdk),
          idleTimeoutMs: 100,
        });

        const started = await supervisorWithProbe.startSession("/tmp/test", {
          text: "start",
        });
        if (!("id" in started)) {
          throw new Error("expected process");
        }

        expect(probeLiveness).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 30 * 1000);
        await vi.waitFor(() => {
          expect(probeLiveness).toHaveBeenCalledTimes(1);
        });
        expect(started.lastLivenessProbe).toMatchObject({
          status: "active",
          source: "test:probe",
        });
        expect(started.getLivenessSnapshot().derivedStatus).toBe(
          "verified-waiting-provider",
        );

        const abortPromise = supervisorWithProbe.abortProcess(started.id);
        await vi.advanceTimersByTimeAsync(5000);
        await expect(abortPromise).resolves.toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("session events, teardown and leases", () => {
    it("retains its public id when native init follows the startup wait", async () => {
      vi.useFakeTimers();
      try {
        const controller = createControllableIterator();
        const eventBus = new EventBus();
        const events: BusEvent[] = [];
        eventBus.subscribe((event) => events.push(event));
        const sessionMetadataService = {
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
        } as unknown as ConstructorParameters<
          typeof Supervisor
        >[0]["sessionMetadataService"];

        const realSdk: Pick<AgentProvider, "startSession"> = {
          startSession: async () => ({
            iterator: controller.iterator,
            queue: new MessageQueue(),
            abort: () => controller.finish(),
          }),
        };
        const supervisorWithBus = new Supervisor({
          provider: controlledProvider(realSdk),
          idleTimeoutMs: 10 * 60_000,
          eventBus,
          sessionMetadataService,
        });

        const starting = supervisorWithBus.startSession("/tmp/test", {
          text: "Start after a slow init",
        });
        await vi.advanceTimersByTimeAsync(5000);
        const process = await starting;
        assertStartedProcess(process);
        const provisionalSessionId = process.sessionId;

        expect(provisionalSessionId).not.toBe("canonical-session");
        expect(
          events.find(
            (event) =>
              event.type === "session-created" &&
              event.session.id === provisionalSessionId,
          ),
        ).toBeDefined();

        controller.push({
          type: "system",
          subtype: "init",
          session_id: "canonical-session",
        });
        await vi.advanceTimersByTimeAsync(0);

        expect(process.sessionId).toBe(provisionalSessionId);
        expect(await process.waitForProviderSessionId()).toBe(
          "canonical-session",
        );
        expect(
          supervisorWithBus.getProcessForSession(provisionalSessionId),
        ).toBe(process);
        expect(
          supervisorWithBus.getProcessForSession("canonical-session"),
        ).toBeUndefined();
        expect(
          events.filter(
            (event) => (event.type as string) === "session-id-remapped",
          ),
        ).toEqual([]);

        controller.finish();
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("emits timed session-updated reconciliation from onSessionSummary", async () => {
      vi.useFakeTimers();
      try {
        const eventBus = new EventBus();
        const events: BusEvent[] = [];
        eventBus.subscribe((event) => events.push(event));

        const realSdk: Pick<AgentProvider, "startSession"> = {
          startSession: async () => {
            async function* iterator() {
              yield {
                type: "system",
                subtype: "init",
                session_id: "reconcile-session-1",
              };
            }
            return {
              iterator: iterator(),
              queue: new MessageQueue(),
              abort: () => {},
            };
          },
        };

        const onSessionSummary = vi.fn(
          async (
            sessionId: string,
            projectId: SessionSummary["projectId"],
          ): Promise<SessionSummary | null> => ({
            id: sessionId,
            projectId,
            title: "Reconciled title",
            fullTitle: "Reconciled title",
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(1000).toISOString(),
            messageCount: 1,
            ownership: { owner: "self", processId: "test-proc" },
            provider: "claude",
          }),
        );

        const supervisorWithBus = new Supervisor({
          provider: controlledProvider(realSdk),
          idleTimeoutMs: 100,
          eventBus,
          onSessionSummary,
        });

        const process = await supervisorWithBus.startSession("/tmp/test", {
          text: "Seed title",
        });
        assertStartedProcess(process);

        // Allow init event and first reconciliation window.
        await vi.advanceTimersByTimeAsync(20);
        await vi.advanceTimersByTimeAsync(1100);

        expect(onSessionSummary).toHaveBeenCalled();

        const updated = events.find(
          (event): event is Extract<BusEvent, { type: "session-updated" }> =>
            event.type === "session-updated" &&
            event.sessionId === process.sessionId,
        );
        expect(updated).toBeDefined();
        expect(updated?.title).toBe("Reconciled title");
        expect(updated?.messageCount).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps an idle owner registered until provider abort is verified", async () => {
      vi.useFakeTimers();
      try {
        let providerAlive = true;
        let releaseAbort: (() => void) | undefined;
        const abortGate = new Promise<void>((resolve) => {
          releaseAbort = resolve;
        });
        const queue = new MessageQueue();
        async function* iterator() {
          yield {
            type: "system" as const,
            subtype: "init" as const,
            session_id: "idle-alive-session-1",
          };
          for await (const sdkMessage of queue) {
            void sdkMessage;
            if (!providerAlive) return;
            yield {
              type: "result" as const,
              session_id: "idle-alive-session-1",
            };
          }
        }
        const startSession = vi.fn(async () => ({
          iterator: iterator(),
          queue,
          abort: async () => {
            await abortGate;
            providerAlive = false;
            queue.push({ text: "__abort__" });
          },
          isProcessAlive: () => providerAlive,
        }));
        const eventBus = new EventBus();
        const events: BusEvent[] = [];
        eventBus.subscribe((event) => {
          events.push(event);
        });
        const supervisorWithAliveProcess = new Supervisor({
          provider: controlledProvider({ startSession }),
          idleTimeoutMs: 100,
          eventBus,
        });

        const process = await supervisorWithAliveProcess.startSession(
          "/tmp/test",
          {
            text: "Keep this session alive",
          },
        );
        assertStartedProcess(process);
        await vi.waitFor(() => {
          expect(process.state.type).toBe("idle");
        });

        await vi.advanceTimersByTimeAsync(100);

        expect(process.hasUnverifiedProviderOwnership).toBe(true);
        expect(
          supervisorWithAliveProcess.getProcessForSession(process.sessionId),
        ).toBe(process);
        expect(
          events.some(
            (event) =>
              event.type === "session-status-changed" &&
              event.sessionId === process.sessionId &&
              event.ownership.owner === "none",
          ),
        ).toBe(false);
        await expect(
          supervisorWithAliveProcess.reactivateSession(
            "/tmp/test",
            process.sessionId,
          ),
        ).rejects.toThrow(
          /prior provider teardown is in progress or unverified/,
        );
        expect(startSession).toHaveBeenCalledOnce();

        releaseAbort?.();
        await vi.advanceTimersByTimeAsync(0);

        expect(
          supervisorWithAliveProcess.getProcessForSession(process.sessionId),
        ).toBeUndefined();
        const abortedIndex = events.findIndex(
          (event) =>
            event.type === "session-aborted" &&
            event.sessionId === process.sessionId,
        );
        const releasedIndex = events.findIndex(
          (event) =>
            event.type === "session-status-changed" &&
            event.sessionId === process.sessionId &&
            event.ownership.owner === "none",
        );
        expect(abortedIndex).toBeGreaterThanOrEqual(0);
        expect(releasedIndex).toBeGreaterThan(abortedIndex);
      } finally {
        vi.useRealTimers();
      }
    });

    it("retains a failed idle teardown until an explicit abort retry", async () => {
      vi.useFakeTimers();
      const errorLog = vi
        .spyOn(getLogger(), "error")
        .mockImplementation(() => undefined);
      try {
        let providerAlive = true;
        const queue = new MessageQueue();
        async function* iterator() {
          yield {
            type: "system" as const,
            subtype: "init" as const,
            session_id: "idle-failed-abort-session",
          };
          for await (const sdkMessage of queue) {
            void sdkMessage;
            if (!providerAlive) return;
            yield {
              type: "result" as const,
              session_id: "idle-failed-abort-session",
            };
          }
        }
        const abort = vi
          .fn<() => Promise<void>>()
          .mockRejectedValueOnce(new Error("provider refused shutdown"))
          .mockImplementationOnce(async () => {
            providerAlive = false;
            queue.push({ text: "__abort__" });
          });
        const startSession = vi.fn(async () => ({
          iterator: iterator(),
          queue,
          abort,
          isProcessAlive: () => providerAlive,
        }));
        const eventBus = new EventBus();
        const events: BusEvent[] = [];
        eventBus.subscribe((event) => {
          events.push(event);
        });
        const supervisorWithFailedAbort = new Supervisor({
          provider: controlledProvider({ startSession }),
          idleTimeoutMs: 100,
          eventBus,
        });

        const process = await supervisorWithFailedAbort.startSession(
          "/tmp/test",
          {
            text: "Retain this failed owner",
          },
        );
        assertStartedProcess(process);
        await vi.waitFor(() => {
          expect(process.state.type).toBe("idle");
        });
        await vi.advanceTimersByTimeAsync(100);
        await vi.advanceTimersByTimeAsync(0);

        expect(abort).toHaveBeenCalledOnce();
        expect(process.hasUnverifiedProviderOwnership).toBe(true);
        expect(process.state).toMatchObject({
          type: "terminated",
          reason: "idle reap provider teardown failed",
        });
        expect(
          supervisorWithFailedAbort.getProcessForSession(process.sessionId),
        ).toBe(process);
        expect(
          events.some(
            (event) =>
              event.type === "session-status-changed" &&
              event.sessionId === process.sessionId &&
              event.ownership.owner === "none",
          ),
        ).toBe(false);
        await expect(
          supervisorWithFailedAbort.reactivateSession(
            "/tmp/test",
            process.sessionId,
          ),
        ).rejects.toThrow(
          /prior provider teardown is in progress or unverified/,
        );
        expect(startSession).toHaveBeenCalledOnce();

        await expect(
          supervisorWithFailedAbort.abortProcessWithVerification(process.id),
        ).resolves.toMatchObject({
          processId: process.id,
          verifiedStopped: true,
          verification: "provider",
        });

        expect(abort).toHaveBeenCalledTimes(2);
        expect(
          supervisorWithFailedAbort.getProcessForSession(process.sessionId),
        ).toBeUndefined();
        expect(
          events.filter(
            (event) =>
              event.type === "session-status-changed" &&
              event.sessionId === process.sessionId &&
              event.ownership.owner === "none",
          ),
        ).toHaveLength(1);
        expect(errorLog).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "lifecycle_teardown_failed",
            sessionId: process.sessionId,
            reason: "idle reap provider teardown failed",
            errorMessage: "provider refused shutdown",
          }),
          `Provider teardown remains unverified: ${process.sessionId}`,
        );
      } finally {
        errorLog.mockRestore();
        vi.useRealTimers();
      }
    });

    it("does not run prompt-cache keepalive without a viewer lease", async () => {
      vi.useFakeTimers();
      try {
        let aborted = false;
        let resolveAbort!: () => void;
        const abortSignal = new Promise<void>((resolve) => {
          resolveAbort = resolve;
        });
        const refreshPromptCache = vi.fn(async () => ({
          mode: "no-context-pollution-nudge" as const,
          refreshed: true,
        }));
        const provider: AgentProvider = {
          name: "claude",
          displayName: "Claude",
          supportsPermissionMode: true,
          supportsThinkingToggle: true,
          supportsSlashCommands: true,
          supportsSteering: true,
          promptCacheKeepalive: {
            supportsNoContextPollutionNudge: true,
            defaultMode: "auto",
            defaultInactivityMinutes: 1,
          },
          isInstalled: async () => true,
          isAuthenticated: async () => true,
          getAuthStatus: async () => ({
            installed: true,
            authenticated: true,
            enabled: true,
          }),
          getAvailableModels: async () => [],
          startSession: async () => {
            async function* iterator() {
              yield {
                type: "system",
                subtype: "init",
                session_id: "keepalive-no-viewer-session",
              };
              yield {
                type: "result",
                session_id: "keepalive-no-viewer-session",
              };
              await abortSignal;
            }

            return {
              iterator: iterator(),
              queue: new MessageQueue(),
              abort: () => {
                aborted = true;
                resolveAbort();
              },
              isProcessAlive: () => !aborted,
              refreshPromptCache,
            };
          },
        };
        const supervisorWithProvider = new Supervisor({
          provider,
          idleTimeoutMs: 10 * 60 * 1000,
          getPromptCacheKeepaliveSettings: () => ({
            enabled: true,
            inactivityMinutes: 1,
          }),
        });

        const created = await supervisorWithProvider.reactivateSession(
          "/tmp/test",
          "keepalive-existing",
        );
        if ("queued" in created || "error" in created) {
          throw new Error("Expected process");
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(created.state.type).toBe("idle");

        await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

        expect(refreshPromptCache).not.toHaveBeenCalled();

        const abortPromise = supervisorWithProvider.abortProcess(created.id);
        await vi.advanceTimersByTimeAsync(5000);
        await expect(abortPromise).resolves.toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("runs prompt-cache keepalive only while a viewer lease is active", async () => {
      vi.useFakeTimers();
      try {
        let aborted = false;
        let resolveAbort!: () => void;
        const abortSignal = new Promise<void>((resolve) => {
          resolveAbort = resolve;
        });
        const refreshPromptCache = vi.fn(async () => ({
          mode: "no-context-pollution-nudge" as const,
          refreshed: true,
        }));
        const provider: AgentProvider = {
          name: "claude",
          displayName: "Claude",
          supportsPermissionMode: true,
          supportsThinkingToggle: true,
          supportsSlashCommands: true,
          supportsSteering: true,
          promptCacheKeepalive: {
            supportsNoContextPollutionNudge: true,
            defaultMode: "auto",
            defaultInactivityMinutes: 1,
          },
          isInstalled: async () => true,
          isAuthenticated: async () => true,
          getAuthStatus: async () => ({
            installed: true,
            authenticated: true,
            enabled: true,
          }),
          getAvailableModels: async () => [],
          startSession: async () => {
            async function* iterator() {
              yield {
                type: "system",
                subtype: "init",
                session_id: "keepalive-viewer-session",
              };
              yield {
                type: "result",
                session_id: "keepalive-viewer-session",
              };
              await abortSignal;
            }

            return {
              iterator: iterator(),
              queue: new MessageQueue(),
              abort: () => {
                aborted = true;
                resolveAbort();
              },
              isProcessAlive: () => !aborted,
              refreshPromptCache,
            };
          },
        };
        const supervisorWithProvider = new Supervisor({
          provider,
          idleTimeoutMs: 10 * 60 * 1000,
          getPromptCacheKeepaliveSettings: () => ({
            enabled: true,
            inactivityMinutes: 1,
          }),
        });

        const created = await supervisorWithProvider.reactivateSession(
          "/tmp/test",
          "keepalive-existing",
        );
        if ("queued" in created || "error" in created) {
          throw new Error("Expected process");
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(created.state.type).toBe("idle");
        const lastProviderMessageAt =
          created.getLivenessSnapshot().lastProviderMessageAt;

        const cleanup =
          supervisorWithProvider.registerPromptCacheKeepaliveViewer(created);
        await vi.advanceTimersByTimeAsync(60_000);

        expect(refreshPromptCache).toHaveBeenCalledTimes(1);
        expect(created.getLivenessSnapshot().lastProviderMessageAt).toBe(
          lastProviderMessageAt,
        );

        cleanup();
        await vi.advanceTimersByTimeAsync(2 * 60_000);

        expect(refreshPromptCache).toHaveBeenCalledTimes(1);

        const abortPromise = supervisorWithProvider.abortProcess(created.id);
        await vi.advanceTimersByTimeAsync(5000);
        await expect(abortPromise).resolves.toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not count idle owned sessions as interruptible restart work", async () => {
      vi.useFakeTimers();
      try {
        let aborted = false;

        const realSdk: Pick<AgentProvider, "startSession"> = {
          startSession: async () => {
            const queue = new MessageQueue();
            async function* iterator() {
              yield {
                type: "system",
                subtype: "init",
                session_id: "idle-owned-safe-restart-session",
              };
              await queue[Symbol.asyncIterator]().next();
              yield {
                type: "result",
                session_id: "idle-owned-safe-restart-session",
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
              isProcessAlive: () => !aborted,
            };
          },
        };

        const supervisorWithIdleProcess = new Supervisor({
          provider: controlledProvider(realSdk),
          idleTimeoutMs: 10 * 60 * 1000,
        });

        const process = await supervisorWithIdleProcess.startSession(
          "/tmp/test",
          {
            text: "finish and stay idle",
          },
        );
        if (!("id" in process)) {
          throw new Error("expected process");
        }

        await vi.advanceTimersByTimeAsync(0);

        expect(process.state.type).toBe("idle");
        expect(supervisorWithIdleProcess.getWorkerActivity()).toMatchObject({
          activeWorkers: 1,
          interruptibleSessionCount: 0,
          hasActiveWork: false,
        });

        const abortPromise = supervisorWithIdleProcess.abortProcess(process.id);
        await vi.advanceTimersByTimeAsync(5000);
        await expect(abortPromise).resolves.toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not count active reload-safe sessions as interruptible", async () => {
      vi.useFakeTimers();
      try {
        let aborted = false;
        const queue = new MessageQueue();

        const realSdk: Pick<AgentProvider, "startSession"> = {
          startSession: async () => {
            async function* iterator() {
              yield {
                type: "system",
                subtype: "init",
                session_id: "active-reload-safe-session",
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
              detachForServerReload: async () => {},
              isProcessAlive: () => !aborted,
            };
          },
        };

        const supervisorWithReloadSafeProcess = new Supervisor({
          provider: controlledProvider(realSdk),
        });
        const process = await supervisorWithReloadSafeProcess.startSession(
          "/tmp/test",
          { text: "keep running across reload" },
        );
        if (!("id" in process)) {
          throw new Error("expected process");
        }

        queue.drain();
        expect(process.state.type).toBe("in-turn");
        expect(
          supervisorWithReloadSafeProcess.getWorkerActivity(),
        ).toMatchObject({
          activeWorkers: 1,
          interruptibleSessionCount: 0,
          hasActiveWork: false,
        });

        queue.push({ text: "queued input must block detach" });
        expect(
          supervisorWithReloadSafeProcess.getWorkerActivity(),
        ).toMatchObject({
          activeWorkers: 1,
          interruptibleSessionCount: 1,
          queuedSessionMessageCount: 1,
          hasActiveWork: true,
        });
        queue.drain();

        const abortPromise = supervisorWithReloadSafeProcess.abortProcess(
          process.id,
        );
        await vi.advanceTimersByTimeAsync(5000);
        await expect(abortPromise).resolves.toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not terminate long-silent active sessions without liveness", async () => {
      vi.useFakeTimers();
      const warn = vi
        .spyOn(getLogger(), "warn")
        .mockImplementation(() => undefined);
      try {
        let aborted = false;
        let resolveAbort!: () => void;
        const abortSignal = new Promise<void>((resolve) => {
          resolveAbort = resolve;
        });

        const realSdk: Pick<AgentProvider, "startSession"> = {
          startSession: async () => {
            async function* iterator() {
              yield {
                type: "system",
                subtype: "init",
                session_id: "silent-unknown-liveness-session",
              };

              await abortSignal;
            }

            return {
              iterator: iterator(),
              queue: new MessageQueue(),
              abort: () => {
                aborted = true;
                resolveAbort();
              },
            };
          },
        };

        const supervisorWithUnknownLiveness = new Supervisor({
          provider: controlledProvider(realSdk),
          idleTimeoutMs: 100,
        });

        const process = await supervisorWithUnknownLiveness.startSession(
          "/tmp/test",
          {
            text: "Run quietly",
          },
        );
        assertStartedProcess(process);

        await vi.advanceTimersByTimeAsync(6 * 60 * 1000);

        expect(process.state.type).toBe("in-turn");
        expect(
          supervisorWithUnknownLiveness.getProcessForSession(process.sessionId),
        ).toBe(process);
        expect(aborted).toBe(false);

        const abortPromise = supervisorWithUnknownLiveness.abortProcess(
          process.id,
        );
        await vi.advanceTimersByTimeAsync(5000);
        await expect(abortPromise).resolves.toBe(true);
        expect(warn).toHaveBeenCalledTimes(2);
        expect(
          warn.mock.calls.map(
            ([fields]) => (fields as { event?: string }).event,
          ),
        ).toEqual([
          "stale_process_liveness_unknown",
          "stale_process_liveness_unknown",
        ]);
      } finally {
        warn.mockRestore();
        vi.useRealTimers();
      }
    });
  });
});
