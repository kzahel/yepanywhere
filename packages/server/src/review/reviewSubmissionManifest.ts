/**
 * Immutable submission request manifests: the frozen draft entries behind one
 * submission id, and their on-disk request.json under the review directory.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  MAX_REVIEW_SUBMISSION_NAME_LENGTH,
  type ReviewStoreFile,
  type ReviewSubmissionRelocation,
  type ReviewSubmissionRequest,
  type ReviewSubmissionSummary,
  parseReviewSubmissionRequest,
} from "@yep-anywhere/shared";
import { HttpError } from "../middleware/error-handler.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import { syncDirectory } from "../utils/syncDirectory.js";
import { cloneAnchor, cloneCapture, entryRefKey } from "./reviewStoreState.js";

const SOURCE_REVIEW_DIR = "source-review";
const REQUEST_FILENAME = "request.json";

export interface LoadedSubmissionRequest {
  request: ReviewSubmissionRequest;
  sourcePath: string;
  bytes: Buffer;
}

export class InvalidSubmissionRequestError extends HttpError {
  constructor() {
    super(409, "Submission request manifest is invalid");
    this.name = "InvalidSubmissionRequestError";
  }
}

export interface PrepareReviewSubmissionInput {
  submissionId: string;
  name?: string;
  commentIds: string[];
  requestedTarget: "new" | string;
  relocations: Map<string, ReviewSubmissionRelocation>;
}

function validateSubmissionId(submissionId: string): void {
  if (
    submissionId.length === 0 ||
    submissionId.length > 128 ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(submissionId)
  ) {
    throw new HttpError(400, "Invalid review submission id");
  }
}

export function validateSubmissionInput(
  input: PrepareReviewSubmissionInput,
): void {
  validateSubmissionId(input.submissionId);
  if (
    input.name !== undefined &&
    (input.name.trim().length === 0 ||
      input.name.length > MAX_REVIEW_SUBMISSION_NAME_LENGTH)
  ) {
    throw new HttpError(400, "Invalid review submission name");
  }
}

export function summaryFromRequest(
  request: ReviewSubmissionRequest,
): ReviewSubmissionSummary {
  return {
    id: request.submissionId,
    submittedAt: request.submittedAt,
    requestedTarget: request.requestedTarget,
    entryRefs: request.entries.map(({ siteId, entryId }) => ({
      siteId,
      entryId,
    })),
    status: "prepared",
    responseRevision: 0,
    acknowledgedRevision: 0,
    ...(request.name ? { name: request.name } : {}),
  };
}

export function assertSameSubmissionRequest(
  request: ReviewSubmissionRequest,
  input: PrepareReviewSubmissionInput,
): void {
  const frozenIds = new Set(request.entries.map((entry) => entry.entryId));
  if (
    request.requestedTarget !== input.requestedTarget ||
    (request.name ?? "") !== (input.name ?? "") ||
    new Set(input.commentIds).size !== request.entries.length ||
    input.commentIds.some((id) => !frozenIds.has(id))
  ) {
    throw new HttpError(
      409,
      "Submission id is already bound to another request",
    );
  }
}

export function cloneRelocation(
  relocation: ReviewSubmissionRelocation,
): ReviewSubmissionRelocation {
  return { ...relocation };
}

export function cloneSubmissionRequest(
  request: ReviewSubmissionRequest,
): ReviewSubmissionRequest {
  return {
    ...request,
    entries: request.entries.map((entry) => ({
      ...entry,
      anchor: cloneAnchor(entry.anchor),
      capture: cloneCapture(entry.capture),
      relocation: cloneRelocation(entry.relocation),
    })),
  };
}

export function submissionDirectoryFor(
  storagePolicy: ProjectStoragePolicy,
  projectPath: string,
  submissionId: string,
): string {
  validateSubmissionId(submissionId);
  return storagePolicy.writePath(projectPath, SOURCE_REVIEW_DIR, submissionId);
}

export function requestPathFor(
  storagePolicy: ProjectStoragePolicy,
  projectPath: string,
  submissionId: string,
): string {
  return path.join(
    submissionDirectoryFor(storagePolicy, projectPath, submissionId),
    REQUEST_FILENAME,
  );
}

export function reserveRequestEntries(
  state: ReviewStoreFile,
  request: ReviewSubmissionRequest,
): void {
  const draftKeys = new Set(state.drafts.map(entryRefKey));
  for (const entry of request.entries) {
    if (!draftKeys.has(entryRefKey(entry))) {
      throw new HttpError(409, "Submission entries are no longer pending");
    }
  }
}

export async function readSubmissionRequest(
  storagePolicy: ProjectStoragePolicy,
  projectPath: string,
  submissionId: string,
): Promise<ReviewSubmissionRequest | null> {
  return (
    (
      await readSubmissionRequestRecord(
        storagePolicy,
        projectPath,
        submissionId,
      )
    )?.request ?? null
  );
}

export async function readSubmissionRequestRecord(
  storagePolicy: ProjectStoragePolicy,
  projectPath: string,
  submissionId: string,
): Promise<LoadedSubmissionRequest | null> {
  const records: LoadedSubmissionRequest[] = [];
  for (const sourcePath of storagePolicy.readPaths(
    projectPath,
    SOURCE_REVIEW_DIR,
    submissionId,
    REQUEST_FILENAME,
  )) {
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(sourcePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString("utf-8"));
    } catch {
      throw new InvalidSubmissionRequestError();
    }
    const request = parseReviewSubmissionRequest(value);
    if (!request || request.submissionId !== submissionId) {
      throw new InvalidSubmissionRequestError();
    }
    records.push({ request, sourcePath, bytes });
  }
  const selected = records[0];
  if (!selected) return null;
  if (records.some((record) => !record.bytes.equals(selected.bytes))) {
    throw new InvalidSubmissionRequestError();
  }
  return selected;
}

export async function hasSubmissionRequest(
  storagePolicy: ProjectStoragePolicy,
  projectPath: string,
  submissionId: string,
): Promise<boolean> {
  for (const requestPath of storagePolicy.readPaths(
    projectPath,
    SOURCE_REVIEW_DIR,
    submissionId,
    REQUEST_FILENAME,
  )) {
    try {
      await fs.access(requestPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return false;
}

export async function writeSubmissionRequest(
  storagePolicy: ProjectStoragePolicy,
  projectPath: string,
  request: ReviewSubmissionRequest,
): Promise<void> {
  await storagePolicy.ensureWriteDirectory(projectPath);
  const directory = submissionDirectoryFor(
    storagePolicy,
    projectPath,
    request.submissionId,
  );
  await fs.mkdir(directory, { recursive: true });
  const requestPath = requestPathFor(
    storagePolicy,
    projectPath,
    request.submissionId,
  );
  const temporaryPath = `${requestPath}.${randomUUID()}.tmp`;
  const file = await fs.open(temporaryPath, "wx");
  try {
    await file.writeFile(`${JSON.stringify(request, null, 2)}\n`, "utf-8");
    await file.sync();
  } finally {
    await file.close();
  }
  let publicationError: unknown;
  try {
    await fs.link(temporaryPath, requestPath);
  } catch (error) {
    publicationError = error;
  }
  let cleanupError: unknown;
  try {
    await fs.unlink(temporaryPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      cleanupError = error;
    }
  }
  if (publicationError && cleanupError) {
    throw new AggregateError(
      [publicationError, cleanupError],
      "Failed to publish and clean up submission request manifest",
    );
  }
  if (publicationError) throw publicationError;
  if (cleanupError) throw cleanupError;
  await syncDirectory(directory);
}

export async function removeSubmissionRequest(
  storagePolicy: ProjectStoragePolicy,
  projectPath: string,
  submissionId: string,
): Promise<void> {
  for (const requestPath of storagePolicy.readPaths(
    projectPath,
    SOURCE_REVIEW_DIR,
    submissionId,
    REQUEST_FILENAME,
  )) {
    try {
      await fs.unlink(requestPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
