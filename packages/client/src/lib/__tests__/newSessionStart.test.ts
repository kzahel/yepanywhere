import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SERVER_CAPABILITIES,
  type ActingPrincipal,
  type SessionCreationReceipt,
} from "@yep-anywhere/shared";
import { resetActingPrincipalQueryForTests } from "../actingPrincipalQuery";
import { resetClientQueryControllerForTests } from "../clientQueryController";
import { resetServerSettingsForTests } from "../serverSettingsQuery";
import { resetVersionQueryForTests } from "../versionQuery";
import { startNewSession, type NewSessionStartDeps } from "../newSessionStart";
import { launchLockFor } from "../limitedLaunchLock";
import { SUPERUSER_PRINCIPAL } from "../actingPrincipalQuery";

function createDeps(
  overrides: Partial<NewSessionStartDeps> & {
    transportFetch: ReturnType<typeof vi.fn>;
  },
): NewSessionStartDeps {
  const { transportFetch, ...rest } = overrides;
  const confirm = vi.fn(() => true);
  const cancel = vi.fn();
  const draftControls = {
    getDraft: vi.fn(() => "hello world"),
    setDraft: vi.fn(),
    clearDraft: vi.fn(),
    restoreFromStorage: vi.fn(),
    getAttachmentState: vi.fn(() => ({ refs: [] })),
    captureSubmission: vi.fn(() => ({
      text: "hello world",
      confirm,
      cancel,
    })),
  };

  return {
    attachmentsRef: { current: [] },
    pendingUploadsRef: { current: new Map() },
    setComposerAttachments: vi.fn(),
    basePath: "",
    canCreateDetached: false,
    canCreateInBackground: false,
    clientSummarySourceKey: "local",
    composerMuted: false,
    consumeSpeechAttribution: vi.fn(),
    creatingTemplateProject: false,
    creationViewOwner: {
      current: { active: true, sourceKey: "local", accountKey: null },
    },
    deferSpeechDelivery: vi.fn(() => false),
    displayDefaultsPending: false,
    draftControls:
      draftControls as unknown as NewSessionStartDeps["draftControls"],
    effectiveEffortLevel: "medium",
    effectivePermissionMode: "default",
    effectiveSandboxLevel: "none",
    effectiveSandboxNetworkFirewall: false,
    effectiveServiceTier: null,
    effectiveThinkingMode: "off",
    hasSelectedProviderModel: true,
    helperSideModel: "default",
    historyScope: null,
    isRecentSpeechAttribution: vi.fn(() => false),
    isStarting: false,
    launch: undefined,
    launchLock: launchLockFor(SUPERUSER_PRINCIPAL),
    machineControlEligible: false,
    machineControlSelected: false,
    navigate: vi.fn(),
    newSessionDraftKey: "new-session:proj-1",
    principal: { username: null },
    principalResolved: false,
    projectApp: undefined,
    projectInput: "/tmp/proj",
    projectPending: false,
    recapAfterSeconds: 0,
    resolvePendingAttachmentsForSession: vi.fn(async () => []),
    resolveProjectIdForSubmission: vi.fn(async () => "proj-1"),
    routedModel: undefined,
    routerAccountId: undefined,
    routerClaudeAiConnectors: false,
    routerPolicy: undefined,
    routerSelection: null,
    routerThinking: "off",
    selectedModel: "claude-sonnet-4-6",
    selectedPromptSuggestionMode: "off",
    selectedProvider: "claude",
    selectedProviderInfo: undefined,
    selectedRecapMode: "off",
    serverCapabilitiesPending: false,
    setAcceptedCreation: vi.fn(),
    setAcceptingText: vi.fn(),
    setInterimTranscript: vi.fn(),
    setIsStarting: vi.fn(),
    showToast: vi.fn(),
    sourceTransport: {
      fetch: transportFetch,
    } as unknown as NewSessionStartDeps["sourceTransport"],
    speechMessagePrefix: "",
    supportsInstalledMachineControl: false,
    supportsSessionSandboxing: false,
    t: ((key: string) => key) as NewSessionStartDeps["t"],
    templateProjectBusy: false,
    textareaRef: { current: null },
    versionInfo: {
      current: "0.12.0",
      latest: null,
      updateAvailable: false,
      capabilities: [SERVER_CAPABILITIES.sessionCreationAdmission.name],
    },
    ...rest,
  };
}

describe("startNewSession reconnect recovery", () => {
  beforeEach(() => {
    localStorage.clear();
    resetActingPrincipalQueryForTests();
    resetServerSettingsForTests();
    resetVersionQueryForTests();
    resetClientQueryControllerForTests();
  });

  afterEach(() => {
    localStorage.clear();
    resetActingPrincipalQueryForTests();
    resetServerSettingsForTests();
    resetVersionQueryForTests();
    resetClientQueryControllerForTests();
  });

  it("reports network error while offline and succeeds immediately after reconnect without page reload", async () => {
    let online = false;
    const alice: ActingPrincipal = {
      superuser: false,
      username: "alice",
      switched: false,
      locked: false,
      enabled: true,
      hasLimitedUsers: true,
      logoutRedirect: "stay",
    };
    const receipt: SessionCreationReceipt = {
      requestId: "req-1",
      sessionId: "sess-1",
      projectId: "proj-1",
      provider: "claude",
      creation: {
        state: "saved",
        attemptId: "attempt-1",
        updatedAt: "2026-12-03T18:00:00.000Z",
        delivery: "not-admitted",
      },
      serverTimestamp: 1700000000000,
    };

    const transportFetch = vi.fn(async (path: string) => {
      if (!online) throw new TypeError("Failed to fetch");
      if (path === "/settings") {
        return { settings: { limitedUsersEnabled: true } };
      }
      if (path === "/users/me") {
        return alice;
      }
      if (path === "/projects/proj-1/session-creations") {
        return receipt;
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const firstDeps = createDeps({
      transportFetch,
      principalResolved: false,
    });
    await startNewSession(firstDeps);

    // Offline attempt reports network failure, never the legacy-adapter refusal.
    expect(firstDeps.showToast).toHaveBeenCalledWith(
      "newSessionNetworkError",
      "error",
    );
    expect(firstDeps.navigate).not.toHaveBeenCalled();

    // Tunnel comes back up; user retries submit without reloading the page.
    online = true;
    const retryDeps = createDeps({
      transportFetch,
      principalResolved: false,
    });
    const started = await startNewSession(retryDeps);

    expect(started).toBe(true);
    expect(retryDeps.showToast).not.toHaveBeenCalled();
    expect(retryDeps.navigate).toHaveBeenCalledWith(
      "/projects/proj-1/sessions/sess-1",
      expect.anything(),
    );
  });

  it("sends the router identity in durable session admission", async () => {
    const receipt: SessionCreationReceipt = {
      requestId: "req-router",
      sessionId: "sess-router",
      projectId: "proj-1",
      provider: "claude",
      creation: {
        state: "saved",
        attemptId: "attempt-1",
        updatedAt: "2026-12-03T18:00:00.000Z",
        delivery: "not-admitted",
      },
      serverTimestamp: 1700000000000,
    };
    const transportFetch = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path === "/projects/proj-1/session-creations") return receipt;
      throw new Error(`Unexpected path: ${path}`);
    });
    const deps = createDeps({
      transportFetch,
      principalResolved: true,
      routedModel: "claude-sonnet-4-6",
      routerSelection: {
        sourceKey: "local",
        routerId: "work-router",
        poolId: "shared-pool",
        accountId: "account",
      },
      routerAccountId: "account",
      routerPolicy: "manual",
      versionInfo: {
        current: "0.15.2",
        latest: null,
        updateAvailable: false,
        capabilities: [
          SERVER_CAPABILITIES.sessionCreationAdmission.name,
          SERVER_CAPABILITIES.agentAuthRouter.name,
          SERVER_CAPABILITIES.agentAuthRouterMulti.name,
        ],
      },
    });
    expect(await startNewSession(deps)).toBe(true);
    expect(
      JSON.parse(transportFetch.mock.calls[0]?.[1]?.body as string),
    ).toMatchObject({
      routerId: "work-router",
      routerPoolId: "shared-pool",
      routerAccountId: "account",
    });
  });

  it("resolves missing versionInfo and principal on submit after an offline boot", async () => {
    const receipt: SessionCreationReceipt = {
      requestId: "req-2",
      sessionId: "sess-2",
      projectId: "proj-1",
      provider: "claude",
      creation: {
        state: "saved",
        attemptId: "attempt-1",
        updatedAt: "2026-12-03T18:00:00.000Z",
        delivery: "not-admitted",
      },
      serverTimestamp: 1700000000000,
    };
    const transportFetch = vi.fn(async (path: string) => {
      if (path === "/version") {
        return {
          current: "0.12.0",
          latest: null,
          updateAvailable: false,
          capabilities: [SERVER_CAPABILITIES.sessionCreationAdmission.name],
        };
      }
      if (path === "/settings") {
        return { settings: { limitedUsersEnabled: false } };
      }
      if (path === "/projects/proj-1/session-creations") {
        return receipt;
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const deps = createDeps({
      transportFetch,
      versionInfo: null,
      principalResolved: false,
    });
    const started = await startNewSession(deps);

    expect(started).toBe(true);
    expect(deps.showToast).not.toHaveBeenCalled();
    expect(deps.navigate).toHaveBeenCalledWith(
      "/projects/proj-1/sessions/sess-2",
      expect.anything(),
    );
  });
});
