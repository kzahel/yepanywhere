// @vitest-environment node
import { CODEX_TOOL_CORRELATION_FIELD } from "@yep-anywhere/shared";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";
import { describe, expect, it } from "vitest";
import type { ContentBlock, Message } from "../../../types";
import {
  longText,
  prompt,
  TRIMMED_SOURCE_KEY,
  trimmingRuntime,
  TrimmingServer,
} from "../__fixtures__/trimmingServer";
import { FULL_DETAIL_VIEW } from "../conversationDetailView";
import { selectSessionDetailMessages } from "../selectors";
import { createSessionDetailCoordinator } from "../sessionDetailCoordinator";

const WINDOW = { projectId: "proj-1", sessionId: "sess-1", tailCompactions: 2 };

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function bodyOf(message: Message | undefined) {
  return {
    content: message?.message?.content,
    trimmed: isBodyTrimmed(message ?? {}),
  };
}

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
    const detail = createSessionDetailCoordinator({
      entryKey: {
        sourceKey: TRIMMED_SOURCE_KEY,
        projectId: "proj-1",
        sessionId: "sess-1",
      },
      runtime: trimmingRuntime(server),
      detailView: { ...FULL_DETAIL_VIEW, shouldTrim: () => true },
    });
    detail.retain();
    detail.beginInitialLoad().completeReveal({
      processMessage: () => {},
      processSubagentMessage: () => {},
    });
    detail.applyInitialLoad(await detail.loadDetail(WINDOW));
    const rows = () => detail.readSelected(selectSessionDetailMessages) ?? [];
    return {
      detail,
      server,
      rows,
      row: (id: string) => rows().find((item) => getMessageId(item) === id),
      ids: () => rows().map(getMessageId),
      trimmed: () => rows().filter(isBodyTrimmed).map(getMessageId),
    };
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

  it("shows a shortened call once, still waiting for its own body", async () => {
    const saved = [
      ...command("call_1", long("A"), "A-out", 1, 3),
      ...command("call_2", long("B"), "B-out", 2, 4),
    ];
    const session = await load(saved);
    expect(session.trimmed()).toHaveLength(4);
    const stubs = session.rows().map(bodyOf);

    // Only the input tells them apart: B's live copy arrives first and is the
    // nearer one in time to A's saved call.
    const live = (id: string, end: string, from: number) =>
      command(id, `/bin/zsh -lc '${long(end)}'`, `${end}-out`, from, 4);
    const [use, output] = live("exec-B", "B", 1);
    // The server also links the project paths it finds in a live command.
    const block = (use.message?.content as ContentBlock[])[0]!;
    block.input = {
      ...(block.input as object),
      _projectPathLinks: [{ path: "shared-0" }],
    };
    for (const row of [use, output, ...live("exec-A", "A", 2)]) {
      session.detail.applyStreamMessage(row);
    }

    expect(session.ids()).toEqual(["ask", ...saved.map(getMessageId)]);
    expect(session.rows().map(bodyOf)).toEqual(stubs);
    expect(session.row("call_1")).toMatchObject({
      [CODEX_TOOL_CORRELATION_FIELD]: { liveItemId: "exec-A" },
    });
    expect(session.row("call_2")).toMatchObject({
      [CODEX_TOOL_CORRELATION_FIELD]: { liveItemId: "exec-B" },
    });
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
