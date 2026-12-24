import type { SessionCreationStore } from "../sessions/SessionCreationStore.js";
import { parseCreationProvenance } from "../sessions/creation-provenance.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import {
  type CreateProjectQueueItemRequest,
  type ProjectQueueChangedEvent,
  type ProjectQueueCreatedFrom,
  type ProjectQueueDispatchPauseReason,
  type ProjectQueueDispatchState,
  type ProjectQueueItem,
  type ProjectQueueItemSummary,
  type ProjectQueueMessage,
  type ProjectQueueResponse,
  type ProjectQueueStagedAttachments,
  type ProjectQueueTarget,
  type SessionCreationProvenance,
  type UpdateProjectQueueItemRequest,
  type UrlProjectId,
  isUrlProjectId,
} from "@yep-anywhere/shared";
import type {
  AttachmentStagingService,
  PreparedQueueAttachmentTransfer,
} from "../uploads/AttachmentStagingService.js";
import type { EventBus } from "../watcher/EventBus.js";
import {
  normalizeMessage,
  queuedYaCommandToRun,
  withDerivedYaCommand,
} from "./project-queue-message.js";
import {
  assertTargetProviderSupported,
  isRecord,
  normalizeStoredTarget,
  normalizeTarget,
  optionalNonNegativeInteger,
  optionalString,
  ProjectQueueValidationError,
} from "./project-queue-target.js";
import { writeFileAtomically } from "../utils/writeFileAtomically.js";

export { ProjectQueueValidationError } from "./project-queue-target.js";

const CURRENT_VERSION = 3;
const MAX_MESSAGE_PREVIEW_LENGTH = 180;
const MAX_AUTOMATIC_STARTUP_FAILURES = 3;
const RUNNING_DISPATCH_STATE: ProjectQueueDispatchState = { status: "running" };

interface StoredProjectQueueItem extends ProjectQueueItem {
  /** Internal consecutive provider-startup failures for this exact item. */
  startupFailureCount?: number;
}

interface ProjectQueueState {
  version: number;
  items: StoredProjectQueueItem[];
  dispatchState: ProjectQueueDispatchState;
}

interface PreparedProjectQueueMessage {
  message: ProjectQueueMessage;
  commit: () => void;
  rollback: () => Promise<void>;
}

export interface ProjectQueueServiceOptions {
  dataDir: string;
  eventBus?: EventBus;
  attachmentStagingService?: AttachmentStagingService;
}

/** A well-formed item the queuing user's launch policy does not allow. */
export class ProjectQueueLaunchRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectQueueLaunchRefusedError";
  }
}

/**
 * Checks, and may adjust in place, the normalized target and message of an
 * item being queued or edited; returns a refusal reason or null.
 */
export type ProjectQueueLaunchPolicy = (draft: {
  target: ProjectQueueTarget;
  message: ProjectQueueMessage;
}) => string | null;

/**
 * The staging store holding an item's attachments: the draft store of the
 * account that queued it, which is the root store for the superuser. Only
 * that one store is ever consulted, so a reference staged by another
 * account is simply not found (topics/project-queue.md § Attachments).
 */
export function queueItemAttachmentStore(
  staging: AttachmentStagingService,
  item: Pick<ProjectQueueItem, "createdByUser">,
): AttachmentStagingService {
  return staging.forUser(item.createdByUser ?? null);
}

function applyLaunchPolicy(
  policy: ProjectQueueLaunchPolicy | undefined,
  draft: { target: ProjectQueueTarget; message: ProjectQueueMessage },
): void {
  const refusal = policy?.(draft);
  if (refusal) throw new ProjectQueueLaunchRefusedError(refusal);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function dispatchStatesEqual(
  a: ProjectQueueDispatchState | undefined,
  b: ProjectQueueDispatchState | undefined,
): boolean {
  return JSON.stringify(a ?? RUNNING_DISPATCH_STATE) === JSON.stringify(b);
}

function normalizeDispatchState(
  raw: unknown,
  hasItems: boolean,
): ProjectQueueDispatchState {
  if (!hasItems) return RUNNING_DISPATCH_STATE;
  if (isRecord(raw) && raw.status === "paused") {
    const reason =
      raw.reason === "manual" || raw.reason === "restart"
        ? raw.reason
        : undefined;
    const pausedAt =
      typeof raw.pausedAt === "string" && raw.pausedAt.trim()
        ? raw.pausedAt
        : undefined;
    if (reason && pausedAt) {
      return { status: "paused", reason, pausedAt };
    }
  }
  return {
    status: "paused",
    reason: "restart",
    pausedAt: new Date().toISOString(),
  };
}

function normalizeCreatedFrom(
  raw: unknown,
): ProjectQueueCreatedFrom | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new ProjectQueueValidationError("createdFrom must be an object");
  }
  const sessionId = optionalString(raw.sessionId, "createdFrom.sessionId");
  const client = optionalString(raw.client, "createdFrom.client");
  if (
    client !== undefined &&
    client !== "toolbar" &&
    client !== "projects-page" &&
    client !== "new-session"
  ) {
    throw new ProjectQueueValidationError("createdFrom.client is invalid");
  }
  if (!sessionId && !client) return undefined;
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(client ? { client } : {}),
  };
}

function normalizeProjectQueueItem(
  raw: unknown,
): StoredProjectQueueItem | null {
  if (!isRecord(raw)) return null;
  try {
    const id = optionalString(raw.id, "id") ?? randomUUID();
    const projectId = optionalString(raw.projectId, "projectId");
    const projectPath = optionalString(raw.projectPath, "projectPath");
    if (!projectId || !isUrlProjectId(projectId) || !projectPath) {
      return null;
    }

    const createdAt =
      optionalString(raw.createdAt, "createdAt") ?? new Date().toISOString();
    const updatedAt = optionalString(raw.updatedAt, "updatedAt") ?? createdAt;
    const rawStatus = optionalString(raw.status, "status");
    let status: StoredProjectQueueItem["status"] =
      rawStatus === "failed"
        ? "failed"
        : // A restart means no dispatch is in progress anymore.
          "queued";
    let lastError = optionalString(raw.lastError, "lastError");

    const target = normalizeStoredTarget(raw.target);
    let message = normalizeMessage(raw.message);
    try {
      message = withDerivedYaCommand(target, message);
      assertTargetProviderSupported(target);
    } catch (error) {
      // Kept rather than dropped so the user can still read or edit it;
      // dispatch refuses the same inconsistency if it is retried unchanged.
      if (!(error instanceof ProjectQueueValidationError)) throw error;
      status = "failed";
      lastError = error.message;
    }

    return {
      id,
      projectId,
      projectPath,
      target,
      message,
      createdAt,
      updatedAt,
      createdFrom: normalizeCreatedFrom(raw.createdFrom),
      creationProvenance: parseCreationProvenance(raw.creationProvenance),
      creationSessionId: optionalString(
        raw.creationSessionId,
        "creationSessionId",
      ),
      creationRetryId: optionalString(raw.creationRetryId, "creationRetryId"),
      createdByUser: optionalString(raw.createdByUser, "createdByUser"),
      status,
      lastError,
      lastAttemptAt: optionalString(raw.lastAttemptAt, "lastAttemptAt"),
      startupFailureCount: optionalNonNegativeInteger(raw.startupFailureCount),
    };
  } catch {
    return null;
  }
}

function summarizeItem(item: ProjectQueueItem): ProjectQueueItemSummary {
  const attachmentCount =
    (item.message.attachments?.length ?? 0) +
    (item.message.stagedAttachments?.refs.length ?? 0);
  const previewText = item.message.text.trim();
  return {
    id: item.id,
    projectId: item.projectId,
    target: item.target,
    messagePreview:
      previewText.length > MAX_MESSAGE_PREVIEW_LENGTH
        ? `${previewText.slice(0, MAX_MESSAGE_PREVIEW_LENGTH - 3)}...`
        : previewText,
    message: item.message,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    createdFrom: item.createdFrom,
    ...(item.creationProvenance
      ? { creationProvenance: { ...item.creationProvenance } }
      : {}),
    ...(item.createdByUser ? { createdByUser: item.createdByUser } : {}),
    status: item.status,
    attachmentCount,
    ...(item.creationSessionId
      ? { creationSessionId: item.creationSessionId }
      : {}),
    lastError: item.lastError,
    lastAttemptAt: item.lastAttemptAt,
  };
}

function cloneItem(item: ProjectQueueItem): ProjectQueueItem {
  return {
    ...item,
    target: { ...item.target },
    message: {
      ...item.message,
      ...(item.message.attachments
        ? { attachments: item.message.attachments.map((file) => ({ ...file })) }
        : {}),
      ...(item.message.stagedAttachments
        ? {
            stagedAttachments: {
              ...item.message.stagedAttachments,
              refs: item.message.stagedAttachments.refs.map((ref) => ({
                ...ref,
              })),
            },
          }
        : {}),
      ...(item.message.metadata
        ? { metadata: { ...item.message.metadata } }
        : {}),
    },
    ...(item.createdFrom ? { createdFrom: { ...item.createdFrom } } : {}),
    ...(item.creationProvenance
      ? { creationProvenance: { ...item.creationProvenance } }
      : {}),
  };
}

export function projectQueueCreationRequestId(itemId: string): string {
  return `project-queue-${itemId}`;
}

export class ProjectQueueService {
  private dataDir: string;
  private filePath: string;
  private state: ProjectQueueState = {
    version: CURRENT_VERSION,
    items: [],
    dispatchState: RUNNING_DISPATCH_STATE,
  };
  private initialized = false;
  private creationStore?: SessionCreationStore;
  private creationGeneration = -1;

  private mutationQueue: Promise<void> = Promise.resolve();
  private attachmentStagingService?: AttachmentStagingService;

  constructor(private options: ProjectQueueServiceOptions) {
    this.dataDir = options.dataDir;
    this.filePath = path.join(this.dataDir, "project-queues.json");
    this.attachmentStagingService = options.attachmentStagingService;
  }

  setAttachmentStagingService(
    attachmentStagingService: AttachmentStagingService | undefined,
  ): void {
    this.attachmentStagingService = attachmentStagingService;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const content = await fs.readFile(this.filePath, "utf-8");
      const parsed = JSON.parse(content) as Partial<ProjectQueueState>;
      const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
      const items = rawItems
        .map(normalizeProjectQueueItem)
        .filter((item): item is ProjectQueueItem => item !== null);
      const dispatchState = normalizeDispatchState(
        parsed.dispatchState,
        items.length > 0,
      );
      this.state = {
        version: CURRENT_VERSION,
        items,
        dispatchState,
      };
      const needsSave =
        parsed.version !== CURRENT_VERSION ||
        items.length !== rawItems.length ||
        !dispatchStatesEqual(
          dispatchState,
          parsed.dispatchState as ProjectQueueDispatchState | undefined,
        ) ||
        rawItems.some(
          (item) =>
            isRecord(item) &&
            item.status !== undefined &&
            item.status !== "queued" &&
            item.status !== "failed",
        );
      if (needsSave) {
        await this.save();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(
          "[ProjectQueueService] Failed to load project queues, starting fresh:",
          error,
        );
      }
      this.state = {
        version: CURRENT_VERSION,
        items: [],
        dispatchState: RUNNING_DISPATCH_STATE,
      };
    }
    this.initialized = true;
    this.creationGeneration = -1;
    this.reconcileCreationAssociations();
  }

  attachCreationStore(store: SessionCreationStore | undefined): void {
    this.creationStore = store;
    this.creationGeneration = -1;
    this.reconcileCreationAssociations();
  }

  /** Queue backlog only, compact indexed reads when the durable control generation changes. */
  private reconcileCreationAssociations(): void {
    const store = this.creationStore;
    if (!store) return;
    const generation = store.generation;
    if (generation === this.creationGeneration) return;
    for (const item of this.state.items) {
      if (item.creationSessionId) continue;
      const sessionId = store.getPublicSessionId(
        item.createdByUser
          ? { kind: "limited", username: item.createdByUser }
          : { kind: "superuser" },
        projectQueueCreationRequestId(item.id),
      );
      if (sessionId) item.creationSessionId = sessionId;
    }
    this.creationGeneration = generation;
  }

  listProject(projectId: UrlProjectId): ProjectQueueResponse {
    this.ensureInitialized();
    this.reconcileCreationAssociations();
    return {
      projectId,
      items: this.state.items
        .filter((item) => item.projectId === projectId)
        .map(summarizeItem),
      dispatchState: this.state.dispatchState,
    };
  }

  listAll(): ProjectQueueItemSummary[] {
    this.ensureInitialized();
    this.reconcileCreationAssociations();
    return this.state.items.map(summarizeItem);
  }

  getDispatchState(): ProjectQueueDispatchState {
    this.ensureInitialized();
    return this.state.dispatchState;
  }

  isDispatchPaused(): boolean {
    this.ensureInitialized();
    return this.state.dispatchState.status === "paused";
  }

  getProjectIdsWithDispatchableItems(): UrlProjectId[] {
    this.ensureInitialized();
    if (this.isDispatchPaused()) return [];
    const projectIds = new Set<UrlProjectId>();
    for (const item of this.state.items) {
      if (projectIds.has(item.projectId)) continue;
      const first = this.state.items.find(
        (candidate) => candidate.projectId === item.projectId,
      );
      if (first?.status === "queued") {
        projectIds.add(item.projectId);
      }
    }
    return [...projectIds];
  }

  hasDispatchableItem(projectId: UrlProjectId): boolean {
    this.ensureInitialized();
    if (this.isDispatchPaused()) return false;
    return (
      this.state.items.find((item) => item.projectId === projectId)?.status ===
      "queued"
    );
  }

  async pauseDispatch(
    reason: ProjectQueueDispatchPauseReason = "manual",
  ): Promise<ProjectQueueDispatchState> {
    return this.withMutation(async () => {
      this.ensureInitialized();
      if (this.state.items.length === 0) {
        throw new ProjectQueueValidationError(
          "Cannot pause an empty Project Queue",
        );
      }
      this.state.dispatchState = {
        status: "paused",
        reason,
        pausedAt: new Date().toISOString(),
      };
      await this.save();
      this.emitAllProjectChanges("paused");
      return this.state.dispatchState;
    });
  }

  async resumeDispatch(): Promise<ProjectQueueDispatchState> {
    return this.withMutation(async () => {
      this.ensureInitialized();
      this.state.dispatchState = RUNNING_DISPATCH_STATE;
      await this.save();
      this.emitAllProjectChanges("resumed");
      return this.state.dispatchState;
    });
  }

  async createItem(params: {
    projectId: UrlProjectId;
    projectPath: string;
    request: CreateProjectQueueItemRequest;
    /** Normalized at request ingress, independently of creator authority. */
    creationProvenance: SessionCreationProvenance;
    /** The limited user queuing it; absent for the superuser. */
    createdByUser?: string;
    launchPolicy?: ProjectQueueLaunchPolicy;
  }): Promise<ProjectQueueItemSummary> {
    return this.withMutation(async () => {
      this.ensureInitialized();
      const creationProvenance = parseCreationProvenance(
        params.creationProvenance,
      );
      if (!creationProvenance)
        throw new ProjectQueueValidationError(
          "Creation provenance is required",
        );
      const now = new Date().toISOString();
      const itemId = randomUUID();
      const target = normalizeTarget(params.request.target);
      const normalizedMessage = withDerivedYaCommand(
        target,
        normalizeMessage(params.request.message),
      );
      applyLaunchPolicy(params.launchPolicy, {
        target,
        message: normalizedMessage,
      });
      const createdFrom = normalizeCreatedFrom(params.request.createdFrom);
      const preparedMessage = await this.prepareMessageForItem(
        { id: itemId, createdByUser: params.createdByUser },
        normalizedMessage,
        { editor: params.createdByUser },
      );
      const item: ProjectQueueItem = {
        id: itemId,
        projectId: params.projectId,
        projectPath: params.projectPath,
        target,
        message: preparedMessage.message,
        createdAt: now,
        updatedAt: now,
        createdFrom,
        creationProvenance,
        ...(params.createdByUser
          ? { createdByUser: params.createdByUser }
          : {}),
        status: "queued",
      };
      this.state.items.push(item);
      try {
        await this.save();
        preparedMessage.commit();
      } catch (error) {
        this.state.items.pop();
        await this.rollbackPreparedMessage(preparedMessage, error);
      }
      this.emitChange(params.projectId, "created", item.id);
      return summarizeItem(item);
    });
  }

  async updateItem(
    projectId: UrlProjectId,
    itemId: string,
    request: UpdateProjectQueueItemRequest,
    options: {
      launchPolicy?: ProjectQueueLaunchPolicy;
      /**
       * The limited user making the edit; absent for the superuser. Newly
       * added drafts are looked up in this account's store only.
       */
      editor?: string;
    } = {},
  ): Promise<ProjectQueueItemSummary | null> {
    const { launchPolicy, editor } = options;
    return this.withMutation(async () => {
      this.ensureInitialized();
      this.reconcileCreationAssociations();
      const index = this.findProjectItemIndex(projectId, itemId);
      if (index === -1) return null;
      const existing = this.state.items[index]!;
      if (existing.status === "dispatching") {
        throw new ProjectQueueValidationError(
          "Cannot update an item while it is dispatching",
        );
      }
      if (existing.creationSessionId)
        throw new ProjectQueueValidationError(
          "This item has an admitted session; open it or queue changed input as a new item",
        );
      const normalizedTarget =
        request.target !== undefined
          ? normalizeTarget(request.target)
          : undefined;
      // Judged against the item as it will be: a retarget alone can make a
      // queued command undeliverable.
      const nextTarget = normalizedTarget ?? existing.target;
      const normalizedMessage =
        request.message !== undefined
          ? withDerivedYaCommand(nextTarget, normalizeMessage(request.message))
          : undefined;
      if (!normalizedMessage) {
        queuedYaCommandToRun({ target: nextTarget, message: existing.message });
      }
      applyLaunchPolicy(launchPolicy, {
        target: normalizedTarget ?? { ...existing.target },
        message: normalizedMessage ?? existing.message,
      });
      const preparedMessage = normalizedMessage
        ? await this.prepareMessageForItem(existing, normalizedMessage, {
            existing: existing.message.stagedAttachments,
            editor,
          })
        : undefined;
      const updated: StoredProjectQueueItem = {
        ...existing,
        ...(normalizedTarget ? { target: normalizedTarget } : {}),
        ...(preparedMessage ? { message: preparedMessage.message } : {}),
        status: existing.status === "failed" ? "queued" : existing.status,
        lastError: undefined,
        startupFailureCount: undefined,
        updatedAt: new Date().toISOString(),
      };
      const previousDispatchState = this.state.dispatchState;
      const resumedDispatch = this.resumeDispatchForItemAction();
      this.state.items[index] = updated;
      try {
        await this.save();
        preparedMessage?.commit();
      } catch (error) {
        this.state.items[index] = existing;
        this.state.dispatchState = previousDispatchState;
        if (preparedMessage) {
          await this.rollbackPreparedMessage(preparedMessage, error);
        }
        throw error;
      }
      if (request.message !== undefined) {
        await this.cleanupReplacedQueueAttachments(
          existing,
          existing.message.stagedAttachments,
          updated.message.stagedAttachments,
        );
      }
      this.emitItemActionChange(projectId, "updated", itemId, resumedDispatch);
      return summarizeItem(updated);
    });
  }

  async deleteItem(projectId: UrlProjectId, itemId: string): Promise<boolean> {
    return this.withMutation(async () => {
      this.ensureInitialized();
      this.reconcileCreationAssociations();
      const index = this.findProjectItemIndex(projectId, itemId);
      if (index === -1) return false;
      if (this.state.items[index]?.status === "dispatching") {
        throw new ProjectQueueValidationError(
          "Cannot delete an item while it is dispatching",
        );
      }
      const resumedDispatch = this.resumeDispatchForItemAction();
      const [deleted] = this.state.items.splice(index, 1);
      this.clearDispatchPauseIfEmpty();
      await this.save();
      await this.cleanupQueueAttachments(deleted);
      this.emitItemActionChange(projectId, "deleted", itemId, resumedDispatch);
      return true;
    });
  }

  async retryItem(
    projectId: UrlProjectId,
    itemId: string,
  ): Promise<ProjectQueueItemSummary | null> {
    return this.withMutation(async () => {
      this.ensureInitialized();
      this.reconcileCreationAssociations();
      const index = this.findProjectItemIndex(projectId, itemId);
      if (index === -1) return null;
      const existing = this.state.items[index]!;
      if (existing.status === "dispatching") {
        throw new ProjectQueueValidationError(
          "Cannot retry an item while it is dispatching",
        );
      }
      const updated: StoredProjectQueueItem = {
        ...existing,
        status: "queued",
        lastError: undefined,
        creationRetryId: randomUUID(),
        startupFailureCount: undefined,
        updatedAt: new Date().toISOString(),
      };
      const resumedDispatch = this.resumeDispatchForItemAction();
      this.state.items[index] = updated;
      await this.save();
      this.emitItemActionChange(projectId, "retry", itemId, resumedDispatch);
      return summarizeItem(updated);
    });
  }

  async moveItemToTop(
    projectId: UrlProjectId,
    itemId: string,
  ): Promise<ProjectQueueItemSummary | null> {
    return this.withMutation(async () => {
      this.ensureInitialized();
      this.reconcileCreationAssociations();
      const index = this.findProjectItemIndex(projectId, itemId);
      if (index === -1) return null;
      const existing = this.state.items[index]!;
      if (existing.status === "dispatching") {
        throw new ProjectQueueValidationError(
          "Cannot reorder an item while it is dispatching",
        );
      }

      const projectIndexes = this.getProjectItemIndexes(projectId);
      const projectItems = projectIndexes.map(
        (projectIndex) => this.state.items[projectIndex]!,
      );
      const originalIds = projectItems.map((item) => item.id);
      const projectItemIndex = projectItems.findIndex(
        (item) => item.id === itemId,
      );
      if (projectItemIndex === -1) return null;

      const [removed] = projectItems.splice(projectItemIndex, 1);
      const moved: ProjectQueueItem = {
        ...removed!,
        updatedAt: new Date().toISOString(),
      };
      const firstMovableIndex = projectItems.findIndex(
        (item) => item.status !== "dispatching",
      );
      projectItems.splice(
        firstMovableIndex === -1 ? projectItems.length : firstMovableIndex,
        0,
        moved,
      );

      const reordered = projectItems.some(
        (item, position) => item.id !== originalIds[position],
      );
      const resumedDispatch = this.resumeDispatchForItemAction();
      if (!reordered) {
        if (resumedDispatch) {
          await this.save();
          this.emitAllProjectChanges("resumed");
        }
        return summarizeItem(existing);
      }

      for (const [position, projectIndex] of projectIndexes.entries()) {
        this.state.items[projectIndex] = projectItems[position]!;
      }
      await this.save();
      this.emitItemActionChange(
        projectId,
        "reordered",
        itemId,
        resumedDispatch,
      );
      return summarizeItem(moved);
    });
  }

  /** Persist association before native effects; the deterministic admission key repairs crash gaps. */
  async recordSessionCreation(
    projectId: UrlProjectId,
    itemId: string,
    sessionId: string,
  ): Promise<void> {
    await this.withMutation(async () => {
      const index = this.findProjectItemIndex(projectId, itemId);
      const item = this.state.items[index];
      if (
        item?.status !== "dispatching" ||
        (item.creationSessionId && item.creationSessionId !== sessionId)
      )
        throw new ProjectQueueValidationError(
          "Queue creation association is no longer current",
        );
      this.state.items[index] = { ...item, creationSessionId: sessionId };
      await this.save();
      this.emitChange(projectId, "updated", itemId);
    });
  }

  async claimNextDispatchableItem(
    projectId: UrlProjectId,
  ): Promise<ProjectQueueItem | null> {
    return this.claimDispatchableItem(projectId);
  }

  async claimDispatchableItem(
    projectId: UrlProjectId,
    itemId?: string,
  ): Promise<ProjectQueueItem | null> {
    return this.withMutation(async () => {
      this.ensureInitialized();
      if (this.isDispatchPaused()) return null;
      this.reconcileCreationAssociations();
      const index = itemId
        ? this.findProjectItemIndex(projectId, itemId)
        : this.state.items.findIndex((item) => item.projectId === projectId);
      if (index === -1) return null;
      const existing = this.state.items[index]!;
      if (existing.status !== "queued") return null;
      const now = new Date().toISOString();
      const updated: StoredProjectQueueItem = {
        ...existing,
        status: "dispatching",
        lastError: undefined,
        lastAttemptAt: now,
        updatedAt: now,
      };
      this.state.items[index] = updated;
      await this.save();
      this.emitChange(projectId, "dispatching", updated.id);
      return cloneItem(updated);
    });
  }

  async releaseDispatchingItem(
    projectId: UrlProjectId,
    itemId: string,
  ): Promise<ProjectQueueItemSummary | null> {
    return this.withMutation(async () => {
      this.ensureInitialized();
      this.reconcileCreationAssociations();
      const index = this.findProjectItemIndex(projectId, itemId);
      if (index === -1) return null;
      const existing = this.state.items[index]!;
      if (existing.status !== "dispatching") return null;
      const updated: StoredProjectQueueItem = {
        ...existing,
        status: "queued",
        lastError: undefined,
        updatedAt: new Date().toISOString(),
      };
      this.state.items[index] = updated;
      await this.save();
      this.emitChange(projectId, "released", itemId);
      return summarizeItem(updated);
    });
  }

  /**
   * Requeue an item whose launch failed before reaching the provider, or
   * mark it failed after repeated failures. `renewCreationRetry` is for a
   * new-session item whose durable creation failed before any provider
   * started (a router refusal): the automatic retry needs its own retry
   * identity, which is safe because nothing was delivered.
   */
  async recordRetryableStartupFailure(
    projectId: UrlProjectId,
    itemId: string,
    error: string,
    options: { renewCreationRetry?: boolean } = {},
  ): Promise<ProjectQueueItemSummary | null> {
    return this.withMutation(async () => {
      this.ensureInitialized();
      this.reconcileCreationAssociations();
      const index = this.findProjectItemIndex(projectId, itemId);
      if (index === -1) return null;
      const existing = this.state.items[index]!;
      if (existing.status !== "dispatching") return null;

      const now = new Date().toISOString();
      const startupFailureCount = (existing.startupFailureCount ?? 0) + 1;
      const status =
        startupFailureCount >= MAX_AUTOMATIC_STARTUP_FAILURES
          ? "failed"
          : "queued";
      const updated: StoredProjectQueueItem = {
        ...existing,
        status,
        lastError: error,
        lastAttemptAt: now,
        startupFailureCount,
        updatedAt: now,
        ...(options.renewCreationRetry && status === "queued"
          ? { creationRetryId: randomUUID() }
          : {}),
      };

      const projectIndexes = this.getProjectItemIndexes(projectId);
      const projectItems = projectIndexes.map(
        (projectIndex) => this.state.items[projectIndex]!,
      );
      const projectItemIndex = projectItems.findIndex(
        (item) => item.id === itemId,
      );
      if (projectItemIndex === -1) return null;
      projectItems.splice(projectItemIndex, 1);
      projectItems.unshift(updated);
      for (const [position, projectIndex] of projectIndexes.entries()) {
        this.state.items[projectIndex] = projectItems[position]!;
      }

      await this.save();
      this.emitChange(
        projectId,
        status === "failed" ? "failed" : "released",
        itemId,
      );
      return summarizeItem(updated);
    });
  }

  async completeDispatch(
    projectId: UrlProjectId,
    itemId: string,
  ): Promise<boolean> {
    return this.withMutation(async () => {
      this.ensureInitialized();
      this.reconcileCreationAssociations();
      const index = this.findProjectItemIndex(projectId, itemId);
      if (index === -1) return false;
      const [completed] = this.state.items.splice(index, 1);
      this.clearDispatchPauseIfEmpty();
      await this.save();
      await this.cleanupQueueAttachments(completed);
      this.emitChange(projectId, "promoted", itemId);
      return true;
    });
  }

  async failDispatch(
    projectId: UrlProjectId,
    itemId: string,
    error: string,
  ): Promise<ProjectQueueItemSummary | null> {
    return this.withMutation(async () => {
      this.ensureInitialized();
      this.reconcileCreationAssociations();
      const index = this.findProjectItemIndex(projectId, itemId);
      if (index === -1) return null;
      const existing = this.state.items[index]!;
      const now = new Date().toISOString();
      const updated: StoredProjectQueueItem = {
        ...existing,
        status: "failed",
        lastError: error,
        lastAttemptAt: now,
        updatedAt: now,
      };
      this.state.items[index] = updated;
      await this.save();
      this.emitChange(projectId, "failed", itemId);
      return summarizeItem(updated);
    });
  }

  getFilePath(): string {
    return this.filePath;
  }

  private findProjectItemIndex(
    projectId: UrlProjectId,
    itemId: string,
  ): number {
    return this.state.items.findIndex(
      (item) => item.projectId === projectId && item.id === itemId,
    );
  }

  private getProjectItemIndexes(projectId: UrlProjectId): number[] {
    const indexes: number[] = [];
    for (const [index, item] of this.state.items.entries()) {
      if (item.projectId === projectId) indexes.push(index);
    }
    return indexes;
  }

  private clearDispatchPauseIfEmpty(): void {
    if (this.state.items.length > 0) return;
    this.state.dispatchState = RUNNING_DISPATCH_STATE;
  }

  private resumeDispatchForItemAction(): boolean {
    if (this.state.dispatchState.status !== "paused") return false;
    this.state.dispatchState = RUNNING_DISPATCH_STATE;
    return true;
  }

  private getProjectIdsWithItems(): UrlProjectId[] {
    return [...new Set(this.state.items.map((item) => item.projectId))];
  }

  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new Error(
        "ProjectQueueService not initialized. Call initialize() first.",
      );
    }
  }

  private async withMutation<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(fn, fn);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async save(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    const content = JSON.stringify(this.state, null, 2);
    await writeFileAtomically(this.filePath, content, { mode: "umask" });
  }

  private async prepareMessageForItem(
    item: Pick<ProjectQueueItem, "id" | "createdByUser">,
    message: ProjectQueueMessage,
    options: {
      existing?: ProjectQueueStagedAttachments;
      /** The limited user adding drafts; absent for the superuser. */
      editor?: string;
    },
  ): Promise<PreparedProjectQueueMessage> {
    if (!message.stagedAttachments) {
      return {
        message,
        commit: () => undefined,
        rollback: async () => undefined,
      };
    }
    const prepared = await this.prepareStagedAttachmentsForItem(
      item,
      message.stagedAttachments,
      options,
    );
    return {
      message: {
        ...message,
        stagedAttachments: prepared.stagedAttachments,
      },
      commit: prepared.transfer?.commit ?? (() => undefined),
      rollback: prepared.transfer?.rollback ?? (async () => undefined),
    };
  }

  private async prepareStagedAttachmentsForItem(
    item: Pick<ProjectQueueItem, "id" | "createdByUser">,
    stagedAttachments: ProjectQueueStagedAttachments,
    options: {
      existing?: ProjectQueueStagedAttachments;
      editor?: string;
    },
  ): Promise<{
    stagedAttachments: ProjectQueueStagedAttachments;
    transfer?: PreparedQueueAttachmentTransfer;
  }> {
    if (!this.attachmentStagingService) {
      throw new ProjectQueueValidationError(
        "message.stagedAttachments is not supported",
      );
    }
    const itemId = item.id;
    // The item's own attachments stay in its queuing account's store, and
    // new drafts come only from the editor's; neither lookup ever reaches
    // a third store.
    const staging = queueItemAttachmentStore(
      this.attachmentStagingService,
      item,
    );

    let transfer: PreparedQueueAttachmentTransfer | undefined;
    try {
      const existingRefIds = new Set(
        options.existing?.refs.map((ref) => ref.id) ?? [],
      );
      const retainedRefs = stagedAttachments.refs.filter((ref) =>
        existingRefIds.has(ref.id),
      );
      const addedRefs = stagedAttachments.refs.filter(
        (ref) => !existingRefIds.has(ref.id),
      );
      if (addedRefs.length > 0 && options.editor !== item.createdByUser) {
        // Moving a draft between two accounts' stores would hand one account
        // a file the other staged; the item stays wholly its owner's.
        throw new Error(
          "new attachments can be added only by the account that queued this item",
        );
      }
      const validatedRetainedRefs =
        retainedRefs.length > 0
          ? await staging.validateQueueRefs(itemId, retainedRefs)
          : [];
      transfer =
        addedRefs.length > 0
          ? await staging.prepareDraftAttachmentsForQueue({
              batchId: stagedAttachments.batchId,
              queueItemId: itemId,
              refs: addedRefs,
            })
          : undefined;
      const transferredAddedRefs = transfer?.refs ?? [];
      const preparedRefsById = new Map(
        validatedRetainedRefs.map((ref) => [ref.id, ref]),
      );
      // Transfer preserves input order; sync-enabled stores copy with new IDs.
      // Resolve by the submitted ID and persist the returned queue-owned ref.
      for (const [index, requestedRef] of addedRefs.entries()) {
        const preparedRef = transferredAddedRefs[index];
        if (preparedRef) preparedRefsById.set(requestedRef.id, preparedRef);
      }
      const refs = stagedAttachments.refs.map((requestedRef) => {
        const preparedRef = preparedRefsById.get(requestedRef.id);
        if (!preparedRef) {
          throw new Error(`attachment ${requestedRef.id} was not prepared`);
        }
        return preparedRef;
      });
      const batchId = refs[0]?.batchId ?? stagedAttachments.batchId;
      return {
        stagedAttachments: {
          batchId,
          refs,
          updatedAt: new Date().toISOString(),
        },
        transfer,
      };
    } catch (error) {
      if (transfer) {
        try {
          await transfer.rollback();
        } catch (rollbackError) {
          throw new ProjectQueueValidationError(
            `message.stagedAttachments is invalid and ownership rollback failed: ${errorMessage(
              new AggregateError([error, rollbackError]),
            )}`,
          );
        }
      }
      throw new ProjectQueueValidationError(
        `message.stagedAttachments is invalid: ${errorMessage(error)}`,
      );
    }
  }

  private async rollbackPreparedMessage(
    prepared: PreparedProjectQueueMessage,
    error: unknown,
  ): Promise<never> {
    try {
      await prepared.rollback();
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        "Project Queue save failed and attachment ownership could not be restored",
      );
    }
    throw error;
  }

  private async cleanupQueueAttachments(
    item: ProjectQueueItem | undefined,
  ): Promise<void> {
    if (!item?.message.stagedAttachments || !this.attachmentStagingService) {
      return;
    }
    await queueItemAttachmentStore(
      this.attachmentStagingService,
      item,
    ).deleteQueueAttachments(item.id);
  }

  private async cleanupReplacedQueueAttachments(
    item: Pick<ProjectQueueItem, "id" | "createdByUser">,
    previous: ProjectQueueStagedAttachments | undefined,
    next: ProjectQueueStagedAttachments | undefined,
  ): Promise<void> {
    if (!previous || !this.attachmentStagingService) {
      return;
    }
    const staging = queueItemAttachmentStore(
      this.attachmentStagingService,
      item,
    );
    const keptIds = new Set(next?.refs.map((ref) => ref.id) ?? []);
    for (const ref of previous.refs) {
      if (keptIds.has(ref.id)) continue;
      await staging.deleteQueueAttachment(item.id, ref.id);
    }
  }

  private emitChange(
    projectId: UrlProjectId,
    reason: ProjectQueueChangedEvent["reason"],
    itemId?: string,
  ): void {
    const event: ProjectQueueChangedEvent = {
      type: "project-queue-changed",
      projectId,
      items: this.listProject(projectId).items,
      reason,
      ...(itemId ? { itemId } : {}),
      dispatchState: this.state.dispatchState,
      timestamp: new Date().toISOString(),
    };
    this.options.eventBus?.emit(event);
  }

  private emitItemActionChange(
    projectId: UrlProjectId,
    reason: ProjectQueueChangedEvent["reason"],
    itemId: string,
    resumedDispatch: boolean,
  ): void {
    this.emitChange(projectId, reason, itemId);
    if (!resumedDispatch) return;
    for (const otherProjectId of this.getProjectIdsWithItems()) {
      if (otherProjectId !== projectId) {
        this.emitChange(otherProjectId, "resumed");
      }
    }
  }

  private emitAllProjectChanges(
    reason: ProjectQueueChangedEvent["reason"],
  ): void {
    for (const projectId of this.getProjectIdsWithItems()) {
      this.emitChange(projectId, reason);
    }
  }
}
