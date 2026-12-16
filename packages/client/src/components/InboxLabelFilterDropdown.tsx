import { useI18n } from "../i18n";
import { INBOX_UNLABELED_FILTER } from "../lib/inboxFilters";
import { FilterDropdown, type FilterDropdownOption } from "./FilterDropdown";

/**
 * The Inbox's multi-select label filter. It appears only once some loaded
 * session has a label or a selection is active, so Inboxes that never use
 * labels keep their existing toolbar.
 */
export function InboxLabelFilterDropdown({
  labels,
  selected,
  onChange,
}: {
  /** Distinct labels on loaded rows. */
  labels: readonly string[];
  selected: readonly string[];
  onChange: (selected: string[]) => void;
}) {
  const { t } = useI18n();
  if (labels.length === 0 && selected.length === 0) return null;
  const offered = [
    ...new Set([
      ...labels,
      ...selected.filter((label) => label !== INBOX_UNLABELED_FILTER),
    ]),
  ].sort();
  const options: FilterDropdownOption<string>[] = [
    { value: "", label: t("inboxAllLabels"), clearSelection: true },
    { value: INBOX_UNLABELED_FILTER, label: t("inboxLabelsUnlabeled") },
    ...offered.map((label, index) => ({
      value: label,
      label,
      dividerBefore: index === 0,
    })),
  ];
  return (
    <FilterDropdown<string>
      label={t("inboxLabels")}
      placeholder={t("inboxAllLabels")}
      options={options}
      selected={[...selected]}
      onChange={onChange}
    />
  );
}
