/**
 * Reads the agent-written response.json for a submission and folds valid
 * outcomes into canonical review state.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  MAX_REVIEW_RESPONSE_FILE_BYTES,
  type ReviewStoreFile,
  type ReviewSubmissionResponse,
  type ReviewSubmissionSummary,
  parseReviewSubmissionResponse,
} from "@yep-anywhere/shared";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import { entryRefKey, findEntry } from "./reviewStoreState.js";
import {
  type LoadedSubmissionRequest,
  readSubmissionRequestRecord,
} from "./reviewSubmissionManifest.js";

export const RESPONSE_FILENAME = "response.json";

export type ReviewResponseReadStatus =
  | "missing"
  | "invalid"
  | "unchanged"
  | "ingested";

export async function ingestSubmissionResponse(
  storagePolicy: ProjectStoragePolicy,
  projectPath: string,
  state: ReviewStoreFile,
  submission: ReviewSubmissionSummary,
  now: () => string,
): Promise<ReviewResponseReadStatus> {
  let requestRecord: LoadedSubmissionRequest | null;
  try {
    requestRecord = await readSubmissionRequestRecord(
      storagePolicy,
      projectPath,
      submission.id,
    );
  } catch {
    return "invalid";
  }
  if (!requestRecord) return "invalid";

  let bytes: Buffer;
  try {
    const bounded = await readFileBounded(
      path.join(path.dirname(requestRecord.sourcePath), RESPONSE_FILENAME),
      MAX_REVIEW_RESPONSE_FILE_BYTES,
    );
    if (!bounded) return "invalid";
    bytes = bounded;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "missing"
      : "invalid";
  }

  let response: ReviewSubmissionResponse | null;
  try {
    response = parseReviewSubmissionResponse(
      JSON.parse(bytes.toString("utf-8")),
    );
  } catch {
    return "invalid";
  }
  if (!response || response.submissionId !== submission.id) return "invalid";
  const request = requestRecord.request;
  const expected = new Set(request.entries.map(entryRefKey));
  if (expected.size !== request.entries.length) return "invalid";
  const actual = new Set(response.outcomes.map(entryRefKey));
  if (
    response.outcomes.length !== expected.size ||
    actual.size !== expected.size ||
    [...actual].some((key) => !expected.has(key))
  ) {
    return "invalid";
  }

  const resolved = response.outcomes.map((outcome) => ({
    outcome,
    found: findEntry(state, outcome),
  }));
  if (resolved.some((item) => !item.found)) return "invalid";

  const responseHash = createHash("sha256").update(bytes).digest("hex");
  if (responseHash === submission.lastResponseHash) return "unchanged";
  const observedAt = now();
  for (const { outcome, found } of resolved) {
    if (!found) continue;
    const previous = found.site.outcomes
      .filter((item) => item.entryId === outcome.entryId)
      .at(-1);
    if (
      previous?.disposition === outcome.disposition &&
      previous.text === outcome.text
    ) {
      continue;
    }
    found.site.outcomes.push({
      submissionId: submission.id,
      entryId: outcome.entryId,
      disposition: outcome.disposition,
      text: outcome.text,
      observedAt,
      responseHash,
      ...(submission.targetSessionId
        ? { sessionId: submission.targetSessionId }
        : {}),
    });
  }
  submission.lastResponseHash = responseHash;
  submission.responseRevision += 1;
  return "ingested";
}

async function readFileBounded(
  filePath: string,
  maxBytes: number,
): Promise<Buffer | null> {
  const handle = await fs.open(filePath, "r");
  try {
    const stats = await handle.stat();
    if (stats.size > maxBytes) return null;
    const bytes = Buffer.alloc(stats.size);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}
