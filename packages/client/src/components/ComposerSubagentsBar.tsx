import { memo, useId, useState } from "react";
import { Link, useHref } from "react-router-dom";
import { useMinuteNow } from "../hooks/useRelativeNow";
import {
  type SessionSubagent,
  type SessionSubagentsOptions,
  useSessionSubagents,
} from "../hooks/useSessionSubagents";
import { useI18n } from "../i18n";
import { formatBriefAge } from "../lib/sessionAge";
import { getProvider } from "../providers/registry";
import styles from "./ComposerSubagentsBar.module.css";
import { ProviderBadge } from "./ProviderBadge";
import { SessionProviderPhaseMark } from "./SessionProviderPhase";
import { ThinkingIndicator } from "./ThinkingIndicator";
import { Badge } from "./ui/Badge";
import { ButtonBase } from "./ui/Button";

export const ComposerSubagentsBar = memo(function ComposerSubagentsBar({
  hidden,
  ...options
}: SessionSubagentsOptions & { hidden: boolean }) {
  if (hidden) return null;
  return <SessionSubagentsRail key={options.sessionId} {...options} />;
});

function SessionSubagentsRail(options: SessionSubagentsOptions) {
  const subagents = useSessionSubagents(options);
  if (!subagents.active.length && !subagents.inactive.length) return null;
  return <SubagentsDisclosure {...subagents} />;
}

function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <svg
      className={styles.chevron}
      data-expanded={expanded || undefined}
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
  active,
  inactive,
  approvalCount,
  unreadInactiveCount,
}: ReturnType<typeof useSessionSubagents>) {
  const { t } = useI18n();
  useMinuteNow();
  const [expanded, setExpanded] = useState(false);
  const [showFinished, setShowFinished] = useState(false);
  const detailsId = useId();
  const finishedId = useId();
  const running = active.length > 0;
  const total = active.length + inactive.length;
  const single = total === 1 ? active[0] : undefined;
  const title = single?.title ?? t("composerSubagent");
  const label =
    running && total === 1 ? t("composerSubagent") : t("composerSubagents");
  const finishedLabel = t("composerSubagentsFinished", {
    count: inactive.length,
  });
  const unreadLabel = t("composerSubagentsUnread", {
    count: unreadInactiveCount,
  });
  return (
    <div className={styles.bar}>
      <ButtonBase
        className={
          running ? styles.summary : `${styles.summary} ${styles.quiet}`
        }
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
              {running
                ? inactive.length
                  ? t("composerSubagentsActiveDone", {
                      active: active.length,
                      done: inactive.length,
                    })
                  : t("composerSubagentsActive", { count: active.length })
                : unreadInactiveCount
                  ? t("composerSubagentsFinishedUnread", {
                      finished: finishedLabel,
                      unread: unreadLabel,
                    })
                  : finishedLabel}
            </span>
          )}
        </Badge>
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
        <Chevron expanded={expanded} />
      </ButtonBase>
      <div
        id={detailsId}
        className={styles.details}
        role="region"
        aria-label={t("composerSubagents")}
        hidden={!expanded}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Users need keyboard access to the scroll region.
        tabIndex={0}
      >
        {expanded &&
          (running ? (
            <>
              <SubagentRows rows={active} />
              {inactive.length > 0 && (
                <>
                  <ButtonBase
                    className={styles.finishedToggle}
                    aria-expanded={showFinished}
                    aria-controls={finishedId}
                    onClick={() => setShowFinished((open) => !open)}
                  >
                    <Chevron expanded={showFinished} />
                    {unreadInactiveCount
                      ? t("composerSubagentsFinishedDisclosure", {
                          finished: finishedLabel,
                          unread: unreadLabel,
                        })
                      : finishedLabel}
                  </ButtonBase>
                  <div
                    id={finishedId}
                    className={styles.finishedRows}
                    hidden={!showFinished}
                  >
                    {showFinished && <SubagentRows rows={inactive} />}
                  </div>
                </>
              )}
            </>
          ) : (
            <SubagentRows rows={inactive} />
          ))}
      </div>
    </div>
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
  finished: "composerSubagentFinished",
} as const;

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
      : t(STATUS_LABELS[row.status]);

  return (
    <li className={styles.row}>
      <Link to={row.href} className={styles.rowLink}>
        <span className={styles.rowMark} aria-hidden="true">
          {row.pendingInputType ? (
            <span className={styles.attentionDot} />
          ) : row.status === "finished" ? (
            <span
              className={
                row.unread
                  ? `${styles.rowRail} ${styles.unread}`
                  : styles.rowRail
              }
            />
          ) : (
            <SessionProviderPhaseMark
              phase={row.status === "generating" ? "generating" : "waiting"}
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
                : styles.status
            }
          >
            {status}
          </span>
        </span>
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
    </li>
  );
}
