import { z } from "zod";
import { requestIdSchema } from "./command-contracts.js";

export const controlRequest = z.object({ requestId: requestIdSchema }).strict();
const answerText = z.string().min(1).max(16_000);
export const respondRequest = controlRequest.extend({
  response: z.enum(["approve", "deny"]),
  answers: z
    .record(
      z.string().min(1).max(4096),
      z.union([answerText, z.array(answerText).min(1).max(64)]),
    )
    .optional()
    .describe("By question id or text."),
});
/** How a pending request is settled. */
export type RequestResponse = Pick<
  z.infer<typeof respondRequest>,
  "response" | "answers"
>;
export const pendingRequestsSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string(),
        kind: z.enum(["permission", "question"]),
        description: z.string(),
        toolName: z.string().optional(),
        toolInput: z.unknown().optional(),
        canRespond: z.boolean(),
      }),
    )
    .max(1),
});
export type ControlOperation = "respond" | "cancel" | "stop" | "cancelInput";
export type PendingRequests = z.infer<typeof pendingRequestsSchema>;
