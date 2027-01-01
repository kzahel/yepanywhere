import { z } from "zod";
import { readApiInbox } from "./inbox.js";
import { SessionMetadataRequests } from "./session-metadata-requests.js";
import { backingStoreSchema, type ApiBackingStore } from "./backing-store.js";
import {
  selectionQuery,
  selectionSchema,
  sessionInspectionSchema,
  type ApiSelection,
} from "./selection-contracts.js";
import {
  type ApiProviderUsage,
  usageQueryFields,
} from "./provider-usage-contracts.js";
import { relatedQuery } from "./relationship-graph-contracts.js";
import type { ApiReadInput } from "./read-port.js";
import { receiptFollowQuery } from "./receipt-follow.js";
import { followSession, subscribeSessionChanges } from "./session-follow.js";
import { sessionFollowQuery } from "./session-follow-contracts.js";
import {
  sentCreateSessionRequest,
  inputRequest,
  resumeSessionRequest,
} from "./command-contracts.js";
import type { SessionCommands } from "./session-commands.js";
import { isScheduleOperation } from "./schedule-handlers.js";
import { isWaitOperation } from "./session-wait-handlers.js";
import type { WaitReader } from "./session-wait-access.js";
import type { WaitOperation } from "./session-wait-contracts.js";
import type { ScheduleOperation } from "./schedule-contracts.js";
import { followQuery } from "./conversation.js";
import { conversationReadQuery } from "./conversation-window.js";
import { hasConversationFile } from "../conversation/conversation-files.js";
import {
  SCOPE_WAIT_MS,
  scopeOfFile,
  sessionScopeSchema,
} from "./session-scope.js";
import {
  assertPeerOperation,
  callerSignal,
  peerProject,
  peerCreator,
  projectVisible,
  type ApiPrincipal,
} from "./peer-policy.js";
import type { ApiReceipt } from "./command-contracts.js";
import { authorizedOperations } from "./authorized-operations.js";
import {
  controlSession,
  createInput,
  createSession,
  resumeSession,
  switchRouterAccount,
  uploadAttachment,
  type SessionCommandRequest,
} from "./session-command-operations.js";
import {
  sessionFilter,
  sessionPageScope,
  unambiguousSessions,
} from "./session-visibility.js";
import type { CoreApiSources } from "./sources.js";
import { helpTopicQuery, helpTopics, type HelpTopic } from "./documentation.js";
import {
  API_REVISION,
  apiHelp,
  apiSchema,
  operationIds,
  sessionDetailSchema,
  sessionSchema,
  serverMetadataSchema,
  pageQuery,
  type ApiSession,
  type ApiSessionDetail,
  type CatalogState,
  type Operation,
  type PageQuery,
  type ApiLaunchContext,
} from "./contracts.js";

export type { CoreApiSources } from "./sources.js";
export type { ApiReadPort } from "./read-port.js";
export { CoreApiError } from "./errors.js";
import { CoreApiError } from "./errors.js";
import { searchApiSessions } from "./session-search.js";

const describePrincipal = (principal: ApiPrincipal) =>
  principal.kind === "limited"
    ? { kind: principal.kind, username: principal.username }
    : principal.kind === "peer"
      ? { kind: principal.kind, serverId: principal.serverId }
      : { kind: principal.kind };

/** Reads that show a caller how a session's latest turn ended. */
const SESSION_READS: ReadonlySet<Operation> = new Set([
  "session",
  "sessionScope",
  "conversation",
  "followConversation",
  "followSession",
  "requests",
]);

/** Refuses a limited user; an operator or a granted peer may continue. */
function assertOperator(caller: ApiPrincipal, message: string) {
  if (caller.kind === "limited")
    throw new CoreApiError("forbidden", message, 403);
}

/** Checks the query fields every non-schedule operation shares. */
function parseCommonQuery(
  operation: Operation,
  query: ApiReadInput["query"],
): PageQuery {
  if (query?.projectId !== undefined && operation !== "sessions") {
    throw new CoreApiError(
      "invalid_request",
      "projectId is only supported for the session catalog",
      400,
    );
  }
  const selected = query?.operation;
  if (
    selected !== undefined &&
    (!["help", "schema", "targetHelp", "targetSchema"].includes(operation) ||
      !operationIds.includes(selected as Operation))
  )
    throw new CoreApiError(
      "invalid_request",
      "Unknown or unsupported documentation operation selector",
      400,
    );
  const parsed = pageQuery.safeParse(query ?? {});
  if (!parsed.success)
    throw new CoreApiError(
      "invalid_request",
      "Invalid pagination, projectId, label or boss",
      400,
    );
  return parsed.data;
}

/** The topic guide asked for; every other operation refuses the parameter. */
function parseHelpTopic(
  operation: Operation,
  query: ApiReadInput["query"],
): HelpTopic | undefined {
  const parsed = z.object({ topic: helpTopicQuery }).safeParse(query ?? {});
  const topic = parsed.data?.topic;
  if (!parsed.success || (topic !== undefined && !isHelpOperation(operation)))
    throw new CoreApiError(
      "invalid_request",
      `topic is only supported for help: ${helpTopics.join(", ")}`,
      400,
    );
  if (topic !== undefined && query?.operation !== undefined)
    throw new CoreApiError(
      "invalid_request",
      "Pass either operation or topic, not both",
      400,
    );
  return topic;
}

const isHelpOperation = (operation: Operation) =>
  operation === "help" || operation === "targetHelp";

/** Those with the asked label, newest first. */
function listedSessions(items: ApiSession[], { label }: PageQuery) {
  return items
    .filter((item) => label === undefined || item.labels?.includes(label))
    .sort(
      (a, b) =>
        (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
        a.id.localeCompare(b.id),
    );
}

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
    input: ApiReadInput = {},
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
      if (
        SESSION_READS.has(operation) &&
        caller.kind === "superuser" &&
        input.launch?.id &&
        input.sessionId &&
        // A follow that saw no change returns nothing of the session.
        (result as { changed?: boolean } | null)?.changed !== false
      )
        this.sources.sessionRead?.(input.launch.id, input.sessionId);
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
              sentCreateSessionRequest.parse(input.body),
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
    input: ApiReadInput = {},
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
    for (const filter of ["label", "boss"] as const)
      if (input.query?.[filter] !== undefined && operation !== "sessions")
        throw new CoreApiError(
          "invalid_request",
          `${filter} is only supported for the session catalog`,
          400,
        );
    const topic = parseHelpTopic(operation, input.query);
    if (isScheduleOperation(operation))
      return this.handleSchedule(operation, caller, input);
    if (isWaitOperation(operation))
      return this.handleWait(operation, caller, input);
    if (operation === "inbox" || operation === "followInbox")
      return readApiInbox(
        operation === "followInbox",
        this.serverId,
        this.sources,
        caller,
        input,
        this.waitReader(caller, input.launch),
      );
    if (operation === "searchSessions")
      return searchApiSessions(this.sources, caller, input);
    const query = parseCommonQuery(operation, input.query);
    const selected = input.query?.operation as Operation | undefined;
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
        return apiHelp(selected, this.serverId, topic);
      case "help":
        return apiHelp(selected, undefined, topic);
      case "targetSchema":
      case "schema":
        return apiSchema(Boolean(input.launch), selected);
      case "me":
        return this.describeCaller(caller, input.launch);
      case "servers":
        return { items: [this.describeServer()], nextCursor: null };
      case "server":
        return this.describeServer();
      case "access":
        return {
          principal: describePrincipal(caller),
          scope:
            caller.kind === "superuser" ||
            (caller.kind === "peer" && caller.allProjects)
              ? "all-projects"
              : "project-grants",
          operations: authorizedOperations(caller, input.launch, this.sources),
        };
      case "capabilities":
        return this.describeCapabilities();
      case "selection":
        return this.readSelection(caller, input.query, input.signal);
      case "providerUsage":
        return this.readProviderUsage(caller, input.query);
      case "providers":
        return this.page(await this.sources.providers(input.signal), query);
      case "projects":
        return this.listProjects(caller, query, input.signal);
      case "requests": {
        await this.readReadySession(caller, input);
        return (
          this.sources.commands?.requests(input.sessionId!) ?? { items: [] }
        );
      }
      case "inputs":
        return this.listInputs(caller, input);
      case "respond":
      case "cancel":
      case "stop":
      case "cancelInput":
        return controlSession(operation, this.commandRequest(caller, input));
      case "updateSessionMetadata":
        return this.updateSessionMetadata(caller, input);
      case "switchRouterAccount":
        return switchRouterAccount(this.commandRequest(caller, input));
      case "uploadAttachment":
        return uploadAttachment(this.commandRequest(caller, input));
      case "createSession":
        return createSession(this.commandRequest(caller, input));
      case "resumeSession":
        return resumeSession(this.commandRequest(caller, input));
      case "createInput":
        return createInput(this.commandRequest(caller, input));
      case "followReceipt":
        return this.followReceipt(caller, input);
      case "receipt":
        return this.readReceipt(caller, input);
      case "relationships":
        return this.readRelationships(caller, input, query);
      case "followSession":
        return this.followSessionState(caller, input);
      case "followConversation":
        return this.followConversation(caller, input);
      case "sessionScope":
        return this.readSessionScope(caller, input);
      case "conversation":
        return this.readConversation(caller, input);
      case "sessions":
        return query.boss
          ? this.listSessionsUnderBoss(caller, input, query)
          : this.listSessions(caller, input, query);
      case "session":
        return this.readSessionWithWaits(caller, input, query);
    }
  }

  private handleWait(
    operation: WaitOperation,
    caller: ApiPrincipal,
    input: ApiReadInput,
  ) {
    if (!this.sources.sessionWaits)
      throw new CoreApiError(
        "controller_unavailable",
        "Session waits are unavailable on this server",
        503,
      );
    return this.sources.sessionWaits.handle(operation, {
      ...this.waitReader(caller, input.launch),
      sessionId: input.sessionId!,
      waitId: input.waitId,
      query: input.query,
      body: input.body,
      signal: input.signal,
      // Not lookUpSession: a peer may be granted waits without session reads.
      readSession: () => this.readSession(caller, input, {}),
    });
  }

  private waitReader(
    caller: ApiPrincipal,
    launch: ApiLaunchContext | undefined,
  ): WaitReader {
    return {
      caller,
      launch,
      managementEnabled: () => this.sources.commands?.enabled() ?? false,
      resolveId: (id) => this.sources.commands?.store.resolveId(id) ?? id,
    };
  }

  private async readSessionWithWaits(
    caller: ApiPrincipal,
    input: ApiReadInput,
    query: PageQuery,
  ) {
    const session = await this.readSession(caller, input, query);
    const reader = this.waitReader(caller, input.launch);
    return this.sources.sessionWaits?.withDetail(reader, session) ?? session;
  }

  private withWaitCounts(
    caller: ApiPrincipal,
    launch: ApiLaunchContext | undefined,
    items: ApiSession[],
  ) {
    const reader = this.waitReader(caller, launch);
    return this.sources.sessionWaits?.withCounts(reader, items) ?? items;
  }

  private handleSchedule(
    operation: ScheduleOperation,
    caller: ApiPrincipal,
    input: ApiReadInput,
  ) {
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
          await this.lookUpSession(caller, {
            serverId: input.serverId,
            sessionId,
            signal: input.signal,
          }),
        ),
      projects: (signal) => this.sources.projects(signal),
      providers: (signal) => this.sources.providers(signal),
    });
  }

  private describeServer() {
    return {
      ...serverMetadataSchema.parse(this.sources.serverMetadata?.() ?? {}),
      id: this.serverId,
      local: true as const,
    };
  }

  private describeCaller(caller: ApiPrincipal, launch?: ApiLaunchContext) {
    const self = `/v0/servers/${encodeURIComponent(this.serverId)}`;
    return {
      principal: describePrincipal(caller),
      session: launch ?? null,
      server: this.describeServer(),
      observedAt: new Date().toISOString(),
      links: {
        help: "/v0/help",
        schema: "/v0/schema",
        access: `${self}/access`,
        session: launch?.id
          ? `${self}/sessions/${encodeURIComponent(launch.id)}`
          : null,
      },
    };
  }

  private describeCapabilities() {
    return {
      revision: API_REVISION,
      stability: "unstable",
      operations: operationIds.filter(
        (id) =>
          (this.sources.schedules || !isScheduleOperation(id)) &&
          (this.sources.sessionWaits || !isWaitOperation(id)),
      ),
      peerRouting: false,
      sessionLabels: true,
      sessionLabelFilter: true,
      createSessionWorktree: true,
      sessionBossFilter: this.sources.sessionsUnderBoss !== undefined,
      inputDeliveryDeadline: true,
      ...(this.sources.sessionWaits ? { sessionWaits: true as const } : {}),
      ...(this.sources.peerAuthentication?.()
        ? { peerAuthentication: "refresh-v1" as const }
        : {}),
    };
  }

  private async listProjects(
    caller: ApiPrincipal,
    query: PageQuery,
    signal: AbortSignal | undefined,
  ) {
    const result = await this.sources.projects(signal);
    const hidden =
      caller.kind === "limited"
        ? await this.sources.hiddenProjects?.(caller.username)
        : undefined;
    return {
      ...this.page(
        result.items
          .filter((p) => projectVisible(caller, p.id) && !hidden?.has(p.id))
          .sort((a, b) => a.id.localeCompare(b.id)),
        query,
      ),
      catalog: result.catalog,
    };
  }

  private async listInputs(caller: ApiPrincipal, input: ApiReadInput) {
    assertOperator(caller, "Queued input access requires operator authority");
    await this.readReadySession(caller, input);
    const items =
      this.sources.commands?.inputs(
        input.sessionId!,
        caller.kind !== "peer" || caller.operations.includes("conversation"),
      ) ?? [];
    return { items, nextCursor: null };
  }

  private commandRequest(
    caller: ApiPrincipal,
    input: ApiReadInput,
  ): SessionCommandRequest {
    return {
      caller,
      input,
      sources: this.sources,
      access: () => this.commandAccess(caller, input.launch),
      readSession: () => this.readReadySession(caller, input),
      assertReceipt: (receipt) =>
        this.assertReceipt(caller, receipt, input.signal),
    };
  }

  private updateSessionMetadata(caller: ApiPrincipal, input: ApiReadInput) {
    const authorize = () => {
      input.signal?.throwIfAborted();
      this.commandAccess(caller, input.launch);
      assertPeerOperation(caller, "updateSessionMetadata");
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
      setBoss: this.sources.setSessionBoss,
    });
  }

  private async followReceipt(caller: ApiPrincipal, input: ApiReadInput) {
    assertOperator(caller, "Receipt access requires operator authority");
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
      callerSignal(caller, input.signal),
    );
    await this.assertReceipt(
      caller,
      this.sources.commands.store.get(input.receiptId!),
      input.signal,
    );
    return followed;
  }

  private async readReceipt(caller: ApiPrincipal, input: ApiReadInput) {
    assertOperator(caller, "Receipt access requires operator authority");
    await this.assertReceipt(
      caller,
      this.sources.commands?.store.get(input.receiptId ?? ""),
      input.signal,
    );
    const receipt = await this.sources.commands?.receipt(input.receiptId ?? "");
    if (!receipt)
      throw new CoreApiError("receipt_not_found", "Receipt not found", 404);
    await this.assertReceipt(caller, receipt, input.signal);
    return receipt;
  }

  private async readRelationships(
    caller: ApiPrincipal,
    input: ApiReadInput,
    page: PageQuery,
  ) {
    assertOperator(caller, "Provenance access requires operator authority");
    await this.readReadySession(caller, input);
    const sessionId = input.sessionId!;
    if (caller.kind === "peer") {
      const creation = this.sources.commands?.store.relationships(
        sessionId,
        0,
        1,
      ).creation;
      return {
        sessionId,
        creation:
          creation && this.receiptVisible(caller, creation) ? creation : null,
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
            sessionId,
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
      sessionId,
      Number(page.cursor ?? 0),
      Number(page.limit ?? 50),
    ) ?? {
      sessionId,
      creation: null,
      initiated: [],
      nextCursor: null,
    };
    return { ...receipts, ...(related ? { related } : {}) };
  }

  private followSessionState(caller: ApiPrincipal, input: ApiReadInput) {
    const parsed = sessionFollowQuery.safeParse(input.query ?? {});
    if (!parsed.success)
      throw new CoreApiError(
        "invalid_request",
        "Invalid session follow cursor or waitMs",
        400,
      );
    // The lookup carries no launch, so waits are added here for the caller's.
    const reader = this.waitReader(caller, input.launch);
    const readSession = async () => {
      const {
        pendingWaitCount: _count,
        pendingWaits: _waits,
        ...session
      } = sessionDetailSchema.parse(await this.lookUpSession(caller, input));
      return this.sources.sessionWaits?.withDetail(reader, session) ?? session;
    };
    return followSession(
      this.serverId,
      readSession,
      (onChange) =>
        subscribeSessionChanges(this.sources, input.sessionId!, onChange),
      parsed.data,
      input.signal,
      ({ id }) => this.sources.sessionWaits?.revision(reader, id),
    );
  }

  private async followConversation(caller: ApiPrincipal, input: ApiReadInput) {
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
      callerSignal(caller, input.signal),
    );
  }

  private async readConversation(caller: ApiPrincipal, input: ApiReadInput) {
    const parsed = conversationReadQuery.safeParse(input.query ?? {});
    if (!parsed.success)
      throw new CoreApiError(
        "invalid_request",
        "Invalid conversation window",
        400,
      );
    const { asyncQuestions } = await this.readReadySession(caller, input);
    const { around, before, after, ...query } = parsed.data;
    const signal = callerSignal(caller, input.signal);
    const { conversation, conversationWindow } = this.sources;
    if (!(around === undefined ? conversation : conversationWindow))
      throw new CoreApiError(
        "conversation_unavailable",
        "Conversation source is not configured",
        503,
      );
    if (around !== undefined)
      return conversationWindow!(
        input.sessionId!,
        { around, before, after },
        asyncQuestions?.questions,
        signal,
      );
    return conversation!(input.sessionId!, query, signal);
  }

  private async readSession(
    caller: ApiPrincipal,
    input: ApiReadInput,
    query: PageQuery,
  ) {
    const allowed = sessionFilter(caller, query);
    if (input.sessionId) {
      const launching = this.launchingSession(caller, input.sessionId);
      if (launching) return launching;
      const found = await this.sources.session?.(input.sessionId, input.signal);
      if (found && allowed(found.session))
        return this.sessionDetail(caller, found.session, found);
      if (this.sources.sessionCatalog)
        throw this.missingSession(
          await this.sources.sessionCatalog(input.signal),
        );
    }
    const result = await this.sources.sessions(input.signal);
    const item = unambiguousSessions(result.items)
      .filter(allowed)
      .find((session) => session.id === input.sessionId);
    if (!item) throw this.missingSession(result.catalog);
    return this.sessionDetail(caller, item, {
      backingStore: await this.sources.backingStore?.(item, input.signal),
    });
  }

  private sessionDetail(
    caller: ApiPrincipal,
    item: ApiSession,
    {
      backingStore,
      asyncQuestions,
    }: Pick<ApiSessionDetail, "asyncQuestions"> & {
      backingStore?: ApiBackingStore;
    },
  ) {
    const inspection = this.sources.sessionInspection?.(item.id);
    return {
      ...this.currentSession(caller, item),
      ...(inspection ? sessionInspectionSchema.parse(inspection) : {}),
      ...(asyncQuestions ? { asyncQuestions } : {}),
      ...(backingStore
        ? {
            backingStore: backingStoreSchema.parse({
              ...backingStore,
              serverId: this.serverId,
            }),
          }
        : {}),
    };
  }

  /** The session, or as launching while a resume of it is on its way. */
  private currentSession(caller: ApiPrincipal, item: ApiSession): ApiSession {
    return (item.state === "idle" || item.state === "not-running") &&
      this.resumingSessionReceipt(caller, item.id)
      ? { ...item, state: "launching" }
      : item;
  }

  /** The calling boss's roster, which can cross projects. */
  private async listSessionsUnderBoss(
    caller: ApiPrincipal,
    { launch, signal }: ApiReadInput,
    query: PageQuery,
  ) {
    const bossId = caller.kind === "superuser" ? launch?.id : undefined;
    if (!bossId || !this.sources.sessionsUnderBoss)
      throw new CoreApiError(
        "forbidden",
        "Only a project's boss session has sessions under it",
        403,
      );
    const allowed = sessionFilter(caller, query);
    const under = await Promise.all(
      this.sources
        .sessionsUnderBoss(bossId)
        .map(
          async (id) =>
            this.launchingSession(caller, id) ??
            (await this.sources.session?.(id, signal))?.session,
        ),
    );
    const items = under.flatMap((item) =>
      item && allowed(item) ? [this.currentSession(caller, item)] : [],
    );
    const page = this.page(listedSessions(items, query), query);
    return {
      ...page,
      items: this.withWaitCounts(caller, launch, page.items),
      catalog: await this.sources.sessionCatalog?.(signal),
    };
  }

  private async listSessions(
    caller: ApiPrincipal,
    input: ApiReadInput,
    query: PageQuery,
  ) {
    if (this.sources.sessionPage)
      return this.listSessionPage(caller, input, query);
    const { launch, signal } = input;
    const allowed = sessionFilter(caller, query);
    const result = await this.sources.sessions(signal);
    const hidden =
      caller.kind === "limited"
        ? await this.sources.hiddenProjects?.(caller.username)
        : undefined;
    const items = unambiguousSessions(result.items).filter(
      (session) => allowed(session) && !hidden?.has(session.projectId),
    );
    const unique = listedSessions(
      [...new Map(items.map((item) => [item.id, item])).values()],
      query,
    );
    const page = this.page(unique, query);
    return {
      ...page,
      items: this.withWaitCounts(caller, launch, page.items),
      catalog: result.catalog,
    };
  }

  /** Lists from a source that applies the caller's scope while it pages. */
  private async listSessionPage(
    caller: ApiPrincipal,
    { launch, signal }: ApiReadInput,
    query: PageQuery,
  ) {
    const allowed = sessionFilter(caller, query);
    const { projectId, label, cursor, limit: pageSize } = query;
    const offset = Number(cursor ?? 0);
    const limit = Number(pageSize ?? 50);
    const hidden =
      caller.kind === "limited"
        ? await this.sources.hiddenProjects?.(caller.username)
        : undefined;
    const result = await this.sources.sessionPage!(
      {
        ...sessionPageScope(caller, hidden),
        projectId,
        label,
        offset,
        limit,
      },
      signal,
    );
    return {
      items: this.withWaitCounts(
        caller,
        launch,
        result.items.filter(
          (session) => allowed(session) && !hidden?.has(session.projectId),
        ),
      ),
      nextCursor: result.hasMore ? String(offset + limit) : null,
      catalog: result.catalog,
    };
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

  private async readSessionScope(
    caller: ApiPrincipal,
    input: NonNullable<Parameters<CoreApi["read"]>[2]>,
  ) {
    if (Object.keys(input.query ?? {}).length)
      throw new CoreApiError(
        "invalid_request",
        "This operation takes no parameters",
        400,
      );
    const session = await this.readReadySession(caller, input);
    const state = hasConversationFile(
      session.provider,
      session.backingStore?.path,
    )
      ? await this.sources.conversationFiles?.refresh(
          session.id,
          SCOPE_WAIT_MS,
          input.signal,
        )
      : undefined;
    return sessionScopeSchema.parse({
      ...scopeOfFile(state),
      sessionId: session.id,
      title: session.title,
      provider: session.provider,
      state: session.state,
      transcript: session.backingStore,
    });
  }

  /**
   * A session some other operation needs. Without the caller's launch it does
   * not count as the caller having read that session, which it is not shown.
   */
  private lookUpSession(caller: ApiPrincipal, input: ApiReadInput) {
    return this.read("session", caller, {
      ...input,
      query: undefined,
      http: undefined,
      launch: undefined,
    });
  }

  private async readReadySession(
    caller: ApiPrincipal,
    input: NonNullable<Parameters<CoreApi["read"]>[2]>,
  ) {
    const session = sessionDetailSchema.parse(
      await this.lookUpSession(caller, input),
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
      await this.lookUpSession(caller, {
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
