import { SERVER_CAPABILITIES } from "@yep-anywhere/shared";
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
  const key = UI_KEYS.trimmedConversationLoading;
  localStorage.setItem(key, String(enabled));
  window.dispatchEvent(new StorageEvent("storage", { key }));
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

  it("does not take an unfinished or differently built copy for the full one", async () => {
    const session = open(new TrimmingServer(TURN));
    await session.load();
    session.detail.applyStreamMessage({
      ...thinking("think", 1),
      _isStreaming: true,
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

describe("an OpenCode call whose saved copy is read after its live one", () => {
  // OpenCode's live tool messages carry no timestamp, and the client makes up
  // their message IDs.
  const live = ({ timestamp: _none, ...row }: Message, uuid: string) => ({
    ...row,
    uuid,
  });
  const output = { ...toolResult("a", 2), uuid: "msg-1:a:result" };
  const saved = [prompt("ask"), toolCall("a", 1), output, prompt("next", 600)];
  const shown = (session: ReturnType<typeof open>) =>
    projectTranscriptMessages(session.rows()).filter(
      (item) => item.type === "tool_call",
    );

  it("shows it once and complete, whichever arrives first", async () => {
    const server = new TrimmingServer(saved.slice(0, 3), "opencode");
    server.keepNewestMs = 120_000;
    for (const liveFirst of [true, false]) {
      const session = open(server);
      const frames = () => {
        session.detail.applyStreamMessage(live(toolCall("a"), "made-up-1"));
        session.detail.applyStreamMessage(live(output, "made-up-2"));
      };
      if (liveFirst) frames();
      session.detail.applyIncrementalRefresh(
        await session.detail.loadFullDetail(WINDOW),
        {},
      );
      if (!liveFirst) {
        await session.load();
        frames();
      }
      expect(session.trimmed()).toEqual([]);
      expect(shown(session)).toMatchObject([
        { id: "a", toolResult: { content: longText("a-out") } },
      ]);
    }
  });
});

function manyCalls(count: number): Message[] {
  const calls = Array.from({ length: count }, (_, index) => [
    toolCall(`c${index}`, index),
    toolResult(`c${index}`, index),
  ]);
  return [prompt("ask"), ...calls.flat()];
}

describe("noticing trimmed rows", () => {
  it("stays off for complete windows and starts with the first trimmed row", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    const { hydration } = session.detail;
    const noticed = vi.fn();
    hydration.subscribe(noticed);
    session.detail.applyIncrementalRefresh(
      await session.detail.loadFullDetail(WINDOW),
      {},
    );
    session.detail.applyStreamMessage(prompt("next", 9));
    expect(hydration.hasSeenTrimmedRows()).toBe(false);
    expect(noticed).not.toHaveBeenCalled();

    session.detail.applyFullTailReconciliation({
      ...server.window(WINDOW),
      messages: trimWindow([...TURN, toolCall("c", 8), toolResult("c", 9)]),
    });
    expect(hydration.hasSeenTrimmedRows()).toBe(true);
    expect(noticed).toHaveBeenCalled();
  });

  it("knows a cached window from its first render", async () => {
    const session = open(new TrimmingServer(TURN));
    await session.load();
    const { entryKey, runtime } = session.detail;
    const reopened = createSessionDetailCoordinator({ entryKey, runtime });
    expect(reopened.hydration.hasSeenTrimmedRows()).toBe(true);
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
    const requested = () => server.hydrations.map((call) => call.ids);
    expect(requested()).toEqual([["a-use", "a-result"]]);
    expect(hydration.statusOf(["a-use"])).toBe("loading");
    expect(hydration.statusOf(["b-use"])).toBe("loading");
    expect(hydration.statusOf(["b-result"])).toBe("idle");

    server.hydrations[0]?.answer();
    await flush();
    expect(requested()).toEqual([["a-use", "a-result"], ["b-use"]]);
    server.hydrations[1]?.answer();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(session.trimmed()).toEqual(["think", "b-result"]);
    expect(session.ids()).toEqual(TURN.map(getMessageId));

    expect(await hydration.hydrate(["a-use"])).toBe(true);
    expect(server.hydrations).toHaveLength(2);
  });

  it("fills what was omitted and keeps the blocks already shown", async () => {
    const [call] = (toolCall("m").message?.content ?? []) as ContentBlock[];
    const complete = { ...call, _displayActions: [] } as ContentBlock;
    const prose = (html: string): ContentBlock => ({
      type: "text",
      text: "See the notes",
      _html: html,
    });
    const todo = (snapshot: string): ContentBlock => ({
      type: "tool_use",
      id: "todo",
      name: "TodoWrite",
      input: { todos: [{ content: "Ship" }], _taskSnapshot: snapshot },
    });
    const mixed = (html: string, snapshot: string): Message => ({
      ...thinking("mixed", 1),
      message: {
        role: "assistant",
        content: [prose(html), complete, todo(snapshot)],
      },
    });
    // The page hydration reads can cite less, and differ in its latest list.
    const reply = mixed("plain", "older");
    const server = new TrimmingServer([
      mixed("cited", "latest"),
      toolResult("m", 2),
      toolResult("todo", 3),
    ]);
    for (const [answer, content] of [
      [reply, [prose("cited"), complete, todo("latest")]],
      // Another revision of the message has nothing to match one to one.
      [
        { ...reply, message: { role: "assistant", content: [complete] } },
        [complete],
      ],
    ] as const) {
      const session = open(server);
      await session.load();
      expect(session.trimmed()).toContain("mixed");
      const pending = session.detail.hydration.hydrate(["mixed"]);
      await flush();
      server.hydrations
        .at(-1)
        ?.answer({ messages: [answer as Message], missingIds: [] });
      expect(await pending).toBe(true);
      expect(bodyOf(session.row("mixed"))).toEqual({
        content,
        result: undefined,
        trimmed: false,
      });
    }
  });

  it("offers a retry, not a reload, when the server is too busy", async () => {
    for (const status of [429, 503]) {
      const server = new TrimmingServer(TURN);
      const session = open(server);
      await session.load();
      const reload = vi.fn(async () => {});
      session.detail.onFullWindowNeeded(reload);
      const pending = session.detail.hydration.hydrate(["a-use"]);
      await flush();
      server.hydrations[0]?.fail(Object.assign(new Error("busy"), { status }));
      expect(await pending).toBe(false);
      expect(session.detail.hydration.statusOf(["a-use"])).toBe("error");
      expect(reload).not.toHaveBeenCalled();
    }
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

  it("has one request under way, and a failure stays with its own turn", async () => {
    const server = new TrimmingServer(manyCalls(12));
    const session = open(server);
    await session.load();
    const { hydration } = session.detail;
    const turns = Array.from({ length: 12 }, (_, index) =>
      hydration.hydrate([`c${index}-use`, `c${index}-result`]),
    );
    for (let index = 0; index < 12; index += 1) {
      await flush();
      expect(server.hydrations).toHaveLength(index + 1);
      if (index === 3) server.hydrations[index]?.fail(new Error("offline"));
      else server.hydrations[index]?.answer();
    }
    expect(await Promise.all(turns)).toEqual(
      turns.map((_, index) => index !== 3),
    );
    expect(session.trimmed()).toEqual(["c3-use", "c3-result"]);
  });

  it("sends a waiting batch only for what is still wanted at its turn", async () => {
    const server = new TrimmingServer(manyCalls(601));
    const session = open(server);
    await session.load();
    const { hydration } = session.detail;
    let shown = true;
    const all = hydration.hydrate(session.trimmed(), () => shown);
    await flush();
    const other = hydration.hydrate(["c600-use"]);
    shown = false;
    server.hydrations[0]?.answer();
    await flush();
    // One waiting batch is empty now, and the last keeps what another wants.
    server.hydrations[1]?.answer();
    expect(await all).toBe(false);
    expect(await other).toBe(true);
    expect(server.hydrations.map((call) => call.ids.length)).toEqual([500, 1]);
    // What was given up is neither loading nor failed.
    expect(hydration.statusOf(session.trimmed())).toBe("idle");

    shown = true;
    const again = hydration.hydrate(["c599-use"], () => shown);
    await flush();
    server.hydrations.at(-1)?.answer();
    expect(await again).toBe(true);
  });

  it("stops completing the window when the view hides bodies again", async () => {
    const server = new TrimmingServer(manyCalls(300));
    const session = open(server);
    await session.load();
    setConversationViewPreference(false);
    await flush();
    setConversationViewPreference(true);
    server.hydrations[0]?.answer();
    await flush();
    expect(server.hydrations).toHaveLength(1);
    expect(session.trimmed()).toHaveLength(100);
  });

  it("splits a long turn into batches the server accepts", async () => {
    const server = new TrimmingServer(manyCalls(601));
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
    await flush();
    server.hydrations[0]?.answer({
      messages: [
        thinking("think", 1),
        { ...toolResult("b", 5), toolUseResult: { stdout: "outdated" } },
      ],
      missingIds: [],
    });
    await flush();
    expect(session.trimmed()).toContain("b-result");
    // The new window still lacks one of them, which was asked for again.
    expect(server.hydrations.map((call) => call.ids)).toEqual([
      ["think", "b-result"],
      ["b-result"],
    ]);
    server.hydrations[1]?.answer();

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

  it("ends when the view closes", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    const pending = session.detail.hydration.hydrate(["a-use"]);
    await flush();
    session.release();
    expect(server.hydrations[0]?.signal?.aborted).toBe(true);
    server.hydrations[0]?.answer();
    expect(await pending).toBe(false);
    expect(session.detail.hydration.statusOf(["a-use"])).toBe("idle");
    expect(server.hydrations).toHaveLength(1);
  });

  describe("sends no waiting batch once the view closes", () => {
    const transcript = manyCalls(300);

    it.each(Array.from({ length: 12 }, (_, ticks) => ticks))(
      "after %i ticks",
      async (ticks) => {
        const server = new TrimmingServer(transcript);
        const session = open(server);
        await session.load();
        const pending = session.detail.hydration.hydrateLoaded();
        await flush();
        server.hydrations[0]?.answer();
        for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
        const sentBefore = server.hydrations.length;
        session.release();
        await flush();
        expect(server.hydrations).toHaveLength(sentBefore);
        for (const { signal } of server.hydrations.slice(1))
          expect(signal?.aborted).toBe(true);
        expect(await pending).toBe(false);
      },
    );
  });

  it("does not reload a complete window for a request made before it", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    const reload = vi.fn(async () => {});
    session.detail.onFullWindowNeeded(reload);
    const pending = session.detail.hydration.hydrate(["a-use"]);
    await flush();
    session.detail.applyFullTailReconciliation(
      await session.detail.loadFullDetail(WINDOW),
    );
    server.hydrations[0]?.fail(
      Object.assign(new Error("gone"), { status: 404 }),
    );
    expect(await pending).toBe(true);
    await flush();
    expect(reload).not.toHaveBeenCalled();
    expect(server.hydrations).toHaveLength(1);
    expect(server.windowRequests).toHaveLength(2);
  });

  it("reports a failure once the window was replaced too often", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    const pending = session.detail.hydration.hydrate(["a-use"]);
    for (let replaced = 0; replaced < 6; replaced += 1) {
      await flush();
      session.detail.applyFullTailReconciliation(
        server.window({ ...WINDOW, view: "conversation" }),
      );
    }
    expect(await pending).toBe(false);
    expect(server.hydrations).toHaveLength(4);
    expect(session.trimmed()).toContain("a-use");
  });

  it("restores an edit's patch behind a result text that was never shortened", async () => {
    const lines = Array.from({ length: 200 }, (_, line) => `+line ${line}`);
    const edit = { file_path: "/repo/a.ts", old_string: "a", new_string: "b" };
    const result: Message = {
      ...toolResult("edit", 2),
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "edit", content: "Updated a.ts" },
        ],
      },
      toolUseResult: {
        filePath: "/repo/a.ts",
        oldString: "a",
        newString: "b",
        structuredPatch: [
          { oldStart: 1, oldLines: 0, newStart: 1, newLines: 200, lines },
        ],
      },
    };
    const server = new TrimmingServer([
      prompt("ask"),
      {
        ...toolCall("edit", 1),
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "edit", name: "Edit", input: edit },
          ],
        },
      },
      result,
    ]);
    const session = open(server);
    await session.load();
    expect(session.trimmed()).toEqual(["edit-result"]);
    const before = bodyOf(session.row("edit-result"));
    expect(before.content).toMatchObject([{ content: "Updated a.ts" }]);
    expect(JSON.stringify(before.result)).not.toContain("+line 199");

    const pending = session.detail.hydration.hydrate(["edit-result"]);
    await flush();
    server.hydrations[0]?.answer();
    expect(await pending).toBe(true);
    expect(bodyOf(session.row("edit-result"))).toEqual(bodyOf(result));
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
  const EVERY_VIEW = [
    ["trimmed", true],
    ["complete", false],
  ] as const;
  const olderLoad = async (trims = true) => {
    setDeveloperFlag(trims);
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
    const continuation = vi.fn();
    const done = loadOlderHistory({
      coordinator: session.detail,
      buildTailRequest: () => WINDOW,
      onReply: () => {},
      onApplied: () => {},
      onContinuationRequired: continuation,
    });
    await flush();
    expect(server.windowRequests.at(-1)).toMatchObject({
      beforeMessageId: getMessageId(TRANSCRIPT[3]!),
    });
    expect(server.windowRequests.at(-1)?.view).toBe(
      trims ? "conversation" : undefined,
    );
    return { server, session, reload, continuation, done };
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

  it("continues from the recovered window, leaving no rows out", async () => {
    const { server, session, done } = await olderLoad();
    void session.detail.hydration.hydrate(["a-use"]);
    await flush();
    server.hydrations[0]?.answer({ messages: [], missingIds: ["a-use"] });
    await flush();
    // The page comes back while the new window is still on its way, and that
    // window begins later than the one the page would have joined.
    server.heldWindows[0]?.();
    await flush();
    expect(server.windowRequests).toHaveLength(3);
    server.olderCount = 4;
    session.detail.applyFullTailReconciliation(server.window(WINDOW));
    server.heldWindows[1]?.();
    await flush();
    server.heldWindows[2]?.();
    await done;
    expect(session.ids()).toEqual(TRANSCRIPT.map(getMessageId));
  });

  it("asks again when recovering a lost cursor was overtaken", async () => {
    const { server, session, continuation, done } = await olderLoad();
    // The server does not know the page's cursor, so the load reads the tail.
    const known = server.transcript;
    server.transcript = [];
    const lost = server.window({ ...WINDOW, beforeMessageId: "gone" });
    server.transcript = known;
    server.heldWindows[0]?.(lost);
    await flush();
    expect(server.windowRequests.at(-1)?.beforeMessageId).toBeUndefined();
    // Another window with the same first row wins, so the cursor is the same.
    session.detail.applyFullTailReconciliation(server.window(WINDOW));
    server.heldWindows[1]?.();
    await flush();
    expect(server.windowRequests.at(-1)).toMatchObject({
      beforeMessageId: "ask",
    });
    // That one may turn out to be unknown as well.
    server.heldWindows[2]?.(lost);
    await flush();
    server.olderCount = 1;
    server.heldWindows[3]?.(server.window(WINDOW));
    await flush();
    server.heldWindows[4]?.();
    await done;
    expect(session.ids()).toEqual(TRANSCRIPT.map(getMessageId));
    expect(continuation).not.toHaveBeenCalled();
  });

  it("leaves no rows out before a complete window that now begins later", async () => {
    const { server, session, done } = await olderLoad(false);
    server.olderCount = 5;
    session.detail.applyFullTailReconciliation(server.window(WINDOW));
    expect(session.ids()).toEqual(["a-result"]);
    server.heldWindows[0]?.();
    await flush();
    expect(session.ids()).toEqual(["a-result"]);
    server.heldWindows[1]?.();
    await done;
    expect(session.ids()).toEqual(TRANSCRIPT.map(getMessageId));
  });

  it.each(EVERY_VIEW)(
    "rejects a page that no longer ends where a %s window begins",
    async (_kind, trims) => {
      const { server, session, done } = await olderLoad(trims);
      server.transcript = [...TRANSCRIPT, prompt("ask 2", 6)];
      session.detail.applyStreamMessage(prompt("ask 2", 6));
      session.detail.dispatch({
        type: "trimLoadedWindow",
        startMessageId: "ask 2",
        reason: "user_turn",
        nowMs: Number.MAX_SAFE_INTEGER,
      });
      expect(session.ids()).toEqual(["ask 2"]);
      server.heldWindows[0]?.();
      await flush();
      expect(session.ids()).toEqual(["ask 2"]);
      server.heldWindows[1]?.();
      await done;
      expect(session.ids()).toEqual(server.transcript.map(getMessageId));
    },
  );

  it("gives up after a few replaced windows, and lets the reader ask again", async () => {
    const { server, session, continuation, done } = await olderLoad();
    for (let at = 0; at < 20 && server.heldWindows[at]; at += 1) {
      session.detail.applyFullTailReconciliation(server.window(WINDOW));
      server.heldWindows[at]?.();
      await flush();
    }
    await done;
    // One first window, then the page and its three retries.
    expect(server.windowRequests).toHaveLength(5);
    expect(continuation).toHaveBeenCalledTimes(1);
  });

  it.each(EVERY_VIEW)(
    "applies and requests nothing once a %s view closed",
    async (_kind, trims) => {
      const { server, session, done } = await olderLoad(trims);
      const loaded = session.ids();
      // Older pages of assistant work only make the load continue.
      server.transcript = TRANSCRIPT.slice(1);
      setConversationViewPreference(false);
      session.release();
      const requested = server.hydrations.length;
      server.heldWindows[0]?.();
      await done;
      await flush();
      expect(session.ids()).toEqual(loaded);
      expect(server.hydrations).toHaveLength(requested);
      expect(server.windowRequests).toHaveLength(2);
      // A complete window has nothing left to ask for.
      expect(await session.detail.hydration.hydrate(["a-use"])).toBe(!trims);
      expect(server.hydrations).toHaveLength(requested);
    },
  );

  it.each(EVERY_VIEW)(
    "runs no queued catch-up once a %s view closed",
    async (_kind, trims) => {
      setDeveloperFlag(trims);
      const session = open(new TrimmingServer(TURN));
      await session.load();
      let finish!: (result: string) => void;
      const running = vi.fn(() => new Promise((resolve) => (finish = resolve)));
      const queued = vi.fn(async () => {});
      const done = session.detail.runExclusiveFetchNewMessages(running);
      void session.detail.runExclusiveFetchNewMessages(queued);
      session.release();
      finish("overtaken");
      await done;
      expect(running).toHaveBeenCalledTimes(1);
      expect(queued).not.toHaveBeenCalled();
    },
  );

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

  it("requests again when a recovery brought no bodies", async () => {
    const server = new TrimmingServer(TURN);
    const session = open(server);
    await session.load();
    session.detail.onFullWindowNeeded(async () => {
      throw new Error("offline");
    });
    const first = session.detail.hydration.hydrate(["a-use"]);
    await flush();
    server.hydrations[0]?.answer({ messages: [], missingIds: ["a-use"] });
    await flush();
    expect(await first).toBe(false);
    let release!: () => void;
    const recovery = new Promise<void>((resolve) => {
      release = resolve;
    });
    session.detail.onFullWindowNeeded(() => recovery);
    const waiting = session.detail.hydration.hydrate(["b-use"]);
    await flush();
    expect(server.hydrations).toHaveLength(1);
    release();
    await flush();
    expect(server.hydrations[1]?.ids).toEqual(["b-use"]);
    server.hydrations[1]?.answer();
    expect(await waiting).toBe(true);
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
      session.detail.dispatch({
        type: "applyCatchupMessages",
        messages: [toolCall("a", 2)],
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
