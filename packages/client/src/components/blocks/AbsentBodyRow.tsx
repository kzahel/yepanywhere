import { useLayoutEffect, useMemo, useRef } from "react";
import type {
  ThinkingItem,
  ToolCallItem,
} from "@yep-anywhere/shared/transcript/items";
import { useOptionalSessionMetadata } from "../../contexts/SessionMetadataContext";
import { useAbsentBodies } from "../../contexts/TrimmedRowsContext";
import { useI18n } from "../../i18n";
import { absentBodyIds } from "../../lib/sessionDetail/trimmedRows";
import timelineStyles from "../TranscriptTimeline.module.css";
import { toolRegistry } from "../renderers/tools";
import { getToolSummary } from "../tools/summaries";
import { Button, ButtonBase } from "../ui/Button";
import { Spinner } from "../ui/Spinner";
import styles from "./AbsentBodyRow.module.css";
import toolLabelStyles from "../ToolLabel.module.css";

function useRowLabel(item: ThinkingItem | ToolCallItem): {
  name: string;
  summary: string;
} {
  const { t } = useI18n();
  const projectPath = useOptionalSessionMetadata()?.files.projectPath ?? null;
  return useMemo(() => {
    if (item.type === "thinking") {
      return { name: t("conversationBodyThinking"), summary: "" };
    }
    const { toolName, toolInput, toolResult, status } = item;
    const prepared = toolRegistry.prepare(toolName, {
      input: toolInput,
      result: toolResult?.structured ?? toolResult?.content,
      isError: toolResult?.isError,
      status,
    });
    return {
      name: prepared.getDisplayName(),
      summary: getToolSummary(
        toolName,
        toolInput,
        toolResult,
        status,
        { projectPath },
        prepared,
      ),
    };
  }, [item, projectPath, t]);
}

/**
 * When a focused row is replaced by its complete form, keep keyboard focus in
 * the same place instead of dropping it to the document.
 */
function useFocusHandover() {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = ref.current;
    const slot = button?.parentElement?.parentElement;
    return () => {
      if (!slot || document.activeElement !== button) return;
      queueMicrotask(() => {
        if (document.activeElement !== document.body) return;
        slot
          .querySelector<HTMLElement>(
            "summary, button, a[href], [role='button'][tabindex]",
          )
          ?.focus({ preventScroll: true });
      });
    };
  }, []);
  return ref;
}

/**
 * A tool call or thought whose body has not been loaded. It shows only what is
 * known to be true, and says that the rest is coming or could not be loaded,
 * so it never passes for a complete or an empty row.
 */
export function AbsentBodyRow({ item }: { item: ThinkingItem | ToolCallItem }) {
  const { t } = useI18n();
  const { name, summary } = useRowLabel(item);
  const messageIds = useMemo(() => absentBodyIds(item), [item]);
  const { status, retry } = useAbsentBodies(messageIds);
  const ref = useFocusHandover();
  const failed = status === "error";
  const canRetry = failed && retry !== undefined;
  return (
    <div
      className={`${styles.row} ${timelineStyles.timelineItem}${failed ? ` ${styles.error}` : ""}`}
      data-timeline-item
      data-absent-body={status ?? "loading"}
    >
      <ButtonBase
        ref={ref}
        className={styles.header}
        aria-disabled={canRetry ? undefined : true}
        onClick={canRetry ? retry : undefined}
      >
        <span className={toolLabelStyles.toolName}>
          <span className={toolLabelStyles.toolNameText}>{name}</span>
        </span>
        {summary && <span className={styles.summary}>{summary}</span>}
        <span className={styles.state}>
          {failed
            ? t("conversationBodiesFailed")
            : t("conversationBodyLoading")}
          {canRetry && (
            <>
              {" "}
              <span className={styles.retry}>
                {t("conversationBodiesRetry")}
              </span>
            </>
          )}
        </span>
      </ButtonBase>
    </div>
  );
}

interface DisclosureProps {
  messageIds: readonly string[];
}

/** Progress of a disclosure that shows many rows: a turn, or a file group. */
export function AbsentBodiesLoading({
  messageIds,
  withSpinner = false,
}: DisclosureProps & { withSpinner?: boolean }) {
  const { t } = useI18n();
  if (useAbsentBodies(messageIds).status !== "loading") return null;
  return (
    <span
      className={withSpinner ? styles.status : styles.state}
      data-absent-bodies-status="loading"
    >
      {withSpinner && <Spinner size="small" />}
      {t("conversationBodyLoading")}
    </span>
  );
}

/** Retry can go away on its own; focus then returns to its disclosure. */
function RetryButton({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n();
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = ref.current;
    const disclosure = button
      ?.closest("[data-absent-bodies-status]")
      ?.parentElement?.querySelector("button");
    return () => {
      if (document.activeElement !== button) return;
      queueMicrotask(() => {
        if (document.activeElement !== document.body) return;
        disclosure?.focus({ preventScroll: true });
      });
    };
  }, []);
  return (
    <Button ref={ref} size="small" onClick={onRetry}>
      {t("conversationBodiesRetry")}
    </Button>
  );
}

/**
 * The failure of such a disclosure, with Retry. Render it after the control
 * that opens the disclosure, which takes focus when Retry goes away.
 */
export function AbsentBodiesFailure({
  messageIds,
  inGroup = false,
}: DisclosureProps & { inGroup?: boolean }) {
  const { t } = useI18n();
  const { status, retry } = useAbsentBodies(messageIds);
  if (status !== "error") return null;
  return (
    <div
      className={`${styles.status} ${styles.failure}${inGroup ? ` ${styles.groupStatus}` : ""}`}
      data-absent-bodies-status="error"
    >
      {t("conversationBodiesFailed")}
      {retry && <RetryButton onRetry={retry} />}
    </div>
  );
}
