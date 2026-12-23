// @vitest-environment jsdom

import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import {
  type ComponentProps,
  type ReactNode,
  useMemo,
  useRef,
  useState,
} from "react";
import { describe, expect, it, vi } from "vitest";
import { SchemaValidationProvider } from "../../contexts/SchemaValidationContext";
import { ToastProvider } from "../../contexts/ToastContext";
import { setConversationViewPreference } from "../../hooks/useConversationView";
import {
  TrimmingServer,
  longText,
  prompt,
  thinking,
  toolCall,
  toolResult,
  trimWindow,
} from "../../lib/sessionDetail/__fixtures__/trimmingServer";
import { MessageHydration } from "../../lib/sessionDetail/messageHydration";
import { hydrateTrimmedMessages } from "../../lib/sessionDetail/trimmedBodyMerge";
import { FakeSourceTransport } from "../../lib/transport";
import { requestSessionIsearchOpen } from "../../lib/sessionIsearchGuide";
import type { ContentBlock, Message } from "../../types";
import {
  assistantMessage,
  installMessageListTestEnvironment,
} from "./MessageList.test-support";
import { MessageList } from "../MessageList";

installMessageListTestEnvironment();

function Providers({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <SchemaValidationProvider>{children}</SchemaValidationProvider>
    </ToastProvider>
  );
}

const failedCall = (id: string): Message[] => {
  const result = toolResult(id, 5);
  const content = result.message?.content;
  if (Array.isArray(content) && typeof content[0] === "object") {
    Object.assign(content[0], { is_error: true });
  }
  return [toolCall(id, 5), result];
};

const readCall = (id: string): Message[] => [
  {
    ...toolCall(id, 6),
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id,
          name: "Read",
          input: { file_path: `/repo/src/${id}.ts` },
        },
      ],
    },
  },
  {
    ...toolResult(id, 6),
    toolUseResult: {
      type: "text",
      file: {
        filePath: `/repo/src/${id}.ts`,
        content: longText(`${id}-file`),
        numLines: 1,
        startLine: 1,
        totalLines: 1,
      },
    },
  },
];

/** A call by any tool, with a result that says exactly this. */
const call = (
  id: string,
  name: string,
  input: unknown,
  output: string,
  second: number,
): Message[] => [
  {
    ...toolCall(id, second),
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name, input }],
    },
  },
  {
    ...toolResult(id, second + 1),
    toolUseResult: undefined,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content: output }],
    },
  },
];

const blocksOf = (message: Message): ContentBlock[] => {
  const content = message.message?.content;
  return Array.isArray(content) ? (content as ContentBlock[]) : [];
};

const turns = (count: number): Message[] =>
  Array.from({ length: count }, (_, index) => [
    prompt(`ask ${index}`, index * 10),
    toolCall(`t${index}`, index * 10 + 1),
    toolResult(`t${index}`, index * 10 + 2),
    assistantMessage(
      `answer-${index}`,
      `Answer ${index}.`,
      new Date(
        Date.parse("2026-12-23T10:00:03.000Z") + index * 10_000,
      ).toISOString(),
    ),
  ]).flat();

const transcript = [
  prompt("ask", 0),
  thinking("old-thought", 1),
  toolCall("build", 2),
  toolResult("build", 3),
  ...failedCall("broken"),
  ...readCall("one"),
  ...readCall("two"),
  thinking("thought-2", 7),
  thinking("thought-3", 8),
  assistantMessage("answer", "All done.", "2026-12-23T10:00:09.000Z"),
];

type ListProps = Omit<ComponentProps<typeof MessageList>, "messages">;

function renderTrimmed(
  rows: Message[] = transcript,
  initialProps: ListProps = {},
) {
  const server = new TrimmingServer(rows);
  let append!: (message: Message) => void;
  let setProps!: (props: ListProps) => void;
  function Harness() {
    const [messages, setMessages] = useState(() => trimWindow(rows));
    const [props, updateProps] = useState(initialProps);
    setProps = updateProps;
    const latest = useRef({ messages }).current;
    latest.messages = messages;
    append = (message) => setMessages((current) => [...current, message]);
    const hydration = useMemo(
      () =>
        new MessageHydration({
          window: () => new AbortController().signal,
          pendingFullReload: () => undefined,
          readMessages: () => latest.messages,
          mayRequest: () => true,
          request: (messageIds) =>
            server.hydrateSessionMessages({
              projectId: "p",
              sessionId: "s",
              messageIds: [...messageIds],
              transport: new FakeSourceTransport(),
            }),
          apply: (complete) => {
            latest.messages = hydrateTrimmedMessages(latest.messages, complete);
            setMessages(latest.messages);
          },
          reloadInFull: vi.fn(),
        }),
      [latest],
    );
    if (messages.some(isBodyTrimmed)) hydration.noteTrimmedRows();
    return (
      <Providers>
        <MessageList
          {...props}
          messages={messages}
          messageHydration={hydration}
        />
      </Providers>
    );
  }
  const view = render(<Harness />);
  const query = (selector: string) =>
    view.container.querySelector<HTMLElement>(selector);
  const queryAll = (selector: string) => [
    ...view.container.querySelectorAll<HTMLElement>(selector),
  ];
  return {
    ...view,
    server,
    query,
    queryAll,
    requested: () => server.hydrations.map(({ ids }) => ids),
    setProps: (props: ListProps) => act(async () => setProps(props)),
    pills: () => queryAll("[data-conversation-activity-summary]"),
    append: (message: Message) => act(async () => append(message)),
    pill: () => query("[data-conversation-activity-summary]")!,
    status: () =>
      query("[data-conversation-activity-row] [data-absent-bodies-status]"),
    groupStatus: () =>
      query("[data-explored-group] [data-absent-bodies-status]"),
    announcement: () => query("[data-absent-bodies-announcement]")?.textContent,
    row: (id: string) => query(`[data-render-id="${id}"]`)!,
    settle: () => act(async () => {}),
    answer: (call: number) =>
      act(async () => server.hydrations[call]?.answer()),
    fail: (call: number) =>
      act(async () => server.hydrations[call]?.fail(new Error("offline"))),
  };
}

const click = (element: HTMLElement) =>
  act(async () => {
    fireEvent.click(element);
  });

describe("MessageList with trimmed messages", () => {
  it("loads a turn once when it is expanded, and never shows it as complete before", async () => {
    setConversationViewPreference(true);
    const view = renderTrimmed();
    await view.settle();
    expect(view.server.hydrations).toHaveLength(0);
    expect(view.status()).toBeNull();
    expect(view.announcement()).toBe("");

    view.pill().focus();
    await click(view.pill());
    expect(view.server.hydrations).toHaveLength(1);
    expect(view.status()?.textContent).toBe("conversationBodyLoading");
    expect(view.announcement()).toBe("conversationBodiesAnnounceLoading");

    // Known facts are shown, and each row says that the rest is on its way.
    const build = view.row("build");
    expect(build.textContent).toContain("run build-0");
    expect(build.querySelector("[data-absent-body='loading']")).not.toBeNull();
    expect(build.querySelector("[data-tool-row]")).toBeNull();
    expect(view.query("details[data-thinking-block]")?.textContent).toContain(
      "thought-2-thought-0",
    );
    // A failure is always complete, although its command message may not be.
    expect(view.row("broken").querySelector("[data-tool-row]")).not.toBeNull();
    // A read opens its content in a modal, which has nothing to show yet.
    expect(view.groupStatus()?.textContent).toBe("conversationBodyLoading");
    const reads = view.queryAll("[data-explored-entry]");
    expect(reads.map((entry) => entry.textContent)).toEqual([
      expect.stringContaining("one.ts"),
      expect.stringContaining("two.ts"),
    ]);
    expect(view.query("[data-explored-entry] button")).toBeNull();

    await view.answer(0);
    expect(view.queryAll("[data-absent-body]")).toEqual([]);
    expect(view.status()).toBeNull();
    expect(view.announcement()).toBe("conversationBodiesAnnounceLoaded");
    expect(view.row("build").querySelector("[data-tool-row]")).not.toBeNull();
    expect(view.query("[data-explored-entry] button")).not.toBeNull();
    expect(document.activeElement).toBe(view.pill());

    await click(view.pill());
    await click(view.pill());
    expect(view.queryAll("[data-absent-body]")).toEqual([]);
    expect(view.server.hydrations).toHaveLength(1);
  });

  it("reports a failure on the turn and its rows, and retries from either", async () => {
    setConversationViewPreference(true);
    const view = renderTrimmed();
    await click(view.pill());
    await view.fail(0);
    expect(view.announcement()).toBe("conversationBodiesAnnounceFailed");
    const failedRow = view.row("build").querySelector("button")!;
    expect(failedRow.textContent).toContain("conversationBodiesFailed");

    const retry = view.status()!.querySelector<HTMLElement>("button")!;
    retry.focus();
    await click(retry);
    expect(view.status()?.textContent).toBe("conversationBodyLoading");
    expect(document.activeElement).toBe(view.pill());
    await view.fail(1);

    // From a row, focus stays on that row through to its complete form.
    failedRow.focus();
    await click(failedRow);
    expect(document.activeElement).toBe(failedRow);
    expect(failedRow.getAttribute("aria-disabled")).toBe("true");
    await click(failedRow);
    expect(view.server.hydrations).toHaveLength(3);
    await view.answer(2);
    expect(view.queryAll("[data-absent-body]")).toEqual([]);
    expect(view.row("build").contains(document.activeElement)).toBe(true);
  });

  it("completes a turn that gains trimmed rows while it is expanded", async () => {
    setConversationViewPreference(true);
    const view = renderTrimmed();
    await click(view.pill());
    await view.answer(0);

    const [call, result] = trimWindow([
      toolCall("late", 9),
      toolResult("late", 9),
    ]) as [Message, Message];
    view.server.transcript = [
      ...transcript,
      toolCall("late", 9),
      toolResult("late", 9),
    ];
    await view.append(call);
    await view.append(result);
    await view.settle();
    await view.answer(1);
    await view.answer(2);
    expect(view.requested().slice(1)).toEqual([["late-use"], ["late-result"]]);
    expect(view.queryAll("[data-absent-body]")).toEqual([]);
  });

  it("shows pending rows and loads them when Conversation View is off", async () => {
    setConversationViewPreference(false);
    const view = renderTrimmed();
    await view.settle();
    expect(view.pill()).toBeNull();
    expect(view.server.hydrations).toHaveLength(1);
    expect(
      view.row("build").querySelector("[data-absent-body]"),
    ).not.toBeNull();
    await view.fail(0);
    await click(view.query("[data-absent-body='error'] button")!);
    await view.answer(1);
    expect(view.queryAll("[data-absent-body]")).toEqual([]);
  });

  it("loads the body of a wait that a shell poll was folded with", async () => {
    setConversationViewPreference(true);
    const rows = [
      prompt("ask", 0),
      ...call("launch", "Bash", { command: "make all" }, "session_id=7", 1),
      ...call(
        "poll",
        "WriteStdin",
        { session_id: 7 },
        "Script running with cell ID 92",
        3,
      ),
      ...call("wait", "wait", { cell_id: "92" }, longText("collected"), 5),
      assistantMessage("answer", "All done.", "2026-12-23T10:00:09.000Z"),
    ];
    expect(trimWindow(rows).filter(isBodyTrimmed).map(getMessageId)).toEqual([
      "wait-result",
    ]);
    const view = renderTrimmed(rows);
    await click(view.pill());
    expect(view.requested()).toEqual([["wait-result"]]);
    expect(view.status()?.textContent).toBe("conversationBodyLoading");
    expect(
      view.row("poll").querySelector("[data-absent-body='loading']"),
    ).not.toBeNull();

    await view.answer(0);
    expect(view.status()).toBeNull();
    const row = view.row("poll");
    expect(row.querySelector("[data-absent-body]")).toBeNull();
    await click(row.querySelector<HTMLElement>("[data-tool-row] button")!);
    expect(row.textContent).toContain("collected-399");
  });

  it("opens no file from a compound read before its command is here", async () => {
    setConversationViewPreference(true);
    const [use, result] = call(
      "reads",
      "Bash",
      { command: "sed -n 1,9p src/a.ts && sed -n 5,20p src/b.ts" },
      longText("file"),
      1,
    ) as [Message, Message];
    const block = blocksOf(use)[0]!;
    const read = (name: string, startLine: number, endLine: number) => ({
      kind: "read" as const,
      path: `src/${name}`,
      absolutePath: `/repo/src/${name}`,
      name,
      startLine,
      endLine,
    });
    block._displayActions = [
      read("a.ts", 1, 9),
      read("b.ts", 5, 20),
    ] as ContentBlock["_displayActions"];
    const view = renderTrimmed([
      prompt("ask", 0),
      use,
      result,
      assistantMessage("answer", "Read.", "2026-12-23T10:00:09.000Z"),
    ]);
    await click(view.pill());
    const reads = () => view.queryAll("[data-explored-entry]");
    const labels = reads().map((entry) => entry.textContent);
    expect(labels).toEqual([
      expect.stringContaining("a.ts"),
      expect.stringContaining("b.ts"),
    ]);
    expect(
      reads().flatMap((entry) => [...entry.querySelectorAll("a, button")]),
    ).toEqual([]);

    await view.answer(0);
    expect(reads()).toHaveLength(2);
    for (const entry of reads())
      expect(entry.querySelector("a, button")).not.toBeNull();
  });

  it("shows a whole thought although its message lacks another body", async () => {
    setConversationViewPreference(true);
    const old = toolCall("mixed", 1);
    const thought = (text: string, signature?: string): ContentBlock => ({
      type: "thinking",
      thinking: text,
      ...(signature ? { signature } : {}),
    });
    const content = [
      thought("Signed and whole.", "s".repeat(40)),
      thought("Short, never signed."),
      thought(longText("cut")),
      ...blocksOf(old),
    ];
    const rows = [
      prompt("ask", 0),
      { ...old, message: { role: "assistant" as const, content } },
      toolResult("mixed", 2),
      thinking("thought-2", 7),
      thinking("thought-3", 8),
      assistantMessage("answer", "All done.", "2026-12-23T10:00:09.000Z"),
    ];
    const view = renderTrimmed(rows);
    await click(view.pill());
    expect(view.requested()[0]).toContain("mixed-use");
    const absent = (index: number) =>
      view.row(`mixed-use-${index}`).querySelector("[data-absent-body]");
    expect([0, 1, 2].map((index) => absent(index) !== null)).toEqual([
      false,
      false,
      true,
    ]);
    await view.fail(0);
    expect(absent(0)).toBeNull();
    expect(view.row("mixed-use-0").textContent).toContain("Signed and whole.");
  });

  it("returns focus to the summary when Retry goes away by itself", async () => {
    setConversationViewPreference(true);
    const view = renderTrimmed();
    await click(view.pill());
    await view.fail(0);
    view.status()!.querySelector<HTMLElement>("button")!.focus();

    const [late] = trimWindow([toolCall("late", 9), toolResult("late", 9)]);
    await view.append(late!);
    await view.settle();
    expect(view.status()?.textContent).toBe("conversationBodyLoading");
    expect(document.activeElement).toBe(view.pill());
  });

  it("requests one turn at a time, and none once the session is parked", async () => {
    setConversationViewPreference(true);
    const view = renderTrimmed(turns(4));
    for (const pill of view.pills()) await click(pill);
    expect(view.requested()).toEqual([["t0-use", "t0-result"]]);
    await view.answer(0);
    expect(view.requested()).toHaveLength(2);

    await view.setProps({ inert: true });
    await view.answer(1);
    await view.settle();
    expect(view.requested()).toHaveLength(2);

    await view.setProps({});
    await view.settle();
    expect(view.requested()[2]).toEqual([
      "t2-use",
      "t2-result",
      "t3-use",
      "t3-result",
    ]);
  });

  it("does not request rows that search has filtered out", async () => {
    setConversationViewPreference(true);
    const view = renderTrimmed(turns(3));
    for (const pill of view.pills()) await click(pill);
    await act(async () => requestSessionIsearchOpen());
    await act(async () => {
      fireEvent.change(view.query("input[type='search'], input")!, {
        target: { value: "ask 1" },
      });
    });
    await waitFor(() =>
      expect(view.query("[data-render-id='ask 2']")).toBeNull(),
    );
    await view.answer(0);
    expect(view.requested()[1]).toEqual(["t1-use", "t1-result"]);
    await view.answer(1);
    await view.settle();
    expect(view.requested()).toHaveLength(2);
  });

  it("requests turns only as the first render reaches them", async () => {
    vi.useFakeTimers();
    try {
      setConversationViewPreference(false);
      const view = renderTrimmed(turns(160), {
        progressiveRenderEnabled: true,
        progressiveRenderKey: "session",
      });
      await view.settle();
      expect(view.requested()).toHaveLength(1);
      expect(view.requested()[0]).toContain("t159-use");
      expect(view.requested()[0]).not.toContain("t0-use");

      for (let step = 0; step < 20; step += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        await view.answer(step);
      }
      expect(view.requested().flat()).toContain("t0-use");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never looks through a complete transcript for trimmed rows", async () => {
    setConversationViewPreference(true);
    let reads = 0;
    const rows = turns(60).map((row) =>
      Object.defineProperty({ ...row }, "_bodyTrimmed", {
        enumerable: false,
        get() {
          reads += 1;
          return undefined;
        },
      }),
    );
    const hydration = new MessageHydration({
      window: () => new AbortController().signal,
      pendingFullReload: () => undefined,
      readMessages: () => rows,
      mayRequest: () => true,
      request: vi.fn(),
      apply: vi.fn(),
      reloadInFull: vi.fn(),
    });
    const list = (streamed: string) => (
      <Providers>
        <MessageList
          messages={[
            ...rows,
            prompt("live", 900),
            assistantMessage("stream", streamed, "2026-12-23T10:20:00.000Z"),
          ]}
          messageHydration={hydration}
          isStreaming
        />
      </Providers>
    );
    const view = render(list("One"));
    await act(async () => {});
    reads = 0;
    for (const text of ["One two", "One two three", "One two three four"]) {
      view.rerender(list(text));
      await act(async () => {});
    }
    expect(view.container.textContent).toContain("One two three four");
    expect(reads).toBe(0);
  });

  it("adds nothing for complete messages", async () => {
    setConversationViewPreference(true);
    const view = render(
      <Providers>
        <MessageList messages={transcript} />
      </Providers>,
    );
    await click(
      view.container.querySelector<HTMLElement>(
        "[data-conversation-activity-summary]",
      )!,
    );
    expect(
      view.container.querySelector(
        "[data-absent-body], [data-absent-bodies-status], [data-absent-bodies-announcement]",
      ),
    ).toBeNull();
  });
});
