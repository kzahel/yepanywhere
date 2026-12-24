import type { ProviderName } from "@yep-anywhere/shared";
import { isRealUserTurn } from "@yep-anywhere/shared/transcript/messageProjection";
import { getCodexProviderForkTurnId } from "../sessions/codex-message-identity.js";
import type { ProviderForkBoundary } from "../sdk/providers/types.js";
import type { Message } from "../supervisor/types.js";
import {
  isClaudeSdkProviderName,
  isCodexProviderName,
} from "./session-provider-resolution.js";
import { messageId } from "./session-message-id.js";
import {
  messageContent,
  messageRole,
  renderRestartContent,
  truncateForRestart,
} from "./session-restart-transcript.js";

function providerForkBoundaryForMessage(
  providerName: ProviderName,
  message: Message,
): ProviderForkBoundary | null {
  const retainedThroughMessageId = messageId(message);
  if (!retainedThroughMessageId) return null;

  if (isClaudeSdkProviderName(providerName)) {
    return {
      kind: "message",
      provider: providerName,
      messageId: retainedThroughMessageId,
    };
  }
  if (isCodexProviderName(providerName)) {
    const turnId = getCodexProviderForkTurnId(message);
    return turnId ? { kind: "turn", provider: providerName, turnId } : null;
  }
  if (providerName === "pi") {
    return {
      kind: "entry",
      provider: "pi",
      entryId: retainedThroughMessageId,
    };
  }
  return null;
}

export function resolveForkAfterBoundary(
  messages: Message[],
  sourceMessageId: string,
  sourceIsBusy: boolean,
  providerName?: ProviderName,
):
  | {
      placementAfterMessageId: string;
      retainedThroughMessageId: string;
      retainedThroughContext?: string;
      providerBoundary?: ProviderForkBoundary;
    }
  | { error: string; status: 400 | 404 | 409 } {
  const sourceIndex = messages.findIndex(
    (message) => messageId(message) === sourceMessageId,
  );
  const sourceMessage = messages[sourceIndex];
  if (sourceIndex < 0 || !sourceMessage) {
    return { error: "Selected source message was not found", status: 404 };
  }
  if (!isRealUserTurn(sourceMessage)) {
    return {
      error: "sourceMessageId must identify a user-authored request",
      status: 400,
    };
  }

  const chain = sourceChainMessages(messages, sourceMessage);
  const chainIndex = chain.indexOf(sourceMessage);
  let nextUserIndex = -1;
  for (let index = chainIndex + 1; index < chain.length; index += 1) {
    const candidate = chain[index];
    if (candidate && isRealUserTurn(candidate)) {
      nextUserIndex = index;
      break;
    }
  }
  if (nextUserIndex < 0 && sourceIsBusy) {
    return {
      error: "The selected turn is still in progress",
      status: 409,
    };
  }

  const searchEnd = nextUserIndex >= 0 ? nextUserIndex - 1 : chain.length - 1;
  let hasAssistantResponse = false;
  for (let index = chainIndex + 1; index <= searchEnd; index += 1) {
    const candidate = chain[index];
    if (candidate && messageRole(candidate) === "assistant") {
      hasAssistantResponse = true;
      break;
    }
  }
  if (!hasAssistantResponse) {
    return {
      error: "The selected request has no completed assistant response",
      status: 409,
    };
  }

  let boundary: Message | undefined;
  for (let index = searchEnd; index > chainIndex; index -= 1) {
    const candidate = chain[index];
    const role = candidate ? messageRole(candidate) : undefined;
    if (
      candidate &&
      messageId(candidate) &&
      (role === "user" || role === "assistant")
    ) {
      boundary = candidate;
      break;
    }
  }
  const retainedThroughMessageId = messageId(boundary);
  if (!boundary || !retainedThroughMessageId) {
    return { error: "Completed turn boundary has no message id", status: 409 };
  }

  const placementAfterMessageId =
    [...messages].reverse().map(messageId).find(Boolean) ??
    retainedThroughMessageId;
  const rendered = renderRestartContent(messageContent(boundary)).trim();
  const providerBoundary = providerName
    ? providerForkBoundaryForMessage(providerName, boundary)
    : undefined;
  if (
    providerName &&
    (isClaudeSdkProviderName(providerName) ||
      isCodexProviderName(providerName) ||
      providerName === "pi") &&
    !providerBoundary
  ) {
    return {
      error:
        "The selected completed turn cannot be addressed safely. No new session was created and the source is unchanged.",
      status: 409,
    };
  }
  return {
    placementAfterMessageId,
    retainedThroughMessageId,
    retainedThroughContext: rendered
      ? truncateForRestart(rendered, 1200)
      : undefined,
    ...(providerBoundary ? { providerBoundary } : {}),
  };
}

/**
 * The rows on a source turn's own provider chain. A cleared span is a dead
 * branch: a live turn neither continues from nor is answered by its rows,
 * while a cleared turn's chain is its own span, the spans enclosing it, and
 * the live prefix before them (topics/session-rewind.md § Vocabulary).
 */
function sourceChainMessages(messages: Message[], source: Message): Message[] {
  const groupOf = (message: Message): string | undefined =>
    typeof message.rewoundGroupId === "string"
      ? message.rewoundGroupId
      : undefined;
  const enclosingGroup = new Map<string, string>();
  for (const message of messages) {
    const group = groupOf(message);
    const parent = message.rewoundParentGroupId;
    if (group && typeof parent === "string") enclosingGroup.set(group, parent);
  }
  const chainGroups = new Set<string>();
  for (
    let group = groupOf(source);
    group && !chainGroups.has(group);
    group = enclosingGroup.get(group)
  ) {
    chainGroups.add(group);
  }
  return messages.filter((message) => {
    const group = groupOf(message);
    return !group || chainGroups.has(group);
  });
}

/**
 * The turn a "before this turn" cut keeps: the previous real turn on the
 * source's chain, which is turn N−1 only when no clear dropped the turns
 * between.
 */
export function precedingChainTurn(
  messages: Message[],
  source: Message,
): Message | undefined {
  const chain = sourceChainMessages(messages, source);
  for (let index = chain.indexOf(source) - 1; index >= 0; index -= 1) {
    const candidate = chain[index];
    if (candidate && messageId(candidate) && isRealUserTurn(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function resolveForkBeforeBoundary(
  messages: Message[],
  sourceMessageId: string,
  providerName: ProviderName,
): ReturnType<typeof resolveForkAfterBoundary> {
  const sourceMessage = messages.find(
    (message) => messageId(message) === sourceMessageId,
  );
  if (!sourceMessage) {
    return { error: "Selected source message was not found", status: 404 };
  }
  if (!isRealUserTurn(sourceMessage)) {
    return {
      error: "sourceMessageId must identify a user-authored request",
      status: 400,
    };
  }

  const keptTurnId = messageId(precedingChainTurn(messages, sourceMessage));
  if (!keptTurnId) {
    return {
      error: "There is no completed turn before the selected request",
      status: 409,
    };
  }
  return resolveForkAfterBoundary(messages, keptTurnId, false, providerName);
}
