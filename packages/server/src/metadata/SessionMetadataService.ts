import type { PersistedSessionSandbox } from "../supervisor/sessionSandboxMetadata.js";
import {
  clearedWorkingProject,
  sandboxRecordProject,
} from "./session-working-project.js";
import { recoverInterruptedDisplayObjects } from "./interrupted-display-recovery.js";
import { SessionBillingEvents } from "./SessionBillingEvents.js";
import { initializeLegacyMetadata } from "./legacy-session-metadata.js";
/**
 * SessionMetadataService manages custom session metadata (titles, archive status).
 * This enables renaming sessions and archiving them to hide from default view.
 *
 * State is persisted to the server's SQLite database, one row per session.
 * Legacy `session-metadata.json` is imported once; the next start deletes it.
 */

import { MetadataWorkingSet } from "./metadata-working-set.js";
import * as path from "node:path";
import {
  type CacheMissBillingRecord,
  type NonHumanUserTurn,
  type DurableRecapMessage,
  type DurableLocalCommandMessage,
  type DurableSyntheticDoneMessage,
  type EffectiveSessionLaunchSettings,
  type EffortLevel,
  type ProviderName,
  type PromptSuggestionMode,
  type RecapMode,
  type SessionClearloopJob,
  type SessionCreationProvenance,
  type SessionPendingRewind,
  type SessionRewindRecord,
  type SlashCommand,
  type TranscriptDisplayObject,
  type UrlProjectId,
  findGoalCommand,
  readGoalDetails,
  sanitizeSessionTitle,
} from "@yep-anywhere/shared";
import { createCoalescingSaver } from "../lib/coalescingSaver.js";
import { ProjectWorktreeLinks } from "../projects/project-worktree-links.js";
import { SessionCreationStore } from "../sessions/SessionCreationStore.js";
import { SessionIdentityStore } from "../sessions/SessionIdentityStore.js";
import {
  profileSessionRelationships,
  type SessionRelationshipWriter,
} from "../sessions/SessionRelationshipWriter.js";
import { sharesDatabaseFile } from "../storage/database-file.js";
import type { SqliteDatabase } from "../storage/sqlite.js";
import {
  encodeMetadata,
  encodedMetadataBytes,
  type EncodedMetadata,
  type MetadataCounts,
  SessionMetadataRows,
} from "./session-metadata-rows.js";

import type {
  EffectiveSessionLaunchSettingsValue,
  ForkOrdinalClaim,
  SessionMetadata,
} from "./session-metadata-types.js";
import {
  applySessionMetadataUpdates,
  type SessionMetadataUpdates,
} from "./session-metadata-updates.js";
import { savedSessionMetadata } from "./session-metadata-saved-fields.js";
import { withRequestedSessionModel } from "./session-model-metadata.js";

export type { EffectiveSessionLaunchSettings } from "@yep-anywhere/shared";
export type {
  EffectiveSessionLaunchSettingsValue,
  ForkOrdinalClaim,
  SessionMetadata,
};

const MAX_RECAP_MESSAGES_PER_SESSION = 200;
const MAX_SYNTHETIC_DONE_MESSAGES_PER_SESSION = 200;

export interface SessionMetadataServiceOptions {
  /** Data directory holding the legacy JSON file to import (defaults to ~/.yep-anywhere) */
  dataDir?: string;
  /** The server's discovery database; the caller owns and closes it. */
  database: SqliteDatabase;
}

/** Public projection omits the persisted acknowledgement tombstone. */
import {
  nonHumanUserTurnField,
  pendingNonHumanUserTurn,
  withRecordedUserTurn,
  withResolvedUserTurnId,
} from "./non-human-user-turn.js";
export { nonHumanUserTurnField, pendingNonHumanUserTurn };

/**
 * Last observed goal command held by a session's metadata, reading the
 * pre-Claude `codexGoalCommand` record when the current field is absent.
 */
export function goalCommandOf(
  metadata: SessionMetadata | undefined,
): SlashCommand | undefined {
  return metadata?.goalCommand ?? metadata?.codexGoalCommand;
}

export function sessionMarkedDone(metadata?: SessionMetadata): boolean {
  if (!metadata?.automationPausedUntilUserTurn) return false;
  // Before the explicit flag, the boundary itself recorded the intent.
  const boundary =
    metadata.pendingSyntheticDone?.message ??
    metadata.syntheticDoneMessages?.at(-1);
  return metadata.sessionDoneUntilUserTurn ?? boundary?.content !== "/archive";
}

export class SessionMetadataService {
  private readonly pauseListeners = new Set<
    (sessionId: string, done: boolean | undefined) => void
  >();

  /** Includes both queued and immediately recorded synthetic boundaries. */
  onAutomationPauseChanged(
    listener: (sessionId: string, done: boolean | undefined) => void,
  ): () => void {
    this.pauseListeners.add(listener);
    return () => this.pauseListeners.delete(listener);
  }

  private identityStore?: SessionIdentityStore;
  private creationStore?: SessionCreationStore;
  private worktreeLinkStore?: ProjectWorktreeLinks;
  private relationshipWriter?: SessionRelationshipWriter;

  /** Admission, receipts and native acquisition share one profile SQL index. */
  get relationships(): SessionRelationshipWriter {
    this.relationshipWriter ??= profileSessionRelationships(this.database);
    return this.relationshipWriter;
  }

  /** One durable creation owner on the same profile connection as metadata. */
  get creations(): SessionCreationStore {
    this.creationStore ??= new SessionCreationStore(this.database, this);
    return this.creationStore;
  }

  /** Internal transaction participants cannot silently select another profile. */
  assertProfileConnection(database: SqliteDatabase): void {
    if (database !== this.database)
      throw new Error("Creation requires the profile connection");
  }

  /** One indexed identity owner per metadata/profile connection. */
  get identities(): SessionIdentityStore {
    this.identityStore ??= new SessionIdentityStore(this.database);
    return this.identityStore;
  }

  /** Which worktree folders are filed under which project, for this profile. */
  get worktreeLinks(): ProjectWorktreeLinks {
    this.worktreeLinkStore ??= new ProjectWorktreeLinks(this.database);
    return this.worktreeLinkStore;
  }

  /**
   * Internal admission transaction: only a new identity may publish metadata.
   * Domain writes and metadata use this exact connection; mirrors change only
   * after COMMIT. The callback must contain synchronous SQLite operations only.
   */
  commitNewSession<T>(
    database: SqliteDatabase,
    sessionId: string,
    metadata: SessionMetadata,
    write: () => T,
  ): T {
    this.assertProfileConnection(database);
    if (this.getMetadata(sessionId))
      throw new Error("Creation cannot replace existing session metadata");
    const snapshot: SessionMetadata = JSON.parse(JSON.stringify(metadata));
    const relationships = this.relationships;
    const result = this.database.transaction(() => {
      const value = write();
      if (
        value !== null &&
        (typeof value === "object" || typeof value === "function") &&
        "then" in value
      )
        throw new Error("Creation transaction requires synchronous writes");
      this.rows.write(sessionId, encodeMetadata(snapshot));
      relationships.metadataWithinTransaction(sessionId, snapshot);
      return value;
    });
    this.workingSet.set(
      sessionId,
      snapshot,
      encodedMetadataBytes(sessionId, encodeMetadata(snapshot)),
    );
    return result;
  }

  private readonly workingSet: MetadataWorkingSet;
  private dataDir: string;
  private legacyFilePath: string;
  private readonly database: SqliteDatabase;
  /** Column storage and indexed point queries (plan 189 step 6). */
  private readonly rows: SessionMetadataRows;
  private readonly billingEvents: SessionBillingEvents;
  /** Pending mutations only; cleared after a successful synchronous commit. */
  private dirtySessionIds = new Set<string>();
  private unsavedGoalObservations = new Set<string>();
  private metadataSaver = createCoalescingSaver(() => this.doSave());
  private save = this.metadataSaver.flush;

  constructor(options: SessionMetadataServiceOptions) {
    this.dataDir =
      options.dataDir ??
      path.join(
        process.env.HOME ?? process.env.USERPROFILE ?? ".",
        ".yep-anywhere",
      );
    this.legacyFilePath = path.join(this.dataDir, "session-metadata.json");
    this.database = options.database;
    this.rows = new SessionMetadataRows(this.database);
    this.billingEvents = new SessionBillingEvents(this.database);
    this.workingSet = new MetadataWorkingSet(
      (id) => this.rows.read(id),
      this.dirtySessionIds,
    );
  }

  /**
   * Load state, importing the legacy JSON file once (an unreadable file stops
   * startup, never silently replaced); a later start deletes an imported file.
   */
  async initialize(): Promise<void> {
    await initializeLegacyMetadata(
      this.legacyFilePath,
      this.database,
      this.rows,
      this.billingEvents,
    );
    let changed = false;
    for (const [sessionId, metadata] of this.rows.interruptedDisplays()) {
      if (!metadata.transcriptDisplayObjects) {
        continue;
      }
      const recovered = recoverInterruptedDisplayObjects(
        metadata.transcriptDisplayObjects,
      );
      if (
        recovered.some(
          (object, index) =>
            object !== metadata.transcriptDisplayObjects?.[index],
        )
      ) {
        metadata.transcriptDisplayObjects = recovered;
        this.dirtySessionIds.add(sessionId);
        this.workingSet.set(sessionId, metadata);
        changed = true;
      }
    }
    if (changed) {
      await this.save();
    }
  }

  /**
   * Get metadata for a session.
   */
  getMetadata(sessionId: string): SessionMetadata | undefined {
    return this.workingSet.get(sessionId);
  }

  /** Bounded SQL batch, sharing hot objects and preserving dirty overlays. */
  getMetadataBatch(ids: readonly string[]) {
    if (ids.length > 256)
      throw new Error("Metadata batch exceeds 256 sessions");
    return this.workingSet.batch(ids, (missing) =>
      this.rows.readBatch(missing),
    );
  }

  /**
   * Get all session metadata.
   */
  getAllMetadata(): Record<string, SessionMetadata> {
    const all = new Map(this.rows.all());
    for (const [id, value] of this.workingSet.pending()) {
      if (value === undefined) all.delete(id);
      else all.set(id, value);
    }
    return Object.fromEntries(all);
  }

  /** Pending overlays and keyed collection invalidation from this owner. */
  collectionState() {
    return this.rows.collectionState(this.workingSet.pending());
  }

  /** Working-set diagnostics expose counts and budgets, never session contents. */
  getWorkingSetMetrics() {
    return this.workingSet.metrics();
  }

  /** Distinct providers persisted by prior successful YA session boundaries. */
  getRecordedProviders(): ProviderName[] {
    return this.rows.providers(
      this.collectionState().pending,
    ) as ProviderName[];
  }

  hasRecordedProvider(provider: ProviderName): boolean {
    return this.rows.hasProvider(provider, this.collectionState().pending);
  }

  /** Sessions launched with a `project-write` sandbox. */
  getProjectWriteSandboxSessions(): SessionMetadata[] {
    return this.rows
      .sandboxedSessionIds(this.collectionState().pending)
      .flatMap((id) => this.getMetadata(id) ?? []);
  }

  /** Sessions with a saved place in a boss's roster, archived ones included. */
  getProjectBossSessionIds(): string[] {
    return this.rows.projectBossSessionIds(this.collectionState().pending);
  }

  /** Session, star and archive counts, for diagnostics. */
  getCounts(): MetadataCounts {
    return this.rows.counts(this.collectionState().pending);
  }

  getPendingNonHumanUserTurn(sessionId: string): NonHumanUserTurn | undefined {
    return pendingNonHumanUserTurn(this.getMetadata(sessionId));
  }

  async recordNonHumanUserTurn(
    sessionId: string,
    turn: NonHumanUserTurn,
  ): Promise<void> {
    const current = this.getMetadata(sessionId) ?? {};
    const next = withRecordedUserTurn(current, turn);
    if (next !== current) this.updateSessionMetadata(sessionId, () => next);
    await this.metadataSaver.flush();
  }

  async acknowledgeNonHumanUserTurn(
    sessionId: string,
    messageId: string,
  ): Promise<boolean> {
    const turn = this.getMetadata(sessionId)?.nonHumanUserTurn;
    if (!turn || turn.messageId !== messageId) return false;
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      nonHumanUserTurn: { ...turn, acknowledged: true },
    }));
    await this.metadataSaver.flush();
    return true;
  }

  /** True only when the pending receipt changed; history upgrades are silent. */
  async resolveNonHumanUserTurnMessageId(
    sessionId: string,
    inputMessageId: string,
    durableMessageId: string,
  ): Promise<boolean> {
    const current = this.getMetadata(sessionId);
    if (!current) return false;
    const next = withResolvedUserTurnId(
      current,
      inputMessageId,
      durableMessageId,
    );
    if (next === current) return false;
    this.updateSessionMetadata(sessionId, () => next);
    await this.metadataSaver.flush();
    return next.nonHumanUserTurn !== current.nonHumanUserTurn;
  }

  getTranscriptDisplayObjects(sessionId: string): TranscriptDisplayObject[] {
    return (this.getMetadata(sessionId)?.transcriptDisplayObjects ?? []).map(
      (object) => {
        if (
          object.kind !== "fork-summary" ||
          object.targetSessionId ||
          !/^[A-Za-z0-9_-]{1,100}$/.test(object.id)
        )
          return object;
        // Recover the projection if admission committed before its association.
        // Indexed, compact point lookup; no prompt decoding or background loop.
        const sessionId = this.creations.getPublicSessionId(
          { kind: "superuser" },
          `fork-summary-target-${object.id}`,
        );
        return sessionId ? { ...object, targetSessionId: sessionId } : object;
      },
    );
  }

  getRecapMessages(sessionId: string): DurableRecapMessage[] {
    return [...(this.getMetadata(sessionId)?.recapMessages ?? [])];
  }

  getSyntheticDoneMessages(sessionId: string): DurableSyntheticDoneMessage[] {
    return [...(this.getMetadata(sessionId)?.syntheticDoneMessages ?? [])];
  }

  getLocalCommandMessages(sessionId: string): DurableLocalCommandMessage[] {
    return [...(this.getMetadata(sessionId)?.localCommandMessages ?? [])];
  }

  async addLocalCommandMessage(
    sessionId: string,
    message: DurableLocalCommandMessage,
  ): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      localCommandMessages: [
        ...(metadata.localCommandMessages ?? []).filter(
          (row) => row.uuid !== message.uuid,
        ),
        message,
      ],
    }));
    await this.metadataSaver.flush();
  }

  recordInterrupt(sessionId: string, uuid: string, source: string) {
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      interruptSources: { ...metadata.interruptSources, [uuid]: source },
    }));
    return this.save();
  }

  getRewindRecords(sessionId: string): SessionRewindRecord[] {
    return [...(this.getMetadata(sessionId)?.rewindRecords ?? [])];
  }

  getPendingRewind(sessionId: string): SessionPendingRewind | undefined {
    return this.getMetadata(sessionId)?.pendingRewind;
  }

  /** Record a rewind and arm it for the next provider resume. */
  async addRewindRecord(
    sessionId: string,
    record: SessionRewindRecord,
    pending: SessionPendingRewind,
  ): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      rewindRecords: [
        ...(metadata.rewindRecords ?? []).filter((row) => row.id !== record.id),
        record,
      ],
      pendingRewind: pending,
    }));
    await this.metadataSaver.flush();
  }

  /** Forget a rewind that was refused before it could apply. */
  async removeRewindRecord(sessionId: string, recordId: string): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      rewindRecords: (metadata.rewindRecords ?? []).filter(
        (row) => row.id !== recordId,
      ),
      pendingRewind:
        metadata.pendingRewind?.recordId === recordId
          ? undefined
          : metadata.pendingRewind,
    }));
    await this.metadataSaver.flush();
  }

  /**
   * Give a verbatim transcript copy the source's rewind history. Only valid
   * when the copy keeps the source's message uuids (the legacy Claude clone);
   * an SDK fork remaps them and is sliced at the cut instead.
   */
  async copyRewindState(
    sourceSessionId: string,
    targetSessionId: string,
  ): Promise<void> {
    const source = this.getMetadata(sourceSessionId);
    if (!source?.rewindRecords?.length && !source?.pendingRewind) return;
    this.updateSessionMetadata(targetSessionId, (metadata) => ({
      ...metadata,
      ...(source.rewindRecords?.length
        ? { rewindRecords: [...source.rewindRecords] }
        : {}),
      ...(source.pendingRewind
        ? { pendingRewind: { ...source.pendingRewind } }
        : {}),
    }));
    await this.metadataSaver.flush();
  }

  async clearPendingRewind(sessionId: string): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      pendingRewind: undefined,
    }));
    await this.metadataSaver.flush();
  }

  /** Sessions whose durable clearloop record still says `running`. */
  listSessionIdsWithRunningClearloop(): string[] {
    return this.rows.runningClearloops(this.workingSet.pending());
  }

  getClearloop(sessionId: string): SessionClearloopJob | undefined {
    return this.getMetadata(sessionId)?.clearloop;
  }

  async setClearloop(
    sessionId: string,
    job: SessionClearloopJob | undefined,
  ): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      clearloop: job,
    }));
    await this.metadataSaver.flush();
  }

  /** Last observed goal command for a session, whichever provider reported it. */
  getGoalCommand(sessionId: string): SlashCommand | undefined {
    return goalCommandOf(this.getMetadata(sessionId));
  }

  async observeCommandInventory(
    sessionId: string,
    commands: SlashCommand[],
  ): Promise<void> {
    const goal = findGoalCommand(commands);
    // An inventory without goal state is unknown, not evidence of a clear.
    if (readGoalDetails(goal)?.goalObjective === undefined) return;
    const previous = this.getGoalCommand(sessionId);
    if (
      JSON.stringify(previous) === JSON.stringify(goal) &&
      !this.unsavedGoalObservations.has(sessionId)
    )
      return;
    this.unsavedGoalObservations.add(sessionId);
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      goalCommand: goal,
    }));
    await this.metadataSaver.flush();
    if (
      JSON.stringify(this.getMetadata(sessionId)?.goalCommand) ===
      JSON.stringify(goal)
    ) {
      this.unsavedGoalObservations.delete(sessionId);
    }
  }

  getCacheMissBillingEvents(
    limit = 200,
    options: { includeExpectedExpiry?: boolean } = {},
  ): CacheMissBillingRecord[] {
    const safeLimit = Math.max(0, Math.min(500, Math.floor(limit)));
    if (safeLimit === 0) {
      return [];
    }
    return this.billingEvents.recent(
      safeLimit,
      options.includeExpectedExpiry === true,
    );
  }

  async addCacheMissBillingEvent(
    sessionId: string,
    event: CacheMissBillingRecord,
  ): Promise<void> {
    this.billingEvents.add(sessionId, event);
  }

  async addRecapMessage(
    sessionId: string,
    message: DurableRecapMessage,
  ): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => {
      const existing = metadata.recapMessages ?? [];
      const duplicate = existing.some(
        (candidate) =>
          candidate.uuid === message.uuid ||
          (candidate.content === message.content &&
            candidate.timestamp === message.timestamp),
      );
      const nextMessages = duplicate
        ? existing.map((candidate) =>
            candidate.uuid === message.uuid ? message : candidate,
          )
        : [...existing, message];
      return {
        ...metadata,
        recapMessages: nextMessages.slice(-MAX_RECAP_MESSAGES_PER_SESSION),
      };
    });
    await this.save();
  }

  async recordSyntheticDone(
    sessionId: string,
    message: DurableSyntheticDoneMessage,
    options?: { archived?: boolean },
  ): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => {
      const existing = metadata.syntheticDoneMessages ?? [];
      const nextMessages = existing.some(
        (candidate) => candidate.uuid === message.uuid,
      )
        ? existing.map((candidate) =>
            candidate.uuid === message.uuid ? message : candidate,
          )
        : [...existing, message];
      return {
        ...metadata,
        syntheticDoneMessages: nextMessages.slice(
          -MAX_SYNTHETIC_DONE_MESSAGES_PER_SESSION,
        ),
        pendingSyntheticDone:
          metadata.pendingSyntheticDone?.message.uuid === message.uuid
            ? undefined
            : metadata.pendingSyntheticDone,
        automationPausedUntilUserTurn: true,
        sessionDoneUntilUserTurn: message.content !== "/archive",
        ...(options?.archived ? { isArchived: true } : {}),
      };
    });
    await this.save();
  }

  /** All sessions that carry display objects, for cross-session views. */
  listTranscriptDisplayObjectSessions(): Array<{
    sessionId: string;
    workingProjectId?: UrlProjectId;
    objects: TranscriptDisplayObject[];
  }> {
    return this.rows
      .displayRows(this.workingSet.pending())
      .flatMap(([sessionId, metadata]) =>
        metadata.transcriptDisplayObjects?.length
          ? [
              {
                sessionId,
                workingProjectId: metadata.workingProjectId,
                objects: [...metadata.transcriptDisplayObjects],
              },
            ]
          : [],
      );
  }

  async addTranscriptDisplayObject(
    sessionId: string,
    object: TranscriptDisplayObject,
  ): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      transcriptDisplayObjects: [
        ...(metadata.transcriptDisplayObjects ?? []),
        object,
      ],
    }));
    await this.save();
  }

  async updateTranscriptDisplayObject(
    sessionId: string,
    objectId: string,
    updater: (object: TranscriptDisplayObject) => TranscriptDisplayObject,
  ): Promise<TranscriptDisplayObject | undefined> {
    let updatedObject: TranscriptDisplayObject | undefined;
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      transcriptDisplayObjects: metadata.transcriptDisplayObjects?.map(
        (object) => {
          if (object.id !== objectId) {
            return object;
          }
          updatedObject = updater(object);
          return updatedObject;
        },
      ),
    }));
    if (!updatedObject) {
      return undefined;
    }
    await this.save();
    return updatedObject;
  }

  async removeTranscriptDisplayObject(
    sessionId: string,
    objectId: string,
  ): Promise<boolean> {
    let removed = false;
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      transcriptDisplayObjects: metadata.transcriptDisplayObjects?.filter(
        (object) => {
          if (object.id !== objectId) {
            return true;
          }
          removed = true;
          return false;
        },
      ),
    }));
    if (!removed) {
      return false;
    }
    await this.save();
    return true;
  }

  /**
   * Set the custom title for a session.
   * Pass undefined or empty string to clear the custom title.
   */
  async setTitle(sessionId: string, title: string | undefined): Promise<void> {
    const trimmedTitle =
      title === undefined ? undefined : sanitizeSessionTitle(title);
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      customTitle: trimmedTitle || undefined,
    }));
    await this.save();
  }

  /**
   * Set the archived status for a session.
   */
  async setArchived(sessionId: string, archived: boolean): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      isArchived: archived || undefined,
    }));
    await this.save();
  }

  /**
   * Set the starred status for a session.
   */
  async setStarred(sessionId: string, starred: boolean): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      isStarred: starred || undefined,
    }));
    await this.save();
  }

  /**
   * Set the provider for a session.
   * This stores the provider name for backward compatibility with sessions
   * that don't have provider information in their JSONL files.
   */
  async setProvider(
    sessionId: string,
    provider: ProviderName | undefined,
  ): Promise<void> {
    const normalizedProvider = provider || undefined;
    if (this.getMetadata(sessionId)?.provider === normalizedProvider) return;
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      provider: normalizedProvider,
    }));
    await this.save();
  }

  /**
   * Claim the next fork ordinal for a source session: 1 for the lineage's first
   * fork, 2 for the next, and so on. Callers use it to title repeated forks
   * "Fork: X", "Fork 2: X", "Fork 3: X" instead of naming them alike, and must
   * record the returned `lineageRootId` on the new fork (see `updateMetadata`'s
   * `forkLineageRootId`) so forking that fork continues the same sequence.
   * A deleted fork's number is not reissued; a fork that was never created
   * gives its number back through `releaseForkOrdinal`.
   */
  async nextForkOrdinal(sessionId: string): Promise<ForkOrdinalClaim> {
    const lineageRootId = this.forkLineageRoot(sessionId);
    const ordinal = (this.getMetadata(lineageRootId)?.forksCreated ?? 0) + 1;
    this.updateSessionMetadata(lineageRootId, (metadata) => ({
      ...metadata,
      forksCreated: ordinal,
    }));
    await this.save();
    return { ordinal, lineageRootId };
  }

  /**
   * Return a fork ordinal whose fork was never created. Only the lineage's
   * latest claim can be returned: once a later fork has taken a number, the
   * failed one stays used rather than being handed out a second time.
   */
  async releaseForkOrdinal(claim: ForkOrdinalClaim): Promise<void> {
    if (this.getMetadata(claim.lineageRootId)?.forksCreated !== claim.ordinal) {
      return;
    }
    this.updateSessionMetadata(claim.lineageRootId, (metadata) => ({
      ...metadata,
      forksCreated: claim.ordinal - 1 || undefined,
    }));
    await this.save();
  }

  /**
   * Set the YA model id (launch alias) chosen when YA started this session.
   * Persisted so per-model settings still key by the requested YA id after a
   * server restart. See topics/provider-abstraction.md § Per-model settings keying.
   */
  async setRequestedModel(
    sessionId: string,
    requestedModel: string | undefined,
    embeddedEffort?: EffortLevel,
  ): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) =>
      withRequestedSessionModel(metadata, requestedModel, embeddedEffort),
    );
    await this.save();
  }

  getEffectiveLaunchSettings(
    sessionId: string,
  ): EffectiveSessionLaunchSettings | undefined {
    return this.getMetadata(sessionId)?.effectiveLaunchSettings;
  }

  /** Whether this session has uncommitted in-memory metadata mutations. */
  hasPendingMetadataWrite(sessionId: string): boolean {
    return this.dirtySessionIds.has(sessionId);
  }

  /**
   * Record one complete, successfully applied launch-settings snapshot.
   * Identical snapshots are no-ops so reload-safe host reattachment does not
   * manufacture revisions or rewrite metadata.
   */
  async recordEffectiveLaunchSettings(
    sessionId: string,
    value: EffectiveSessionLaunchSettingsValue,
  ): Promise<EffectiveSessionLaunchSettings> {
    const existing = this.getEffectiveLaunchSettings(sessionId);
    if (
      existing &&
      existing.permissionMode === value.permissionMode &&
      existing.requestedModel === value.requestedModel &&
      existing.serviceTier === value.serviceTier &&
      JSON.stringify(existing.thinking) === JSON.stringify(value.thinking) &&
      existing.effort === value.effort
    ) {
      await this.metadataSaver.flush();
      return existing;
    }

    const next: EffectiveSessionLaunchSettings = {
      schemaVersion: 1,
      revision: (existing?.revision ?? 0) + 1,
      ...value,
    };
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      requestedModel: value.requestedModel || undefined,
      requestedEffort: undefined,
      effectiveLaunchSettings: next,
    }));
    await this.metadataSaver.flush();
    return next;
  }

  /**
   * Rewrite the current metadata snapshot and wait for the coalesced writer to
   * reach quiescence. Callers use this after a group of ordinary metadata
   * mutations when their response must acknowledge durable state.
   */
  async flushPendingWrites(): Promise<void> {
    await this.metadataSaver.flush();
  }

  /**
   * Set YA's effective project for a session without modifying provider state.
   *
   * `transcriptProjectId` is only needed when the provider transcript still
   * lives under a different project than `workingProjectId`.
   */
  async setWorkingProject(
    sessionId: string,
    workingProjectId: UrlProjectId | undefined,
    transcriptProjectId: UrlProjectId | undefined,
  ): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      workingProjectId: workingProjectId ?? clearedWorkingProject(metadata),
      transcriptProjectId: workingProjectId ? transcriptProjectId : undefined,
    }));
    await this.save();
  }

  /**
   * Set the durable YA host sandbox selection and private provider-state root.
   */
  async setSessionSandbox(
    sessionId: string,
    sandbox: PersistedSessionSandbox,
  ): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      ...(sandbox.provider ? { provider: sandbox.provider } : {}),
      sandboxLevel: sandbox.level,
      sandboxEverConfined:
        sandbox.level === "project-write" ||
        metadata.sandboxEverConfined === true
          ? true
          : metadata.sandboxEverConfined,
      sandboxNetworkFirewall:
        sandbox.level === "project-write"
          ? sandbox.networkFirewall !== false
          : undefined,
      sandboxStateKey: sandbox.stateKey,
      sandboxProjectPath: sandbox.projectPath,
      workingProjectId: sandboxRecordProject(metadata, sandbox),
    }));
    await this.save();
  }

  /**
   * Get the provider for a session.
   * Returns undefined if the provider was never explicitly saved.
   */
  getProvider(sessionId: string): ProviderName | undefined {
    return this.getMetadata(sessionId)?.provider;
  }

  /**
   * Get the requested YA model id for a session.
   * Returns undefined for sessions YA didn't start (no requested id was stored).
   */
  getRequestedModel(sessionId: string): string | undefined {
    const metadata = this.getMetadata(sessionId);
    if (metadata?.effectiveLaunchSettings) {
      return metadata.effectiveLaunchSettings.requestedModel ?? undefined;
    }
    return metadata?.requestedModel;
  }

  /**
   * The session whose fork count numbers this session's forks: the lineage
   * root, or the session itself when it is one. Read-only companion to
   * `nextForkOrdinal` for callers that record lineage without claiming a number.
   * A fork created before targets recorded `forkLineageRootId` still names its
   * source in `forkedFromSessionId`, so the root is found by walking sources.
   */
  forkLineageRoot(sessionId: string): string {
    const visited = new Set<string>();
    let current = sessionId;
    for (;;) {
      const metadata = this.getMetadata(current);
      if (metadata?.forkLineageRootId) {
        return metadata.forkLineageRootId;
      }
      visited.add(current);
      const source = metadata?.forkedFromSessionId;
      if (!source || visited.has(source)) {
        return current;
      }
      current = source;
    }
  }

  /**
   * The retired SSH host a session ran on, or undefined for a local session.
   */
  getExecutor(sessionId: string): string | undefined {
    return this.getMetadata(sessionId)?.executor;
  }

  /**
   * Get the persisted prompt-suggestion preference for a session.
   * Returns undefined if it was never explicitly saved (use provider default).
   */
  getPromptSuggestionMode(sessionId: string): PromptSuggestionMode | undefined {
    return this.getMetadata(sessionId)?.promptSuggestionMode;
  }

  /**
   * Get the persisted away-recap timing preference for a session.
   * Returns undefined if it was never explicitly saved (use default).
   */
  getRecapAfterSeconds(sessionId: string): number | undefined {
    return this.getMetadata(sessionId)?.recapAfterSeconds;
  }

  /**
   * Get the persisted recap strategy for a session, or undefined if it was
   * never explicitly saved (use default). Used to decide whether a cold
   * (process-dead) session should be revived for a forked recap.
   */
  getRecapMode(sessionId: string): RecapMode | undefined {
    return this.getMetadata(sessionId)?.recapMode;
  }

  /**
   * Set the initial prompt accepted for a new session.
   * Used as a durable recovery source if provider startup fails before JSONL
   * persistence writes the user message.
   */
  async setInitialPrompt(
    sessionId: string,
    initialPrompt: string | undefined,
  ): Promise<void> {
    const prompt = initialPrompt?.trim() || undefined;
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      initialPrompt: prompt,
    }));
    await this.save();
  }

  /** Preserve the first client-declared creation source across later writes. */
  async recordCreationProvenance(
    sessionId: string,
    provenance: SessionCreationProvenance,
  ): Promise<void> {
    if (this.getMetadata(sessionId)?.creationProvenance) return;
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      creationProvenance: metadata.creationProvenance ?? provenance,
    }));
    await this.flushPendingWrites();
  }

  /** Record the limited user who started a session, at creation time. */
  async recordSessionCreator(
    sessionId: string,
    username: string,
  ): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) => ({
      ...metadata,
      createdByUser: username,
    }));
    await this.flushPendingWrites();
  }

  /** Update a session's metadata; a null `routerBinding` removes the pin. */
  async updateMetadata(
    sessionId: string,
    updates: SessionMetadataUpdates,
  ): Promise<void> {
    this.updateSessionMetadata(sessionId, (metadata) =>
      applySessionMetadataUpdates(sessionId, metadata, updates),
    );
    await this.save();
  }

  /**
   * Helper to update session metadata and clean up empty entries.
   */
  private updateSessionMetadata(
    sessionId: string,
    updater: (current: SessionMetadata) => SessionMetadata,
  ): void {
    const resolvedSessionId = sessionId;
    const existing = this.getMetadata(resolvedSessionId) ?? {};
    const updated = updater(existing);
    this.dirtySessionIds.add(resolvedSessionId);

    const saved = savedSessionMetadata(existing, updated);
    this.workingSet.set(
      resolvedSessionId,
      Object.keys(saved).length === 0 ? undefined : saved,
    );
    this.rows.pendingChanged(resolvedSessionId);
    const done = sessionMarkedDone(saved);
    const changed = sessionMarkedDone(existing) !== done;
    if (
      changed ||
      !!existing.automationPausedUntilUserTurn !==
        !!saved.automationPausedUntilUserTurn
    )
      for (const listener of this.pauseListeners)
        listener(sessionId, changed ? done : undefined);
  }

  /**
   * Clear all metadata for a session.
   * Useful when a session is deleted.
   */
  async clearSession(sessionId: string): Promise<void> {
    const resolvedSessionId = sessionId;
    this.billingEvents.remove(sessionId);
    if (this.getMetadata(resolvedSessionId)) {
      this.dirtySessionIds.add(resolvedSessionId);
      this.workingSet.set(resolvedSessionId, undefined);
      this.rows.pendingChanged(resolvedSessionId);
      await this.save();
    }
  }

  private async doSave(): Promise<void> {
    const changed = new Map<string, [SessionMetadata, EncodedMetadata]>();
    const removed: string[] = [];
    const sizes = new Map<string, number>();
    for (const sessionId of this.dirtySessionIds) {
      const metadata = this.getMetadata(sessionId);
      const encoded = metadata && encodeMetadata(metadata);
      sizes.set(sessionId, encodedMetadataBytes(sessionId, encoded ?? []));
      if (!encoded) removed.push(sessionId);
      else if (!this.rows.matches(sessionId, encoded))
        changed.set(sessionId, [metadata, encoded]);
    }
    if (changed.size === 0 && removed.length === 0) {
      this.dirtySessionIds.clear();
      this.workingSet.committed(sizes);
      return;
    }
    try {
      const relationships = this.relationships;
      this.database.transaction(() => {
        for (const [sessionId, [metadata, encoded]] of changed) {
          this.rows.write(sessionId, encoded);
          relationships.metadataWithinTransaction(sessionId, metadata);
        }
        for (const sessionId of removed) this.rows.remove(sessionId);
      });
    } catch (error) {
      console.error("[SessionMetadataService] Failed to save state:", error);
      throw error;
    }
    this.dirtySessionIds.clear();
    this.workingSet.committed(sizes);
  }

  /** Whether this service's rows are in the file that `database` writes. */
  sharesDatabaseFile(database: SqliteDatabase): boolean {
    return sharesDatabaseFile(this.database, database);
  }

  /** Where session metadata is stored, for diagnostics. */
  getFilePath(): string {
    return path.join(this.dataDir, "discovery.sqlite");
  }
}
