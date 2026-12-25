import { isLimitedRequest } from "../auth/principal.js";
import { creationProvenanceForHeaders } from "../sessions/creation-provenance.js";
/**
 * Source-review draft-comment CRUD (topic: source-review-to-session).
 *
 * The client leaves line comments that accumulate as server-owned drafts;
 * these routes are the create/read/update/delete surface over
 * {@link ReviewCommentService}. Preview and submit (stages P5) land here later
 * as sibling routes — kept out of the 1200-line git-status.ts by design.
 *
 * Mounted at `/api/projects`, so paths are `/:projectId/review/comments...`.
 */

import {
  MAX_REVIEW_COMMENT_TEXT_LENGTH,
  type ReviewComment,
  type ReviewCommentAnchor,
  parseReviewCommentAnchor,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import type { ProjectScanner } from "../projects/scanner.js";
import { ReviewCommentService } from "../review/ReviewCommentService.js";
import {
  composeReviewTurn,
  composeSubmissionReviewTurn,
} from "../review/composeReviewTurn.js";
import {
  type AnchorRelocation,
  relocateAnchors,
} from "../review/relocateAnchors.js";
import { structuredErrorHandler } from "../middleware/error-handler.js";
import type { ReviewSessionLauncher } from "../review/reviewSessionLauncher.js";
import { repositoryRelativePath } from "../review/repositoryPath.js";
import { resolveProjectPath } from "./projectParam.js";
import {
  type ReviewSubmitRequest,
  parseReviewSubmitRequest,
} from "./review-submit-request.js";

export interface ReviewCommentsDeps {
  signal?: AbortSignal;
  scanner: ProjectScanner;
  /** Injectable for tests (stub clock/id); a fresh service by default. */
  service?: ReviewCommentService;
  /** Launches/continues the review session on submit. Absent → submit 501s. */
  launcher?: ReviewSessionLauncher;
  /** Gates the version-2 capture/submission contract; default-off in app. */
  isSubmissionsEnabled?: () => boolean;
  /** Frozen onto each accepted delivery; defaults to the product value. */
  getResponseTurnLimit?: () => number;
}

export function createReviewCommentsRoutes(deps: ReviewCommentsDeps): Hono {
  const routes = new Hono();
  // When mounted, thrown errors (e.g. the service's HttpError 413 at the
  // draft cap) reach the root app's identical handler; this local install
  // covers direct requests against the unmounted sub-app, as in tests.
  routes.onError(structuredErrorHandler);
  const service = deps.service ?? new ReviewCommentService();

  // GET /:projectId/review/comments — full draft store (comments + batches).
  routes.get("/:projectId/review/comments", async (c) => {
    const projectPath = await resolveProjectPath(c, deps.scanner);
    if (typeof projectPath !== "string") return projectPath;
    const file = await service.getFile(projectPath);
    const pendingCount = file.comments.filter(
      (comment) => comment.status === "pending",
    ).length;
    return c.json({ ...file, pendingCount });
  });

  // POST /:projectId/review/comments { anchor, text } — create a pending draft.
  routes.post("/:projectId/review/comments", async (c) => {
    const projectPath = await resolveProjectPath(c, deps.scanner);
    if (typeof projectPath !== "string") return projectPath;

    const body = await readJsonBody(c);
    if (!body) return c.json({ error: "Invalid JSON body" }, 400);

    const anchor = parseReviewCommentAnchor(body.anchor);
    if (!anchor) return c.json({ error: "Invalid comment anchor" }, 400);
    if (!validateAnchorPaths(anchor)) {
      return c.json({ error: "Invalid comment anchor path" }, 400);
    }

    const textError = validateText(body.text, { required: true });
    if (textError) return c.json({ error: textError }, 400);

    const comment = await service.addComment(projectPath, {
      anchor: reviewAnchorForConfiguredWorkflow(anchor, deps),
      text: body.text as string,
    });
    return c.json({ comment }, 201);
  });

  // PATCH /:projectId/review/comments/:commentId { text?, anchor? }
  routes.patch("/:projectId/review/comments/:commentId", async (c) => {
    const projectPath = await resolveProjectPath(c, deps.scanner);
    if (typeof projectPath !== "string") return projectPath;

    const body = await readJsonBody(c);
    if (!body) return c.json({ error: "Invalid JSON body" }, 400);

    const patch: {
      text?: string;
      anchor?: ReturnType<typeof parseReviewCommentAnchor>;
    } = {};
    if (body.text !== undefined) {
      const textError = validateText(body.text, { required: false });
      if (textError) return c.json({ error: textError }, 400);
      patch.text = body.text as string;
    }
    if (body.anchor !== undefined) {
      const anchor = parseReviewCommentAnchor(body.anchor);
      if (!anchor) return c.json({ error: "Invalid comment anchor" }, 400);
      if (!validateAnchorPaths(anchor)) {
        return c.json({ error: "Invalid comment anchor path" }, 400);
      }
      patch.anchor = reviewAnchorForConfiguredWorkflow(anchor, deps);
    }

    const comment = await service.updateComment(
      projectPath,
      c.req.param("commentId"),
      { text: patch.text, anchor: patch.anchor ?? undefined },
    );
    if (!comment) {
      return c.json({ error: "Pending comment not found" }, 404);
    }
    return c.json({ comment });
  });

  // DELETE /:projectId/review/comments/:commentId — discard a pending draft.
  routes.delete("/:projectId/review/comments/:commentId", async (c) => {
    const projectPath = await resolveProjectPath(c, deps.scanner);
    if (typeof projectPath !== "string") return projectPath;
    const deleted = await service.deleteComment(
      projectPath,
      c.req.param("commentId"),
    );
    if (!deleted) {
      return c.json({ error: "Pending comment not found" }, 404);
    }
    return c.json({ ok: true });
  });

  // POST /:projectId/review/preview — relocate every pending anchor and return
  // per-comment relocated|gone, gone-first and pre-selected discard. A dry run
  // of submit; mutates nothing, so it stops when its client goes away.
  routes.post("/:projectId/review/preview", async (c) => {
    const projectPath = await resolveProjectPath(c, deps.scanner);
    if (typeof projectPath !== "string") return projectPath;
    const { signal } = c.req.raw;
    const pending = await service.listPending(projectPath);
    let relocations: AnchorRelocation[];
    try {
      relocations = await relocateAnchors(
        projectPath,
        pending.map((comment) => comment.anchor),
        signal,
      );
    } catch (error) {
      if (signal.aborted) return new Response(null, { status: 499 });
      throw error;
    }
    const items = pending.map((comment, index) => {
      const relocation = relocations[index] as AnchorRelocation;
      return {
        comment,
        relocation,
        // Stale comments default to discard — usually too late to act on.
        defaultDiscard: relocation.status === "gone",
      };
    });
    // Gone comments first, so the discard-default block reads at the top.
    items.sort((a, b) => Number(b.defaultDiscard) - Number(a.defaultDiscard));
    return c.json({ items, pendingCount: pending.length });
  });

  // POST /:projectId/review/submit { include: string[], target: "new"|sessionId }
  // Re-relocate the included comments, compose the turn, launch/continue the
  // session, then archive the consumed batch against that session.
  routes.post("/:projectId/review/submit", async (c) => {
    // A new review session launches with the owner's authority, and a
    // follow-up reaches whichever session the body names.
    if (isLimitedRequest(c)) {
      return c.json({ error: "Not permitted for this user" }, 403);
    }
    const projectPath = await resolveProjectPath(c, deps.scanner);
    if (typeof projectPath !== "string") return projectPath;
    if (!deps.launcher) {
      return c.json({ error: "Review submit is not available" }, 501);
    }

    const body = await readJsonBody(c);
    if (!body) return c.json({ error: "Invalid JSON body" }, 400);

    const submit = parseReviewSubmitRequest(
      body,
      deps.isSubmissionsEnabled?.() === true,
    );
    if ("error" in submit) return c.json({ error: submit.error }, 400);
    const { submissionId } = submit;

    if (submissionId !== undefined) {
      const existing = (
        await service.getStoreFile(projectPath)
      ).submissions.find(
        (item) => item.id === submissionId && item.status === "accepted",
      );
      if (existing) return acceptedSubmissionResponse(c, existing);
    }

    const pending = await service.listPending(projectPath);
    const includeSet = new Set(submit.include);
    const included = pending.filter((comment) => includeSet.has(comment.id));
    if (included.length === 0) {
      return c.json({ error: "No matching pending comments to submit" }, 400);
    }

    const turn = await composeSubmittedTurn(
      service,
      projectPath,
      submit,
      included,
    );
    const releaseReservation = async () => {
      if (submissionId !== undefined) {
        await service.releaseSubmission(projectPath, submissionId);
      }
    };
    const delivery = await deliverReviewTurn(deps.launcher, {
      projectPath,
      turn,
      submit,
      creation: reviewCreation(c.req.raw.headers, deps.signal),
    }).catch(async (error: unknown) => {
      await releaseReservation();
      throw error;
    });
    if (delivery.status === "queue-full") {
      await releaseReservation();
      return c.json(
        { error: "Queue is full", maxQueueSize: delivery.maxQueueSize },
        503,
      );
    }

    if (submissionId !== undefined) {
      const accepted = await service.acceptSubmission(projectPath, {
        submissionId,
        targetSessionId: delivery.sessionId,
        deliveryStatus: delivery.status,
        responseTurnLimit: deps.getResponseTurnLimit?.() ?? 8,
      });
      if (!accepted) {
        return c.json({ error: "Submission reservation was lost" }, 409);
      }
      return acceptedSubmissionResponse(c, accepted);
    }
    // Version-1 behavior keeps drafts pending until delivery.
    if (delivery.status === "queued") return c.json({ status: "queued" }, 202);

    const { sessionId } = delivery;
    const batch = await service.archiveComments(projectPath, {
      commentIds: included.map((comment) => comment.id),
      targetSessionId: sessionId,
    });
    return c.json({ sessionId, batchId: batch.id, consumed: batch.commentIds });
  });

  return routes;
}

/**
 * The turn text for the included comments, against anchors relocated now. A
 * submission also reserves its comments, until it is accepted or released.
 */
async function composeSubmittedTurn(
  service: ReviewCommentService,
  projectPath: string,
  submit: ReviewSubmitRequest,
  included: ReviewComment[],
): Promise<string> {
  const { target, submissionId, name } = submit;
  // No request signal: an accepted submission outlives its client.
  const relocated = await relocateAnchors(
    projectPath,
    included.map((comment) => comment.anchor),
  );
  const relocations = new Map<string, AnchorRelocation>();
  included.forEach((comment, index) => {
    relocations.set(comment.id, relocated[index] as AnchorRelocation);
  });
  const followUp = target !== "new";
  if (submissionId === undefined) {
    return composeReviewTurn({
      comments: included,
      relocations,
      reviewFileRelPath: service.filePathFor(projectPath),
      followUp,
    });
  }
  const request = await service.prepareSubmission(projectPath, {
    submissionId,
    ...(name ? { name } : {}),
    commentIds: included.map((comment) => comment.id),
    requestedTarget: target,
    relocations,
  });
  return composeSubmissionReviewTurn({
    request,
    submissionDirectoryRelPath: await service.existingSubmissionDirectoryFor(
      projectPath,
      request.submissionId,
    ),
    followUp,
  });
}

type ReviewCreation = NonNullable<
  Parameters<ReviewSessionLauncher["startReviewSession"]>[4]
>;

/** A review session is the owner's, whoever's request started it. */
function reviewCreation(
  headers: Headers,
  signal: AbortSignal | undefined,
): ReviewCreation {
  return {
    context: {
      owner: { kind: "superuser" },
      source: {
        kind: "request",
        provenance: creationProvenanceForHeaders(headers),
      },
    },
    authorize: async () => {
      if (signal?.aborted)
        throw new Error("Review creation owner is shutting down");
    },
  };
}

type ReviewDelivery =
  | { status: "queue-full"; maxQueueSize?: number }
  /** A new session still waiting for its launch may have no id yet. */
  | { status: "queued"; sessionId?: string }
  | { status: "delivered"; sessionId: string };

/** Starts the review session, or continues the one the request names. */
async function deliverReviewTurn(
  launcher: ReviewSessionLauncher,
  {
    projectPath,
    turn,
    submit: { target, newSession, submissionId },
    creation,
  }: {
    projectPath: string;
    turn: string;
    submit: ReviewSubmitRequest;
    creation: ReviewCreation;
  },
): Promise<ReviewDelivery> {
  if (target !== "new") {
    const result = await launcher.deliverFollowUp(
      projectPath,
      target,
      turn,
      submissionId,
    );
    return result.status === "queue-full"
      ? result
      : { status: result.status, sessionId: target };
  }
  const result = await launcher.startReviewSession(
    projectPath,
    turn,
    newSession,
    submissionId,
    creation,
  );
  return result.status === "started"
    ? { status: "delivered", sessionId: result.sessionId }
    : result;
}

function acceptedSubmissionResponse(
  c: { json: (body: unknown, status?: 200 | 202) => Response },
  submission: {
    id: string;
    targetSessionId?: string;
    entryRefs: Array<{ entryId: string }>;
    deliveryStatus?: "queued" | "delivered";
  },
): Response {
  const body = {
    submissionId: submission.id,
    batchId: submission.id,
    consumed: submission.entryRefs.map((ref) => ref.entryId),
    ...(submission.targetSessionId
      ? { sessionId: submission.targetSessionId }
      : {}),
    ...(submission.deliveryStatus === "queued" ? { status: "queued" } : {}),
  };
  return submission.deliveryStatus === "queued"
    ? c.json(body, 202)
    : c.json(body, 200);
}

function reviewAnchorForConfiguredWorkflow(
  anchor: ReviewCommentAnchor,
  deps: ReviewCommentsDeps,
): ReviewCommentAnchor {
  if (deps.isSubmissionsEnabled?.() && anchor.projection) return anchor;
  const legacyAnchor = { ...anchor };
  delete legacyAnchor.projection;
  return legacyAnchor;
}

async function readJsonBody(c: {
  req: { json: () => Promise<unknown> };
}): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await c.req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Validate comment text; empty (after trim) is rejected only when required. */
function validateText(
  value: unknown,
  opts: { required: boolean },
): string | null {
  if (typeof value !== "string") return "Comment text must be a string";
  if (opts.required && value.trim().length === 0) {
    return "Comment text must not be empty";
  }
  if (value.length > MAX_REVIEW_COMMENT_TEXT_LENGTH) {
    return "Comment text is too long";
  }
  return null;
}

function validateAnchorPaths(anchor: {
  path: string;
  projection?: { path: string };
}): boolean {
  try {
    repositoryRelativePath(anchor.path);
    if (anchor.projection) repositoryRelativePath(anchor.projection.path);
    return true;
  } catch {
    return false;
  }
}
