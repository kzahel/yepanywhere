import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanUseTool } from "../../../src/sdk/types.js";
import {
  attachPiPermissionBridge,
  PI_TOOL_APPROVAL_TITLE,
} from "../../../src/sdk/providers/pi-permissions.js";
import { PiRpcClient } from "../../../src/sdk/providers/pi-rpc-client.js";
import yepAnywherePiExtension from "../../../src/sdk/providers/pi-yep-anywhere-extension.mjs";

/** A pi RPC peer over real JSONL pipes; `answers` collects YA's replies. */
function piPeer(
  onToolApproval?: CanUseTool,
  signal = new AbortController().signal,
) {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const answers: Array<Record<string, unknown>> = [];
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n"))
      if (line) answers.push(JSON.parse(line));
  });
  const proc = Object.assign(new EventEmitter(), { stdout, stdin });
  const client = new PiRpcClient(proc as never);
  const detach = attachPiPermissionBridge(client, { onToolApproval, signal });
  let next = 0;
  const ask = (fields: Record<string, unknown>) => {
    const id = `ui-${++next}`;
    stdout.write(
      `${JSON.stringify({ type: "extension_ui_request", id, ...fields })}\n`,
    );
    return id;
  };
  const askTool = (toolName: string, input: unknown) =>
    ask({
      method: "input",
      title: PI_TOOL_APPROVAL_TITLE,
      placeholder: JSON.stringify({ toolCallId: "call-1", toolName, input }),
    });
  const answerTo = async (id: string) => {
    await vi.waitFor(() =>
      expect(answers.some((answer) => answer.id === id)).toBe(true),
    );
    const answer = answers.find((entry) => entry.id === id)!;
    return {
      ...answer,
      decision:
        typeof answer.value === "string" ? JSON.parse(answer.value) : undefined,
    };
  };
  return { ask, askTool, answerTo, answers, detach };
}

describe("attachPiPermissionBridge", () => {
  it("asks YA with canonical tool names and fields", async () => {
    const seen: Array<[string, unknown]> = [];
    const peer = piPeer(async (name, input) => {
      seen.push([name, input]);
      return { behavior: "allow" };
    });
    const ids = [
      peer.askTool("bash", { command: "touch x" }),
      peer.askTool("read", { path: "/p/a.txt", offset: 2 }),
      peer.askTool("edit", {
        path: "/p/a.txt",
        edits: [{ oldText: "a", newText: "b" }],
      }),
      peer.askTool("write", { path: "/p/b.txt", content: "hi" }),
      peer.askTool("find", { pattern: "*.ts" }),
    ];
    for (const id of ids) {
      expect((await peer.answerTo(id)).decision).toEqual({ allow: true });
    }
    expect(seen.map(([name]) => name)).toEqual([
      "Bash",
      "Read",
      "Edit",
      "Write",
      "Glob",
    ]);
    expect(seen[0]![1]).toEqual({ command: "touch x" });
    expect(seen[1]![1]).toMatchObject({ file_path: "/p/a.txt", offset: 2 });
    expect(seen[2]![1]).toMatchObject({
      file_path: "/p/a.txt",
      old_string: "a",
      new_string: "b",
    });
    expect(seen[3]![1]).toMatchObject({ file_path: "/p/b.txt" });
  });

  it("keeps a denial's reason and stops the turn on a plain No", async () => {
    const results = [
      { behavior: "deny" as const, message: "Use the scratch dir" },
      { behavior: "deny" as const, message: "", interrupt: true },
    ];
    const peer = piPeer(async () => results.shift()!);
    const reasoned = await peer.answerTo(
      peer.askTool("bash", { command: "x" }),
    );
    expect(reasoned.decision).toEqual({
      allow: false,
      reason: "Use the scratch dir",
    });
    const plain = await peer.answerTo(peer.askTool("bash", { command: "y" }));
    expect(plain.decision).toEqual({
      allow: false,
      reason: "Denied by user",
      terminate: true,
    });
  });

  it("fails closed on a throw, a malformed request, no callback, abort, and after detach", async () => {
    const thrower = piPeer(async () => {
      throw new Error("boom");
    });
    expect(
      (await thrower.answerTo(thrower.askTool("bash", { command: "x" })))
        .decision.allow,
    ).toBe(false);
    const malformed = thrower.ask({
      method: "input",
      title: PI_TOOL_APPROVAL_TITLE,
      placeholder: "{not json",
    });
    expect((await thrower.answerTo(malformed)).decision.allow).toBe(false);

    const missing = piPeer(undefined);
    expect(
      (await missing.answerTo(missing.askTool("bash", { command: "x" })))
        .decision.allow,
    ).toBe(false);

    // Aborting settles a pending approval immediately without waiting for
    // onToolApproval, and a subsequent allow never produces a second answer.
    const session = new AbortController();
    let release!: () => void;
    const late = piPeer(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ behavior: "allow" });
        }),
      session.signal,
    );
    const pending = late.askTool("write", { path: "/p/x", content: "" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    session.abort();
    expect((await late.answerTo(pending)).decision.allow).toBe(false);
    release();
    await Promise.resolve();
    expect(late.answers.filter((a) => a.id === pending)).toHaveLength(1);
    expect(
      (await late.answerTo(late.askTool("read", { path: "/p/x" }))).decision
        .allow,
    ).toBe(false);

    // Detaching also immediately denies an in-flight approval once.
    let releaseDetached!: () => void;
    const inflightDetach = piPeer(
      () =>
        new Promise((resolve) => {
          releaseDetached = () => resolve({ behavior: "allow" });
        }),
    );
    const pendingDetach = inflightDetach.askTool("write", {
      path: "/p/y",
      content: "",
    });
    await vi.waitFor(() => expect(releaseDetached).toBeTypeOf("function"));
    inflightDetach.detach();
    expect((await inflightDetach.answerTo(pendingDetach)).decision.allow).toBe(
      false,
    );
    releaseDetached();
    await Promise.resolve();
    expect(
      inflightDetach.answers.filter((a) => a.id === pendingDetach),
    ).toHaveLength(1);

    const allow = vi.fn(async () => ({ behavior: "allow" as const }));
    const detached = piPeer(allow);
    detached.detach();
    expect(
      (await detached.answerTo(detached.askTool("read", { path: "/p/x" })))
        .decision.allow,
    ).toBe(false);
    expect(allow).not.toHaveBeenCalled();
  });

  it("cancels other extensions' dialogs and ignores fire-and-forget UI", async () => {
    const approval = vi.fn(async () => ({ behavior: "allow" as const }));
    const peer = piPeer(approval);
    for (const method of [
      "notify",
      "setStatus",
      "setWidget",
      "setTitle",
      "set_editor_text",
    ])
      peer.ask({ method, title: PI_TOOL_APPROVAL_TITLE });
    const dialogs = [
      peer.ask({ method: "select", title: "Pick", options: ["a", "b"] }),
      peer.ask({ method: "confirm", title: "Sure?", message: "?" }),
      peer.ask({ method: "editor", title: "Edit", prefill: "x" }),
      peer.ask({ method: "input", title: "Name?", placeholder: "x" }),
    ];
    for (const id of dialogs) {
      expect(await peer.answerTo(id)).toMatchObject({
        type: "extension_ui_response",
        id,
        cancelled: true,
      });
    }
    expect(peer.answers).toHaveLength(dialogs.length);
    expect(approval).not.toHaveBeenCalled();
  });
});

describe("YA pi extension tool gate", () => {
  afterEach(() => vi.unstubAllEnvs());

  function load() {
    const handlers = new Map<
      string,
      (event: unknown, ctx: unknown) => unknown
    >();
    yepAnywherePiExtension({
      registerCommand: () => {},
      appendEntry: () => {},
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
        handlers.set(name, handler),
    });
    return handlers.get("tool_call");
  }
  const event = {
    toolCallId: "c1",
    toolName: "bash",
    input: { command: "touch x" },
  };
  const ctxAnswering = (value: string | undefined, hasUI = true) => {
    const input = vi.fn(async () => value);
    const abort = vi.fn();
    return {
      input,
      abort,
      ctx: { hasUI, signal: undefined, abort, ui: { input } },
    };
  };

  it("is absent unless YA launched pi with the gate marker", () => {
    vi.stubEnv("YEP_PI_PERMISSION_GATE", "");
    expect(load()).toBeUndefined();
  });

  it("asks YA, allows on allow, aborts on terminate, and fails closed without UI", async () => {
    vi.stubEnv("YEP_PI_PERMISSION_GATE", "1");
    const gate = load()!;

    const allowed = ctxAnswering(JSON.stringify({ allow: true }));
    expect(await gate(event, allowed.ctx)).toBeUndefined();
    expect(allowed.abort).not.toHaveBeenCalled();
    expect(allowed.input).toHaveBeenCalledWith(
      PI_TOOL_APPROVAL_TITLE,
      JSON.stringify(event),
      undefined,
    );

    const denied = ctxAnswering(
      JSON.stringify({ allow: false, reason: "No writes", terminate: true }),
    );
    expect(await gate(event, denied.ctx)).toEqual({
      block: true,
      reason: "No writes",
      terminate: true,
    });
    expect(denied.abort).toHaveBeenCalledTimes(1);

    for (const value of [undefined, "not json", JSON.stringify({})]) {
      expect(await gate(event, ctxAnswering(value).ctx)).toEqual({
        block: true,
        reason: "Tool execution denied by Yep Anywhere",
      });
    }

    const headless = ctxAnswering(undefined, false);
    expect(await gate(event, headless.ctx)).toEqual({
      block: true,
      reason: "Yep Anywhere permission approval channel is unavailable",
    });
    expect(headless.input).not.toHaveBeenCalled();
  });
});
