// @vitest-environment jsdom

import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import type { ProviderChildEvidence } from "@yep-anywhere/shared/provider-child-status";
import { compileTranscriptProjection } from "@yep-anywhere/shared/transcript/compiler";
import { trimConversationBodies } from "@yep-anywhere/shared/transcript/conversationBodyTrim";
import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { memo } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SchemaValidationProvider } from "../../contexts/SchemaValidationContext";
import { SessionMetadataProvider } from "../../contexts/SessionMetadataContext";
import {
  SubagentLaunchProvider,
  useLaunchedChild,
} from "../../contexts/SubagentLaunchContext";
import { ToastProvider } from "../../contexts/ToastContext";
import { I18nProvider } from "../../i18n";
import type { Message } from "../../types";
import { RenderItemComponent } from "../RenderItemComponent";

const NOW = Date.parse("2026-01-02T10:00:00.000Z");
const ENCRYPTED = `gAAAAAB${"synthetic-ciphertext_".repeat(20)}`;
const NO_CALLS = new Map<string, string>();

interface ChildFacts {
  providerChildren?: ProviderChildSessionSummary[];
  childIdByCall?: ReadonlyMap<string, string>;
  evidence?: ProviderChildEvidence;
  owned?: boolean;
  inTurn?: boolean;
}

const useCall = (id: string, name: string, input: object): Message => ({
  uuid: `use-${id}`,
  type: "assistant",
  message: {
    role: "assistant",
    content: [{ type: "tool_use", id, name, input }],
  },
});

const answer = (
  id: string,
  content: unknown,
  extra: { isError?: boolean; toolUseResult?: unknown } = {},
): Message => ({
  uuid: `result-${id}`,
  type: "user",
  message: {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: id,
        content: content as string,
        ...(extra.isError ? { is_error: true } : {}),
      },
    ],
  },
  ...(extra.toolUseResult ? { toolUseResult: extra.toolUseResult } : {}),
});

const summary = (
  id: string,
  extra: Partial<ProviderChildSessionSummary> = {},
): ProviderChildSessionSummary => ({
  id,
  parentSessionId: "session-1",
  updatedAt: new Date(NOW - 10_000).toISOString(),
  ...extra,
});

function transcript(
  messages: Message[],
  {
    providerChildren,
    childIdByCall = NO_CALLS,
    evidence,
    owned = true,
    inTurn = true,
  }: ChildFacts = {},
) {
  return (
    <I18nProvider>
      <MemoryRouter>
        <SessionMetadataProvider
          projectId="proj-1"
          projectPath="/test/project"
          sessionId="session-1"
        >
          <ToastProvider>
            <SchemaValidationProvider>
              <SubagentLaunchProvider
                providerChildren={providerChildren}
                childIdByCall={childIdByCall}
                evidence={evidence}
                owned={owned}
                inTurn={inTurn}
              >
                {compileTranscriptProjection(messages).map((item) => (
                  <RenderItemComponent
                    key={item.id}
                    item={item}
                    isStreaming={false}
                    thinkingExpanded={false}
                    toggleThinkingExpanded={() => {}}
                  />
                ))}
              </SubagentLaunchProvider>
            </SchemaValidationProvider>
          </ToastProvider>
        </SessionMetadataProvider>
      </MemoryRouter>
    </I18nProvider>
  );
}

const row = () => {
  const element = document.querySelector<HTMLElement>("[data-subagent-launch]");
  if (!element) throw new Error("no launch row");
  return {
    status: element.dataset.subagentLaunch,
    name: element.querySelector("[data-subagent-name]")?.textContent,
    text: element.textContent ?? "",
    open: element.querySelector("a")?.getAttribute("href") ?? null,
    disclosure: element.querySelector("button[aria-expanded]"),
    refusal: element.querySelector("[data-subagent-refusal]")?.textContent,
  };
};

const openPath = (childId: string) =>
  `/projects/proj-1/sessions/session-1/agents/${childId}`;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Claude launches", () => {
  const foreground = useCall("toolu_1", "Agent", {
    description: "Benchmark the parser",
    prompt: "Run the benchmark once.",
    subagent_type: "general-purpose",
    model: "haiku",
  });
  const completed = answer("toolu_1", [{ type: "text", text: "raw frame" }], {
    toolUseResult: {
      status: "completed",
      prompt: "Run the benchmark once.",
      agentId: "child-1",
      agentType: "general-purpose",
      content: [{ type: "text", text: "Parsed in **0.9 s**." }],
      resolvedModel: "claude-haiku-5-5",
      totalDurationMs: 4_829,
      totalTokens: 20_455,
      totalToolUseCount: 1,
    },
  });

  it("follows a foreground launch from pending to its answer", () => {
    const view = render(transcript([foreground]));
    expect(row()).toMatchObject({
      status: "running",
      name: "Benchmark the parser",
      open: null,
      disclosure: null,
    });
    expect(row().text).not.toMatch(/\b0 ?ms|\b0 tokens/);

    // The child becomes known while the call is still pending.
    const providerChildren = [summary("child-1", { toolUseId: "toolu_1" })];
    view.rerender(transcript([foreground], { providerChildren }));
    expect(row()).toMatchObject({
      status: "running",
      open: openPath("child-1"),
    });

    view.rerender(transcript([foreground, completed], { providerChildren }));
    expect(row()).toMatchObject({
      status: "completed",
      open: openPath("child-1"),
    });
    expect(row().text).toContain("general-purpose");
    expect(row().text).toMatch(/haiku/i);
    expect(row().text).toContain("20,455 tokens");
    expect(row().text).toContain("4.8");
    expect(screen.queryByText(/Parsed in/)).toBeNull();
    fireEvent.click(row().disclosure!);
    expect(screen.getByText(/Parsed in/)).toBeTruthy();
    expect(row().text).not.toContain("raw frame");
  });

  const background = [
    useCall("toolu_2", "Agent", {
      description: "Review the lexer",
      prompt: "Review it.",
      run_in_background: true,
    }),
  ];
  const structuredLaunch = answer("toolu_2", "Async agent launched", {
    toolUseResult: {
      isAsync: true,
      status: "async_launched",
      agentId: "child-2",
      description: "Review the lexer",
      resolvedModel: "claude-haiku-5-5",
      prompt: "Review it.",
      outputFile: "/tmp/child-2.output",
    },
  });
  const textLaunch = answer("toolu_2", [
    {
      type: "text",
      text: "Async agent launched successfully.\nagentId: child-2 (internal ID)\nThe agent is working in the background.",
    },
  ]);

  it.each([
    ["structured", structuredLaunch],
    ["text-only", textLaunch],
  ])("never ends or sticks a %s background launch by itself", (_, launch) => {
    const messages = [...background, launch];
    const view = render(transcript(messages));
    expect(row()).toMatchObject({
      status: "launched",
      name: "Review the lexer",
      open: openPath("child-2"),
      disclosure: null,
    });
    expect(row().text).not.toMatch(/tokens|\d ?ms|undefined/);

    const providerChildren = [summary("child-2", { toolUseId: "toolu_2" })];
    const during = (status: "running" | "completed" | "failed" | "settled") =>
      transcript(messages, {
        providerChildren,
        evidence: { subagents: [{ id: "child-2", status }] },
      });
    view.rerender(during("running"));
    expect(row().status).toBe("running");
    view.rerender(during("failed"));
    expect(row()).toMatchObject({
      status: "failed",
      open: openPath("child-2"),
    });
    view.rerender(during("settled"));
    expect(row().status).toBe("finished");
    view.rerender(during("completed"));
    expect(row().status).toBe("completed");
  });

  /** A background launch is trimmed only once the parent heard of its end. */
  const notified: Message = {
    uuid: "notified",
    type: "user",
    message: {
      role: "user",
      content:
        "<task-notification>\n<task-id>child-2</task-id>\n<tool-use-id>toolu_2</tool-use-id>\n<status>completed</status>\n<summary>Agent done</summary>\n</task-notification>",
    },
  };

  it("stops inferring activity when the window passes, once", () => {
    const messages = [...background, structuredLaunch];
    const providerChildren = [summary("child-2", { toolUseId: "toolu_2" })];
    render(transcript(messages, { providerChildren }));
    expect(row().status).toBe("running");
    expect(vi.getTimerCount()).toBe(1);
    act(() => void vi.advanceTimersByTime(3 * 60_000));
    expect(row().status).toBe("finished");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not call a child running once its process is gone", () => {
    const messages = [...background, structuredLaunch];
    render(
      transcript(messages, {
        providerChildren: [
          summary("child-2", { toolUseId: "toolu_2", status: "running" }),
        ],
        evidence: { subagents: [{ id: "child-2", status: "running" }] },
        owned: false,
        inTurn: false,
      }),
    );
    expect(row().status).toBe("finished");
  });

  it("shows a declined launch with its reason and no way to open it", () => {
    render(
      transcript([
        foreground,
        answer(
          "toolu_1",
          "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).",
          { isError: true, toolUseResult: "User rejected tool use" },
        ),
      ]),
    );
    expect(row()).toMatchObject({
      status: "failed",
      name: "Benchmark the parser",
      open: null,
      disclosure: null,
    });
    expect(row().refusal).toBeTruthy();
  });

  it.each([
    ["a finished launch", [foreground, completed], "Benchmark the parser"],
    [
      "a background launch",
      [...background, structuredLaunch, notified],
      "Review the lexer",
    ],
    [
      "a text-only background launch",
      [...background, textLaunch, notified],
      "Review the lexer",
    ],
  ])("keeps the name of %s while its body is not loaded", (_, rows, name) => {
    const full = structuredClone(rows) as Message[];
    const [block] = full[0]!.message!.content as Array<{
      input: { prompt: string };
    }>;
    block!.input.prompt = "Read every file. ".repeat(400);
    const { messages } = trimConversationBodies(full);
    expect(messages.some(isBodyTrimmed)).toBe(true);

    const view = render(transcript([...messages]));
    expect(document.body.textContent).toContain(name);
    // The row waits for its body instead of guessing an outcome.
    expect(document.querySelector("[data-subagent-launch]")).toBeNull();

    // The loaded body gives the row it would have had.
    view.rerender(transcript(full));
    expect(row()).toMatchObject({
      name,
      status: rows[0] === background[0] ? "launched" : "completed",
    });
  });
});

describe("Codex launches", () => {
  const spawn = (id: string, task_name: string) =>
    useCall(id, "spawn_agent", { task_name, message: ENCRYPTED });
  const accepted = (id: string, name: string) =>
    answer(id, JSON.stringify({ task_name: `/root/${name}` }));

  it("names a launch by its task and never shows the encrypted message", () => {
    const messages = [spawn("call_1", "probe_quick")];
    const view = render(transcript(messages));
    expect(row()).toMatchObject({ status: "running", name: "probe_quick" });

    messages.push(accepted("call_1", "probe_quick"));
    view.rerender(transcript(messages));
    expect(row()).toMatchObject({
      status: "launched",
      name: "probe_quick",
      open: null,
    });

    // The first summary precedes the launch record that names the call.
    view.rerender(
      transcript(messages, {
        providerChildren: [summary("thread-1", { title: "probe_quick" })],
        evidence: { subagents: [{ id: "thread-1", status: "interrupted" }] },
      }),
    );
    expect(row()).toMatchObject({
      status: "interrupted",
      open: openPath("thread-1"),
    });
    expect(document.body.innerHTML).not.toContain("gAAAA");
  });

  it("does not guess between two children of one name", () => {
    render(
      transcript([spawn("call_1", "probe"), accepted("call_1", "probe")], {
        providerChildren: [
          summary("thread-1", { title: "probe", status: "completed" }),
          summary("thread-2", { title: "probe", status: "failed" }),
        ],
      }),
    );
    expect(row()).toMatchObject({ status: "launched", open: null });
  });

  it("reads a refused launch as failed although Codex does not flag it", () => {
    const reason =
      "agent_name must use only lowercase letters, digits, and underscores";
    render(
      transcript([spawn("call_1", "Probe-Quick"), answer("call_1", reason)]),
    );
    expect(row()).toMatchObject({
      status: "failed",
      name: "Probe-Quick",
      open: null,
      refusal: reason,
    });
  });

  it("keeps the older thread id and nickname form working", () => {
    render(
      transcript([
        useCall("call_1", "spawn_agent", {
          agent_type: "reviewer",
          message: "Inspect the implementation",
        }),
        answer(
          "call_1",
          JSON.stringify({ agent_id: "thread-1", nickname: "Parfit" }),
        ),
      ]),
    );
    expect(row()).toMatchObject({
      status: "launched",
      name: "Parfit",
      open: openPath("thread-1"),
    });
    expect(row().text).toContain("reviewer");
  });

  it.each([
    [
      "send_message",
      { target: "/root/probe_quick", message: ENCRYPTED },
      "",
      "Messaged",
      "probe_quick",
    ],
    [
      "followup_task",
      { target: "probe_quick", message: ENCRYPTED },
      "",
      "Followed up with",
      "probe_quick",
    ],
    ["send_message", { target: "/root" }, "", "Messaged", "the main agent"],
    [
      "wait_agent",
      { timeout_ms: 60_000 },
      '{"message":"Wait completed.","timed_out":false}',
      "Waited for",
      "subagents",
    ],
    [
      "wait_agent",
      { timeout_ms: 60_000 },
      '{"message":"Wait timed out.","timed_out":true}',
      "Waited for",
      "subagents · timed out",
    ],
    [
      "interrupt_agent",
      { target: "probe_quick" },
      "",
      "Interrupted",
      "probe_quick",
    ],
    [
      "close_agent",
      { id: "01a2a221-fac1-7701-ba68-7ad04efb7657" },
      "",
      "Closed",
      "Review the lexer",
    ],
  ])("labels %s in one readable line", (name, input, output, verb, target) => {
    const { container } = render(
      transcript([useCall("call_1", name, input), answer("call_1", output)], {
        providerChildren: [
          summary("01a2a221-fac1-7701-ba68-7ad04efb7657", {
            title: "Review the lexer",
          }),
        ],
      }),
    );
    expect(screen.getByText(verb)).toBeTruthy();
    expect(screen.getByText(target)).toBeTruthy();
    expect(container.innerHTML).not.toMatch(/gAAAA|timeout_ms|\{/);
  });

  it("does not claim that a refused follow-up happened", () => {
    render(
      transcript([
        useCall("call_1", "interrupt_agent", { target: "probe_quick" }),
        answer("call_1", "no such agent", { isError: true }),
      ]),
    );
    expect(screen.getByText("Interrupt")).toBeTruthy();
    expect(screen.queryByText("Interrupted")).toBeNull();
    expect(document.body.textContent).toContain("no such agent");
  });
});

describe("other providers", () => {
  it("links an Antigravity child from its result, text answer or summary", () => {
    const call = useCall("call_1", "spawn_agent", {
      description: "Summarize the log",
      subagent_type: "research",
      role: "Log reader",
      prompt: "Read it.",
    });
    const view = render(
      transcript([
        call,
        answer(
          "call_1",
          'Created the following subagent:\n{ "conversationId": "c-1" }',
        ),
      ]),
    );
    expect(row()).toMatchObject({
      status: "launched",
      name: "Summarize the log",
      refusal: undefined,
      open: null,
    });
    view.rerender(
      transcript([
        call,
        answer("call_1", '{"agent_id":"c-1","nickname":"Log reader"}'),
      ]),
    );
    expect(row()).toMatchObject({
      name: "Summarize the log",
      open: openPath("c-1"),
    });
    view.rerender(
      transcript([call, answer("call_1", "quota exceeded", { isError: true })]),
    );
    expect(row()).toMatchObject({
      status: "failed",
      refusal: "quota exceeded",
      open: null,
    });
  });

  it("links a pending OpenCode task and keeps its plain answer readable", () => {
    const call = useCall("call_1", "Task", {
      description: "Search the docs",
      prompt: "Search.",
      subagent_type: "explore",
    });
    const providerChildren = [
      summary("ses_child", { title: "Search the docs" }),
    ];
    const childIdByCall = new Map([["call_1", "ses_child"]]);
    const view = render(
      transcript([call], { providerChildren, childIdByCall }),
    );
    expect(row()).toMatchObject({
      status: "running",
      open: openPath("ses_child"),
    });
    view.rerender(
      transcript([call, answer("call_1", "Two pages mention it.")], {
        providerChildren,
        childIdByCall,
      }),
    );
    expect(row().status).toBe("completed");
    fireEvent.click(row().disclosure!);
    expect(screen.getByText("Two pages mention it.")).toBeTruthy();
  });

  it("reads a Grok launch with its child's answer", () => {
    render(
      transcript([
        useCall("call_1", "spawn_agent", {
          description: "Check types",
          prompt: "Check.",
        }),
        answer("call_1", '{"text":"All good.","agent_id":"grok-1"}'),
      ]),
    );
    expect(row()).toMatchObject({
      status: "launched",
      name: "Check types",
      open: openPath("grok-1"),
    });
    fireEvent.click(row().disclosure!);
    expect(screen.getByText("All good.")).toBeTruthy();
  });

  it("says that an interrupted or lost launch is not running", () => {
    const pending = useCall("toolu_1", "Agent", {
      description: "Benchmark",
      prompt: "Run.",
    });
    render(
      transcript([
        pending,
        {
          uuid: "stop",
          type: "user",
          message: { role: "user", content: "[Request interrupted by user]" },
        },
        {
          uuid: "next",
          type: "user",
          message: { role: "user", content: "Go on" },
        },
      ]),
    );
    expect(row().status).not.toBe("completed");
  });
});

it("tells rows nothing while a child only makes progress", () => {
  let renders = 0;
  const Reader = memo(function Reader() {
    renders += 1;
    return <i>{useLaunchedChild({ childId: "child-1" })?.status}</i>;
  });
  const reader = <Reader />;
  const at = (second: number) => (
    <SubagentLaunchProvider
      providerChildren={[
        summary("child-1", {
          updatedAt: new Date(NOW + second * 1000).toISOString(),
        }),
      ]}
      childIdByCall={NO_CALLS}
      evidence={{ subagents: [{ id: "child-1", status: "running" }] }}
      owned
      inTurn
    >
      {reader}
    </SubagentLaunchProvider>
  );
  const view = render(at(0));
  for (let second = 1; second < 20; second += 1) view.rerender(at(second));
  expect(renders).toBe(1);
});
