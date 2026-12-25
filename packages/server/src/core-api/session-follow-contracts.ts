import { z } from "zod";
import { followQuery } from "./conversation.js";

/** Query accepted by a session detail long poll. */
export const sessionFollowQuery = z
  .object({
    after: z
      .string()
      .regex(/^s1\.[a-f0-9]{64}$/)
      .optional()
      .describe(
        "Opaque cursor returned by this same server and session follow response. Changed or foreign cursors return current full session detail.",
      ),
    waitMs: followQuery.shape.waitMs,
  })
  .strict();
export type SessionFollowQuery = z.infer<typeof sessionFollowQuery>;
