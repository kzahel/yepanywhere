import { parseProjectBossSettings } from "../../src/routes/settings-parsers.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_PROJECT_QUEUE_QUIET_SECONDS,
  NEVER_IDLE_REAP_HOURS,
  parseGatewayServices,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import {
  PRINCIPAL_VARIABLE,
  type Principal,
  SUPERUSER,
} from "../../src/auth/principal.js";
import type { ProjectStoragePolicy } from "../../src/projects/projectStoragePolicy.js";
import { createSettingsRoutes } from "../../src/routes/settings.js";
import { reconcileGatewaySettings } from "../../src/services/gatewayServiceSettings.js";
import { gatewayTokenCounter } from "../../src/services/GatewayTokenCounter.js";
import type { PublicShareService } from "../../src/services/PublicShareService.js";
import type { HostAwakeService } from "../../src/services/host-awake/HostAwakeService.js";
import type { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import type { ServerSettings } from "../../src/services/server-settings.js";
import {
  DEFAULT_SERVER_SETTINGS,
  CommittedSettingsSaveError,
  MAX_CLAUDE_GATEWAY_START_COMMAND_LENGTH,
} from "../../src/services/ServerSettingsService.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

describe("Settings Routes", () => {
  let settings: ServerSettings;
  let mockServerSettingsService: ServerSettingsService;

  beforeEach(() => {
    settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectDirectoryStorage: "app-data",
      toolResultMediaPreservation: "on-demand",
      serviceWorkerEnabled: true,
      persistRemoteSessionsToDisk: false,
      clientLogCollectionRequested: false,
      approvalAuditLogEnabled: false,
      speechAudioRetention: DEFAULT_SERVER_SETTINGS.speechAudioRetention,
      publicSharesEnabled: false,
      hostProcessObservabilityEnabled: true,
      hostAwakeMode: "off",
      hostAwakeBatteryFloorPercent: 10,
      codexReasoningSummary: "auto",
      codexReloadSafeSessions: false,
      claudeGatewayDisableAgent: true,
      claudeGatewayDisablePlanMode: true,
      subagentMaxDepth: 1,
    };

    mockServerSettingsService = {
      getSettings: vi.fn(() => settings),
      getSetting: vi.fn(
        <K extends keyof ServerSettings>(key: K): ServerSettings[K] =>
          settings[key],
      ),
      updateSettings: vi.fn(async (updates: Partial<ServerSettings>) => {
        const merged = { ...settings, ...updates };
        // Mirror the real service: the services list and the legacy gateway
        // keys are reconciled before anything reads the result.
        const gateways = reconcileGatewaySettings(
          merged.gatewayServices ?? [],
          merged.defaultGatewayServiceId,
          {
            ...(merged.claudeGatewayUrl
              ? { claudeGatewayUrl: merged.claudeGatewayUrl }
              : {}),
            ...(merged.claudeGatewayStartCommand
              ? { claudeGatewayStartCommand: merged.claudeGatewayStartCommand }
              : {}),
          },
          {
            legacyUrlEdited: "claudeGatewayUrl" in updates,
            legacyCommandEdited: "claudeGatewayStartCommand" in updates,
          },
        );
        settings = {
          ...merged,
          gatewayServices: gateways.services,
          defaultGatewayServiceId: gateways.defaultServiceId,
          claudeGatewayUrl: gateways.claudeGatewayUrl,
          claudeGatewayStartCommand: gateways.claudeGatewayStartCommand,
        };
        return settings;
      }),
    } as unknown as ServerSettingsService;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("merges media gallery patches and invokes the runtime with committed settings", async () => {
    const onMediaGallerySettingsChanged = vi.fn((gallery) => {
      expect(settings.mediaGallery).toEqual(gallery);
    });
    const routes = createSettingsRoutes({
      serverSettingsService: mockServerSettingsService,
      onMediaGallerySettingsChanged,
    });
    const put = (mediaGallery: unknown) =>
      routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaGallery }),
      });
    expect((await put({ enabled: true })).status).toBe(200);
    expect(onMediaGallerySettingsChanged).toHaveBeenLastCalledWith({
      enabled: true,
      backfill: "off",
      recentDays: 14,
      videoThumbnails: false,
    });
    const response = await put({
      backfill: "recent",
      recentDays: 1,
      videoThumbnails: true,
    });
    expect(response.status).toBe(200);
    const gallery = {
      enabled: true,
      backfill: "recent",
      recentDays: 1,
      videoThumbnails: true,
    };
    expect(await response.json()).toMatchObject({
      settings: { mediaGallery: gallery },
    });
    expect(onMediaGallerySettingsChanged).toHaveBeenLastCalledWith(gallery);
    expect(onMediaGallerySettingsChanged).toHaveBeenCalledTimes(2);
  });

  it("keeps boss choices that another save changed meanwhile", async () => {
    const routes = createSettingsRoutes({
      serverSettingsService: mockServerSettingsService,
    });
    const put = async (projectBoss: unknown) => {
      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectBoss }),
      });
      expect(response.status).toBe(200);
    };
    await put({ enabled: true, prompts: { joined: "Look" } });
    await put({ workers: { provider: "codex" } });
    await put({ launch: { provider: "claude" } });
    await put({ promptAddition: "Be brief." });
    await put({ messagePrefix: "" });
    await put({ prompts: null });
    const others = {
      enabled: true,
      workers: { provider: "codex" },
      launch: { provider: "claude" },
      promptAddition: "Be brief.",
    };
    // Empty is a choice of its own, not the default.
    expect(settings.projectBoss).toEqual({ ...others, messagePrefix: "" });
    await put({ messagePrefix: " For\nJo: " });
    expect(settings.projectBoss).toEqual({
      ...others,
      messagePrefix: "For Jo:",
    });
    await put({ messagePrefix: null });
    expect(settings.projectBoss).toEqual(others);
    await put({ promptAddition: "" });
    expect(settings.projectBoss).not.toHaveProperty("promptAddition");
  });

  it("keeps a boss's waits, where null is never and the default is not stored", async () => {
    const routes = createSettingsRoutes({
      serverSettingsService: mockServerSettingsService,
    });
    const put = async (projectBoss: unknown) =>
      (
        await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectBoss }),
        })
      ).status;
    const waits = () => {
      const { askAfterMinutes, newsAfterMinutes } = settings.projectBoss ?? {};
      return [askAfterMinutes, newsAfterMinutes];
    };
    expect(await put({ askAfterMinutes: 0 })).toBe(200);
    expect(await put({ newsAfterMinutes: null })).toBe(200);
    expect(waits()).toEqual([0, null]);
    await put({ askAfterMinutes: 5, newsAfterMinutes: 1440 });
    expect(waits()).toEqual([undefined, 1440]);
    for (const wrong of [-1, 1.5, 1441, "5"])
      expect(await put({ newsAfterMinutes: wrong })).toBe(400);
    expect(waits()).toEqual([undefined, 1440]);
  });

  it("rejects malformed media gallery patches without committing or notifying the runtime", async () => {
    const onMediaGallerySettingsChanged = vi.fn();
    const routes = createSettingsRoutes({
      serverSettingsService: mockServerSettingsService,
      onMediaGallerySettingsChanged,
    });
    for (const mediaGallery of [
      null,
      [],
      true,
      { extra: true },
      { enabled: "true" },
      { backfill: "all" },
      { recentDays: 0 },
      { recentDays: 91 },
      { recentDays: 1.5 },
      { recentDays: "14" },
      { videoThumbnails: "yes" },
    ]) {
      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaGallery }),
      });
      expect(response.status, JSON.stringify(mediaGallery)).toBe(400);
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining("mediaGallery"),
      });
    }
    expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    expect(onMediaGallerySettingsChanged).not.toHaveBeenCalled();
  });

  it("applies committed file access and completes a storage transition before reporting durability failure", async () => {
    const onFileAccessChanged = vi.fn();
    const completed = vi.fn();
    const failure = new Error("disk I/O failure");
    vi.mocked(mockServerSettingsService.updateSettings).mockImplementation(
      async (updates) => {
        settings = { ...settings, ...updates };
        throw new CommittedSettingsSaveError(settings, failure);
      },
    );
    const routes = createSettingsRoutes({
      serverSettingsService: mockServerSettingsService,
      onFileAccessChanged,
      projectStoragePolicy: {
        transitionMode: async (
          _mode: unknown,
          commit: () => Promise<ServerSettings>,
        ) => {
          const result = await commit();
          completed();
          return result;
        },
      } as unknown as ProjectStoragePolicy,
    });
    routes.onError((error, c) => c.json({ error: error.message }, 500));
    const fileAccess = {
      projects: true,
      uploads: true,
      temp: true,
      home: false,
      custom: ["C:\\tmp"],
    };
    const response = await routes.request("/", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileAccess, projectDirectoryStorage: "project" }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Settings were saved, but crash durability could not be confirmed",
    });
    expect(onFileAccessChanged).toHaveBeenCalledWith(fileAccess);
    expect(completed).toHaveBeenCalledTimes(1);
  });

  describe("PUT /", () => {
    it("saves qualified launch steering modes and rejects unsupported writes atomically", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      for (const steeringModes of [
        { codex: "immediate" },
        { codex: "gentle" },
        {},
      ]) {
        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ steeringModes }),
        });
        expect(response.status).toBe(200);
        expect((await response.json()).settings.steeringModes).toEqual(
          steeringModes,
        );
      }
      vi.mocked(mockServerSettingsService.updateSettings).mockClear();
      for (const steeringModes of [
        { codex: "now" },
        { pi: "immediate" },
        { claude: "gentle" },
        [],
        null,
      ]) {
        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ steeringModes, wakeTurnsEnabled: true }),
        });
        expect(response.status).toBe(400);
      }
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("saves or disables the readiness executable and notifies after saving", async () => {
      const changed = vi.fn(() =>
        expect(settings.projectQueueReadinessCheck).toEqual(command),
      );
      let command: ServerSettings["projectQueueReadinessCheck"] = {
        executable: "/usr/bin/agentctl",
        args: ["others", "--text"],
      };
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        onProjectQueueReadinessChanged: changed,
      });
      for (const next of [command, null]) {
        command = next;
        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectQueueReadinessCheck: command }),
        });
        expect(response.status).toBe(200);
        expect(
          (await response.json()).settings.projectQueueReadinessCheck,
        ).toEqual(command);
      }
      expect(changed).toHaveBeenCalledTimes(2);
    });

    it.each([
      "agentctl others",
      {},
      { executable: "", args: [] },
      { executable: "agentctl", args: "others" },
      { executable: "agentctl", args: [42] },
      { executable: "agentctl", args: ["bad\0arg"] },
      { executable: "agentctl", args: Array(129).fill("x") },
    ])("rejects malformed readiness config: %j", async (command) => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectQueueReadinessCheck: command }),
      });
      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("bounds readiness arguments by UTF-8 bytes", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectQueueReadinessCheck: {
            executable: "agentctl",
            args: ["é".repeat(8193)],
          },
        }),
      });
      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("persists the default-off session wake gate", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wakeTurnsEnabled: true }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        wakeTurnsEnabled: true,
      });
    });

    it.each([null, 0, 1, 4])(
      "persists valid subagent nesting depth %p",
      async (subagentMaxDepth) => {
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        });

        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ subagentMaxDepth }),
        });

        expect(response.status).toBe(200);
        expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
          subagentMaxDepth,
        });
      },
    );

    it.each([-1, 5, 1.5, "1"])(
      "rejects invalid subagent nesting depth %p",
      async (subagentMaxDepth) => {
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        });

        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ subagentMaxDepth }),
        });

        expect(response.status).toBe(400);
        expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
      },
    );

    it("returns the effective idle-reap grace before it is persisted", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        getIdleReapHours: () => 7.5,
      });

      const response = await routes.request("/");

      expect(response.status).toBe(200);
      expect((await response.json()).settings.idleReapHours).toBe(7.5);
    });

    it("persists fractional idle-reap hours and applies them live", async () => {
      const onIdleReapHoursChanged = vi.fn();
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        getIdleReapHours: () => settings.idleReapHours ?? 24,
        onIdleReapHoursChanged,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idleReapHours: 2.5 }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        idleReapHours: 2.5,
      });
      expect(onIdleReapHoursChanged).toHaveBeenCalledWith(2.5);
      expect((await response.json()).settings.idleReapHours).toBe(2.5);
    });

    it("normalizes negative idle-reap input to the Never notch", async () => {
      const onIdleReapHoursChanged = vi.fn();
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        onIdleReapHoursChanged,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idleReapHours: -12 }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        idleReapHours: NEVER_IDLE_REAP_HOURS,
      });
      expect(onIdleReapHoursChanged).toHaveBeenCalledWith(
        NEVER_IDLE_REAP_HOURS,
      );
    });

    it.each([73, "24", null])(
      "rejects invalid idle-reap input %p",
      async (idleReapHours) => {
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        });
        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idleReapHours }),
        });

        expect(response.status).toBe(400);
        expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
      },
    );

    it("updates the two independent storage policies", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectDirectoryStorage: "project",
          toolResultMediaPreservation: "preserve",
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          projectDirectoryStorage: "project",
          toolResultMediaPreservation: "preserve",
        }),
      );
    });

    it("prepares project storage before persisting its new mode", async () => {
      const events: string[] = [];
      mockServerSettingsService.updateSettings = vi.fn(
        async (updates: Partial<ServerSettings>) => {
          events.push(`persist:${updates.projectDirectoryStorage}`);
          settings = { ...settings, ...updates };
          return settings;
        },
      );
      const projectStoragePolicy = {
        transitionMode: vi.fn(
          async <T>(targetMode: string, commit: () => Promise<T>) => {
            events.push(`prepare:${targetMode}`);
            const result = await commit();
            events.push(`committed:${targetMode}`);
            return result;
          },
        ),
      } as unknown as ProjectStoragePolicy;
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        projectStoragePolicy,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectDirectoryStorage: "project" }),
      });

      expect(response.status).toBe(200);
      expect(events).toEqual([
        "prepare:project",
        "persist:project",
        "committed:project",
      ]);
    });

    it("serializes an explicit switch back despite a stale pre-queue mode", async () => {
      const firstTransitionStarted = deferred();
      const releaseFirstTransition = deferred();
      let transitionTail = Promise.resolve();
      const projectStoragePolicy = {
        transitionMode: vi.fn(
          <T>(targetMode: string, commit: () => Promise<T>): Promise<T> => {
            const operation = transitionTail.then(async () => {
              if (targetMode === "project") {
                firstTransitionStarted.resolve();
                await releaseFirstTransition.promise;
              }
              return commit();
            });
            transitionTail = operation.then(
              () => undefined,
              () => undefined,
            );
            return operation;
          },
        ),
      } as unknown as ProjectStoragePolicy;
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        projectStoragePolicy,
      });

      const switchToProject = routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectDirectoryStorage: "project" }),
      });
      await firstTransitionStarted.promise;
      const switchBack = routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectDirectoryStorage: "app-data" }),
      });
      releaseFirstTransition.resolve();

      const responses = await Promise.all([switchToProject, switchBack]);
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      expect(projectStoragePolicy.transitionMode).toHaveBeenCalledTimes(2);
      expect(projectStoragePolicy.transitionMode).toHaveBeenNthCalledWith(
        1,
        "project",
        expect.any(Function),
      );
      expect(projectStoragePolicy.transitionMode).toHaveBeenNthCalledWith(
        2,
        "app-data",
        expect.any(Function),
      );
      expect(settings.projectDirectoryStorage).toBe("app-data");
    });

    it.each([
      { projectDirectoryStorage: "both" },
      { toolResultMediaPreservation: "cache" },
    ])("rejects invalid storage settings %j", async (body) => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });
    it.each(["auto", "concise", "detailed", "none"] as const)(
      "persists the %s Codex reasoning-summary mode",
      async (codexReasoningSummary) => {
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        });

        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ codexReasoningSummary }),
        });

        expect(response.status).toBe(200);
        expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
          codexReasoningSummary,
        });
      },
    );

    it.each(["short", "off", "", null, true])(
      "rejects invalid Codex reasoning-summary mode %j",
      async (codexReasoningSummary) => {
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        });

        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ codexReasoningSummary }),
        });

        expect(response.status).toBe(400);
        expect((await response.json()).error).toContain(
          "codexReasoningSummary",
        );
        expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
      },
    );

    it.each(["provider-default", "disabled", "enabled"] as const)(
      "persists the %s Codex plan-tool mode",
      async (codexPlanToolMode) => {
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        });

        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ codexPlanToolMode }),
        });

        expect(response.status).toBe(200);
        expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
          codexPlanToolMode,
        });
      },
    );

    it("clears the Codex plan-tool mode to its startup fallback", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ codexPlanToolMode: null }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        codexPlanToolMode: undefined,
      });
    });

    it.each(["sometimes", "", true, 1])(
      "rejects invalid Codex plan-tool mode %j",
      async (codexPlanToolMode) => {
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        });

        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ codexPlanToolMode }),
        });

        expect(response.status).toBe(400);
        expect((await response.json()).error).toContain("codexPlanToolMode");
        expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
      },
    );

    it("persists the reload-safe Codex opt-in", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ codexReloadSafeSessions: true }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        codexReloadSafeSessions: true,
      });
    });

    it("rejects a non-boolean reload-safe Codex setting", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ codexReloadSafeSessions: "yes" }),
      });

      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain(
        "codexReloadSafeSessions",
      );
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it.each(["off", "before", "after"] as const)(
      "persists the %s turn-timestamp placement",
      async (turnTimestamps) => {
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        });

        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ turnTimestamps }),
        });

        expect(response.status).toBe(200);
        expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
          turnTimestamps,
        });
      },
    );

    it.each(["sometimes", "", null, true, { placement: "before" }])(
      "rejects invalid turn-timestamp placement %j",
      async (turnTimestamps) => {
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        });

        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ turnTimestamps }),
        });

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error: "turnTimestamps must be one of: off, before, after",
        });
        expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
      },
    );

    it("persists a host process observability opt-out", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostProcessObservabilityEnabled: false }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        hostProcessObservabilityEnabled: false,
      });
    });

    it("rejects a non-boolean host process observability setting", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostProcessObservabilityEnabled: "yes" }),
      });

      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain(
        "hostProcessObservabilityEnabled",
      );
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it.each([
      [{ hostAwakeMode: "always" }, "hostAwakeMode"],
      [{ hostAwakeBatteryFloorPercent: 10.5 }, "hostAwakeBatteryFloorPercent"],
      [{ hostAwakeBatteryFloorPercent: 0 }, "hostAwakeBatteryFloorPercent"],
    ])("rejects invalid host-awake settings %j", async (body, errorField) => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        hostAwakeService: {} as HostAwakeService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain(errorField);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("does not persist an unsupported host-awake enable request", async () => {
      const status = {
        requestedMode: "off" as const,
        state: "unsupported" as const,
        platform: "linux",
        support: {
          idleSleepPrevention: false,
          batteryFloor: false,
          closedLidOnExternalPower: false,
        },
        hasInternalBattery: "unknown" as const,
        batteryFloorPercent: 10,
        reason: "Host-awake control is unavailable on this server",
      };
      const hostAwakeService = {
        checkSupport: vi.fn(async () => ({ ok: false, status })),
      } as unknown as HostAwakeService;
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        hostAwakeService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostAwakeMode: "idle" }),
      });

      expect(response.status).toBe(409);
      expect((await response.json()).status).toEqual(status);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("persists and applies a supported host-awake request live", async () => {
      const activeStatus = {
        requestedMode: "idle" as const,
        state: "active" as const,
        platform: "darwin",
        support: {
          idleSleepPrevention: true,
          batteryFloor: true,
          closedLidOnExternalPower: false,
        },
        hasInternalBattery: true,
        powerSource: "external" as const,
        batteryPercent: 80,
        powerObservedAt: 123,
        batteryFloorPercent: 15,
      };
      const hostAwakeService = {
        checkSupport: vi.fn(async () => ({
          ok: true,
          status: { ...activeStatus, requestedMode: "off", state: "disabled" },
        })),
        apply: vi.fn(async () => activeStatus),
      } as unknown as HostAwakeService;
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        hostAwakeService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostAwakeMode: "idle",
          hostAwakeBatteryFloorPercent: 15,
        }),
      });

      expect(response.status).toBe(200);
      expect(hostAwakeService.apply).toHaveBeenCalledWith("idle", 15);
      expect((await response.json()).hostAwakeStatus).toEqual(activeStatus);
    });

    it("accepts and normalizes a host identity marker", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostIdentity: { icon: " ❤️ " } }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        hostIdentity: { icon: "❤️" },
      });
    });

    it("clears a host identity marker", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostIdentity: null }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        hostIdentity: undefined,
      });
    });

    it("rejects invalid host identity markers", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostIdentity: { icon: "💻❤️" } }),
      });

      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("accepts clearing globalInstructions with null", async () => {
      settings = {
        ...settings,
        globalInstructions: "Existing instructions",
      };

      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          globalInstructions: null,
        }),
      });

      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json.settings.globalInstructions).toBeUndefined();
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        globalInstructions: undefined,
      });
    });

    it("accepts agent context hint settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentContextHints: { latexMathRendering: true },
        }),
      });

      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json.settings.agentContextHints).toEqual({
        latexMathRendering: true,
      });
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        agentContextHints: { latexMathRendering: true },
      });
    });

    it("rejects invalid agent context hint settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentContextHints: { latexMathRendering: "yes" },
        }),
      });

      expect(response.status).toBe(400);
      const json = await response.json();
      expect(json.error).toBe("Invalid agentContextHints setting");
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("accepts and normalizes valid aliases in chromeOsHosts setting", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chromeOsHosts: ["  chromeroot  ", "lab-book", "", " "],
        }),
      });

      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json.settings.chromeOsHosts).toEqual(["chromeroot", "lab-book"]);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        chromeOsHosts: ["chromeroot", "lab-book"],
      });
    });

    it("rejects invalid aliases in chromeOsHosts setting", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chromeOsHosts: ["chromeroot", "-oProxyCommand=touch_/tmp/pwned"],
        }),
      });

      expect(response.status).toBe(400);
      const json = await response.json();
      expect(json.error).toContain("Invalid ChromeOS host alias");
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("accepts lifecycle webhook settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lifecycleWebhooksEnabled: true,
          lifecycleWebhookUrl: "https://example.com/hook",
          lifecycleWebhookToken: "secret",
          lifecycleWebhookDryRun: false,
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        lifecycleWebhooksEnabled: true,
        lifecycleWebhookUrl: "https://example.com/hook",
        lifecycleWebhookToken: "secret",
        lifecycleWebhookDryRun: false,
      });
    });

    it("accepts server-requested client log collection", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientLogCollectionRequested: true,
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        clientLogCollectionRequested: true,
      });
    });

    it("accepts approval audit log settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          approvalAuditLogEnabled: true,
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        approvalAuditLogEnabled: true,
      });
    });

    it("only accepts boolean provider host rollover settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      const update = (providerHostAutoRollover: unknown) =>
        routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ providerHostAutoRollover }),
        });
      expect((await update("false")).status).toBe(400);
      expect((await update(true)).status).toBe(200);
      expect(settings.providerHostAutoRollover).toBe(true);
    });

    it("accepts the experimental live worktree monitoring gate", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ liveWorktreeMonitoringEnabled: true }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        liveWorktreeMonitoringEnabled: true,
      });
    });

    it("rejects a non-boolean live worktree monitoring gate", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ liveWorktreeMonitoringEnabled: "yes" }),
      });

      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("accepts the source-review opt-in and bounded response turns", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceReviewSubmissionsEnabled: true,
          sourceReviewResponseTurns: 16,
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        sourceReviewSubmissionsEnabled: true,
        sourceReviewResponseTurns: 16,
      });
    });

    it.each([
      { sourceReviewSubmissionsEnabled: "yes" },
      { sourceReviewResponseTurns: 0 },
      { sourceReviewResponseTurns: 33 },
      { sourceReviewResponseTurns: 1.5 },
    ])("rejects invalid source-review settings %j", async (body) => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("accepts Project Queue quiet-window settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectQueueQuietSeconds: 45,
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        projectQueueQuietSeconds: 45,
      });
    });

    it("rejects out-of-range Project Queue quiet-window settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectQueueQuietSeconds: MAX_PROJECT_QUEUE_QUIET_SECONDS + 1,
        }),
      });

      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("accepts Grok Build XAI_API_KEY opt-in setting", async () => {
      const onGrokBuildUseXaiApiKeyChanged = vi.fn();
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        onGrokBuildUseXaiApiKeyChanged,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grokBuildUseXaiApiKey: true,
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        grokBuildUseXaiApiKey: true,
      });
      expect(onGrokBuildUseXaiApiKeyChanged).toHaveBeenCalledWith(true);
    });

    it("normalizes and applies a Claude gateway URL live", async () => {
      const onClaudeGatewaySettingsChanged = vi.fn();
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        onClaudeGatewaySettingsChanged,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          claudeGatewayUrl: "  http://localhost:4141/  ",
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        claudeGatewayUrl: "http://localhost:4141",
      });
      expect(onClaudeGatewaySettingsChanged).toHaveBeenCalledWith({
        services: [
          expect.objectContaining({
            id: "default",
            url: "http://localhost:4141",
          }),
        ],
        defaultServiceId: "default",
        exportToProviderClis: false,
        effortDetection: true,
        disableAgent: true,
        disablePlanMode: true,
      });
    });

    it("persists and applies a Claude gateway start command live", async () => {
      settings = {
        ...settings,
        claudeGatewayUrl: "http://localhost:4141",
      };
      const onClaudeGatewaySettingsChanged = vi.fn();
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        onClaudeGatewaySettingsChanged,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          claudeGatewayStartCommand: "  HOST=localhost gateway start  ",
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        claudeGatewayStartCommand: "HOST=localhost gateway start",
      });
      expect(onClaudeGatewaySettingsChanged).toHaveBeenCalledWith({
        services: [
          expect.objectContaining({
            url: "http://localhost:4141",
            serviceCommand: "HOST=localhost gateway start",
          }),
        ],
        defaultServiceId: "default",
        exportToProviderClis: false,
        effortDetection: true,
        disableAgent: true,
        disablePlanMode: true,
      });
    });

    it("persists and applies the Claude Gateway Agent denial live", async () => {
      const onClaudeGatewaySettingsChanged = vi.fn();
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        onClaudeGatewaySettingsChanged,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claudeGatewayDisableAgent: false }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        claudeGatewayDisableAgent: false,
      });
      expect(onClaudeGatewaySettingsChanged).toHaveBeenCalledWith({
        services: [],
        exportToProviderClis: false,
        effortDetection: true,
        disableAgent: false,
        disablePlanMode: true,
      });
    });

    it.each([null, "false", 0])(
      "rejects invalid Claude Gateway Agent denial %p",
      async (claudeGatewayDisableAgent) => {
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        });

        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ claudeGatewayDisableAgent }),
        });

        expect(response.status).toBe(400);
        expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
      },
    );

    it("persists and applies the Claude Gateway plan-mode exclusion live", async () => {
      const onClaudeGatewaySettingsChanged = vi.fn();
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        onClaudeGatewaySettingsChanged,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claudeGatewayDisablePlanMode: false }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        claudeGatewayDisablePlanMode: false,
      });
      expect(onClaudeGatewaySettingsChanged).toHaveBeenCalledWith({
        services: [],
        exportToProviderClis: false,
        effortDetection: true,
        disableAgent: true,
        disablePlanMode: false,
      });
    });

    it.each([null, "false", 0])(
      "rejects invalid Claude Gateway plan-mode exclusion %p",
      async (claudeGatewayDisablePlanMode) => {
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        });

        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ claudeGatewayDisablePlanMode }),
        });

        expect(response.status).toBe(400);
        expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["non-string", 42],
      [
        "too long",
        `gateway start ${"x".repeat(MAX_CLAUDE_GATEWAY_START_COMMAND_LENGTH)}`,
      ],
      ["NUL byte", "gateway\u0000start"],
    ])("rejects a %s Claude gateway start command", async (_case, command) => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claudeGatewayStartCommand: command }),
      });

      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it.each([
      "ftp://localhost:4141",
      "http://user:secret@localhost:4141",
      "http://localhost:4141?token=secret",
      "http://localhost:4141#gateway",
      "localhost:4141",
    ])("rejects unsafe Claude gateway URL %s", async (claudeGatewayUrl) => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claudeGatewayUrl }),
      });

      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("clears and applies the Claude gateway URL", async () => {
      settings = {
        ...settings,
        claudeGatewayUrl: "http://localhost:4141",
      };
      const onClaudeGatewaySettingsChanged = vi.fn();
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        onClaudeGatewaySettingsChanged,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claudeGatewayUrl: null }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        claudeGatewayUrl: undefined,
      });
      expect(onClaudeGatewaySettingsChanged).toHaveBeenCalledWith({
        services: [],
        exportToProviderClis: false,
        effortDetection: true,
        disableAgent: true,
        disablePlanMode: true,
      });
    });

    it("persists a services list and applies it live", async () => {
      const onClaudeGatewaySettingsChanged = vi.fn();
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        onClaudeGatewaySettingsChanged,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          gatewayServices: [
            {
              id: "vllm",
              url: "http://127.0.0.1:8001/",
              shortName: "vllm",
              serviceCommand: "~/vllm/service-model start",
              contextWindowTokens: 252_000,
              codexEnabled: true,
              codexWireApi: "responses",
            },
          ],
          defaultGatewayServiceId: "vllm",
        }),
      });

      expect(response.status).toBe(200);
      expect(onClaudeGatewaySettingsChanged).toHaveBeenCalledWith({
        services: [
          expect.objectContaining({
            id: "vllm",
            url: "http://127.0.0.1:8001",
            shortName: "vllm",
            serviceCommand: "~/vllm/service-model start",
            contextWindowTokens: 252_000,
            codexEnabled: true,
            codexWireApi: "responses",
          }),
        ],
        defaultServiceId: "vllm",
        exportToProviderClis: false,
        effortDetection: true,
        disableAgent: true,
        disablePlanMode: true,
      });
    });

    it("applies the terminal export toggle live", async () => {
      const onClaudeGatewaySettingsChanged = vi.fn();
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        onClaudeGatewaySettingsChanged,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gatewayServiceExportEnabled: true }),
      });

      expect(response.status).toBe(200);
      expect(onClaudeGatewaySettingsChanged).toHaveBeenCalledWith(
        expect.objectContaining({ exportToProviderClis: true }),
      );
    });

    it("reports where the terminal export writes", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/");
      const body = await response.json();

      expect(body.settings.gatewayServiceExportPaths).toMatchObject({
        codexHome: expect.stringContaining(".codex"),
        claudeHome: expect.stringContaining(".claude"),
      });
    });

    it("refuses a service command on a non-loopback endpoint", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          gatewayServices: [
            {
              id: "remote",
              url: "https://gateway.example.com",
              serviceCommand: "start-it",
            },
          ],
        }),
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: expect.stringContaining("localhost"),
      });
    });

    it("rejects a malformed services list without partial application", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          gatewayServices: [
            { id: "ok", url: "http://127.0.0.1:8001" },
            { id: "Bad Id", url: "http://127.0.0.1:8002" },
          ],
        }),
      });

      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("accepts speech audio retention settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          speechAudioRetention: {
            enabled: true,
            maxAgeDays: 56,
            maxBytes: 400 * 1024 * 1024,
          },
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        speechAudioRetention: {
          enabled: true,
          maxAgeDays: 56,
          maxBytes: 400 * 1024 * 1024,
        },
      });
    });

    it("accepts local speech backend settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          speechVoiceBackends: ["ya-granite", "ya-whisper"],
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        speechVoiceBackends: ["ya-granite", "ya-whisper"],
      });
    });

    it("rejects unknown speech backend settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          speechVoiceBackends: ["ya-grok"],
        }),
      });

      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("rejects invalid speech audio retention settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          speechAudioRetention: {
            enabled: true,
            maxAgeDays: 0,
            maxBytes: 400 * 1024 * 1024,
          },
        }),
      });

      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("merges server-learned client defaults", async () => {
      settings = {
        ...settings,
        clientDefaults: {
          speech: {
            voiceInputEnabled: false,
          },
          busyComposerDefaultAction: "steer",
          collapsedComposerButton: "primary",
          sessionToolbarPresence: {
            microphone: "hidden",
            slashMenu: "hidden",
          },
        },
      };
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientDefaults: {
            speech: {
              speechMethod: "ya-grok",
              speechSmartTurnSettings: {
                enabled: true,
                threshold: 0.91,
                timeoutMs: 10000,
              },
            },
            sessionToolbarPresence: {
              microphone: "pin",
              waveform: "hidden",
            },
            busyComposerDefaultAction: "queue",
            collapsedComposerButton: "alternate",
            projectQueueCtrlEnterEnabled: false,
          },
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        clientDefaults: {
          speech: {
            voiceInputEnabled: false,
            speechMethod: "ya-grok",
            speechSmartTurnSettings: {
              enabled: true,
              threshold: 0.91,
              timeoutMs: 10000,
            },
          },
          busyComposerDefaultAction: "queue",
          collapsedComposerButton: "alternate",
          projectQueueCtrlEnterEnabled: false,
          sessionToolbarPresence: {
            microphone: "pin",
            waveform: "hidden",
            slashMenu: "hidden",
          },
        },
      });
    });

    it("rejects invalid server-learned client defaults", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientDefaults: {
            collapsedComposerButton: "floating-action-button",
          },
        }),
      });

      expect(response.status).toBe(400);
      const json = await response.json();
      expect(json.error).toBe("Invalid clientDefaults setting");
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("persists the default-off local command setting as a boolean", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientDefaults: { bangCommandsEnabled: true },
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        clientDefaults: { bangCommandsEnabled: true },
      });

      const invalid = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientDefaults: { bangCommandsEnabled: "yes" },
        }),
      });
      expect(invalid.status).toBe(400);
    });

    it("merges server-learned session toolbar presence", async () => {
      settings = {
        ...settings,
        clientDefaults: {
          sessionToolbarPresence: {
            modeSelector: "first",
            shortcutsHelp: "last",
          },
        },
      };
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientDefaults: {
            sessionToolbarPresence: {
              modeSelector: "hidden",
              attachments: "pin",
              projectQueueNewSessionShortcut: "hidden",
            },
          },
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        clientDefaults: {
          sessionToolbarPresence: {
            modeSelector: "hidden",
            attachments: "pin",
            shortcutsHelp: "last",
            projectQueueNewSessionShortcut: "hidden",
          },
        },
      });
    });

    it("rejects an invalid session toolbar presence value", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientDefaults: {
            sessionToolbarPresence: { modeSelector: "bogus" },
          },
        }),
      });

      expect(response.status).toBe(400);
      const json = await response.json();
      expect(json.error).toBe("Invalid clientDefaults setting");
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("persists per-model compact thresholds and drops out-of-range entries", async () => {
      settings = { ...settings, clientDefaults: undefined };
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientDefaults: {
            // 150 means "off" for sonnet (>= 100) and is dropped.
            compactAtContextPercent: { opus: 20, sonnet: 150 },
          },
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        clientDefaults: { compactAtContextPercent: { opus: 20 } },
      });
    });

    it("preserves compact thresholds when another client default changes", async () => {
      settings = {
        ...settings,
        clientDefaults: { compactAtContextPercent: { opus: 20 } },
      };
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientDefaults: { steerNowDefault: true },
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        clientDefaults: {
          compactAtContextPercent: { opus: 20 },
          steerNowDefault: true,
        },
      });
    });

    it("clears compact thresholds when the map empties", async () => {
      settings = {
        ...settings,
        clientDefaults: { compactAtContextPercent: { opus: 20 } },
      };
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientDefaults: { compactAtContextPercent: {} },
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        clientDefaults: undefined,
      });
    });

    it("replaces and clears per-provider steer-now overrides", async () => {
      settings = {
        ...settings,
        clientDefaults: {
          steerNowDefault: true,
          steerNowDefaultByProvider: { claude: true },
        },
      };
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      const put = (steerNowDefaultByProvider: unknown) =>
        routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientDefaults: { steerNowDefaultByProvider },
          }),
        });

      expect((await put({ "claude-gateway": false })).status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenLastCalledWith(
        {
          clientDefaults: {
            steerNowDefault: true,
            steerNowDefaultByProvider: { "claude-gateway": false },
          },
        },
      );

      expect((await put({})).status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenLastCalledWith(
        { clientDefaults: { steerNowDefault: true } },
      );

      expect((await put({ "claude-gateway": "off" })).status).toBe(400);
      expect((await put({ nonesuch: false })).status).toBe(400);
    });

    it("rejects non-numeric compact threshold values", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientDefaults: { compactAtContextPercent: { opus: "20" } },
        }),
      });

      expect(response.status).toBe(400);
      const json = await response.json();
      expect(json.error).toBe("Invalid clientDefaults setting");
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("persists the global YA-orchestrated compaction override", async () => {
      settings = {
        ...settings,
        clientDefaults: { compactAtContextPercent: { opus: 20 } },
      };
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientDefaults: { forceYaOrchestratedCompaction: true },
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        clientDefaults: {
          compactAtContextPercent: { opus: 20 },
          forceYaOrchestratedCompaction: true,
        },
      });
    });

    it("rejects a non-boolean YA compaction override", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientDefaults: { forceYaOrchestratedCompaction: "yes" },
        }),
      });

      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("accepts provider-scoped prompt-cache keepalive settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          promptCacheKeepalive: {
            providers: {
              claude: {
                mode: "auto",
                inactivityMinutes: 40,
              },
            },
          },
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        promptCacheKeepalive: {
          providers: {
            claude: {
              mode: "auto",
              inactivityMinutes: 40,
            },
          },
        },
      });
    });

    it("accepts provider-scoped cache-billing freshness windows", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cacheMissBilling: {
            enabled: true,
            showToasts: true,
            providerFreshWindowMinutes: {
              claude: 60,
              codex: 10,
            },
            minimumWastedTokens: 25_000,
            recentActivityMinutes: 5,
            ignoreAfterMinutes: 45,
          },
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        cacheMissBilling: {
          enabled: true,
          showToasts: true,
          freshWindowMinutes: 60,
          providerFreshWindowMinutes: {
            claude: 60,
            codex: 10,
          },
          minimumWastedTokens: 25_000,
          recentActivityMinutes: 5,
          ignoreAfterMinutes: 45,
        },
      });
    });

    it("rejects invalid cache-billing freshness windows", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cacheMissBilling: {
            providerFreshWindowMinutes: {
              unknown: 10,
            },
          },
        }),
      });

      expect(response.status).toBe(400);
      const json = await response.json();
      expect(json.error).toContain("cacheMissBilling must use booleans");
      expect(json.error).toContain("minimumWastedTokens 1-5000000");
      expect(json.error).toContain(
        "freshWindowMinutes and providerFreshWindowMinutes 1-1440",
      );
      expect(json.error).toContain(
        "recentActivityMinutes and ignoreAfterMinutes 0-1440",
      );
      expect(json.error).not.toContain("minimumInputTokens");
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("accepts provider-scoped new-session defaults", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          newSessionDefaults: {
            provider: "codex",
            model: "legacy-codex",
            serviceTier: "legacy-priority",
            sandboxLevel: "project-write",
            sandboxNetworkFirewall: false,
            providers: {
              antigravity: { model: "gemini", routerId: "drop-without-pool" },
              claude: {
                model: "opus",
                routerPoolId: "work",
                routerClaudeAiConnectors: true,
                thinkingMode: "on",
                effortLevel: "high",
                helperSideModel: "haiku",
              },
              codex: {
                model: "gpt-5.5",
                serviceTier: "priority",
                routerPoolId: "work",
                routerAccountId: "account-1",
                routerId: "work-router",
                routerPolicy: "weekly-pace",
                thinkingMode: "auto",
                effortLevel: "xhigh",
                helperSideModel: "helper-target:local-vllm",
              },
            },
          },
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        newSessionDefaults: {
          provider: "codex",
          model: "legacy-codex",
          serviceTier: "legacy-priority",
          sandboxLevel: "project-write",
          sandboxNetworkFirewall: false,
          providers: {
            antigravity: { model: "gemini" },
            claude: {
              model: "opus",
              routerPoolId: "work",
              routerClaudeAiConnectors: true,
              thinkingMode: "on",
              effortLevel: "high",
              helperSideModel: "haiku",
            },
            codex: {
              model: "gpt-5.5",
              serviceTier: "priority",
              routerPoolId: "work",
              routerAccountId: "account-1",
              routerId: "work-router",
              routerPolicy: "weekly-pace",
              thinkingMode: "auto",
              effortLevel: "xhigh",
              helperSideModel: "helper-target:local-vllm",
            },
          },
        },
      });
    });

    it.each([
      [{ enabled: true }, { enabled: true }],
      [
        {
          enabled: true,
          prompts: { start: "Lead.", joined: "  ", unknown: "x" },
          launch: { provider: "claude" },
        },
        {
          enabled: true,
          prompts: { start: "Lead." },
          launch: { provider: "claude" },
        },
      ],
      [null, { enabled: true }],
      // Only what changes is named; the rest keeps its value or default.
      [{ prompts: {} }, { enabled: true }],
      [{ enabled: false }, { enabled: false }],
      [{ enabled: "yes" }, null],
      [{ enabled: true, prompts: { start: 5 } }, null],
      [{ enabled: true, launch: { sandboxLevel: "home-write" } }, null],
    ])("reads the project boss setting %j", (input, expected) => {
      expect(parseProjectBossSettings(input)).toEqual(expected);
    });

    it("rejects an invalid new-session sandbox default", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          newSessionDefaults: {
            sandboxLevel: "home-write",
          },
        }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "Invalid newSessionDefaults setting",
      });
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("rejects a network firewall default without project sandboxing", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          newSessionDefaults: {
            sandboxLevel: "none",
            sandboxNetworkFirewall: true,
          },
        }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "Invalid newSessionDefaults setting",
      });
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("accepts exact opt-in Claude model selections", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      const selections = [
        {
          id: "claude-opus-4-8",
          label: "Opus 4.8",
          origin: "registry",
        },
        {
          id: "claude-future-6[1m]",
          label: "claude-future-6[1m]",
          origin: "custom",
        },
      ];

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claudeAdditionalModels: selections }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        claudeAdditionalModels: selections,
      });
    });

    it("rejects duplicate opt-in Claude model ids", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          claudeAdditionalModels: [
            { id: "same", label: "Same", origin: "custom" },
            { id: "same", label: "Same again", origin: "custom" },
          ],
        }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "Invalid claudeAdditionalModels setting",
      });
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("accepts and clears the global Claude auto-compaction override", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const enabled = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claudeAutoCompactPercentOverride: 60 }),
      });
      expect(enabled.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenLastCalledWith(
        {
          claudeAutoCompactPercentOverride: 60,
        },
      );

      const cleared = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claudeAutoCompactPercentOverride: 0 }),
      });
      expect(cleared.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenLastCalledWith(
        {
          claudeAutoCompactPercentOverride: undefined,
        },
      );
    });

    it.each([101, -1, 50.5, "50"])(
      "rejects invalid Claude auto-compaction override %p",
      async (claudeAutoCompactPercentOverride) => {
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        });

        const response = await routes.request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ claudeAutoCompactPercentOverride }),
        });

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error:
            "claudeAutoCompactPercentOverride must be an integer from 1 to 100, or 0/null to clear",
        });
        expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
      },
    );

    it("accepts the Claude steer foreground-Bash policy", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      const policy = {
        allowRegex: ".*agentctl watch.*",
        denyRegex: ".*--exclusive.*",
      };

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claudeSteerBackgroundBash: policy }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenLastCalledWith(
        { claudeSteerBackgroundBash: policy },
      );
    });

    it.each([
      { allowRegex: "[", denyRegex: "" },
      { allowRegex: "(?=unsafe)", denyRegex: "" },
      { allowRegex: "(unsafe)\\1", denyRegex: "" },
      { allowRegex: ".*" },
      { allowRegex: ".*", denyRegex: "", extra: true },
    ])("rejects invalid Claude steer Bash policy %j", async (policy) => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claudeSteerBackgroundBash: policy }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error:
          "claudeSteerBackgroundBash must contain valid allowRegex and denyRegex strings",
      });
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("rejects invalid provider-scoped helper model defaults", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          newSessionDefaults: {
            providers: {
              claude: { helperSideModel: { id: "haiku" } },
            },
          },
        }),
      });

      expect(response.status).toBe(400);
      const json = await response.json();
      expect(json.error).toBe("Invalid newSessionDefaults setting");
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("rejects invalid provider-scoped new-session defaults", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          newSessionDefaults: {
            providers: {
              claude: { effortLevel: "extreme" },
            },
          },
        }),
      });

      expect(response.status).toBe(400);
      const json = await response.json();
      expect(json.error).toBe("Invalid newSessionDefaults setting");
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("persists long-context effort warning settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          longContextEffortWarning: {
            providers: { claude: true, codex: false },
            thresholdTokens: 750000,
          },
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        longContextEffortWarning: {
          providers: { claude: true },
          thresholdTokens: 750000,
        },
      });
    });

    it("rejects invalid long-context effort warning settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          longContextEffortWarning: { thresholdTokens: -5 },
        }),
      });

      expect(response.status).toBe(400);
      const json = await response.json();
      expect(json.error).toContain("longContextEffortWarning must use");
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("rejects invalid prompt-cache keepalive settings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          promptCacheKeepalive: {
            providers: {
              claude: {
                mode: "hidden-message",
                inactivityMinutes: 0,
              },
            },
          },
        }),
      });

      expect(response.status).toBe(400);
      const json = await response.json();
      expect(json.error).toContain("promptCacheKeepalive must configure");
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("accepts public share feature gating", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicSharesEnabled: true,
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        publicSharesEnabled: true,
      });
    });

    it("accepts and normalizes bare YA client hosts", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          yaClientBaseUrl: "ya.graehl.org",
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        yaClientBaseUrl: "https://ya.graehl.org",
        publicShareViewerBaseUrl: undefined,
      });
    });

    it("accepts legacy public share viewer base URLs", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicShareViewerBaseUrl: "https://example.com/remote/share/",
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        yaClientBaseUrl: "https://example.com/remote",
        publicShareViewerBaseUrl: undefined,
      });
    });

    it("clears YA client base URL for default hosted client", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          yaClientBaseUrl: null,
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        yaClientBaseUrl: undefined,
        publicShareViewerBaseUrl: undefined,
      });
    });

    it("rejects YA client URLs with query strings", async () => {
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          yaClientBaseUrl: "https://example.com?x=1",
        }),
      });

      expect(response.status).toBe(400);
      expect(mockServerSettingsService.updateSettings).not.toHaveBeenCalled();
    });

    it("revokes stored public shares when disabling the feature", async () => {
      const disableAndRevoke = vi.fn(async () => 2);
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        publicShareService: {
          disableAndRevoke,
        } as unknown as PublicShareService,
      });

      const response = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicSharesEnabled: false,
        }),
      });

      expect(response.status).toBe(200);
      expect(mockServerSettingsService.updateSettings).toHaveBeenCalledWith({
        publicSharesEnabled: false,
      });
      expect(disableAndRevoke).toHaveBeenCalled();
    });

    it("disables public shares before a later compound effect fails", async () => {
      settings = { ...settings, publicSharesEnabled: true };
      const events: string[] = [];
      let disableMarkerPresent = false;
      let grantPresent = true;
      mockServerSettingsService.updateSettings = vi.fn(
        async (updates: Partial<ServerSettings>) => {
          settings = { ...settings, ...updates };
          events.push(`persist:${updates.publicSharesEnabled}`);
          return settings;
        },
      );
      const disableAndRevoke = vi.fn(async () => {
        events.push("shares:disable");
        disableMarkerPresent = true;
        grantPresent = false;
        return 1;
      });
      const enable = vi.fn(async () => {
        events.push("shares:enable");
        if (!disableMarkerPresent) {
          grantPresent = true;
        }
        disableMarkerPresent = false;
      });
      const onRemoteSessionPersistenceChanged = vi.fn(async () => {
        events.push("remote-persistence:fail");
        throw new Error("remote persistence failed");
      });
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        onRemoteSessionPersistenceChanged,
        publicShareService: {
          disableAndRevoke,
          enable,
        } as unknown as PublicShareService,
      });
      routes.onError((error, c) => c.json({ error: error.message }, 500));

      const disabling = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicSharesEnabled: false,
          persistRemoteSessionsToDisk: true,
        }),
      });

      expect(disabling.status).toBe(500);
      expect(await disabling.json()).toEqual({
        error: "remote persistence failed",
      });
      expect(settings.publicSharesEnabled).toBe(false);
      expect(events).toEqual([
        "persist:false",
        "shares:disable",
        "remote-persistence:fail",
      ]);

      const enabling = await routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publicSharesEnabled: true }),
      });

      expect(enabling.status).toBe(200);
      expect(events).toEqual([
        "persist:false",
        "shares:disable",
        "remote-persistence:fail",
        "persist:true",
        "shares:enable",
      ]);
      expect(grantPresent).toBe(false);
    });

    it.each([
      [false, true],
      [true, false],
    ] as const)(
      "serializes public-share persistence and effects for %s then %s",
      async (firstEnabled, secondEnabled) => {
        const gates = [deferred(), deferred()];
        const events: string[] = [];
        let _update = 0;
        mockServerSettingsService.updateSettings = vi.fn(
          async (updates: Partial<ServerSettings>) => {
            const enabled = updates.publicSharesEnabled;
            events.push(`persist:start:${enabled}`);
            await gates[_update++]!.promise;
            settings = { ...settings, ...updates };
            events.push(`persist:done:${enabled}`);
            return settings;
          },
        );
        const disableAndRevoke = vi.fn(async () => {
          events.push("effect:false");
          return 0;
        });
        const enable = vi.fn(async () => {
          events.push("effect:true");
        });
        const routes = createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
          publicShareService: {
            disableAndRevoke,
            enable,
          } as unknown as PublicShareService,
        });
        const request = (enabled: boolean) =>
          routes.request("/", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ publicSharesEnabled: enabled }),
          });

        const first = request(firstEnabled);
        const second = request(secondEnabled);
        await vi.waitFor(() => {
          expect(events).toEqual([`persist:start:${firstEnabled}`]);
        });

        gates[0]!.resolve();
        await expect(first).resolves.toMatchObject({ status: 200 });
        await vi.waitFor(() => {
          expect(events).toEqual([
            `persist:start:${firstEnabled}`,
            `persist:done:${firstEnabled}`,
            `effect:${firstEnabled}`,
            `persist:start:${secondEnabled}`,
          ]);
        });

        gates[1]!.resolve();
        await expect(second).resolves.toMatchObject({ status: 200 });
        expect(events).toEqual([
          `persist:start:${firstEnabled}`,
          `persist:done:${firstEnabled}`,
          `effect:${firstEnabled}`,
          `persist:start:${secondEnabled}`,
          `persist:done:${secondEnabled}`,
          `effect:${secondEnabled}`,
        ]);
      },
    );

    it("keeps unrelated setting persistence behind an in-flight share disable", async () => {
      const disableGate = deferred();
      const events: string[] = [];
      mockServerSettingsService.updateSettings = vi.fn(
        async (updates: Partial<ServerSettings>) => {
          events.push(
            "publicSharesEnabled" in updates
              ? `persist:shares:${updates.publicSharesEnabled}`
              : `persist:instructions:${updates.globalInstructions}`,
          );
          settings = { ...settings, ...updates };
          return settings;
        },
      );
      const disableAndRevoke = vi.fn(async () => {
        events.push("disable:start");
        await disableGate.promise;
        events.push("disable:done");
        return 0;
      });
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        publicShareService: {
          disableAndRevoke,
        } as unknown as PublicShareService,
      });

      const disabling = routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publicSharesEnabled: false }),
      });
      await vi.waitFor(() => {
        expect(events).toEqual(["persist:shares:false", "disable:start"]);
      });
      const updatingInstructions = routes.request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ globalInstructions: "Review carefully" }),
      });
      await Promise.resolve();
      expect(events).toEqual(["persist:shares:false", "disable:start"]);

      disableGate.resolve();
      await expect(disabling).resolves.toMatchObject({ status: 200 });
      await expect(updatingInstructions).resolves.toMatchObject({
        status: 200,
      });
      expect(events).toEqual([
        "persist:shares:false",
        "disable:start",
        "disable:done",
        "persist:instructions:Review carefully",
      ]);
    });
  });

  describe("GET /host-awake/status", () => {
    it("returns the process-global host status", async () => {
      const status = {
        requestedMode: "off" as const,
        state: "disabled" as const,
        platform: "win32",
        support: {
          idleSleepPrevention: true,
          batteryFloor: true,
          closedLidOnExternalPower: false,
        },
        hasInternalBattery: false,
        powerSource: "external" as const,
        powerObservedAt: 123,
        batteryFloorPercent: 10,
      };
      const hostAwakeService = {
        getStatus: vi.fn(async () => status),
      } as unknown as HostAwakeService;
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
        hostAwakeService,
      });

      const response = await routes.request("/host-awake/status?refresh=1");

      expect(response.status).toBe(200);
      expect(hostAwakeService.getStatus).toHaveBeenCalledWith({
        forceRefresh: true,
      });
      expect(await response.json()).toEqual({ status });
    });
  });

  describe("POST /gateway-services/effort", () => {
    function configureRemoteService(): void {
      const services = parseGatewayServices([
        { id: "remote", url: "http://ml.example:8080" },
      ]);
      if (!services) throw new Error("fixture service did not parse");
      settings = { ...settings, gatewayServices: services };
    }

    it("asks a configured endpoint however its URL was typed", async () => {
      configureRemoteService();
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      const fetchMock = vi.fn(async () => new Response("", { status: 503 }));
      vi.stubGlobal("fetch", fetchMock);

      const response = await routes.request("/gateway-services/effort", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "  http://ml.example:8080/  " }),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        detected: false,
        reason: "unreachable",
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "http://ml.example:8080/v1/models",
        expect.objectContaining({ signal: expect.any(Object) }),
      );
    });

    it("refuses an endpoint that is neither configured nor loopback", async () => {
      configureRemoteService();
      const routes = createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      });
      const fetchMock = vi.fn(async () => new Response("", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      const response = await routes.request("/gateway-services/effort", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "http://elsewhere.example:8080/" }),
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: expect.stringContaining("configured"),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("gateway services with a key", () => {
    const post = (path: string, body: unknown) =>
      createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      }).request(`/gateway-services/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    /** Answers every request, recording where each went and with what key. */
    function recordRequests(answer: () => Response) {
      const sent: [url: string, authorization: string | null, body: unknown][] =
        [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          sent.push([
            String(input),
            new Headers(init?.headers).get("authorization"),
            init?.body ? JSON.parse(String(init.body)) : undefined,
          ]);
          return answer();
        }),
      );
      return sent;
    }

    beforeEach(() => {
      settings = {
        ...settings,
        gatewayServices: parseGatewayServices([
          { id: "remote", url: "http://ml.example:8080", apiKey: "sk-stored" },
          { id: "open", url: "http://127.0.0.1:8001" },
        ])!,
      };
      gatewayTokenCounter.forget();
    });

    it("asks about effort with the stored key unless a draft is stated", async () => {
      const sent = recordRequests(() => new Response("", { status: 503 }));
      const url = "http://ml.example:8080";
      await post("effort", { url });
      await post("effort", { url, apiKey: " sk-draft " });
      await post("effort", { url, apiKey: "" });
      await post("effort", { url: "http://127.0.0.1:9999" });
      expect(sent.map(([, authorization]) => authorization)).toEqual([
        "Bearer sk-stored",
        "Bearer sk-draft",
        "Bearer dummy",
        "Bearer dummy",
      ]);
      const refused = await post("effort", { url, apiKey: "sk\nx" });
      expect(refused.status).toBe(400);
      expect(sent).toHaveLength(4);
    });

    it("keeps a service's URL and key when it becomes the default", async () => {
      const put = (body: unknown) =>
        createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        }).request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      await put({ defaultGatewayServiceId: "open" });
      expect(settings.claudeGatewayUrl).toBe("http://127.0.0.1:8001");
      await put({ defaultGatewayServiceId: "remote" });
      expect(settings.gatewayServices).toMatchObject([
        { id: "remote", url: "http://ml.example:8080", apiKey: "sk-stored" },
        { id: "open", url: "http://127.0.0.1:8001" },
      ]);
      expect(settings.claudeGatewayUrl).toBe("http://ml.example:8080");

      await put({ claudeGatewayUrl: "http://127.0.0.1:9000" });
      expect(settings.gatewayServices![0]).toMatchObject({
        id: "remote",
        url: "http://127.0.0.1:9000",
      });
      expect(settings.gatewayServices![0]).not.toHaveProperty("apiKey");
    });

    it("clears a key an entry omits and rejects one sent as null", async () => {
      const put = (entry: object) =>
        createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        }).request("/", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ gatewayServices: [entry] }),
        });
      const entry = { id: "remote", url: "http://ml.example:8080" };
      expect((await put({ ...entry, apiKey: null })).status).toBe(400);
      expect(settings.gatewayServices![0]!.apiKey).toBe("sk-stored");
      expect((await put(entry)).status).toBe(200);
      expect(settings.gatewayServices).toHaveLength(1);
      expect(settings.gatewayServices![0]).not.toHaveProperty("apiKey");
    });

    it("rejects an unusable key without repeating it", async () => {
      const response = await createSettingsRoutes({
        serverSettingsService: mockServerSettingsService,
      }).request("/", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          gatewayServices: [
            { id: "a", url: "http://127.0.0.1:1", apiKey: "sk-a\nb" },
          ],
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("sk-a");
    });

    it("counts tokens on the configured service a request names", async () => {
      const sent = recordRequests(
        () => new Response(JSON.stringify({ input_tokens: 29 })),
      );
      const messages = [{ role: "user", content: "hi" }];
      const expected = {
        counted: true,
        serviceId: "remote",
        model: "m",
        inputTokens: 29,
        source: "anthropic-count-tokens",
      };
      for (const body of [
        { serviceId: "remote", model: "m", messages },
        { serviceId: "remote", model: "remote::m", messages },
        { model: "remote::m", messages },
      ]) {
        const response = await post("count-tokens", body);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(expected);
      }
      expect(sent).toEqual(
        Array(3).fill([
          "http://ml.example:8080/v1/messages/count_tokens",
          "Bearer sk-stored",
          { model: "m", messages },
        ]),
      );
    });

    it("says when the service has no count to give", async () => {
      recordRequests(() => new Response("", { status: 404 }));
      const response = await post("count-tokens", {
        serviceId: "open",
        model: "m",
        prompt: "hi",
      });
      expect(await response.json()).toEqual({
        counted: false,
        serviceId: "open",
        model: "m",
      });
    });

    it.each([
      [
        "an unconfigured service",
        { serviceId: "gone", model: "m", prompt: "x" },
      ],
      ["an unroutable model", { model: "m", prompt: "x" }],
      ["an address", { url: "http://127.0.0.1:1", model: "m", prompt: "x" }],
      ["no input", { serviceId: "open", model: "m" }],
      [
        "both inputs",
        { serviceId: "open", model: "m", prompt: "x", messages: [] },
      ],
      [
        "a malformed message",
        { serviceId: "open", model: "m", messages: [{}] },
      ],
      [
        "a system prompt beside a raw prompt",
        { serviceId: "open", model: "m", prompt: "x", system: "s" },
      ],
    ])("refuses to count for %s without a request", async (_, body) => {
      const sent = recordRequests(() => new Response("{}"));
      expect((await post("count-tokens", body)).status).toBe(400);
      expect(sent).toEqual([]);
    });
  });

  describe("GET / by principal", () => {
    const limited: Principal = {
      kind: "limited",
      username: "alice",
      grants: {
        newSessionProjects: [],
        joinProjects: [],
        viewProjects: [],
        joinStaleOffsetMinutes: 0,
        lock: {},
      },
      switched: false,
      locked: true,
      via: "direct",
    };

    const readAs = async (principal: Principal) => {
      const app = new Hono<{
        Variables: Record<typeof PRINCIPAL_VARIABLE, Principal>;
      }>();
      app.use("*", async (c, next) => {
        c.set(PRINCIPAL_VARIABLE, principal);
        await next();
      });
      app.route(
        "/",
        createSettingsRoutes({
          serverSettingsService: mockServerSettingsService,
        }),
      );
      const response = await app.request("/");
      expect(response.status).toBe(200);
      return ((await response.json()) as { settings: Record<string, unknown> })
        .settings;
    };

    beforeEach(() => {
      settings = {
        ...settings,
        lifecycleWebhookUrl: "https://hooks.example/yep",
        lifecycleWebhookToken: "bearer-secret",
        chromeOsHosts: ["chromeroot"],
        claudeGatewayStartCommand: "copilot-api start",
        globalInstructions: "private instructions",
        clientDefaults: { steerNowDefault: true },
        mediaGallery: {
          enabled: true,
          backfill: "recent",
          recentDays: 7,
          videoThumbnails: true,
        },
      };
    });

    it("serves a limited user only the fields their client uses", async () => {
      const read = await readAs(limited);
      expect(read).toMatchObject({
        clientDefaults: { steerNowDefault: true },
        serviceWorkerEnabled: true,
        mediaGallery: {
          enabled: true,
          backfill: "recent",
          recentDays: 7,
          videoThumbnails: true,
        },
      });
      for (const withheld of [
        "lifecycleWebhookUrl",
        "lifecycleWebhookToken",
        "chromeOsHosts",
        "claudeGatewayStartCommand",
        "globalInstructions",
        "gatewayServiceExportPaths",
        "fileAccess",
      ]) {
        expect(read, withheld).not.toHaveProperty(withheld);
      }
    });

    it("serves the superuser the whole document", async () => {
      const read = await readAs(SUPERUSER);
      expect(read).toMatchObject({
        lifecycleWebhookToken: "bearer-secret",
      });
      expect(read).toHaveProperty("gatewayServiceExportPaths");
    });
  });
});
