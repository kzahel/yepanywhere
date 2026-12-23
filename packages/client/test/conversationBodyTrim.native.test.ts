// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  discoverCaptures,
  loadCapture,
  readNative,
} from "../../server/test/utils/captured-provider-replay";
import {
  nativeDisplayCases,
  runNativeDisplayCase,
  type NativeDisplayCase,
} from "../../server/test/utils/native-tool-display-corpus";
import { normalizeSession } from "../../server/src/sessions/normalization";
import {
  body,
  bodyTags,
  expectSameConversationView,
} from "./utils/conversationBodyTrimParity";

const WHOLE_TOOLS = new Set([
  "AskUserQuestion",
  "ExitPlanMode",
  "TaskCreate",
  "TaskUpdate",
  "TodoWrite",
  "UpdatePlan",
  "ViewImage",
  "close_agent",
  "followup_task",
  "interrupt_agent",
  "list_agents",
  "resume_agent",
  "send_message",
  "stop_agent",
  "wait_agent",
]);
const BODY_KEYS = new Set([
  "aggregated_output",
  "content",
  "newString",
  "new_content",
  "new_string",
  "oldString",
  "old_content",
  "old_string",
  "originalFile",
  "output",
  "patchText",
  "result",
  "stderr",
  "stdout",
  "text",
]);

function inflateText(text: string): string {
  if (text.includes("*** End Patch"))
    return text.replace(
      "*** End Patch",
      `${body("patch").replace(/^/gm, "+")}\n*** End Patch`,
    );
  // JSON-in-text results must stay JSON.
  return /^\s*[[{]/.test(text) ? text : `${text}\n${body("body")}`;
}

function inflate(value: unknown, key = "output"): unknown {
  if (typeof value === "string")
    return BODY_KEYS.has(key) ? inflateText(value) : value;
  if (Array.isArray(value)) return value.map((item) => inflate(item, ""));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, nested]) => [
      name,
      inflate(nested, name),
    ]),
  );
}

describe("conversation body trimming on native provider records", () => {
  it.each(nativeDisplayCases.map((fixture) => [fixture.id, fixture] as const))(
    "%s reads the same with its bodies removed",
    async (_id, fixture) => {
      const inflated = {
        ...fixture,
        input: inflate(fixture.input),
        result: inflate(fixture.result),
        ...("rawOutput" in fixture
          ? { rawOutput: inflate(fixture.rawOutput) }
          : {}),
      } as NativeDisplayCase;
      const { live, durable } = await runNativeDisplayCase(inflated);
      for (const side of [live, durable]) {
        if (!side) continue;
        const { messages } = await expectSameConversationView(
          side.messages,
          fixture.provider,
        );
        // Live OpenCode tool messages have no ID to reload them by.
        const staysWhole =
          fixture.isError ||
          WHOLE_TOOLS.has(fixture.tool) ||
          (side === live && fixture.provider === "opencode");
        if (!staysWhole) expect(bodyTags(messages)).toEqual([]);
      }
    },
  );

  it("reads captured sessions the same with every tool output inflated", async () => {
    const captures = await Promise.all(
      (await discoverCaptures()).map((name) => loadCapture(name)),
    );
    expect(captures.map(({ manifest }) => manifest.provider).sort()).toEqual([
      "claude",
      "codex",
      "pi",
    ]);
    for (const capture of captures) {
      const native = capture.native.map((row) => {
        const text = JSON.stringify(row);
        return /tool_result|toolResult|call_output|command_end/.test(text)
          ? (inflate(row) as typeof row)
          : row;
      });
      const { provider } = capture.manifest;
      const { messages } = normalizeSession(
        await readNative({ ...capture, native }),
      );
      const result = await expectSameConversationView(messages, provider);
      expect(result.trimmedMessageIds.size, provider).toBeGreaterThan(1);
      expect(result.trimmedChars / result.fullChars, provider).toBeLessThan(
        0.6,
      );
      expect(bodyTags(messages), provider).toEqual(["body"]);
    }
  });
});
