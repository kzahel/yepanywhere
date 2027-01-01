import { type ComponentProps, type MouseEvent, useId, useMemo } from "react";
import {
  clearedSubagentsKey,
  useClearedSubagents,
} from "../hooks/useClearedSubagents";
import { useI18n } from "../i18n";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import { providerChildSessionHref } from "../lib/providerChildSessions";
import {
  groupSessionSubagents,
  providerChildSubagent,
} from "../lib/sessionSubagentGroups";
import styles from "./BossSubagentsOutline.module.css";
import { XIcon } from "./QueuedMessageActions";
import {
  SessionChildrenOutline,
  useChildDisclosure,
} from "./SessionChildrenOutline";
import { ThinkingIndicator } from "./ThinkingIndicator";
import { Badge } from "./ui/Badge";
import { ButtonBase, IconButton } from "./ui/Button";

type BossSubagentsOutlineProps = Omit<
  ComponentProps<typeof SessionChildrenOutline>,
  "id" | "label" | "createdChildren" | "activeNestedSessionId"
> & {
  /** The row's own source, where that is not the page's. */
  sourceKey?: string;
};

const NO_SESSIONS: ComponentProps<
  typeof SessionChildrenOutline
>["createdChildren"] = [];

/**
 * A boss's own subagents under its sidebar row, apart from the sessions it
 * holds. Finished ones are cleared together with its Subagents rail.
 */
export function BossSubagentsOutline({
  sourceKey,
  ...props
}: BossSubagentsOutlineProps) {
  const pageSource = useClientSummarySourceKey();
  const storageKey = clearedSubagentsKey(
    sourceKey ?? pageSource,
    props.sessionId,
    false,
  );
  return <SubagentsGroup key={storageKey} storageKey={storageKey} {...props} />;
}

function SubagentsGroup({
  storageKey,
  ...props
}: Omit<BossSubagentsOutlineProps, "sourceKey"> & { storageKey: string }) {
  const {
    basePath,
    projectId,
    sessionId,
    providerChildren,
    childStatuses,
    activeProviderChildId,
    onClearPreview,
  } = props;
  const { t } = useI18n();
  const outlineId = useId();
  const all = useMemo(
    () =>
      groupSessionSubagents(
        providerChildren.map((child) =>
          providerChildSubagent(
            child,
            childStatuses.get(child.id),
            providerChildSessionHref(basePath, projectId, sessionId, child.id),
          ),
        ),
      ),
    [basePath, childStatuses, projectId, providerChildren, sessionId],
  );
  const { groups, clear } = useClearedSubagents(storageKey, all, false);
  const visible = useMemo(() => {
    const ids = new Set(
      [...groups.active, ...groups.inactive].map(({ id }) => id),
    );
    // The one on screen stays listed even if cleared, so that the row, which
    // opens for it, shows where the reader is.
    return providerChildren.filter(
      ({ id }) => ids.has(id) || id === activeProviderChildId,
    );
  }, [activeProviderChildId, groups, providerChildren]);
  const { expanded, toggleExpanded } = useChildDisclosure(
    visible.some(({ id }) => id === activeProviderChildId)
      ? `agent:${activeProviderChildId}`
      : null,
  );
  if (!visible.length) return null;

  const total = visible.length;
  const running = groups.active.length;
  const label = t(
    total === 1 ? "sidebarChildrenTotalOne" : "sidebarChildrenTotalMany",
    { count: total },
  );
  const press = (act: () => void) => (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onClearPreview();
    act();
  };
  return (
    <div
      className={styles.group}
      data-session-row-children
      onPointerEnter={onClearPreview}
    >
      <div className={styles.header}>
        <ButtonBase
          className={styles.toggle}
          aria-expanded={expanded}
          aria-controls={outlineId}
          onClick={press(toggleExpanded)}
        >
          <svg viewBox="0 0 12 12" aria-hidden="true">
            <path d="m4 2 4 4-4 4" />
          </svg>
          <span className={styles.label}>{label}</span>
          {running > 0 && !expanded && (
            <Badge
              tone="warning"
              size="small"
              shape="count"
              icon={<ThinkingIndicator />}
              role="img"
              aria-label={t("composerSubagentsActive", { count: running })}
            >
              {running}
            </Badge>
          )}
        </ButtonBase>
        {clear && (
          <IconButton
            label={t("composerClearFinished")}
            tooltip={t("composerClearFinishedHint")}
            size="dense"
            onClick={press(clear)}
          >
            <XIcon size={12} />
          </IconButton>
        )}
      </div>
      {expanded && (
        <SessionChildrenOutline
          {...props}
          id={outlineId}
          providerChildren={visible}
          createdChildren={NO_SESSIONS}
          label={label}
        />
      )}
    </div>
  );
}
