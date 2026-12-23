import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createCodexToolCorrelation,
  type CodexToolCorrelationOrigin,
} from "../codex-tool-correlation.js";
import {
  codexCallDigest,
  codexCallIdentity,
  isSameCodexCall,
} from "./codexCallIdentity.js";

function identity(
  origin: CodexToolCorrelationOrigin,
  name: string,
  input: unknown,
  fields: { message?: object; block?: object } = {},
) {
  return codexCallIdentity(
    {
      _codexToolCorrelation: createCodexToolCorrelation(origin, "turn", "item"),
      ...fields.message,
    },
    { type: "tool_use", id: "id", name, input, ...fields.block },
  );
}

const same = (
  left: ReturnType<typeof identity>,
  right: ReturnType<typeof identity>,
) => !!left && !!right && isSameCodexCall(left, right);

describe("codexCallIdentity", () => {
  it("compares the command a live shell wrapper and a saved call both run", () => {
    const command = "rg -n 'a b' src";
    const saved = identity("function_call", "Bash", {
      cmd: command,
      command,
      workdir: "/repo",
      yield_time_ms: 1000,
    });
    const live = (wrapped: string, cwd = "/repo") =>
      identity("command_execution", "Bash", { command: wrapped, cwd });
    const wrapped = `/bin/bash -lc "rg -n 'a b' src"`;
    expect(same(saved, live(wrapped))).toBe(true);
    expect(same(saved, live(wrapped, "/other"))).toBe(false);
    // A saved wrapper is what the agent asked for, not what Codex added.
    expect(
      same(
        identity("function_call", "Bash", { command: wrapped, cwd: "/repo" }),
        live(wrapped),
      ),
    ).toBe(false);
  });

  it("ignores what differs only by transport, key order or presentation", () => {
    const saved = identity("function_call", "Write", {
      file_path: "/repo/a",
      content: "é\ud800",
      mode: undefined,
    });
    const live = identity("command_execution", "Write", {
      _highlightedContentHtml: "<pre></pre>",
      content: "é\ud800",
      file_path: "/repo/a",
    });
    expect(same(saved, live)).toBe(true);
    if (!saved || !live) throw new Error("No identity");
    expect(codexCallDigest(saved)).toBe(codexCallDigest(live));
    expect(codexCallDigest(saved)).toBe(
      createHash("sha512")
        .update(saved.text ?? "")
        .digest("hex")
        .slice(0, 32),
    );
  });

  it("reads an edit by its patch, before and after its diff is rendered", () => {
    const edit = (patch: string, rendered = {}) =>
      identity("custom_tool_call", "Edit", { _rawPatch: patch, ...rendered });
    const rendered = {
      file_path: "/repo/a",
      _structuredPatch: [{ lines: ["+a"] }],
      _diffHtml: "<pre></pre>",
    };
    expect(same(edit("+a"), edit("+a", rendered))).toBe(true);
    expect(same(edit("+a"), edit("+b", rendered))).toBe(false);
  });

  it("trusts a carried digest only on a message the server trimmed", () => {
    const complete = identity("function_call", "Write", { content: "whole" });
    if (!complete) throw new Error("No identity");
    const block = { _trimmedInput: { codexCall: codexCallDigest(complete) } };
    const cut = (message: object) =>
      identity("function_call", "Write", { content: "" }, { message, block });
    expect(same(cut({ _bodyTrimmed: true }), complete)).toBe(true);
    expect(same(cut({}), complete)).toBe(false);
  });
});
