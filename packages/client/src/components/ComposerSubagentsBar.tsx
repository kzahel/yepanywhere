import {
  defaultProjectNameForPath,
  fromUrlProjectId,
  isUrlProjectId,
  projectDisplayName,
} from "@yep-anywhere/shared";
import { memo, type ReactNode, useId, useState } from "react";
import { Link, useHref } from "react-router-dom";
import { useProjectCollectionRecord } from "../lib/clientSummaryStore";
import { useProjectCodeNamePreferences } from "../hooks/useProjectCodeNamePreferences";
import { useMinuteNow } from "../hooks/useRelativeNow";
import { useClearedSubagents } from "../hooks/useClearedSubagents";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import { useI18n } from "../i18n";
import { formatBriefAge } from "../lib/sessionAge";
import {
  type SessionSubagent,
  type SessionSubagentGroups,
  settledSubagentCounts,
  type SubagentCount,
  subagentHeaderCounts,
} from "../lib/sessionSubagentGroups";
import { getProvider } from "../providers/registry";
import edgeStyles from "./ComposerEdge.module.css";
import styles from "./ComposerSubagentsBar.module.css";
import { ProviderBadge } from "./ProviderBadge";
import {
  PROVIDER_CHILD_STATUS_LABELS,
  SpokenStatus,
} from "./ProviderChildStatus";
import { SessionProviderPhaseMark } from "./SessionProviderPhase";
import { ThinkingIndicator } from "./ThinkingIndicator";
import { Badge } from "./ui/Badge";
import { ButtonBase, IconButton } from "./ui/Button";
import { XIcon } from "./QueuedMessageActions";
import { WorkerSessionMenu, WorkerSessionMenus } from "./WorkerSessionMenu";

interface SubagentsBarProps {
  groups: SessionSubagentGroups;
  /** This is its project's boss: the rows are the sessions under it. */
  isBoss?: boolean;
  /** The rows are only the sessions this one started through v0. */
  startedSessions?: boolean;
  /** Actions after the rows; with one, the bar shows even when it has none. */
  footer?: ReactNode;
  /** A control beside the boss's own on the composer's edge. */
  edgeStart?: ReactNode;
}

/** The session's subagents above the composer, collapsed to one row. */
export const ComposerSubagentsBar = memo(function ComposerSubagentsBar({
  sessionId,
  ...props
}: SubagentsBarProps & { sessionId: string }) {
  const source = useClientSummarySourceKey();
  const storageKey = `yepanywhere:cleared-rail:${JSON.stringify([source, sessionId, !!props.isBoss])}`;
  return <SessionRail key={storageKey} storageKey={storageKey} {...props} />;
});

function SessionRail({
  storageKey,
  groups: all,
  isBoss = false,
  startedSessions = false,
  footer,
  edgeStart,
}: SubagentsBarProps & { storageKey: string }) {
  const { groups, clear } = useClearedSubagents(storageKey, all, isBoss);
  if (
    !groups.active.length &&
    !groups.inactive.length &&
    !groups.done.length &&
    !footer
  )
    return null;
  return (
    <SubagentsDisclosure
      groups={groups}
      isBoss={isBoss}
      startedSessions={startedSessions}
      footer={footer}
      edgeStart={edgeStart}
      clear={clear}
      doneHidden={all.done.length > groups.done.length}
    />
  );
}

/** `up` is for a drawer that opens above its button. */
function Chevron({ expanded, up }: { expanded: boolean; up?: boolean }) {
  return (
    <svg
      className={styles.chevron}
      data-expanded={expanded || undefined}
      data-up={up || undefined}
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

function SubagentsDisclosure({
  groups,
  isBoss,
  startedSessions,
  footer,
  edgeStart,
  clear,
  doneHidden,
}: SubagentsBarProps & { clear?: () => void; doneHidden: boolean }) {
  const { active, inactive, done, approvalCount, unreadInactiveCount } = groups;
  const { t } = useI18n();
  useMinuteNow();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const running = active.length > 0;
  const total = active.length + inactive.length + done.length;
  const single = total === 1 && !isBoss ? active[0] : undefined;
  const title = single?.title ?? t("composerSubagent");
  // An approval has its own badge; the mark alone carries any other status.
  const singleStatus =
    single && !single.pendingInputType && t(STATUS_LABELS[single.status]);
  const label = isBoss
    ? t("projectBossRail")
    : startedSessions
      ? t("composerStartedSessions")
      : t(running && total === 1 ? "composerSubagent" : "composerSubagents");
  const countText = (counts: readonly SubagentCount[]) =>
    counts.map(({ key, count }) => t(key, { count })).join(" · ");
  const settledLabel = countText(settledSubagentCounts(groups));
  const summary = (
    <ButtonBase
      className={[
        isBoss ? edgeStyles.button : styles.summary,
        isBoss && styles.edgeSummary,
        !running && styles.quiet,
      ]
        .filter(Boolean)
        .join(" ")}
      aria-expanded={expanded}
      aria-controls={detailsId}
      onClick={() => setExpanded((open) => !open)}
    >
      <span className={styles.mark} aria-hidden="true">
        {approvalCount > 0 ? (
          <span className={styles.attentionDot} />
        ) : running ? (
          <ThinkingIndicator />
        ) : (
          <span className={styles.quietRing} />
        )}
      </span>
      {isBoss && (
        <span className={styles.short} aria-hidden="true">
          <span className={styles.shortName}>{t("projectBossRailShort")} </span>
          {total > 0 &&
            t("projectBossRailShortCount", {
              active: active.length,
              total: active.length + inactive.length,
            })}
        </span>
      )}
      <span className={styles.wide}>
        <span className={styles.lead}>{label}</span>
        <Badge
          className={styles.summaryBadge}
          tone={running ? "warning" : "neutral"}
          size="small"
        >
          {single ? (
            <>
              {single.kind === "created_session" && single.provider && (
                <span>{getProvider(single.provider).displayName} ·</span>
              )}
              <span className={styles.truncate} title={title}>
                {title}
              </span>
              <Age updatedAt={single.updatedAt} prefix />
            </>
          ) : (
            <span className={styles.truncate}>
              {total
                ? countText(subagentHeaderCounts(groups, isBoss))
                : t(
                    doneHidden
                      ? "projectBossRailCleared"
                      : "projectBossRailEmpty",
                  )}
            </span>
          )}
        </Badge>
        {singleStatus && <SpokenStatus>{singleStatus}</SpokenStatus>}
        {approvalCount > 0 && (
          <Badge tone="info" size="small">
            {t(
              approvalCount === 1
                ? "composerSubagentsApproval"
                : "composerSubagentsApprovals",
              { count: approvalCount },
            )}
          </Badge>
        )}
      </span>
      <Chevron expanded={expanded} up={isBoss} />
    </ButtonBase>
  );
  const clearButton = clear && (
    <IconButton
      label={t(isBoss ? "composerClearDone" : "composerClearFinished")}
      tooltip={t(
        isBoss
          ? "composerClearDoneHint"
          : startedSessions
            ? "composerClearStartedHint"
            : "composerClearFinishedHint",
      )}
      size="small"
      touchTarget="large"
      onClick={clear}
    >
      <XIcon size={16} />
    </IconButton>
  );
  return (
    <div
      className={styles.bar}
      data-boss={isBoss || undefined}
      // Collapsed, a boss rests on the composer's edge and takes no height.
      data-on-edge={(isBoss && !expanded) || undefined}
    >
      {isBoss ? (
        <div className={edgeStyles.edge}>
          {edgeStart}
          {summary}
        </div>
      ) : (
        <div className={styles.header}>
          {summary}
          {clearButton}
        </div>
      )}
      <div
        id={detailsId}
        className={styles.details}
        role="region"
        aria-label={isBoss || startedSessions ? label : t("composerSubagents")}
        hidden={!expanded}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Users need keyboard access to the scroll region.
        tabIndex={0}
      >
        {expanded && (
          <WorkerSessionMenus>
            {running && <SubagentRows rows={active} />}
            {inactive.length > 0 &&
              (isBoss || startedSessions || !running ? (
                <SubagentRows rows={inactive} />
              ) : (
                <CollapsedRows
                  rows={inactive}
                  label={
                    unreadInactiveCount
                      ? t("composerSubagentsFinishedDisclosure", {
                          finished: settledLabel,
                          unread: t("composerSubagentsUnread", {
                            count: unreadInactiveCount,
                          }),
                        })
                      : settledLabel
                  }
                />
              ))}
            {done.length > 0 && (
              <CollapsedRows
                rows={done}
                label={t("composerWorkersDoneDisclosure", {
                  count: done.length,
                })}
                action={isBoss && clearButton}
              />
            )}
          </WorkerSessionMenus>
        )}
        {expanded && footer}
      </div>
    </div>
  );
}

function CollapsedRows({
  rows,
  label,
  action,
}: {
  rows: SessionSubagent[];
  label: string;
  /** A control for all of them, beside the label. */
  action?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <div className={styles.header}>
        <ButtonBase
          className={styles.finishedToggle}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((value) => !value)}
        >
          <Chevron expanded={open} />
          {label}
        </ButtonBase>
        {action}
      </div>
      <div id={id} className={styles.finishedRows} hidden={!open}>
        {open && <SubagentRows rows={rows} />}
      </div>
    </>
  );
}

function Age({ updatedAt, prefix }: { updatedAt?: string; prefix?: boolean }) {
  const age = formatBriefAge(updatedAt);
  return age ? (
    <time dateTime={updatedAt} className={styles.age}>
      {prefix && "· "}
      {age}
    </time>
  ) : null;
}

function SubagentRows({ rows }: { rows: readonly SessionSubagent[] }) {
  return (
    // biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics with list-style: none.
    <ul className={styles.list} role="list">
      {rows.map((row) => (
        <SubagentRow key={`${row.kind}:${row.id}`} row={row} />
      ))}
    </ul>
  );
}

const STATUS_LABELS = {
  generating: "composerSubagentGenerating",
  "waiting-input": "composerSubagentApproval",
  waiting: "sessionProviderPhaseWaiting",
  background: "sessionProviderPhaseBackground",
  idle: "agentsIdle",
  done: "composerWorkerDone",
  ...PROVIDER_CHILD_STATUS_LABELS,
} as const;

const isSettled = ({ status }: SessionSubagent) =>
  status === "idle" ||
  status === "done" ||
  status === "completed" ||
  status === "failed" ||
  status === "interrupted" ||
  status === "finished";

function WorkerProject({ id }: { id: string }) {
  const { projectCodeNamesEnabled } = useProjectCodeNamePreferences();
  const project = useProjectCollectionRecord(id);
  let name =
    project &&
    (projectCodeNamesEnabled && project.codeName
      ? project.codeName
      : projectDisplayName(project));
  if (!name && isUrlProjectId(id)) {
    try {
      const path = fromUrlProjectId(id);
      if (/[/\\]/.test(path)) name = defaultProjectNameForPath(path);
    } catch {
      // An opaque ID may not decode to a path. Wait for the project list.
    }
  }
  return name ? (
    <span className={styles.project} title={name}>
      {name}
    </span>
  ) : null;
}

function SubagentRow({ row }: { row: SessionSubagent }) {
  const { t } = useI18n();
  const href = useHref(row.href);
  const title = row.title ?? t("composerSubagent");
  const status = row.pendingInputType
    ? row.pendingInputType === "user-question"
      ? t("composerSubagentQuestion")
      : t("composerSubagentApproval")
    : row.status === "finished" && row.unread
      ? t("composerSubagentUnread")
      : (row.status === "idle" || row.status === "done") && row.unread
        ? t("composerWorkerUnread", { status: t(STATUS_LABELS[row.status]) })
        : t(STATUS_LABELS[row.status]);

  return (
    <li className={styles.row}>
      <Link to={row.href} className={styles.rowLink}>
        <span className={styles.rowMark} aria-hidden="true">
          {row.pendingInputType ? (
            <span className={styles.attentionDot} />
          ) : isSettled(row) ? (
            <span
              className={
                row.unread
                  ? `${styles.rowRail} ${styles.unread}`
                  : styles.rowRail
              }
            />
          ) : (
            <SessionProviderPhaseMark
              phase={
                row.status === "generating" || row.status === "running"
                  ? "generating"
                  : "waiting"
              }
            />
          )}
        </span>
        <span className={styles.rowMain}>
          <span
            className={`${styles.truncate} ${styles.rowTitle}`}
            title={title}
          >
            {title}
          </span>
          <span
            className={
              row.pendingInputType
                ? `${styles.status} ${styles.attention}`
                : row.status === "failed"
                  ? `${styles.status} ${styles.failed}`
                  : styles.status
            }
          >
            {row.kind === "created_session" && row.bossPending && (
              <span title={t("projectBossPendingHint")}>
                {t("projectBossPending")} ·{" "}
              </span>
            )}
            {status}
          </span>
        </span>
        {row.kind === "created_session" &&
          row.bossProjectId &&
          row.projectId !== row.bossProjectId && (
            <WorkerProject id={row.projectId} />
          )}
        <span className={styles.rowMeta}>
          {row.kind === "created_session" && row.provider ? (
            <ProviderBadge
              provider={row.provider}
              model={row.model}
              condensed
            />
          ) : (
            <Badge size="small" className={styles.rowBadge}>
              <span className={styles.truncate}>
                {row.kind === "provider_child"
                  ? row.agentType || t("composerSubagent")
                  : t("composerSubagentV0")}
              </span>
            </Badge>
          )}
          <Age updatedAt={row.updatedAt} />
        </span>
      </Link>
      <a
        className={styles.openInTab}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        title={t("sessionMenuOpenNewTab")}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M13 5h6v6m0-6-9 9m0-9H5v14h14v-5" />
        </svg>
        <span className={styles.openInTabLabel}>
          {t("composerSubagentOpenNewTab", { title })}
        </span>
      </a>
      {row.kind === "created_session" && (
        <WorkerSessionMenu row={row} href={href} />
      )}
    </li>
  );
}
