import {
  CODEX_TOOL_CORRELATION_FIELD,
  SERVER_CAPABILITIES,
} from "@yep-anywhere/shared";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setConversationViewPreference } from "../../../hooks/useConversationView";
import type { Message } from "../../../types";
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
  trim,
  trimmingRuntime,
  TrimmingServer,
  TRIMMED_SOURCE_KEY,
} from "../__fixtures__/trimmingServer";
import { createConversationDetailView } from "../conversationDetailView";
import { selectSessionDetailMessages } from "../selectors";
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
    session.detail.onFullWindowNeeded(() => void reload());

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
    const live = toolResult("c", 7);
    session.detail.applyStreamMessage(toolCall("c", 6));
    session.detail.applyStreamMessage(live);

    session.detail.dispatch({
      type: "applyCatchupMessages",
      messages: [toolCall("c", 6), { ...live, rewoundGroupId: "g1" }].map(trim),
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

    server.transcript = [...TURN, toolCall("c", 6), toolResult("c", 7)];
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
    const mixed: Message = {
      ...thinking("mixed", 6),
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "newest thought, kept whole" },
          { type: "tool_use", id: "m", name: "Bash", input: { command: "…" } },
        ],
      },
      _bodyTrimmed: true,
    };
    const apply = (message: Message) =>
      session.detail.dispatch({
        type: "applyCatchupMessages",
        messages: [message],
      });
    apply(mixed);
    apply(trim(mixed));
    expect(bodyOf(session.row("mixed"))).toEqual(bodyOf(mixed));
  });
});

describe("matching trimmed rows across IDs", () => {
  it("keeps distinct OpenCode thinking apart once their text is gone", async () => {
    const session = open(
      new TrimmingServer(
        [prompt("ask"), thinking("t1", 1), thinking("t2", 1)],
        "opencode",
      ),
    );
    await session.load();
    expect(session.ids()).toEqual(["ask", "t1", "t2"]);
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

  it("pairs a live Codex command with its trimmed durable call, by what it kept", async () => {
    const correlated = (
      id: string,
      origin: string,
      command: string,
    ): Message => ({
      uuid: id,
      type: "assistant",
      timestamp: "2026-12-23T10:00:05.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id,
            name: "Bash",
            input: { command, cwd: "/repo" },
          },
        ],
      },
      [CODEX_TOOL_CORRELATION_FIELD]: { itemId: id, turnId: "turn-1", origin },
    });
    const session = open(
      new TrimmingServer(
        [
          prompt("ask"),
          correlated("call_1", "function_call", "run the first long command"),
        ],
        "codex",
      ),
    );
    await session.load();

    session.detail.applyStreamMessage(
      correlated("exec-2", "command_execution", "ls elsewhere"),
    );
    expect(session.ids()).toEqual(["ask", "call_1", "exec-2"]);

    session.detail.applyStreamMessage(
      correlated("exec-1", "command_execution", "run the first long command"),
    );
    expect(session.ids()).toEqual(["ask", "call_1", "exec-2"]);
    expect(session.trimmed()).toEqual([]);
    expect(bodyOf(session.row("call_1")).content).toMatchObject([
      { id: "call_1", input: { command: "run the first long command" } },
    ]);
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
    const calls = Array.from({ length: 1201 }, (_, index) =>
      toolCall(`c${index}`, index),
    );
    const server = new TrimmingServer([prompt("ask"), ...calls]);
    const session = open(server);
    await session.load();
    const all = session.detail.hydration.hydrateLoaded();
    for (const size of [500, 500, 201]) {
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

    session.detail.applyStreamMessage(toolCall("c", 6));
    server.transcript = [...TURN.slice(2), toolCall("c", 6)];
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
      "c-use",
    ]);
    expect(bodyOf(session.row("b-result"))).toEqual(bodyOf(toolResult("b", 5)));
    expect(bodyOf(session.row("c-use"))).toEqual(bodyOf(toolCall("c", 6)));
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
      session.detail.onFullWindowNeeded(() => void reload());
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

describe("showing everything", () => {
  it("completes what is loaded, and what a trimmed request still brings", async () => {
    const server = new TrimmingServer(TURN);
    server.olderCount = 3;
    const session = open(server);
    await session.load();
    expect(session.trimmed()).toEqual(["a-result", "b-use", "b-result"]);

    const older = session.detail.buildOlderPageRequest();
    if (!older.requested) throw new Error("expected an older page");
    server.holdWindows = true;
    const page = session.detail.loadDetail(older.input);
    setConversationViewPreference(false);
    await flush();
    expect(server.hydrations[0]?.ids).toEqual([
      "a-result",
      "b-use",
      "b-result",
    ]);
    server.hydrations[0]?.answer();
    await flush();
    expect(session.trimmed()).toEqual([]);

    server.heldWindows[0]?.();
    session.detail.applyOlderPage(await page);
    await flush();
    expect(server.hydrations[1]?.ids).toEqual(["think", "a-use"]);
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
