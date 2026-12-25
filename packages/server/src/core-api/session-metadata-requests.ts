import { createHash } from "node:crypto";
import type { ApiLaunchContext, ApiSessionDetail } from "./contracts.js";
import { CoreApiError } from "./errors.js";
import { peerProject, type ApiPrincipal } from "./peer-policy.js";
import {
  parseSessionMetadataRequest,
  type SessionMetadataPatch,
} from "./session-metadata-contracts.js";

const MAX_REMEMBERED_REQUESTS = 256;

type MetadataWrite = {
  sessionId: string;
  projectId: string;
  hash: string;
  applied: Promise<void>;
  pending: boolean;
  response?: ApiSessionDetail;
};

export class SessionMetadataRequests {
  private readonly requests = new Map<string, MetadataWrite>();

  async update(context: {
    caller: ApiPrincipal;
    launch?: ApiLaunchContext;
    sessionId: string;
    body: unknown;
    authorize(): void;
    readSession(id: string): Promise<ApiSessionDetail>;
    writeMetadata?(id: string, patch: SessionMetadataPatch): Promise<void>;
    /** Puts the session under the calling boss, or takes it out. */
    setBoss?(id: string, bossId: string, under: boolean): Promise<void>;
  }) {
    const { caller, launch, authorize, readSession, writeMetadata } = context;
    authorize();
    if (!writeMetadata)
      throw new CoreApiError(
        "controller_unavailable",
        "Session metadata is unavailable",
        503,
      );
    const { requestId, body, patch } = parseSessionMetadataRequest(
      context.body,
    );
    const { boss } = body;
    const bossId = caller.kind === "peer" ? undefined : launch?.id;
    if (boss !== undefined && !(bossId && context.setBoss))
      throw new CoreApiError(
        "forbidden",
        "Only a project's boss session can put sessions under itself",
        403,
      );
    const session = await readSession(context.sessionId);
    authorize();

    const scope =
      caller.kind === "peer"
        ? ["peer", caller.serverId, caller.sourceSessionId]
        : ["operator", launch?.id];
    const key = JSON.stringify([scope, requestId]);
    const hash = createHash("sha256")
      .update(JSON.stringify(body))
      .digest("hex");

    let entry = this.requests.get(key);
    if (entry) {
      this.assertProject(caller, entry.projectId);
      if (entry.sessionId !== session.id && caller.kind === "peer") {
        await readSession(entry.sessionId);
        authorize();
      }
      if (entry.sessionId !== session.id || entry.hash !== hash)
        throw new CoreApiError(
          "request_id_conflict",
          "Idempotency-Key already names a different session metadata request",
          409,
        );
    } else {
      if (this.requests.size >= MAX_REMEMBERED_REQUESTS) {
        const oldest = [...this.requests].find(([, entry]) => !entry.pending);
        if (!oldest)
          throw new CoreApiError(
            "command_capacity",
            "Session metadata mutations are busy",
            503,
          );
        this.requests.delete(oldest[0]);
      }
      entry = {
        sessionId: session.id,
        projectId: session.projectId,
        hash,
        pending: true,
        applied: (async () => {
          // First, because it is the part that can be refused.
          if (boss !== undefined)
            await context.setBoss!(session.id, bossId!, boss === "caller");
          if (Object.values(patch).some((value) => value !== undefined))
            await writeMetadata(session.id, patch);
        })(),
      };
      this.requests.set(key, entry);
    }

    try {
      await entry.applied.catch((error: unknown) => {
        if (this.requests.get(key) === entry) this.requests.delete(key);
        throw error;
      });
      authorize();
      // Keep the applied write recorded even if reading its detail fails. An
      // authorized retry can acquire the detail without repeating the write.
      if (!entry.response) {
        const detail = await readSession(session.id);
        authorize();
        entry.response ??= detail;
      }
      this.assertProject(caller, entry.response.projectId);
      return entry.response;
    } finally {
      entry.pending = false;
    }
  }

  private assertProject(caller: ApiPrincipal, projectId: string) {
    if (caller.kind === "peer" && !peerProject(caller, projectId))
      throw new CoreApiError("session_not_found", "Session not found", 404);
  }
}
