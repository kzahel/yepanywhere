import type { AgentActivity } from "../hooks/useFileActivity";
import type { PendingInputType, SessionStatus } from "../types";
import styles from "./SessionListItem.module.css";
import { ThinkingIndicator } from "./ThinkingIndicator";
import { Badge } from "./ui/Badge";

export function SessionStarIcon({
  filled,
  size = 10,
}: {
  filled: boolean;
  size?: number;
}) {
  return (
    <svg
      className={styles.sessionStarIcon}
      data-session-star-icon
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="2"
      aria-hidden="true"
    >
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  );
}

export function SessionCompactActivityIndicator({
  status,
  pendingInputType,
  activity,
}: {
  status?: SessionStatus;
  pendingInputType?: PendingInputType;
  activity?: AgentActivity;
}) {
  if (status?.owner === "external") {
    return <Badge size="small">Ext</Badge>;
  }
  if (pendingInputType) {
    const label = pendingInputType === "tool-approval" ? "Appr" : "Q";
    return (
      <Badge tone="info" size="small">
        {label}
      </Badge>
    );
  }
  if (activity === "in-turn") {
    return <ThinkingIndicator />;
  }
  return null;
}
