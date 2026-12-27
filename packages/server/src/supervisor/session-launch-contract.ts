import type {
  CreationContext,
  SavedSessionCreation,
} from "../sessions/SessionCreationStore.js";
import type { CreationLineage } from "../sessions/SessionRelationshipWriter.js";
import type { CreationAttachmentSource } from "../sessions/creation-attachments.js";
import type { AuthorizeSessionCreation } from "../sessions/session-creation-authority.js";
import type { WorkerLaunchOptions } from "./WorkerQueue.js";
import type { UrlProjectId } from "@yep-anywhere/shared";
import type { StartSessionOptions } from "../sdk/providers/types.js";
import type { ManagedProcessIdentity } from "./Process.js";
import type { prepareProviderSessionSandbox } from "./provider-launch-admission.js";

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
    idleTimeoutSeconds?: number;
    lineage?: CreationLineage;
    onAccepted?: (saved: SavedSessionCreation) => void | Promise<void>;
    authorize: AuthorizeSessionCreation;
  };
  /** Canonical YA project id when it differs from the provider cwd. */
  projectId?: UrlProjectId;
  /**
   * The cwd, when it is a linked worktree of the project that this session
   * must keep. Only for callers that checked it with `isLinkedWorktreeOf`, or
   * that continue from a session already saved with it. A cwd that merely
   * differs from the project's is not kept.
   */
  worktreePath?: string;
  /** The project the cwd was a worktree of when the launch was requested. */
  worktreeOwner?: UrlProjectId;
}

/** Error response when queue is full */
export interface QueueFullResponse {
  error: "queue_full";
  maxQueueSize: number;
}

/** Only native API receipts opt into the default cache cap. */
export function apiIdleTimeout(
  saved: SavedSessionCreation | undefined,
): number | "cache" | undefined {
  const input = saved?.request?.input;
  return input?.nativeReceiptId
    ? (input.idleTimeoutSeconds ?? "cache")
    : undefined;
}

/** The saved identity and owner a launch must start or attach to. */
export interface ManagedProviderLaunch {
  apiIdleTimeout?: number | "cache";
  identity: ManagedProcessIdentity;
  authorize(): Promise<void>;
  runtime?: StartSessionOptions["creationRuntime"];
  sessionSandbox?: Awaited<ReturnType<typeof prepareProviderSessionSandbox>>;
}
