import { z } from "zod";
import { requestIdSchema, waitIdSchema } from "./command-contracts.js";

// Response times are the server's own output; describing them as plain strings
// keeps the date-time pattern out of every session and wait schema.
const time = z.string();
const requestTime = z.iso.datetime({ offset: true });

const livenessSchema = z.strictObject({
  kind: z
    .enum(["pid", "systemd-user-service", "custom"])
    .describe(
      "Only pid is checked: listing waits marks one orphaned when that process is gone from this server's host.",
    ),
  // The largest value a process id can hold on any supported platform.
  pid: z.number().int().positive().max(2_147_483_647).optional(),
  unit: z.string().min(1).max(128).optional(),
  host: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "Hostname the work runs on. Omit it for the target server's own host.",
    ),
});

const hasControlCharacter = (text: string) =>
  [...text].some((char) => char.charCodeAt(0) < 32 || char === "\x7f");
/** Two letters or more, so a Windows drive is not taken for a scheme. */
const urlScheme = (path: string) =>
  /^\s*([a-z][a-z0-9+.-]+):/i.exec(path)?.[1]?.toLowerCase();

const inspectSchema = z
  .strictObject({
    label: z.string().min(1).max(64),
    kind: z.enum(["log", "json", "file", "url"]),
    path: z
      .string()
      .min(1)
      .max(512)
      .refine(
        (path) => !hasControlCharacter(path),
        "Control characters are not allowed in an inspect path",
      )
      .describe(
        "Path on the host doing the work, or an http(s) URL. Any other URL scheme is refused.",
      ),
  })
  .refine(({ kind, path }) => {
    const scheme = urlScheme(path);
    if (scheme === undefined) return kind !== "url";
    return (scheme === "http" || scheme === "https") && URL.canParse(path);
  }, "An inspect path must be a file path or an http(s) URL");

const label = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .describe("Short name shown for the wait.");
const optionalFields = {
  summary: z
    .string()
    .max(500)
    .optional()
    .describe("One line for a person: what the session is waiting for."),
  expectedAt: requestTime
    .optional()
    .describe(
      "When the notification should arrive, as RFC 3339 with an offset or Z. A pending wait past it reports overdue=true.",
    ),
  expiresAt: requestTime
    .optional()
    .describe(
      "When to give up, as RFC 3339 with an offset or Z. Defaults to 24 hours after creation and is lowered to 30 days after it. A past time returns 400.",
    ),
  resources: z
    .array(z.string().min(1).max(64))
    .max(16)
    .optional()
    .describe('What the work holds, for example ["gpu0:24G"].'),
  liveness: livenessSchema.optional(),
  inspect: z
    .array(inspectSchema)
    .max(8)
    .optional()
    .describe("What a person may open to look at the work."),
  keepAlive: z
    .boolean()
    .optional()
    .describe(
      "true keeps the session's idle provider process from being stopped while this wait is pending, so it can still receive input. It ends when the wait settles or expires. Default false.",
    ),
};
const createShape = {
  waitId: waitIdSchema
    .optional()
    .describe(
      "Your id for the work, unique within the session. Omit it for a generated UUID. An id that is still pending is updated in place.",
    ),
  source: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe("What runs the work, for example agentctl, peer-rpc or spot."),
  label,
  ...optionalFields,
};
const updateShape = { label: label.optional(), ...optionalFields };
const resolveShape = {
  status: z
    .enum(["completed", "failed", "cancelled"])
    .default("completed")
    .describe("How the work ended."),
  outcome: z.string().max(500).optional().describe("One line on the result."),
};

const hasUpdate = (body: Record<string, unknown>) =>
  Object.keys(updateShape).some((key) => body[key] !== undefined);
const updateRequired = `Supply at least one of ${Object.keys(updateShape).join(", ")}`;

/** Request bodies; the retry key arrives in the Idempotency-Key header. */
const createWaitRequest = z.strictObject(createShape);
const updateWaitRequest = z
  .strictObject(updateShape)
  .refine(hasUpdate, updateRequired)
  .meta({ minProperties: 1 });
const resolveWaitRequest = z.strictObject(resolveShape);
/** The same bodies once the dispatcher has merged that key in as requestId. */
export const createWaitCommand = z.strictObject({
  ...createShape,
  requestId: requestIdSchema,
});
export const updateWaitCommand = z
  .strictObject({ ...updateShape, requestId: requestIdSchema })
  .refine(hasUpdate, updateRequired);
export const resolveWaitCommand = z.strictObject({
  ...resolveShape,
  requestId: requestIdSchema,
});

export const waitsQuery = z.strictObject({
  status: z
    .enum(["pending", "resolved", "all"])
    .optional()
    .describe(
      "pending (default), resolved for every settled status, or all with pending first.",
    ),
  limit: z
    .string()
    .regex(/^(?:[1-9]|[1-9][0-9]|100)$/)
    .optional()
    .describe("Maximum items returned: 1–100, default 50."),
  cursor: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,8})$/)
    .optional()
    .describe(
      "Offset returned as nextCursor by a previous page. Not a snapshot; concurrent changes can shift pages.",
    ),
});

/** What session detail carries for each of its nearest pending waits. */
export const waitSummarySchema = z.object({
  waitId: z.string(),
  source: z.string(),
  label: z.string(),
  summary: z.string().optional(),
  createdAt: time,
  expectedAt: time.optional(),
  expiresAt: time,
  overdue: z.boolean().describe("Pending past expectedAt."),
  keepAlive: z
    .boolean()
    .optional()
    .describe("Present and true while it can keep the idle process running."),
});
export type SessionWaitSummary = z.infer<typeof waitSummarySchema>;

export const pendingWaitCountSchema = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .describe(
    "Registered waits on external work that are still pending. Omitted for limited users and by older servers.",
  );

export const waitSchema = waitSummarySchema.extend({
  status: z
    .enum([
      "pending",
      "completed",
      "failed",
      "cancelled",
      "expired",
      "orphaned",
    ])
    .describe(
      "expired: nothing arrived by expiresAt. orphaned: the process named by liveness is gone. Both are set when the server next reads the wait.",
    ),
  outcome: z.string().optional(),
  updatedAt: time,
  resolvedAt: time.optional().describe("When it stopped being pending."),
  resolvedByInputId: z
    .string()
    .optional()
    .describe("The createInput receipt whose resolvesWaitIds named this wait."),
  resources: z.array(z.string()).optional(),
  liveness: livenessSchema.optional(),
  inspect: z
    .array(
      z.object({
        label: z.string(),
        kind: z.enum(["log", "json", "file", "url"]),
        path: z.string(),
      }),
    )
    .optional(),
});

export const waitOperations = [
  {
    id: "waits",
    path: "/servers/:serverId/sessions/:sessionId/waits",
    response: z.object({
      items: z.array(waitSchema).max(100),
      nextCursor: z
        .string()
        .nullable()
        .describe("Pass as cursor for the next page; null means no more."),
    }),
  },
  {
    id: "createWait",
    path: "/servers/:serverId/sessions/:sessionId/waits",
    method: "POST",
    request: createWaitRequest,
    response: waitSchema,
  },
  {
    id: "updateWait",
    path: "/servers/:serverId/sessions/:sessionId/waits/:waitId/update",
    method: "POST",
    request: updateWaitRequest,
    response: waitSchema,
  },
  {
    id: "resolveWait",
    path: "/servers/:serverId/sessions/:sessionId/waits/:waitId/resolve",
    method: "POST",
    request: resolveWaitRequest,
    response: waitSchema,
  },
] as const;
export type WaitOperation = (typeof waitOperations)[number]["id"];

const authority =
  "A launch credential may use this on its own bound session without a management grant; on another session it needs one. Peers need this operation and session.";
const retry =
  "Supply Idempotency-Key and repeat the identical request after a lost response.";

export const waitOperationDocumentation: Record<
  WaitOperation,
  { summary: string; description: string; example: string }
> = {
  waits: {
    summary: "List what a session is waiting for outside its provider",
    description:
      "List registered waits on external work such as jobs, cloud workers and peer calls. Pending waits come first by expectedAt, or expiresAt without one, then settled ones from the latest; the 100 latest settled waits are kept. A pending wait whose local liveness.pid is gone becomes orphaned. A launch credential reads its own bound session's waits; another session's need a management grant.",
    example: "/v0/servers/{serverId}/sessions/{sessionId}/waits?status=pending",
  },
  createWait: {
    summary: "Register a wait on external work",
    description: `Record that a session awaits a notification from work outside its provider process, so people and supervisors can see it. POST strict JSON {source,label,waitId?,summary?,expectedAt?,expiresAt?,resources?,liveness?,inspect?,keepAlive?}. It starts nothing and wakes nobody: the work must send its own createInput, naming the wait in resolvesWaitIds. By default the idle provider process may still be stopped while the wait is pending. A session that must stay able to receive input, such as the target of a schedule, sets keepAlive=true with an expiresAt; to go past 30 days, register a new wait. An older server refuses keepAlive with 400. Check capabilities.sessionWaits first. An id that is still pending is updated in place, keeping fields you omit; a settled one returns 409 wait_already_resolved. A session holds 64 pending waits, then 409 wait_limit_reached. ${authority} ${retry}`,
    example: "/v0/servers/{serverId}/sessions/{sessionId}/waits",
  },
  updateWait: {
    summary: "Change a pending wait",
    description: `POST strict JSON with at least one of label, summary, expectedAt, expiresAt, resources, liveness, inspect or keepAlive. Each replaces the stored value; omitted fields stay. An unknown id returns 404 wait_not_found and a settled one 409 wait_already_resolved. ${authority} ${retry}`,
    example:
      "/v0/servers/{serverId}/sessions/{sessionId}/waits/{waitId}/update",
  },
  resolveWait: {
    summary: "Settle a pending wait",
    description: `POST strict JSON {status?,outcome?}; status is completed (default), failed or cancelled. This sends the session nothing. To wake it and settle the wait together, use createInput with resolvesWaitIds. An unknown id returns 404 wait_not_found and a settled one 409 wait_already_resolved. ${authority} ${retry}`,
    example:
      "/v0/servers/{serverId}/sessions/{sessionId}/waits/{waitId}/resolve",
  },
};
