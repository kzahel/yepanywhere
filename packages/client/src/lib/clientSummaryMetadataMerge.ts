import type {
  SessionClearloopBadge,
  SessionInboxVisibility,
} from "@yep-anywhere/shared";
import type { GlobalSessionItem } from "../api/globalSessionItem";
import type {
  SessionCollectionObservationKind,
  SessionCollectionObservationSource,
  SessionCollectionRecord,
} from "./clientSummaryCollections";
import { receivedAt } from "./receivedAt";
import { NO_OBSERVATION } from "./sessionRecordRemapMerge";

// Each session reducer entry point names whether it is applying a fuller row
// snapshot or a partial observation. The merge rules currently resolve
// conflicts by field-group freshness and allow older observations to backfill
// empty fields; the explicit source/kind keeps that distinction auditable.
export interface SessionCollectionObservation {
  observedAt: number;
  kind: SessionCollectionObservationKind;
  source: SessionCollectionObservationSource;
}

export function isFreshObservation(
  observation: SessionCollectionObservation,
  recordObservedAt: number | undefined,
): boolean {
  return observation.observedAt >= (recordObservedAt ?? NO_OBSERVATION);
}

/** Related-session metadata that rows and events carry under the same names. */
export function sessionRelationMetadataFields(source: {
  parentSessionId?: string | null;
  parentSessionKind?: "btw-aside" | null;
  forkedFromSessionId?: string | null;
  createdBySessionId?: string;
  createdByPeer?: SessionCollectionRecord["createdByPeer"];
}) {
  return {
    parentSessionId: source.parentSessionId,
    parentSessionKind: source.parentSessionKind,
    forkedFromSessionId: source.forkedFromSessionId,
    createdBySessionId: source.createdBySessionId,
    createdByPeer: source.createdByPeer,
  };
}

export function canApplyObservedField<T>(
  currentValue: T | undefined,
  nextValue: T | undefined,
  isFresh: boolean,
): nextValue is T {
  return nextValue !== undefined && (isFresh || currentValue === undefined);
}

/**
 * Children keep their own freshness, for comparison with the process list. A
 * collection delta repeats rows it did not read, so those keep the time they
 * were received.
 */
export function observedProviderChildren(
  record: Pick<
    SessionCollectionRecord,
    "providerChildren" | "providerChildrenObservedAt"
  >,
  providerChildren: SessionCollectionRecord["providerChildren"],
  observation: SessionCollectionObservation,
): Pick<
  SessionCollectionRecord,
  "providerChildren" | "providerChildrenObservedAt"
> {
  if (providerChildren === undefined) return {};
  const observedAt = receivedAt(providerChildren) ?? observation.observedAt;
  return observedAt >= (record.providerChildrenObservedAt ?? NO_OBSERVATION)
    ? { providerChildren, providerChildrenObservedAt: observedAt }
    : {};
}

/**
 * Sources that send every stored custom title, label and Inbox visibility, so a
 * row omitting one reports a clear. `session-created` is built from transcript
 * and process facts, without YA metadata, so its omission stays unknown.
 */
const YA_METADATA_COMPLETE_SOURCES: ReadonlySet<SessionCollectionObservationSource> =
  new Set(["global-sessions", "inbox", "session-metadata"]);

/** `null` is an observed clear, which events spell `""`. */
function observedCustomTitle(
  customTitle: string | undefined,
  source: SessionCollectionObservationSource,
): string | null | undefined {
  if (customTitle) return customTitle;
  return customTitle === "" || YA_METADATA_COMPLETE_SOURCES.has(source)
    ? null
    : undefined;
}

/**
 * An inbox row's `sessionTitle` is its display title. Recording a custom title
 * as the native one would leave it showing after the custom title is cleared.
 */
export function inboxRowNativeTitle(item: {
  sessionTitle?: string | null;
  customTitle?: string;
}): string | null | undefined {
  return item.sessionTitle === item.customTitle ? undefined : item.sessionTitle;
}

/**
 * Label metadata as observed. `null` (or `[]` / `"default"`) reports a clear;
 * `undefined` means the observation did not carry the field.
 */
export interface SessionLabelMetadataFields {
  labels?: readonly string[] | null;
  inboxVisibility?: SessionInboxVisibility | null;
}

/**
 * A whole session row omits cleared labels and default visibility, so its
 * absence is a clear rather than an unknown, unless its source never carries
 * them. Older servers have neither.
 */
export function wholeRowSessionLabelFields(
  row: {
    labels?: readonly string[];
    inboxVisibility?: SessionInboxVisibility;
  },
  source: SessionCollectionObservationSource,
): SessionLabelMetadataFields {
  const omitted = YA_METADATA_COMPLETE_SOURCES.has(source) ? null : undefined;
  return {
    labels: row.labels ?? omitted,
    inboxVisibility: row.inboxVisibility ?? omitted,
  };
}

/**
 * An observed clear is kept as `[]` / `"default"` rather than `undefined`, so
 * an older observation that settles later cannot backfill over it.
 */
const NO_LABELS: string[] = [];

function sameLabels(
  left: readonly string[] | undefined,
  right: readonly string[],
): boolean {
  return (
    left !== undefined &&
    left.length === right.length &&
    left.every((label, index) => label === right[index])
  );
}

function sessionLabelFieldUpdates(
  record: SessionCollectionRecord,
  fields: SessionLabelMetadataFields,
  isFresh: boolean,
): Pick<SessionCollectionRecord, "labels" | "inboxVisibility"> {
  const updates: Pick<SessionCollectionRecord, "labels" | "inboxVisibility"> =
    {};
  const labels =
    fields.labels === null || fields.labels?.length === 0
      ? NO_LABELS
      : fields.labels;
  if (
    canApplyObservedField(record.labels, labels, isFresh) &&
    !sameLabels(record.labels, labels)
  ) {
    updates.labels = labels.length === 0 ? NO_LABELS : [...labels];
  }
  const inboxVisibility =
    fields.inboxVisibility === null ? "default" : fields.inboxVisibility;
  if (
    canApplyObservedField(record.inboxVisibility, inboxVisibility, isFresh) &&
    record.inboxVisibility !== inboxVisibility
  ) {
    updates.inboxVisibility = inboxVisibility;
  }
  return updates;
}

export function withMetadataFields(
  record: SessionCollectionRecord,
  fields: {
    customTitle?: string;
    nonHumanUserTurn?: GlobalSessionItem["nonHumanUserTurn"];
    isArchived?: boolean;
    isStarred?: boolean;
    sidebarCategory?: string | null;
    projectBossRole?: "boss" | "member" | null;
    createdByUser?: string;
    apiClient?: string;
    autoResumeDisabled?: boolean;
    parentSessionId?: string | null;
    parentSessionKind?: "btw-aside" | null;
    forkedFromSessionId?: string | null;
    createdBySessionId?: string;
    createdByPeer?: SessionCollectionRecord["createdByPeer"];
    creationProvenance?: GlobalSessionItem["creationProvenance"];
    clearloop?: SessionClearloopBadge | null;
    executor?: string;
  } & SessionLabelMetadataFields,
  observation: SessionCollectionObservation,
): SessionCollectionRecord {
  const customTitle = observedCustomTitle(
    fields.customTitle,
    observation.source,
  );
  if (
    customTitle === undefined &&
    Object.values(fields).every((value) => value === undefined)
  ) {
    return record;
  }
  const isFresh = isFreshObservation(observation, record.metadataObservedAt);

  return {
    ...record,
    ...(canApplyObservedField(record.customTitle, customTitle, isFresh)
      ? { customTitle }
      : {}),
    ...(canApplyObservedField(
      record.nonHumanUserTurn,
      fields.nonHumanUserTurn,
      isFresh,
    )
      ? { nonHumanUserTurn: fields.nonHumanUserTurn }
      : {}),
    ...(canApplyObservedField(record.isArchived, fields.isArchived, isFresh)
      ? { isArchived: fields.isArchived }
      : {}),
    ...(canApplyObservedField(record.isStarred, fields.isStarred, isFresh)
      ? { isStarred: fields.isStarred }
      : {}),
    // Recorded only once it matters, so ordinary rows stay as they were.
    ...(fields.projectBossRole !== undefined &&
    isFresh &&
    fields.projectBossRole !== (record.projectBossRole ?? null)
      ? { projectBossRole: fields.projectBossRole ?? undefined }
      : {}),
    ...(fields.sidebarCategory === null
      ? isFresh
        ? { sidebarCategory: undefined }
        : {}
      : canApplyObservedField(
            record.sidebarCategory,
            fields.sidebarCategory,
            isFresh,
          )
        ? { sidebarCategory: fields.sidebarCategory }
        : {}),
    ...(canApplyObservedField(
      record.createdByUser,
      fields.createdByUser,
      isFresh,
    )
      ? { createdByUser: fields.createdByUser }
      : {}),
    // Fixed at creation, so any observation that carries it is current.
    ...(fields.apiClient ? { apiClient: fields.apiClient } : {}),
    ...(canApplyObservedField(
      record.autoResumeDisabled,
      fields.autoResumeDisabled,
      isFresh,
    )
      ? { autoResumeDisabled: fields.autoResumeDisabled }
      : {}),
    ...(fields.parentSessionId === null
      ? isFresh
        ? { parentSessionId: undefined }
        : {}
      : canApplyObservedField(
            record.parentSessionId,
            fields.parentSessionId,
            isFresh,
          )
        ? { parentSessionId: fields.parentSessionId }
        : {}),
    ...(fields.parentSessionKind === null
      ? isFresh
        ? { parentSessionKind: undefined }
        : {}
      : canApplyObservedField(
            record.parentSessionKind,
            fields.parentSessionKind,
            isFresh,
          )
        ? { parentSessionKind: fields.parentSessionKind }
        : {}),
    ...(fields.forkedFromSessionId === null
      ? isFresh
        ? { forkedFromSessionId: undefined }
        : {}
      : canApplyObservedField(
            record.forkedFromSessionId,
            fields.forkedFromSessionId,
            isFresh,
          )
        ? { forkedFromSessionId: fields.forkedFromSessionId }
        : {}),
    // A durable creator never changes, and omission (an unauthorized or older
    // server projection) is unknown rather than a clear.
    ...(fields.createdByPeer ? { createdByPeer: fields.createdByPeer } : {}),
    ...(fields.createdBySessionId
      ? { createdBySessionId: fields.createdBySessionId }
      : {}),
    ...(canApplyObservedField(
      record.creationProvenance,
      fields.creationProvenance,
      isFresh,
    )
      ? { creationProvenance: fields.creationProvenance }
      : {}),
    ...(fields.clearloop === null
      ? isFresh
        ? { clearloop: undefined }
        : {}
      : canApplyObservedField(record.clearloop, fields.clearloop, isFresh)
        ? { clearloop: fields.clearloop }
        : {}),
    ...(canApplyObservedField(record.executor, fields.executor, isFresh)
      ? { executor: fields.executor }
      : {}),
    ...sessionLabelFieldUpdates(record, fields, isFresh),
    ...(isFresh ? { metadataObservedAt: observation.observedAt } : {}),
    observedAt: Math.max(record.observedAt, observation.observedAt),
  };
}
