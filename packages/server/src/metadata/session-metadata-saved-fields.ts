import type { SessionMetadata } from "./session-metadata-types.js";

type IsSaved = (value: unknown) => boolean;
const whenSet: IsSaved = Boolean;
const whenDefined: IsSaved = (value) => value !== undefined;
const whenNotEmpty: IsSaved = (value) =>
  Boolean((value as { length?: number } | null | undefined)?.length);

/**
 * When each field is worth a place in the saved row. The order is the key
 * order of the stored JSON: moving a field makes every unchanged row that
 * holds it encode differently and be written again.
 */
const SAVED_FIELDS: Record<keyof SessionMetadata, IsSaved> = {
  creationProvenance: whenSet,
  createdByUser: whenSet,
  apiClient: whenSet,
  labels: whenNotEmpty,
  inboxVisibility: (value) => Boolean(value) && value !== "default",
  bootInstructions: whenSet,
  nonHumanUserTurn: whenSet,
  deliveredUserTurns: whenNotEmpty,
  customTitle: whenSet,
  isArchived: whenSet,
  isStarred: whenSet,
  sidebarCategory: whenSet,
  projectBoss: whenSet,
  projectBossPending: whenSet,
  parentSessionId: whenSet,
  parentSessionKind: whenSet,
  forkedFromSessionId: whenSet,
  forksCreated: whenSet,
  forkLineageRootId: whenSet,
  transcriptDisplayObjects: whenNotEmpty,
  recapMessages: whenNotEmpty,
  localCommandMessages: whenNotEmpty,
  interruptSources: whenSet,
  rewindRecords: whenNotEmpty,
  pendingRewind: whenSet,
  clearloop: whenSet,
  goalCommand: whenSet,
  codexGoalCommand: whenSet,
  syntheticDoneMessages: whenNotEmpty,
  pendingSyntheticDone: whenSet,
  requestedModel: whenSet,
  requestedEffort: whenSet,
  effectiveLaunchSettings: whenSet,
  provider: whenSet,
  routerBinding: whenSet,
  executor: whenSet,
  initialPrompt: whenSet,
  wakeTurnsEnabled: whenDefined,
  autoResumeDisabled: whenSet,
  promptSuggestionMode: whenSet,
  recapAfterSeconds: whenDefined,
  recapMode: whenSet,
  recapPausedUntilUserTurn: whenSet,
  automationPausedUntilUserTurn: whenSet,
  sessionDoneUntilUserTurn: whenDefined,
  sandboxLevel: whenSet,
  sandboxEverConfined: (value) => typeof value === "boolean",
  sandboxNetworkFirewall: whenDefined,
  sandboxStateKey: whenSet,
  sandboxProjectPath: whenSet,
  workingProjectId: whenSet,
  transcriptProjectId: whenSet,
  worktreePath: whenSet,
};

const SAVED_FIELD_NAMES = Object.keys(
  SAVED_FIELDS,
) as (keyof SessionMetadata)[];

function copyIfSaved<K extends keyof SessionMetadata>(
  field: K,
  from: SessionMetadata,
  to: SessionMetadata,
): void {
  if (SAVED_FIELDS[field](from[field])) to[field] = from[field];
}

/**
 * The record to save after an update: only fields that say something, with
 * the values an update must not change taken from the existing record.
 */
export function savedSessionMetadata(
  existing: SessionMetadata,
  updated: SessionMetadata,
): SessionMetadata {
  const settled: SessionMetadata = {
    ...updated,
    apiClient: existing.apiClient ?? updated.apiClient,
    bootInstructions: existing.bootInstructions ?? updated.bootInstructions,
    parentSessionKind: updated.parentSessionId
      ? updated.parentSessionKind
      : undefined,
    sandboxEverConfined:
      existing.sandboxEverConfined === true || updated.sandboxEverConfined,
  };
  const saved: SessionMetadata = {};
  for (const field of SAVED_FIELD_NAMES) copyIfSaved(field, settled, saved);
  return saved;
}
