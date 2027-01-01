import { z } from "zod";
import { launchProvider } from "./selection-contracts.js";

export const SEARCH_DEFAULT_HOURS = 24;
export const SEARCH_DEFAULT_LIMIT = 20;
export const MATCHES_PER_SESSION = 5;

const time = z
  .string()
  .max(64)
  .refine((value) => Number.isFinite(Date.parse(value)), "Not a time");

export const sessionSearchQuery = z
  .object({
    q: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .describe(
        "Text to find, ignoring case. Runs of white space match each other, except with raw.",
      ),
    since: time
      .optional()
      .describe(
        `Earliest message time, RFC 3339. Default: ${SEARCH_DEFAULT_HOURS} hours before the request.`,
      ),
    before: time.optional().describe("Latest message time. Default: now."),
    provider: launchProvider
      .optional()
      .describe("Only this provider's sessions."),
    projectId: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe("Only this project's sessions. Not available with raw."),
    role: z
      .enum(["user", "assistant"])
      .optional()
      .describe(
        "Only messages by this author; titles are then skipped. Not available with raw.",
      ),
    raw: z
      .literal("true")
      .optional()
      .describe(
        "Operator only, for exceptional use: read the providers' own transcript files by modification time, bypassing YA's session catalog. Matches whole stored records, including tool calls and output.",
      ),
    limit: z
      .string()
      .regex(/^(?:[1-9]|[1-9][0-9]|100)$/)
      .optional()
      .describe(
        `Sessions or files returned, 1–100, default ${SEARCH_DEFAULT_LIMIT}.`,
      ),
    cursor: z
      .string()
      .max(4200)
      .regex(/^\d+(?:\.\d+)?:.+$/)
      .optional()
      .describe(
        "nextCursor of the previous page. Repeat its since and before with it.",
      ),
  })
  .strict();

const match = z.object({
  field: z
    .enum(["title", "user", "assistant", "raw"])
    .describe("Where the text is. raw: a stored record, whatever it holds."),
  messageId: z
    .string()
    .optional()
    .describe("Pass as around to read the conversation near this message."),
  line: z.number().int().optional().describe("Line in file, with raw."),
  timestamp: z.string().optional(),
  preview: z.string(),
});

export const sessionSearchFields = {
  items: z.array(
    z.object({
      sessionId: z
        .string()
        .describe(
          "With raw, the provider's own id when YA knows no session for the file.",
        ),
      projectId: z.string().optional(),
      provider: z
        .string()
        .describe(
          "With raw, the provider family, such as claude for claude-gateway.",
        ),
      title: z.string().nullable().optional(),
      updatedAt: z
        .string()
        .describe("With raw, when the file was last written."),
      file: z.string().optional().describe("The transcript file, with raw."),
      matches: z
        .array(match)
        .describe(
          `The title, then the latest ${MATCHES_PER_SESSION} messages.`,
        ),
      matchCount: z.number().int(),
    }),
  ),
  nextCursor: z
    .string()
    .nullable()
    .describe(
      "Present when sessions are left to search, even if this page has no items.",
    ),
  since: z.string(),
  before: z.string(),
  coverage: z.object({
    searched: z
      .number()
      .int()
      .describe(
        "Sessions or files this page read through. If the pages add up to less than candidates, one changed while paging and was missed: search again.",
      ),
    candidates: z
      .number()
      .int()
      .describe("All that changed since the earliest time asked for."),
    titleOnly: z
      .array(z.string())
      .describe("Providers on this page whose messages YA cannot search."),
    unread: z
      .array(z.string())
      .describe("Sessions or files on this page that could not be read whole."),
  }),
};
