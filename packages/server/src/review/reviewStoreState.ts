/**
 * Entry lookups and detached copies over canonical ReviewStoreFile state.
 * Copies keep callers from reaching the service's retained state.
 */

import type {
  ReviewCapture,
  ReviewComment,
  ReviewCommentAnchor,
  ReviewCommentsFile,
  ReviewEntryRef,
  ReviewReviewerEntry,
  ReviewStoreFile,
  ReviewSubmissionSummary,
} from "@yep-anywhere/shared";

export function findEntry(store: ReviewStoreFile, ref: ReviewEntryRef) {
  const site = store.sites.find((item) => item.id === ref.siteId);
  const entry = site?.entries.find((item) => item.id === ref.entryId);
  return site && entry ? { site, entry } : null;
}

export function setOutcomeSession(
  store: ReviewStoreFile,
  submissionId: string,
  sessionId: string,
): void {
  for (const site of store.sites) {
    for (const outcome of site.outcomes) {
      if (outcome.submissionId === submissionId) {
        outcome.sessionId = sessionId;
      }
    }
  }
}

export function entryRefKey(ref: ReviewEntryRef): string {
  return `${ref.siteId}\0${ref.entryId}`;
}

export function cloneCapture(capture: ReviewCapture): ReviewCapture {
  return capture.status === "captured"
    ? { ...capture, projection: { ...capture.projection } }
    : { status: "legacy-missing" };
}

export function findDraftEntry(store: ReviewStoreFile, entryId: string) {
  const ref = store.drafts.find((item) => item.entryId === entryId);
  return ref ? findEntry(store, ref) : null;
}

export function cloneAnchor(anchor: ReviewCommentAnchor): ReviewCommentAnchor {
  return {
    ...anchor,
    revision: { ...anchor.revision },
    ...(anchor.projection ? { projection: { ...anchor.projection } } : {}),
  };
}

export function canonicalEntryToComment(
  entry: ReviewReviewerEntry,
  pending: boolean,
): ReviewComment {
  return {
    id: entry.id,
    anchor: cloneAnchor(entry.anchor),
    text: entry.text,
    status: pending ? "pending" : "archived",
    createdAt: entry.createdAt,
    ...(!pending && entry.submittedAt ? { archivedAt: entry.submittedAt } : {}),
    ...(!pending && entry.submissionId ? { batchId: entry.submissionId } : {}),
  };
}

export function cloneReviewerEntry(
  entry: ReviewReviewerEntry,
): ReviewReviewerEntry {
  return {
    ...entry,
    anchor: cloneAnchor(entry.anchor),
    capture:
      entry.capture.status === "captured"
        ? {
            ...entry.capture,
            projection: { ...entry.capture.projection },
          }
        : { status: "legacy-missing" },
  };
}

export function cloneSubmission(
  submission: ReviewSubmissionSummary,
): ReviewSubmissionSummary {
  return {
    ...submission,
    entryRefs: submission.entryRefs.map((ref) => ({ ...ref })),
  };
}

export function cloneLegacyFile(file: ReviewCommentsFile): ReviewCommentsFile {
  return {
    version: file.version,
    comments: file.comments.map((comment) => ({
      ...comment,
      anchor: cloneAnchor(comment.anchor),
    })),
    batches: file.batches.map((batch) => ({
      ...batch,
      commentIds: [...batch.commentIds],
    })),
  };
}

export function cloneStoreFile(file: ReviewStoreFile): ReviewStoreFile {
  return {
    version: file.version,
    sites: file.sites.map((site) => ({
      ...site,
      entries: site.entries.map(cloneReviewerEntry),
      outcomes: site.outcomes.map((outcome) => ({ ...outcome })),
    })),
    drafts: file.drafts.map((draft) => ({ ...draft })),
    submissions: file.submissions.map(cloneSubmission),
  };
}
