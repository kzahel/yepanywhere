import type {
  DurableLocalCommandMessage,
  ProviderName,
  UrlProjectId,
} from "@yep-anywhere/shared";
import { performance } from "node:perf_hooks";
import { getMessageContent } from "../augments/message-utils.js";
import {
  type CitationRenderOptions,
  citationOptionsForMessages,
} from "../augments/citation-sources.js";
import {
  augmentTaskListSnapshots,
  latestTaskListSnapshotToolUseId,
  projectTaskListSnapshots,
  pruneTaskListSnapshotsToLatest,
} from "../augments/task-list-augments.js";
import { interruptionText } from "../codex/turn-interruption.js";
import {
  withoutFileMedia,
  withoutInlineImages,
} from "../media/ToolResultMediaMessageMaterializer.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import type { SDKMessage } from "../sdk/types.js";
import {
  attachFilenameSeeds,
  keepPromptLinks,
  trimConversationWindow,
  type TrimmedConversationWindow,
  withoutHiddenBlocks,
} from "../sessions/conversation-window-trim.js";
import { projectDeliveredTurnSenders } from "../sessions/delivered-turn-senders.js";
import { detachSessionMessageProjection } from "../sessions/normalization.js";
import {
  type PersistedAugmentDiagnostics,
  augmentEditToolUses,
  augmentPersistedSessionMessages,
} from "../sessions/persisted-augments.js";
import { mergeLocalCommandMessages } from "../sessions/recap-overlays.js";
import {
  claimFileFolderIndex,
  fileFolderLinks,
  type SessionFileFolder,
} from "../sessions/session-file-folder.js";
import type { Message } from "../supervisor/types.js";
import { messageId } from "./session-message-id.js";
import { isClaudeSdkProviderName } from "./session-provider-resolution.js";
import { sdkMessagesToClientMessages } from "./session-sdk-history.js";

/** File names in the messages belong to the {@link SessionFileFolder}. */
export interface SessionDetailProjectionContext extends SessionFileFolder {
  provider: ProviderName;
  /** The project the session is listed under, which its media is filed by. */
  listedProjectId: UrlProjectId;
  /** The session as this request names it. */
  sessionId: string;
  publicShare: boolean;
  turnSenders: Parameters<typeof projectDeliveredTurnSenders>[1];
  toolResultMediaStore?: ToolResultMediaStore;
  resolveAbsoluteFilePaths?: (
    paths: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  augmentDelayMs?: number;
  /** Aborted when named messages are no longer wanted; the work then throws. */
  signal?: AbortSignal;
}

/**
 * Which of a window's messages a response carries, and how:
 * - `full`: every message, complete.
 * - `conversation`: every message, without what Conversation View hides.
 * - a set of canonical IDs: those messages, complete. Every other row is
 *   returned as it was read, only to keep positions, and must not be sent.
 */
export type SessionDetailSelection =
  | "full"
  | "conversation"
  | ReadonlySet<string>;

export interface ProjectedSessionMessages {
  messages: Message[];
  augmentDiagnostics?: PersistedAugmentDiagnostics;
  /** Set when the window was trimmed. */
  trim?: { durationMs: number; trimmedMessages: number };
}

function trimForConversation(
  window: readonly Message[],
  citations: () => CitationRenderOptions,
): {
  window: TrimmedConversationWindow;
  trim: NonNullable<ProjectedSessionMessages["trim"]>;
} {
  const startMs = performance.now();
  const trimmed = trimConversationWindow(window, citations());
  return {
    window: trimmed,
    trim: {
      durationMs: performance.now() - startMs,
      trimmedMessages: trimmed.hiddenBlocks.size,
    },
  };
}

/** Add rendered prose, highlighting and links to detached messages in place. */
async function augmentForReader(
  messages: Message[],
  context: SessionDetailProjectionContext,
  source: {
    citations?: CitationRenderOptions;
    trimmed?: TrimmedConversationWindow;
    delayMs?: number;
  } = {},
): Promise<PersistedAugmentDiagnostics | undefined> {
  if (context.publicShare) {
    await augmentEditToolUses(messages);
    return undefined;
  }
  const { trimmed } = source;
  const pathIndex = await claimFileFolderIndex(context);
  try {
    context.signal?.throwIfAborted();
    const visible = trimmed
      ? withoutHiddenBlocks(messages, trimmed.hiddenBlocks)
      : messages;
    const diagnostics = await augmentPersistedSessionMessages(
      visible,
      {
        projectFileLinks: fileFolderLinks(
          context,
          pathIndex,
          context.resolveAbsoluteFilePaths,
        ),
        ...(trimmed?.citations ?? source.citations),
      },
      { delayMs: source.delayMs, signal: context.signal },
    );
    if (trimmed) {
      keepPromptLinks(messages, visible);
      if (pathIndex)
        await attachFilenameSeeds(messages, trimmed.filenameSeeds, {
          index: pathIndex,
          projectId: context.projectId,
          projectPath: context.projectPath,
          gateLookupsByShape: true,
          resolveAbsoluteFilePaths: context.resolveAbsoluteFilePaths,
        });
    }
    return diagnostics;
  } finally {
    pathIndex?.release();
  }
}

function mediaMaterializer(context: SessionDetailProjectionContext) {
  return context.publicShare
    ? undefined
    : context.toolResultMediaStore?.createMaterializer({
        provider: context.provider,
        projectId: context.listedProjectId,
        projectPath: context.projectPath,
        ...(context.unreadable ? { unreadable: true } : {}),
        getSessionId: () => context.sessionId,
      });
}

/**
 * What the window cites, read from the text its complete response renders. The
 * scan is bounded per message, so where images are captured their bytes must be
 * gone first or they use up the bound.
 */
function windowCitations(
  window: readonly Message[],
  imagesCaptured: boolean,
): CitationRenderOptions {
  return citationOptionsForMessages(
    imagesCaptured ? window.map(withoutInlineImages) : window,
  );
}

/** The result handles name the file of the call, which another row may hold. */
function callsOnly(
  message: Message,
): { message: { content: unknown[] } } | undefined {
  const calls = getMessageContent(message)?.filter(
    (block) => (block as { type?: unknown })?.type === "tool_use",
  );
  return calls?.length ? { message: { content: calls } } : undefined;
}

/**
 * Complete copies of the named messages, each with the citations, media
 * context and task list its whole page gives it. Only these messages are
 * captured, copied and rendered.
 */
async function projectNamedMessages(
  page: readonly Message[],
  names: ReadonlySet<string>,
  context: SessionDetailProjectionContext,
  source: "durable" | "live",
): Promise<Message[]> {
  const positions = page.flatMap((message, index) =>
    names.has(messageId(message) ?? "") ? [index] : [],
  );
  if (positions.length === 0) return [...page];
  const selected = new Set(positions);
  const materializer =
    source === "durable" ? mediaMaterializer(context) : undefined;
  const picked: Message[] = [];
  for (const [index, message] of page.entries()) {
    context.signal?.throwIfAborted();
    if (selected.has(index)) {
      picked.push((await materializer?.materializeMessage(message)) ?? message);
      continue;
    }
    const calls = materializer && callsOnly(message);
    if (calls) await materializer.materializeMessage(calls);
  }
  context.signal?.throwIfAborted();
  const detached = detachSessionMessageProjection(picked);
  projectDeliveredTurnSenders(detached, context.turnSenders);
  if (source === "durable" && isClaudeSdkProviderName(context.provider))
    pruneTaskListSnapshotsToLatest(
      detached,
      latestTaskListSnapshotToolUseId([...page]),
    );
  await augmentForReader(detached, context, {
    citations: windowCitations(page, materializer !== undefined),
  });
  const projected = [...page];
  positions.forEach((position, index) => {
    projected[position] = detached[index]!;
  });
  return projected;
}

/**
 * Turn a window of provider history into this reader's response messages.
 *
 * Normalized messages may be shared by the parsed-transcript cache, and several
 * provider readers expose stable message objects directly. The input is never
 * changed: route-specific HTML, tool, media and pruning fields belong only to
 * the returned copies.
 */
export async function projectDurableSessionMessages(
  window: readonly Message[],
  context: SessionDetailProjectionContext,
  selection: SessionDetailSelection,
): Promise<ProjectedSessionMessages> {
  if (typeof selection !== "string")
    return {
      messages: await projectNamedMessages(
        window,
        selection,
        context,
        "durable",
      ),
    };
  const materializer = mediaMaterializer(context);
  const trimmed =
    selection === "conversation"
      ? trimForConversation(window, () =>
          windowCitations(window, materializer !== undefined),
        )
      : undefined;
  let messages = trimmed?.window.messages ?? (window as Message[]);
  // Normalization carries sanitized inline image bytes as private symbol
  // metadata. Consume those candidates before generic response detachment,
  // which intentionally retains only serializable fields. The materializer
  // is copy-on-write and does not mutate provider-reader cache objects.
  if (materializer) messages = await materializer.materializeMessages(messages);
  messages = detachSessionMessageProjection(messages);
  projectDeliveredTurnSenders(messages, context.turnSenders);
  if (isClaudeSdkProviderName(context.provider))
    pruneTaskListSnapshotsToLatest(messages);
  // Keep persisted rendering in lockstep with stream augmentation behavior.
  const augmentDiagnostics = await augmentForReader(messages, context, {
    trimmed: trimmed?.window,
    delayMs: context.augmentDelayMs,
  });
  return {
    messages,
    ...(augmentDiagnostics ? { augmentDiagnostics } : {}),
    ...(trimmed ? { trim: trimmed.trim } : {}),
  };
}

/** Live messages already carry media, captured before there was a reader. */
function forReader(
  history: SDKMessage[],
  { unreadable }: SessionDetailProjectionContext,
): SDKMessage[] {
  return unreadable ? history.map(withoutFileMedia) : history;
}

/**
 * The same for a process whose transcript the provider has not written yet.
 * Its history stays provider-owned replay state, so presentation fields are
 * computed on a detached copy here as well. The stream delivers every one of
 * these messages again, so no view of them is trimmed.
 */
export async function projectLiveSessionMessages(
  history: SDKMessage[],
  context: SessionDetailProjectionContext,
  selection: SessionDetailSelection,
): Promise<ProjectedSessionMessages> {
  if (typeof selection === "string") {
    const messages = sdkMessagesToClientMessages(
      structuredClone(forReader(history, context)),
    );
    projectDeliveredTurnSenders(messages, context.turnSenders);
    if (isClaudeSdkProviderName(context.provider))
      augmentTaskListSnapshots(messages);
    await augmentForReader(messages, context);
    return { messages };
  }
  let window = sdkMessagesToClientMessages(forReader(history, context));
  if (isClaudeSdkProviderName(context.provider))
    window = projectTaskListSnapshots(window);
  return {
    messages: await projectNamedMessages(window, selection, context, "live"),
  };
}

/** Add the YA-owned rows and interrupt sources that belong to this window. */
export function mergeSessionDetailRecords(
  messages: readonly Message[],
  records: {
    localCommandMessages: readonly DurableLocalCommandMessage[];
    interruptSources: Record<string, string> | undefined;
    hasOlderMessages: boolean;
    hasNewerMessages: boolean;
  },
): Message[] {
  const merged = mergeLocalCommandMessages(
    messages,
    records.localCommandMessages,
    {
      hasOlderMessages: records.hasOlderMessages,
      hasNewerMessages: records.hasNewerMessages,
    },
  );
  const sources = records.interruptSources;
  if (sources) {
    for (const [i, message] of merged.entries()) {
      if (message.subtype !== "turn_aborted" || !message.uuid) continue;
      const source = sources[message.uuid];
      if (source && !message.interruptSource)
        merged[i] = {
          ...message,
          content: interruptionText(message.content, source),
          interruptSource: source,
        };
    }
  }
  return merged;
}
