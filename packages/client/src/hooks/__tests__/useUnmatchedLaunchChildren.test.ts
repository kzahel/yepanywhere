// @vitest-environment jsdom

import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { Message } from "../../types";
import { useUnmatchedLaunchChildren } from "../useUnmatchedLaunchChildren";

const { getAgentMappings } = vi.hoisted(() => ({ getAgentMappings: vi.fn() }));
vi.mock("../../api/client", () => ({ api: { getAgentMappings } }));

const launch = (id: string, name = "Task"): Message => ({
  uuid: `use-${id}`,
  type: "assistant",
  message: {
    role: "assistant",
    content: [
      { type: "tool_use", id, name, input: { description: "Search the docs" } },
    ],
  },
});
const answer = (
  id: string,
  content: string,
  extra: { is_error?: boolean } = {},
  toolUseResult?: unknown,
): Message => ({
  uuid: `result-${id}`,
  type: "user",
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: id, content, ...extra }],
  },
  toolUseResult,
});
const text = (uuid: string): Message => ({
  uuid,
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text: uuid }] },
});
/** OpenCode's summary: its own child id, and no launch call. */
const child = (
  id: string,
  fields: Partial<ProviderChildSessionSummary> = {},
): ProviderChildSessionSummary => ({
  id,
  parentSessionId: "ses_parent",
  title: "Search the docs",
  updatedAt: "2026-01-02T10:00:00.000Z",
  ...fields,
});

/** The hook in a session that remembers the matches, as the store does. */
function openSession(messages: Message[]) {
  const props = {
    projectId: "proj-1",
    sessionId: "ses_parent",
    messages,
    providerChildren: [] as ProviderChildSessionSummary[],
    childIdByCall: new Map<string, string>() as ReadonlyMap<string, string>,
    ready: true,
    registerToolUseAgent: (toolUseId: string, agentId: string) => {
      props.childIdByCall = new Map(props.childIdByCall).set(
        toolUseId,
        agentId,
      );
    },
  };
  const hook = renderHook(() => useUnmatchedLaunchChildren({ ...props }));
  const settle = () =>
    act(async () => {
      hook.rerender();
      await Promise.resolve();
      await Promise.resolve();
      hook.rerender();
    });
  return {
    async change(next: Partial<typeof props> = {}) {
      Object.assign(props, next);
      await settle();
    },
    child: (call: string) => props.childIdByCall.get(call),
  };
}

beforeEach(() => {
  getAgentMappings.mockReset();
  getAgentMappings.mockResolvedValue({ mappings: [] });
});

it("finds a child launched after the page opened", async () => {
  const history = [launch("call_1"), answer("call_1", "agentId: ses_old")];
  const session = openSession(history);
  await session.change();
  expect(getAgentMappings).not.toHaveBeenCalled();

  // The child does not exist yet, so nothing could answer.
  const messages = [...history, launch("call_2")];
  await session.change({ messages });
  expect(getAgentMappings).not.toHaveBeenCalled();

  getAgentMappings.mockResolvedValue({
    mappings: [{ toolUseId: "call_2", agentId: "ses_child" }],
  });
  const providerChildren = [child("ses_child")];
  await session.change({ providerChildren });
  expect(getAgentMappings).toHaveBeenCalledTimes(1);
  expect(session.child("call_2")).toBe("ses_child");
  await session.change({ messages: [...messages, text("next")] });
  expect(getAgentMappings).toHaveBeenCalledTimes(1);
});

it("asks again after an early or failed answer, but never on a loop", async () => {
  const messages = [launch("call_1")];
  const session = openSession(messages);
  await session.change();
  // The one question after a load.
  expect(getAgentMappings).toHaveBeenCalledTimes(1);

  // Streaming, and the child's own progress, change nothing.
  for (let step = 0; step < 5; step += 1)
    await session.change({ messages: [...messages, text(`step-${step}`)] });
  expect(getAgentMappings).toHaveBeenCalledTimes(1);

  getAgentMappings.mockRejectedValueOnce(new Error("offline"));
  for (const second of [1, 2, 3])
    await session.change({
      providerChildren: [
        child("ses_child", { updatedAt: `2026-01-02T10:00:0${second}.000Z` }),
      ],
    });
  expect(getAgentMappings).toHaveBeenCalledTimes(2);

  getAgentMappings.mockResolvedValue({
    mappings: [{ toolUseId: "call_1", agentId: "ses_child" }],
  });
  await session.change({
    messages: [...messages, answer("call_1", "Two pages mention it.")],
  });
  expect(getAgentMappings).toHaveBeenCalledTimes(3);
  expect(session.child("call_1")).toBe("ses_child");
});

it("asks once more when a launch ends, without any child summary", async () => {
  const pending = [launch("call_1")];
  const session = openSession(pending);
  await session.change();
  expect(getAgentMappings).toHaveBeenCalledTimes(1);

  getAgentMappings.mockResolvedValue({
    mappings: [{ toolUseId: "call_1", agentId: "ses_child" }],
  });
  // The answer quotes a field that its row does not read as the child's id.
  const ended = [
    ...pending,
    answer("call_1", 'The route returns {"agent_id": "example"}.'),
  ];
  await session.change({ messages: ended });
  expect(getAgentMappings).toHaveBeenCalledTimes(2);
  expect(session.child("call_1")).toBe("ses_child");
  await session.change({ messages: [...ended, text("next")] });
  expect(getAgentMappings).toHaveBeenCalledTimes(2);
});

it("does not repeat an empty answer about an ended launch", async () => {
  const messages = [launch("call_1"), answer("call_1", "Done.")];
  const session = openSession(messages);
  await session.change();
  for (let step = 0; step < 3; step += 1)
    await session.change({ messages: [...messages, text(`step-${step}`)] });
  expect(getAgentMappings).toHaveBeenCalledTimes(1);
});

it.each([
  [
    "its summary names the call",
    [launch("call_1", "Agent")],
    child("child-1", { toolUseId: "call_1" }),
  ],
  [
    "Codex refused it in plain words",
    [
      launch("call_1", "spawn_agent"),
      answer("call_1", "agent path `/root/review` already exists"),
    ],
    child("child-1"),
  ],
  [
    "its text answer names the child",
    [
      launch("call_1", "Agent"),
      answer(
        "call_1",
        "Async agent launched successfully.\nagentId: child-1 (internal ID)",
      ),
    ],
    child("child-1"),
  ],
  [
    "its result names the child",
    [
      launch("call_1", "Agent"),
      answer(
        "call_1",
        "Async agent launched",
        {},
        { status: "async_launched", agentId: "child-1" },
      ),
    ],
    child("child-1"),
  ],
  [
    "it was refused",
    [
      launch("call_1"),
      answer("call_1", "User rejected tool use", { is_error: true }),
    ],
    child("child-1"),
  ],
])("does not ask about a launch when %s", async (reason, messages, summary) => {
  const session = openSession(messages);
  await session.change({ providerChildren: [summary] });
  await session.change({ messages: [...messages, text("next")] });
  expect(getAgentMappings.mock.calls.length).toBe(
    // The page opens before the first summary arrives.
    reason === "its summary names the call" ? 1 : 0,
  );
});
