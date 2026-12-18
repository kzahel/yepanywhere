import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PermissionMode } from "../../src/sdk/types.js";
import { nativeFixture } from "./fixture.js";
import { providers } from "./selection.js";

/**
 * YA's permission modes against real pi and a scripted model. YA's pi
 * extension holds each `tool_call` on an RPC input dialog; the provider
 * answers it through `Process.handleToolApproval`, as the Supervisor wires it,
 * so modes, prompts and live mode changes are YA's own.
 */
let fixture: Awaited<ReturnType<typeof nativeFixture>> | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

async function piFixture(permissionMode: PermissionMode) {
  const calls: string[] = [];
  const prompts: string[] = [];
  const f = await nativeFixture("pi", "gentle", {
    permissionMode,
    onToolApproval: (tool, input, opts) => {
      calls.push(tool);
      return f.proc.handleToolApproval(tool, input, opts);
    },
  });
  fixture = f;
  f.proc.subscribe((event) => {
    if (event.type === "state-change" && event.state.type === "waiting-input")
      prompts.push(event.state.request.toolName ?? "");
  });
  /** The approval YA is showing the user, once pi's tool call reaches it. */
  const pending = () =>
    new Promise<NonNullable<ReturnType<typeof f.proc.getPendingInputRequest>>>(
      (resolve, reject) => {
        const deadline = setTimeout(
          () => reject(Error("Timed out waiting for a tool approval")),
          10_000,
        );
        const check = () => {
          const request = f.proc.getPendingInputRequest();
          if (!request) return false;
          clearTimeout(deadline);
          resolve(request);
          return true;
        };
        if (check()) return;
        const unsubscribe = f.proc.subscribe((event) => {
          if (event.type === "state-change" && check()) unsubscribe();
        });
      },
    );
  const touch = async (name: string) =>
    (await f.model.next()).tool("bash", { command: `touch ${name}` });
  const write = async (name: string) =>
    (await f.model.next()).tool("write", {
      path: join(f.project, name),
      content: "WRITTEN_BY_PI\n",
    });
  const finish = async (text: string) => {
    const last = await f.model.next();
    last.finish(text);
    await f.output(text);
    await f.idle();
    return last;
  };
  const exists = (name: string) => existsSync(join(f.project, name));
  return { f, calls, prompts, pending, touch, write, finish, exists };
}

describe.skipIf(!providers.includes("pi"))("native pi permissions", () => {
  it("default mode asks; a reasoned denial reaches the model, approval runs the tool, a plain No ends the turn", async () => {
    const { f, calls, pending, touch, write, finish, exists } =
      await piFixture("default");

    await touch("created-by-bash.txt");
    const denied = await pending();
    expect(denied.toolName).toBe("Bash");
    expect(denied.toolInput).toEqual({ command: "touch created-by-bash.txt" });
    f.proc.respondToInput(denied.id, "deny", undefined, "NOT_IN_THIS_TEST");
    const afterDeny = await finish("DENIED_DONE");
    expect(JSON.stringify(afterDeny.body.messages)).toContain(
      "NOT_IN_THIS_TEST",
    );
    expect(exists("created-by-bash.txt")).toBe(false);

    expect(f.proc.queueMessage({ text: "APPROVE_TURN" }).success).toBe(true);
    await write("written.txt");
    const writeRequest = await pending();
    expect(writeRequest.toolName).toBe("Write");
    expect(writeRequest.toolInput).toMatchObject({
      file_path: join(f.project, "written.txt"),
    });
    f.proc.respondToInput(writeRequest.id, "approve");
    await touch("approved-by-bash.txt");
    f.proc.respondToInput((await pending()).id, "approve");
    await finish("APPROVED_DONE");
    expect(exists("written.txt")).toBe(true);
    expect(exists("approved-by-bash.txt")).toBe(true);

    expect(f.proc.queueMessage({ text: "PLAIN_NO_TURN" }).success).toBe(true);
    await touch("plain-no.txt");
    const requestsBefore = f.model.requests.length;
    f.proc.respondToInput((await pending()).id, "deny");
    await f.idle();
    expect(exists("plain-no.txt")).toBe(false);
    expect(f.model.requests).toHaveLength(requestsBefore);

    expect(f.proc.queueMessage({ text: "AFTER_NO_TURN" }).success).toBe(true);
    const afterNo = await finish("AFTER_NO_DONE");
    expect(JSON.stringify(afterNo.body.messages)).toContain("AFTER_NO_TURN");
    expect(calls).toEqual(["Bash", "Write", "Bash", "Bash"]);
    expect(f.errors).toEqual([]);
    expect(f.model.failures).toEqual([]);
  }, 45_000);

  it("plan mode reads without asking and holds writes and commands for the user", async () => {
    const { f, calls, prompts, pending, touch, write, finish, exists } =
      await piFixture("plan");
    await writeFile(join(f.project, "notes.txt"), "PLAN_NOTES_CONTENT\n");

    (await f.model.next()).tool("read", { path: join(f.project, "notes.txt") });
    await write("planned.txt");
    const writeRequest = await pending();
    expect(writeRequest.toolName).toBe("Write");
    f.proc.respondToInput(writeRequest.id, "deny", undefined, "PLAN_NO_WRITE");
    await touch("plan-bash.txt");
    const bashRequest = await pending();
    expect(bashRequest.toolName).toBe("Bash");
    f.proc.respondToInput(bashRequest.id, "deny", undefined, "PLAN_NO_BASH");
    const last = await finish("PLAN_DONE");

    const transcript = JSON.stringify(last.body.messages);
    expect(transcript).toContain("PLAN_NOTES_CONTENT");
    expect(transcript).toContain("PLAN_NO_WRITE");
    expect(transcript).toContain("PLAN_NO_BASH");
    expect(exists("planned.txt")).toBe(false);
    expect(exists("plan-bash.txt")).toBe(false);
    expect(calls).toEqual(["Read", "Write", "Bash"]);
    expect(prompts).toEqual(["Write", "Bash"]);
    expect(f.errors).toEqual([]);
  }, 45_000);

  it("bypass runs writes and commands without asking", async () => {
    const { f, calls, prompts, touch, write, finish, exists } =
      await piFixture("bypassPermissions");
    await write("bypass.txt");
    await touch("bypass-bash.txt");
    await finish("BYPASS_DONE");
    expect(exists("bypass.txt")).toBe(true);
    expect(exists("bypass-bash.txt")).toBe(true);
    expect(calls).toEqual(["Write", "Bash"]);
    expect(prompts).toEqual([]);
    expect(f.errors).toEqual([]);
  }, 45_000);

  it("a mode changed mid-session applies to the waiting and the next tool call without restarting pi", async () => {
    const { f, prompts, pending, touch, write, finish, exists } =
      await piFixture("default");
    const pid = f.session.pid;

    await touch("live-a.txt");
    await pending();
    f.proc.setPermissionMode("bypassPermissions");
    await touch("live-b.txt");
    await finish("LIVE_BYPASS_DONE");
    expect(exists("live-a.txt")).toBe(true);
    expect(exists("live-b.txt")).toBe(true);
    expect(prompts).toEqual(["Bash"]);

    f.proc.setPermissionMode("plan");
    expect(f.proc.queueMessage({ text: "LIVE_PLAN_TURN" }).success).toBe(true);
    await write("live-c.txt");
    expect((await pending()).toolName).toBe("Write");
    expect(exists("live-c.txt")).toBe(false);
    f.proc.setPermissionMode("acceptEdits");
    await write("live-d.txt");
    await finish("LIVE_EDITS_DONE");
    expect(exists("live-c.txt")).toBe(true);
    expect(exists("live-d.txt")).toBe(true);
    expect(prompts).toEqual(["Bash", "Write"]);
    expect(f.session.pid).toBe(pid);
    expect(f.errors).toEqual([]);
  }, 45_000);
});
