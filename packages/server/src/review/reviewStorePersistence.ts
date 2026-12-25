/**
 * Durable review-store file format: the canonical state plus the logical
 * revision and hash that let two storage roots be compared.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import {
  type ReviewStoreFile,
  parseReviewStoreFile,
} from "@yep-anywhere/shared";
import { writeFileAtomically } from "../utils/writeFileAtomically.js";

const REVIEW_STORAGE_METADATA_VERSION = 1;
const REVIEW_STORAGE_METADATA_KEY = "yaStorage";

interface ReviewStorageMetadata {
  version: typeof REVIEW_STORAGE_METADATA_VERSION;
  logicalRevision: number;
  stateSha256: string;
}

interface PersistedReviewStore extends ReviewStoreFile {
  [REVIEW_STORAGE_METADATA_KEY]: ReviewStorageMetadata;
}

export interface LoadedReviewStore {
  state: ReviewStoreFile;
  logicalRevision: number;
  stateSha256: string;
  sourcePath: string;
}

export function reviewStoreSha256(state: unknown): string {
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

export async function readPersistedReviewStore(
  sourcePath: string,
): Promise<LoadedReviewStore> {
  const content = await fs.readFile(sourcePath, "utf-8");
  const value = JSON.parse(content) as unknown;
  const persistedRecord =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const metadata = persistedRecord?.[REVIEW_STORAGE_METADATA_KEY];
  let stateValue: unknown = value;
  if (persistedRecord) {
    const storedState: Record<string, unknown> = { ...persistedRecord };
    delete storedState[REVIEW_STORAGE_METADATA_KEY];
    stateValue = storedState;
  }
  const stateSha256 = reviewStoreSha256(stateValue);
  const state = parseReviewStoreFile(stateValue);
  if (metadata === undefined) {
    return { state, logicalRevision: 0, stateSha256, sourcePath };
  }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("Source Review storage metadata is invalid");
  }
  const record = metadata as Record<string, unknown>;
  if (
    record.version !== REVIEW_STORAGE_METADATA_VERSION ||
    typeof record.logicalRevision !== "number" ||
    !Number.isSafeInteger(record.logicalRevision) ||
    record.logicalRevision < 0 ||
    typeof record.stateSha256 !== "string" ||
    record.stateSha256 !== stateSha256
  ) {
    throw new Error("Source Review storage metadata is invalid");
  }
  return {
    state,
    logicalRevision: record.logicalRevision,
    stateSha256,
    sourcePath,
  };
}

export async function writePersistedReviewStore(
  filePath: string,
  state: ReviewStoreFile,
  logicalRevision: number,
): Promise<void> {
  const persisted: PersistedReviewStore = {
    ...state,
    [REVIEW_STORAGE_METADATA_KEY]: {
      version: REVIEW_STORAGE_METADATA_VERSION,
      logicalRevision,
      stateSha256: reviewStoreSha256(state),
    },
  };
  await writeFileAtomically(
    filePath,
    `${JSON.stringify(persisted, null, 2)}\n`,
    { durable: true },
  );
}
