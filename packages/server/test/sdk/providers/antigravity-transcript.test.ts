import { describe, expect, it } from "vitest";
import { initialAcliFormat, isAppMessage } from "@yep-anywhere/shared";
import {
  AntigravityTranscript,
  antigravityCommandsChanged,
} from "../../../src/sdk/providers/antigravity-transcript.js";

describe("AntigravityTranscript", () => {
  it("publishes command changes that shared viewers can read", () => {
    const message = antigravityCommandsChanged("session-1", []);
    expect(message.subtype).toBe("commands_changed");
    expect(isAppMessage(message)).toBe(true);
  });

  it("settles an open reply without splitting it when more chunks arrive", () => {
    const transcript = new AntigravityTranscript("session-1", "live");

    const first = transcript.accept({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "**Problem / Motivation:**\n- Many compact CTC and transducer recogn",
      },
    });
    expect(first).toHaveLength(1);
    expect(first[0]?._isStreaming).toBe(true);
    expect(transcript.streaming).toBe(true);

    const settled = transcript.settle();
    expect(settled?.uuid).toBe(first[0]?.uuid);
    expect(settled?._isStreaming).toBeUndefined();
    expect(settled?.message?.content).toBe(
      "**Problem / Motivation:**\n- Many compact CTC and transducer recogn",
    );
    expect(transcript.streaming).toBe(false);
    // Settling again while still quiet is a no-op.
    expect(transcript.settle()).toBeUndefined();

    const resumed = transcript.accept({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "izers emit monocase text.\n- `sherpa-onnx` already ships ITN.",
      },
    });
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.uuid).toBe(first[0]?.uuid);
    expect(resumed[0]?._isStreaming).toBe(true);
    expect(resumed[0]?.message?.content).toBe(
      "**Problem / Motivation:**\n- Many compact CTC and transducer recognizers emit monocase text.\n- `sherpa-onnx` already ships ITN.",
    );
    expect(transcript.streaming).toBe(true);

    const closed = transcript.close();
    expect(closed?.uuid).toBe(first[0]?.uuid);
    expect(closed?._isStreaming).toBeUndefined();
    expect(closed?.message?.content).toBe(
      "**Problem / Motivation:**\n- Many compact CTC and transducer recognizers emit monocase text.\n- `sherpa-onnx` already ships ITN.",
    );
    expect(transcript.streaming).toBe(false);
  });

  it("does not re-emit on close() or tool_call after settle()", () => {
    const transcript = new AntigravityTranscript("session-1", "live");
    transcript.accept({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Held reply" },
    });
    const settled = transcript.settle();
    expect(settled?.message?.content).toBe("Held reply");

    // Closing an already-settled block emits nothing.
    expect(transcript.close()).toBeUndefined();

    // After close(), a subsequent chunk starts a fresh row.
    const next = transcript.accept({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Next reply" },
    });
    expect(next).toHaveLength(1);
    expect(next[0]?.uuid).not.toBe(settled?.uuid);
    expect(next[0]?.message?.content).toBe("Next reply");
  });

  it("normalizes live ACP run_command and read_file tool_call updates instead of leaking raw titles into toolName", () => {
    const transcript = new AntigravityTranscript("session-1", "live");
    const longCommand = `python3 - <<'PY'\n${"x".repeat(3000)}\nPY`;

    const bashMessages = transcript.accept({
      sessionUpdate: "tool_call",
      toolCallId: "call_bash_1",
      kind: "execute",
      title: longCommand,
      rawInput: {
        CommandLine: longCommand,
        WaitMsBeforeAsync: 5000,
        toolSummary: "Run provenance audit",
      },
    });
    expect(bashMessages).toHaveLength(1);
    const bashContent = bashMessages[0]?.message?.content;
    expect(Array.isArray(bashContent)).toBe(true);
    expect(Array.isArray(bashContent) ? bashContent[0] : undefined).toEqual({
      type: "tool_use",
      id: "call_bash_1",
      name: "Bash",
      input: {
        command: longCommand,
        description: "Run provenance audit",
      },
    });

    const readMessages = transcript.accept({
      sessionUpdate: "tool_call",
      toolCallId: "call_read_1",
      kind: "read",
      title: "File GLOSSARY.agents.md",
      rawInput: { Path: "/repo/GLOSSARY.agents.md", StartLine: 1, EndLine: 20 },
    });
    expect(readMessages).toHaveLength(1);
    const readContent = readMessages[0]?.message?.content;
    expect(Array.isArray(readContent) ? readContent[0] : undefined).toEqual({
      type: "tool_use",
      id: "call_read_1",
      name: "Read",
      input: { file_path: "/repo/GLOSSARY.agents.md", offset: 1, limit: 20 },
    });
  });

  it("unwraps live ACP run_command { output } envelopes into Bash toolUseResult for downstream commentary", () => {
    const transcript = new AntigravityTranscript("session-1", "live");
    transcript.accept({
      sessionUpdate: "tool_call",
      toolCallId: "call_gate_1",
      kind: "execute",
      title: "gate push --dry-run",
      rawInput: {
        CommandLine: "gate push --dry-run",
        toolSummary: "Dry-run gate push",
      },
    });
    const acliBody =
      '# acli: 1 +commentary\r\n{"ok":true,"_acli":{"commentary":[{"text":"**Gate OK**"}]}}\r\n';
    const results = transcript.accept({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_gate_1",
      status: "completed",
      rawOutput: {
        output: `Command exited with code 0.\n\nCommand output:\n${acliBody}`,
      },
    });
    expect(results).toHaveLength(1);
    const resultMsg = results[0];
    expect(resultMsg?.toolUseResult).toEqual({
      stdout: acliBody,
      stderr: "",
      interrupted: false,
      isImage: false,
      exitCode: 0,
    });
    const structured = resultMsg?.toolUseResult as
      | { stdout?: string }
      | undefined;
    expect(initialAcliFormat(structured?.stdout ?? "", true)).toBe("json");
  });
});
