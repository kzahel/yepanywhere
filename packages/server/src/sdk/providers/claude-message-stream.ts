/**
 * The live half of Claude message conversion: SDK stream records to YA's
 * `SDKMessage`. `sessions/claude-message-conversion.ts` converts the records
 * Claude persists.
 */

import type { SDKMessage as AgentSDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { SlashCommand } from "@yep-anywhere/shared";
import { withoutTrimFacts } from "@yep-anywhere/shared/transcript/trimFacts";
import { getLogger } from "../../logging/logger.js";
import { logSDKMessage } from "../messageLogger.js";
import type { ContentBlock, SDKMessage } from "../types.js";
import { claudeInputMessageIds } from "./claude-delivery.js";
import {
  type ClaudeGoalSnapshot,
  type ClaudeGoalTracker,
  withClaudeGoalDetails,
} from "./claude-goal.js";
import {
  type ClaudeSdkSlashCommand,
  filterClaudeRemoteSlashCommands,
  mapClaudeSlashCommand,
  withClaudeGoalAlias,
} from "./claude-model-catalog.js";
import type { ClaudeProviderRetentionTracker } from "./claude-retention.js";

/**
 * Wrap the SDK iterator to convert message types.
 * The SDK emits its own message types which we convert to our SDKMessage type.
 */
export async function* wrapClaudeMessages(
  iterator: AsyncIterable<AgentSDKMessage>,
  observation?: {
    signal?: AbortSignal;
    providerRetention?: ClaudeProviderRetentionTracker;
    goalTracker?: ClaudeGoalTracker;
    /** Current inventory, already carrying goal state, for goal updates. */
    getCommandInventory?: () => Promise<SlashCommand[]>;
    onMessage?: (message: SDKMessage) => void | Promise<void>;
  },
): AsyncIterableIterator<SDKMessage> {
  let sessionId = "unknown";

  try {
    for await (const message of iterator) {
      // Log raw SDK message for analysis (if LOG_SDK_MESSAGES=true)
      sessionId = (message as { session_id?: string }).session_id ?? sessionId;
      logSDKMessage(sessionId, message, { provider: "claude" });

      const converted = convertClaudeSdkMessage(
        message,
        observation?.goalTracker?.snapshot,
      );
      observation?.providerRetention?.observeMessage(converted);
      await observation?.onMessage?.(converted);
      yield converted;

      const goalUpdate = await observeClaudeGoal(converted, sessionId, {
        tracker: observation?.goalTracker,
        getCommandInventory: observation?.getCommandInventory,
      });
      if (goalUpdate) yield goalUpdate;
    }
  } catch (error) {
    // The native SDK can classify requested cancellation without naming it AbortError.
    if (
      observation?.signal?.aborted &&
      error instanceof Error &&
      "errorClass" in error &&
      error.errorClass === "aborted"
    )
      return;
    // Handle abort errors gracefully
    if (error instanceof Error && error.name === "AbortError") {
      return;
    }
    // Re-throw process termination errors for Process to handle
    // These include: "ProcessTransport is not ready for writing"
    throw error;
  }
}

/**
 * Claude records goal transitions only in its session transcript, so refresh
 * that state at turn boundaries and while a dispatched goal command is still
 * unconfirmed. Returns an inventory update when the goal changed — including
 * the auto-clear after Claude judges a goal met or impossible — so the
 * session header's flag follows the provider rather than YA's intent.
 */
async function observeClaudeGoal(
  message: SDKMessage,
  sessionId: string,
  goal: {
    tracker?: ClaudeGoalTracker;
    getCommandInventory?: () => Promise<SlashCommand[]>;
  },
): Promise<SDKMessage | null> {
  const tracker = goal.tracker;
  if (!tracker || message.type === "stream_event") return null;
  if (sessionId !== "unknown") tracker.attachSession(sessionId);
  const force =
    message.type === "result" ||
    (message.type === "system" && message.subtype === "init");
  try {
    if (!(await tracker.refreshIfDue(force))) return null;
    const commands = await goal.getCommandInventory?.();
    if (!commands) return null;
    return {
      type: "system",
      subtype: "commands_changed",
      session_id: sessionId,
      slash_command_inventory: commands,
    } as SDKMessage;
  } catch (error) {
    getLogger().warn(
      {
        event: "claude_goal_refresh_failed",
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      },
      "Failed to read Claude goal state from the session transcript",
    );
    return null;
  }
}

/**
 * Convert an SDK message to our internal SDKMessage format.
 *
 * We pass through all SDK fields except the ones YA's own trimming owns.
 * This preserves debugging info, DAG structure, and metadata.
 */
export function convertClaudeSdkMessage(
  message: AgentSDKMessage,
  goal?: ClaudeGoalSnapshot,
): SDKMessage {
  const rawMessage = withoutTrimFacts(message as SDKMessage);
  const sdkMessage =
    rawMessage.type === "user"
      ? { ...rawMessage, inputMessageIds: claudeInputMessageIds(rawMessage) }
      : rawMessage;
  const withGoal = (commands: SlashCommand[]): SlashCommand[] =>
    goal ? withClaudeGoalDetails(commands, goal) : commands;
  if (
    sdkMessage.type === "system" &&
    sdkMessage.subtype === "commands_changed" &&
    Array.isArray(sdkMessage.commands)
  ) {
    return {
      ...sdkMessage,
      slash_command_inventory: withGoal(
        withClaudeGoalAlias(
          (sdkMessage.commands as ClaudeSdkSlashCommand[]).map(
            mapClaudeSlashCommand,
          ),
        ),
      ),
    };
  }
  if (
    sdkMessage.type === "system" &&
    sdkMessage.subtype === "init" &&
    Array.isArray(sdkMessage.slash_commands)
  ) {
    const skillNames = new Set(
      Array.isArray(sdkMessage.skills)
        ? (sdkMessage.skills as string[]).map((name) => name.toLowerCase())
        : [],
    );
    return {
      ...sdkMessage,
      slash_command_inventory: withGoal(
        filterClaudeRemoteSlashCommands(
          sdkMessage.slash_commands as string[],
          sdkMessage.terminal_slash_commands,
        ).map(
          (name): SlashCommand => ({
            name,
            description: "",
            ...(skillNames.has(name.toLowerCase())
              ? {
                  invocation: {
                    kind: "skill",
                    prefix: "/",
                    inventoryState: "current",
                  },
                }
              : {}),
          }),
        ),
      ),
    };
  }

  // For messages with content, normalize the content blocks
  if (sdkMessage.message?.content) {
    return {
      ...sdkMessage,
      message: {
        ...sdkMessage.message,
        content: normalizeContent(sdkMessage.message.content),
      },
    };
  }

  // Pass through as-is for messages without content
  return sdkMessage;
}

/**
 * Normalize content to ensure consistent format.
 * Preserves all fields, only converts strings to text blocks.
 */
function normalizeContent(
  content: string | ContentBlock[] | unknown,
): string | ContentBlock[] {
  // String content stays as string
  if (typeof content === "string") {
    return content;
  }

  // Array content - normalize each block
  if (Array.isArray(content)) {
    return content.map((block): ContentBlock => {
      if (typeof block === "string") {
        return { type: "text", text: block };
      }
      // Pass through all block fields - don't strip anything
      return block as ContentBlock;
    });
  }

  // Unknown content type - stringify for safety
  return String(content);
}
