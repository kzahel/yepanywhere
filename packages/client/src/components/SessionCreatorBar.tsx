import { useActingPrincipal } from "../hooks/useActingPrincipal";
import {
  useCanReadSessionRelationships,
  useSessionRelationships,
} from "../hooks/useSessionRelationships";
import { useI18n } from "../i18n";
import { useSessionCollectionRecord } from "../lib/clientSummaryStore";
import { SessionParentBar } from "./SessionParentBar";
import { Badge } from "./ui/Badge";

export function SessionCreatorBar({
  basePath,
  projectId,
  sessionId,
  creatorId,
}: {
  basePath: string;
  projectId: string;
  sessionId: string;
  creatorId: string;
}) {
  const { t } = useI18n();
  const { principal } = useActingPrincipal();
  const isLimited = principal.username !== null;
  const parent = useSessionCollectionRecord(isLimited ? null : creatorId);
  const canReadRelationships = useCanReadSessionRelationships();
  const { page } = useSessionRelationships(projectId, sessionId, undefined, {
    enabled: !isLimited && canReadRelationships && !parent?.projectId,
    creatorDirection: "incoming",
  });
  if (isLimited) return null;
  const creator = page?.relationships.find(
    ({ type, source, target }) =>
      type === "created_session" &&
      source.kind === "session" &&
      source.sessionId === creatorId &&
      target.kind === "session" &&
      target.sessionId === sessionId &&
      source.serverId === target.serverId,
  )?.source;
  const parentProjectId =
    parent?.projectId ??
    (creator?.kind === "session" ? creator.projectId : projectId);
  const parentId = parent?.id ?? creatorId;
  const href = `${basePath.replace(/\/$/, "")}/projects/${encodeURIComponent(parentProjectId)}/sessions/${encodeURIComponent(parentId)}`;
  return (
    <SessionParentBar
      href={href}
      label={t("composerSubagentCreatedBy")}
      title={
        parent?.customTitle || parent?.title || t("providerChildParentFallback")
      }
    >
      <Badge size="small">{t("composerSubagentV0")}</Badge>
    </SessionParentBar>
  );
}
