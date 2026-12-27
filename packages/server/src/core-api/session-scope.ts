import { z } from "zod";
import type { ConversationFileState } from "../conversation/conversation-file-state.js";
import { backingStoreSchema } from "./backing-store.js";

/**
 * Where to read a whole session: a readable copy of its conversation, brought
 * up to date by this call, and the native transcript.
 * Contract: topics/http-api-v0.md#session-scope.
 */

/**
 * How long a call waits for the copy to be up to date. Below
 * `AGENT_CATALOG_TIMEOUT_MS`, which ends the request at the controller bridge.
 */
export const SCOPE_WAIT_MS = 8_000;

const userExcerptSchema = z.object({
  createdAt: z.string().nullable(),
  text: z.string(),
  truncated: z.boolean().describe("The rest is in the conversation file."),
});

export const sessionScopeSchema = z.object({
  sessionId: z.string(),
  title: z.string().nullable(),
  provider: z.string(),
  state: z.string(),
  conversationFile: z
    .object({
      path: z.string(),
      bytes: z.number().int().min(0),
      updatedAt: z
        .string()
        .nullable()
        .describe("When it was last brought up to date. Null: not there yet."),
      complete: z
        .boolean()
        .describe(
          "False while the file is missing or behind the transcript. updatedAt dates the copy. Retry while it refreshes, or read the native transcript if available.",
        ),
      skippedRecords: z
        .boolean()
        .describe(
          "A damaged or very large record was left out, usually tool output. Asking again does not help; search the transcript if something seems missing.",
        ),
    })
    .nullable()
    .describe(
      "Text file on the owning server: everything the user and the agent said, in order, with one line for the tools between and each item's line number in the transcript. Null when this harness has none or it could not be written; use /conversation.",
    ),
  firstUserMessage: userExcerptSchema.nullable(),
  latestUserMessage: userExcerptSchema.nullable(),
  transcript: backingStoreSchema
    .optional()
    .describe(
      "Where the harness saves the whole session. A path is on the owning server.",
    ),
});

/** What the file says; the session read supplies the rest. */
export function scopeOfFile(
  state: ConversationFileState | undefined,
): Pick<
  z.infer<typeof sessionScopeSchema>,
  "conversationFile" | "firstUserMessage" | "latestUserMessage"
> {
  if (!state)
    return {
      conversationFile: null,
      firstUserMessage: null,
      latestUserMessage: null,
    };
  const { firstUserMessage, latestUserMessage, ...conversationFile } = state;
  return { conversationFile, firstUserMessage, latestUserMessage };
}
