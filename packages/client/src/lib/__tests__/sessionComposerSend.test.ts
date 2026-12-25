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
function openSend() {
  const spies = {
    confirmInputClear: vi.fn(),
    reconnectStream: vi.fn(),
    restoreFromStorage: vi.fn(),
    setIsCompacting: vi.fn(),
    setStatus: vi.fn(),
    showToast: vi.fn(),
  };
  const send = createSessionComposerSend({
    ...spies,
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
    processState: "idle",
    projectId: "project",
    rememberSentSubmission: vi.fn(),
    removePendingMessage: vi.fn(),
    sessionId: "session",
    setComposerAttachments: vi.fn(),
    setCorrectionDraft: vi.fn(),
    setProcessState: vi.fn(),
    setScrollTrigger: vi.fn(),
    sourceRuntime: { sourceKey: "host:test" },
    status: { owner: "self", processId: "old" },
    t: (key: string) => key,
    versionInfo: null,
  } as unknown as SessionComposerSendDeps);
  return { ...spies, send };
}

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
