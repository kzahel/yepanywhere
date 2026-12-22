/**
 * Client-side Inbox view filters shared by the single-host Inbox and the
 * merged Multi-Host Inbox. They narrow displayed session rows only; shared
 * Inbox state and attention counts are unchanged (topics/inbox.md).
 */
import { normalizeSessionLabel } from "@yep-anywhere/shared";
import type { InboxItem } from "../api/inbox";
import { liveSectionOf } from "./inboxHierarchy";

export type InboxCreationFilter = "all" | "ui" | "api" | "unspecified";

/** Label-filter value selecting sessions that have no labels. */
export const INBOX_UNLABELED_FILTER = "__unlabeled__";

export interface InboxViewFilters {
  projectId?: string;
  createdVia: InboxCreationFilter;
  /** Empty selects every session; otherwise any selected label matches. */
  labels: readonly string[];
}

type FilterableInboxItem = Pick<
  InboxItem,
  "projectId" | "creationProvenance" | "labels"
>;

export function parseInboxCreationFilter(
  raw: string,
): InboxCreationFilter | undefined {
  switch (raw) {
    case "all":
    case "ui":
    case "api":
    case "unspecified":
      return raw;
    default:
      return undefined;
  }
}

export function matchesInboxCreationFilter(
  item: FilterableInboxItem,
  createdVia: InboxCreationFilter,
): boolean {
  const surface = item.creationProvenance?.surface;
  switch (createdVia) {
    case "ui":
      return surface === "web" || surface === "desktop";
    case "api":
      return surface === "api";
    case "unspecified":
      return !surface;
    default:
      return true;
  }
}

export function matchesInboxLabelFilter(
  item: FilterableInboxItem,
  selected: readonly string[],
): boolean {
  if (selected.length === 0) return true;
  const labels = item.labels ?? [];
  if (labels.length === 0) return selected.includes(INBOX_UNLABELED_FILTER);
  return labels.some((label) => selected.includes(label));
}

export function matchesInboxFilters(
  item: FilterableInboxItem,
  filters: InboxViewFilters,
): boolean {
  return (
    (!filters.projectId || item.projectId === filters.projectId) &&
    matchesInboxCreationFilter(item, filters.createdVia) &&
    matchesInboxLabelFilter(item, filters.labels)
  );
}

export function filterInboxItems<T extends FilterableInboxItem>(
  items: readonly T[],
  filters: InboxViewFilters,
): T[] {
  return items.filter((item) => matchesInboxFilters(item, filters));
}

/**
 * Whether Inbox visibility lets an ancestor that is in no tier head a tree. Its
 * own state decides, as it does for a listed row; its children's does not.
 */
export function inboxAncestorVisible(
  item: Pick<InboxItem, "inboxVisibility"> &
    Parameters<typeof liveSectionOf>[0],
  includeHidden: boolean,
): boolean {
  if (includeHidden) return true;
  switch (item.inboxVisibility) {
    case "attention-only":
      return liveSectionOf(item) === "needsAttention";
    case "active-only":
      return liveSectionOf(item) !== null;
    default:
      return true;
  }
}

/** Whether a filter beyond project scoping can hide sessions. */
export function inboxViewFilterActive(
  filters: Pick<InboxViewFilters, "createdVia" | "labels">,
): boolean {
  return filters.createdVia !== "all" || filters.labels.length > 0;
}

/**
 * Sorted distinct labels on the given rows, plus any selected label, so an
 * active selection stays visible and can be cleared after its rows leave.
 */
export function collectInboxLabels(
  items: Iterable<Pick<InboxItem, "labels">>,
  selected: readonly string[] = [],
): string[] {
  const labels = new Set<string>();
  for (const item of items) {
    for (const label of item.labels ?? []) labels.add(label);
  }
  for (const label of selected) {
    if (label !== INBOX_UNLABELED_FILTER) labels.add(label);
  }
  return [...labels].sort();
}

export interface InboxProjectOption {
  id: string;
  name: string;
}

/**
 * Projects with loaded rows, by name. Over `limit`, the projects with the most
 * rows are kept. `selected` is always included, so it can be seen and cleared
 * after its rows leave.
 */
export function collectInboxProjects(
  items: Iterable<Pick<InboxItem, "projectId" | "projectName">>,
  selected: InboxProjectOption | undefined,
  limit: number,
): InboxProjectOption[] {
  const projects = new Map<string, InboxProjectOption & { rows: number }>();
  for (const { projectId: id, projectName: name } of items) {
    if (!id) continue;
    const project = projects.get(id);
    if (project) project.rows += 1;
    else projects.set(id, { id, name: name || id, rows: 1 });
  }
  if (selected) {
    const project = projects.get(selected.id);
    projects.set(selected.id, {
      ...(project ?? selected),
      rows: Number.POSITIVE_INFINITY,
    });
  }
  const byName = (a: InboxProjectOption, b: InboxProjectOption) =>
    a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  return [...projects.values()]
    .sort((a, b) => (a.rows === b.rows ? byName(a, b) : b.rows - a.rows))
    .slice(0, limit)
    .sort(byName)
    .map(({ id, name }) => ({ id, name }));
}

/** Canonical selection: valid labels or the unlabeled value, deduplicated. */
function canonicalLabelFilter(values: readonly unknown[]): string[] {
  const selected = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    if (value === INBOX_UNLABELED_FILTER) {
      selected.add(value);
      continue;
    }
    const label = normalizeSessionLabel(value);
    if (label) selected.add(label);
  }
  return [...selected].sort();
}

/** Parse a stored label selection; invalid storage means no selection. */
export function parseInboxLabelFilter(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? canonicalLabelFilter(parsed) : [];
  } catch {
    return [];
  }
}

export function serializeInboxLabelFilter(labels: readonly string[]): string {
  return JSON.stringify(canonicalLabelFilter(labels));
}
