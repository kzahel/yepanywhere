import {
  attachmentUploadBody,
  attachmentUploadOffset,
} from "./attachment-contracts.js";
import {
  createSessionRequest,
  inputRequest,
  requestIdSchema,
  resumeSessionRequest,
  sentCreateSessionRequest,
  type ApiReceipt,
} from "./command-contracts.js";
import type { ApiSessionDetail } from "./contracts.js";
import { CoreApiError } from "./errors.js";
import {
  assertPeerOperation,
  authenticatedCreator,
  projectVisible,
  type ApiPrincipal,
} from "./peer-policy.js";
import { resolveLaunch } from "./launch-resolution.js";
import type { ApiReadInput } from "./read-port.js";
import { switchRouterAccountRequest } from "./router-account-switch-contracts.js";
import { selectionQuery } from "./selection-contracts.js";
import type { SessionCommands } from "./session-commands.js";
import {
  controlRequest,
  respondRequest,
  type ControlOperation,
} from "./session-control-contracts.js";
import type { CoreApiSources } from "./sources.js";
import {
  assertWorktreeTarget,
  resolveWorktreeTarget,
} from "./worktree-target.js";

/** One caller's command and the dispatcher checks it runs under. */
export interface SessionCommandRequest {
  readonly caller: ApiPrincipal;
  readonly input: ApiReadInput;
  readonly sources: Pick<
    CoreApiSources,
    | "launchDefaults"
    | "mayFoldWorktree"
    | "projects"
    | "providers"
    | "selection"
    | "sessionWaits"
  >;
  /**
   * The command owner, or a refusal. Authority can be revoked during any
   * asynchronous read, so call this again before acting on the result.
   */
  access(): SessionCommands;
  readSession(): Promise<ApiSessionDetail>;
  assertReceipt(receipt: ApiReceipt): Promise<void>;
}

function attachmentUploads(commands: SessionCommands) {
  if (!commands.attachmentUploads)
    throw new CoreApiError(
      "controller_unavailable",
      "Attachment staging is unavailable",
      503,
    );
  return commands.attachmentUploads;
}

function resolveAttachments(
  { caller, input }: SessionCommandRequest,
  commands: SessionCommands,
  projectId: string,
  attachmentIds: string[],
) {
  return attachmentUploads(commands).resolve(
    commands.creator(input.launch, authenticatedCreator(caller)),
    projectId,
    attachmentIds,
  );
}

function catalogProject(
  projects: Awaited<ReturnType<CoreApiSources["projects"]>>,
  projectId: string,
  unavailable: string,
) {
  const project = projects.items.find((project) => project.id === projectId);
  if (project) return project;
  const incomplete = projects.catalog?.complete === false;
  throw new CoreApiError(
    incomplete ? "catalog_not_ready" : "project_not_found",
    unavailable,
    incomplete ? 503 : 404,
  );
}

function assertPeerAuthority(caller: ApiPrincipal) {
  if (caller.kind !== "peer") return;
  if (caller.assertAuthority) caller.assertAuthority();
  else caller.assertActive();
}

/** Raises a revocation that ended the request, but not an ordinary cancel. */
function throwIfRevoked(signal: AbortSignal | undefined) {
  const reason = signal?.reason;
  if (reason instanceof CoreApiError && reason.code === "forbidden")
    throw reason;
}

export async function controlSession(
  operation: ControlOperation,
  request: SessionCommandRequest,
) {
  const { caller, input } = request;
  const commands = request.access();
  const parsed = (
    operation === "respond" ? respondRequest : controlRequest
  ).safeParse(input.body);
  if (!parsed.success)
    throw new CoreApiError(
      "invalid_request",
      "Invalid session control body",
      400,
    );
  const session = await request.readSession();
  // The lookup is asynchronous; recheck authority that may have been
  // revoked while it ran, as creation and prompts do.
  input.signal?.throwIfAborted();
  request.access();
  assertPeerOperation(caller, operation);
  const receipt = await commands.control(
    operation,
    session,
    parsed.data,
    operation === "cancelInput" ? input.inputId : input.pendingRequestId,
    input.launch,
    authenticatedCreator(caller),
  );
  await request.assertReceipt(receipt);
  return receipt;
}

export async function switchRouterAccount(request: SessionCommandRequest) {
  const { caller, input } = request;
  const commands = request.access();
  const parsed = switchRouterAccountRequest.safeParse(input.body);
  if (!parsed.success)
    throw new CoreApiError(
      "invalid_request",
      "Choose a valid router pool and account, or specify direct: true",
      400,
    );
  const session = await request.readSession();
  input.signal?.throwIfAborted();
  request.access();
  assertPeerOperation(caller, "switchRouterAccount");
  const receipt = commands.switchRouterAccount(
    session,
    parsed.data,
    input.launch,
    authenticatedCreator(caller),
  );
  await request.assertReceipt(receipt);
  return receipt;
}

export async function uploadAttachment(request: SessionCommandRequest) {
  const { caller, input } = request;
  const commands = request.access();
  const uploads = attachmentUploads(commands);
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
  if (!projectVisible(caller, projectId))
    throw new CoreApiError("project_not_found", "Project not found", 404);
  catalogProject(
    await request.sources.projects(input.signal),
    projectId,
    "Project is not available in this server's catalog",
  );
  assertPeerOperation(caller, "uploadAttachment");
  const authorize = () => {
    request.access();
    assertPeerAuthority(caller);
    throwIfRevoked(input.signal);
  };
  const { requestId, ...chunk } = parsed.data;
  return uploads.upload(
    commands.creator(input.launch, authenticatedCreator(caller)),
    projectId,
    requestId,
    Number(offset.data),
    chunk,
    authorize,
    input.signal,
  );
}

export async function createSession(request: SessionCommandRequest) {
  const { caller, input, sources } = request;
  const commands = request.access();
  const sent = sentCreateSessionRequest.safeParse(input.body);
  const invalid = () =>
    new CoreApiError(
      "invalid_request",
      "Invalid native session creation request; inspect this operation's schema",
      400,
    );
  if (!sent.success) throw invalid();
  if (!projectVisible(caller, sent.data.projectId))
    throw new CoreApiError("project_not_found", "Project not found", 404);
  const authenticated = authenticatedCreator(caller);
  const replay = commands.replayCreate(
    sent.data,
    input.launch,
    authenticated,
    true,
  );
  if (replay) {
    await request.assertReceipt(replay);
    return replay;
  }
  const [projects, providers] = await Promise.all([
    sources.projects(input.signal),
    sources.providers(input.signal),
  ]);
  const body = createSessionRequest.safeParse(
    await resolveLaunch(input.body as Record<string, unknown>, {
      ...sources.launchDefaults?.(input.launch?.id ?? undefined),
      providers,
      catalog: async (provider) =>
        (
          await sources
            .selection?.(
              selectionQuery.parse({ provider, routing: "direct" }),
              input.signal,
            )
            .catch(() => undefined)
        )?.models,
    }),
  );
  if (!body.success) throw invalid();
  const project = catalogProject(
    projects,
    body.data.projectId,
    "Project is not available in this server's catalog",
  );
  if (!providers.some((provider) => provider.id === body.data.provider))
    throw new CoreApiError(
      "invalid_request",
      "Provider is not configured on this server",
      400,
    );
  const worktreePath =
    body.data.worktreePath === undefined
      ? undefined
      : await resolveWorktreeTarget(
          project.path,
          body.data.worktreePath,
          sources.mayFoldWorktree,
        );
  input.signal?.throwIfAborted();
  assertPeerOperation(caller, "createSession");
  const attachments = body.data.attachmentIds
    ? await resolveAttachments(
        request,
        commands,
        project.id,
        body.data.attachmentIds,
      )
    : undefined;
  input.signal?.throwIfAborted();
  input.authorizeCommand?.(project.id);
  return commands.create(
    project,
    { ...body.data, worktreePath },
    input.launch,
    authenticated,
    async () => {
      if (worktreePath !== undefined)
        await assertWorktreeTarget(
          project.path,
          worktreePath,
          sources.mayFoldWorktree,
        );
      request.access();
      assertPeerOperation(caller, "createSession");
      input.authorizeCommand?.(project.id);
      if (!projectVisible(caller, project.id))
        throw new CoreApiError(
          "forbidden",
          "Project creation authority is no longer active",
          403,
        );
    },
    attachments,
    sent.data,
  );
}

export async function resumeSession(request: SessionCommandRequest) {
  const { caller, input, sources } = request;
  const commands = request.access();
  const body = resumeSessionRequest.safeParse(input.body);
  if (!body.success)
    throw new CoreApiError(
      "invalid_request",
      "Invalid session resume request. See the resumeSession schema.",
      400,
    );
  assertPeerOperation(caller, "session");
  const authenticated = authenticatedCreator(caller);
  const replay = commands.replayResume(
    input.sessionId!,
    body.data,
    input.launch,
    authenticated,
  );
  if (replay) return replay;

  const session = await request.readSession();
  const authorize = () => {
    request.access();
    assertPeerAuthority(caller);
    if (
      caller.kind === "peer" &&
      !caller.allProjects &&
      !caller.projects.includes(session.projectId)
    )
      throw new CoreApiError(
        "forbidden",
        "Session project authority is no longer active",
        403,
      );
    throwIfRevoked(input.signal);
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
    sources.projects(input.signal),
    sources.providers(input.signal),
  ]);
  input.signal?.throwIfAborted();
  authorize();
  const project = catalogProject(
    projects,
    session.projectId,
    "Session project is not available in this server's catalog",
  );
  const attachments = body.data.attachmentIds
    ? await resolveAttachments(
        request,
        commands,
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

export async function createInput(request: SessionCommandRequest) {
  const { caller, input } = request;
  const commands = request.access();
  const body = inputRequest.safeParse(input.body);
  if (!body.success)
    throw new CoreApiError(
      "invalid_request",
      "Invalid queued input request; inspect this operation's schema",
      400,
    );
  const authenticated = authenticatedCreator(caller);
  const replay = commands.replayInput(
    input.sessionId!,
    body.data,
    input.launch,
    authenticated,
  );
  if (replay) {
    await request.assertReceipt(replay);
    return replay;
  }
  const session = await request.readSession();
  input.signal?.throwIfAborted();
  assertPeerOperation(caller, "createInput");
  input.authorizeCommand?.(session.projectId);
  const attachments =
    body.data.type === "prompt" && body.data.attachmentIds
      ? await resolveAttachments(
          request,
          commands,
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
      request.access();
      assertPeerOperation(caller, "createInput");
      input.authorizeCommand?.(session.projectId);
    },
    attachments,
    (receiptId) => {
      if (body.data.resolvesWaitIds)
        request.sources.sessionWaits?.resolveByInput(
          session.id,
          body.data.resolvesWaitIds,
          receiptId,
        );
    },
  );
}
