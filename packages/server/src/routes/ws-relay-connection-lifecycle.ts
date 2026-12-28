import { randomUUID } from "node:crypto";
import { BinaryFormat } from "@yep-anywhere/shared";
import type {
  ConnectionState,
  RelayResponseStreamState,
} from "./ws-relay-connection-state.js";
import { clearAuthenticationDeadline } from "./ws-auth-deadline.js";
import { abortRelayRequests } from "./ws-relay-request-cancel.js";
import {
  cleanupSrpConnectionState,
  createInitialSrpLimiterState,
} from "./ws-srp-handlers.js";
import * as responsePolicy from "./ws-stream-policy.js";

/**
 * Create an initial connection state.
 */
export function createConnectionState(options?: {
  transport?: "direct" | "relay";
  peerAddress?: string | null;
}): ConnectionState {
  return {
    connectionId: randomUUID(),
    srpSession: null,
    sessionKey: null,
    baseSessionKey: null,
    authState: "unauthenticated",
    connectionPolicy: "srp_required",
    connectionMode: "unselected",
    requiresEncryptedMessages: false,
    username: null,
    srpPrincipal: null,
    directLoginUsername: null,
    sessionId: null,
    transportNonce: null,
    authenticationMethod: null,
    transport: options?.transport ?? "direct",
    peerAddress: options?.peerAddress ?? null,
    useBinaryFrames: false,
    supportedFormats: new Set([BinaryFormat.JSON]),
    clientVersion: null,
    clientCapabilityBits: [],
    browserProfileId: null,
    originMetadata: null,
    pendingResumeChallenge: null,
    srpLimiter: createInitialSrpLimiterState(),
    nextOutboundSeq: 0,
    nextOutboundChunkMessageId: 0,
    lastInboundSeq: null,
    browserTabConnection: null,
    preauthPublicShareRequest: null,
    cleanupStarted: false,
    responseStreams: new Map(),
    responseStreamBytes: 0,
    responseStreamWaiters: [],
    responseStreamBorrowers: new Set(),
  };
}

export function cleanupConnectionState(connState: ConnectionState): void {
  if (connState.cleanupStarted) return;
  connState.cleanupStarted = true;
  clearAuthenticationDeadline(connState);
  connState.untrackOwnerSocket?.();
  connState.outbound?.close();
  abortRelayRequests(connState);
  responsePolicy.abortCollections(connState);
  const activeRequest = connState.preauthPublicShareRequest;
  connState.preauthPublicShareRequest = null;
  activeRequest?.controller.abort();
  for (const stream of connState.responseStreams.values()) {
    if (stream.receiptTimer) clearTimeout(stream.receiptTimer);
    cancelResponseStream(stream);
  }
  connState.responseStreams.clear();
  connState.responseStreamBytes = 0;
  connState.responseStreamWaiters.length = 0;
  connState.responseStreamBorrowers.clear();
  cleanupSrpConnectionState(connState);
}

export function cancelResponseStream(stream: RelayResponseStreamState): void {
  stream.cancelled = true;
  stream.wake?.();
  // The sender's finally block also awaits cancellation and releases the lock.
  void stream.cancelRead().catch(() => undefined);
}
