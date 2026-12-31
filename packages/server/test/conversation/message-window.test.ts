import type { Message } from "@yep-anywhere/shared/transcript/message";
import { expect, it, vi } from "vitest";
import { createConversationWindowRead } from "../../src/core-api/conversation-window.js";

const user = (id: string, text: string): Message => ({
  type: "user",
  uuid: id,
  message: { role: "user", content: text },
});
const agent = (id: string, text: string): Message => ({
  type: "assistant",
  uuid: id,
  message: { role: "assistant", content: [{ type: "text", text }] },
});
const tool = (id: string): Message => ({
  type: "assistant",
  uuid: id,
  message: {
    role: "assistant",
    content: [{ type: "tool_use", id, name: "Bash", input: {} }],
  },
});
const ask = (mode: string, title: string) =>
  `[YA-ASK mode=${mode}]\nQ: ${title}\nOptions: Yes | No\n[/YA-ASK]`;

/** A transcript whose older messages a small compaction window leaves out. */
function reader(
  messages: Message[],
  earlier: Message[] = [],
  senders: Record<string, string> = {},
  logged: Record<string, string> = {},
) {
  const close = vi.fn();
  const read = createConversationWindowRead(
    async (sessionId, _invalidate, _signal, compactions) => ({
      close,
      read: async () => ({
        sessionId,
        activity: "idle",
        pendingRequests: [],
        messages: compactions === 20 ? [...earlier, ...messages] : messages,
        sourceCoverage: {
          complete: true,
          earlierOutsideScope:
            earlier.length && compactions !== 20 ? "yes" : "no",
        },
      }),
    }),
    () => new Map(Object.entries(senders)),
    async (_sessionId, messageId) => logged[messageId],
  );
  return { read, close };
}

const transcript = [
  user("u1", "Start"),
  agent("a1", "One."),
  tool("t1"),
  agent(
    "a2",
    `Two paths.\n\n${ask("async", "Split it?")}\n${ask("async", "Name it?")}`,
  ),
  user("u2", "> Split it?\n\nYes, split it"),
  agent("a3", "Done."),
];

it("reads the messages around a transcript id, without tools, and what each question was answered", async () => {
  const { read, close } = reader(transcript);
  const view = await read("s", { around: "a2", before: "1", after: "1" }, []);
  expect(view.messages.map(({ id }) => id)).toEqual(["a1", "a2", "u2"]);
  expect(view.messages[1]!.questions).toEqual([
    {
      index: 0,
      title: "Split it?",
      options: ["Yes", "No"],
      mode: "async",
      answer: "Yes, split it",
    },
    { index: 1, title: "Name it?", options: ["Yes", "No"], mode: "async" },
  ]);
  expect(view.messages[0]).not.toHaveProperty("questions");
  expect(view.coverage).toMatchObject({
    aroundMessageId: "a2",
    earlierInScope: true,
    laterInScope: true,
  });
  expect(close).toHaveBeenCalledTimes(1);
});

it("looks past recent compactions, and takes the latest message by name", async () => {
  const { read } = reader(transcript.slice(4), transcript.slice(0, 4));
  const old = await read("s", { around: "a2", before: "0", after: "0" }, []);
  expect(old.messages.map(({ id }) => id)).toEqual(["a2"]);
  const latest = await read("s", { around: "latest", before: "0" }, []);
  expect(latest.coverage.aroundMessageId).toBe("a3");
  await expect(read("s", { around: "gone" }, [])).rejects.toMatchObject({
    code: "anchor_unavailable",
    status: 404,
  });
});

it("finds a question whose live row has another id than its log by its title, unless it was asked twice", async () => {
  const preview = {
    messageId: "log-id",
    index: 0,
    title: "Split it?",
    age: 0,
  };
  const view = await reader(transcript).read("s", { around: "log-id" }, [
    preview,
  ]);
  expect(view.coverage.aroundMessageId).toBe("a2");
  await expect(
    reader([...transcript, agent("a4", ask("async", "Split it?"))]).read(
      "s",
      { around: "log-id" },
      [preview],
    ),
  ).rejects.toMatchObject({ code: "anchor_unavailable" });
});

it("still finds it once it is answered, and so listed no more, by what the log says it asked", async () => {
  const { read } = reader(transcript, [], {}, { "log-id": "Split it?" });
  const view = await read("s", { around: "log-id" }, []);
  expect(view.coverage.aroundMessageId).toBe("a2");
  expect(
    view.messages.find(({ id }) => id === "a2")!.questions![0],
  ).toMatchObject({ answer: "Yes, split it" });
});

it("counts a blocking question as answered by whatever the user said next", async () => {
  const { read } = reader([
    agent("b1", ask("blocking", "Drop it?")),
    user("u1", "Go ahead"),
  ]);
  const view = await read("s", { around: "b1" }, []);
  expect(view.messages[0]!.questions).toMatchObject([{ answer: "Go ahead" }]);
});

it("numbers Codex's own questions before the text's", async () => {
  const { read } = reader([
    {
      ...agent("c1", ask("async", "From text?")),
      codexAgentMessageDelivery: "async",
      codexAsyncQuestions: [{ title: "Native?", options: ["A"] }],
    },
  ]);
  const view = await read("s", { around: "c1" }, []);
  expect(
    view.messages[0]!.questions!.map(({ index, title }) => [index, title]),
  ).toEqual([
    [0, "Native?"],
    [1, "From text?"],
  ]);
});

const answersOf = async (
  messages: Message[],
  around: string,
  senders?: Record<string, string>,
) => {
  const view = await reader(messages, [], senders).read("s", { around }, []);
  const asking = view.messages.find(({ id }) => id === around)!;
  return asking.questions!.map(({ answer }) => answer);
};

it.each([
  ["automatic", { messageMetadata: { origin: "automation" } }, undefined],
  ["hidden", { messageMetadata: { hidden: true } }, undefined],
  ["coordination", { messageMetadata: { origin: "coordination" } }, "Yes"],
  [
    "another session's live",
    { messageMetadata: { sourceSessionId: "b" } },
    "Yes",
  ],
])("lets an %s turn answer at most what it quotes", async (_, sent, quoted) => {
  const asks = agent(
    "a",
    `${ask("blocking", "Drop it?")}\n${ask("async", "Rename?")}`,
  );
  const turn = { ...user("u", "> Rename?\n\nYes"), ...sent };
  expect(await answersOf([asks, turn], "a")).toEqual([undefined, quoted]);
});

it("knows a saved turn of another session only by the record beside the transcript", async () => {
  const messages = [
    agent("a", `${ask("blocking", "Drop it?")}\n${ask("async", "Rename?")}`),
    user("u", "> Rename?\n\nYes"),
  ];
  expect(await answersOf(messages, "a", { u: "boss" })).toEqual([
    undefined,
    "Yes",
  ]);
  // The session's own id there names no peer.
  expect(await answersOf(messages, "a", { u: "s" })).toEqual([
    "> Rename?\n\nYes",
    "Yes",
  ]);
});

it("takes the latest reply, and gives it to the latest question with its title", async () => {
  const once = [
    agent("a", ask("async", "Rename?")),
    user("u1", "> Rename?\n\nYes"),
    user("u2", "> Rename?\n\nNo, wait"),
  ];
  expect(await answersOf(once, "a")).toEqual(["No, wait"]);
  const twice = [
    agent("a", ask("async", "Rename?")),
    agent("b", ask("async", "Rename?")),
    user("u", "> Rename?\n\nYes"),
  ];
  expect(await answersOf(twice, "a")).toEqual([undefined]);
  expect(await answersOf(twice, "b")).toEqual(["Yes"]);
});

it("reads no questions out of what a user pasted", async () => {
  const messages = [
    agent("a", ask("async", "Rename?")),
    user("u", ask("async", "Rename?")),
  ];
  expect(await answersOf(messages, "u")).toEqual([]);
  const view = await reader(messages).read("s", { around: "log" }, [
    { messageId: "log", index: 0, title: "Rename?", age: 0 },
  ]);
  expect(view.coverage.aroundMessageId).toBe("a");
});

it("closes a passed-on question by YA's note for that session alone", async () => {
  const passed = (session: string) =>
    `[YA-ASK mode=blocking session=${session} ask=m1:0]\n[/YA-ASK]`;
  const messages = [
    agent("a", `${passed("worker-1-long")}\n${passed("worker-2-long")}`),
    user("u1", "What else is running?"),
    {
      ...user(
        "u2",
        '<ya-boss>\nNews:\n  User answered worker-2 (ask=m1:0): "Merge"\n</ya-boss>\n\nNews of the sessions under you.',
      ),
      messageMetadata: { origin: "automation" },
    },
  ];
  expect(await answersOf(messages, "a")).toEqual([undefined, "Merge"]);
});

it("says that a message was cut", async () => {
  const long = agent("a", "x".repeat(200_000));
  const view = await reader([long]).read("s", { around: "a" }, []);
  expect(view.coverage).toMatchObject({
    completeForRequest: false,
    limitedBy: ["bytes"],
  });
});
