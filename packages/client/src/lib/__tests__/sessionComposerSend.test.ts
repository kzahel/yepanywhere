import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import {
  createSessionComposerSend,
  type SessionComposerSendDeps,
} from "../sessionComposerSend";

vi.mock("../../api/client", () => ({
  api: { queueMessage: vi.fn(), resumeSession: vi.fn() },
}));

const queueMessage = vi.mocked(api.queueMessage);
const resumeSession = vi.mocked(api.resumeSession);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

const refused = (status: number, message: string) =>
  Object.assign(new Error(message), { status });

/** The send paths of an owned, idle session with an empty composer. */
function openSend({
  busy = false,
  stopped = false,
  current = "0.15.2",
  leftPage = false,
  worktreePath = undefined as string | undefined,
} = {}) {
  const spies = {
    setShowHandoffModal: vi.fn(),
    handleCustomCommand: vi.fn(() => true),
    navigate: vi.fn(),
    removePendingMessage: vi.fn(),
    setDraft: vi.fn(),
    setProcessState: vi.fn(),
    confirmInputClear: vi.fn(),
    reconnectStream: vi.fn(),
    restoreFromStorage: vi.fn(),
    setIsCompacting: vi.fn(),
    setStatus: vi.fn(),
    showToast: vi.fn(),
  };
  const send = createSessionComposerSend({
    ...spies,
    supportsRewind: true,
    captureCreationView: () => ({}),
    ownsCreationView: () => !leftPage,
    basePath: "/-/remote/host",
    addPendingMessage: () => ({ tempId: "temp-1" }),
    actualSessionId: "session",
    attachments: [],
    attachmentsRef: { current: [] },
    beginBeaconSubmission: () => vi.fn(),
    clearQuoteAnchors: vi.fn(),
    collectComposerAttachmentsForSubmission: async () => [],
    correctionDraft: null,
    draftControlsRef: { current: spies },
    effectiveProvider: "claude",
    getImplicitComposerThinking: () => undefined,
    getResumeSettings: () => ({}),
    isMessageDelivered: () => false,
    materializeComposerAttachments: async () => [],
    pendingUploadsRef: { current: new Map() },
    permissionMode: "default",
    processState: busy ? "in-turn" : "idle",
    projectId: "project",
    rememberSentSubmission: vi.fn(),
    session: { worktreePath },
    sessionId: "session",
    setComposerAttachments: vi.fn(),
    setCorrectionDraft: vi.fn(),
    setScrollTrigger: vi.fn(),
    sourceRuntime: { sourceKey: "host:test" },
    status: stopped ? { owner: "none" } : { owner: "self", processId: "old" },
    t: (key: string) => key,
    versionInfo: { current },
  } as unknown as SessionComposerSendDeps);
  return { ...spies, send };
}

it.each([
  "/new-task compact 60%\nFix the issue",
  "/clear 2\n  Keep indentation\nNext line",
])(
  "asks the server to admit a deferred task and keeps the draft on 409: %s",
  async (text) => {
    const session = openSend({ busy: true });
    queueMessage.mockRejectedValue(refused(409, "Requires an idle session"));
    await expect(
      session.send.handleQueue(text, {
        deliveryIntent: "deferred",
        composition: {},
      }),
    ).resolves.toBe(false);
    expect(session.handleCustomCommand).not.toHaveBeenCalled();
    expect(queueMessage.mock.calls[0]?.[1]).toBe(text);
    expect(queueMessage.mock.calls[0]?.[6]).toBe(true);
    expect(queueMessage.mock.calls[0]?.[8]?.deliveryIntent).toBe("deferred");
    expect(resumeSession).not.toHaveBeenCalled();
    expect(session.restoreFromStorage).toHaveBeenCalledOnce();
    expect(session.confirmInputClear).not.toHaveBeenCalled();
    expect(session.setProcessState).not.toHaveBeenCalled();
  },
);

it("keeps the active turn on a refused direct task", async () => {
  const session = openSend({ busy: true });
  queueMessage.mockRejectedValue(refused(409, "Requires an idle session"));
  await expect(session.send.handleSend("/new-task\nNext job")).resolves.toBe(
    false,
  );
  expect(session.setProcessState).not.toHaveBeenCalled();
  expect(session.restoreFromStorage).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "follows the session created by /clear with a prompt (stopped: %s)",
  async (stopped) => {
    const session = openSend({ stopped });
    const text = "/clear\nRestart here";
    const result = {
      sessionId: "fresh",
      serverTimestamp: Date.now(),
      queued: true as const,
    };
    resumeSession.mockResolvedValue(result);
    queueMessage.mockResolvedValue(result);
    await expect(session.send.handleSend(text)).resolves.toBe(true);
    expect(
      stopped
        ? resumeSession.mock.calls[0]?.[2]
        : queueMessage.mock.calls[0]?.[1],
    ).toBe(text);
    expect(session.setStatus).not.toHaveBeenCalled();
    expect(session.removePendingMessage).toHaveBeenCalledWith("temp-1");
    expect(session.confirmInputClear).toHaveBeenCalledOnce();
    expect(session.navigate).toHaveBeenCalledWith(
      "/-/remote/host/projects/project/sessions/fresh",
    );
  },
);

it.each([false, true])(
  "adopts the replacement process after a rewind (stopped: %s)",
  async (stopped) => {
    const session = openSend({ stopped });
    const receipt = {
      queued: true as const,
      sessionId: "session",
      processId: "replacement",
      serverTimestamp: Date.now(),
    };
    resumeSession.mockResolvedValue(receipt);
    queueMessage.mockResolvedValue(receipt);
    await expect(session.send.handleSend("/clear 2\nWork")).resolves.toBe(true);
    expect(session.setStatus).toHaveBeenCalledOnce();
    expect(session.navigate).not.toHaveBeenCalled();
  },
);

it("reconnects when the turn finishes before the queued task arrives", async () => {
  const session = openSend({ busy: true });
  queueMessage.mockResolvedValue({
    queued: true,
    sessionId: "session",
    processId: "replacement",
    serverTimestamp: Date.now(),
  });
  await expect(session.send.handleQueue("/clear 2\nWork")).resolves.toBe(true);
  expect(session.reconnectStream).toHaveBeenCalledOnce();
  expect(session.confirmInputClear).toHaveBeenCalledOnce();
});

it("does not pull a viewer back after leaving during a reset", async () => {
  const session = openSend({ leftPage: true });
  queueMessage.mockResolvedValue({
    queued: true,
    sessionId: "fresh",
    serverTimestamp: Date.now(),
  });
  await session.send.handleSend("/clear\nWork");
  expect(session.navigate).not.toHaveBeenCalled();
  expect(session.confirmInputClear).not.toHaveBeenCalled();
});

it("protects unsupported servers without changing local /clear", async () => {
  const session = openSend({ current: "0.15.1" });
  for (const text of ["/new-task\nGo", "/clear 2\nGo"]) {
    await session.send.handleSend(text);
    expect(session.setDraft).toHaveBeenLastCalledWith(text);
  }
  expect(session.handleCustomCommand).not.toHaveBeenCalled();
  await session.send.handleSend("/clear 2");
  expect(session.handleCustomCommand).toHaveBeenCalledWith("clear", "2");
  expect(queueMessage).not.toHaveBeenCalled();
  expect(resumeSession).not.toHaveBeenCalled();
});

// The retry must carry the first attempt's identity, or a server that did
// accept it would run the message twice.
it.each([
  [404, "No active process"],
  [410, "Process terminated"],
])(
  "resumes a send refused with %i under the same temp id and client time",
  async (status, message) => {
    const session = openSend();
    queueMessage.mockRejectedValue(refused(status, message));
    resumeSession.mockResolvedValue({
      processId: "resumed",
      serverTimestamp: Date.now(),
    } as Awaited<ReturnType<typeof api.resumeSession>>);

    await expect(session.send.handleSend("hello")).resolves.toBe(true);

    const first = queueMessage.mock.calls[0]!;
    const retry = resumeSession.mock.calls[0]!;
    expect(retry[2]).toBe("hello");
    expect(retry[5]).toBe("temp-1");
    expect(retry[5]).toBe(first[4]);
    expect(retry[6]).toEqual(expect.any(Number));
    expect(retry[6]).toBe(first[7]);
    expect(session.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "self", processId: "resumed" }),
    );
    expect(session.confirmInputClear).toHaveBeenCalledOnce();
    expect(session.showToast).not.toHaveBeenCalled();
  },
);

it("keeps the draft when the resume retry fails too", async () => {
  const session = openSend();
  queueMessage.mockRejectedValue(refused(404, "No active process"));
  resumeSession.mockRejectedValue(refused(500, "Still down"));

  await expect(session.send.handleSend("hello")).resolves.toBe(false);
  expect(session.restoreFromStorage).toHaveBeenCalledOnce();
  expect(session.confirmInputClear).not.toHaveBeenCalled();
  expect(session.showToast).toHaveBeenCalledOnce();
});

it("follows a restarted process: adopts its id and reconnects the stream", async () => {
  const session = openSend();
  queueMessage.mockResolvedValue({
    queued: true,
    restarted: true,
    compactQueued: true,
    processId: "restarted",
    serverTimestamp: Date.now(),
  } as Awaited<ReturnType<typeof api.queueMessage>>);

  await expect(session.send.handleSend("hello")).resolves.toBe(true);
  const adopt = session.setStatus.mock.calls[0]?.[0] as (
    previous: object,
  ) => object;
  expect(adopt({ owner: "self", processId: "old" })).toEqual({
    owner: "self",
    processId: "restarted",
  });
  expect(session.reconnectStream).toHaveBeenCalledOnce();
  expect(session.setIsCompacting).toHaveBeenCalledWith(true);
});

it("offers the main project when a send finds the session's worktree deleted", async () => {
  const session = openSend({ stopped: true, worktreePath: "/app-feature" });
  resumeSession.mockRejectedValue(
    Object.assign(refused(409, "gone"), { reason: "project-folder-missing" }),
  );
  await expect(session.send.handleSend("go on")).resolves.toBe(false);
  // The message stays in the composer while the user decides.
  expect(session.restoreFromStorage).toHaveBeenCalledOnce();
  expect(session.setShowHandoffModal).not.toHaveBeenCalled();
  expect(session.showToast).toHaveBeenCalledExactlyOnceWith(
    "sessionSendFailed",
    "error",
    { label: "sessionContinueInMainProject", onClick: expect.any(Function) },
  );
  session.showToast.mock.lastCall?.[2]?.onClick();
  expect(session.setShowHandoffModal).toHaveBeenCalledWith(true);
});
