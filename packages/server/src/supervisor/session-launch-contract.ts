import type {
  CreationContext,
  SavedSessionCreation,
} from "../sessions/SessionCreationStore.js";
import type { CreationLineage } from "../sessions/SessionRelationshipWriter.js";
import type { CreationAttachmentSource } from "../sessions/creation-attachments.js";
import type { AuthorizeSessionCreation } from "../sessions/session-creation-authority.js";
import type { WorkerLaunchOptions } from "./WorkerQueue.js";
import type { UrlProjectId } from "@yep-anywhere/shared";

export class SessionMessageRejectedError extends Error {}

export const STARTUP_INCOMPLETE =
  "Session startup has not completed; use creation recovery";

export interface SessionLaunchOptions extends WorkerLaunchOptions {
  /** Trusted request admission; retained callers migrate explicitly. */
  creation?: {
    context: CreationContext;
    requestId?: string;
    submissionHash?: string;
    attachments?: CreationAttachmentSource;
    intent?: "prepare";
    nativeReceiptId?: string;
    lineage?: CreationLineage;
    onAccepted?: (saved: SavedSessionCreation) => void | Promise<void>;
    authorize: AuthorizeSessionCreation;
  };
  /** Canonical YA project id when it differs from the provider cwd. */
  projectId?: UrlProjectId;
}

/** Error response when queue is full */
export interface QueueFullResponse {
  error: "queue_full";
  maxQueueSize: number;
}
