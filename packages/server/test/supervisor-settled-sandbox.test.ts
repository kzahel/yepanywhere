import {
  nativeSessionFamily,
  nativeSessionRef,
  parseNativeSessionId,
  parseYaSessionId,
  type ProviderName,
} from "@yep-anywhere/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SessionMetadata,
  SessionMetadataService,
} from "../src/metadata/index.js";
import { encodeProjectId } from "../src/projects/paths.js";
import type { AgentProvider } from "../src/sdk/providers/types.js";
import type { PrepareSessionSandboxOptions } from "../src/session-sandbox.js";
import { ProviderSessionLauncher } from "../src/supervisor/ProviderSessionLauncher.js";
import { sessionLaunchPlace } from "../src/supervisor/session-launch-folder.js";
import { Supervisor } from "../src/supervisor/Supervisor.js";

// Every launch reaches prepareSessionSandbox with the level it will run
// under. A sandboxed request stops there, so no real Bubblewrap is needed;
// an unsandboxed one proceeds to the provider, which refuses it.
const sandboxRequests = vi.hoisted(() => [] as PrepareSessionSandboxOptions[]);
vi.mock("../src/session-sandbox.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/session-sandbox.js")>();
  return {
    ...actual,
    prepareSessionSandbox: async (options: PrepareSessionSandboxOptions) => {
      sandboxRequests.push(options);
      if (options.level === "project-write") {
        throw new Error("sandboxed-launch");
      }
      return undefined;
    },
  };
});

const SANDBOXED = "settled-sandboxed-session";
const PLAIN = "settled-plain-session";

function metadataService(): SessionMetadataService {
  const metadata: Record<string, object> = {
    [SANDBOXED]: {
      sandboxLevel: "project-write",
      sandboxNetworkFirewall: true,
      sandboxStateKey: "project-settled",
      sandboxProjectPath: "/srv/sandboxed-project",
      createdByUser: "alice",
    },
    [PLAIN]: {},
  };
  return {
    getMetadata: (sessionId: string) => metadata[sessionId],
    getGoalCommand: () => undefined,
    getEffectiveLaunchSettings: () => undefined,
    getRequestedModel: () => undefined,
  } as unknown as SessionMetadataService;
}

function refusingProvider(): AgentProvider {
  return {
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
    startSession: async () => {
      throw new Error("unsandboxed-launch");
    },
  };
}

describe("Supervisor settled session sandbox", () => {
  let supervisor: Supervisor;

  beforeEach(() => {
    sandboxRequests.length = 0;
    supervisor = new Supervisor({
      provider: refusingProvider(),
      sessionMetadataService: metadataService(),
      idleTimeoutMs: 60_000,
      getLimitedUserInstructions: (username) => ({
        startFromDefault: false,
        text: `Instructions for ${username}`,
      }),
    });
  });

  it.each([
    ["a wake with no launch settings", undefined],
    [
      "a heartbeat naming only provider and model",
      { providerName: "claude" as const, model: "opus" },
    ],
  ])("relaunches a sandboxed session sandboxed on %s", async (_, settings) => {
    await expect(
      supervisor.resumeSession(
        SANDBOXED,
        "/srv/working-copy",
        { text: "wake up", automaticSource: "wake" },
        undefined,
        settings,
      ),
    ).rejects.toThrow("sandboxed-launch");
    expect(sandboxRequests).toEqual([
      expect.objectContaining({
        level: "project-write",
        networkFirewall: true,
        stateKey: "project-settled",
        projectPath: "/srv/sandboxed-project",
        instructions: {
          startFromDefault: false,
          text: "Instructions for alice",
        },
      }),
    ]);
  });

  it("refuses a resume that would drop a settled sandbox", async () => {
    await expect(
      supervisor.resumeSession(
        SANDBOXED,
        "/srv/sandboxed-project",
        { text: "hi" },
        undefined,
        { sandboxLevel: "none" },
      ),
    ).rejects.toThrow(/keeps its settled sandbox/);
    await expect(
      supervisor.resumeSession(
        SANDBOXED,
        "/srv/sandboxed-project",
        { text: "hi" },
        undefined,
        { sandboxLevel: "project-write", sandboxNetworkFirewall: false },
      ),
    ).rejects.toThrow(/keeps its settled sandbox/);
    expect(sandboxRequests).toEqual([]);
  });

  it("refuses a reactivation override that would drop a settled sandbox", async () => {
    await expect(
      supervisor.reactivateSession(
        "/srv/sandboxed-project",
        SANDBOXED,
        undefined,
        { providerName: "claude" },
        {
          requestedOverrides: { modelSettings: { sandboxLevel: "none" } },
        },
      ),
    ).rejects.toThrow(/keeps its settled sandbox/);
    expect(sandboxRequests).toEqual([]);
  });

  it("reactivates a sandboxed session sandboxed without restated settings", async () => {
    await expect(
      supervisor.reactivateSession("/srv/working-copy", SANDBOXED, undefined, {
        providerName: "claude",
      }),
    ).rejects.toThrow("sandboxed-launch");
    expect(sandboxRequests).toEqual([
      expect.objectContaining({
        level: "project-write",
        stateKey: "project-settled",
        projectPath: "/srv/sandboxed-project",
      }),
    ]);
  });

  it("leaves an unsandboxed session's launch unchanged", async () => {
    await expect(
      supervisor.resumeSession(PLAIN, "/srv/plain", { text: "hi" }),
    ).rejects.toThrow("unsandboxed-launch");
    expect(sandboxRequests).toEqual([
      expect.objectContaining({ level: undefined, projectPath: "/srv/plain" }),
    ]);
  });

  it("resolves new-session instructions before ownership metadata exists", async () => {
    await expect(
      supervisor.startSession(
        "/srv/new-project",
        { text: "new initial request" },
        undefined,
        {
          providerName: "claude",
          sandboxLevel: "project-write",
          instructionUsername: "bobby",
        },
      ),
    ).rejects.toThrow("sandboxed-launch");
    expect(sandboxRequests[0]?.instructions).toEqual({
      startFromDefault: false,
      text: "Instructions for bobby",
    });
  });
});

describe("Supervisor settled launch folder", () => {
  const STARTED_IN = "/srv/started-here";
  const FILED_UNDER = "/srv/filed-here";

  function movedSession(provider: ProviderName, metadata: object = {}) {
    const sessionId = parseYaSessionId("moved-session");
    return new Supervisor({
      provider: { ...refusingProvider(), name: provider },
      sessionMetadataService: {
        ...metadataService(),
        getMetadata: () => ({
          workingProjectId: encodeProjectId(FILED_UNDER),
          ...metadata,
        }),
        identities: {
          resolveYa: () => ({
            sessionId,
            provider,
            projectId: encodeProjectId(STARTED_IN),
            native: nativeSessionRef(
              nativeSessionFamily(provider),
              "/srv/native-store",
              parseNativeSessionId("moved-session"),
            ),
          }),
        },
      } as unknown as SessionMetadataService,
      idleTimeoutMs: 60_000,
    });
  }

  it.each([
    ["antigravity", STARTED_IN],
    ["grok", STARTED_IN],
    ["pi", STARTED_IN],
    ["claude", FILED_UNDER],
    ["codex", FILED_UNDER],
  ] as const)("runs a moved %s session in %s", async (provider, folder) => {
    sandboxRequests.length = 0;
    const supervisor = movedSession(provider);
    await expect(
      supervisor.resumeSession("moved-session", FILED_UNDER, { text: "hi" }),
    ).rejects.toThrow("unsandboxed-launch");
    await expect(
      supervisor.reactivateSession(FILED_UNDER, "moved-session"),
    ).rejects.toThrow("unsandboxed-launch");
    expect(sandboxRequests.map((request) => request.projectPath)).toEqual([
      folder,
      folder,
    ]);
  });

  it("keeps a sandboxed session in the folder its sandbox was built for", async () => {
    sandboxRequests.length = 0;
    await expect(
      movedSession("pi", {
        sandboxLevel: "project-write",
        sandboxProjectPath: "/srv/sandboxed-project",
      }).resumeSession("moved-session", FILED_UNDER, { text: "hi" }),
    ).rejects.toThrow("sandboxed-launch");
    expect(sandboxRequests[0]?.projectPath).toBe("/srv/sandboxed-project");
    const place = (workingProjectId?: string) =>
      sessionLaunchPlace(
        {
          getMetadata: () =>
            ({
              sandboxLevel: "project-write",
              sandboxProjectPath: "/srv/sandboxed-project",
              workingProjectId,
            }) as SessionMetadata,
        },
        "moved-session",
        FILED_UNDER,
      ).projectId;
    expect(place(encodeProjectId(FILED_UNDER))).toBe(
      encodeProjectId(FILED_UNDER),
    );
    expect(place()).toBe(encodeProjectId("/srv/sandboxed-project"));
  });

  it.each(["claude", "codex", "antigravity", "grok", "pi"] as const)(
    "runs a %s worktree session in its worktree, filed under its project",
    async (provider) => {
      const worktreePath = "/srv/started-here-feature";
      const filed = encodeProjectId(FILED_UNDER);
      const launches: string[] = [];
      const start = vi
        .spyOn(ProviderSessionLauncher.prototype, "startProviderSession")
        .mockImplementation((path, project) => {
          launches.push(path, project);
          throw new Error("launched");
        });
      const supervisor = movedSession(provider, { worktreePath });
      await expect(
        supervisor.reactivateSession(FILED_UNDER, "moved-session"),
      ).rejects.toThrow("launched");
      await expect(
        supervisor.resumeSession("moved-session", FILED_UNDER, { text: "hi" }),
      ).rejects.toThrow("launched");
      start.mockRestore();
      expect(launches).toEqual([worktreePath, filed, worktreePath, filed]);

      const place = (metadata: SessionMetadata) =>
        sessionLaunchPlace(
          { getMetadata: () => ({ provider, worktreePath, ...metadata }) },
          "moved-session",
          FILED_UNDER,
        );
      expect(place({})).toEqual({
        folder: worktreePath,
        projectId: encodeProjectId(worktreePath),
      });
      expect(
        place({
          sandboxLevel: "project-write",
          sandboxProjectPath: "/srv/sandboxed-project",
          workingProjectId: filed,
        }),
      ).toEqual({ folder: "/srv/sandboxed-project", projectId: filed });
    },
  );

  // Its events, access checks and project's idle state go by this project.
  it("counts a session under the project it is filed in, wherever it runs", async () => {
    const filed = encodeProjectId(FILED_UNDER);
    const startedIn = encodeProjectId(STARTED_IN);
    const place = (metadata: object) =>
      sessionLaunchPlace(
        { getMetadata: () => metadata as SessionMetadata },
        "moved-session",
        FILED_UNDER,
      );
    // Saved before sessions had a stored identity.
    const moved = { workingProjectId: filed, transcriptProjectId: startedIn };
    expect(place({ ...moved, provider: "grok" })).toEqual({
      folder: STARTED_IN,
      projectId: filed,
    });
    expect(place({ ...moved, provider: "claude" })).toEqual({
      folder: FILED_UNDER,
      projectId: filed,
    });

    const launches: string[] = [];
    const supervisor = movedSession("antigravity");
    const start = vi
      .spyOn(ProviderSessionLauncher.prototype, "startProviderSession")
      .mockImplementation((path, project) => {
        launches.push(path, project);
        throw new Error("launched");
      });
    await expect(
      supervisor.reactivateSession(FILED_UNDER, "moved-session"),
    ).rejects.toThrow("launched");
    await expect(
      supervisor.resumeSession("moved-session", FILED_UNDER, { text: "hi" }),
    ).rejects.toThrow("launched");
    start.mockRestore();
    expect(launches).toEqual([STARTED_IN, filed, STARTED_IN, filed]);
  });
});
