// @vitest-environment jsdom
import { canonicalizeSkillInvocations } from "@yep-anywhere/shared";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import {
  getBtwRequestFromMessages,
  getBtwTranscriptTurns,
  messageContentToBtwLiveText,
  truncateBtwPreview,
} from "../../lib/btwAsideTranscript";
import type {
  GetSessionInput,
  GetSessionResult,
  YaSourceRuntime,
} from "../../lib/sourceRuntimeTypes";
import type { Message } from "../../types";
import {
  buildBtwAsideFollowupPrompt,
  buildBtwAsideInitialPrompt,
  providerSupportsBtwAsideFork,
  useBtwAsides,
} from "../useBtwAsides";

/** Reads must name it, or they go to whichever source is selected by then. */
const OWN_TRANSPORT = {} as YaSourceRuntime["transport"];

function sourceRuntimeWith(getSession: unknown) {
  return {
    api: { getSession } as YaSourceRuntime["api"],
    transport: OWN_TRANSPORT,
  };
}

describe("useBtwAsides helpers", () => {
  it("keeps provider fork support explicit", () => {
    expect(providerSupportsBtwAsideFork("claude")).toBe(true);
    expect(providerSupportsBtwAsideFork("codex")).toBe(true);
    expect(providerSupportsBtwAsideFork("codex-oss")).toBe(true);
    expect(providerSupportsBtwAsideFork("opencode")).toBe(false);
    expect(providerSupportsBtwAsideFork(undefined)).toBe(false);
  });

  it("builds parseable initial and follow-up side prompts", () => {
    const initial = buildBtwAsideInitialPrompt("Check the route split");
    const followup = buildBtwAsideFollowupPrompt("Check the focused test");

    expect(initial).toContain("[YA /btw aside]");
    expect(initial).toContain("[Side request]\nCheck the route split");
    expect(followup).toContain("[YA /btw aside]");
    expect(followup).toContain("[Side request]\nCheck the focused test");
    expect(
      getBtwRequestFromMessages([{ type: "user", content: initial }]),
    ).toBe("Check the route split");
    expect(
      getBtwRequestFromMessages([{ type: "user", content: followup }]),
    ).toBe("Check the focused test");
  });

  it("derives aside transcript turns from prompt-marked messages", () => {
    const messages: Message[] = [
      { id: "parent", type: "assistant", content: "Parent setup" },
      {
        uuid: "user-1",
        type: "user",
        content: buildBtwAsideInitialPrompt("Inspect the sidebar"),
      },
      {
        uuid: "assistant-1",
        type: "assistant",
        content: [
          { type: "text", text: "Found the state owner." },
          { type: "tool_use", name: "Read", input: { file_path: "a.ts" } },
        ],
      },
      {
        uuid: "user-2",
        type: "user",
        content: buildBtwAsideFollowupPrompt("Check the tests"),
      },
      {
        uuid: "assistant-2",
        type: "assistant",
        message: { role: "assistant", content: "Tests look focused." },
      },
    ];

    expect(getBtwTranscriptTurns(messages)).toEqual([
      {
        id: "user-1-user",
        role: "user",
        text: "Inspect the sidebar",
      },
      {
        id: "assistant-1-assistant",
        role: "assistant",
        text: "Found the state owner.\nUsing Read: a.ts",
      },
      {
        id: "user-2-user",
        role: "user",
        text: "Check the tests",
      },
      {
        id: "assistant-2-assistant",
        role: "assistant",
        text: "Tests look focused.",
      },
    ]);
  });

  it("formats live text previews for non-text assistant blocks", () => {
    expect(
      messageContentToBtwLiveText([
        { type: "thinking", thinking: "Thinking about a route split" },
        { type: "tool_use", name: "Grep", input: { query: "btw" } },
      ]),
    ).toBe("Thinking: Thinking about a route split\nUsing Grep: btw");
  });

  it("retains a migrated question and answer before /btw follow-ups", () => {
    const messages: Message[] = [
      { id: "parent", type: "assistant", content: "Inherited parent answer" },
      {
        id: "question",
        type: "user",
        content: "[YA question aside test-id]\nInstructions\n[Question]\nWhy?",
      },
      { id: "answer", type: "assistant", content: "The original answer" },
    ];
    expect(getBtwRequestFromMessages(messages)).toBe("Why?");
    messages.push(
      {
        id: "followup",
        type: "user",
        content: buildBtwAsideFollowupPrompt("What next?"),
      },
      { id: "next-answer", type: "assistant", content: "The next step" },
    );
    expect(getBtwTranscriptTurns(messages)).toEqual([
      { id: "question-user", role: "user", text: "Why?" },
      {
        id: "answer-assistant",
        role: "assistant",
        text: "The original answer",
      },
      { id: "followup-user", role: "user", text: "What next?" },
      { id: "next-answer-assistant", role: "assistant", text: "The next step" },
    ]);
  });

  it("normalizes and truncates preview text", () => {
    expect(truncateBtwPreview("  one\n\n two\tthree  ")).toBe("one two three");
    expect(truncateBtwPreview("x".repeat(710))).toHaveLength(700);
  });
});

describe("/btw aside poll ownership", () => {
  const POLL_MS = 1500;
  let replies: Array<(owner: "self" | "none") => void>;
  let getSession: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    replies = [];
    vi.spyOn(api, "cloneSession").mockResolvedValue({
      sessionId: "aside-session",
      messageCount: 0,
      clonedFrom: "parent",
      provider: "claude",
    });
    vi.spyOn(api, "resumeSession").mockResolvedValue({
      processId: "aside-process",
      permissionMode: "default",
      modeVersion: 1,
      serverTimestamp: 0,
    });
    vi.spyOn(api, "interruptProcess").mockResolvedValue({
      interrupted: true,
      supported: true,
    });
    getSession = vi.fn(
      () =>
        new Promise<GetSessionResult>((resolve) => {
          replies.push((owner) =>
            resolve({
              session: { id: "aside-session" },
              ownership:
                owner === "none"
                  ? { owner: "none" }
                  : { owner: "self", processId: "aside-process" },
              messages: [{ type: "assistant", content: `answer ${owner}` }],
            } as unknown as GetSessionResult),
          );
        }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function startPolledAside() {
    const sourceRuntime = sourceRuntimeWith(getSession);
    const hook = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        useBtwAsides({
          basePath: "",
          projectId: "project",
          sessionId,
          actualSessionId: sessionId,
          locationSearch: "",
          sourceRuntime,
          effectiveProvider: "claude",
          isWideScreen: true,
          permissionMode: "default",
          liveModel: undefined,
          sessionModel: undefined,
          sessionExecutor: undefined,
          parentSessionId: null,
          showToast: vi.fn(),
          onNavigateToParentAside: vi.fn(),
        }),
      { initialProps: { sessionId: "parent" } },
    );
    await act(async () => {
      hook.result.current.startBtwAside("Check the route split");
    });
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
    expect(getSession).toHaveBeenCalledTimes(1);
    return hook;
  }

  async function reply(owner: "self" | "none") {
    await act(async () => {
      replies.shift()?.(owner);
    });
  }

  async function expectNoFurtherPolls(calls: number) {
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS * 10));
    expect(getSession).toHaveBeenCalledTimes(calls);
  }

  it("stops when the hook unmounts, even with a request in flight", async () => {
    const hook = await startPolledAside();
    hook.unmount();
    await reply("self");
    await expectNoFurtherPolls(1);
  });

  it("stops when the session changes", async () => {
    const hook = await startPolledAside();
    await reply("self");
    expect(hook.result.current.stickyBtwAsides[0]?.status).toBe("running");
    hook.rerender({ sessionId: "other" });
    await expectNoFurtherPolls(1);
  });

  it("stops when the aside is stopped and drops the late reply", async () => {
    const hook = await startPolledAside();
    const asideId = hook.result.current.stickyBtwAsides[0]?.id ?? "";
    await act(() => hook.result.current.handleStopBtwAside(asideId));
    await reply("none");
    const aside = hook.result.current.historyBtwAsides[0];
    expect(aside?.status).toBe("stopped");
    expect(aside?.preview).toBeUndefined();
    await expectNoFurtherPolls(1);
  });

  it("stops when the asides are reset", async () => {
    const hook = await startPolledAside();
    await reply("self");
    act(() => hook.result.current.resetBtwAsides());
    await expectNoFurtherPolls(1);
  });
});

describe("/btw aside bounded transcript reads", () => {
  const POLL_MS = 1500;
  /** The saved aside session, starting with the rows cloned from the parent. */
  let saved: Message[];
  let owner: "self" | "none";
  let requests: GetSessionInput[];
  let failNextRead: boolean;

  const user = (uuid: string, content: string): Message => ({
    uuid,
    type: "user",
    content,
  });
  const assistant = (uuid: string, content: string): Message => ({
    uuid,
    type: "assistant",
    content,
  });
  const initial = (uuid: string, request: string) =>
    user(uuid, buildBtwAsideInitialPrompt(request));
  const followup = (uuid: string, request: string) =>
    user(uuid, buildBtwAsideFollowupPrompt(request));

  /**
   * The session-detail route's contract: a found cursor returns the rows after
   * it without pagination; a missed one, like a tail read, returns the newest
   * window with it.
   */
  async function getSession(input: GetSessionInput): Promise<GetSessionResult> {
    requests.push(input);
    if (failNextRead) {
      failNextRead = false;
      throw new Error("read failed");
    }
    let messages = saved;
    let pagination: unknown;
    if (!input.fullHistory) {
      const anchor = input.afterMessageId
        ? saved.findIndex((row) => row.uuid === input.afterMessageId)
        : -1;
      if (anchor >= 0) {
        messages = saved.slice(anchor + 1);
      } else {
        const turnStarts = saved.flatMap((row, index) =>
          row.type === "user" ? [index] : [],
        );
        messages = saved.slice(turnStarts.at(-(input.tailTurns ?? 1)) ?? 0);
        pagination = { hasOlderMessages: messages.length < saved.length };
      }
    }
    return {
      session: { id: "aside-session", title: "/btw aside" },
      ownership:
        owner === "none"
          ? { owner: "none" }
          : { owner: "self", processId: "aside-process" },
      messages: messages.map((row) => ({ ...row })),
      pagination,
    } as unknown as GetSessionResult;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    owner = "self";
    requests = [];
    failNextRead = false;
    saved = [
      user("parent-1", "Parent request"),
      assistant("parent-2", "Parent answer"),
      user("parent-3", "Second parent request"),
      assistant("parent-4", "Second parent answer"),
    ];
    vi.spyOn(api, "cloneSession").mockImplementation(async () => ({
      sessionId: "aside-session",
      messageCount: saved.length,
      clonedFrom: "parent",
      provider: "claude",
    }));
    vi.spyOn(api, "resumeSession").mockResolvedValue({
      processId: "aside-process",
      permissionMode: "default",
      modeVersion: 1,
      serverTimestamp: 0,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const request of requests)
      expect(request.transport).toBe(OWN_TRANSPORT);
  });

  function renderAsides(locationSearch = "") {
    const sourceRuntime = sourceRuntimeWith(getSession);
    const showToast = vi.fn();
    const { result } = renderHook(() =>
      useBtwAsides({
        basePath: "",
        projectId: "project",
        sessionId: "parent",
        actualSessionId: "parent",
        locationSearch,
        sourceRuntime,
        effectiveProvider: "claude",
        isWideScreen: true,
        permissionMode: "default",
        liveModel: undefined,
        sessionModel: undefined,
        sessionExecutor: undefined,
        parentSessionId: null,
        showToast,
        onNavigateToParentAside: vi.fn(),
      }),
    );
    const aside = () => {
      const current =
        result.current.stickyBtwAsides[0] ?? result.current.historyBtwAsides[0];
      if (!current) throw new Error("no aside");
      return current;
    };
    return {
      aside,
      shown: () =>
        (aside().turns ?? []).map((turn) => `${turn.role}: ${turn.text}`),
      start: (text: string) =>
        act(async () => {
          result.current.startBtwAside(text);
        }),
      followUp: (text: string) =>
        act(() => result.current.runBtwAsideTurn(aside(), text, false)),
      poll: () => act(() => vi.advanceTimersByTimeAsync(POLL_MS)),
    };
  }

  function expectBoundedReads() {
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.fullHistory).toBeUndefined();
      expect(request.afterMessageId ?? request.tailTurns).toBeDefined();
    }
  }

  it("shows only the aside's turns and then reads after its cursor", async () => {
    const view = renderAsides();
    await view.start("Why?");

    // The prompt is not saved yet, so the tail is still the parent's.
    await view.poll();
    expect(requests.at(-1)?.tailTurns).toBe(2);
    expect(view.shown()).toEqual(["user: Why?"]);
    expect(view.aside().preview).toBeUndefined();
    expect(view.aside().responses).toEqual([]);

    saved.push(initial("ask", "Why?"), assistant("answer-1", "Because"));
    await view.poll();
    expect(view.shown()).toEqual(["user: Why?", "assistant: Because"]);

    // The newest answer grows under its ID while a later row arrives.
    saved.splice(-1, 1, assistant("answer-1", "Because of the cache."));
    saved.push(assistant("answer-2", "Report: done."));
    owner = "none";
    await view.poll();
    expect(requests.at(-1)?.afterMessageId).toBe("ask");
    expect(view.shown()).toEqual([
      "user: Why?",
      "assistant: Because of the cache.",
      "assistant: Report: done.",
    ]);
    expect(view.aside()).toMatchObject({
      status: "complete",
      preview: "Report: done.",
      responses: ["Because of the cache.", "Report: done."],
    });
    expectBoundedReads();
  });

  it("keeps earlier turns through repeated follow-ups", async () => {
    const view = renderAsides();
    await view.start("Start");
    saved.push(initial("ask", "Start"), assistant("answer-1", "One"));
    await view.poll();

    await view.followUp("continue");
    // The previous turn's last row lands before the follow-up is saved.
    saved.push(assistant("answer-1b", "One, finished"));
    await view.poll();
    expect(view.shown()).toEqual([
      "user: Start",
      "assistant: One",
      "assistant: One, finished",
      "user: continue",
    ]);

    saved.push(followup("next-1", "continue"), assistant("answer-2", "Two"));
    await view.poll();
    await view.followUp("continue");
    await view.poll();
    saved.push(followup("next-2", "continue"), assistant("answer-3", "Three"));
    await view.poll();
    await view.poll();

    expect(view.shown()).toEqual([
      "user: Start",
      "assistant: One",
      "assistant: One, finished",
      "user: continue",
      "assistant: Two",
      "user: continue",
      "assistant: Three",
    ]);
    // Only the first read lacked a cursor.
    expect(requests.map((request) => !!request.afterMessageId)).toEqual([
      false,
      ...requests.slice(1).map(() => true),
    ]);
    expectBoundedReads();
  });

  it("joins a replacement window after saved rows change their IDs", async () => {
    const view = renderAsides();
    await view.start("Start");
    saved.push(initial("live-ask", "Start"), assistant("live-1", "One"));
    await view.poll();
    await view.followUp("continue");
    saved.push(followup("live-next", "continue"), assistant("live-2", "Two"));
    await view.poll();
    await view.followUp("continue");

    // The cursor is gone, and the window it falls back to starts at the
    // second turn. The third turn has the same text and is not saved yet.
    saved = saved.map((row) => ({
      ...row,
      uuid: row.uuid?.replace("live-", "saved-"),
    }));
    await view.poll();
    const twoTurns = [
      "user: Start",
      "assistant: One",
      "user: continue",
      "assistant: Two",
      "user: continue",
    ];
    expect(requests.at(-1)?.afterMessageId).toBe("live-next");
    expect(view.shown()).toEqual(twoTurns);

    saved.push(followup("saved-last", "continue"), assistant("last", "Three"));
    await view.poll();
    expect(requests.at(-1)?.afterMessageId).toBe("saved-next");
    expect(view.shown()).toEqual([...twoTurns, "assistant: Three"]);

    // Again, with a window holding only the last of the two equal requests.
    saved = saved.map((row) => ({ ...row, uuid: `renamed-${row.uuid}` }));
    await view.poll();
    expect(view.shown()).toEqual([...twoTurns, "assistant: Three"]);
    expectBoundedReads();
  });

  it("reads the tail again after a failed cursor read", async () => {
    const view = renderAsides();
    await view.start("Start");
    saved.push(initial("ask", "Start"), assistant("answer-1", "One"));
    await view.poll();
    await view.followUp("Next");
    saved.push(followup("next", "Next"), assistant("answer-2", "Two"));

    failNextRead = true;
    await view.poll();
    expect(requests.at(-1)?.afterMessageId).toBe("ask");
    await view.poll();
    expect(requests.at(-1)?.tailTurns).toBe(3);
    expect(view.shown()).toEqual([
      "user: Start",
      "assistant: One",
      "user: Next",
      "assistant: Two",
    ]);
    await view.poll();
    expect(requests.at(-1)?.afterMessageId).toBe("next");
    expectBoundedReads();
  });

  it.each([
    ["Claude's newline", "\n"],
    [
      "the server's rule and time markers",
      "\n\n[sent 2026-12-24T10:00:00.000Z]\n\n--------\n\n(45s later)\n\n",
    ],
  ])("settles follow-ups saved as one row, joined by %s", async (_, join) => {
    const view = renderAsides();
    await view.start("Start");
    saved.push(initial("ask", "Start"), assistant("answer-1", "One"));
    await view.poll();
    await view.followUp("Second");
    await view.followUp("Third");
    await view.poll();
    expect(view.shown().slice(-2)).toEqual(["user: Second", "user: Third"]);

    saved.push(
      user(
        "merged",
        ["Second", "Third"].map(buildBtwAsideFollowupPrompt).join(join),
      ),
      assistant("answer-2", "Both"),
    );
    const settled = [
      "user: Start",
      "assistant: One",
      "user: Second",
      "user: Third",
      "assistant: Both",
    ];
    await view.poll();
    expect(view.shown()).toEqual(settled);
    expect(view.aside().turns?.some((turn) => turn.pending)).toBe(false);
    await view.poll();
    expect(view.shown()).toEqual(settled);
    expect(requests.at(-1)?.afterMessageId).toBe("merged");
    expectBoundedReads();
  });

  it.each([
    ["$", "/code-review the diff", "$code-review the diff"],
    ["$", "Use /code-review on this", "Use $code-review on this"],
    ["$", "$Code-Review x", "$code-review x"],
    ["/", "/review the diff", "/code-review the diff"],
    ["/", "please run /review", "please run /code-review"],
  ] as const)(
    "with %s skills, answers %s saved as %s",
    async (prefix, typed, kept) => {
      const view = renderAsides();
      await view.start(typed);
      const { text } = canonicalizeSkillInvocations(
        buildBtwAsideInitialPrompt(typed),
        [
          {
            name: "code-review",
            description: "",
            invocation: { kind: "skill", prefix, aliases: ["review"] },
          },
        ],
      );
      saved.push(user("ask", text), assistant("answer", "Looks good"));
      await view.poll();
      expect(view.shown()).toEqual([`user: ${kept}`, "assistant: Looks good"]);
      expect(view.aside().turns?.some((turn) => turn.pending)).toBe(false);
      expectBoundedReads();
    },
  );

  it("drops a trailing answer the session replaced or withdrew", async () => {
    const view = renderAsides();
    await view.start("Start");
    saved.push(initial("ask", "Start"), assistant("draft", "Partial"));
    await view.poll();
    await view.followUp("Next");

    saved.splice(-1, 1, assistant("final", "Complete"));
    await view.poll();
    expect(view.shown()).toEqual([
      "user: Start",
      "assistant: Complete",
      "user: Next",
    ]);

    saved.pop();
    await view.poll();
    expect(view.shown()).toEqual(["user: Start", "user: Next"]);
    expect(view.aside().responses).toEqual([]);
    expect(view.aside().preview).toBeUndefined();
    expectBoundedReads();
  });

  it.each([
    ["continue with the sidebar", "continue"],
    ["check /src/a.ts", "check /src/b.ts"],
  ])(
    "leaves out an inherited aside asking %s from %s",
    async (old, request) => {
      saved = [initial("old-ask", old), assistant("old-answer", "Old answer")];
      const view = renderAsides();
      await view.start(request);
      await view.poll();
      expect(view.shown()).toEqual([`user: ${request}`]);

      saved.push(initial("ask", request), assistant("answer", "New answer"));
      await view.poll();
      expect(view.shown()).toEqual([
        `user: ${request}`,
        "assistant: New answer",
      ]);
      expectBoundedReads();
    },
  );

  it("continues a reopened aside from its last row", async () => {
    saved.push(initial("ask", "Start"), assistant("answer-1", "One"));
    owner = "none";
    const view = renderAsides("?btw=aside-session");
    await act(async () => {});
    expect(view.shown()).toEqual(["user: Start", "assistant: One"]);
    requests = [];

    owner = "self";
    await view.followUp("Next");
    saved.push(followup("next", "Next"), assistant("answer-2", "Two"));
    await view.poll();
    expect(requests.at(-1)?.afterMessageId).toBe("ask");
    expect(view.shown()).toEqual([
      "user: Start",
      "assistant: One",
      "user: Next",
      "assistant: Two",
    ]);
    expectBoundedReads();
  });
});
