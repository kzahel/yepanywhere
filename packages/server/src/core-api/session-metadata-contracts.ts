import {
  MAX_SESSION_LABELS,
  SESSION_INBOX_VISIBILITIES,
  SESSION_LABEL_PATTERN,
  parseSessionLabels,
  sanitizeSessionTitle,
} from "@yep-anywhere/shared";
import { z } from "zod";
import { requestIdSchema } from "./command-contracts.js";
import { CoreApiError } from "./errors.js";

export const sessionLabel = z
  .string()
  .trim()
  .toLowerCase()
  .regex(SESSION_LABEL_PATTERN);

const patchFields = z.strictObject({
  title: z
    .string()
    .max(1000)
    .nullable()
    .optional()
    .describe(
      "Custom session title, up to 1000 characters. Null or whitespace-only text clears it and restores the native title.",
    ),
  labels: z
    .array(z.string())
    .max(256)
    .nullable()
    .optional()
    .describe(
      `Replace all labels. Trimmed and lowercased, then deduplicated in first-seen order. At most 256 input entries and ${MAX_SESSION_LABELS} unique labels, each matching [a-z0-9][a-z0-9._-]{0,31}. Null or [] clears all labels.`,
    ),
  inboxVisibility: z
    .enum(SESSION_INBOX_VISIBILITIES)
    .nullable()
    .optional()
    .describe(
      "Override Inbox visibility. Null or default clears the override.",
    ),
  boss: z
    .literal("caller")
    .nullable()
    .optional()
    .describe(
      "For a project's boss session, calling with its own launch credential: caller puts the session under it, null takes it out again.",
    ),
});

function hasPatch(body: z.infer<typeof patchFields>) {
  return (
    body.title !== undefined ||
    body.labels !== undefined ||
    body.inboxVisibility !== undefined ||
    body.boss !== undefined
  );
}

export const updateSessionMetadataBody = patchFields
  .refine(hasPatch, "Supply at least one metadata field")
  .meta({ minProperties: 1 });

const updateSessionMetadataRequest = patchFields
  .extend({ requestId: requestIdSchema })
  .refine(hasPatch, "Supply at least one metadata field");

export function parseSessionMetadataRequest(input: unknown) {
  const request = updateSessionMetadataRequest.safeParse(input);
  if (!request.success)
    throw new CoreApiError(
      "invalid_request",
      request.error.issues[0]?.message ?? "Invalid session metadata body",
      400,
    );
  const { requestId, ...body } = request.data;
  let labels: string[] | undefined;
  try {
    labels = body.labels === null ? undefined : parseSessionLabels(body.labels);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new CoreApiError("invalid_request", error.message, 400);
  }
  return {
    requestId,
    body,
    patch: {
      title:
        body.title === undefined
          ? undefined
          : sanitizeSessionTitle(body.title ?? ""),
      labels:
        body.labels === undefined ? undefined : labels?.length ? labels : null,
      inboxVisibility:
        body.inboxVisibility === "default" ? null : body.inboxVisibility,
    },
  };
}

export type SessionMetadataPatch = Pick<
  ReturnType<typeof parseSessionMetadataRequest>["patch"],
  "title" | "labels" | "inboxVisibility"
>;
