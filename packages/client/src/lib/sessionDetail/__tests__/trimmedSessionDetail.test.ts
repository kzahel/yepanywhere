import {
  CODEX_TOOL_CORRELATION_FIELD,
  SERVER_CAPABILITIES,
} from "@yep-anywhere/shared";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setConversationViewPreference } from "../../../hooks/useConversationView";
import { projectTranscriptMessages } from "@yep-anywhere/shared/transcript/messageProjection";
import type { ContentBlock, Message } from "../../../types";
import { UI_KEYS } from "../../storageKeys";
import {
  applyVersionSnapshot,
  resetVersionQueryForTests,
  VERSION_QUERY_KEY,
} from "../../versionQuery";
import {
  prompt,
  thinking,
  toolCall,
  toolResult,
  longText,
  trimmingRuntime,
  trimWindow,
  TrimmingServer,
  TRIMMED_SOURCE_KEY,
} from "../__fixtures__/trimmingServer";
import { createConversationDetailView } from "../conversationDetailView";
import { selectSessionDetailMessages } from "../selectors";
import { loadOlderHistory } from "../olderHistoryLoad";
import { createSessionDetailCoordinator } from "../sessionDetailCoordinator";

const WINDOW = { projectId: "proj-1", sessionId: "sess-1", tailCompactions: 2 };

function advertise(...capabilities: string[]): void {
  applyVersionSnapshot(
    { current: "0.15.2", capabilities } as never,
    {
      sourceKey: TRIMMED_SOURCE_KEY,
      key: VERSION_QUERY_KEY,
      coverage: {},
      requestStartedAt: Date.now(),
    } as never,
  );
}

function setDeveloperFlag(enabled: boolean): void {
  localStorage.setItem(
    UI_KEYS.developerMode,
    JSON.stringify({ trimmedConversationLoadingEnabled: enabled }),
  );
  window.dispatchEvent(
    new StorageEvent("storage", { key: UI_KEYS.developerMode }),
  );
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function open(server: TrimmingServer) {
  const runtime = trimmingRuntime(server);
  const detail = createSessionDetailCoordinator({
    entryKey: {
      sourceKey: TRIMMED_SOURCE_KEY,
      projectId: "proj-1",
      sessionId: "sess-1",
    },
    runtime,
    detailView: createConversationDetailView(TRIMMED_SOURCE_KEY),
  });
  const release = detail.retain();
  const rows = () => detail.readSelected(selectSessionDetailMessages) ?? [];
  const row = (id: string) => rows().find((item) => getMessageId(item) === id);
  return {
    detail,
    release,
    rows,
    row,
    ids: () => rows().map(getMessageId),
    trimmed: () => rows().filter(isBodyTrimmed).map(getMessageId),
    load: async () => {
      detail.beginInitialLoad().completeReveal({
        processMessage: () => {},
        processSubagentMessage: () => {},
      });
      detail.applyInitialLoad(await detail.loadDetail(WINDOW));
    },
  };
}

/** What a row says, without the bookkeeping merges add. */
function bodyOf(message: Message | undefined) {
  return {
    content: message?.message?.content,
    result: message?.toolUseResult,
    trimmed: isBodyTrimmed(message ?? {}),
  };
}

const TURN = [
  prompt("ask", 0),
  thinking("think", 1),
  toolCall("a", 2),
  toolResult("a", 3),
  toolCall("b", 4),
  toolResult("b", 5),
  // The newest two thoughts stay whole, so only the first one is trimmed.
  thinking("think-2", 6),
  thinking("think-3", 7),
];
const TURN_TRIMMED_IDS = ["think", "a-use", "a-result", "b-use", "b-result"];

beforeEach(() => {
  localStorage.clear();
  setConversationViewPreference(true);
  setDeveloperFlag(true);
  advertise(SERVER_CAPABILITIES.condensedSessionDetail.name);
});

afterEach(() => {
  setDeveloperFlag(false);
  resetVersionQueryForTests();
  localStorage.clear();
});

describe("requesting a trimmed window", () => {
  const views = async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.detail.loadDetail(WINDOW);
    await session.detail.loadDetail({ ...WINDOW, beforeMessageId: "a-use" });
    await session.detail.loadDetail({ ...WINDOW, afterMessageId: "a-use" });
    return server.windowRequests.map((request) => request.view);
  };

  it("trims windows and older pages, never a catch-up", async () => {
    expect(await views()).toEqual(["conversation", "conversation", undefined]);
  });

  it("sends today's request when any one condition is off", async () => {
    setDeveloperFlag(false);
    expect(await views()).toEqual([undefined, undefined, undefined]);
    setDeveloperFlag(true);

    setConversationViewPreference(false);
    expect(await views()).toEqual([undefined, undefined, undefined]);
    setConversationViewPreference(true);

    localStorage.setItem(UI_KEYS.workflowTags, "true");
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: UI_KEYS.workflowTags,
        newValue: "true",
      }),
    );
    expect(await views()).toEqual([undefined, undefined, undefined]);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: UI_KEYS.workflowTags,
        newValue: "false",
      }),
    );

    advertise("some-other-capability");
    expect(await views()).toEqual([undefined, undefined, undefined]);
  });

  it("asks an older server for nothing new, even to complete old rows", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    advertise();
    const reload = vi.fn(async () => {
      session.detail.applyFullTailReconciliation(
        await session.detail.loadDetail(WINDOW),
      );
    });
    session.detail.onFullWindowNeeded(reload);

    expect(await session.detail.hydration.hydrate(["a-use"])).toBe(false);
    await flush();

    expect(server.hydrations).toEqual([]);
    expect(server.windowRequests.at(-1)?.view).toBeUndefined();
    expect(session.trimmed()).toEqual([]);
    expect(session.ids()).toEqual(TURN.map(getMessageId));
  });
});

describe("full always wins", () => {
  it("keeps a live body when its trimmed durable copy arrives, with new metadata", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    const live = toolResult("c", 9);
    session.detail.applyStreamMessage(toolCall("c", 8));
    session.detail.applyStreamMessage(live);

    session.detail.dispatch({
      type: "applyCatchupMessages",
      messages: trimWindow([
        toolCall("c", 8),
        { ...live, rewoundGroupId: "g1" },
      ]),
    });

    expect(bodyOf(session.row("c-result"))).toEqual(bodyOf(live));
    expect(session.row("c-result")).toMatchObject({
      _source: "jsonl",
      rewoundGroupId: "g1",
    });
  });

  it("takes the whole body from a full copy, leaving nothing trimmed behind", async () => {
    const session = open(new TrimmingServer(TURN));
    await session.load();
    // A complete copy without a structured result must not inherit the stub.
    const { toolUseResult: _stub, ...full } = toolResult("a", 3);
    session.detail.dispatch({ type: "applyCatchupMessages", messages: [full] });

    expect(session.row("a-result")).not.toHaveProperty("toolUseResult");
    expect(session.row("a-result")).not.toHaveProperty("_bodyTrimmed");
    expect(session.ids()).toEqual(TURN.map(getMessageId));
  });

  it("completes a trimmed row from a replay that is otherwise discarded", async () => {
    for (const provider of ["claude", "codex", "opencode"] as const) {
      const session = open(new TrimmingServer(TURN, provider));
      await session.load();
      session.detail.applyStreamMessage(
        { ...toolResult("a", 3), isReplay: true },
        { fromBufferedReplay: true },
      );
      expect(bodyOf(session.row("a-result"))).toEqual(
        bodyOf(toolResult("a", 3)),
      );
      expect(session.row("a-result")?._source).toBe("jsonl");
      expect(session.ids()).toEqual(TURN.map(getMessageId));
    }
  });

  it("does not take an unfinished or differently built copy for the full one", async () => {
    const session = open(new TrimmingServer(TURN));
    await session.load();
    session.detail.applyStreamMessage({
      ...thinking("think", 1),
      _isStreaming: true,
    });
    session.detail.dispatch({
      type: "upsertStreamingPlaceholder",
      message: { ...thinking("think", 1), _isStreaming: true },
    });
    session.detail.applyStreamMessage({
      ...toolCall("a", 2),
      message: { role: "assistant", content: [] },
    });
    expect(session.trimmed()).toEqual(TURN_TRIMMED_IDS);
  });

  it("carries loaded bodies through a trimmed window replacement", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    const expanded = session.detail.hydration.hydrate(["a-use", "a-result"]);
    await flush();
    server.hydrations[0]?.answer();
    expect(await expanded).toBe(true);

    server.transcript = [...TURN, toolCall("c", 8), toolResult("c", 9)];
    session.detail.applyFullTailReconciliation(
      await session.detail.loadDetail(WINDOW),
    );

    expect(bodyOf(session.row("a-result"))).toEqual(bodyOf(toolResult("a", 3)));
    expect(session.trimmed()).toEqual([
      "think",
      "b-use",
      "b-result",
      "c-use",
      "c-result",
    ]);
  });

  it("keeps the fuller of two trimmed copies", async () => {
    const session = open(new TrimmingServer(TURN));
    await session.load();
    const blocks = [thinking("mixed"), toolCall("m")].flatMap(
      (row) => row.message?.content as ContentBlock[],
    );
    const rows = [
      {
        ...thinking("mixed", 8),
        message: { role: "assistant", content: blocks },
      },
      toolResult("m", 9),
    ] as Message[];
    // Newest at first, then old: the same row keeps its thought only once.
    const newest = trimWindow(rows);
    const old = trimWindow([...rows, thinking("n1", 10), thinking("n2", 11)]);
    expect([newest[0], old[0]].every((row) => isBodyTrimmed(row!))).toBe(true);
    expect(bodyOf(newest[0])).not.toEqual(bodyOf(old[0]));
    for (const messages of [newest, old]) {
      session.detail.dispatch({ type: "applyCatchupMessages", messages });
    }
    expect(bodyOf(session.row("mixed"))).toEqual(bodyOf(newest[0]));
  });
});

describe("matching trimmed rows across IDs", () => {
  it("keeps distinct OpenCode thinking apart once their text is gone", async () => {
    const session = open(
      new TrimmingServer(
        [
          prompt("ask"),
          thinking("t1", 1),
          thinking("t2", 1),
          thinking("t3", 2),
          thinking("t4", 2),
        ],
        "opencode",
      ),
    );
    await session.load();
    expect(session.trimmed()).toEqual(["t1", "t2"]);
    expect(session.ids()).toEqual(["ask", "t1", "t2", "t3", "t4"]);
  });

  it("recognizes a live OpenCode call whose durable copy is trimmed", async () => {
    const session = open(new TrimmingServer(TURN, "opencode"));
    await session.load();
    session.detail.applyStreamMessage(
      { ...toolCall("b", 4), uuid: "live-b" },
      { fromBufferedReplay: true },
    );
    expect(session.ids()).toEqual(TURN.map(getMessageId));
  });

  it("gives a trimmed OpenCode result the replay its call ID names", async () => {
    // OpenCode's live tool messages carry no timestamp, and the client makes up
    // their message IDs. The durable call shares a row with other blocks.
    const thought = thinking("msg-1", 1).message?.content as ContentBlock[];
    const call = toolCall("a").message?.content as ContentBlock[];
    const output = toolResult("a", 2);
    const session = open(
      new TrimmingServer(
        [
          prompt("ask"),
          {
            ...toolCall("a", 1),
            uuid: "msg-1",
            message: { role: "assistant", content: [...thought, ...call] },
          },
          { ...output, uuid: "msg-1:a:result" },
        ],
        "opencode",
      ),
    );
    await session.load();
    expect(session.trimmed()).toEqual(["msg-1", "msg-1:a:result"]);

    const frame = ({ timestamp: _none, ...row }: Message, uuid: string) =>
      session.detail.applyStreamMessage(
        { ...row, uuid },
        { fromBufferedReplay: true },
      );
    frame(toolCall("a"), "made-up-1");
    frame(output, "made-up-2");

    expect(bodyOf(session.row("msg-1:a:result"))).toEqual(bodyOf(output));
    expect(session.row("made-up-2")).toBeUndefined();
    // Its own row holds more than the call, so that one still needs hydration.
    expect(session.trimmed()).toEqual(["msg-1"]);
    const calls = projectTranscriptMessages(session.rows()).filter(
      (item) => item.type === "tool_call",
    );
    expect(calls).toMatchObject([
      {
        id: "a",
        status: "complete",
        toolResult: { content: longText("a-out") },
      },
    ]);
  });
});

describe("Codex calls whose live and saved IDs differ", () => {
  const second = (value: number) =>
    new Date(
      Date.parse("2026-12-23T10:00:00.000Z") + value * 1000,
    ).toISOString();
  const correlated = (
    row: Message,
    origin: string,
    itemId: string,
    at: number,
  ): Message => ({
    ...row,
    timestamp: second(at),
    [CODEX_TOOL_CORRELATION_FIELD]: { itemId, turnId: "turn-1", origin },
  });
  /** One command as both providers' copies: a saved pair or a live pair. */
  const command = (
    id: string,
    text: string,
    output: string,
    from: number,
    to: number,
  ): [Message, Message] => {
    const saved = id.startsWith("call_");
    const origin = saved ? "function_call" : "command_execution";
    return [
      correlated(
        {
          uuid: id,
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id,
                name: "Bash",
                input: { command: text, cwd: "/repo" },
              },
            ],
          },
        },
        origin,
        id,
        from,
      ),
      correlated(
        {
          uuid: `${id}-result`,
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: id,
                content: longText(output),
              },
            ],
          },
        },
        origin,
        id,
        to,
      ),
    ];
  };
  /** Two commands that trimming cannot tell apart. */
  const prefix = `cat ${longText("shared")}`;
  const long = (end: string) => `${prefix} ${longText(end)}`;

  const load = async (saved: Message[]) => {
    const server = new TrimmingServer([prompt("ask"), ...saved], "codex");
    const session = open(server);
    await session.load();
    return { ...session, server };
  };

  it("keeps a repeated command's saved output apart from the live one", async () => {
    // Exactly equal input proves which rows are one call at most, not which of
    // two outputs trimming removed.
    const session = await load(command("call_1", "git status", "saved", 1, 2));
    expect(session.trimmed()).toEqual(["call_1-result"]);
    const stub = bodyOf(session.row("call_1-result"));

    for (const row of command("exec-1", "git status", "live", 1, 2)) {
      session.detail.applyStreamMessage(row);
    }

    expect(session.ids()).toEqual(["ask", "call_1", "call_1-result"]);
    expect(bodyOf(session.row("call_1-result"))).toEqual(stub);
    const pending = session.detail.hydration.hydrate(["call_1-result"]);
    await flush();
    session.server.hydrations[0]?.answer();
    expect(await pending).toBe(true);
    expect(bodyOf(session.row("call_1-result")).content).toMatchObject([
      { tool_use_id: "call_1", content: longText("saved") },
    ]);
  });

  it("never shows one command's text or output under another's ID", async () => {
    for (const [name, started] of [
      ["while B ran", 2],
      ["after B finished", 4],
    ] as const) {
      const session = await load(command("call_B", long("B"), "B-out", 1, 3));
      const stubs = session.rows().map(bodyOf);
      for (const row of command("exec-A", long("A"), "A-out", started, 5)) {
        session.detail.applyStreamMessage(row);
      }

      expect(session.rows().slice(0, 3).map(bodyOf), name).toEqual(stubs);
      expect(session.ids(), name).toEqual([
        "ask",
        "call_B",
        "call_B-result",
        "exec-A",
        "exec-A-result",
      ]);
      expect(bodyOf(session.row("exec-A-result")).content).toMatchObject([
        { content: longText("A-out") },
      ]);
      expect(session.trimmed(), name).toEqual(["call_B", "call_B-result"]);
    }
  });
});

describe("hydration", () => {
  it("fills only the named group, in place, sharing concurrent requests", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    const { hydration } = session.detail;
    const first = hydration.hydrate(["a-use", "a-result", "ask"]);
    const second = hydration.hydrate(["a-result", "b-use"]);

    await flush();
    expect(server.hydrations.map((call) => call.ids)).toEqual([
      ["a-use", "a-result"],
      ["b-use"],
    ]);
    expect(hydration.statusOf(["a-use"])).toBe("loading");
    expect(hydration.statusOf(["b-result"])).toBe("idle");

    server.hydrations[1]?.answer();
    server.hydrations[0]?.answer();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(session.trimmed()).toEqual(["think", "b-result"]);
    expect(session.ids()).toEqual(TURN.map(getMessageId));

    expect(await hydration.hydrate(["a-use"])).toBe(true);
    expect(server.hydrations).toHaveLength(2);
  });

  it("reports a failure to its own group and succeeds on retry", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    const { hydration } = session.detail;
    const attempt = hydration.hydrate(["a-use"]);
    await flush();
    server.hydrations[0]?.fail(new Error("offline"));
    expect(await attempt).toBe(false);
    expect(hydration.statusOf(["a-use", "a-result"])).toBe("error");
    expect(hydration.statusOf(["b-use"])).toBe("idle");

    const retry = hydration.hydrate(["a-use"]);
    expect(hydration.statusOf(["a-use"])).toBe("loading");
    await flush();
    server.hydrations[1]?.answer();
    expect(await retry).toBe(true);
    expect(hydration.statusOf(["a-use"])).toBe("idle");
  });

  it("splits a long turn into batches the server accepts", async () => {
    const calls = Array.from({ length: 601 }, (_, index) => [
      toolCall(`c${index}`, index),
      toolResult(`c${index}`, index),
    ]).flat();
    const server = new TrimmingServer([prompt("ask"), ...calls]);
    const session = open(server);
    await session.load();
    const all = session.detail.hydration.hydrateLoaded();
    for (const size of [500, 500, 202]) {
      await flush();
      const call = server.hydrations.at(-1);
      expect(call?.ids).toHaveLength(size);
      call?.answer();
    }
    expect(await all).toBe(true);
    expect(server.hydrations).toHaveLength(3);
    expect(session.trimmed()).toEqual([]);
  });

  it("survives a delta and a window replacement while the reply is in flight", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    const pending = session.detail.hydration.hydrate(["think", "b-result"]);
    await flush();

    session.detail.applyStreamMessage(toolCall("c", 8));
    server.transcript = [...TURN.slice(2), toolCall("c", 8)];
    session.detail.applyFullTailReconciliation(
      await session.detail.loadDetail(WINDOW),
    );
    // "think" left the window meanwhile; its body must not bring it back.
    server.hydrations[0]?.answer({
      messages: [thinking("think", 1), toolResult("b", 5)],
      missingIds: [],
    });

    expect(await pending).toBe(true);
    expect(session.ids()).toEqual([
      "a-use",
      "a-result",
      "b-use",
      "b-result",
      "think-2",
      "think-3",
      "c-use",
    ]);
    expect(bodyOf(session.row("b-result"))).toEqual(bodyOf(toolResult("b", 5)));
    expect(bodyOf(session.row("c-use"))).toEqual(bodyOf(toolCall("c", 8)));
  });

  it("ignores a reply to a window that was discarded or a view that closed", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    for (const discard of [
      () => session.load(),
      async () => session.release(),
    ]) {
      await session.load();
      const pending = session.detail.hydration.hydrate(["a-use"]);
      await flush();
      const call = server.hydrations.at(-1);
      await discard();
      expect(call?.signal?.aborted).toBe(true);
      call?.answer();
      expect(await pending).toBe(false);
      expect(session.row("a-use")).toSatisfy(
        (item: Message | undefined) => !item || isBodyTrimmed(item),
      );
      expect(session.detail.hydration.statusOf(["a-use"])).toBe("idle");
    }
  });

  it("reloads in full once when messages are gone or the route is", async () => {
    const outcomes = [
      (server: TrimmingServer) => {
        server.transcript = TURN.filter((row) => row.uuid !== "a-use");
        server.hydrations.at(-1)?.answer();
      },
      (server: TrimmingServer) =>
        server.hydrations
          .at(-1)
          ?.fail(Object.assign(new Error("not found"), { status: 404 })),
    ];
    for (const settle of outcomes) {
      const server = new TrimmingServer(TURN);
      const session = open(server);
      await session.load();
      const reload = vi.fn(async () => {
        session.detail.applyFullTailReconciliation(
          await session.detail.loadDetail(WINDOW),
        );
      });
      session.detail.onFullWindowNeeded(reload);
      const pending = session.detail.hydration.hydrate(["a-use", "a-result"]);
      await flush();
      settle(server);
      expect(await pending).toBe(false);
      await flush();

      expect(reload).toHaveBeenCalledTimes(1);
      expect(server.windowRequests.map((request) => request.view)).toEqual([
        "conversation",
        undefined,
      ]);
      expect(session.trimmed()).toEqual([]);
      expect(session.ids()).toEqual(server.transcript.map(getMessageId));
      // Trimming resumes once a complete window has replaced the broken one.
      await session.detail.loadDetail(WINDOW);
      expect(server.windowRequests.at(-1)?.view).toBe("conversation");
    }
  });
});

describe("a reply for a window that is gone", () => {
  const TRANSCRIPT = [
    prompt("older ask", 0),
    toolCall("old", 1),
    toolResult("old", 2),
    prompt("ask", 3),
    toolCall("a", 4),
    toolResult("a", 5),
  ];
  const olderLoad = async () => {
    const server = new TrimmingServer(TRANSCRIPT);
    server.olderCount = 3;
    const session = open(server);
    await session.load();
    const reload = vi.fn(async () => {
      session.detail.applyFullTailReconciliation(
        await session.detail.loadDetail(WINDOW),
      );
    });
    session.detail.onFullWindowNeeded(reload);
    server.holdWindows = true;
    const done = loadOlderHistory({
      coordinator: session.detail,
      buildTailRequest: () => WINDOW,
      onReply: () => {},
      onApplied: () => {},
      onContinuationRequired: () => {},
    });
    await flush();
    expect(server.windowRequests.at(-1)).toMatchObject({
      beforeMessageId: getMessageId(TRANSCRIPT[3]!),
      view: "conversation",
    });
    return { server, session, reload, done };
  };

  it("drops an older page of a window that recovery replaced, then asks again", async () => {
    const { server, session, reload, done } = await olderLoad();
    // The rows the held page describes are rewound away before it arrives.
    server.transcript = TRANSCRIPT.slice(3);
    server.olderCount = 0;
    const hydrated = session.detail.hydration.hydrate(["a-use"]);
    await flush();
    server.hydrations[0]?.answer({ messages: [], missingIds: ["a-use"] });
    expect(await hydrated).toBe(false);
    server.heldWindows[1]?.();
    await flush();
    expect(session.ids()).toEqual(["ask", "a-use", "a-result"]);

    server.heldWindows[0]?.();
    await done;
    expect(session.ids()).toEqual(["ask", "a-use", "a-result"]);
    expect(session.trimmed()).toEqual([]);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(server.hydrations).toHaveLength(1);
  });

  it("still brings the reader's older rows when the new window has some", async () => {
    const { server, session, done } = await olderLoad();
    void session.detail.hydration.hydrate(["a-use"]);
    await flush();
    server.hydrations[0]?.answer({ messages: [], missingIds: ["a-use"] });
    await flush();
    server.heldWindows[1]?.();
    await flush();
    server.heldWindows[0]?.();
    await flush();
    server.heldWindows[2]?.();
    await done;
    expect(session.ids()).toEqual(TRANSCRIPT.map(getMessageId));
  });

  it("requests nothing for a page that arrives after the view closed", async () => {
    const { server, session, done } = await olderLoad();
    setConversationViewPreference(false);
    session.release();
    const requested = server.hydrations.length;
    server.heldWindows[0]?.();
    await done;
    await flush();
    expect(server.hydrations).toHaveLength(requested);
    expect(server.windowRequests).toHaveLength(2);
    expect(await session.detail.hydration.hydrate(["a-use"])).toBe(false);
    expect(server.hydrations).toHaveLength(requested);
  });

  it("joins every recovery into one reload until it is applied", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    const reload = vi.fn(async () => {
      session.detail.applyFullTailReconciliation(
        await session.detail.loadDetail(WINDOW),
      );
    });
    session.detail.onFullWindowNeeded(reload);
    server.holdWindows = true;
    const first = session.detail.hydration.hydrate(["a-use"]);
    await flush();
    server.hydrations[0]?.answer({ messages: [], missingIds: ["a-use"] });
    expect(await first).toBe(false);

    const second = session.detail.hydration.hydrate(["b-use"]);
    await flush();
    server.heldWindows[0]?.();
    expect(await second).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(server.hydrations).toHaveLength(1);
    expect(session.trimmed()).toEqual([]);
  });

  it("recovers from a partly missing batch only if a body is still absent", async () => {
    for (const [missing, reloads] of [
      ["a-use", 0],
      ["b-use", 1],
    ] as const) {
      const server = new TrimmingServer(TURN);
      const session = open(server);
      await session.load();
      const reload = vi.fn(async () => {});
      session.detail.onFullWindowNeeded(reload);
      const pending = session.detail.hydration.hydrate(["a-use", "b-use"]);
      await flush();
      session.detail.applyStreamMessage({
        ...toolCall("a", 2),
        isReplay: true,
      });
      server.hydrations[0]?.answer({
        messages: TURN.filter(
          (row) =>
            ["a-use", "b-use"].includes(getMessageId(row)) &&
            getMessageId(row) !== missing,
        ),
        missingIds: [missing],
      });
      expect(await pending).toBe(reloads === 0);
      expect(reload).toHaveBeenCalledTimes(reloads);
      expect(bodyOf(session.row("a-use"))).toEqual(bodyOf(toolCall("a", 2)));
      expect(isBodyTrimmed(session.row("b-use")!)).toBe(reloads === 1);
    }
  });
});

describe("a session that never loads a trimmed row", () => {
  it("holds no trimming state, while a cached trimmed window still completes", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    const cached = session.detail.readRouteSnapshot();
    if (!cached) throw new Error("expected a cached window");
    session.release();
    setDeveloperFlag(false);

    const plain = open(new TrimmingServer(TURN));
    await plain.load();
    plain.detail.applyStreamMessage(toolCall("c", 8));
    expect(
      plain.detail.readSelected((state) => Object.keys(state)),
    ).not.toContain("mayHoldTrimmedRows");

    const reopened = open(server);
    reopened.detail.beginInitialLoad({ warmSnapshot: cached });
    reopened.detail.replaceRouteSnapshot(cached);
    reopened.detail.applyStreamMessage({
      ...toolResult("a", 3),
      isReplay: true,
    });
    expect(bodyOf(reopened.row("a-result"))).toEqual(
      bodyOf(toolResult("a", 3)),
    );
  });
});

describe("showing everything", () => {
  it("completes what is loaded, and what a trimmed request still brings", async () => {
    const server = new TrimmingServer(TURN);
    server.olderCount = 4;
    const session = open(server);
    await session.load();
    expect(session.trimmed()).toEqual(["b-use", "b-result"]);

    const older = session.detail.buildOlderPageRequest();
    if (!older.requested) throw new Error("expected an older page");
    server.holdWindows = true;
    const page = session.detail.loadDetail(older.input);
    setConversationViewPreference(false);
    await flush();
    expect(server.hydrations[0]?.ids).toEqual(["b-use", "b-result"]);
    server.hydrations[0]?.answer();
    await flush();
    expect(session.trimmed()).toEqual([]);

    server.heldWindows[0]?.();
    session.detail.applyOlderPage(await page);
    await flush();
    expect(server.hydrations[1]?.ids).toEqual(["a-use", "a-result"]);
    server.hydrations[1]?.answer();
    await flush();
    expect(session.trimmed()).toEqual([]);
    expect(session.ids()).toEqual(TURN.map(getMessageId));

    server.holdWindows = false;
    await session.detail.loadDetail(WINDOW);
    expect(server.windowRequests.at(-1)?.view).toBeUndefined();
  });

  it("completes a cached window restored after the view changed", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    const cached = session.detail.readRouteSnapshot();
    if (!cached) throw new Error("expected a cached window");
    session.release();
    setConversationViewPreference(false);

    const reopened = open(server);
    reopened.detail.beginInitialLoad({ warmSnapshot: cached });
    reopened.detail.replaceRouteSnapshot(cached);
    await flush();
    expect(server.hydrations.at(-1)?.ids).toEqual(TURN_TRIMMED_IDS);
    server.hydrations.at(-1)?.answer();
    await flush();
    expect(reopened.trimmed()).toEqual([]);
  });
});
