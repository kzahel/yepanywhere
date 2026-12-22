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
 * `/yep-anywhere-user-turn <json>` names the input YA sends next, so pi saves
 * YA's UUID with the message it makes of it (see pi-user-turns.ts).
 *
 * Any state other than "the session ends in a failed reply to a prompt"
 * throws. pi reports the throw as an `extension_error` line before the
 * command's response, which is how YA learns the prompt must not be resent.
 * The names below are repeated in pi-effort-retry.ts and pi-user-turns.ts;
 * tests pin them.
 */

import { createHash, randomUUID } from "node:crypto";

const EFFORT_RETRY_COMMAND = "yep-anywhere-effort-retry";
const EFFORT_RETRY_ENTRY_TYPE = "yep-anywhere.effort-retry";
const USER_TURN_COMMAND = "yep-anywhere-user-turn";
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

  // Every user message passes pi's `input` hook before pi creates it. Pi queues
  // it only after every extension's hook has finished, so another extension's
  // message can overtake one of YA's that was hooked first. YA sends one input
  // at a time, so its own stay in order: that order alone finds their messages,
  // however skills, templates and image notes changed them. While anything else
  // may be on its way, only a message with exactly one candidate's text is
  // matched, and any other stays unmarked rather than take a wrong UUID.
  /** The name sent for YA's next input. */
  let named;
  /** Inputs pi has not turned into a message yet: `{ids, text, image, doubted}`. */
  let pending = [];
  const nameable = (turn) => turn.ids.length > 0;
  const doubt = () => {
    for (const turn of pending) turn.doubted = true;
  };
  pi.registerCommand(USER_TURN_COMMAND, {
    description: "Yep Anywhere: name the user turn sent next",
    handler: async (args) => {
      const { ids, steer, sha256, withdraw, mayArrive } = JSON.parse(args);
      if (withdraw) {
        if (named?.ids.at(-1) === withdraw) named = undefined;
        const own = (turn) => turn.ids.at(-1) === withdraw;
        if (!mayArrive) pending = pending.filter((turn) => !own(turn));
        // Its message must neither keep this name nor take another's.
        for (const turn of pending) if (own(turn)) turn.ids = [];
        return;
      }
      named = { ids: ids.map(String), steer: steer === true, sha256 };
    },
  });

  if (typeof pi.on !== "function") return;

  pi.on("input", (event, ctx) => {
    let name;
    if (event.source === "rpc") {
      // Pi loads YA's extension first, so this is the text YA sent. A name whose
      // own input never came does not fit the next one.
      const sha256 = createHash("sha256").update(event.text).digest("hex");
      if (named?.sha256 === sha256) name = named;
      named = undefined;
    }
    const turn = {
      ids: name?.ids ?? [],
      text: event.text,
      image: !!event.images?.length,
      doubted: false,
    };
    if (name?.steer || event.streamingBehavior) {
      pending.push(turn);
      return;
    }
    if (event.source === "rpc") {
      // YA prompts between turns. Its earlier inputs are gone unless pi still
      // holds messages; another extension's may be in a hook a while longer.
      if (!ctx.hasPendingMessages())
        pending = pending.filter((old) => !nameable(old) && !old.doubted);
      doubt();
    }
    pending.unshift(turn);
  });

  /** The input a new user message came from, when that is certain. */
  function takeTurn(content) {
    if (pending.every((turn) => nameable(turn) && !turn.doubted))
      return pending.shift();
    const text =
      typeof content === "string"
        ? content
        : content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("");
    // Pi appends notes about resized images after a blank line.
    const matches = pending.filter(
      (turn) =>
        text === turn.text ||
        (turn.image && text.startsWith(`${turn.text}\n\n`)),
    );
    const [first] = matches;
    if (
      matches.length === 1 ||
      (first && !matches.some(nameable)) ||
      (first && matches.every((turn) => nameable(turn) && !turn.doubted))
    ) {
      pending = pending.filter((turn) => turn !== first);
      return first;
    }
    doubt();
    return undefined;
  }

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
  let userIdentity;
  pi.on("message_start", (event) => {
    if (event.message.role === "user") {
      const ids = takeTurn(event.message.content)?.ids ?? [];
      userIdentity = ids.length > 0 && {
        yaMessageId: ids.at(-1),
        ...(ids.length > 1 ? { yaInputMessageIds: ids } : {}),
      };
      if (userIdentity) Object.assign(event.message, userIdentity);
      return;
    }
    if (event.message.role !== "assistant") return;
    assistantId = randomUUID();
    event.message.yaMessageId = assistantId;
  });
  pi.on("message_end", (event) => {
    if (event.message.role === "user") {
      return userIdentity
        ? { message: { ...event.message, ...userIdentity } }
        : undefined;
    }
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
