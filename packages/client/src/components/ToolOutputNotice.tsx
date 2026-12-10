import { getFilename } from "../lib/parseUserPrompt";
import { useState } from "react";
import type { parseToolOutputNotice } from "../lib/toolOutputNotice";
import { SessionFilePathLink } from "./SessionFilePathLink";
import styles from "./RenderItemComponent.module.css";

export function ToolOutputNotice({
  notice,
  expanded = false,
}: {
  notice: NonNullable<ReturnType<typeof parseToolOutputNotice>>;
  expanded?: boolean;
}) {
  const [showRemainder, setShowRemainder] = useState(false);
  const end = notice.output.indexOf("\n");
  const first = notice.output.slice(0, end < 0 ? 320 : Math.min(end, 320));
  const body = (
    <div className={styles.toolNoticeBody}>
      <strong>{notice.title}</strong>
      <div>{notice.metadata}</div>
      {first && (
        <pre className={styles.systemDetail}>
          {first}
          {first.length < notice.output.length ? " …" : ""}
        </pre>
      )}
      {first.length < notice.output.length && (
        <details
          onToggle={(event) => setShowRemainder(event.currentTarget.open)}
        >
          <summary>Show remaining preview</summary>
          {showRemainder && (
            <pre className={styles.systemDetail}>
              {notice.output.slice(first.length).replace(/^\r?\n/, "")}
            </pre>
          )}
        </details>
      )}
      <SessionFilePathLink
        filePath={notice.path}
        displayPath={getFilename(notice.path)}
        showCopyButton={false}
        showVersionControlLinks={false}
      />
    </div>
  );
  if (expanded) return body;
  return (
    <details className={styles.toolNotice}>
      <summary aria-label={notice.title} title={notice.title}>
        ···
      </summary>
      {body}
    </details>
  );
}
