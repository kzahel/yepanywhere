import { type CoreApi, CoreApiError } from "../core-api/service.js";
import {
  pageQuery,
  serverSchema,
  serverMetadataSchema,
  type ApiServer,
  type ApiServerMetadata,
  type Operation,
} from "../core-api/contracts.js";
import type { ApiPrincipal } from "../core-api/peer-policy.js";
import { isWaitOperation } from "../core-api/session-wait-handlers.js";
import {
  receiptBindingSchema,
  type ApiOutbound,
} from "../core-api/command-contracts.js";
import {
  httpReplySchema,
  RECEIPT_HEADER,
  assertTargetPath,
  type ApiHttpReply,
  type ApiHttpRequest,
} from "../core-api/http-contracts.js";
import type { PeerAttestation } from "./directory.js";
import { peerOperationRequest } from "./transport.js";
import type { PeerOutboundStore } from "./outbound-store.js";
import type { PeerInput, PeerTransport } from "./transport.js";

export interface OutgoingPeer {
  serverId: string;
  operations: readonly string[];
  transport: PeerTransport;
  allowAgentSessions?: boolean;
  expiresAt?: number;
}
function isExpired(peer: OutgoingPeer): boolean {
  return peer.expiresAt !== undefined && peer.expiresAt <= Date.now();
}
/** The HTTP request a typed operation makes of its target. */
function typedPeerRequest(
  operation: Operation,
  input: PeerInput,
): ApiHttpRequest {
  const wire = peerOperationRequest(
    operation,
    input,
    { sessionId: null, launchId: null },
    "",
  );
  const body = input.body as { requestId?: string } | undefined;
  return {
    method: wire.method,
    path: wire.path,
    ...(wire.body !== undefined ? { body: wire.body as string } : {}),
    ...(body?.requestId ? { key: body.requestId } : {}),
  };
}
/** A target's reply body, or the error it reported. */
function typedReply(reply: ApiHttpReply): unknown {
  let result: unknown;
  try {
    result = JSON.parse(reply.body);
  } catch {
    result = reply.body;
  }
  if (reply.status < 200 || reply.status >= 300) {
    const restored = CoreApiError.restore({
      ...((result as { error?: object })?.error ?? {}),
      status: reply.status,
    });
    throw (
      restored ??
      new CoreApiError("peer_unsupported", "Target rejected request", 501)
    );
  }
  return result;
}
/** A wait write by its own path, not only by the operation a caller names. */
function isWaitWrite(operation: Operation, path: string) {
  return (
    isWaitOperation(operation) &&
    /^\/v0\/servers\/[^/]+\/sessions\/[^/]+\/waits(?:\/[^/]+\/(?:update|resolve))?$/.test(
      path.split("?")[0]!,
    )
  );
}
/** One hop only. Native workflow policy and provider ownership stay at each target. */
export class PeerApiRouter {
  private readonly peers = new Map<string, OutgoingPeer>();
  private readonly active = new Map<OutgoingPeer, Set<AbortController>>();
  private activeCount = 0;
  private closed = false;
  private readonly agentControllers = new Set<AbortController>();
  get serverId() {
    return this.local.serverId;
  }
  constructor(
    private readonly local: CoreApi,
    private readonly outbound: PeerOutboundStore,
    peers: readonly OutgoingPeer[] = [],
    private readonly canonicalSessionId: (id: string) => string = (id) => id,
    private readonly agentAccess: () => {
      enabled: boolean;
      grantId?: string;
    } = () => ({ enabled: false }),
    private readonly serverMetadata: (
      serverId: string,
    ) => ApiServerMetadata = () => ({}),
  ) {
    for (const peer of peers) this.put(peer);
  }
  put(peer: OutgoingPeer) {
    if (this.closed)
      throw new CoreApiError("peer_unavailable", "Peer owner is closed", 503);
    if (
      peer.serverId === this.local.serverId ||
      peer.transport.serverId !== peer.serverId
    )
      throw new CoreApiError(
        "peer_identity_mismatch",
        "Peer transport identity does not match",
        502,
      );
    if (!this.peers.has(peer.serverId) && this.peers.size >= 64)
      throw new CoreApiError("command_capacity", "Peer capacity reached", 503);
    this.revoke(peer.serverId);
    this.peers.set(peer.serverId, {
      ...peer,
      operations: [...peer.operations],
    });
  }
  revoke(serverId: string) {
    const peer = this.peers.get(serverId);
    if (peer)
      for (const controller of this.active.get(peer) ?? []) controller.abort();
    peer?.transport.close?.();
    this.peers.delete(serverId);
  }
  close() {
    this.closed = true;
    for (const id of this.peers.keys()) this.revoke(id);
  }
  revokeAgentAccess() {
    for (const controller of this.agentControllers) controller.abort();
  }
  private canRoute(caller: ApiPrincipal, input: PeerInput) {
    if (this.closed || caller.kind !== "superuser") return false;
    if (!input.launch) return input.ownerAuthenticated === true;
    const policy = this.agentAccess();
    return (
      policy.enabled &&
      Boolean(
        input.launch.management &&
          input.launch.peerAccess &&
          input.launch.id &&
          input.launch.peerGrantId === policy.grantId,
      )
    );
  }
  /** This server's own answer, with what its outgoing peers add to it. */
  private async readLocal(
    operation: Operation,
    caller: ApiPrincipal,
    input: PeerInput,
  ): Promise<unknown> {
    const result = await this.local.read(operation, caller, input);
    if (
      (operation !== "servers" &&
        operation !== "capabilities" &&
        operation !== "relationships") ||
      !this.canRoute(caller, input)
    )
      return result;
    if (operation === "capabilities")
      return { ...(result as object), peerRouting: true };
    const query = pageQuery.parse(input.query ?? {});
    const offset = Number(query.cursor ?? 0),
      limit = Number(query.limit ?? 50);
    if (operation === "relationships")
      return {
        ...(result as object),
        outbound: this.outbound.list(
          this.canonicalSessionId(input.sessionId!),
          offset,
          limit,
        ),
      };
    const items = [
      ...(result as { items: ApiServer[] }).items,
      ...[...this.peers.values()]
        .filter(
          (p) =>
            p.operations.length &&
            !isExpired(p) &&
            (!input.launch || p.allowAgentSessions),
        )
        .map((p) => ({
          ...serverMetadataSchema.parse(this.serverMetadata(p.serverId)),
          id: p.serverId,
          local: false,
        })),
    ];
    return {
      items: items.slice(offset, offset + limit),
      nextCursor: offset + limit < items.length ? String(offset + limit) : null,
    };
  }
  /** The peer this request may be forwarded to now, or a refusal. */
  private routablePeer(
    operation: Operation,
    caller: ApiPrincipal,
    input: PeerInput,
  ): OutgoingPeer {
    // A peer is never an access server for another peer, even if configured locally.
    if (caller.kind === "peer")
      throw new CoreApiError(
        "server_not_found",
        "Server is not configured here",
        404,
      );
    if (this.closed)
      throw new CoreApiError("peer_unavailable", "Peer owner is closed", 503);
    if (!this.canRoute(caller, input))
      throw new CoreApiError(
        "forbidden",
        "Peer routing is not granted to this caller or launch",
        403,
      );
    const peer = this.peers.get(input.serverId!);
    if (!peer)
      throw new CoreApiError(
        "server_not_found",
        "Server is not configured here",
        404,
      );
    if (input.launch && !peer.allowAgentSessions)
      throw new CoreApiError(
        "forbidden",
        "This peer does not grant agent-session access",
        403,
      );
    if (isExpired(peer))
      throw new CoreApiError(
        "unauthorized",
        "Outgoing peer credential expired",
        401,
      );
    if (!input.http && !peer.operations.includes(operation))
      throw new CoreApiError(
        "forbidden",
        "Outgoing peer operation is not granted",
        403,
      );
    if (this.activeCount >= 128)
      throw new CoreApiError(
        "command_capacity",
        "Peer request capacity reached",
        503,
      );
    return peer;
  }
  /** Reserve a command's outbound record; chunks and wait writes have none. */
  private reserveCommand(
    operation: Operation,
    input: PeerInput,
    request: ApiHttpRequest,
    peer: OutgoingPeer,
    attestation: PeerAttestation,
  ): ApiOutbound | undefined {
    if (request.method !== "POST") return undefined;
    if (!request.key)
      throw new CoreApiError(
        "invalid_request",
        "Idempotency-Key is required",
        400,
      );
    // Chunks are retried against the target's upload state and create no
    // native receipt. Reserving one outbound record per chunk would exhaust
    // the session command ledger during ordinary large transfers.
    if (
      operation === "uploadAttachment" &&
      request.path.split("?")[0] ===
        `/v0/servers/${encodeURIComponent(peer.serverId)}/projects/${encodeURIComponent(input.projectId ?? "")}/attachments`
    )
      return undefined;
    // A wait write returns the wait, never a receipt that could settle a
    // record here. The target keeps its bounded memory of retry keys.
    if (isWaitWrite(operation, request.path)) return undefined;
    return this.outbound.reserve(
      {
        sourceServerId: this.local.serverId,
        sourceSessionId: attestation.sessionId,
        attestedSessionId: attestation.sessionId,
        sourceLaunchId: attestation.launchId,
        destinationServerId: peer.serverId,
        operation: request.method,
        resource: request.path,
        requestId: request.key,
      },
      request.body,
    );
  }
  /** Access may have ended while the target was answering. */
  private assertStillGranted(
    peer: OutgoingPeer,
    caller: ApiPrincipal,
    input: PeerInput,
    revoked: AbortSignal,
  ) {
    if (this.closed)
      throw new CoreApiError(
        "peer_unavailable",
        "Peer owner closed before its result was recorded",
        503,
      );
    if (
      revoked.aborted ||
      input.signal?.aborted ||
      this.peers.get(peer.serverId) !== peer ||
      !this.canRoute(caller, input) ||
      isExpired(peer)
    )
      throw new CoreApiError(
        "forbidden",
        "Outgoing peer access was revoked",
        403,
      );
  }
  private recordReceipt(
    serverId: string,
    record: ApiOutbound | undefined,
    reply: ApiHttpReply,
  ) {
    const encoded = new Headers(reply.headers).get(RECEIPT_HEADER);
    if (!encoded) return;
    if (encoded.length > 16 * 1024)
      throw new CoreApiError(
        "peer_identity_mismatch",
        "Oversized receipt metadata",
        502,
      );
    const binding = receiptBindingSchema.parse(
      JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
    );
    if (record) this.outbound.confirm(record, binding);
    else this.outbound.observe(serverId, binding);
  }
  /** The target's facts about itself under this server's own label for it. */
  private describePeer(serverId: string, result: unknown) {
    const reported = serverSchema.parse(result);
    if (reported.id !== serverId)
      throw new CoreApiError(
        "peer_identity_mismatch",
        "Reported server id does not match the authenticated target",
        502,
      );
    const saved = serverMetadataSchema.parse(this.serverMetadata(serverId));
    const description = {
      ...saved,
      ...reported,
      id: serverId,
      local: false,
    };
    // Labels belong to the access server, independently of the target's facts.
    if (saved.label) description.label = saved.label;
    else delete description.label;
    return description;
  }
  private async forward(
    operation: Operation,
    caller: ApiPrincipal,
    input: PeerInput,
    peer: OutgoingPeer,
    revoked: AbortSignal,
  ): Promise<unknown> {
    const request = input.http ?? typedPeerRequest(operation, input);
    assertTargetPath(request.path, peer.serverId);
    const attestation = {
      sessionId: input.launch?.id
        ? this.canonicalSessionId(input.launch.id)
        : null,
      launchId: input.launch?.launchId ?? null,
      operations: [...peer.operations],
    };
    const record = this.reserveCommand(
      operation,
      input,
      request,
      peer,
      attestation,
    );
    if (record) {
      attestation.sessionId = record.attestedSessionId;
      attestation.launchId = record.sourceLaunchId;
    }
    const reply = httpReplySchema.parse(
      await peer.transport.request(
        operation,
        {
          ...input,
          http: request,
          launch: undefined,
          signal: AbortSignal.any([
            revoked,
            ...(input.signal ? [input.signal] : []),
          ]),
        },
        attestation,
      ),
    );
    this.assertStillGranted(peer, caller, input, revoked);
    this.recordReceipt(peer.serverId, record, reply);
    if (input.http) return reply;
    // Internal owner/preflight callers use the typed port; public forwarding is opaque.
    const result = typedReply(reply);
    return operation === "server"
      ? this.describePeer(peer.serverId, result)
      : result;
  }
  async read(
    operation: Operation,
    caller: ApiPrincipal,
    input: PeerInput = {},
  ): Promise<unknown> {
    // Resolve at the access server before considering any configured peer.
    if (input.serverId === "self")
      input = { ...input, serverId: this.local.serverId };
    if (input.serverId === undefined || input.serverId === this.local.serverId)
      return this.readLocal(operation, caller, input);
    const peer = this.routablePeer(operation, caller, input);
    input.signal?.throwIfAborted();
    const controller = new AbortController();
    let active = this.active.get(peer);
    if (!active) {
      active = new Set();
      this.active.set(peer, active);
    }
    active.add(controller);
    if (input.launch) this.agentControllers.add(controller);
    this.activeCount++;
    try {
      return await this.forward(
        operation,
        caller,
        input,
        peer,
        controller.signal,
      );
    } finally {
      active.delete(controller);
      this.agentControllers.delete(controller);
      this.activeCount--;
      if (!active.size) this.active.delete(peer);
    }
  }
}
