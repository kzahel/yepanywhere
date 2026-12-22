import { useI18n } from "../i18n";
import type { InboxProjectOption } from "../lib/inboxFilters";
import styles from "./InboxProjectPills.module.css";
import { SegmentedControl } from "./ui/SegmentedControl";

/** Longer names are cut by the pill's width, so they also get a tooltip. */
const FULL_NAME_LENGTH = 16;

/** One-tap project filter for the projects that have sessions in Inbox now. */
export function InboxProjectPills({
  projects,
  projectId,
  onProjectChange,
}: {
  projects: readonly InboxProjectOption[];
  projectId: string | undefined;
  onProjectChange: (projectId: string | undefined) => void;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.root} data-inbox-project-pills>
      <SegmentedControl
        aria-label={t("inboxProjectPills")}
        size="small"
        // Each choice is a navigation, so arrow keys only move focus.
        activation="manual"
        value={projectId ?? ""}
        onChange={(value) => onProjectChange(value || undefined)}
        options={[
          { value: "", label: t("inboxProjectPillsAll") },
          ...projects.map(({ id, name }) => ({
            value: id,
            label: name,
            className: styles.name,
            tooltip: name.length > FULL_NAME_LENGTH ? name : undefined,
          })),
        ]}
      />
    </div>
  );
}
