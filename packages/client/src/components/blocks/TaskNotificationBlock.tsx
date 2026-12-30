import { memo } from "react";
import { useLiteralCopySource } from "../../hooks/useQuoteableTextSource";
import { SessionFilePathLink } from "../SessionFilePathLink";
import { getFilename } from "../../lib/parseUserPrompt";
import type { TaskNotificationItem } from "@yep-anywhere/shared/transcript/items";
import styles from "./TaskNotificationBlock.module.css";

interface Props {
  item: TaskNotificationItem;
}

/** Map a task status to a chip variant + leading glyph. */
function statusPresentation(status: string | undefined): {
  variant: string | undefined;
  icon: string;
} {
  switch (status) {
    case "completed":
      return { variant: styles.completed, icon: "✓" };
    case "failed":
    case "error":
      return { variant: styles.failed, icon: "!" };
    case "cancelled":
    case "canceled":
      return { variant: styles.cancelled, icon: "⊘" };
    default:
      // No terminal status (e.g. a streaming Monitor progress event).
      return { variant: styles.progress, icon: "⟳" };
  }
}

/**
 * Renders a Claude Code `<task-notification>` as an event chip. The summary line
 * is the human-readable text the SDK wrote (e.g. `Background command "…"
 * completed (exit code 0)`); status drives the icon/color. Progress events carry
 * a streaming `<event>` log body, shown in full inline beneath the summary.
 */
export const TaskNotificationBlock = memo(function TaskNotificationBlock({
  item,
}: Props) {
  const copyRef = useLiteralCopySource<HTMLDivElement>();
  const { variant, icon } = statusPresentation(item.status);
  const label = item.summary ?? item.raw.trim();

  return (
    <div ref={copyRef} className={`${styles.root} ${variant ?? ""}`.trim()}>
      <div className={styles.head}>
        <span
          className={styles.icon}
          data-markdown-copy-ignore="true"
          aria-hidden="true"
        >
          {icon}
        </span>
        <span className={styles.summary}>{label}</span>
        {item.outputFile && (
          <span className={styles.output} title={item.outputFile}>
            <SessionFilePathLink
              filePath={item.outputFile}
              displayPath={getFilename(item.outputFile)}
              showCopyButton={false}
              showVersionControlLinks={false}
            />
          </span>
        )}
      </div>
      {item.event && <pre className={styles.event}>{item.event.trim()}</pre>}
    </div>
  );
});
