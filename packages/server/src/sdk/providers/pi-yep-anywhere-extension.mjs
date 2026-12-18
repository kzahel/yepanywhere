/**
 * Yep Anywhere's pi extension, loaded into every pi session YA launches
 * (`pi --extension <this file>`). It supplies live-to-saved transcript identity,
 * registers a command used by YA's effort fallback, and, when YA asks for it,
 * holds each tool call for YA's permission decision (see pi-permissions.ts).
 *
 * `/yep-anywhere-effort-retry <json>` sets aside a turn the model server
 * refused over its thinking level, so YA can send the prompt again without
 * the model context and the session file holding it twice. pi's RPC has no
 * continue, retry or tree-navigation command, but a command's context has
 * `navigateTree`: moving the leaf to before the refused prompt leaves the
 * prompt and its error reply on an abandoned branch, and the resent prompt
 * starts the active one.
 *
 * The JSON argument is `{ refusedLevel, retryLevel, error }`, recorded as a
 * custom entry on the active branch. Custom entries never enter the model's
 * context; YA's session reader shows this one as the refusal notice.
 *
 * Any state other than "the session ends in a failed reply to a prompt"
 * throws. pi reports the throw as an `extension_error` line before the
 * command's response, which is how YA learns the prompt must not be resent.
 * The names below are repeated in pi-effort-retry.ts; a test pins them.
 */

import { randomUUID } from "node:crypto";

const EFFORT_RETRY_COMMAND = "yep-anywhere-effort-retry";
const EFFORT_RETRY_ENTRY_TYPE = "yep-anywhere.effort-retry";
const TOOL_APPROVAL_TITLE = "yep-anywhere:tool-approval";
const LAUNCH_INSTRUCTIONS_ENV = "YEP_PI_LAUNCH_INSTRUCTIONS";

export default function yepAnywherePiExtension(pi) {
  // Read and immediately remove launch instructions from process.env so child
  // tools/MCP servers never inherit them and Pi's native APPEND_SYSTEM.md
  // discovery (including trusted project overrides) stays intact.
  const launchInstructions = process.env[LAUNCH_INSTRUCTIONS_ENV]?.trim();
  delete process.env[LAUNCH_INSTRUCTIONS_ENV];

  pi.registerCommand(EFFORT_RETRY_COMMAND, {
    description:
      "Yep Anywhere: set aside a turn refused over its thinking level",
    handler: async (args, ctx) => {
      const record = JSON.parse(args);
      const refused = ctx.sessionManager.getLeafEntry();
      if (
        refused?.type !== "message" ||
        refused.message.role !== "assistant" ||
        refused.message.stopReason !== "error"
      ) {
        throw new Error(
          "Yep Anywhere effort retry: the session does not end in a failed reply",
        );
      }
      const prompt = refused.parentId
        ? ctx.sessionManager.getEntry(refused.parentId)
        : undefined;
      if (prompt?.type !== "message" || prompt.message.role !== "user") {
        throw new Error(
          "Yep Anywhere effort retry: the failed reply does not answer a prompt directly",
        );
      }
      const { cancelled } = await ctx.navigateTree(prompt.id);
      if (cancelled) {
        throw new Error(
          "Yep Anywhere effort retry: another extension cancelled the navigation",
        );
      }
      pi.appendEntry(EFFORT_RETRY_ENTRY_TYPE, {
        refusedLevel: String(record.refusedLevel),
        retryLevel: String(record.retryLevel),
        error: String(record.error),
      });
    },
  });

  if (typeof pi.on !== "function") return;

  if (launchInstructions) {
    pi.on("before_agent_start", (event) => {
      if (
        event.systemPromptOptions &&
        typeof event.systemPromptOptions.sections === "object" &&
        event.systemPromptOptions.sections !== null
      ) {
        event.systemPromptOptions.sections["yep-anywhere"] = launchInstructions;
        return undefined;
      }
      return {
        systemPrompt: event.systemPrompt
          ? `${event.systemPrompt}\n\n${launchInstructions}`
          : launchInstructions,
      };
    });
  }

  // Pi emits a copy at start and the finalized object at end. It awaits both
  // hooks before notifying RPC listeners or appending the finalized message.
  let assistantId;
  pi.on("message_start", (event) => {
    if (event.message.role !== "assistant") return;
    assistantId = randomUUID();
    event.message.yaMessageId = assistantId;
  });
  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    const yaMessageId = assistantId ?? randomUUID();
    assistantId = undefined;
    return { message: { ...event.message, yaMessageId } };
  });

  // YA's permission-mode bridge (pi-permissions.ts). YA sets the marker only
  // when it can answer, so pi run any other way keeps running tools freely.
  // A dialog that ends unanswered, unavailable, or unreadable denies the tool.
  if (process.env.YEP_PI_PERMISSION_GATE === "1") {
    pi.on("tool_call", async (event, ctx) => {
      if (!ctx.hasUI) {
        return {
          block: true,
          reason: "Yep Anywhere permission approval channel is unavailable",
        };
      }
      const raw = await ctx.ui.input(
        TOOL_APPROVAL_TITLE,
        JSON.stringify({
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          input: event.input,
        }),
        ctx.signal ? { signal: ctx.signal } : undefined,
      );
      let decision;
      try {
        decision = raw === undefined ? undefined : JSON.parse(raw);
      } catch {
        decision = undefined;
      }
      if (decision?.allow === true) return undefined;
      if (decision?.terminate === true) {
        // Also cancel the active turn so sibling calls in a mixed batch stop.
        ctx.abort?.();
      }
      return {
        block: true,
        reason:
          typeof decision?.reason === "string" && decision.reason
            ? decision.reason
            : "Tool execution denied by Yep Anywhere",
        ...(decision?.terminate === true ? { terminate: true } : {}),
      };
    });
  }

  pi.on("session_compact", (_event, ctx) => {
    // The RPC result omits the saved node ID. Read the leaf because Pi's
    // hook payload can point to an earlier compaction with the same summary.
    const entry = ctx.sessionManager.getLeafEntry();
    if (entry?.type !== "compaction") return;
    pi.appendEntry("yep-anywhere.compaction", {
      id: entry.id,
      timestamp: entry.timestamp,
    });
  });
}
