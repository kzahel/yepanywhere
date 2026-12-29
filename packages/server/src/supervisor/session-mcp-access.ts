import { isYaSessionId } from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/index.js";
import type { StartSessionOptions } from "../sdk/providers/types.js";
import { creationAdmissionTier } from "./launch-admission-tier.js";

/** The saved records that say who created a session. */
type CreationRecords = Pick<SessionMetadataService, "getMetadata"> & {
  creations?: Pick<
    NonNullable<SessionMetadataService["creations"]>,
    "getForSession"
  >;
};

/** Whether an agent, a script or YA itself created the session, not a person. */
function createdAutomatically(
  records: CreationRecords,
  sessionId: string,
): boolean {
  if (records.getMetadata(sessionId)?.creationProvenance?.surface === "api")
    return true;
  const creation = isYaSessionId(sessionId)
    ? records.creations?.getForSession(sessionId)
    : undefined;
  return Boolean(creation && creationAdmissionTier(creation.context));
}

/**
 * MCP access for one provider launch. A session no person created starts,
 * unless the operator's setting allows it, without the operator's MCP servers
 * and claude.ai connectors: nobody chose to give it their mail, files or
 * calendar. The saved creation source decides, so resumes and restarts agree
 * with the first launch, and copied router settings cannot restore access.
 */
export function sessionMcpAccess(
  records: CreationRecords | undefined,
  sessionId: string | undefined,
  agentSessionsWithoutMcp = true,
): Pick<StartSessionOptions, "withoutMcpServers"> {
  return agentSessionsWithoutMcp &&
    records &&
    sessionId &&
    createdAutomatically(records, sessionId)
    ? { withoutMcpServers: true }
    : {};
}
