import { SessionMetadataRequests } from "./session-metadata-requests.js";
import type { SessionMetadataPatch } from "./session-metadata-contracts.js";
import { switchRouterAccountRequest } from "./router-account-switch-contracts.js";
import type { ApiHttpRequest } from "./http-contracts.js";
import { backingStoreSchema, type ApiBackingStore } from "./backing-store.js";
import { respondRequest, controlRequest } from "./session-control-contracts.js";
import {
  selectionQuery,
  selectionSchema,
  sessionInspectionSchema,
  type ApiSelection,
  type SelectionQuery,
  type ApiSessionInspection,
} from "./selection-contracts.js";
import { type ApiProviderUsage, usageQueryFields } from "./provider-usage.js";
import { relatedQuery } from "./relationship-graph-contracts.js";
import type { SessionRelationshipRead } from "../sessions/session-relationship-read.js";
import { receiptFollowQuery } from "./receipt-follow.js";
import { followSession, sessionFollowQuery } from "./session-follow.js";
import {
  attachmentUploadBody,
  attachmentUploadOffset,
} from "./attachment-contracts.js";
import {
  createSessionRequest,
  inputRequest,
  requestIdSchema,
  resumeSessionRequest,
} from "./command-contracts.js";
import type { SessionCommands } from "./session-commands.js";
import { isScheduleOperation, type ScheduleApi } from "./schedule-handlers.js";
import {
  conversationQuery,
  followQuery,
  type ApiConversationFollow,
  type ConversationFollowQuery,
  type ApiConversation,
  type ConversationReadQuery,
} from "./conversation.js";
import {
  assertPeerOperation,
  peerProject,
  peerCreator,
  type ApiPrincipal,
} from "./peer-policy.js";
import type { ApiReceipt } from "./command-contracts.js";
import { levelFor } from "../auth/limitedUserPolicy.js";
import type { SessionApiPageQuery } from "../services/session-api-collection.js";
import {
  API_REVISION,
  apiHelp,
  apiSchema,
  operationIds,
  readOperationIds,
  sessionDetailSchema,
  sessionSchema,
  serverMetadataSchema,
  type ApiServerMetadata,
  pageQuery,
  type ApiProject,
  type ApiProvider,
  type ApiSession,
  type CatalogState,
  type Operation,
  type PageQuery,
  type ApiLaunchContext,
} from "./contracts.js";

export interface CoreApiSources {
  backingStore?(
    session: ApiSession,
    signal?: AbortSignal,
  ): Promise<ApiBackingStore>;
  selection?(
    query: SelectionQuery,
    signal?: AbortSignal,
  ): Promise<ApiSelection>;
  providerUsage?(
    provider: ApiProviderUsage["items"][number]["provider"] | undefined,
  ): Promise<ApiProviderUsage>;
  sessionInspection?(sessionId: string): ApiSessionInspection;
  relationships?: SessionRelationshipRead;
  peerAuthentication?: () => boolean;
  /** Cheap local display facts; does not discover providers or probe peers. */
  serverMetadata?(): ApiServerMetadata;
  commands?: SessionCommands;
  /** Attached by the profile's schedule runtime once it owns the store. */
  schedules?: ScheduleApi;
  managementEnabled?: () => boolean;
  updateSessionMetadata?(
    sessionId: string,
    patch: SessionMetadataPatch,
  ): Promise<void>;
  projects(
    signal?: AbortSignal,
  ): Promise<{ items: ApiProject[]; catalog?: CatalogState }>;
  /**
   * One session without visiting the population. Catalog completeness
   * determines the error when the id cannot be resolved.
   */
  session?(
    id: string,
    signal?: AbortSignal,
  ): Promise<
    { session: ApiSession; backingStore: ApiBackingStore } | undefined
  >;
  sessions(
    signal?: AbortSignal,
  ): Promise<{ items: ApiSession[]; catalog?: CatalogState }>;
  sessionPage?(
    query: SessionApiPageQuery,
    signal?: AbortSignal,
  ): Promise<{ items: ApiSession[]; hasMore: boolean; catalog: CatalogState }>;
  sessionCatalog?(signal?: AbortSignal): Promise<CatalogState>;
  providers(signal?: AbortSignal): Promise<ApiProvider[]>;
  conversation?(
    sessionId: string,
    query: ConversationReadQuery,
    signal?: AbortSignal,
  ): Promise<ApiConversation>;
  followConversation?(
    sessionId: string,
    query: ConversationFollowQuery,
    signal?: AbortSignal,
  ): Promise<ApiConversationFollow>;
  subscribeSession?(sessionId: string, onChange: () => void): () => void;
  hiddenProjects?(username: string): Promise<ReadonlySet<string>>;
}
export { CoreApiError } from "./errors.js";
import { CoreApiError } from "./errors.js";

const describePrincipal = (principal: ApiPrincipal) =>
  principal.kind === "limited"
    ? { kind: principal.kind, username: principal.username }
    : principal.kind === "peer"
      ? { kind: principal.kind, serverId: principal.serverId }
      : { kind: principal.kind };

/** Local contract dispatcher, without provider-registry or discovery ownership. */
export class CoreApi {
  private readonly metadataRequests = new SessionMetadataRequests();

  constructor(
    readonly serverId: string,
    private readonly sources: CoreApiSources,
  ) {}

  /** Canonical dispatcher. read remains the incumbent controller-port alias. */
  call(...args: Parameters<CoreApi["read"]>) {
    return this.read(...args);
  }

  async read(
    operation: Operation,
    caller: ApiPrincipal,
    input: {
      serverId?: string;
      projectId?: string;
      sessionId?: string;
      receiptId?: string;
      pendingRequestId?: string;
      inputId?: string;
      scheduleId?: string;
      http?: ApiHttpRequest;
      unknownRoute?: boolean;
      body?: unknown;
      query?: PageQuery &
        ConversationFollowQuery & {
          operation?: string;
          offset?: string;
          provider?: string;
          routing?: string;
          includeRelated?: string;
          relatedLimit?: string;
          relatedCursor?: string;
          relatedDirection?: string;
          relatedType?: string;
        };
      signal?: AbortSignal;
      /** Established by a trusted launch authenticator, never a request field. */
      launch?: ApiLaunchContext;
      /** Independent owner proof from the host, never a public request field. */
      ownerAuthenticated?: true;
      /** Internal scheduled-command policy, checked again at native admission. */
      authorizeCommand?: (projectId: string) => void;
    } = {},
  ): Promise<unknown> {
    if (input.unknownRoute)
      throw new CoreApiError("not_found", "Unknown v0 resource", 404);
    if (input.http?.method === "POST") {
      let body: unknown;
      try {
        body = JSON.parse(input.http.body ?? "{}");
      } catch {
        throw new CoreApiError("invalid_request", "Expected JSON body", 400);
      }
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        "requestId" in body ||
        !input.http.key
      )
        throw new CoreApiError(
          "invalid_request",
          "Use Idempotency-Key header and a JSON object body",
          400,
        );
      input = { ...input, body: { ...body, requestId: input.http.key } };
    }
    assertPeerOperation(caller, operation);
    if (caller.kind === "peer")
      input = {
        ...input,
        signal: AbortSignal.any([
          caller.signal,
          ...(input.signal ? [input.signal] : []),
        ]),
      };
    let releaseCancellation = () => {};
    const cancelled =
      caller.kind === "peer"
        ? new Promise<never>((_resolve, reject) => {
            const signal = input.signal!;
            const abort = () =>
              reject(
                signal.reason instanceof CoreApiError
                  ? signal.reason
                  : new CoreApiError(
                      "controller_unavailable",
                      "Peer request was cancelled",
                      503,
                    ),
              );
            signal.addEventListener("abort", abort, { once: true });
            releaseCancellation = () =>
              signal.removeEventListener("abort", abort);
            if (signal.aborted) abort();
          })
        : undefined;
    const messageCommand =
      operation === "createInput" || operation === "resumeSession";
    try {
      const pending = this.dispatch(operation, caller, input);
      const result = await (cancelled !== undefined
        ? Promise.race([pending, cancelled])
        : pending);
      if (operation === "createSession" || messageCommand)
        await this.assertReceipt(caller, result as ApiReceipt, input.signal);
      return messageCommand
        ? { ...(result as ApiReceipt), requestedSessionId: input.sessionId }
        : result;
    } catch (error) {
      // A payload conflict itself reveals a scoped receipt. Authorize it even
      // when reserve/lookup discovered it after an asynchronous catalog read.
      if (
        caller.kind === "peer" &&
        (operation === "createSession" || messageCommand) &&
        error instanceof CoreApiError &&
        error.code === "request_id_conflict"
      ) {
        const commands = this.sources.commands!;
        const creator = peerCreator(caller);
        let receipt: ApiReceipt | undefined;
        switch (operation) {
          case "createSession":
            receipt = commands.replayCreate(
              createSessionRequest.parse(input.body),
              input.launch,
              creator,
              false,
            );
            break;
          case "createInput":
            receipt = commands.replayInput(
              input.sessionId!,
              inputRequest.parse(input.body),
              input.launch,
              creator,
              false,
            );
            break;
          case "resumeSession":
            receipt = commands.replayResume(
              input.sessionId!,
              resumeSessionRequest.parse(input.body),
              input.launch,
              creator,
              false,
            );
            break;
        }
        await this.assertReceipt(caller, receipt, input.signal);
      }
      throw error;
    } finally {
      releaseCancellation();
      if (caller.kind === "peer") caller.assertActive();
    }
  }

  private async readSelection(
    caller: ApiPrincipal,
    query: NonNullable<Parameters<CoreApi["read"]>[2]>["query"],
    signal: AbortSignal | undefined,
  ): Promise<ApiSelection> {
    if (caller.kind === "limited")
      throw new CoreApiError(
        "forbidden",
        "Launch catalog discovery requires operator authority",
        403,
      );
    const parsed = selectionQuery.safeParse(query ?? {});
    if (!parsed.success)
      throw new CoreApiError(
        "invalid_request",
        "Choose an enabled provider and a supported routing mode; inspect the selection schema",
        400,
      );
    if (!this.sources.selection)
      throw new CoreApiError(
        "selection_unavailable",
        "Launch catalog discovery is unavailable",
        503,
      );
    try {
      return selectionSchema.parse(
        await this.sources.selection(parsed.data, signal),
      );
    } catch (error) {
      if (error instanceof CoreApiError || signal?.aborted) throw error;
      throw new CoreApiError(
        "selection_unavailable",
        "Launch catalog discovery failed; no routing fallback was attempted",
        503,
      );
    }
  }

  private async readProviderUsage(
    caller: ApiPrincipal,
    query: NonNullable<Parameters<CoreApi["read"]>[2]>["query"],
  ): Promise<ApiProviderUsage> {
    if (caller.kind === "limited")
      throw new CoreApiError(
        "forbidden",
        "Subscription limits require operator authority",
        403,
      );
    const parsed = usageQueryFields.safeParse(query ?? {});
    if (!parsed.success)
      throw new CoreApiError(
        "invalid_request",
        "Omit provider or name one configured provider; no other query is supported",
        400,
      );
    if (!this.sources.providerUsage)
      throw new CoreApiError(
        "controller_unavailable",
        "Subscription limits are unavailable",
        503,
      );
    return this.sources.providerUsage(parsed.data.provider);
  }

  private async dispatch(
    operation: Operation,
    caller: ApiPrincipal,
    input: Parameters<CoreApi["read"]>[2] = {},
  ) {
    input.signal?.throwIfAborted();
    if (
      input.serverId !== undefined &&
      input.serverId !== "self" &&
      input.serverId !== this.serverId
    ) {
      throw new CoreApiError(
        "server_not_found",
        "Server is not configured here",
        404,
      );
    }
    if (input.query?.label !== undefined && operation !== "sessions")
      throw new CoreApiError(
        "invalid_request",
        "label is only supported for the session catalog",
        400,
      );
    if (isScheduleOperation(operation)) {
      if (!this.sources.schedules)
        throw new CoreApiError(
          "controller_unavailable",
          "Schedules are unavailable on this server",
          503,
        );
      return this.sources.schedules.handle(operation, {
        caller,
        launch: input.launch,
        scheduleId: input.scheduleId,
        query: input.query,
        body: input.body,
        signal: input.signal,
        projectVisible: (projectId) =>
          caller.kind === "superuser" ||
          (caller.kind === "peer" && peerProject(caller, projectId)),
        session: async (sessionId) =>
          sessionSchema.parse(
            await this.read("session", caller, {
              serverId: input.serverId,
              sessionId,
              launch: input.launch,
              signal: input.signal,
            }),
          ),
        projects: (signal) => this.sources.projects(signal),
        providers: (signal) => this.sources.providers(signal),
      });
    }
    if (input.query?.projectId !== undefined && operation !== "sessions") {
      throw new CoreApiError(
        "invalid_request",
        "projectId is only supported for the session catalog",
        400,
      );
    }
    const selected = input.query?.operation;
    if (
      selected &&
      (!["help", "schema", "targetHelp", "targetSchema"].includes(operation) ||
        !operationIds.includes(selected as Operation))
    )
      throw new CoreApiError(
        "invalid_request",
        "Unknown or unsupported documentation operation selector",
        400,
      );
    const query = pageQuery.safeParse(input.query ?? {});
    if (!query.success)
      throw new CoreApiError(
        "invalid_request",
        "Invalid pagination, projectId or label",
        400,
      );
    const visible = (projectId: string) =>
      caller.kind === "superuser" ||
      (caller.kind === "peer"
        ? peerProject(caller, projectId)
        : levelFor(caller.grants, projectId) !== "none");
    const server = () => ({
      ...serverMetadataSchema.parse(this.sources.serverMetadata?.() ?? {}),
      id: this.serverId,
      local: true as const,
    });
    switch (operation) {
      case "describe":
        return {
          serverId: this.serverId,
          revision: API_REVISION,
          stability: "unstable",
          schema: "/v0/schema",
          help: "/v0/help",
          me: "/v0/me",
          servers: "/v0/servers",
        };
      case "targetHelp":
        return apiHelp(selected as Operation | undefined, this.serverId);
      case "help":
        return apiHelp(selected as Operation | undefined);
      case "targetSchema":
      case "schema":
        return apiSchema(
          Boolean(input.launch),
          selected as Operation | undefined,
        );
      case "me":
        return {
          principal: describePrincipal(caller),
          session: input.launch ?? null,
          server: server(),
          observedAt: new Date().toISOString(),
          links: {
            help: "/v0/help",
            schema: "/v0/schema",
            access: `/v0/servers/${encodeURIComponent(this.serverId)}/access`,
            session: input.launch?.id
              ? `/v0/servers/${encodeURIComponent(this.serverId)}/sessions/${encodeURIComponent(input.launch.id)}`
              : null,
          },
        };
      case "servers":
        return { items: [server()], nextCursor: null };
      case "server":
        return server();
      case "access":
        return {
          principal: describePrincipal(caller),
          scope:
            caller.kind === "superuser" ||
            (caller.kind === "peer" && caller.allProjects)
              ? "all-projects"
              : "project-grants",
          operations: operationIds.filter((id) => {
            if (isScheduleOperation(id))
              return Boolean(
                this.sources.schedules?.authorized(caller, input.launch) &&
                  (caller.kind !== "peer" ||
                    (caller.operations.includes(id) &&
                      ((id !== "createSchedule" && id !== "updateSchedule") ||
                        caller.operations.includes("session")))),
              );
            if (caller.kind === "peer")
              return (
                caller.operations.includes(id) &&
                ((id !== "switchRouterAccount" &&
                  id !== "resumeSession" &&
                  id !== "updateSessionMetadata") ||
                  caller.operations.includes("session")) &&
                (readOperationIds.includes(id) ||
                  Boolean(this.sources.commands?.enabled()))
              );
            if (
              caller.kind !== "superuser" &&
              [
                "receipt",
                "selection",
                "providerUsage",
                "relationships",
                "createSession",
                "resumeSession",
                "uploadAttachment",
                "createInput",
                "inputs",
                "cancelInput",
                "respond",
                "cancel",
                "stop",
                "switchRouterAccount",
                "updateSessionMetadata",
                "followReceipt",
              ].includes(id)
            )
              return false;
            if (readOperationIds.includes(id)) return true;
            return Boolean(
              (this.sources.managementEnabled?.() ??
                this.sources.commands?.enabled()) &&
                (!input.launch || (input.launch.management && input.launch.id)),
            );
          }),
        };
      case "capabilities":
        return {
          revision: API_REVISION,
          stability: "unstable",
          operations: this.sources.schedules
            ? operationIds
            : operationIds.filter((id) => !isScheduleOperation(id)),
          peerRouting: false,
          sessionLabels: true,
          sessionLabelFilter: true,
          ...(this.sources.peerAuthentication?.()
            ? { peerAuthentication: "refresh-v1" as const }
            : {}),
        };
      case "selection":
        return this.readSelection(caller, input.query, input.signal);
      case "providerUsage":
        return this.readProviderUsage(caller, input.query);
      case "providers":
        return this.page(
          await this.sources.providers(input.signal),
          query.data,
        );
      case "projects": {
        const result = await this.sources.projects(input.signal);
        const hidden =
          caller.kind === "limited"
            ? await this.sources.hiddenProjects?.(caller.username)
            : undefined;
        return {
          ...this.page(
            result.items
              .filter((p) => visible(p.id) && !hidden?.has(p.id))
              .sort((a, b) => a.id.localeCompare(b.id)),
            query.data,
          ),
          catalog: result.catalog,
        };
      }
      case "requests": {
        await this.readReadySession(caller, input);
        return (
          this.sources.commands?.requests(input.sessionId!) ?? { items: [] }
        );
      }
      case "inputs": {
        if (caller.kind === "limited")
          throw new CoreApiError(
            "forbidden",
            "Queued input access requires operator authority",
            403,
          );
        await this.readReadySession(caller, input);
        const items =
          this.sources.commands?.inputs(
            input.sessionId!,
            caller.kind !== "peer" ||
              caller.operations.includes("conversation"),
          ) ?? [];
        return { items, nextCursor: null };
      }
      case "respond":
      case "cancel":
      case "stop":
      case "cancelInput": {
        const commands = this.commandAccess(caller, input.launch);
        const parsed = (
          operation === "respond" ? respondRequest : controlRequest
        ).safeParse(input.body);
        if (!parsed.success)
          throw new CoreApiError(
            "invalid_request",
            "Invalid session control body",
            400,
          );
        const session = await this.readReadySession(caller, input);
        // The lookup is asynchronous; recheck authority that may have been
        // revoked while it ran, as creation and prompts do.
        input.signal?.throwIfAborted();
        this.commandAccess(caller, input.launch);
        assertPeerOperation(caller, operation);
        const receipt = await commands.control(
          operation,
          session,
          parsed.data,
          operation === "cancelInput" ? input.inputId : input.pendingRequestId,
          input.launch,
          caller.kind === "peer" ? peerCreator(caller) : undefined,
        );
        await this.assertReceipt(caller, receipt, input.signal);
        return receipt;
      }
      case "updateSessionMetadata": {
        const authorize = () => {
          input.signal?.throwIfAborted();
          this.commandAccess(caller, input.launch);
          assertPeerOperation(caller, operation);
          assertPeerOperation(caller, "session");
        };
        return this.metadataRequests.update({
          caller,
          launch: input.launch,
          sessionId: input.sessionId!,
          body: input.body,
          authorize,
          readSession: (sessionId) =>
            this.readReadySession(caller, { ...input, sessionId }),
          writeMetadata: this.sources.updateSessionMetadata,
        });
      }
      case "switchRouterAccount": {
        const commands = this.commandAccess(caller, input.launch);
        const parsed = switchRouterAccountRequest.safeParse(input.body);
        if (!parsed.success)
          throw new CoreApiError(
            "invalid_request",
            "Choose a valid router pool and account, or specify direct: true",
            400,
          );
        const session = await this.readReadySession(caller, input);
        input.signal?.throwIfAborted();
        this.commandAccess(caller, input.launch);
        assertPeerOperation(caller, operation);
        const receipt = commands.switchRouterAccount(
          session,
          parsed.data,
          input.launch,
          caller.kind === "peer" ? peerCreator(caller) : undefined,
        );
        await this.assertReceipt(caller, receipt, input.signal);
        return receipt;
      }
      case "uploadAttachment": {
        const commands = this.commandAccess(caller, input.launch);
        const uploads = this.attachmentUploads(commands);
        const parsed = attachmentUploadBody
          .extend({ requestId: requestIdSchema })
          .safeParse(input.body);
        const offset = attachmentUploadOffset.safeParse(input.query?.offset);
        const projectId = input.projectId;
        if (
          !parsed.success ||
          !offset.success ||
          !projectId ||
          projectId.length > 4096
        )
          throw new CoreApiError(
            "invalid_request",
            "Invalid attachment chunk; inspect the uploadAttachment schema",
            400,
          );
        if (!visible(projectId))
          throw new CoreApiError("project_not_found", "Project not found", 404);
        const projects = await this.sources.projects(input.signal);
        if (!projects.items.some((project) => project.id === projectId))
          throw new CoreApiError(
            projects.catalog?.complete === false
              ? "catalog_not_ready"
              : "project_not_found",
            "Project is not available in this server's catalog",
            projects.catalog?.complete === false ? 503 : 404,
          );
        assertPeerOperation(caller, operation);
        const authorize = () => {
          this.commandAccess(caller, input.launch);
          if (caller.kind === "peer") {
            if (caller.assertAuthority) caller.assertAuthority();
            else caller.assertActive();
          }
          const reason = input.signal?.reason;
          if (reason instanceof CoreApiError && reason.code === "forbidden")
            throw reason;
        };
        const { requestId, ...chunk } = parsed.data;
        return uploads.upload(
          commands.creator(
            input.launch,
            caller.kind === "peer" ? peerCreator(caller) : undefined,
          ),
          projectId,
          requestId,
          Number(offset.data),
          chunk,
          authorize,
          input.signal,
        );
      }
      case "createSession": {
        const commands = this.commandAccess(caller, input.launch);
        const body = createSessionRequest.safeParse(input.body);
        if (!body.success)
          throw new CoreApiError(
            "invalid_request",
            "Invalid native session creation request; inspect this operation's schema",
            400,
          );
        if (!visible(body.data.projectId))
          throw new CoreApiError("project_not_found", "Project not found", 404);
        const authenticated =
          caller.kind === "peer" ? peerCreator(caller) : undefined;
        const replay = commands.replayCreate(
          body.data,
          input.launch,
          authenticated,
        );
        if (replay) {
          await this.assertReceipt(caller, replay, input.signal);
          return replay;
        }
        const [projects, providers] = await Promise.all([
          this.sources.projects(input.signal),
          this.sources.providers(input.signal),
        ]);
        const project = projects.items.find(
          (project) => project.id === body.data.projectId,
        );
        if (!project)
          throw new CoreApiError(
            projects.catalog?.complete === false
              ? "catalog_not_ready"
              : "project_not_found",
            "Project is not available in this server's catalog",
            projects.catalog?.complete === false ? 503 : 404,
          );
        if (!providers.some((provider) => provider.id === body.data.provider))
          throw new CoreApiError(
            "invalid_request",
            "Provider is not configured on this server",
            400,
          );
        input.signal?.throwIfAborted();
        assertPeerOperation(caller, operation);
        const attachments = body.data.attachmentIds
          ? await this.attachmentUploads(commands).resolve(
              commands.creator(input.launch, authenticated),
              project.id,
              body.data.attachmentIds,
            )
          : undefined;
        input.signal?.throwIfAborted();
        input.authorizeCommand?.(project.id);
        return commands.create(
          project,
          body.data,
          input.launch,
          authenticated,
          async () => {
            this.commandAccess(caller, input.launch);
            assertPeerOperation(caller, operation);
            input.authorizeCommand?.(project.id);
            if (!visible(project.id))
              throw new CoreApiError(
                "forbidden",
                "Project creation authority is no longer active",
                403,
              );
          },
          attachments,
        );
      }
      case "resumeSession": {
        const commands = this.commandAccess(caller, input.launch);
        const body = resumeSessionRequest.safeParse(input.body);
        if (!body.success)
          throw new CoreApiError(
            "invalid_request",
            "Invalid session resume request. See the resumeSession schema.",
            400,
          );
        assertPeerOperation(caller, "session");
        const authenticated =
          caller.kind === "peer" ? peerCreator(caller) : undefined;
        const replay = commands.replayResume(
          input.sessionId!,
          body.data,
          input.launch,
          authenticated,
        );
        if (replay) return replay;

        const session = await this.readReadySession(caller, input);
        const authorize = () => {
          this.commandAccess(caller, input.launch);
          if (caller.kind === "peer") {
            if (caller.assertAuthority) caller.assertAuthority();
            else caller.assertActive();
            if (
              !caller.allProjects &&
              !caller.projects.includes(session.projectId)
            )
              throw new CoreApiError(
                "forbidden",
                "Session project authority is no longer active",
                403,
              );
          }
          const reason = input.signal?.reason;
          if (reason instanceof CoreApiError && reason.code === "forbidden")
            throw reason;
          input.authorizeCommand?.(session.projectId);
        };
        input.signal?.throwIfAborted();
        authorize();
        const admitted = commands.replayResume(
          session.id,
          body.data,
          input.launch,
          authenticated,
        );
        if (admitted) return admitted;
        commands.checkResume(session.id);
        const [projects, providers] = await Promise.all([
          this.sources.projects(input.signal),
          this.sources.providers(input.signal),
        ]);
        input.signal?.throwIfAborted();
        authorize();
        const project = projects.items.find(
          (project) => project.id === session.projectId,
        );
        if (!project)
          throw new CoreApiError(
            projects.catalog?.complete === false
              ? "catalog_not_ready"
              : "project_not_found",
            "Session project is not available in this server's catalog",
            projects.catalog?.complete === false ? 503 : 404,
          );
        const attachments = body.data.attachmentIds
          ? await this.attachmentUploads(commands).resolve(
              commands.creator(input.launch, authenticated),
              project.id,
              body.data.attachmentIds,
            )
          : undefined;
        input.signal?.throwIfAborted();
        authorize();
        return commands.resume(
          session,
          project,
          body.data,
          providers.map((provider) => provider.id),
          input.launch,
          authenticated,
          authorize,
          attachments,
        );
      }
      case "createInput": {
        const commands = this.commandAccess(caller, input.launch);
        const body = inputRequest.safeParse(input.body);
        if (!body.success)
          throw new CoreApiError(
            "invalid_request",
            "Invalid queued input request; inspect this operation's schema",
            400,
          );
        const authenticated =
          caller.kind === "peer" ? peerCreator(caller) : undefined;
        const replay = commands.replayInput(
          input.sessionId!,
          body.data,
          input.launch,
          authenticated,
        );
        if (replay) {
          await this.assertReceipt(caller, replay, input.signal);
          return replay;
        }
        const session = await this.readReadySession(caller, input);
        input.signal?.throwIfAborted();
        assertPeerOperation(caller, operation);
        input.authorizeCommand?.(session.projectId);
        const attachments =
          body.data.type === "prompt" && body.data.attachmentIds
            ? await this.attachmentUploads(commands).resolve(
                commands.creator(input.launch, authenticated),
                session.projectId,
                body.data.attachmentIds,
              )
            : undefined;
        input.signal?.throwIfAborted();
        return commands.input(
          session,
          body.data,
          input.launch,
          authenticated,
          () => {
            this.commandAccess(caller, input.launch);
            assertPeerOperation(caller, operation);
            input.authorizeCommand?.(session.projectId);
          },
          attachments,
        );
      }
      case "followReceipt": {
        if (caller.kind === "limited")
          throw new CoreApiError(
            "forbidden",
            "Receipt access requires operator authority",
            403,
          );
        const query = receiptFollowQuery.safeParse(input.query ?? {});
        if (!query.success)
          throw new CoreApiError(
            "invalid_request",
            "Invalid receipt cursor or wait",
            400,
          );
        if (!this.sources.commands)
          throw new CoreApiError("receipt_not_found", "Receipt not found", 404);
        await this.assertReceipt(
          caller,
          this.sources.commands.store.get(input.receiptId!),
          input.signal,
        );
        const followed = await this.sources.commands.follow(
          input.receiptId!,
          query.data,
          caller.kind === "peer"
            ? AbortSignal.any([
                caller.signal,
                ...(input.signal ? [input.signal] : []),
              ])
            : input.signal,
        );
        await this.assertReceipt(
          caller,
          this.sources.commands.store.get(input.receiptId!),
          input.signal,
        );
        return followed;
      }
      case "receipt": {
        if (caller.kind === "limited")
          throw new CoreApiError(
            "forbidden",
            "Receipt access requires operator authority",
            403,
          );
        await this.assertReceipt(
          caller,
          this.sources.commands?.store.get(input.receiptId ?? ""),
          input.signal,
        );
        const receipt = await this.sources.commands?.receipt(
          input.receiptId ?? "",
        );
        if (!receipt)
          throw new CoreApiError("receipt_not_found", "Receipt not found", 404);
        await this.assertReceipt(caller, receipt, input.signal);
        return receipt;
      }
      case "relationships": {
        if (caller.kind === "limited")
          throw new CoreApiError(
            "forbidden",
            "Provenance access requires operator authority",
            403,
          );
        await this.readReadySession(caller, input);
        if (caller.kind === "peer") {
          const creation = this.sources.commands?.store.relationships(
            input.sessionId!,
            0,
            1,
          ).creation;
          return {
            sessionId: input.sessionId!,
            creation:
              creation && this.receiptVisible(caller, creation)
                ? creation
                : null,
            initiated: [],
            nextCursor: null,
          };
        }
        const parsed = relatedQuery.safeParse(input.query ?? {});
        if (!parsed.success)
          throw new CoreApiError(
            "invalid_request",
            "Invalid related relationship query",
            400,
          );
        const related =
          parsed.data.includeRelated === "true"
            ? await this.sources.relationships?.({
                sessionId: input.sessionId!,
                query: {
                  limit: parsed.data.relatedLimit,
                  cursor: parsed.data.relatedCursor,
                  direction: parsed.data.relatedDirection,
                  type: parsed.data.relatedType,
                },
                signal: input.signal,
              })
            : undefined;
        const receipts = this.sources.commands?.store.relationships(
          input.sessionId!,
          Number(query.data.cursor ?? 0),
          Number(query.data.limit ?? 50),
        ) ?? {
          sessionId: input.sessionId!,
          creation: null,
          initiated: [],
          nextCursor: null,
        };
        return { ...receipts, ...(related ? { related } : {}) };
      }
      case "followSession": {
        const parsed = sessionFollowQuery.safeParse(input.query ?? {});
        if (!parsed.success)
          throw new CoreApiError(
            "invalid_request",
            "Invalid session follow cursor or waitMs",
            400,
          );
        const sessionId = input.sessionId!;
        const signal = input.signal;
        const readSession = async () =>
          sessionDetailSchema.parse(
            await this.read("session", caller, {
              ...input,
              query: undefined,
              http: undefined,
              signal,
            }),
          );
        const subscribe = (onChange: () => void) => {
          const cleanups: Array<() => void> = [];
          const releaseAll = () => {
            for (const release of cleanups) {
              try {
                release();
              } catch {
                // Keep cleaning up remaining listeners.
              }
            }
          };
          try {
            const unsubSession = this.sources.subscribeSession?.(
              sessionId,
              onChange,
            );
            if (unsubSession) cleanups.push(unsubSession);
            const launch =
              this.sources.commands?.store.launchingSession(sessionId);
            if (launch) {
              cleanups.push(
                this.sources.commands!.store.subscribe(
                  launch.receipt.id,
                  () => {
                    onChange();
                  },
                ),
              );
            }
            const resuming =
              this.sources.commands?.store.resumingSession(sessionId);
            if (resuming) {
              cleanups.push(
                this.sources.commands!.store.subscribe(resuming.id, () => {
                  onChange();
                }),
              );
            }
          } catch (error) {
            releaseAll();
            throw error;
          }
          return releaseAll;
        };
        return followSession(
          this.serverId,
          readSession,
          subscribe,
          parsed.data,
          signal,
        );
      }
      case "followConversation": {
        const parsed = followQuery.safeParse(input.query ?? {});
        if (!parsed.success)
          throw new CoreApiError(
            "invalid_request",
            "Invalid follow cursor or window",
            400,
          );
        await this.readReadySession(caller, input);
        if (!this.sources.followConversation)
          throw new CoreApiError(
            "conversation_unavailable",
            "Conversation following is not configured",
            503,
          );
        return this.sources.followConversation(
          input.sessionId!,
          parsed.data,
          caller.kind === "peer"
            ? AbortSignal.any([
                caller.signal,
                ...(input.signal ? [input.signal] : []),
              ])
            : input.signal,
        );
      }
      case "conversation": {
        const parsed = conversationQuery.safeParse(input.query ?? {});
        if (!parsed.success)
          throw new CoreApiError(
            "invalid_request",
            "Invalid conversation window",
            400,
          );
        await this.readReadySession(caller, input);
        if (!this.sources.conversation)
          throw new CoreApiError(
            "conversation_unavailable",
            "Conversation source is not configured",
            503,
          );
        return this.sources.conversation(
          input.sessionId!,
          parsed.data,
          caller.kind === "peer"
            ? AbortSignal.any([
                caller.signal,
                ...(input.signal ? [input.signal] : []),
              ])
            : input.signal,
        );
      }
      case "sessions":
      case "session": {
        const allowed = (s: ApiSession) =>
          (visible(s.projectId) ||
            (caller.kind === "limited" &&
              s.createdByUser === caller.username)) &&
          (!query.data.projectId || query.data.projectId === s.projectId);
        const detail = (item: ApiSession, backingStore?: ApiBackingStore) => {
          const inspection = this.sources.sessionInspection?.(item.id);
          const resuming = this.resumingSessionReceipt(caller, item.id);
          const session =
            resuming && (item.state === "idle" || item.state === "not-running")
              ? { ...item, state: "launching" }
              : item;
          return {
            ...session,
            ...(inspection ? sessionInspectionSchema.parse(inspection) : {}),
            ...(backingStore
              ? {
                  backingStore: backingStoreSchema.parse({
                    ...backingStore,
                    serverId: this.serverId,
                  }),
                }
              : {}),
          };
        };
        if (operation === "session" && input.sessionId) {
          const launching = this.launchingSession(caller, input.sessionId);
          if (launching) return launching;
          const found = await this.sources.session?.(
            input.sessionId,
            input.signal,
          );
          if (found && allowed(found.session))
            return detail(found.session, found.backingStore);
          if (this.sources.sessionCatalog)
            throw this.missingSession(
              await this.sources.sessionCatalog(input.signal),
            );
        }
        if (operation === "sessions" && this.sources.sessionPage) {
          const { projectId, label, cursor, limit: pageSize } = query.data;
          const offset = Number(cursor ?? 0);
          const limit = Number(pageSize ?? 50);
          const hidden =
            caller.kind === "limited"
              ? await this.sources.hiddenProjects?.(caller.username)
              : undefined;
          const scope =
            caller.kind === "limited"
              ? {
                  visibleProjects: [
                    ...caller.grants.viewProjects,
                    ...caller.grants.joinProjects,
                    ...caller.grants.newSessionProjects,
                  ],
                  pathAllowsProject: caller.grants.pathGrants?.length
                    ? visible
                    : undefined,
                  creator: caller.username,
                  hiddenProjects: hidden && [...hidden],
                }
              : caller.kind === "peer" && !caller.allProjects
                ? { visibleProjects: caller.projects }
                : {};
          const result = await this.sources.sessionPage(
            { ...scope, projectId, label, offset, limit },
            input.signal,
          );
          return {
            items: result.items.filter(
              (s) => allowed(s) && !hidden?.has(s.projectId),
            ),
            nextCursor: result.hasMore ? String(offset + limit) : null,
            catalog: result.catalog,
          };
        }
        const result = await this.sources.sessions(input.signal);
        const projectsById = new Map<string, string>();
        const ambiguous = new Set<string>();
        for (const item of result.items) {
          const previous = projectsById.get(item.id);
          if (previous !== undefined && previous !== item.projectId)
            ambiguous.add(item.id);
          projectsById.set(item.id, item.projectId);
        }
        const hidden =
          operation === "sessions" && caller.kind === "limited"
            ? await this.sources.hiddenProjects?.(caller.username)
            : undefined;
        const items = result.items.filter(
          (s) =>
            !ambiguous.has(s.id) && allowed(s) && !hidden?.has(s.projectId),
        );
        if (operation === "session") {
          const item = items.find((s) => s.id === input.sessionId);
          if (!item) throw this.missingSession(result.catalog);
          return detail(
            item,
            await this.sources.backingStore?.(item, input.signal),
          );
        }
        const { label } = query.data;
        const unique = [
          ...new Map(items.map((item) => [item.id, item])).values(),
        ].filter((item) => label === undefined || item.labels?.includes(label));
        unique.sort(
          (a, b) =>
            (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
            a.id.localeCompare(b.id),
        );
        return { ...this.page(unique, query.data), catalog: result.catalog };
      }
    }
  }

  private missingSession(catalog?: CatalogState) {
    return catalog?.complete === false
      ? new CoreApiError(
          "catalog_not_ready",
          "Session catalog is not ready",
          503,
        )
      : new CoreApiError("session_not_found", "Session not found", 404);
  }

  private launchingSession(
    caller: ApiPrincipal,
    id: string,
  ): ApiSession | undefined {
    if (caller.kind === "limited") return;
    const launch = this.sources.commands?.store.launchingSession(id);
    if (!launch || !this.receiptVisible(caller, launch.receipt)) return;
    return {
      id,
      projectId: launch.receipt.projectId,
      provider: launch.provider,
      title: null,
      updatedAt: launch.receipt.updatedAt,
      state: "launching",
    };
  }

  private resumingSessionReceipt(
    caller: ApiPrincipal,
    id: string,
  ): ApiReceipt | undefined {
    if (caller.kind === "limited") return;
    const receipt = this.sources.commands?.store.resumingSession(id);
    if (!receipt || !this.receiptVisible(caller, receipt)) return;
    return receipt;
  }

  private async readReadySession(
    caller: ApiPrincipal,
    input: NonNullable<Parameters<CoreApi["read"]>[2]>,
  ) {
    const session = sessionDetailSchema.parse(
      await this.read("session", caller, {
        ...input,
        query: undefined,
        http: undefined,
      }),
    );
    if (
      session.state === "launching" &&
      !this.resumingSessionReceipt(caller, session.id)
    )
      throw new CoreApiError(
        "session_not_ready",
        "Session is launching. Follow the creation receipt for updates.",
        409,
      );
    return session;
  }

  private receiptVisible(caller: ApiPrincipal, receipt: ApiReceipt) {
    return (
      caller.kind !== "peer" ||
      (receipt.creator.principal.kind === "peer" &&
        receipt.creator.serverId === caller.serverId &&
        peerProject(caller, receipt.projectId))
    );
  }
  private async assertReceipt(
    caller: ApiPrincipal,
    receipt?: ApiReceipt,
    signal?: AbortSignal,
  ) {
    if (
      caller.kind === "peer" &&
      (!receipt || !this.receiptVisible(caller, receipt))
    )
      throw new CoreApiError("receipt_not_found", "Receipt not found", 404);
    // Native admission names a session before it starts or refuses it. Until
    // the creation is accepted that session is not established, so it cannot
    // have moved; the creator and project checks above are the whole authority.
    if (
      caller.kind !== "peer" ||
      !receipt?.sessionId ||
      (receipt.kind === "createSession" &&
        ["dispatching", "queued", "failed"].includes(receipt.state))
    )
      return;
    const sessionId = receipt.sessionId;
    try {
      await this.read("session", caller, {
        serverId: this.serverId,
        sessionId,
        signal,
      });
    } catch (error) {
      // An uncertain launch may have named a session that never came to
      // exist. Listed in no project at all, it has no project to protect.
      if (
        !(
          receipt.kind === "createSession" &&
          receipt.state === "uncertain" &&
          error instanceof CoreApiError &&
          error.code === "session_not_found" &&
          !(this.sources.sessionCatalog && this.sources.session
            ? await this.sources.session(sessionId, signal)
            : (await this.sources.sessions(signal)).items.some(
                (session) => session.id === sessionId,
              ))
        )
      )
        throw error;
    }
  }

  private attachmentUploads(commands: SessionCommands) {
    if (!commands.attachmentUploads)
      throw new CoreApiError(
        "controller_unavailable",
        "Attachment staging is unavailable",
        503,
      );
    return commands.attachmentUploads;
  }

  private commandAccess(
    caller: ApiPrincipal,
    launch?: ApiLaunchContext,
  ): SessionCommands {
    const commands = this.sources.commands;
    if (
      caller.kind === "limited" ||
      !commands?.enabled() ||
      (launch && !launch.management)
    )
      throw new CoreApiError(
        "forbidden",
        "Session commands require explicit management enablement and authority",
        403,
      );
    if (launch && !launch.id)
      throw new CoreApiError(
        "identity_pending",
        "Owning session is not bound yet",
        409,
      );
    return commands;
  }
  private page<T>(items: T[], query: PageQuery) {
    const offset = Number(query.cursor ?? 0),
      limit = Number(query.limit ?? 50);
    const end = offset + limit;
    return {
      items: items.slice(offset, end),
      nextCursor: end < items.length ? String(end) : null,
    };
  }
}

/** Transport-neutral controller port; adapters validate operation result schemas. */
export type ApiReadPort = (
  ...args: Parameters<CoreApi["read"]>
) => Promise<unknown>;
