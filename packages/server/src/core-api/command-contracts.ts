import { relationshipGraphPageSchema } from "./relationship-graph-contracts.js";
import { z } from "zod";
import {
  MAX_SESSION_LABELS,
  SESSION_INBOX_VISIBILITIES,
  SESSION_LABEL_PATTERN,
} from "@yep-anywhere/shared";
import { attachmentIds } from "./attachment-contracts.js";
import {
  launchProvider,
  routerIdSchema,
  supportsAarRouting,
} from "./selection-contracts.js";
import {
  API_CLIENT_PATTERN,
  BOOT_INSTRUCTIONS_MAX_CHARACTERS,
} from "../sessions/session-boot-instructions.js";

export const requestIdSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/)
  .describe(
    "Caller-generated unique retry key. Reuse with the identical request after a lost response; a conflicting payload returns 409. Never generate a new key merely to retry an uncertain operation.",
  );
export const waitIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/)
  .refine(
    // The id is one encoded path parameter, and paths refuse these segments.
    (id) => !id.split("/").some((part) => ["", ".", ".."].includes(part)),
    "A wait id cannot hold an empty, . or .. segment between slashes",
  )
  .describe(
    "1–128 characters from A-Z a-z 0-9 . _ : @ / -, starting with a letter or digit. A segment between slashes cannot be empty, one dot or two dots.",
  );
const resolvesWaitIds = z
  .array(waitIdSchema)
  .min(1)
  .max(16)
  .optional()
  .describe(
    "Pending waits on this session to complete once the input is admitted. Unknown or settled ids are ignored. Requires the target's sessionWaits capability.",
  );
export const createSessionRequest = z
  .object({
    requestId: requestIdSchema,
    idleTimeoutSeconds: z
      .number()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER / 1000)
      .optional()
      .describe(
        "Override idle reaping for this session in seconds, including on resume. Zero stops as soon as safely idle. Defaults to the earlier of the server timeout and prompt cache expiry plus one minute.",
      ),
    projectId: z
      .string()
      .min(1)
      .max(4096)
      .describe(
        "Existing authorized project id from this server's projects collection. The server owns its path.",
      ),
    worktreePath: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Run in this existing linked Git worktree of the project instead of the project's own folder, including on resume. Absolute path on the target server; for a project below the repository root, the same subfolder in the worktree. The session stays listed under projectId. Create the worktree first. Any other path returns 400 invalid_request. Requires the target's createSessionWorktree capability.",
      ),
    provider: launchProvider.describe(
      "Enabled native provider. Only Claude, Codex and Antigravity support router fields; other providers always launch directly.",
    ),
    prompt: z
      .string()
      .max(100000)
      .describe(
        "Initial prompt, exact text. Empty text requires attachmentIds.",
      ),
    attachmentIds,
    model: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        "Omit to use the direct provider default or the inherited router binding's model. With routerPoolId or routerAccountId, supply a model id from that selection's catalog.",
      ),
    thinking: z
      .enum([
        "off",
        "auto",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
        "on:low",
        "on:medium",
        "on:high",
        "on:xhigh",
        "on:max",
      ])
      .optional()
      .describe(
        "Existing native thinking/effort selection; on:high is forced thinking with high effort.",
      ),
    permissionMode: z
      .enum(["default", "acceptEdits", "plan", "bypassPermissions", "auto"])
      .default("default")
      .describe("Native permission mode, explicit bypass only when requested."),
    serviceTier: z.string().min(1).max(128).optional(),
    routing: z
      .literal("direct")
      .optional()
      .describe(
        "Launch directly through the requested provider on the target server and skip caller routing inheritance. Cannot be combined with routerId, routerPoolId, routerAccountId, routerPolicy, routerClaudeAiConnectors, routerAllowCredits or routerSessionSize.",
      ),
    routerId: routerIdSchema
      .optional()
      .describe(
        "Router for an explicit pool or account; launch uses exactly this router. Omit it to use the only connected router, or the one connected router that offers routerPoolId (or a bare routerAccountId). Several matches fail with 409 asking for routerId.",
      ),
    routerPoolId: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        "AAR providers only. Pool id from selection; select afresh at launch. No automatic direct fallback.",
      ),
    routerAccountId: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        "AAR providers only. Explicit account, or manual account within routerPoolId.",
      ),
    routerPolicy: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe(
        "Router policy id from selection. Requires routerPoolId; manual requires routerAccountId.",
      ),
    routerClaudeAiConnectors: z
      .boolean()
      .optional()
      .describe(
        "Claude with an explicit router selection only: keep the server's claude.ai connectors. No effect while the server's agentSessionsWithoutMcp setting is on, its default.",
      ),
    routerAllowCredits: z
      .boolean()
      .optional()
      .describe(
        "Codex with routerPoolId only: let pool admission pick an account whose included usage is used up by spending its paid Codex credits (real money; selection reports accounts[].credits and creditsSelection). Accounts with included usage left are still preferred. Omitted or false refuses such accounts; when credits could continue, the receipt fails with failure.code credits_required. Applies to this creation only; never inherited.",
      ),
    routerSessionSize: z
      .enum(["small", "standard", "large"])
      .optional()
      .describe(
        "routerPoolId only: capacity hint for pool admission (small, standard or large expected work in the short usage window). The router prefers accounts whose remaining capacity fits the size; it never refuses an otherwise eligible account. Omitted keeps the pool policy's default ordering. Requires selection's sessionSizeSelection. Applies to this creation only; never inherited.",
      ),
    apiClient: z
      .string()
      .regex(API_CLIENT_PATTERN)
      .optional()
      .describe(
        "Name of the calling program, 1-64 of A-Z a-z 0-9 . _ - starting with a letter or digit. The session is listed in a sidebar section for this client. Caller-asserted, not authentication.",
      ),
    title: z
      .string()
      .max(1000)
      .optional()
      .describe(
        "Custom session title. Omitted or blank keeps the harness's own; Antigravity generates a good one.",
      ),
    labels: z
      .array(z.string())
      .max(256)
      .pipe(
        z
          .array(
            z
              .string()
              .trim()
              .toLowerCase()
              .refine(
                (label) => SESSION_LABEL_PATTERN.test(label),
                "Use 1–32 letters, digits, '.', '_' or '-', starting with a letter or digit",
              ),
          )
          .overwrite((labels) => [...new Set(labels)])
          .refine(
            (labels) => labels.length <= MAX_SESSION_LABELS,
            `Use at most ${MAX_SESSION_LABELS} unique labels`,
          ),
      )
      .meta({ maxItems: 256 })
      .optional()
      .describe(
        `Session labels. Trimmed and lowercased, then deduplicated in first-seen order. At most 256 input entries and ${MAX_SESSION_LABELS} unique labels, each 1–32 characters matching [a-z0-9][a-z0-9._-]*. Omit or send [] for no labels. Requires the target's sessionLabels capability.`,
      ),
    inboxVisibility: z
      .enum(SESSION_INBOX_VISIBILITIES)
      .optional()
      .describe(
        "Inbox visibility. The default setting allows every usual tier. active-only allows Needs Attention and Active. attention-only allows Needs Attention. Requires the target's sessionLabels capability.",
      ),
    bootInstructions: z
      .union([
        z
          .object({
            text: z.string().max(BOOT_INSTRUCTIONS_MAX_CHARACTERS),
          })
          .strict(),
        z
          .object({
            path: z.string().min(2).max(4096).startsWith("/"),
          })
          .strict(),
      ])
      .nullable()
      .optional()
      .describe(
        'Replaces the operator\'s user-level instructions (~/.claude/CLAUDE.md, $CODEX_HOME/AGENTS.md) and user skills; project instructions still load. Omit or null for no change, {"text":""} for none, {"text":"..."} for these, or {"path":"/abs"} for a server file reread at every launch (local callers only). Fixed for the session, including resumes and forks.',
      ),
  })
  .strict()
  .refine(
    ({ prompt, attachmentIds }) =>
      Boolean(prompt.trim() || attachmentIds?.length),
    "Initial prompt or attachments required",
  )
  .superRefine((body, context) => {
    if (body.routing !== "direct" && supportsAarRouting(body.provider)) return;
    const hasRouterFields = [
      body.routerId,
      body.routerPoolId,
      body.routerAccountId,
      body.routerPolicy,
      body.routerClaudeAiConnectors,
      body.routerAllowCredits,
      body.routerSessionSize,
    ].some((value) => value !== undefined);
    if (hasRouterFields) {
      context.addIssue({
        code: "custom",
        message:
          body.routing === "direct"
            ? "Direct routing cannot be combined with router fields"
            : "Router fields require an AAR provider",
      });
    }
  })
  .refine(
    (body) =>
      body.routerId === undefined ||
      !!(body.routerPoolId || body.routerAccountId),
    "routerId requires routerPoolId or routerAccountId",
  )
  .refine(
    (body) => !body.routerPolicy || !!body.routerPoolId,
    "routerPolicy requires routerPoolId",
  )
  .refine(
    (body) => body.routerSessionSize === undefined || !!body.routerPoolId,
    "routerSessionSize requires routerPoolId",
  )
  .refine(
    (body) =>
      body.provider !== "antigravity" ||
      (body.serviceTier === undefined && body.permissionMode !== "plan"),
    "Antigravity uses native model IDs without service tiers, with /plan as a session command",
  )
  .refine(
    (body) => body.routerPolicy !== "manual" || !!body.routerAccountId,
    "manual policy requires routerAccountId",
  )
  .refine(
    (body) =>
      body.routerClaudeAiConnectors === undefined ||
      (body.provider === "claude" &&
        !!(body.routerPoolId || body.routerAccountId)),
    "Claude connectors require an explicit Claude router selection",
  )
  .refine(
    (body) =>
      body.routerAllowCredits === undefined ||
      (body.provider === "codex" && !!body.routerPoolId),
    "routerAllowCredits requires a Codex routerPoolId",
  );
/** As sent; the server fills in what a launch can leave out. */
export const createSessionBody = z
  .strictObject(createSessionRequest.shape)
  .omit({ requestId: true })
  .extend({
    provider: createSessionRequest.shape.provider
      .optional()
      .describe(
        "Enabled native provider. Omit it to have the model name choose one, or to use the saved defaults. Only Claude, Codex and Antigravity support router fields; other providers always launch directly.",
      ),
    // No default here: leaving it out differs from asking for "default".
    permissionMode: createSessionRequest.shape.permissionMode
      .unwrap()
      .optional()
      .describe(
        "Native permission mode. Omitted, a launch that names a provider or model uses default; otherwise the saved defaults decide.",
      ),
    model: createSessionRequest.shape.model.describe(
      "Model id, or a short name such as opus or sol: first one saved in Settings, then the newest matching model of the vendor's own harness. Omit to use the direct provider default or the inherited router binding's model; a boss session gets its saved default. With routerPoolId or routerAccountId, supply a model id from that selection's catalog.",
    ),
  });
export const sentCreateSessionRequest = createSessionBody.extend({
  requestId: requestIdSchema,
});
const resumeFields = z.strictObject({
  prompt: z.string().max(100000),
  attachmentIds,
});
function hasResumeInput({
  prompt,
  attachmentIds,
}: z.infer<typeof resumeFields>) {
  return Boolean(prompt.trim() || attachmentIds?.length);
}
export const resumeSessionBody = resumeFields.refine(
  hasResumeInput,
  "Resume prompt or attachments required",
);
export const resumeSessionRequest = resumeFields
  .extend({ requestId: requestIdSchema })
  .refine(hasResumeInput, "Resume prompt or attachments required");
export type ResumeSessionRequest = z.infer<typeof resumeSessionRequest>;

/** Longest delivery deadline a caller may ask for: one day. */
const MAX_STEER_AFTER_SECONDS = 86_400;

const promptInput = z
  .object({
    type: z.literal("prompt"),
    text: z
      .string()
      .max(100000)
      .describe(
        "Exact input text for the incumbent session, with file references appended when attached. Empty text requires attachmentIds. Claude Code runs a leading native slash command itself; Codex receives it as text. Queue compaction with type=compact so its receipt reports the outcome and later input waits for it.",
      ),
    attachmentIds,
    delivery: z
      .enum(["deferred", "patient", "steer"])
      .optional()
      .describe(
        "Default: steer (or deferred when steerAfterSeconds is set). steer: joins the active turn at its next safe point, without interrupting a running tool, where the provider supports steering; otherwise queues after it. Your own earlier queued input goes ahead of it, and it waits behind a compaction you queued or one due at the turn's end. deferred: YA's regular queue, delivered at the next turn boundary (use only when work should wait for the current turn to end). patient: waits until the turn and any background work holding the session (state background) have ended, then on Claude Code and Antigravity also for a short quiet interval; survives restart paused. A session with no active turn receives deferred and steer input at once, also while its background work runs.",
      ),
    steerAfterSeconds: z
      .number()
      .int()
      .min(1)
      .max(MAX_STEER_AFTER_SECONDS)
      .optional()
      .describe(
        "Delivery deadline for deferred or patient input. If a turn is still running this many seconds after acceptance, YA delivers the input as steer would, with your own earlier queued input ahead of it. An approval or question being waited on delays that until it is answered. No effect where the provider cannot steer: the input waits for the turn's end. Not valid with delivery=steer. Requires the target's inputDeliveryDeadline capability.",
      ),
    resolvesWaitIds,
  })
  .strict();
const compactInput = z
  .object({
    type: z.literal("compact"),
    instructions: z
      .string()
      .min(1)
      .max(10000)
      .refine((value) => value.trim().length > 0)
      .optional()
      .describe(
        "Optional focus instructions. Claude and Antigravity receive them after /compact; Codex's native compaction ignores them. Antigravity also acts on them as its next request once compacted (see afterCompaction).",
      ),
    afterCompaction: z
      .enum(["stop", "continue"])
      .default("stop")
      .describe(
        'What the harness does once compacted. stop: the session goes idle and later queued input follows. continue: the harness answers the instructions as a request in the same turn, which the receipt reports compacted as soon as the compaction lands, then runs as an ordinary turn that later input waits behind. Only harnesses whose providers descriptor reports compaction.continuesWithInstructions continue, and only with instructions; any other combination returns 409 compaction_continuation_unsupported, naming what to send. Antigravity with instructions therefore needs afterCompaction:"continue": put the continuation in instructions and queue no separate continuation prompt.',
      ),
    delivery: z
      .enum(["deferred", "patient"])
      .default("deferred")
      .describe(
        "When compaction starts, as for a prompt: deferred at the next turn boundary even while background tasks run, patient after verified idle. Later input waits until compaction succeeds; a failure holds it visibly until the compaction is cancelled.",
      ),
    resolvesWaitIds,
  })
  .strict();
/** Request body without the header-supplied retry key. */
export const inputBody = z.discriminatedUnion("type", [
  promptInput,
  compactInput,
]);
export const inputRequest = z
  .discriminatedUnion("type", [
    promptInput.extend({ requestId: requestIdSchema }),
    compactInput.extend({ requestId: requestIdSchema }),
  ])
  .refine(
    (input) =>
      input.type === "compact" ||
      Boolean(input.text.trim() || input.attachmentIds?.length),
    "Prompt text or attachments required",
  )
  .refine(
    (input) =>
      input.type === "compact" ||
      input.steerAfterSeconds === undefined ||
      input.delivery !== "steer",
    "steerAfterSeconds goes with delivery deferred or patient; steer is immediate",
  )
  .transform((input) => {
    if (input.type !== "prompt") return input;
    const delivery =
      input.delivery ??
      (input.steerAfterSeconds !== undefined ? "deferred" : "steer");
    return {
      type: input.type,
      text: input.text,
      ...(input.attachmentIds !== undefined
        ? { attachmentIds: input.attachmentIds }
        : {}),
      delivery,
      ...(input.steerAfterSeconds !== undefined
        ? { steerAfterSeconds: input.steerAfterSeconds }
        : {}),
      ...(input.resolvesWaitIds !== undefined
        ? { resolvesWaitIds: input.resolvesWaitIds }
        : {}),
      requestId: input.requestId,
    };
  });
export type InputRequest = z.infer<typeof inputRequest>;
const inputProgressSchema = z.object({
  type: z.enum(["prompt", "compact"]),
  delivery: z
    .enum(["deferred", "patient", "steer"])
    .describe("Requested delivery."),
  status: z
    .enum(["queued", "released", "cancelled", "paused"])
    .describe(
      "queued: held in YA's queue. released: handed to the provider. cancelled: removed before delivery. paused: preserved across a server restart; inspect inputs.",
    ),
  compaction: z
    .enum(["pending", "compacting", "compacted", "failed", "unconfirmed"])
    .optional()
    .describe("Compact inputs only."),
  afterCompaction: z
    .enum(["stop", "continue"])
    .optional()
    .describe(
      "Compact inputs only: the requested behavior after compaction. With continue, a model turn on the instructions follows compacted.",
    ),
});
type InputProgress = z.infer<typeof inputProgressSchema>;
export type CreateSessionRequest = z.infer<typeof createSessionRequest>;
const creatorSchema = z.object({
  serverId: z
    .string()
    .describe(
      "Authenticated originating server. Local calls originate on this profile; peer identity is not accepted from JSON/headers.",
    ),
  sessionId: z
    .string()
    .nullable()
    .describe(
      "Trusted owning launch session; null for ordinary operator HTTP calls.",
    ),
  launchId: z.string().nullable(),
  principal: z.object({ kind: z.enum(["superuser", "peer"]) }),
  authentication: z
    .object({
      credentialId: z.string(),
      generation: z.number().int().positive().optional(),
      sessionAttribution: z.literal("source-attested"),
    })
    .optional()
    .describe(
      "Immediate peer proof and explicitly source-attested session identity.",
    ),
});
export type ApiCreator = z.infer<typeof creatorSchema>;
export const receiptSchema = z.object({
  id: z.string(),
  requestId: requestIdSchema,
  kind: z
    .enum([
      "createSession",
      "resumeSession",
      "input",
      "cancelInput",
      "respond",
      "cancel",
      "stop",
      "switchRouterAccount",
      "prompt",
    ])
    .describe(
      "prompt appears only on receipts recorded before the inputs API replaced it.",
    ),
  state: z
    .enum(["dispatching", "queued", "accepted", "failed", "uncertain"])
    .describe(
      "Admission evidence, not successful response completion. Uncertain operations are never automatically resubmitted.",
    ),
  projectId: z.string(),
  sessionId: z.string().nullable(),
  requestedSessionId: z
    .string()
    .optional()
    .describe(
      "On message command responses, the exact submitted target path. sessionId is the target's canonical identity and may differ after remapping. This field is response correlation, not a new persisted receipt scope.",
    ),
  queueId: z.string().optional(),
  creator: creatorSchema,
  destinationServerId: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  delivery: z
    .enum(["unknown", "consumed", "uncertain", "cancelled"])
    .describe(
      "unknown awaits evidence; uncertain means the owner lost delivery proof. consumed means the native provider consumed the input (for compaction, that it compacted), not provider acknowledgement or successful completion. cancelled means removed from YA's queue before delivery.",
    ),
  completion: z
    .enum(["unknown", "compacted", "failed", "unconfirmed"])
    .describe(
      "Prompts stay unknown: no completion claim is inferred from idle activity or unrelated replies, so follow the conversation. Compact inputs report the observed compaction outcome; unconfirmed means no outcome after 180 seconds.",
    ),
  launch: z
    .object({
      provider: z.string(),
      model: z.string().optional(),
      thinking: z.string().optional(),
      permissionMode: z.string(),
    })
    .optional()
    .describe(
      "On createSession, the request after names and defaults were filled in, before the harness starts. No model means the harness's or the inherited router binding's own.",
    ),
  input: inputProgressSchema
    .optional()
    .describe("Queue progress for input receipts."),
  result: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Operation-specific outcome. An accepted switchRouterAccount reports {routerBinding}, the public account pin or null for Direct.",
    ),
  failure: z.object({ code: z.string(), message: z.string() }).optional(),
});
export type ApiReceipt = z.infer<typeof receiptSchema>;
/** Receipt changes the input owner reports; SessionCommands applies them. */
export type InputReceiptPatch = Partial<
  Pick<ApiReceipt, "delivery" | "completion" | "failure" | "sessionId">
> & { input?: Partial<InputProgress> };
export const receiptBindingSchema = receiptSchema
  .pick({
    id: true,
    requestId: true,
    kind: true,
    projectId: true,
    sessionId: true,
    creator: true,
    destinationServerId: true,
  })
  .extend({ kind: z.string().min(1).max(128) });
export type ReceiptBinding = z.infer<typeof receiptBindingSchema>;
export const outboundSchema = z.object({
  id: z.string(),
  sourceServerId: z.string(),
  sourceSessionId: z.string().nullable(),
  attestedSessionId: z
    .string()
    .nullable()
    .describe(
      "Original source attribution retained on retries across local canonical ID remaps.",
    ),
  sourceLaunchId: z.string().nullable(),
  destinationServerId: z.string(),
  destinationSessionId: z
    .string()
    .nullable()
    .default(null)
    .describe(
      "Last positively observed canonical session on the destination. Receipt observation fills pending creation bindings without another mutation.",
    ),
  operation: z.string().min(1).max(128),
  resource: z.string(),
  requestId: requestIdSchema,
  state: z.enum(["uncertain", "confirmed"]),
  createdAt: z.string(),
  receipt: receiptBindingSchema.nullable(),
});
export type ApiOutbound = z.infer<typeof outboundSchema>;
export const relationshipsSchema = z.object({
  sessionId: z.string(),
  creation: receiptSchema
    .nullable()
    .describe(
      "First recorded v0 creation receipt; null does not establish a human origin for older sessions.",
    ),
  initiated: z.array(receiptSchema).max(100),
  nextCursor: z.string().nullable(),
  related: relationshipGraphPageSchema
    .optional()
    .describe(
      "Separately paged local structural relationships. Operator only; absence means unsupported, never known empty. relatedCursor/relatedLimit do not affect receipt pagination.",
    ),
  outbound: z
    .object({
      items: z.array(outboundSchema).max(100),
      nextCursor: z.string().nullable(),
    })
    .optional()
    .describe(
      "Separately paged source ledger. An uncertain record may have been accepted remotely.",
    ),
});
