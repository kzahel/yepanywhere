import { existsSync } from "node:fs";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it } from "vitest";
import type { SDKMessage, ToolApprovalResult } from "../../src/sdk/types.js";
import { AntigravitySessionReader } from "../../src/sessions/antigravity-reader.js";
import type { Exchange } from "./model-server.js";
import { nativeFixture } from "./fixture.js";
import { providers } from "./selection.js";

/**
 * YA's permission modes against real `agy` and a scripted model. `agy`
 * sends `session/request_permission` with a string JSON-RPC ID; YA must
 * answer it through `onToolApproval`, echoing that ID.
 */
let fixture: Awaited<ReturnType<typeof nativeFixture>> | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

function writeFile(request: Exchange, path: string) {
  request.tool("write_file", {
    Path: path,
    Content: "WRITTEN_BY_AGY\n",
    Overwrite: true,
  });
}

/** A command with an observable effect: it creates `<marker>.txt`. */
function command(request: Exchange, marker: string) {
  request.tool("run_command", {
    CommandLine: `echo ${marker} > ${marker}.txt`,
    WaitMsBeforeAsync: 5000,
    toolSummary: "permission probe",
  });
}

/** Tool results YA published for a tool call, by its input path or command. */
function resultsFor(events: SDKMessage[], needle: string) {
  const ids = new Set(
    events
      .flatMap((event) =>
        Array.isArray(event.message?.content) ? event.message.content : [],
      )
      .filter(
        (block) =>
          block.type === "tool_use" && JSON.stringify(block).includes(needle),
      )
      .map((block) => (block as { id: string }).id),
  );
  return events
    .flatMap((event) =>
      Array.isArray(event.message?.content) ? event.message.content : [],
    )
    .filter(
      (block) =>
        block.type === "tool_result" &&
        ids.has((block as { tool_use_id: string }).tool_use_id),
    ) as Array<{ is_error?: boolean }>;
}

describe.skipIf(!providers.includes("antigravity"))(
  "native Antigravity permissions",
  () => {
    it("default mode asks for a write; Allow writes, Deny does not, and the session continues", async () => {
      const decisions: Array<ToolApprovalResult["behavior"]> = [
        "allow",
        "deny",
      ];
      const asked: Array<{ tool: string; input: string }> = [];
      const f = await nativeFixture("antigravity", "gentle", {
        permissionMode: "default",
        onToolApproval: async (tool, input) => {
          asked.push({ tool, input: JSON.stringify(input) });
          const behavior = decisions.shift() ?? "deny";
          return behavior === "allow"
            ? { behavior, updatedInput: input }
            : { behavior, message: "Denied by the test" };
        },
      });
      fixture = f;
      const allowed = join(f.project, "allowed.txt");
      const denied = join(f.project, "denied.txt");

      writeFile(await f.model.next(), allowed);
      const afterAllow = await f.model.next();
      expect(JSON.stringify(afterAllow.body.contents)).toContain(
        "Created file",
      );
      afterAllow.finish("ALLOWED_DONE");
      await f.output("ALLOWED_DONE");
      await f.idle();
      expect(existsSync(allowed)).toBe(true);

      expect(f.proc.queueMessage({ text: "DENY_TURN" }).success).toBe(true);
      writeFile(await f.model.next(), denied);
      // agy ends the turn after a denial without asking the model again.
      await f.idle();
      expect(existsSync(denied)).toBe(false);
      expect(resultsFor(f.events, "denied.txt")).toEqual([
        expect.objectContaining({ is_error: true }),
      ]);

      expect(f.proc.queueMessage({ text: "AFTER_DENY_TURN" }).success).toBe(
        true,
      );
      const after = await f.model.next();
      expect(JSON.stringify(after.body.contents)).toContain("AFTER_DENY_TURN");
      after.finish("AFTER_DENY_DONE");
      await f.output("AFTER_DENY_DONE");
      await f.idle();

      expect(asked.map((entry) => entry.tool)).toEqual([
        "File allowed.txt",
        "File denied.txt",
      ]);
      expect(asked[0]!.input).toContain(allowed);
      expect(f.model.requests).toHaveLength(4);
      expect(f.errors).toEqual([]);
      expect(f.model.failures).toEqual([]);
    }, 30_000);

    it("Stop while a write waits withdraws it, writes nothing, and input sent right after is delivered", async () => {
      let withdrawn = false;
      let asked!: () => void;
      const waiting = new Promise<void>((resolve) => {
        asked = resolve;
      });
      const f = await nativeFixture("antigravity", "gentle", {
        permissionMode: "default",
        onToolApproval: (_tool, input, { signal }) =>
          new Promise((resolve) => {
            asked();
            signal.addEventListener("abort", () => {
              withdrawn = true;
              resolve({ behavior: "allow", updatedInput: input });
            });
          }),
      });
      fixture = f;
      const held = join(f.project, "held.txt");
      writeFile(await f.model.next(), held);
      await waiting;
      await f.proc.interrupt();
      // Sent before the cancelled prompt has returned: queued, not steered,
      // because agy refuses a prompt while it cancels the current one.
      expect(f.proc.queueMessage({ text: "AFTER_STOP_TURN" }).success).toBe(
        true,
      );
      const after = await f.model.next();
      expect(withdrawn).toBe(true);
      expect(existsSync(held)).toBe(false);
      expect(JSON.stringify(after.body.contents)).toContain("AFTER_STOP_TURN");
      after.finish("AFTER_STOP_DONE");
      await f.output("AFTER_STOP_DONE");
      await f.idle();
      expect(existsSync(held)).toBe(false);
      expect(f.errors).toEqual([]);
    }, 30_000);

    it("accept-edits writes without asking and asks for a command", async () => {
      const asked: string[] = [];
      const f = await nativeFixture("antigravity", "gentle", {
        permissionMode: "acceptEdits",
        onToolApproval: async (tool, input) => {
          asked.push(tool);
          return { behavior: "allow", updatedInput: input };
        },
      });
      fixture = f;
      const written = join(f.project, "edit.txt");
      writeFile(await f.model.next(), written);
      command(await f.model.next(), "ACCEPT_EDITS_COMMAND");
      const last = await f.model.next();
      last.finish("ACCEPT_EDITS_DONE");
      await f.output("ACCEPT_EDITS_DONE");
      await f.idle();
      expect(existsSync(written)).toBe(true);
      expect(existsSync(join(f.project, "ACCEPT_EDITS_COMMAND.txt"))).toBe(
        true,
      );
      expect(asked).toEqual([
        "echo ACCEPT_EDITS_COMMAND > ACCEPT_EDITS_COMMAND.txt",
      ]);
      expect(f.errors).toEqual([]);
    }, 30_000);

    it("bypass runs writes and commands without asking", async () => {
      const asked: string[] = [];
      const f = await nativeFixture("antigravity", "gentle", {
        permissionMode: "bypassPermissions",
        onToolApproval: async (tool, input) => {
          asked.push(tool);
          return { behavior: "allow", updatedInput: input };
        },
      });
      fixture = f;
      const written = join(f.project, "bypass.txt");
      writeFile(await f.model.next(), written);
      command(await f.model.next(), "BYPASS_COMMAND");
      const last = await f.model.next();
      last.finish("BYPASS_DONE");
      await f.output("BYPASS_DONE");
      await f.idle();
      expect(existsSync(written)).toBe(true);
      expect(existsSync(join(f.project, "BYPASS_COMMAND.txt"))).toBe(true);
      expect(asked).toEqual([]);
      expect(f.errors).toEqual([]);
    }, 30_000);

    it("a mode tightened mid-session applies from the next prompt", async () => {
      const asked: string[] = [];
      const f = await nativeFixture("antigravity", "gentle", {
        permissionMode: "acceptEdits",
        onToolApproval: async (tool, input) => {
          asked.push(tool);
          return { behavior: "allow", updatedInput: input };
        },
      });
      fixture = f;
      writeFile(await f.model.next(), join(f.project, "loose.txt"));
      (await f.model.next()).finish("LOOSE_DONE");
      await f.output("LOOSE_DONE");
      await f.idle();
      expect(asked).toEqual([]);

      f.proc.setPermissionMode("default");
      expect(f.proc.queueMessage({ text: "TIGHT_TURN" }).success).toBe(true);
      writeFile(await f.model.next(), join(f.project, "tight.txt"));
      (await f.model.next()).finish("TIGHT_DONE");
      await f.output("TIGHT_DONE");
      await f.idle();
      expect(asked).toEqual(["File tight.txt"]);
      expect(f.errors).toEqual([]);
    }, 30_000);

    it("runs YA's Plan mode as agy's native plan mode", async () => {
      const f = await nativeFixture("antigravity", "gentle", {
        permissionMode: "plan",
      });
      fixture = f;
      (await f.model.next()).finish("PLAN_DONE");
      await f.output("PLAN_DONE");
      await f.idle();
      expect(f.errors).toEqual([]);
    }, 30_000);

    it("bridges ask_question via ACP form elicitation even in bypass mode, with live and persisted AskUserQuestion parity", async () => {
      const f = await nativeFixture("antigravity", "gentle", {
        permissionMode: "bypassPermissions",
        onToolApproval: (tool, input, opts) =>
          f.proc.handleToolApproval(tool, input, opts),
      });
      fixture = f;

      const askPrompt = await f.model.next();
      askPrompt.tool("ask_question", {
        questions: [
          {
            question: "Which tab layout do you prefer?",
            is_multi_select: false,
            options: [
              "(Recommended) Dedicated Labs tab",
              "Hide behind Settings toggle",
            ],
          },
          {
            question: "Which controls should stay duplicated?",
            is_multi_select: true,
            options: ["Mirror", "Camera framing", "Snap to grid"],
          },
        ],
      });

      // Wait for Process to surface the structured AskUserQuestion request.
      const pending = await new Promise<
        NonNullable<ReturnType<typeof f.proc.getPendingInputRequest>>
      >((resolve, reject) => {
        const deadline = setTimeout(
          () => reject(new Error("Timed out waiting for AskUserQuestion")),
          10_000,
        );
        const check = () => {
          const req = f.proc.getPendingInputRequest();
          if (req) {
            clearTimeout(deadline);
            resolve(req);
            return true;
          }
          return false;
        };
        if (check()) return;
        const unsub = f.proc.subscribe((event) => {
          if (event.type === "state-change" && check()) unsub();
        });
      });

      expect(pending.type).toBe("question");
      expect(pending.toolName).toBe("AskUserQuestion");
      expect(pending.toolInput).toEqual({
        questions: [
          {
            id: "q1",
            question: "Which tab layout do you prefer?",
            header: "Q1",
            multiSelect: false,
            isOther: true,
            options: [
              { label: "(Recommended) Dedicated Labs tab", description: "" },
              { label: "Hide behind Settings toggle", description: "" },
            ],
          },
          {
            id: "q2",
            question: "Which controls should stay duplicated?",
            header: "Q2",
            multiSelect: true,
            isOther: true,
            options: [
              { label: "Mirror", description: "" },
              { label: "Camera framing", description: "" },
              { label: "Snap to grid", description: "" },
            ],
          },
        ],
      });

      const responded = f.proc.respondToInput(pending.id, "approve", {
        q1: "(Recommended) Dedicated Labs tab",
        q2: ["Mirror", "Also custom control"],
      });
      expect(responded).toBe(true);

      const afterAnswer = await f.model.next();
      expect(JSON.stringify(afterAnswer.body.contents)).toContain(
        "A1: (Recommended) Dedicated Labs tab\\nA2: Mirror, Also custom control",
      );
      afterAnswer.finish("ASK_DONE");
      await f.output("ASK_DONE");
      await f.idle();

      // Verify live transcript normalized the call and result to AskUserQuestion.
      const liveCall = f.events.find(
        (event) =>
          Array.isArray(event.message?.content) &&
          event.message.content.some(
            (block) =>
              block.type === "tool_use" && block.name === "AskUserQuestion",
          ),
      );
      expect(liveCall).toBeDefined();
      const liveResult = f.events.find(
        (event) =>
          event.type === "user" &&
          event.toolUseResult &&
          typeof event.toolUseResult === "object" &&
          "answers" in event.toolUseResult,
      );
      const expectedAnswers = {
        "Which tab layout do you prefer?": "(Recommended) Dedicated Labs tab",
        "Which controls should stay duplicated?": [
          "Mirror",
          "Also custom control",
        ],
      };
      expect(liveResult?.toolUseResult).toMatchObject({
        answers: expectedAnswers,
      });

      // Verify persisted brain-log projection produces the same AskUserQuestion result.
      const nativeId = f.nativeId();
      await f.stop();
      const reader = new AntigravitySessionReader({ projectPath: f.project });
      const loaded = await reader.getSession(
        nativeId,
        toUrlProjectId(f.project),
      );
      const persistedMessages =
        (loaded?.data.session as { messages?: SDKMessage[] })?.messages ?? [];
      const persistedCall = persistedMessages.find(
        (msg) =>
          Array.isArray(msg.message?.content) &&
          msg.message.content.some(
            (block) =>
              block.type === "tool_use" && block.name === "AskUserQuestion",
          ),
      );
      expect(persistedCall).toBeDefined();
      const persistedResult = persistedMessages.find(
        (msg) =>
          msg.type === "user" &&
          msg.toolUseResult &&
          typeof msg.toolUseResult === "object" &&
          "answers" in msg.toolUseResult,
      );
      expect(persistedResult?.toolUseResult).toEqual(liveResult?.toolUseResult);
      expect(f.errors).toEqual([]);
      expect(f.model.failures).toEqual([]);
    }, 30_000);

    it("declining an ask_question skips it and lets agy continue; Stop withdraws an open question", async () => {
      const f = await nativeFixture("antigravity", "gentle", {
        permissionMode: "bypassPermissions",
        onToolApproval: (tool, input, opts) =>
          f.proc.handleToolApproval(tool, input, opts),
      });
      fixture = f;

      const waitForPending = () =>
        new Promise<
          NonNullable<ReturnType<typeof f.proc.getPendingInputRequest>>
        >((resolve, reject) => {
          const deadline = setTimeout(
            () => reject(new Error("Timed out waiting for AskUserQuestion")),
            10_000,
          );
          const check = () => {
            const req = f.proc.getPendingInputRequest();
            if (req) {
              clearTimeout(deadline);
              resolve(req);
              return true;
            }
            return false;
          };
          if (check()) return;
          const unsub = f.proc.subscribe((event) => {
            if (event.type === "state-change" && check()) unsub();
          });
        });

      // 1. Decline: agy delivers "A1: User Skipped" to the model and continues.
      (await f.model.next()).tool("ask_question", {
        questions: [
          {
            question: "Pick a color?",
            is_multi_select: false,
            options: ["Red", "Blue"],
          },
        ],
      });
      const declinedReq = await waitForPending();
      expect(declinedReq.toolName).toBe("AskUserQuestion");
      expect(f.proc.respondToInput(declinedReq.id, "deny")).toBe(true);
      const afterDecline = await f.model.next();
      expect(JSON.stringify(afterDecline.body.contents)).toContain(
        "A1: User Skipped",
      );
      afterDecline.finish("DECLINE_DONE");
      await f.output("DECLINE_DONE");
      await f.idle();

      // 2. Stop while waiting: withdraws prompt and allows a follow-up turn.
      expect(f.proc.queueMessage({ text: "STOP_QUESTION_TURN" }).success).toBe(
        true,
      );
      (await f.model.next()).tool("ask_question", {
        questions: [
          {
            question: "Will this be stopped?",
            is_multi_select: false,
            options: ["Yes", "No"],
          },
        ],
      });
      await waitForPending();
      await f.proc.interrupt();
      expect(f.proc.getPendingInputRequest()).toBeNull();
      expect(f.proc.queueMessage({ text: "AFTER_STOP_QUESTION" }).success).toBe(
        true,
      );
      const afterStop = await f.model.next();
      expect(JSON.stringify(afterStop.body.contents)).toContain(
        "AFTER_STOP_QUESTION",
      );
      afterStop.finish("AFTER_STOP_DONE");
      await f.output("AFTER_STOP_DONE");
      await f.idle();
      expect(f.errors).toEqual([]);
      expect(f.model.failures).toEqual([]);
    }, 30_000);
  },
);
