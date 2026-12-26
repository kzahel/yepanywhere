import { toUrlProjectId } from "@yep-anywhere/shared";
import { expect, it } from "vitest";
import {
  projectDurableSessionMessages,
  type SessionDetailProjectionContext,
} from "../../src/routes/session-detail-projection.js";
import type { Message } from "../../src/supervisor/types.js";

const context: SessionDetailProjectionContext = {
  provider: "claude",
  sessionId: "sess-1",
  listedProjectId: toUrlProjectId("/tmp/ya-no-such-project"),
  projectId: toUrlProjectId("/tmp/ya-no-such-project"),
  projectPath: "/tmp/ya-no-such-project",
  publicShare: false,
  turnSenders: {
    sessionId: "sess-1",
    service: undefined,
    principal: { kind: "superuser" },
    publicShare: false,
  },
};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value))
      deepFreeze((value as Record<PropertyKey, unknown>)[key]);
  }
  return value;
}

/** One reply that explains itself, edits a file, and fails to edit another. */
function mixedMessages(): Message[] {
  const edit = (id: string) => ({
    type: "tool_use",
    id,
    name: "Edit",
    input: {
      file_path: `src/${id}.ts`,
      old_string: `const ${id} = 1;\n`.repeat(40),
      new_string: `const ${id} = 2;\n`.repeat(40),
    },
  });
  const result = (id: string, isError: boolean) => ({
    type: "tool_result",
    tool_use_id: id,
    content: isError ? "String not found" : "Updated",
    is_error: isError,
  });
  return deepFreeze([
    {
      type: "assistant",
      uuid: "mixed",
      timestamp: "2026-12-01T00:00:00.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Two **edits**" },
          edit("done"),
          edit("failed"),
          { type: "text", text: "One *failed*" },
        ],
      },
    },
    {
      type: "user",
      uuid: "results",
      timestamp: "2026-12-01T00:00:01.000Z",
      message: {
        role: "user",
        content: [result("done", false), result("failed", true)],
      },
    },
    ...["00:01:00", "00:05:00"].map((time) => ({
      type: "assistant",
      uuid: `later-${time}`,
      timestamp: `2026-12-01T${time}.000Z`,
      message: { role: "assistant", content: [{ type: "text", text: "…" }] },
    })),
  ] as Message[]);
}

it("renders everything a partly trimmed message still shows", async () => {
  const window = mixedMessages();
  const [full, trimmed, named] = await Promise.all([
    projectDurableSessionMessages(window, context, "full"),
    projectDurableSessionMessages(window, context, "conversation"),
    projectDurableSessionMessages(window, context, new Set(["mixed"])),
  ]);
  expect(full.trim).toBeUndefined();
  expect(trimmed.trim).toMatchObject({ trimmedMessages: 1 });
  expect(
    trimmed.messages.flatMap((row) => (row._bodyTrimmed ? [row.uuid] : [])),
  ).toEqual(["mixed"]);
  const blocks = (row: Message | undefined) =>
    row?.message?.content as Array<Record<string, unknown>>;
  const [intro, done, failed, outcome] = blocks(trimmed.messages[0]);
  const whole = blocks(full.messages[0]);
  expect(intro).toEqual(whole[0]);
  expect(intro?._html).toContain("<strong>edits</strong>");
  expect(failed).toEqual(whole[2]);
  expect(failed?.input).toHaveProperty("_diffHtml");
  expect(outcome).toEqual(whole[3]);
  expect(outcome?._html).toContain("<em>failed</em>");
  expect(whole[1]?.input).toHaveProperty("_diffHtml");
  expect(done?.input).not.toHaveProperty("_diffHtml");
  expect(named.messages[0]).toEqual(full.messages[0]);
});
