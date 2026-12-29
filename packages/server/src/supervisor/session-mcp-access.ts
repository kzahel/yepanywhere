import type { SessionMetadataService } from "../metadata/index.js";
import type { StartSessionOptions } from "../sdk/providers/types.js";

/**
 * MCP access for one provider launch. A session an agent or script created
 * starts without the operator's MCP servers and claude.ai connectors: nobody
 * chose to give it their mail, files or calendar. The saved creation source
 * decides, so resumes and restarts agree with the first launch.
 */
export function sessionMcpAccess(
  metadata: Pick<SessionMetadataService, "getMetadata"> | undefined,
  sessionId: string | undefined,
): Pick<StartSessionOptions, "withoutMcpServers"> {
  const source = sessionId
    ? metadata?.getMetadata(sessionId)?.creationProvenance
    : undefined;
  return source?.surface === "api" ? { withoutMcpServers: true } : {};
}
