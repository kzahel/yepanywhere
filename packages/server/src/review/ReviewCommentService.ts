/**
 * ReviewCommentService — canonical source-review sites, entries, and drafts.
 *
 * Disk state is version 2 even though the established comments endpoint still
 * receives a version-1 projection. Version-1 files migrate before any later
 * write, preserving all comments and batches while marking their unavailable
 * comment-time source captures honestly.
 */

import { randomUUID } from "node:crypto";
import * as path from "node:path";
import {
  MAX_REVIEW_COMMENTS,
  REVIEW_SUBMISSION_REQUEST_VERSION,
  type ReviewBatch,
  type ReviewCapture,
  type ReviewComment,
  type ReviewCommentAnchor,
  type ReviewCommentsFile,
  type ReviewEntryRef,
  type ReviewReviewerEntry,
  type ReviewSourceProjection,
  type ReviewStoreFile,
  type ReviewSubmissionRequest,
  type ReviewSubmissionSummary,
  emptyReviewStoreFile,
  projectLegacyReviewComments,
} from "@yep-anywhere/shared";
import { ReviewInboxSources } from "./ReviewInboxSources.js";
import {
  RESPONSE_FILENAME,
  type ReviewResponseReadStatus,
  ingestSubmissionResponse,
} from "./reviewResponseIngestion.js";
import {
  type LoadedReviewStore,
  readPersistedReviewStore,
  reviewStoreSha256,
  writePersistedReviewStore,
} from "./reviewStorePersistence.js";
import {
  canonicalEntryToComment,
  cloneAnchor,
  cloneCapture,
  cloneLegacyFile,
  cloneReviewerEntry,
  cloneStoreFile,
  cloneSubmission,
  entryRefKey,
  findDraftEntry,
  findEntry,
  setOutcomeSession,
} from "./reviewStoreState.js";
import {
  InvalidSubmissionRequestError,
  type PrepareReviewSubmissionInput,
  assertSameSubmissionRequest,
  cloneRelocation,
  cloneSubmissionRequest,
  hasSubmissionRequest,
  readSubmissionRequest,
  readSubmissionRequestRecord,
  removeSubmissionRequest,
  requestPathFor,
  reserveRequestEntries,
  submissionDirectoryFor,
  summaryFromRequest,
  validateSubmissionInput,
  writeSubmissionRequest,
} from "./reviewSubmissionManifest.js";
import { createCoalescingSaver } from "../lib/coalescingSaver.js";
import { HttpError } from "../middleware/error-handler.js";
import { getDataDir } from "../config.js";
import {
  ProjectStoragePolicy,
  type ProjectStorageTransitionParticipant,
} from "../projects/projectStoragePolicy.js";
import type { ProjectDirectoryStorage } from "../services/ServerSettingsService.js";

const REVIEW_COMMENTS_FILENAME = "review-comments.json";
const DEFAULT_MAX_RETAINED_STORE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_RETAINED_STORE_AGE_MS = 10 * 60 * 1000;
class ReviewStorageConflictError extends HttpError {
  constructor() {
    super(
      409,
      "Source Review state has conflicting copies at the same logical revision",
    );
    this.name = "ReviewStorageConflictError";
  }
}

interface ProjectStore {
  projectPath: string;
  state: ReviewStoreFile;
  logicalRevision: number;
  hasPersistedState: boolean;
  loadPromise: Promise<void> | null;
  loaded: boolean;
  save: () => Promise<void>;
  mutationTail: Promise<void>;
  /** Mutations and saves in flight; a store is releasable only at zero. */
  activeOperations: number;
  /** A rejected write makes the in-memory state unsafe to reuse. */
  writeFailed: boolean;
  writeFailure: unknown;
  lastAccessMs: number;
  estimatedBytes: number;
}

export interface ReviewCaptureWriter {
  capture(
    projectPath: string,
    projection: ReviewSourceProjection,
  ): Promise<ReviewCapture>;
}

export interface AddReviewCommentInput {
  anchor: ReviewCommentAnchor;
  text: string;
}

export interface UpdateReviewCommentInput {
  text?: string;
  anchor?: ReviewCommentAnchor;
}

export interface AddReviewFollowUpInput {
  anchor: ReviewCommentAnchor;
  text: string;
}

export interface ArchiveReviewCommentsInput {
  commentIds: string[];
  targetSessionId: string;
  /** Defaults to now; injectable for deterministic tests. */
  submittedAt?: string;
}

export interface AcceptReviewSubmissionInput {
  submissionId: string;
  targetSessionId?: string;
  responseTurnLimit: number;
  deliveryStatus: "queued" | "delivered";
}

/** Deps let tests stub the clock, ids, and git capture boundary. */
export interface ReviewCommentServiceOptions {
  now?: () => string;
  newId?: () => string;
  captureWriter?: ReviewCaptureWriter;
  storagePolicy?: ProjectStoragePolicy;
  /** Projects whose durable mutable state must be preflighted before a toggle. */
  listProjectPaths?: () => Promise<string[]>;
  /** Byte budget for retained clean project stores. */
  maxRetainedStoreBytes?: number;
  /** Release a clean store untouched for this long even when under budget. */
  maxRetainedStoreAgeMs?: number;
  monotonicNowMs?: () => number;
}

export interface ReviewStoreRetentionMetrics {
  retainedStores: number;
  retainedBytes: number;
  releases: number;
  releasesByAge: number;
  protectedSkips: number;
  reloadsAfterRelease: number;
  /** Bumped by every accepted mutation; source version for projections. */
  stateRevision: number;
}

export class ReviewCommentService
  implements ProjectStorageTransitionParticipant
{
  private stores = new Map<string, ProjectStore>();
  private now: () => string;
  private newId: () => string;
  private captureWriter?: ReviewCaptureWriter;
  private storagePolicy: ProjectStoragePolicy;
  private readonly listProjectPaths: () => Promise<string[]>;
  private readonly maxRetainedStoreBytes: number;
  private readonly maxRetainedStoreAgeMs: number;
  private readonly monotonicNowMs: () => number;
  private retainedBytes = 0;
  readonly inbox = new ReviewInboxSources(
    (path) =>
      this.withStorageOperation(async () => (await this.getStore(path)).state),
    (path) => this.storagePolicy.readPaths(path, REVIEW_COMMENTS_FILENAME),
    (path) => this.stores.has(this.filePathFor(path)),
  );
  private releases = 0;
  private releasesByAge = 0;
  private protectedSkips = 0;
  private reloadsAfterRelease = 0;
  /** Store keys released since process start; one per review store. */
  private releasedKeys = new Set<string>();
  private activeStorageOperations = 0;
  private storageOperationsDrained: Promise<void> = Promise.resolve();
  private resolveStorageOperationsDrained: (() => void) | null = null;
  private storageTransitionBarrier: Promise<void> | null = null;

  constructor(options: ReviewCommentServiceOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    this.captureWriter = options.captureWriter;
    this.maxRetainedStoreBytes = Math.max(
      0,
      options.maxRetainedStoreBytes ?? DEFAULT_MAX_RETAINED_STORE_BYTES,
    );
    this.maxRetainedStoreAgeMs = Math.max(
      0,
      options.maxRetainedStoreAgeMs ?? DEFAULT_MAX_RETAINED_STORE_AGE_MS,
    );
    this.monotonicNowMs = options.monotonicNowMs ?? Date.now;
    this.storagePolicy =
      options.storagePolicy ??
      new ProjectStoragePolicy({
        dataDir: getDataDir(),
        getMode: () => "app-data",
      });
    this.listProjectPaths = options.listProjectPaths ?? (async () => []);
  }

  /** Stable version-1 projection for established clients. */
  async getFile(projectPath: string): Promise<ReviewCommentsFile> {
    return this.withStorageOperation(async () => {
      const store = await this.getStore(projectPath);
      return cloneLegacyFile(projectLegacyReviewComments(store.state));
    });
  }

  /** Canonical site/entry/submission state for new routes. */
  async getStoreFile(projectPath: string): Promise<ReviewStoreFile> {
    return this.withStorageOperation(async () => {
      const store = await this.getStore(projectPath);
      return cloneStoreFile(store.state);
    });
  }

  async listComments(projectPath: string): Promise<ReviewComment[]> {
    return (await this.getFile(projectPath)).comments;
  }

  async listPending(projectPath: string): Promise<ReviewComment[]> {
    return (await this.listComments(projectPath)).filter(
      (comment) => comment.status === "pending",
    );
  }

  async getComment(
    projectPath: string,
    id: string,
  ): Promise<ReviewComment | null> {
    return (
      (await this.listComments(projectPath)).find((item) => item.id === id) ??
      null
    );
  }

  async addComment(
    projectPath: string,
    input: AddReviewCommentInput,
  ): Promise<ReviewComment> {
    return this.withMutation(projectPath, async (store) => {
      if (store.state.drafts.length >= MAX_REVIEW_COMMENTS) {
        throw new HttpError(
          413,
          `Review comment limit reached (${MAX_REVIEW_COMMENTS}); submit or delete drafts first.`,
        );
      }
      const entryId = this.newId();
      const siteId = `site-${entryId}`;
      const createdAt = this.now();
      const entry: ReviewReviewerEntry = {
        id: entryId,
        anchor: cloneAnchor(input.anchor),
        text: input.text,
        capture: await this.capture(projectPath, input.anchor),
        createdAt,
      };
      store.state.sites.push({
        id: siteId,
        path: input.anchor.path,
        createdAt,
        entries: [entry],
        outcomes: [],
      });
      store.state.drafts.push({ siteId, entryId });
      await store.save();
      return canonicalEntryToComment(entry, true);
    });
  }

  /** Edit an active draft. Submitted reviewer entries are immutable. */
  async updateComment(
    projectPath: string,
    id: string,
    patch: UpdateReviewCommentInput,
  ): Promise<ReviewComment | null> {
    return this.withMutation(projectPath, async (store) => {
      const found = findDraftEntry(store.state, id);
      if (!found) return null;
      const nextCapture = patch.anchor
        ? await this.capture(projectPath, patch.anchor)
        : undefined;
      if (patch.text !== undefined) found.entry.text = patch.text;
      if (patch.anchor !== undefined && nextCapture) {
        found.entry.anchor = cloneAnchor(patch.anchor);
        found.entry.capture = nextCapture;
        found.site.path = patch.anchor.path;
      }
      await store.save();
      return canonicalEntryToComment(found.entry, true);
    });
  }

  /** Discard an active draft. Historical submitted entries are retained. */
  async deleteComment(projectPath: string, id: string): Promise<boolean> {
    return this.withMutation(projectPath, async (store) => {
      const draftIndex = store.state.drafts.findIndex(
        (ref) => ref.entryId === id,
      );
      if (draftIndex === -1) return false;
      const [draft] = store.state.drafts.splice(draftIndex, 1);
      const site = store.state.sites.find((item) => item.id === draft?.siteId);
      if (site) {
        site.entries = site.entries.filter((entry) => entry.id !== id);
        if (site.entries.length === 0 && site.outcomes.length === 0) {
          store.state.sites = store.state.sites.filter(
            (item) => item.id !== site.id,
          );
        }
      }
      await store.save();
      return true;
    });
  }

  /**
   * Compatibility archive path. New transactional acceptance builds the same
   * canonical summary with a client-supplied id in the next stage.
   */
  async archiveComments(
    projectPath: string,
    input: ArchiveReviewCommentsInput,
  ): Promise<ReviewBatch> {
    return this.withMutation(projectPath, async (store) => {
      const submittedAt = input.submittedAt ?? this.now();
      const batchId = this.newId();
      const requested = new Set(input.commentIds);
      const consumed: string[] = [];
      const entryRefs: ReviewEntryRef[] = [];

      for (let index = store.state.drafts.length - 1; index >= 0; index--) {
        const ref = store.state.drafts[index];
        if (!ref || !requested.has(ref.entryId)) continue;
        const found = findEntry(store.state, ref);
        if (!found) continue;
        found.entry.submittedAt = submittedAt;
        found.entry.submissionId = batchId;
        consumed.unshift(ref.entryId);
        entryRefs.unshift({ ...ref });
        store.state.drafts.splice(index, 1);
      }

      const summary: ReviewSubmissionSummary = {
        id: batchId,
        submittedAt,
        requestedTarget: input.targetSessionId,
        targetSessionId: input.targetSessionId,
        entryRefs,
        status: "legacy",
        responseRevision: 0,
        acknowledgedRevision: 0,
      };
      store.state.submissions.push(summary);
      await store.save();
      return {
        id: batchId,
        submittedAt,
        targetSessionId: input.targetSessionId,
        commentIds: consumed,
      };
    });
  }

  /**
   * Reserve draft entries and freeze their immutable request manifest. Existing
   * manifests bind an id to the same request, so a retry cannot retarget it.
   */
  async prepareSubmission(
    projectPath: string,
    input: PrepareReviewSubmissionInput,
  ): Promise<ReviewSubmissionRequest> {
    validateSubmissionInput(input);
    return this.withMutation(projectPath, async (store) => {
      let existingSummary = store.state.submissions.find(
        (item) => item.id === input.submissionId,
      );
      let existingRequest: ReviewSubmissionRequest | null;
      try {
        existingRequest = await readSubmissionRequest(
          this.storagePolicy,
          projectPath,
          input.submissionId,
        );
      } catch (error) {
        if (
          !(error instanceof InvalidSubmissionRequestError) ||
          (existingSummary && existingSummary.status !== "prepared")
        ) {
          throw error;
        }
        await removeSubmissionRequest(
          this.storagePolicy,
          projectPath,
          input.submissionId,
        );
        if (existingSummary) {
          store.state.submissions = store.state.submissions.filter(
            (item) => item.id !== input.submissionId,
          );
          await store.save();
          existingSummary = undefined;
        }
        existingRequest = null;
      }

      if (existingRequest) {
        assertSameSubmissionRequest(existingRequest, input);
        if (!existingSummary) {
          reserveRequestEntries(store.state, existingRequest);
          store.state.submissions.push(summaryFromRequest(existingRequest));
          await store.save();
        }
        return cloneSubmissionRequest(existingRequest);
      }
      if (existingSummary) {
        // Startup recovery rolls back this incomplete durable reservation. The
        // caller can immediately prepare the same id again from still-live drafts.
        store.state.submissions = store.state.submissions.filter(
          (item) => item.id !== input.submissionId,
        );
        await store.save();
      }

      const requested = new Set(input.commentIds);
      const reservedElsewhere = new Set(
        store.state.submissions
          .filter((item) => item.status === "prepared")
          .flatMap((item) => item.entryRefs.map((ref) => entryRefKey(ref))),
      );
      const refs = store.state.drafts.filter(
        (ref) =>
          requested.has(ref.entryId) &&
          !reservedElsewhere.has(entryRefKey(ref)),
      );
      if (refs.length !== requested.size) {
        throw new HttpError(
          409,
          "One or more review comments are no longer pending or are being submitted",
        );
      }
      const submittedAt = this.now();
      const request: ReviewSubmissionRequest = {
        version: REVIEW_SUBMISSION_REQUEST_VERSION,
        submissionId: input.submissionId,
        submittedAt,
        requestedTarget: input.requestedTarget,
        entries: refs.map((ref) => {
          const found = findEntry(store.state, ref);
          const relocation = input.relocations.get(ref.entryId);
          if (!found || !relocation) {
            throw new HttpError(
              409,
              "Review comment changed before submission",
            );
          }
          return {
            ...ref,
            text: found.entry.text,
            anchor: cloneAnchor(found.entry.anchor),
            capture: cloneCapture(found.entry.capture),
            relocation: cloneRelocation(relocation),
          };
        }),
        ...(input.name ? { name: input.name } : {}),
      };
      store.state.submissions.push(summaryFromRequest(request));
      await store.save();
      try {
        await writeSubmissionRequest(this.storagePolicy, projectPath, request);
      } catch (error) {
        store.state.submissions = store.state.submissions.filter(
          (item) => item.id !== input.submissionId,
        );
        await store.save();
        throw error;
      }
      return cloneSubmissionRequest(request);
    });
  }

  /** Archive a prepared submission after the launcher accepted its keyed turn. */
  async acceptSubmission(
    projectPath: string,
    input: AcceptReviewSubmissionInput,
  ): Promise<ReviewSubmissionSummary | null> {
    return this.withMutation(projectPath, async (store) => {
      const summary = store.state.submissions.find(
        (item) => item.id === input.submissionId,
      );
      if (!summary) return null;
      if (summary.status === "accepted") {
        let changed = false;
        if (
          input.deliveryStatus === "delivered" &&
          summary.deliveryStatus !== "delivered"
        ) {
          summary.deliveryStatus = "delivered";
          changed = true;
        }
        if (
          input.targetSessionId &&
          summary.targetSessionId !== input.targetSessionId
        ) {
          summary.targetSessionId = input.targetSessionId;
          setOutcomeSession(store.state, summary.id, input.targetSessionId);
          changed = true;
        }
        if (changed) await store.save();
        return cloneSubmission(summary);
      }
      const request = await readSubmissionRequest(
        this.storagePolicy,
        projectPath,
        input.submissionId,
      );
      if (!request) {
        throw new HttpError(409, "Submission request manifest is missing");
      }
      summary.status = "accepted";
      summary.deliveryStatus = input.deliveryStatus;
      summary.responseTurnsObserved = 0;
      summary.responseTurnLimit = input.responseTurnLimit;
      if (input.targetSessionId)
        summary.targetSessionId = input.targetSessionId;
      const acceptedKeys = new Set(summary.entryRefs.map(entryRefKey));
      store.state.drafts = store.state.drafts.filter(
        (ref) => !acceptedKeys.has(entryRefKey(ref)),
      );
      for (const ref of summary.entryRefs) {
        const found = findEntry(store.state, ref);
        if (!found) continue;
        found.entry.submittedAt = summary.submittedAt;
        found.entry.submissionId = summary.id;
      }
      await store.save();
      return cloneSubmission(summary);
    });
  }

  /** Release a reservation after the launcher rejects before acceptance. */
  async releaseSubmission(
    projectPath: string,
    submissionId: string,
  ): Promise<boolean> {
    return this.withMutation(projectPath, async (store) => {
      const summary = store.state.submissions.find(
        (item) => item.id === submissionId,
      );
      if (summary?.status !== "prepared") return false;
      store.state.submissions = store.state.submissions.filter(
        (item) => item.id !== submissionId,
      );
      await store.save();
      return true;
    });
  }

  /** Attach the eventual canonical YA id to a previously queued submission. */
  async associateSubmissionSession(
    projectPath: string,
    submissionId: string,
    sessionId: string,
  ): Promise<ReviewSubmissionSummary | null> {
    return this.withMutation(projectPath, async (store) => {
      const summary = store.state.submissions.find(
        (item) => item.id === submissionId,
      );
      if (!summary || summary.status === "legacy") return null;
      summary.targetSessionId = sessionId;
      setOutcomeSession(store.state, submissionId, sessionId);
      await store.save();
      return cloneSubmission(summary);
    });
  }

  /** Check every still-bounded submission associated with this YA session. */
  async observeAssistantTurn(
    projectPath: string,
    sessionId: string,
  ): Promise<
    Array<{ submissionId: string; status: ReviewResponseReadStatus }>
  > {
    return this.withMutation(projectPath, async (store) => {
      const submissions = store.state.submissions.filter(
        (submission) =>
          submission.status === "accepted" &&
          submission.deliveryStatus === "delivered" &&
          submission.targetSessionId === sessionId &&
          submission.responseTurnsObserved !== undefined &&
          submission.responseTurnLimit !== undefined &&
          submission.responseTurnsObserved < submission.responseTurnLimit,
      );
      const results = [];
      for (const submission of submissions) {
        submission.responseTurnsObserved =
          (submission.responseTurnsObserved ?? 0) + 1;
        results.push({
          submissionId: submission.id,
          status: await ingestSubmissionResponse(
            this.storagePolicy,
            projectPath,
            store.state,
            submission,
            this.now,
          ),
        });
      }
      if (submissions.length > 0) await store.save();
      return results;
    });
  }

  /** User-triggered response check, including after the automatic window. */
  async refreshSubmissionResponse(
    projectPath: string,
    submissionId: string,
  ): Promise<ReviewResponseReadStatus | null> {
    return this.withMutation(projectPath, async (store) => {
      const submission = store.state.submissions.find(
        (item) => item.id === submissionId,
      );
      if (!submission) return null;
      const status = await ingestSubmissionResponse(
        this.storagePolicy,
        projectPath,
        store.state,
        submission,
        this.now,
      );
      if (status === "ingested") await store.save();
      return status;
    });
  }

  /** Create a fresh active entry at an existing discussion site. */
  async addFollowUp(
    projectPath: string,
    siteId: string,
    input: AddReviewFollowUpInput,
  ): Promise<ReviewReviewerEntry | null> {
    return this.withMutation(projectPath, async (store) => {
      if (store.state.drafts.length >= MAX_REVIEW_COMMENTS) {
        throw new HttpError(
          413,
          `Review comment limit reached (${MAX_REVIEW_COMMENTS}); submit or delete drafts first.`,
        );
      }
      const site = store.state.sites.find((item) => item.id === siteId);
      if (!site) return null;
      if (store.state.drafts.some((draft) => draft.siteId === siteId)) {
        throw new HttpError(
          409,
          "This review site already has an active draft",
        );
      }
      const entryId = this.newId();
      const entry: ReviewReviewerEntry = {
        id: entryId,
        anchor: cloneAnchor(input.anchor),
        text: input.text,
        capture: await this.capture(projectPath, input.anchor),
        createdAt: this.now(),
      };
      site.entries.push(entry);
      site.path = input.anchor.path;
      delete site.resolvedAt;
      store.state.drafts.push({ siteId, entryId });
      await store.save();
      return cloneReviewerEntry(entry);
    });
  }

  async resolveSite(projectPath: string, siteId: string): Promise<boolean> {
    return this.withMutation(projectPath, async (store) => {
      const site = store.state.sites.find((item) => item.id === siteId);
      if (!site) return false;
      if (store.state.drafts.some((draft) => draft.siteId === siteId)) {
        throw new HttpError(
          409,
          "Submit or discard the pending follow-up before resolving this site",
        );
      }
      site.resolvedAt = this.now();
      await store.save();
      return true;
    });
  }

  async acknowledgeSubmission(
    projectPath: string,
    submissionId: string,
  ): Promise<ReviewSubmissionSummary | null> {
    return this.withMutation(projectPath, async (store) => {
      const submission = store.state.submissions.find(
        (item) => item.id === submissionId,
      );
      if (!submission) return null;
      submission.acknowledgedRevision = submission.responseRevision;
      await store.save();
      return cloneSubmission(submission);
    });
  }

  filePathFor(projectPath: string): string {
    return this.storagePolicy.writePath(projectPath, REVIEW_COMMENTS_FILENAME);
  }

  submissionDirectoryFor(projectPath: string, submissionId: string): string {
    return submissionDirectoryFor(
      this.storagePolicy,
      projectPath,
      submissionId,
    );
  }

  async existingSubmissionDirectoryFor(
    projectPath: string,
    submissionId: string,
  ): Promise<string> {
    return this.withStorageOperation(async () => {
      const request = await readSubmissionRequestRecord(
        this.storagePolicy,
        projectPath,
        submissionId,
      );
      return request
        ? path.dirname(request.sourcePath)
        : this.submissionDirectoryFor(projectPath, submissionId);
    });
  }

  requestPathFor(projectPath: string, submissionId: string): string {
    return requestPathFor(this.storagePolicy, projectPath, submissionId);
  }

  responsePathFor(projectPath: string, submissionId: string): string {
    return path.join(
      this.submissionDirectoryFor(projectPath, submissionId),
      RESPONSE_FILENAME,
    );
  }

  reset(): void {
    this.inbox.reset();
    this.stores.clear();
    this.releasedKeys.clear();
    this.retainedBytes = 0;
  }

  private async capture(
    projectPath: string,
    anchor: ReviewCommentAnchor,
  ): Promise<ReviewCapture> {
    return anchor.projection && this.captureWriter
      ? this.captureWriter.capture(projectPath, anchor.projection)
      : { status: "legacy-missing" };
  }

  private async getStore(
    projectPath: string,
    pinOperation = false,
  ): Promise<ProjectStore> {
    const storeKey = this.filePathFor(projectPath);
    let store = this.stores.get(storeKey);
    if (store?.writeFailed) {
      if (store.activeOperations > 0) throw store.writeFailure;
      this.releaseStore(storeKey, store);
      store = undefined;
    }
    if (!store) {
      if (this.releasedKeys.has(storeKey)) this.reloadsAfterRelease += 1;
      const created: ProjectStore = {
        projectPath,
        state: emptyReviewStoreFile(),
        logicalRevision: 0,
        hasPersistedState: false,
        loadPromise: null,
        loaded: false,
        save: () => Promise.resolve(),
        mutationTail: Promise.resolve(),
        activeOperations: 0,
        writeFailed: false,
        writeFailure: undefined,
        lastAccessMs: this.monotonicNowMs(),
        estimatedBytes: 0,
      };
      const saver = createCoalescingSaver(() =>
        this.writeStoreToMode(created, this.storagePolicy.mode),
      );
      // A save in flight pins the store: releasing it would strand the only
      // copy of state the writer has not yet reached disk with.
      created.save = () => {
        created.activeOperations += 1;
        // Readers can see the mutation before the coalesced save lands.
        this.inbox.changed(projectPath);
        created.logicalRevision += 1;
        return saver
          .save()
          .catch((error) => {
            this.inbox.changed(projectPath);
            created.writeFailed = true;
            created.writeFailure = error;
            throw error;
          })
          .finally(() => {
            created.activeOperations -= 1;
            this.measureStore(created);
            this.releaseFailedStore(storeKey, created);
          });
      };
      this.stores.set(storeKey, created);
      store = created;
    }
    store.lastAccessMs = this.monotonicNowMs();
    if (pinOperation) store.activeOperations += 1;
    try {
      if (!store.loaded) {
        if (!store.loadPromise)
          store.loadPromise = this.load(projectPath, store);
        await store.loadPromise;
        this.measureStore(store);
      }
      this.releaseIdleStores(storeKey);
      return store;
    } catch (error) {
      if (pinOperation) store.activeOperations -= 1;
      this.releaseFailedStore(storeKey, store);
      throw error;
    }
  }

  private async withMutation<T>(
    projectPath: string,
    mutate: (store: ProjectStore) => Promise<T>,
  ): Promise<T> {
    const releaseStorageOperation = await this.acquireStorageOperation();
    try {
      // Pin synchronously with store acquisition, before loading or another
      // project's budget enforcement can release this operation's owner.
      const storeKey = this.filePathFor(projectPath);
      const store = await this.getStore(projectPath, true);
      const runMutation = (): Promise<T> => {
        if (store.writeFailed) return Promise.reject(store.writeFailure);
        return mutate(store);
      };
      const run = store.mutationTail.then(runMutation, runMutation);
      store.mutationTail = run.then(
        () => undefined,
        () => undefined,
      );
      return await run.finally(() => {
        store.activeOperations -= 1;
        if (this.stores.get(storeKey) === store) {
          this.measureStore(store);
          this.releaseFailedStore(storeKey, store);
        }
      });
    } finally {
      releaseStorageOperation();
    }
  }

  private async withStorageOperation<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    const release = await this.acquireStorageOperation();
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async acquireStorageOperation(): Promise<() => void> {
    while (this.storageTransitionBarrier !== null) {
      await this.storageTransitionBarrier;
    }
    if (this.activeStorageOperations === 0) {
      this.storageOperationsDrained = new Promise<void>((resolve) => {
        this.resolveStorageOperationsDrained = resolve;
      });
    }
    this.activeStorageOperations += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeStorageOperations -= 1;
      if (this.activeStorageOperations === 0) {
        this.resolveStorageOperationsDrained?.();
        this.resolveStorageOperationsDrained = null;
      }
    };
  }

  async withStorageTransition<T>(
    targetMode: ProjectDirectoryStorage,
    commit: () => Promise<T>,
  ): Promise<T> {
    let releaseBarrier!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const previousBarrier = this.storageTransitionBarrier ?? Promise.resolve();
    const currentBarrier = previousBarrier.then(() => gate);
    this.storageTransitionBarrier = currentBarrier;

    await previousBarrier;
    if (this.activeStorageOperations > 0) {
      await this.storageOperationsDrained;
    }
    try {
      const storesByProject = new Map(
        [...this.stores.values()].map((store) => [store.projectPath, store]),
      );
      const projectPaths = new Set([
        ...storesByProject.keys(),
        ...(await this.listProjectPaths()),
      ]);
      for (const projectPath of projectPaths) {
        const retained = storesByProject.get(projectPath);
        const store =
          retained?.loaded && !retained.writeFailed
            ? retained
            : await this.getStore(projectPath);
        if (!store.hasPersistedState) continue;
        await this.writeStoreToMode(store, targetMode);
      }
      const result = await commit();
      if (this.storagePolicy.mode !== targetMode) {
        throw new Error("Review storage transition did not change modes");
      }
      this.inbox.reset();
      this.releaseAllStores();
      return result;
    } finally {
      releaseBarrier();
      if (this.storageTransitionBarrier === currentBarrier) {
        this.storageTransitionBarrier = null;
      }
    }
  }

  getRetentionMetrics(): ReviewStoreRetentionMetrics {
    return {
      retainedStores: this.stores.size,
      retainedBytes: this.retainedBytes,
      releases: this.releases,
      releasesByAge: this.releasesByAge,
      protectedSkips: this.protectedSkips,
      reloadsAfterRelease: this.reloadsAfterRelease,
      stateRevision: this.inbox.revision,
    };
  }

  private measureStore(store: ProjectStore): void {
    const bytes = Buffer.byteLength(JSON.stringify(store.state));
    this.retainedBytes += bytes - store.estimatedBytes;
    store.estimatedBytes = bytes;
  }

  private isReleasable(store: ProjectStore): boolean {
    return store.loaded && store.activeOperations === 0;
  }

  /**
   * Release clean, inactive project stores. One Inbox pass must not keep every
   * project's sites, entries, and outcomes resident for the server's lifetime.
   */
  private releaseIdleStores(keepKey: string): void {
    const now = this.monotonicNowMs();
    if (this.maxRetainedStoreAgeMs > 0) {
      for (const [key, store] of this.stores) {
        if (key === keepKey) continue;
        if (now - store.lastAccessMs < this.maxRetainedStoreAgeMs) continue;
        if (!this.isReleasable(store)) {
          this.protectedSkips += 1;
          continue;
        }
        this.releaseStore(key, store);
        this.releasesByAge += 1;
      }
    }
    if (this.retainedBytes <= this.maxRetainedStoreBytes) return;

    const releasable = [...this.stores]
      .filter(([key, store]) => key !== keepKey && this.isReleasable(store))
      .sort(([, left], [, right]) => left.lastAccessMs - right.lastAccessMs);
    for (const [key, store] of releasable) {
      if (this.retainedBytes <= this.maxRetainedStoreBytes) return;
      this.releaseStore(key, store);
    }
  }

  private releaseStore(key: string, store: ProjectStore): void {
    this.retainedBytes -= store.estimatedBytes;
    this.stores.delete(key);
    this.releasedKeys.add(key);
    this.releases += 1;
  }

  private releaseAllStores(): void {
    for (const [key, store] of this.stores) {
      this.releaseStore(key, store);
    }
  }

  private releaseFailedStore(key: string, store: ProjectStore): void {
    if (
      !store.writeFailed ||
      store.activeOperations !== 0 ||
      this.stores.get(key) !== store
    ) {
      return;
    }
    this.releaseStore(key, store);
  }

  private async load(projectPath: string, store: ProjectStore): Promise<void> {
    let needsSave = false;
    const candidates: LoadedReviewStore[] = [];
    for (const sourcePath of this.storagePolicy.readPaths(
      projectPath,
      REVIEW_COMMENTS_FILENAME,
    )) {
      try {
        candidates.push(await readPersistedReviewStore(sourcePath));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          console.warn(
            `[ReviewCommentService] Failed to read review state at ${sourcePath}:`,
            error,
          );
        }
      }
    }
    if (candidates.length === 0) return this.finishEmptyLoad(store);

    candidates.sort(
      (left, right) => right.logicalRevision - left.logicalRevision,
    );
    const selected = candidates[0];
    if (!selected) return this.finishEmptyLoad(store);
    const conflicting = candidates.find(
      (candidate) =>
        candidate.logicalRevision === selected.logicalRevision &&
        candidate.stateSha256 !== selected.stateSha256,
    );
    if (conflicting) throw new ReviewStorageConflictError();

    store.state = selected.state;
    store.logicalRevision = selected.logicalRevision;
    store.hasPersistedState = true;
    const recovered: ReviewSubmissionSummary[] = [];
    for (const submission of store.state.submissions) {
      if (submission.status !== "prepared") {
        recovered.push(submission);
        continue;
      }
      if (
        await hasSubmissionRequest(
          this.storagePolicy,
          projectPath,
          submission.id,
        )
      ) {
        recovered.push(submission);
      } else {
        needsSave = true;
      }
    }
    store.state.submissions = recovered;
    store.loaded = true;
    if (needsSave) await store.save();
  }

  private async writeStoreToMode(
    store: ProjectStore,
    mode: ProjectDirectoryStorage,
  ): Promise<void> {
    const filePath = await this.storagePolicy.ensureParentForWriteFor(
      mode,
      store.projectPath,
      REVIEW_COMMENTS_FILENAME,
    );
    await writePersistedReviewStore(
      filePath,
      store.state,
      store.logicalRevision,
    );
    const verified = await readPersistedReviewStore(filePath);
    const expectedSha256 = reviewStoreSha256(store.state);
    if (
      verified.logicalRevision !== store.logicalRevision ||
      verified.stateSha256 !== expectedSha256
    ) {
      throw new Error("Source Review state verification failed after write");
    }
    store.hasPersistedState = true;
  }

  private finishEmptyLoad(store: ProjectStore): void {
    store.state = emptyReviewStoreFile();
    store.logicalRevision = 0;
    store.hasPersistedState = false;
    store.loaded = true;
  }
}
