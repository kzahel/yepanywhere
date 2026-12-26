import type { FleetHostSummary, FleetInboxItem } from "@yep-anywhere/shared";
import { type ReactNode, useState } from "react";
import { Link } from "react-router-dom";
import {
  type FleetRequestResponse,
  getFleetSessionRequests,
  respondFleetSessionRequest,
} from "../api/fleetInbox";
import { useI18n } from "../i18n";
import { fleetHostIcon, fleetHostName } from "../lib/fleetHostDisplay";
import type { FleetRow } from "../lib/fleetInboxHierarchy";
import {
  type FleetSessionLink as FleetLink,
  type FleetViewer,
  fleetSessionLink,
} from "../lib/fleetSessionUrl";
import { type InboxTreeChild, isLiveInboxSection } from "../lib/inboxHierarchy";
import { formatBriefAge } from "../lib/sessionAge";
import { getSessionDisplayTitle } from "../utils";
import styles from "./FleetInboxRow.module.css";
import { getTierConfig } from "./InboxTierSection";
import { InboxChildStatusMark } from "./InboxTreeCard";
import { ProviderBadge } from "./ProviderBadge";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";

/** What every Fleet Inbox row needs to name its server and link its session. */
export interface FleetRowContext {
  hosts: ReadonlyMap<string, FleetHostSummary>;
  /** Every known row and ancestor, by `${serverId}:${sessionId}`. */
  rows: ReadonlyMap<string, FleetRow>;
  viewer: FleetViewer;
}

export const fleetItemTitle = (item: FleetInboxItem) =>
  getSessionDisplayTitle({
    customTitle: item.customTitle,
    title: item.sessionTitle,
  });

/** Labels that say what a session is for come first among a row's labels. */
const ROLE_LABELS = new Set(["implementor", "reviewer", "supervisor"]);

function fleetRoleLabel(item: FleetInboxItem): string | undefined {
  const labels = item.labels ?? [];
  return labels.find((label) => ROLE_LABELS.has(label)) ?? labels[0];
}

export function useFleetHostName(serverId: string, context: FleetRowContext) {
  const { t } = useI18n();
  return fleetHostName(context.hosts.get(serverId), t("fleetPeerFallback"));
}

/** The server a session runs on, as its emoji. */
export function FleetHostBadge({
  serverId,
  context,
}: {
  serverId: string;
  context: FleetRowContext;
}) {
  const name = useFleetHostName(serverId, context);
  return (
    <span
      className={styles.hostBadge}
      role="img"
      aria-label={name}
      title={name}
      data-fleet-host-badge={serverId}
    >
      {fleetHostIcon(context.hosts.get(serverId))}
    </span>
  );
}

export function fleetRowLink(
  item: FleetInboxItem,
  context: FleetRowContext,
): FleetLink {
  return fleetSessionLink(
    item,
    context.hosts.get(item.serverId),
    context.viewer,
  );
}

/** Marks a link that leaves this server's UI for a new tab. */
export function FleetExternalMark() {
  return (
    <span
      className={styles.externalMark}
      aria-hidden="true"
      data-fleet-external-mark
    >
      ↗
    </span>
  );
}

/**
 * A row's link: an in-app route for a session on this server, the owning
 * server's own page in a new tab for a peer's, or plain content when no web
 * address is known for that peer.
 */
export function FleetSessionLink({
  item,
  link,
  context,
  className,
  children,
}: {
  item: FleetInboxItem;
  link: FleetLink;
  context: FleetRowContext;
  className?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const host = useFleetHostName(item.serverId, context);
  if (link.kind === "local") {
    return (
      <Link to={link.to} className={className} data-fleet-link="local">
        {children}
      </Link>
    );
  }
  if (link.kind === "external") {
    return (
      <a
        href={link.href}
        target="_blank"
        rel="noopener noreferrer"
        className={className}
        title={t("fleetOpensNewTab", { host })}
        data-fleet-link="external"
      >
        {children}
      </a>
    );
  }
  return (
    <span
      className={className}
      title={t("fleetNoWebUrl", { host })}
      data-fleet-link="none"
    >
      {children}
    </span>
  );
}

type ApprovalPhase =
  | { kind: "idle" }
  | { kind: "sending"; response: FleetRequestResponse }
  | { kind: "sent"; response: FleetRequestResponse }
  | { kind: "failed"; message: string };

/** The id to answer: the row's own, else the session's one open approval. */
async function pendingApprovalId(
  item: FleetInboxItem,
): Promise<string | undefined> {
  if (item.pendingRequestId) return item.pendingRequestId;
  const { items } = await getFleetSessionRequests(
    item.serverId,
    item.sessionId,
  );
  return items.find(
    (request) => request.kind === "permission" && request.canRespond,
  )?.id;
}

/**
 * Allow or Deny for a pending tool approval, answered through the hub
 * whichever server the session runs on. Mount it under a key that changes
 * with the request, so an answer never carries over to the next one.
 */
export function FleetApprovalActions({
  item,
  className = "",
}: {
  item: FleetInboxItem;
  /** Placement within the row. */
  className?: string;
}) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<ApprovalPhase>({ kind: "idle" });
  if (item.pendingInputType !== "tool-approval") return null;

  const answer = async (response: FleetRequestResponse) => {
    setPhase({ kind: "sending", response });
    try {
      const requestId = await pendingApprovalId(item);
      if (!requestId) {
        setPhase({ kind: "failed", message: t("fleetApprovalUnavailable") });
        return;
      }
      await respondFleetSessionRequest(
        item.serverId,
        item.sessionId,
        requestId,
        response,
      );
      setPhase({ kind: "sent", response });
    } catch (failure) {
      setPhase({
        kind: "failed",
        message: t("fleetApprovalFailed", {
          message: failure instanceof Error ? failure.message : String(failure),
        }),
      });
    }
  };
  const sending = phase.kind === "sending" ? phase.response : null;

  return (
    <span
      className={`${styles.approval} ${className}`}
      role="group"
      aria-label={t("fleetApprovalActions")}
      data-testid="fleet-approval"
    >
      {phase.kind === "sent" ? (
        <Badge tone="success" size="small" role="status">
          {t(
            phase.response === "approve" ? "fleetApproveSent" : "fleetDenySent",
          )}
        </Badge>
      ) : (
        <>
          <Button
            size="small"
            variant="primary"
            busy={sending === "approve"}
            disabled={sending === "deny"}
            onClick={() => void answer("approve")}
            data-testid="fleet-approve"
          >
            {t("fleetApprove")}
          </Button>
          <Button
            size="small"
            busy={sending === "deny"}
            disabled={sending === "approve"}
            onClick={() => void answer("deny")}
            data-testid="fleet-deny"
          >
            {t("fleetDeny")}
          </Button>
        </>
      )}
      {phase.kind === "failed" && (
        <span className={styles.approvalError} role="alert">
          {phase.message}
        </span>
      )}
    </span>
  );
}

/** Remounts the approval controls whenever the request they answer changes. */
export const fleetApprovalKey = (item: FleetInboxItem) =>
  `${item.pendingRequestId ?? ""}:${item.updatedAt}`;

/** Shown on a row whose server is not connected: its last known state. */
export function FleetCachedBadge({
  item,
  context,
}: {
  item: FleetInboxItem;
  context: FleetRowContext;
}) {
  const { t } = useI18n();
  const host = useFleetHostName(item.serverId, context);
  if (!item.stale) return null;
  return (
    <Badge
      size="small"
      tone="warning"
      tooltip={t("fleetRowCachedTooltip", { host })}
      data-testid="fleet-cached"
    >
      {t("fleetRowCached")}
    </Badge>
  );
}

/** One nested session in an open tree. */
export function FleetChildRow({
  child,
  root,
  context,
}: {
  child: InboxTreeChild<FleetRow>;
  root: FleetInboxItem;
  context: FleetRowContext;
}) {
  const { t } = useI18n();
  const { section, status } = child;
  const { item } = child.item;
  const link = fleetRowLink(item, context);
  const host = useFleetHostName(item.serverId, context);
  const rootHost = useFleetHostName(root.serverId, context);
  const title = fleetItemTitle(item);
  const done = !isLiveInboxSection(section);
  const pending = getTierConfig(section).getBadge?.(item);
  const role = fleetRoleLabel(item);
  const age = formatBriefAge(item.updatedAt);
  const remote = item.serverId !== root.serverId;
  return (
    <li className={styles.childItem} data-fleet-child={child.item.sessionId}>
      <FleetSessionLink
        item={item}
        link={link}
        context={context}
        className={`${styles.child} ${status === "attention" ? styles.childAttention : ""}`}
      >
        <FleetHostBadge serverId={item.serverId} context={context} />
        <span className={styles.statusSlot}>
          <InboxChildStatusMark status={status} />
        </span>
        <span className={styles.childMain}>
          <span className={styles.childTitleLine}>
            <span
              className={`${styles.childTitle} ${done ? styles.childTitleDone : ""}`}
              title={title}
            >
              {title}
            </span>
            {link.kind === "external" && <FleetExternalMark />}
            {pending && (
              <Badge tone={pending.tone} size="small">
                {t(pending.label as never)}
              </Badge>
            )}
            {done && (
              <Badge tone="success" size="small">
                {t(item.hasUnread ? "inboxChildDoneUnread" : "inboxChildDone")}
              </Badge>
            )}
          </span>
          <span className={styles.childDetail}>
            <span className={styles.childHost}>{host}</span>
            {item.modelConfig && (
              <ProviderBadge {...item.modelConfig} showThinking condensed />
            )}
            {role && (
              <Badge size="small" data-testid="fleet-role">
                {role}
              </Badge>
            )}
            {remote && (
              <Badge
                size="small"
                tone="info"
                tooltip={t("fleetRemoteFromTooltip", { host, from: rootHost })}
                data-testid="fleet-remote-from"
              >
                {t("fleetRemoteFrom", {
                  host: fleetHostIcon(context.hosts.get(root.serverId)),
                })}
              </Badge>
            )}
            <FleetCachedBadge item={item} context={context} />
          </span>
        </span>
        {age && <span className={styles.childAge}>{age}</span>}
      </FleetSessionLink>
      <FleetApprovalActions
        key={fleetApprovalKey(item)}
        item={item}
        className={styles.childApproval}
      />
    </li>
  );
}
