import { useId } from "react";
import { Link } from "react-router-dom";
import type { InboxItem } from "../api/inbox";
import { useSessionNewTabOpener } from "../hooks/useSessionNewTabOpener";
import { useI18n } from "../i18n";
import {
  type InboxChildStatus,
  type InboxTreeChild,
  type InboxTreeGroup,
  isLiveInboxSection,
} from "../lib/inboxHierarchy";
import { describeProviderRuntimeStatus } from "../lib/providerRuntimeStatus";
import { formatBriefAge } from "../lib/sessionAge";
import { sessionViewerHref } from "../lib/sessionViewerUrl";
import { getSessionDisplayTitle } from "../utils";
import {
  getInboxRowActivity,
  getTierConfig,
  InboxSessionRow,
  type InboxSessionRowProps,
} from "./InboxTierSection";
import styles from "./InboxTreeCard.module.css";
import { SessionProviderCue } from "./SessionProviderCue";
import { SessionProviderPhaseMark } from "./SessionProviderPhase";
import { ThinkingIndicator } from "./ThinkingIndicator";
import { Badge } from "./ui/Badge";
import { ButtonBase } from "./ui/Button";

type Group = InboxTreeGroup<InboxItem>;

const itemTitle = (item: InboxItem) =>
  getSessionDisplayTitle({
    customTitle: item.customTitle,
    title: item.sessionTitle,
  });

/** An idle root's section: no activity, no pending-input badge. */
const IDLE_SECTION = "recentActivity";

/** An idle root above live work. */
function rootIsIdle(group: Group): boolean {
  return (
    isLiveInboxSection(group.section) && !isLiveInboxSection(group.rootState)
  );
}

function RootTitle({ group }: { group: Group }) {
  const { t } = useI18n();
  const { root, rootState } = group;
  const idle = rootIsIdle(group);
  const background = rootState === "background";
  let mark = null;
  if (rootState === "needsAttention") {
    mark = <span className={styles.attentionDot} aria-hidden="true" />;
  } else if (idle) {
    mark = <span className={styles.idleMark} aria-hidden="true" />;
  } else if (background) {
    mark = <SessionProviderPhaseMark phase="background" />;
  } else if (
    rootState === "active" &&
    getInboxRowActivity(root, getTierConfig("active")) === "in-turn"
  ) {
    mark = <SessionProviderPhaseMark phase={root.providerPhase?.phase} />;
  }
  return (
    <span className={styles.rootTitle}>
      {mark && <span className={styles.markSlot}>{mark}</span>}
      <span className={styles.rootTitleText}>{itemTitle(root)}</span>
      {idle && (
        <Badge
          size="small"
          className={styles.rootState}
          tooltip={t("inboxParentIdleTooltip")}
        >
          {t("inboxParentIdle")}
        </Badge>
      )}
      {background && group.section !== "background" && (
        <Badge
          size="small"
          className={styles.rootState}
          tooltip={t("inboxParentBackgroundTooltip")}
        >
          {t("inboxParentBackground")}
        </Badge>
      )}
    </span>
  );
}

/** The mark for what a nested or rolled-up session is doing. */
export function InboxChildStatusMark({ status }: { status: InboxChildStatus }) {
  switch (status) {
    case "attention":
      return <span className={styles.attentionDot} aria-hidden="true" />;
    case "generating":
      return <ThinkingIndicator />;
    case "waiting":
    case "background":
      return <SessionProviderPhaseMark phase={status} />;
    case "queued":
      return <span className={styles.idleMark} aria-hidden="true" />;
    case "recent":
    case "unread":
      return <span className={styles.doneRail} aria-hidden="true" />;
  }
}

/** Counts in the order they matter; those the user may act on stand out. */
const ROLLUP = [
  ["attention", "inboxChildrenAttentionMany", styles.rollupStrong],
  ["generating", "inboxChildrenGenerating", styles.rollupStrong],
  ["waiting", "inboxChildrenWaiting", ""],
  ["queued", "inboxChildrenQueued", ""],
  ["background", "inboxChildrenBackground", ""],
  ["recent", "inboxChildrenRecent", ""],
  ["unread", "inboxChildrenUnread", ""],
] as const;

function ChildrenSummary({ group }: { group: Group }) {
  const { t } = useI18n();
  const only = group.children.length === 1 ? group.children[0]?.item : null;
  const work = only?.providerPhase?.work?.[0]?.label;
  return (
    <span className={styles.summary}>
      {ROLLUP.map(([status, label, className]) => {
        const count = group.childCounts[status];
        if (count === 0) return null;
        return (
          <span key={status} className={`${styles.rollup} ${className ?? ""}`}>
            <InboxChildStatusMark status={status} />
            {status === "attention" && count === 1
              ? t("inboxChildrenAttentionOne")
              : t(label, { count })}
          </span>
        );
      })}
      {only && (
        <span className={styles.preview}>
          {itemTitle(only)}
          {work ? ` · ${work}` : ""}
        </span>
      )}
    </span>
  );
}

function ChildRow({
  child,
  root,
  basePath,
}: {
  child: InboxTreeChild<InboxItem>;
  root: InboxItem;
  basePath: string;
}) {
  const { t } = useI18n();
  const { open, onAuxClick } = useSessionNewTabOpener(undefined);
  const { item, section, status } = child;
  const title = itemTitle(item);
  const href = sessionViewerHref(basePath, item.projectId, item.sessionId);
  const done = !isLiveInboxSection(section);
  const pending = getTierConfig(section).getBadge?.(item);
  const runtime = item.providerRuntimeStatus
    ? describeProviderRuntimeStatus(item.providerRuntimeStatus, t)
    : null;
  const detail = [
    item.projectId !== root.projectId ? item.projectName : null,
    item.providerPhase?.work?.[0]?.label,
  ]
    .filter(Boolean)
    .join(" · ");
  const age = formatBriefAge(item.updatedAt);
  return (
    <li className={styles.childItem}>
      <Link
        to={href}
        className={`${styles.child} ${status === "attention" ? styles.childAttention : ""}`}
        title={title}
        data-inbox-tree-child={item.sessionId}
        onClick={(event) => {
          if (!event.metaKey && !event.ctrlKey && !event.shiftKey) return;
          event.preventDefault();
          open(href);
        }}
        onAuxClick={onAuxClick(href)}
      >
        <span className={styles.statusSlot}>
          <InboxChildStatusMark status={status} />
        </span>
        <span className={styles.childMain}>
          <span className={styles.childTitleLine}>
            <span
              className={`${styles.childTitle} ${done ? styles.childTitleDone : ""}`}
            >
              {title}
            </span>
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
            {runtime && (
              <Badge
                tone={runtime.tone === "danger" ? "danger" : "warning"}
                size="small"
                tooltip={runtime.title}
                className={styles.childRuntime}
              >
                {runtime.summary}
              </Badge>
            )}
          </span>
          {detail && <span className={styles.childDetail}>{detail}</span>}
        </span>
        {item.modelConfig && (
          <span className={styles.childProvider}>
            <SessionProviderCue provider={item.modelConfig.provider} />
          </span>
        )}
        {age && <span className={styles.childAge}>{age}</span>}
      </Link>
    </li>
  );
}

export interface InboxTreeCardProps
  extends Omit<
    InboxSessionRowProps,
    "item" | "config" | "titleContent" | "rowAttributes"
  > {
  group: Group;
  expanded: boolean;
  onToggleExpanded: (rootId: string) => void;
}

/**
 * One Inbox entry: the ordinary session card, plus a disclosure of the child
 * sessions grouped beneath it. Without children it is exactly that card.
 */
export function InboxTreeCard({
  group,
  expanded,
  onToggleExpanded,
  ...row
}: InboxTreeCardProps) {
  const { t } = useI18n();
  const drawerId = useId();
  const { root, rootSection, rootState, children, hiddenChildCount } = group;
  const rowAttributes = { "data-session-id": root.sessionId };
  if (children.length === 0 && !group.keepTreeCard) {
    return (
      <InboxSessionRow
        {...row}
        item={root}
        config={getTierConfig(rootSection ?? rootState ?? IDLE_SECTION)}
        rowAttributes={rowAttributes}
      />
    );
  }
  return (
    <li
      className={`${styles.card} ${
        group.section === "needsAttention" || rootState === "needsAttention"
          ? styles.cardAttention
          : ""
      }`}
      data-inbox-tree={root.sessionId}
    >
      <ul
        className={`${styles.root} ${row.isSelectionMode ? styles.rootSelecting : ""}`}
      >
        <InboxSessionRow
          {...row}
          item={root}
          // Its own state, not that of the section a child put it in.
          config={getTierConfig(rootState ?? IDLE_SECTION)}
          rowAttributes={rowAttributes}
          titleContent={<RootTitle group={group} />}
        />
      </ul>
      {children.length > 0 && (
        <div className={styles.strip}>
          <ButtonBase
            className={styles.toggle}
            data-inbox-tree-toggle={root.sessionId}
            aria-expanded={expanded}
            aria-controls={expanded ? drawerId : undefined}
            onClick={() => onToggleExpanded(root.sessionId)}
          >
            <svg
              viewBox="0 0 12 12"
              aria-hidden="true"
              className={`${styles.chevron} ${expanded ? styles.chevronExpanded : ""}`}
            >
              <path d="m4 2 4 4-4 4" />
            </svg>
            <span className={styles.srOnly}>
              {t("inboxChildrenOf", { title: itemTitle(root) })}
            </span>
            <ChildrenSummary group={group} />
            {hiddenChildCount > 0 && (
              <span className={styles.hiddenCount}>
                {t("inboxChildrenHidden", { count: hiddenChildCount })}
              </span>
            )}
          </ButtonBase>
        </div>
      )}
      {expanded && children.length > 0 && (
        <div id={drawerId} className={styles.drawer}>
          <ul className={styles.outline}>
            {children.map((child) => (
              <ChildRow
                key={child.item.sessionId}
                child={child}
                root={root}
                basePath={row.basePath}
              />
            ))}
          </ul>
          {hiddenChildCount > 0 && (
            <p className={styles.footnote}>
              {hiddenChildCount === 1
                ? t("inboxChildrenHiddenNoteOne")
                : t("inboxChildrenHiddenNoteMany", { count: hiddenChildCount })}
            </p>
          )}
        </div>
      )}
    </li>
  );
}
