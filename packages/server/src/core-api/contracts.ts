import {
  inboxSchema,
  inboxFollowSchema,
  inboxFollowQuery,
} from "./inbox-contracts.js";
import { switchRouterAccountBody } from "./router-account-switch-contracts.js";
import {
  controlRequest,
  respondRequest,
  pendingRequestsSchema,
} from "./session-control-contracts.js";
import {
  selectionQueryFields,
  selectionSchema,
  sessionInspectionSchema,
} from "./selection-contracts.js";
import { providerUsageSchema, usageQueryFields } from "./provider-usage.js";
import { receiptFollowQuery, receiptFollowSchema } from "./receipt-follow.js";
import { sessionFollowQuery } from "./session-follow-contracts.js";
import { relatedQuery } from "./relationship-graph-contracts.js";
import {
  createSessionBody,
  inputBody,
  resumeSessionBody,
  receiptSchema,
  relationshipsSchema,
} from "./command-contracts.js";
import {
  attachmentUploadBody,
  attachmentUploadOffset,
  attachmentUploadProgress,
} from "./attachment-contracts.js";
import { pendingInputsSchema } from "./input-contracts.js";
import {
  scheduleHelpSection,
  scheduleOperationDocumentation,
  scheduleOperationQueries,
  scheduleOperations,
} from "./schedule-contracts.js";
import { z } from "zod";
import { SESSION_INBOX_VISIBILITIES } from "@yep-anywhere/shared";
import { backingStoreSchema } from "./backing-store.js";
import {
  conversationQuery,
  conversationSchema,
  followQuery,
  followSchema,
} from "./conversation.js";
import { sessionScopeSchema } from "./session-scope.js";
import {
  sessionLabel,
  updateSessionMetadataBody,
} from "./session-metadata-contracts.js";

export const API_REVISION = "2026-12-26.2";
const paginationQuery = z.object({
  cursor: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,8})$/)
    .optional()
    .describe(
      "Offset returned as nextCursor by a previous page. Not a snapshot; concurrent changes can shift pages.",
    ),
  limit: z
    .string()
    .regex(/^(?:[1-9]|[1-9][0-9]|100)$/)
    .optional()
    .describe(
      "Maximum items returned: 1–100, default 50. Access filtering precedes pagination.",
    ),
});
export const pageQuery = paginationQuery.extend({
  projectId: z
    .string()
    .min(1)
    .max(4096)
    .optional()
    .describe(
      "Exact project id from the target server's projects collection. Supported only on session lists.",
    ),
  label: sessionLabel
    .optional()
    .describe(
      "Exact session label after trimming and lowercasing. Requires capabilities.sessionLabelFilter === true. Use 1–32 letters, digits, '.', '_' or '-', starting with a letter or digit. Supported only on session lists.",
    ),
  boss: z
    .literal("caller")
    .optional()
    .describe(
      "Only the sessions under the calling project boss, from every project. Requires capabilities.sessionBossFilter === true and the boss's own launch credential; others get 403 forbidden. Supported only on session lists.",
    ),
});
export type PageQuery = z.infer<typeof pageQuery>;
const principalSchema = z.object({
  kind: z
    .enum(["superuser", "limited", "peer"])
    .describe(
      "Resolved acting principal, not inferred from caller-supplied session ids.",
    ),
  username: z
    .string()
    .optional()
    .describe("Local limited-user name; absent for the operator."),
  serverId: z
    .string()
    .optional()
    .describe("Authenticated immediate peer, when present."),
});
/** Nonsecret display facts. Unknown fields are stripped at every source seam. */
export const serverMetadataSchema = z.object({
  label: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "Friendly alias saved on this access server; never a routing id or authentication proof.",
    ),
  hostname: z
    .string()
    .min(1)
    .max(253)
    .optional()
    .describe(
      "Reported hostname. Peer listings use last recorded facts; absent means unknown.",
    ),
  os: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "Reported OS platform, for example darwin, linux or win32. Informational, not a capability guarantee.",
    ),
  architecture: z
    .string()
    .min(1)
    .max(32)
    .optional()
    .describe("Reported machine architecture, for example arm64 or x64."),
  icon: z
    .string()
    .min(1)
    .max(32)
    .optional()
    .describe("Reported host icon for display."),
});
export type ApiServerMetadata = z.infer<typeof serverMetadataSchema>;
export const serverSchema = z
  .object({
    id: z
      .string()
      .describe(
        "Persistent public profile UUID; independent of relay username and relay installId.",
      ),
    local: z
      .boolean()
      .describe(
        "Whether this is the access server, rather than a configured peer.",
      ),
  })
  .extend(serverMetadataSchema.shape);
export type ApiServer = z.infer<typeof serverSchema>;
const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z
    .string()
    .describe(
      "Project directory on the owning server, not the caller's filesystem.",
    ),
});
const providerSchema = z.object({
  id: z.string(),
  name: z.string(),
  supportsSteering: z
    .boolean()
    .describe(
      "Harness capability. createInput delivery=steer joins an active turn only when true; otherwise it queues after the turn.",
    ),
  compaction: z
    .object({
      supported: z.boolean(),
      honorsInstructions: z.boolean(),
      continuesWithInstructions: z
        .boolean()
        .optional()
        .describe(
          'True when the harness answers compaction instructions with a model turn after compacting (Antigravity): createInput type=compact with instructions then needs afterCompaction:"continue". False harnesses stop after compacting. Absent from older targets.',
        ),
    })
    .optional()
    .describe(
      "Queued compaction through createInput type=compact. A running session must also advertise compaction. Absent from older targets.",
    ),
  supportsPermissionMode: z
    .boolean()
    .describe(
      "Harness capability; does not grant permission or imply an implemented v0 configuration operation.",
    ),
});
export const sessionSchema = z.object({
  id: z
    .string()
    .describe(
      "Canonical YA session id. Provider-native resume handles are not separate API session ids.",
    ),
  projectId: z.string().describe("Project id in this server's catalog."),
  worktreePath: z
    .string()
    .optional()
    .describe(
      "Folder the session runs in, when that is a linked Git worktree of its project. Kept after the worktree is removed. Omitted otherwise, while initial creation reports launching, and by older servers.",
    ),
  provider: z.string(),
  title: z.string().nullable(),
  hasCustomTitle: z
    .boolean()
    .optional()
    .describe(
      "True when the title was chosen: set by a user, an agent or YA's title generator, or generated by Antigravity itself. False when it can be only the start of the first prompt. Omitted while launching and by older servers.",
    ),
  updatedAt: z
    .string()
    .describe(
      "Timestamp used for descending chronological ordering, then session id.",
    ),
  createdByUser: z.string().optional(),
  apiClient: z
    .string()
    .optional()
    .describe("The apiClient named when this session was created, if any."),
  labels: z
    .array(z.string())
    .optional()
    .describe("Canonical session labels. Omitted when there are no labels."),
  inboxVisibility: z
    .enum(SESSION_INBOX_VISIBILITIES)
    .optional()
    .describe(
      "Session Inbox visibility override. Omitted when using default visibility. active-only allows Needs Attention and Active. attention-only allows Needs Attention.",
    ),
  state: z
    .string()
    .describe(
      "Observed session state. A reserved v0 creation may report launching in session detail. Other examples include idle, in-turn, waiting-input, background (the turn ended while Antigravity background work or a Codex subagent still runs), compacting (a YA-queued compaction is running) and not-running. Use the conversation to verify a turn has completed.",
    ),
});
export type ApiProject = z.infer<typeof projectSchema>;
export type ApiProvider = z.infer<typeof providerSchema>;
export const sessionDetailSchema = sessionSchema.extend({
  // Optional so existing configured peers can still return their older summary.
  settings: sessionInspectionSchema.shape.settings.optional(),
  routing: sessionInspectionSchema.shape.routing.optional(),
  queuedInputs: sessionInspectionSchema.shape.queuedInputs,
  asyncQuestions: z
    .object({
      questions: z.array(
        z.object({
          messageId: z.string(),
          index: z
            .number()
            .int()
            .describe("The question's place within its message."),
          title: z.string(),
          age: z.number().int().describe("User turns since the question."),
          askedAt: z.string().optional(),
          mode: z
            .enum(["async", "blocking"])
            .optional()
            .describe(
              "blocking when the agent stopped for the answer; absent means async.",
            ),
        }),
      ),
      omitted: z
        .boolean()
        .describe("Older questions may exist beyond what was read."),
      latestDone: z
        .object({
          scope: z.enum(["all", "step"]),
          summary: z.string(),
          messageId: z.string(),
          age: z.number().int().describe("User turns since the done block."),
          doneAt: z.string().optional(),
        })
        .optional()
        .describe(
          "Latest formal [YA-DONE] completion block near the end of the session.",
        ),
    })
    .optional()
    .describe(
      "Unanswered questions in the session's recent text. Omitted when unknown, as for providers YA does not read them from.",
    ),
  backingStore: backingStoreSchema
    .optional()
    .describe(
      "Native backing resource on this session's owning server. Paths are not download URLs or proof of local filesystem access; history may require ancestors or sidecars.",
    ),
});
const sessionFollowSchema = z.object({
  cursor: z.string().regex(/^s1\.[a-f0-9]{64}$/),
  changed: z.boolean(),
  session: sessionDetailSchema
    .nullable()
    .describe(
      "Null on an unchanged bounded wait; retain your previous session detail and cursor. A changed result replaces the full session detail.",
    ),
});
export type ApiSessionDetail = z.infer<typeof sessionDetailSchema>;
export type ApiSession = z.infer<typeof sessionSchema>;
const catalogSchema = z.object({
  complete: z
    .boolean()
    .describe(
      "False means an absent item is not yet evidence that it does not exist.",
    ),
  refreshing: z
    .boolean()
    .describe(
      "An existing catalog owner is refreshing observations; requests do not start a new scanner.",
    ),
});
export type CatalogState = z.infer<typeof catalogSchema>;
const page = <Item extends z.ZodType>(item: Item) =>
  z.object({
    items: z.array(item),
    nextCursor: z
      .string()
      .nullable()
      .describe(
        "Pass as cursor for the next page; null means no more items in this observation.",
      ),
    catalog: catalogSchema.optional(),
  });
const errorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
const capabilitiesSchema = z.object({
  revision: z
    .string()
    .min(1)
    .max(64)
    .describe(
      "The receiving server’s API build revision. Compatible peers may report an older revision; validate the operation response rather than assuming identical builds.",
    ),
  stability: z.literal("unstable"),
  operations: z.array(z.string()),
  peerRouting: z.boolean(),
  peerAuthentication: z.literal("refresh-v1").optional(),
  sessionLabels: z
    .literal(true)
    .optional()
    .describe(
      "Supports labels and inboxVisibility on session creation and reads.",
    ),
  sessionLabelFilter: z
    .boolean()
    .optional()
    .describe("Require true before passing the label query to sessions."),
  createSessionWorktree: z
    .boolean()
    .optional()
    .describe("Require true before sending worktreePath to createSession."),
  sessionBossFilter: z
    .boolean()
    .optional()
    .describe("Require true before passing boss=caller to sessions."),
});
export const accessSchema = z.object({
  principal: principalSchema,
  scope: z.enum(["all-projects", "project-grants"]),
  operations: z.array(z.string()),
});
export const launchContextSchema = z.object({
  peerGrantId: z
    .string()
    .uuid()
    .optional()
    .describe(
      "Immutable source peer grant generation; disabling and re-enabling peer use never revives an older generation.",
    ),
  peerAccess: z
    .literal(true)
    .optional()
    .describe(
      "Separately issued peer-routing authority. Absent on existing local leases; management alone does not grant remote access.",
    ),
  management: z
    .literal(true)
    .optional()
    .describe(
      "Explicit session-command authority issued for this launch. Absent means read-only, even after the operator enables management.",
    ),
  id: z
    .string()
    .nullable()
    .describe(
      "Canonical owning YA session id, or null until its owner binds it.",
    ),
  launchId: z
    .string()
    .describe(
      "Provider-owner launch lease; inherited child environments identify this same launch.",
    ),
});
export type ApiLaunchContext = z.infer<typeof launchContextSchema>;
export const API_LAUNCH_VARIABLE = "yaApiLaunch";
export const API_SIGNAL_VARIABLE = "yaApiSignal";
export const API_OWNER_VARIABLE = "yaApiOwnerAuthenticated";
export const operations = [
  {
    id: "describe",
    path: "",
    response: z.object({
      serverId: z.string(),
      revision: z.literal(API_REVISION),
      stability: z.literal("unstable"),
      schema: z.literal("/v0/schema"),
      help: z.literal("/v0/help"),
      me: z.literal("/v0/me"),
      servers: z.literal("/v0/servers"),
    }),
  },
  { id: "help", path: "/help", response: z.string() },
  {
    id: "schema",
    path: "/schema",
    response: z.record(z.string(), z.unknown()),
  },
  {
    id: "me",
    path: "/me",
    response: z.object({
      principal: principalSchema,
      session: launchContextSchema.nullable(),
      server: serverSchema,
      observedAt: z.string(),
      links: z.object({
        help: z.literal("/v0/help"),
        schema: z.literal("/v0/schema"),
        access: z.string(),
        session: z.string().nullable(),
      }),
    }),
  },
  { id: "servers", path: "/servers", response: page(serverSchema) },
  { id: "server", path: "/servers/:serverId", response: serverSchema },
  { id: "access", path: "/servers/:serverId/access", response: accessSchema },
  {
    id: "capabilities",
    path: "/servers/:serverId/capabilities",
    response: capabilitiesSchema,
  },
  {
    id: "projects",
    path: "/servers/:serverId/projects",
    response: page(projectSchema),
    paginated: true,
  },
  {
    id: "uploadAttachment",
    path: "/servers/:serverId/projects/:projectId/attachments",
    method: "POST",
    request: attachmentUploadBody,
    response: attachmentUploadProgress,
  },
  {
    id: "providers",
    path: "/servers/:serverId/providers",
    response: page(providerSchema),
    paginated: true,
  },
  {
    id: "selection",
    path: "/servers/:serverId/selection",
    response: selectionSchema,
  },
  {
    id: "providerUsage",
    path: "/servers/:serverId/provider-usage",
    response: providerUsageSchema,
  },
  { id: "inbox", path: "/servers/:serverId/inbox", response: inboxSchema },
  {
    id: "followInbox",
    path: "/servers/:serverId/inbox/follow",
    response: inboxFollowSchema,
  },
  {
    id: "sessions",
    path: "/servers/:serverId/sessions",
    response: page(sessionSchema),
    paginated: true,
  },
  {
    id: "session",
    path: "/servers/:serverId/sessions/:sessionId",
    response: sessionDetailSchema,
  },
  {
    id: "updateSessionMetadata",
    path: "/servers/:serverId/sessions/:sessionId/metadata",
    method: "POST",
    request: updateSessionMetadataBody,
    response: sessionDetailSchema,
  },
  {
    id: "followSession",
    path: "/servers/:serverId/sessions/:sessionId/follow",
    response: sessionFollowSchema,
  },
  {
    id: "conversation",
    path: "/servers/:serverId/sessions/:sessionId/conversation",
    response: conversationSchema,
  },
  {
    id: "followConversation",
    path: "/servers/:serverId/sessions/:sessionId/conversation/follow",
    response: followSchema,
  },
  {
    id: "sessionScope",
    path: "/servers/:serverId/sessions/:sessionId/scope",
    response: sessionScopeSchema,
  },
  {
    id: "createSession",
    path: "/servers/:serverId/sessions",
    method: "POST",
    request: createSessionBody,
    response: receiptSchema,
  },
  {
    id: "receipt",
    path: "/servers/:serverId/receipts/:receiptId",
    response: receiptSchema,
  },
  {
    id: "relationships",
    path: "/servers/:serverId/sessions/:sessionId/relationships",
    response: relationshipsSchema,
    paginated: true,
  },
  {
    id: "createInput",
    path: "/servers/:serverId/sessions/:sessionId/inputs",
    method: "POST",
    request: inputBody,
    response: receiptSchema,
  },
  {
    id: "inputs",
    path: "/servers/:serverId/sessions/:sessionId/inputs",
    response: pendingInputsSchema,
  },
  {
    id: "cancelInput",
    path: "/servers/:serverId/sessions/:sessionId/inputs/:inputId/cancel",
    method: "POST",
    request: controlRequest.omit({ requestId: true }),
    response: receiptSchema,
  },
  {
    id: "followReceipt",
    path: "/servers/:serverId/receipts/:receiptId/follow",
    response: receiptFollowSchema,
  },
  { id: "targetHelp", path: "/servers/:serverId/help", response: z.string() },
  {
    id: "targetSchema",
    path: "/servers/:serverId/schema",
    response: z.record(z.string(), z.unknown()),
  },
  {
    id: "requests",
    path: "/servers/:serverId/sessions/:sessionId/requests",
    response: pendingRequestsSchema,
  },
  {
    id: "respond",
    path: "/servers/:serverId/sessions/:sessionId/requests/:requestId/response",
    method: "POST",
    request: respondRequest.omit({ requestId: true }),
    response: receiptSchema,
  },
  {
    id: "cancel",
    path: "/servers/:serverId/sessions/:sessionId/cancel",
    method: "POST",
    request: controlRequest.omit({ requestId: true }),
    response: receiptSchema,
  },
  {
    id: "stop",
    path: "/servers/:serverId/sessions/:sessionId/stop",
    method: "POST",
    request: controlRequest.omit({ requestId: true }),
    response: receiptSchema,
  },
  {
    id: "switchRouterAccount",
    path: "/servers/:serverId/sessions/:sessionId/router-account",
    method: "POST",
    request: switchRouterAccountBody,
    response: receiptSchema,
  },
  {
    id: "resumeSession",
    path: "/servers/:serverId/sessions/:sessionId/resume",
    method: "POST",
    request: resumeSessionBody,
    response: receiptSchema,
  },
  ...scheduleOperations,
] as const;
export type Operation = (typeof operations)[number]["id"];
export const operationIds = operations.map((operation) => operation.id);
export function operationMethod(
  operation: (typeof operations)[number],
): "GET" | "POST" {
  return "method" in operation ? operation.method : "GET";
}
export const readOperationIds = operations
  .filter((operation) => operationMethod(operation) === "GET")
  .map((operation) => operation.id);

/** Human semantics and executable request examples share the wire contract. */
export const operationDocumentation: Record<
  Operation,
  { summary: string; description: string; example: string }
> = {
  targetHelp: {
    summary: "Read this target's API guide",
    description:
      "Read the selected target's Markdown help. Use operation to select one target operation. Access and target builds may implement different APIs.",
    example: "/v0/servers/{serverId}/help",
  },
  targetSchema: {
    summary: "Read this target's API schema",
    description:
      "Read the selected target's schema, optionally selecting one operation. The access server forwards without validating operation shapes.",
    example: "/v0/servers/{serverId}/schema",
  },
  requests: {
    summary: "Inspect pending approval or question",
    description:
      "Read pending input with stable id, kind, description and canRespond. Questions are visible but cannot be answered through v0.",
    example: "/v0/servers/{serverId}/sessions/{sessionId}/requests",
  },
  respond: {
    summary: "Answer a pending permission request",
    description:
      'Requires management authority. POST {response:"approve"|"deny"} with Idempotency-Key. Uses the same native approval and audit path as the UI. A new answer to a resolved request returns request_not_pending. Questions cannot be answered. Retry the identical command/key to recover its receipt.',
    example:
      "/v0/servers/{serverId}/sessions/{sessionId}/requests/{requestId}/response",
  },
  cancel: {
    summary: "Interrupt the incumbent session",
    description:
      "Requires management authority. POST {} with Idempotency-Key. Uses YA interruption, including existing queue handling and possible hard-abort fallback. Receipt result reports interrupted/supported/aborted. No automatic resume. Identical retries never act on later work.",
    example: "/v0/servers/{serverId}/sessions/{sessionId}/cancel",
  },
  stop: {
    summary: "Stop the incumbent provider process",
    description:
      "Requires management authority. POST {} with Idempotency-Key. Uses verified YA shutdown; session metadata stays readable. Identical retries never stop a later resumed process. Inspect receipt state/result/failure rather than assuming success from admission.",
    example: "/v0/servers/{serverId}/sessions/{sessionId}/stop",
  },
  resumeSession: {
    summary: "Resume a stopped session with a prompt",
    description:
      "Requires management authority. Peers need resumeSession and session grants with server-account execution acknowledgement. POST strict JSON {prompt,attachmentIds?} with Idempotency-Key. Blank text requires completed project-scoped attachments. Uses the saved provider, settings, sandbox and current router pin. Live or queued sessions return 409 session_already_running. Returns a 202 receipt for a stopped session. Repeat the identical key and body to recover its receipt even after the session starts. A changed payload with the same key returns 409 request_id_conflict. Follow the receipt for launch and consumption and the conversation for the reply.",
    example: "/v0/servers/{serverId}/sessions/{sessionId}/resume",
  },
  updateSessionMetadata: {
    summary: "Set or clear session metadata",
    description:
      'Requires management authority, and for peers both updateSessionMetadata and session grants plus project access. POST strict JSON with at least one of title, labels, inboxVisibility or boss and an Idempotency-Key. boss is only for a project\'s boss session using its own launch credential: "caller" puts the session under it and null takes it out; anyone else gets 403 forbidden, and a session that is itself a boss or under another one gives 409 session_boss_conflict. Omitted fields stay as they are. Null clears a field. Blank titles, [] labels, and default visibility also clear their overrides. Returns 202 with updated session detail after saving. Retry the same key and body for the original detail while the target process retains the key. The target compares body field values before normalization. A different body or session under the same key returns 409 request_id_conflict. A launching session returns 409 session_not_ready. A catalog miss returns 404 session_not_found or 503 catalog_not_ready. An unavailable metadata writer or controller returns 503 controller_unavailable.',
    example: "/v0/servers/{serverId}/sessions/{sessionId}/metadata",
  },
  switchRouterAccount: {
    summary: "Switch an existing session's router account",
    description:
      "Requires management authority and, for peers, both switchRouterAccount and session grants. POST strict JSON {routerId?,routerPoolId,routerAccountId} or {direct:true} with Idempotency-Key. Works on established running or stopped sessions. It stops a running provider, which can interrupt active work. The next resume uses the new pin. Claude and Codex can switch to Direct. Routed Antigravity can switch between router accounts only. Preflight returns 400 invalid_request for invalid input, 403 forbidden for missing authority, 404 session_not_found for a missing session or saved metadata, 409 session_not_ready for a launching target, 503 catalog_not_ready for an incomplete catalog miss, or 503 router_unavailable if the switch owner is unavailable. An explicit routerId pins that router. Without it, the pool resolves to the one connected router that offers it; a pool on several routers fails the receipt with router_ambiguous, a pool on none with router_selection_not_found, or router_unavailable when another connected router could not be checked. Router and provider refusals after admission settle the 202 receipt as failed with a safe code and message. An accepted receipt reports result.routerBinding (public pin or null for Direct). Repeat the same key and body for the same receipt. A different target with that key returns 409 request_id_conflict.",
    example: "/v0/servers/{serverId}/sessions/{sessionId}/router-account",
  },
  describe: {
    summary: "Discover this API",
    description:
      "Read the receiving profile's persistent public server id, unstable revision and discovery links. Inspect servers for permitted target routes; an unknown target never executes locally.",
    example: "/v0",
  },
  help: {
    summary: "Learn how to use the API",
    description:
      "Read the Markdown guide and operation reference. Uses the same authentication as other v0 reads; contains no credentials or private catalog entries.",
    example: "/v0/help",
  },
  schema: {
    summary: "Inspect the OpenAPI contract",
    description:
      "Read OpenAPI 3.1 request/response schemas, descriptions, bounds and examples for this build's implemented operations.",
    example: "/v0/schema",
  },
  me: {
    summary: "Inspect your caller identity",
    description:
      "Read the authenticated acting principal. Ordinary operator/limited-user authentication does not bind an agent session and returns session=null. A dedicated launch credential identifies its owning session and launch; id=null means canonical identity is pending. A session id supplied by the caller is not proof of identity.",
    example: "/v0/me",
  },
  servers: {
    summary: "List addressable servers",
    description:
      "Returns self and configured peers currently permitted to this caller. Optional label, hostname, os, architecture and icon help select a target; peer display facts are last recorded, not liveness. Listing does not contact peers. Without independently authenticated owner or separately issued peer-launch authority, only self is listed. A public UUID names a profile; it does not authenticate it or authorize onward routing.",
    example: "/v0/servers",
  },
  server: {
    summary: "Inspect a server",
    description:
      "Read an authorized target's public identity and reported host details. This contacts the selected peer; saved facts fill missing fields from older peers, and any label is the access server's alias. Names and icons do not prove identity or capabilities. local=false identifies a configured peer of the access server. Unknown target ids return 404 server_not_found, with no local fallback.",
    example: "/v0/servers/{serverId}",
  },
  access: {
    summary: "Inspect effective catalog access",
    description:
      "Describe the caller's all-project or project-grant scope and supported read operations. Resource filtering and creator access still apply; a capability is not a grant to arbitrary projects.",
    example: "/v0/servers/{serverId}/access",
  },
  capabilities: {
    summary: "Discover implemented operations",
    description:
      "Read target implementation support, independently of caller/resource authorization. peerRouting indicates whether this caller can use the access server's configured peer adapter; it never implies onward access through a target. Provider steering flags describe createInput delivery=steer, not a separate endpoint. Require sessionLabelFilter === true before sending label to the target sessions list. Older targets may ignore label.",
    example: "/v0/servers/{serverId}/capabilities",
  },
  projects: {
    summary: "Find authorized projects",
    description:
      "List retained project summaries ordered by id. Grants and personal hidden-project preferences filter before paging. path is on the target host. Catalog observations may be incomplete while refreshing.",
    example: "/v0/servers/{serverId}/projects?limit=50",
  },
  providers: {
    summary: "List configured provider harnesses",
    description:
      "Returns harness descriptors and supported controls, not installation checks, authentication readiness or a model catalog. No provider discovery is started by this request.",
    example: "/v0/servers/{serverId}/providers?limit=50",
  },
  sessions: {
    summary: "Find session summaries",
    description:
      "Filter summaries by projectId and exact label. Require capabilities.sessionLabelFilter === true before passing ?label=. Older targets may ignore it. ?boss=caller lists a project boss's sessions. Grants, creator access and hidden projects apply before pagination. Newest updatedAt first, then id. Ambiguous cross-project ids are omitted.",
    example:
      "/v0/servers/{serverId}/sessions?projectId={projectId}&label=triage&limit=1",
  },
  uploadAttachment: {
    summary: "Stage a file in a project for a v0 prompt",
    description:
      "Requires management and project access on the target. POST JSON {name,mimeType?,size,sha256,data} with ?offset=0 and an Idempotency-Key. data is the next standard base64 chunk, up to 128 KiB decoded. size and sha256 describe the entire file. Keep the key and metadata fixed, use nextOffset for each following chunk, and retry a lost response with the identical chunk and offset. attachmentId is null until the target verifies all bytes. A completed ID is reusable by the same caller in the same target project for one hour. An incomplete upload expires after 15 minutes idle and is discarded on controller restart. Maximum file size is 64 MiB or the server's lower upload limit. Send completed IDs in attachmentIds on createSession, resumeSession or createInput.",
    example: "/v0/servers/{serverId}/projects/{projectId}/attachments?offset=0",
  },
  createInput: {
    summary: "Queue a prompt or compaction on an active session",
    description:
      'Requires explicit management authority like createSession. Supply Idempotency-Key and POST strict JSON {type:"prompt",text,attachmentIds?,delivery?} or {type:"compact",instructions?,afterCompaction?,delivery?}. Input enters YA\'s provider-agnostic queue, the same one the composer uses. delivery: deferred (default, next turn boundary, even while background tasks run), patient (waits for the turn and background work holding the session to end, then on Claude Code and Antigravity a short quiet interval; survives restart paused) or steer (prompts only: joins the active turn where supported). Compaction follows the same deferred/patient boundaries. A session with no active turn (state idle or background) receives deferred and steer input at once. Attachments append server-owned file references. Claude Code runs a leading native slash command itself, but only type=compact is tracked as compaction. Compaction is a distinct queue entry: later input waits until it succeeds, and a failure holds later input until the compaction is cancelled. Compact afterCompaction (default stop) states what follows compaction. To compact yourself and continue where providers reports compaction.continuesWithInstructions (Antigravity), queue one deferred compact whose instructions are the continuation, with afterCompaction:"continue", and no separate prompt; elsewhere queue a deferred compact, then the continuation prompt. Then end your turn; compaction starts when your turn ends, even while your background tasks run. Unsupported compaction returns 409 compaction_unsupported; an afterCompaction the harness cannot honour returns 409 compaction_continuation_unsupported naming what to send. Only the incumbent active native owner receives input; stopped sessions return 409 session_not_running. Use resumeSession to resume explicitly. Input does not change the model or mode. The 202 receipt id is also the input id. Follow it: input.status reports queued/released/cancelled/paused, delivery=consumed means the provider consumed the input, and compact receipts report completion compacted/failed/unconfirmed. Prompt completion stays unknown; read the conversation for the reply.',
    example: "/v0/servers/{serverId}/sessions/{sessionId}/inputs",
  },
  inputs: {
    summary: "List pending queued input",
    description:
      "Operator or explicitly granted peer read of the session's pending queue in delivery order, including composer-queued items (receiptId=null), restart-paused patient items and a running compaction. Each item has id, type, delivery, status, cancellable, createdAt and recorded creator provenance. text is null for peers without conversation access. Delivered input leaves this list; follow its receipt or the conversation. A stopped session can still list restart-paused items, which resume only from the UI.",
    example: "/v0/servers/{serverId}/sessions/{sessionId}/inputs",
  },
  cancelInput: {
    summary: "Remove pending queued input",
    description:
      "Requires management authority. POST {} with Idempotency-Key, using an id from inputs (for v0 input, its receipt id). Removes a queued or restart-paused item, or a steer the provider has not consumed. A dispatched compaction or YA-owned command returns 409 input_not_cancellable; input that was already delivered or removed returns 409 input_not_pending. Receipt result reports cancelled=true. There is no edit, reorder or steer-now.",
    example:
      "/v0/servers/{serverId}/sessions/{sessionId}/inputs/{inputId}/cancel",
  },
  followReceipt: {
    summary: "Follow one submission receipt",
    description:
      "Operator or authorized originating-peer bounded status observation. Without after returns the current receipt and r1 cursor. Reissue with after and waitMs0–4000 to wait for admission/delivery/provenance changes; unchanged returns changed=false,receipt=null. Changed responses replace the full receipt, including after reconnect. This does not infer which reply completed a batched input, and does not poll transcripts or restart work. Use receipt.sessionId to follow conversation prose separately.",
    example: "/v0/servers/{serverId}/receipts/{receiptId}/follow?waitMs=4000",
  },
  selection: {
    summary: "Discover model and AAR launch choices",
    description:
      "Operator or granted peer read. Query provider=<enabled provider>. For claude, codex and antigravity, routing defaults to aar and optional routerId filters AAR discovery. All other supported providers (including pi, claude-gateway and codex-oss) use routing=direct and reject routerId. AAR lists the default, each router's availability, and reachable pools and accounts tagged by router. Direct lists the provider catalog. Discovery allocates no account. Launch rechecks eligibility.",
    example: "/v0/servers/self/selection?provider=codex",
  },
  providerUsage: {
    summary: "Read direct subscription limits",
    description:
      "Operator or granted peer read of 5-hour, weekly and model-specific limits for the target's direct provider logins. Omit provider for all. Claude and Codex are read on request without a model call and cached for a minute; the first read can take several seconds, and a repeat after a timeout joins it. Antigravity is never queried: it reports YA's last reading with observedAt, or status=not-observed. Only status=observed describes capacity. A model is limited by the least remaining among account-wide windows and those listing it. AAR account limits are accounts[].quota in selection.",
    example: "/v0/servers/self/provider-usage?provider=claude",
  },
  createSession: {
    summary: "Create a native session with retry identity",
    description:
      'Requires explicit default-off session-command enablement and operator authority; launch credentials also require management=true and a bound owning session. POST JSON {projectId,prompt,worktreePath?,provider?,model?,attachmentIds?,thinking?,permissionMode?,serviceTier?,routing?,routerId?,routerPoolId?,routerAccountId?,routerPolicy?,routerSessionSize?,title?,labels?,inboxVisibility?}. An older server refuses title with 400 invalid_request and starts nothing. Check sessionLabels on the target capabilities endpoint before sending labels or inboxVisibility. Labels are trimmed, lowercased, deduplicated and limited to 16 unique slugs. Inbox visibility is default, active-only or attention-only. Supply a unique 8–128 character Idempotency-Key header. Example: {"projectId":"<projectId>","provider":"codex","prompt":"Review the change and report findings","routing":"direct","thinking":"on:high","permissionMode":"default"}. Returns 202 with a receipt before native launch completes. Reuse the identical request/key after response loss; conflicting payloads return 409. Receipts and retry keys last for the server process: after a YA restart the receipt id returns 404 and the same key is a new request, so check existing sessions before retrying. Never resend an uncertain request with a new key unless intentionally accepting duplicate work. Requires an existing project and an enabled provider. worktreePath runs the session in an existing linked Git worktree of the project; check createSessionWorktree on the target capabilities endpoint first. A path that is not one returns 400 invalid_request, and a worktree removed or replaced before a queued launch fails the receipt with worktree_unavailable. model takes an exact id or a short name: opus or sol starts the vendor\'s own harness when provider is omitted, unless the operator saved another meaning. With neither provider nor model, the operator\'s saved defaults apply. A boss session also gets defaults for whatever else it leaves out. The receipt\'s launch states the resulting provider, model, thinking and permissionMode. Use selection to discover model ids and thinking controls. AAR router fields are only for claude, codex and antigravity. Providers such as pi, claude-gateway and codex-oss always launch directly and never inherit a caller\'s router binding. Set routing to "direct" on an AAR provider to skip router inheritance and use its direct login on the target server. Direct cannot be combined with router fields. An explicit pool or account requires a model from its catalog. An explicit routerId pins that router. Without it, launch uses the only connected router, or the one connected router that offers the pool (or bare account); a selection offered by several routers fails asking for routerId, and an account id resolves only when every connected router is reachable. With neither choice, a local routed caller on the same provider inherits its router, pool or account, and model when omitted. A mismatch between AAR providers needs an explicit choice. Native admission owns capacity; no checkout/delegation policy is added.',
    example: "/v0/servers/{serverId}/sessions",
  },
  receipt: {
    summary: "Inspect a command receipt",
    description:
      "Operator-only read of request identity, trusted creator/destination and native admission evidence. dispatching/queued/accepted are not delivery or successful response completion. Receipts are kept in server memory, not stored: after a YA restart this id returns 404, nothing is replayed, and the same request/key is admitted as a new request. Prompts/tokens are not kept. If the initial response was lost, POST the identical request/key again to recover this receipt id before any restart.",
    example: "/v0/servers/{serverId}/receipts/{receiptId}",
  },
  relationships: {
    summary: "Inspect recorded session creation and initiated commands",
    description:
      "Operator-only view of the target session's v0 creation and bounded outgoing receipts from the current server process; after a YA restart creation is null and initiated is empty until new commands. The durable creator remains a created_session relationship under includeRelated=true. includeRelated=true adds separately paged local structural relationships, using relatedLimit/relatedCursor and optional relatedDirection (default both)/relatedType filters. Changing direction or type requires a fresh related cursor. Receipt limit/cursor retain their numeric offset semantics. Missing related means unsupported. Native children remain parent-scoped read-only handles. Peers retain only their visible creation receipt. Legacy sessions can have creation=null; no new grants or remote traversal are implied.",
    example:
      "/v0/servers/{serverId}/sessions/{sessionId}/relationships?limit=50&includeRelated=true&relatedLimit=25",
  },
  followConversation: {
    summary: "Follow compact conversation over bounded HTTP",
    description:
      "Without after, returns initial compact state. Reissue using the returned cursor and the same window to wait for prose, failures, pending attention, activity or coverage changes. waitMs is 0–4000 (default4000). Unchanged waits return changed=false, conversation=null. Changed results have reset=true and full replacement state; reconnects, compaction and foreign cursors never claim event replay. Tool-count-only updates do not wake the wait. Initial acquisition and the wait share one request lifetime of at most eight seconds. Finalized prose is sufficient; token streaming is not promised. A launching session returns 409 session_not_ready.",
    example:
      "/v0/servers/{serverId}/sessions/{sessionId}/conversation/follow?waitMs=4000",
  },
  sessionScope: {
    summary: "Find where to read a whole session",
    description:
      "For a session you did not start. Brings a readable copy of its conversation up to date and returns that file's path and size, the user's first and latest messages, and the path of the native transcript. The file has everything the user and the agent said, usually 20-200 KB, with one line for the tools between and each item's line number in the transcript, so open or search it on the owning host instead of the transcript. Claude, Codex and Pi have one; otherwise conversationFile is null. complete=false means ask again. From another host, or without file access there, use /conversation.",
    example: "/v0/servers/{serverId}/sessions/{sessionId}/scope",
  },
  conversation: {
    summary: "Read compact conversation and activity",
    description:
      "Read exact user prose and agent Markdown, stable message ids, observed activity, bounded failure/media references and pending attention as one JSON object. Routine tool payloads, thinking and HTML are excluded. Defaults to maxMessages=20 within tailCompactions=2; applied ceilings are 100 messages and 20 compactions. Larger valid counts return 200 with requested/applied counts and serverLimit coverage. Byte-limited reads return partial history with coverage and truncated flags. idle is not proof of successful completion. Unsupported or unreadable history returns 503 conversation_unavailable, as does history not acquired within eight seconds: ask again, or read the file that scope names. A transcript that changes faster than it is read returns its latest whole read with completeForRequest=false and limitedBy unavailable. Missing anchors return 404 anchor_unavailable. Session detail exposes backingStore locations on the owning server. A launching session returns 409 session_not_ready.",
    example:
      "/v0/servers/{serverId}/sessions/{sessionId}/conversation?maxMessages=20",
  },
  session: {
    summary: "Inspect one session summary",
    description:
      "Read canonical YA session detail. A reserved id on a dispatching or queued v0 creation receipt returns 200 with state=launching. Local operators and the originating peer with session access to the project can read this response. It omits settings, routing and backingStore. For an established session, settings.source distinguishes live last-applied controls, saved launch settings and unavailable evidence. The live model may still be an alias. Routing labels are saved observations. Older peers may omit these fields. Missing, inaccessible or ambiguous sessions return 404 in a complete catalog, or 503 catalog_not_ready if absence is uncertain. Hidden list preferences do not revoke direct access.",
    example: "/v0/servers/{serverId}/sessions/{sessionId}",
  },
  inbox: {
    summary: "Read this host's Inbox",
    description:
      "Five prioritized session tiers, creator hints and host health. Each tier holds up to 20 rows after project grants. Use revision as the cursor for followInbox.",
    example: "/v0/servers/{serverId}/inbox",
  },
  followInbox: {
    summary: "Wait for an Inbox change",
    description:
      "An older cursor returns a full snapshot immediately. Otherwise wait for a host revision change (1000–7000 ms, default 6000). Timeout returns changed=false without an inbox. Refresh with inbox after a server restart or for clock-only changes.",
    example: "/v0/servers/{serverId}/inbox/follow?cursor=1&waitMs=6000",
  },
  followSession: {
    summary: "Follow one session state over bounded HTTP",
    description:
      "Observe canonical YA session detail and state transitions without reading transcript history. Without after, returns current session detail and an s1 cursor. Reissue with after and waitMs 0–4000 (default 4000) to wait for state, queuedInputs, settings, routing or metadata changes; volatile updatedAt-only ticks do not wake the wait. Initial acquisition has a separate four-second deadline; total request lifetime is at most eight seconds. Unchanged waits return changed=false, session=null. Works while state=launching as well as during in-turn, waiting-input, background, compacting, idle and not-running. Session state is an observation, not proof of turn completion; read /conversation to inspect actual output.",
    example: "/v0/servers/{serverId}/sessions/{sessionId}/follow?waitMs=4000",
  },
  ...scheduleOperationDocumentation,
};

const errorDescriptions = {
  400: "invalid_request: malformed pagination/conversation window or unsupported query parameters.",
  401: "Authentication missing, invalid or expired. Host authentication may return its existing error format.",
  403: "Request denied by host, origin, custom-header or principal policy. The hosting security layer may use its existing error format.",
  404: "Unknown resource/server, schedule_not_found, or session absent/inaccessible/ambiguous in a complete catalog; anchor_unavailable means choose another history window explicitly. No target fallback.",
  409: "request_id_conflict: retry key names a different payload; identity_pending: owning session is not bound yet; schedule_limit_reached: 50 schedules are already active; schedule_completed: set a future time before resuming a completed one-shot; schedule_revision_conflict: the schedule changed during this edit, so read it and retry; session_not_ready: target is launching (follow its creation receipt) or the previous provider shutdown is unverified; session_not_running: use resumeSession for a stopped session; session_already_running: resume requires a stopped session without a queued resume; compaction_unsupported: this session cannot queue compaction; compaction_continuation_unsupported: afterCompaction does not match the harness; input_not_pending/input_not_cancellable: the queued input can no longer be removed.",
  500: "internal_error: unexpected read failure; private exception details are not returned.",
  503: "catalog_not_ready: session absence is uncertain in an incomplete catalog; controller_unavailable: the catalog owner is detached/reloading. Retry reads later; neither means the session was deleted. conversation_unavailable means history could not be acquired or projected, including unsupported/unreadable sources or the acquisition deadline. Usable size-limited windows return partial coverage instead; do not infer successful completion.",
};

export function apiHelp(selected?: Operation, targetServerId?: string) {
  const docsRoot = targetServerId
    ? `/v0/servers/${encodeURIComponent(targetServerId)}`
    : "/v0";
  if (selected) {
    const operation = operations.find(
      (operation) => operation.id === selected,
    )!;
    const doc = operationDocumentation[selected];
    return [
      `# ${doc.summary}`,
      `${operationMethod(operation)} /v0${operation.path.replace(/:([A-Za-z]+)/g, "{$1}")}`,
      doc.description,
      `Example: ${operationMethod(operation)} ${doc.example}`,
      `Exact schema: GET ${docsRoot}/schema?operation=${selected}`,
    ].join("\n\n");
  }
  return [
    "# Yep Anywhere HTTP API v0",
    "",
    `Revision: ${API_REVISION}. Unstable: routes, fields and behavior may change.`,
    "",
    "Use read-only launch credentials for inspection. Commands require management (off by default). Agents also need a launch grant. For peers check servers, access and capabilities.peerRouting.",
    "",
    "## Connect and discover",
    "",
    "TCP uses host authentication and header policy. Desktop uses cookies. Agent requests (even help/schema) require the launch bearer. Use AGENT_YA_V0_SOCKET for Unix HTTP or the supplied loopback AGENT_YA_V0_URL on Windows. Never guess a port, profile or credential.",
    "",
    "GET /v0 gives serverId, GET /v0/me identifies you and GET /v0/schema defines requests and responses. Use returned ids, URL-encoding path ids and query values. Sessions, projects and paths are server-local.",
    "",
    "For peers use /v0/servers/{serverId}/help and /schema. Top-level docs describe the receiving server. Append ?operation={operationId} to focus either document.",
    "",
    "Use serverId=self locally (including creates and receipts) or a discovered peer id. Responses give canonical ids. Use exact operation ids from the index.",
    "",
    "## Operation index",
    "",
    "| Operation | Method | Path | Docs |",
    "| --- | --- | --- | --- |",
    ...operations.map(
      (operation) =>
        `| \`${operation.id}\` | ${operationMethod(operation)} | \`/v0${operation.path.replace(/:([A-Za-z]+)/g, "{$1}")}\` | [help](${docsRoot}/help?operation=${operation.id}) · [schema](${docsRoot}/schema?operation=${operation.id}) |`,
    ),
    "",
    "## Find a project and its sessions",
    "",
    ...[
      "projects",
      "sessions",
      "session",
      "conversation",
      "followConversation",
    ].flatMap((id) => {
      const doc = operationDocumentation[id as Operation];
      return [`GET ${doc.example}`, doc.description, ""];
    }),
    "Use projectId and sessionId from the target's collections. sessionScope gives a file with a session's whole conversation.",
    "",
    "Collections return {items, nextCursor, catalog?}. Follow non-null nextCursor using cursor with the same filters and limit. Limit defaults to 50, maximum 100. Cursors are offsets, not snapshots: concurrent changes can shift pages. Grants filter before paging. catalog.complete=false means missing entries are uncertain; refreshing reports shared background observation, not work your request must poll forever.",
    "",
    "## Create, send and verify",
    "",
    "Stage files with uploadAttachment, then pass the returned IDs in attachmentIds. For a file-only turn, use empty prompt/text. See focused uploadAttachment help for chunking.",
    "",
    "POST /v0/servers/{serverId}/sessions with JSON {projectId,provider?,model?,prompt} and an 8–128 character Idempotency-Key. Retry with the same key and body. Read selection?provider=<id> for models. Pi, Claude Gateway and other direct-only providers need no router fields.",
    "",
    'Claude, Codex and Antigravity default to AAR discovery. Query routing=direct for their direct catalog. A local routed caller inherits its selection on the same provider. To skip inheritance or use a different AAR provider, send "routing":"direct" or specify a pool/account and model. Optional routerId pins the router; an ambiguous selection requires it.',
    "",
    "Creation returns 202 with a receipt {id,sessionId,state,delivery,completion,...} that lasts until the server restarts. A receipt can name a reserved sessionId during dispatching or queued. Session detail can report state=launching during that window. GET /v0/servers/{serverId}/receipts/{receiptId}/follow?waitMs=4000 to observe admission. Reissue with after={cursor}; changed replies replace the receipt. Once accepted, read /sessions/{sessionId} (or /sessions/{sessionId}/follow for state-only waits) for effective settings, routing and state. Read /sessions/{sessionId}/conversation or /conversation/follow for the actual answer.",
    "",
    'POST /v0/servers/{serverId}/sessions/{sessionId}/inputs with Idempotency-Key and JSON {type:"prompt",text,attachmentIds?,delivery?:"deferred"|"patient"|"steer"} or {type:"compact",instructions?,afterCompaction?,delivery?:"deferred"|"patient"}. Input uses YA\'s queue on an active owner and changes no settings. Repeat the identical key/body to recover the same receipt. GET the same path for pending input, and POST .../inputs/{inputId}/cancel to remove one. Follow the receipt for input.status, delivery=consumed and compaction completion, and the conversation for the reply. To compact yourself and continue, queue a deferred compact, then your continuation prompt, then end your turn; compaction starts at turn end even while background tasks run. Antigravity: continuation as compact instructions, afterCompaction:"continue". GET /sessions/{sessionId}/relationships under the same server prefix for trusted creator session/server and initiated receipts. Prompt completion remains unknown; inspect the requested result in the conversation.',
    "",
    "## Resume a stopped session",
    "",
    `POST ${operationDocumentation.resumeSession.example} with Idempotency-Key and JSON {prompt,attachmentIds?}. Resume inherits saved settings and the current router pin. Use createInput for a running session.`,
    "",
    "## Switch an existing session's router account",
    "",
    `POST ${operationDocumentation.switchRouterAccount.example} with Idempotency-Key. Send {routerId?,routerPoolId,routerAccountId} or {direct:true}. Omit routerId to use the connected router that offers the pool. A changed pin stops a running provider. Follow the receipt for the new pin or failure.`,
    "",
    "## Errors and observation",
    "",
    ...Object.entries(errorDescriptions).map(
      ([status, description]) => `- ${status}: ${description}`,
    ),
    "",
    "V0 handler errors use {error: {code, message}}. Host authentication/policy errors can use JSON/text formats. Responses are no-store. Session state is an observation, not proof of turn completion. Reads start no model call, scanner or retry loop. Explicitly authorized commands use native ownership and retry receipts that last for the server process; a restart forgets them.",
    "",
    "Use the operation index links for focused semantics, examples and schemas; selection is an observation and launch rechecks eligibility.",
    "",
    scheduleHelpSection(),
  ].join("\n");
}

export function apiSchema(launchBound = false, selected?: Operation) {
  return {
    openapi: "3.1.0",
    ...(launchBound
      ? {
          security: [{ launchBearer: [] }],
          components: {
            securitySchemes: {
              launchBearer: {
                type: "http",
                scheme: "bearer",
                description:
                  "Launch-scoped Authorization header from AGENT_YA_V0_AUTHORIZATION. Required for every request on the dedicated agent listener, including help/schema. Never use the desktop master credential.",
              },
            },
          },
        }
      : {}),
    info: {
      title: "YA HTTP API",
      version: API_REVISION,
      description:
        "Unstable v0: incompatible changes are permitted. Provider descriptors are configured harnesses, not an installed/authenticated model catalog. Session lists are retained summaries and may be incomplete while refreshing. Cursors are offsets, not snapshot handles.",
    },
    paths: operations
      .filter((operation) => !selected || operation.id === selected)
      .reduce(
        (paths, operation) => {
          const path = `/v0${operation.path.replace(/:([A-Za-z]+)/g, "{$1}")}`;
          const entry = {
            [operationMethod(operation).toLowerCase()]: {
              operationId: operation.id,
              summary: operationDocumentation[operation.id].summary,
              description: operationDocumentation[operation.id].description,
              "x-example-request": {
                method: operationMethod(operation),
                path: operationDocumentation[operation.id].example,
              },
              ...("request" in operation
                ? {
                    requestBody: {
                      required: true,
                      content: {
                        "application/json": {
                          schema: z.toJSONSchema(operation.request),
                        },
                      },
                    },
                  }
                : {}),
              parameters: [
                ...(operationMethod(operation) === "POST"
                  ? [
                      {
                        name: "Idempotency-Key",
                        in: "header",
                        required: true,
                        description:
                          operation.id === "uploadAttachment"
                            ? "Use one key for all chunks of this file. Repeat the identical offset and body after response loss."
                            : "Unique retry key; reuse identical key and body after response loss. Never generate a new key to retry uncertain work.",
                        schema: {
                          type: "string",
                          minLength: 8,
                          maxLength: 128,
                        },
                      },
                    ]
                  : []),
                ...(operation.id === "uploadAttachment"
                  ? [
                      {
                        name: "offset",
                        in: "query",
                        required: true,
                        description: attachmentUploadOffset.description,
                        schema: z.toJSONSchema(attachmentUploadOffset),
                      },
                    ]
                  : []),
                ...(operation.id === "selection"
                  ? Object.entries(selectionQueryFields.shape).map(
                      ([name, schema]) => ({
                        name,
                        in: "query",
                        required: name === "provider",
                        description: schema.description,
                        schema: z.toJSONSchema(schema),
                      }),
                    )
                  : []),
                ...(operation.id === "providerUsage"
                  ? Object.entries(usageQueryFields.shape).map(
                      ([name, schema]) => ({
                        name,
                        in: "query",
                        required: false,
                        description: schema.description,
                        schema: z.toJSONSchema(schema),
                      }),
                    )
                  : []),
                ...(operation.id === "followReceipt"
                  ? Object.entries(receiptFollowQuery.shape).map(
                      ([name, schema]) => ({
                        name,
                        in: "query",
                        required: false,
                        description: schema.description,
                        schema: z.toJSONSchema(schema),
                      }),
                    )
                  : []),
                ...(operation.id === "schedules" ||
                operation.id === "scheduleRuns"
                  ? Object.entries(
                      scheduleOperationQueries[operation.id].shape,
                    ).map(([name, schema]) => ({
                      name,
                      in: "query",
                      required: false,
                      description: schema.description,
                      schema: z.toJSONSchema(schema),
                    }))
                  : []),
                ...(operation.id === "followSession" ||
                operation.id === "followInbox"
                  ? Object.entries(
                      operation.id === "followInbox"
                        ? inboxFollowQuery.shape
                        : sessionFollowQuery.shape,
                    ).map(([name, schema]) => ({
                      name,
                      in: "query",
                      required: false,
                      description: schema.description,
                      schema: z.toJSONSchema(schema),
                    }))
                  : []),
                ...(["help", "schema", "targetHelp", "targetSchema"].includes(
                  operation.id,
                )
                  ? [
                      {
                        name: "operation",
                        in: "query",
                        required: false,
                        description:
                          "Select one operation by operationId to avoid fetching the full reference/schema.",
                        schema: { type: "string", enum: operationIds },
                      },
                    ]
                  : []),
                ...(operation.id === "conversation" ||
                operation.id === "followConversation"
                  ? Object.entries(
                      operation.id === "followConversation"
                        ? followQuery.shape
                        : conversationQuery.shape,
                    ).map(([name, schema]) => ({
                      name,
                      in: "query",
                      required: false,
                      description: schema.description,
                      schema: z.toJSONSchema(schema),
                    }))
                  : []),
                ...[...operation.path.matchAll(/:([A-Za-z]+)/g)].map(
                  (match) => ({
                    name: match[1],
                    in: "path",
                    required: true,
                    description:
                      match[1] === "serverId"
                        ? "Public server id from GET /v0/servers, or self for the receiving access server. Unknown targets fail without local fallback."
                        : match[1] === "inputId"
                          ? "Pending input id from this session's inputs list."
                          : match[1] === "scheduleId"
                            ? "Schedule id from this target's schedules collection."
                            : match[1] === "projectId"
                              ? "Canonical project id from this target's projects collection."
                              : "Canonical YA session id from this target's session collection.",
                    schema: { type: "string", minLength: 1 },
                  }),
                ),
                ...("paginated" in operation
                  ? Object.entries(
                      operation.id === "sessions"
                        ? pageQuery.shape
                        : paginationQuery.shape,
                    ).map(([name, schema]) => ({
                      name,
                      in: "query",
                      required: false,
                      description: schema.description,
                      schema: z.toJSONSchema(schema),
                    }))
                  : []),
                ...(operation.id === "relationships"
                  ? Object.entries(relatedQuery.shape).map(
                      ([name, schema]) => ({
                        name,
                        in: "query",
                        required: false,
                        description: schema.description,
                        schema: z.toJSONSchema(schema),
                      }),
                    )
                  : []),
              ],
              responses: Object.fromEntries(
                [
                  operationMethod(operation) === "POST" ? 202 : 200,
                  400,
                  401,
                  403,
                  404,
                  409,
                  500,
                  503,
                ].map((status) => [
                  status,
                  {
                    description:
                      status === 200 || status === 202
                        ? "Success"
                        : errorDescriptions[
                            status as keyof typeof errorDescriptions
                          ],
                    content: {
                      [["help", "targetHelp"].includes(operation.id) &&
                      (status === 200 || status === 202)
                        ? "text/markdown"
                        : "application/json"]: {
                        schema: z.toJSONSchema(
                          status === 200 || status === 202
                            ? operation.response
                            : status === 401 || status === 403
                              ? z.union([
                                  errorSchema,
                                  z.object({
                                    error: z.string(),
                                    setupRequired: z.boolean().optional(),
                                  }),
                                ])
                              : errorSchema,
                        ),
                      },
                    },
                  },
                ]),
              ),
            },
          };
          paths[path] = { ...(paths[path] ?? {}), ...entry };
          return paths;
        },
        {} as Record<string, Record<string, unknown>>,
      ),
  };
}
