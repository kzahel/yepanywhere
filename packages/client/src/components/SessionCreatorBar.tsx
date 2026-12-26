import type { CreatedByPeerSummary } from "@yep-anywhere/shared";
import { useActingPrincipal } from "../hooks/useActingPrincipal";
import { useFleetViewer } from "../hooks/useFleetViewer";
import {
  useCanReadSessionRelationships,
  useSessionRelationships,
} from "../hooks/useSessionRelationships";
import { useI18n } from "../i18n";
import { useSessionCollectionRecord } from "../lib/clientSummaryStore";
import {
  fleetHostIcon,
  fleetHostName,
  peerLauncherHost,
} from "../lib/fleetHostDisplay";
import { peerLauncherUrl } from "../lib/fleetSessionUrl";
import styles from "./SessionCreatorBar.module.css";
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

/**
 * Names the session on another server that launched this one. It links to
 * that server's own web UI in a new tab when this tab can reach one, and
 * otherwise only states where the session came from.
 */
export function SessionPeerLauncherBar({
  peer,
}: {
  peer: CreatedByPeerSummary;
}) {
  const { t } = useI18n();
  const { principal } = useActingPrincipal();
  const viewer = useFleetViewer();
  if (principal.username !== null) return null;
  const host = peerLauncherHost(peer);
  const name = fleetHostName(host, t("fleetPeerFallback"));
  const href = peerLauncherUrl(peer, viewer) ?? undefined;
  const hint = peer.titleHint?.trim();
  return (
    <SessionParentBar
      href={href}
      external
      label={t("sessionPeerLauncherLabel")}
      icon={
        <span className={styles.peerIcon} aria-hidden="true">
          {fleetHostIcon(host)}
        </span>
      }
      title={hint ? `${name} · ${hint}` : name}
      tooltip={t(
        href ? "sessionPeerLauncherOpen" : "sessionPeerLauncherNoUrl",
        {
          peer: name,
        },
      )}
    >
      <Badge size="small">{t("composerSubagentV0")}</Badge>
    </SessionParentBar>
  );
}
