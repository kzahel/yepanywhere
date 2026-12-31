import { createHash } from "node:crypto";
import { QUESTION_PREVIEW_TITLE_LIMIT } from "@yep-anywhere/shared/transcript/yaAskBlocks";
import { z } from "zod";
import type { OpenConversationSource } from "../conversation/conversation-subscriptions.js";
import {
  createMessageWindowRead,
  type MessageWindow,
} from "../conversation/message-window.js";
import type { QuestionSummary } from "../sessions/open-question-scan.js";
import {
  type ApiConversation,
  CONVERSATION_REQUEST_MS,
  conversationQuery,
  conversationSchema,
} from "./conversation.js";
import { CoreApiError } from "./errors.js";

/** Names the agent's latest message where a message id would stand. */
const LATEST = "latest";
const DEFAULT_NEIGHBORS = 2;
const neighbors = (side: string) =>
  z
    .string()
    .regex(/^(?:[0-9]|10)$/)
    .optional()
    .describe(`Messages ${side} it, 0–10, default ${DEFAULT_NEIGHBORS}.`);

export const conversationReadFields = conversationQuery
  .extend({
    around: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        "A transcript message id, as in asyncQuestions and ask=<messageId>:<index>, or latest for the agent's latest message. Takes only before and after.",
      ),
    before: neighbors("before"),
    after: neighbors("after"),
  })
  .strict();

export const conversationReadQuery = conversationReadFields.refine(
  ({ around, before, after, ...window }) =>
    around === undefined
      ? before === undefined && after === undefined
      : Object.values(window).every((value) => value === undefined),
  "around takes only before and after, which need it",
);

type WindowQuery = { around: string } & Pick<
  z.infer<typeof conversationReadFields>,
  "before" | "after"
>;

export type ConversationWindowRead = (
  sessionId: string,
  query: WindowQuery,
  previews: QuestionSummary["questions"] | undefined,
  signal?: AbortSignal,
) => Promise<ApiConversation>;

function project(
  sessionId: string,
  window: MessageWindow,
  requestedMessages: number,
): ApiConversation {
  const cut = window.messages.some(({ truncated }) => truncated);
  const body = {
    sessionId,
    activity: window.activity,
    messages: window.messages.map(({ text, ...message }) => ({
      ...message,
      state: "complete" as const,
      content: [
        {
          kind: "text" as const,
          format:
            message.role === "user"
              ? ("plain" as const)
              : ("markdown" as const),
          text,
        },
      ],
    })),
    pendingRequests: [],
    coverage: {
      scope: "recentCompactions" as const,
      compactions: window.compactions,
      maxMessages: requestedMessages,
      returnedMessages: window.messages.length,
      earlierInScope: window.earlier,
      laterInScope: window.later,
      earlierOutsideScope: window.earlierOutsideScope,
      completeForRequest: !cut,
      anchorMessageId: null,
      aroundMessageId: window.matchedId,
      requestedMessages,
      requestedCompactions: window.compactions,
      limitedBy: [
        ...(window.earlier || window.later ? ["maxMessages" as const] : []),
        ...(cut ? ["bytes" as const] : []),
      ],
    },
  };
  const revision = createHash("sha256")
    .update(JSON.stringify(body))
    .digest("hex");
  return conversationSchema.parse({ ...body, revision });
}

/** What the message under this id in the provider's log asked. */
type LoggedTitle = (
  sessionId: string,
  messageId: string,
) => Promise<string | undefined>;

/** The v0 conversation read that `around` selects. */
export function createConversationWindowRead(
  open: OpenConversationSource,
  sendersOf?: Parameters<typeof createMessageWindowRead>[1],
  loggedTitle: LoggedTitle = async () => undefined,
): ConversationWindowRead {
  const read = createMessageWindowRead(open, sendersOf);
  /** A preview lasts only until its question is answered; the log keeps it. */
  const previewOf = async (
    sessionId: string,
    around: string,
    previews: QuestionSummary["questions"] | undefined,
  ) => {
    const listed = previews?.find(({ messageId }) => messageId === around);
    if (listed) return listed;
    const title = await loggedTitle(sessionId, around);
    return title
      ? { title: title.slice(0, QUESTION_PREVIEW_TITLE_LIMIT) }
      : undefined;
  };
  return async (sessionId, { around, before, after }, previews, caller) => {
    const range = {
      before: Number(before ?? DEFAULT_NEIGHBORS),
      after: Number(after ?? DEFAULT_NEIGHBORS),
    };
    const deadline = AbortSignal.timeout(CONVERSATION_REQUEST_MS);
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
    let window: Awaited<ReturnType<typeof read>>;
    try {
      window = await read(
        sessionId,
        {
          ...range,
          ...(around === LATEST
            ? {}
            : {
                around,
                preview: await previewOf(sessionId, around, previews),
              }),
        },
        signal,
      );
    } catch (error) {
      if (caller?.aborted) throw error;
      window = "busy";
    }
    if (window === "busy")
      throw new CoreApiError(
        "conversation_unavailable",
        "Conversation history could not be read now; ask again",
        503,
      );
    if (!window)
      throw new CoreApiError(
        "anchor_unavailable",
        "That message is outside available history",
        404,
      );
    return project(sessionId, window, range.before + 1 + range.after);
  };
}
