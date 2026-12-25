import {
  normalizeRecapAfterSeconds,
  type ProjectBossMembership,
  type ProjectBossPending,
  type PromptSuggestionMode,
  type RecapMode,
  type SessionInboxVisibility,
  sanitizeSessionTitle,
} from "@yep-anywhere/shared";
import type { SessionMetadata } from "./session-metadata-types.js";

/**
 * Fields a caller may change on a session. An absent field keeps its saved
 * value; null, or an empty value, clears it.
 */
export interface SessionMetadataUpdates {
  routerBinding?: SessionMetadata["routerBinding"] | null;
  title?: string;
  archived?: boolean;
  starred?: boolean;
  sidebarCategory?: string | null;
  projectBoss?: ProjectBossMembership | null;
  projectBossPending?: ProjectBossPending | null;
  labels?: string[] | null;
  inboxVisibility?: SessionInboxVisibility | null;
  parentSessionId?: string | null;
  parentSessionKind?: "btw-aside" | null;
  forkedFromSessionId?: string | null;
  forkLineageRootId?: string | null;
  wakeTurnsEnabled?: boolean | null;
  autoResumeDisabled?: boolean;
  promptSuggestionMode?: PromptSuggestionMode | null;
  recapAfterSeconds?: number | null;
  recapMode?: RecapMode | null;
  recapPausedUntilUserTurn?: boolean;
  automationPausedUntilUserTurn?: boolean;
  pendingSyntheticDone?: SessionMetadata["pendingSyntheticDone"] | null;
}

function applyFilingUpdates(
  result: SessionMetadata,
  updates: SessionMetadataUpdates,
): void {
  if (updates.title !== undefined) {
    const trimmedTitle = sanitizeSessionTitle(updates.title);
    result.customTitle = trimmedTitle || undefined;
  }
  if (updates.archived !== undefined) {
    result.isArchived = updates.archived || undefined;
  }
  if (updates.starred !== undefined) {
    result.isStarred = updates.starred || undefined;
  }
  if (updates.sidebarCategory !== undefined) {
    result.sidebarCategory = updates.sidebarCategory || undefined;
  }
  if (updates.projectBoss !== undefined) {
    result.projectBoss = updates.projectBoss ?? undefined;
  }
  if (updates.projectBossPending !== undefined) {
    result.projectBossPending = updates.projectBossPending ?? undefined;
  }
  if (updates.labels !== undefined) {
    result.labels = updates.labels ?? undefined;
  }
  if (updates.inboxVisibility !== undefined) {
    result.inboxVisibility = updates.inboxVisibility ?? undefined;
  }
}

function applyLineageUpdates(
  sessionId: string,
  result: SessionMetadata,
  updates: SessionMetadataUpdates,
): void {
  if (updates.parentSessionId !== undefined) {
    result.parentSessionId = updates.parentSessionId?.trim() || undefined;
    result.parentSessionKind = result.parentSessionId
      ? (updates.parentSessionKind ?? "btw-aside")
      : undefined;
  } else if (updates.parentSessionKind !== undefined) {
    result.parentSessionKind =
      result.parentSessionId && updates.parentSessionKind === "btw-aside"
        ? "btw-aside"
        : undefined;
  }
  if (updates.forkedFromSessionId !== undefined) {
    result.forkedFromSessionId =
      updates.forkedFromSessionId?.trim() || undefined;
  }
  if (updates.forkLineageRootId !== undefined) {
    const lineageRootId = updates.forkLineageRootId?.trim() || undefined;
    // A session is never its own lineage root record: the root's count is
    // found by the absence of this field.
    result.forkLineageRootId =
      lineageRootId === sessionId ? undefined : lineageRootId;
  }
}

/** How the session launches, and which turns YA may start in it. */
function applyAutomationUpdates(
  result: SessionMetadata,
  updates: SessionMetadataUpdates,
): void {
  if (updates.routerBinding !== undefined) {
    result.routerBinding = updates.routerBinding ?? undefined;
  }
  if (updates.wakeTurnsEnabled !== undefined) {
    result.wakeTurnsEnabled = updates.wakeTurnsEnabled ?? undefined;
  }
  if (updates.autoResumeDisabled !== undefined) {
    result.autoResumeDisabled = updates.autoResumeDisabled || undefined;
  }
  // null clears the preference (revert to default); "off"/"native" store
  // as-is. "off" is a meaningful stored value — it must override the
  // provider's native default on resume — so it is not collapsed away.
  if (updates.promptSuggestionMode !== undefined) {
    result.promptSuggestionMode = updates.promptSuggestionMode ?? undefined;
  }
  if (updates.recapAfterSeconds !== undefined) {
    result.recapAfterSeconds =
      updates.recapAfterSeconds === null
        ? undefined
        : normalizeRecapAfterSeconds(updates.recapAfterSeconds);
  }
  // null clears (revert to default); "off" is meaningful-stored — it must
  // override the default on resume — so it is not collapsed away.
  if (updates.recapMode !== undefined) {
    result.recapMode = updates.recapMode ?? undefined;
  }
  if (updates.recapPausedUntilUserTurn !== undefined) {
    result.recapPausedUntilUserTurn =
      updates.recapPausedUntilUserTurn || undefined;
  }
  if (updates.automationPausedUntilUserTurn !== undefined) {
    result.automationPausedUntilUserTurn =
      updates.automationPausedUntilUserTurn || undefined;
    result.sessionDoneUntilUserTurn = updates.automationPausedUntilUserTurn
      ? updates.pendingSyntheticDone?.message.content !== "/archive"
      : undefined;
  }
  if (updates.pendingSyntheticDone !== undefined) {
    result.pendingSyntheticDone = updates.pendingSyntheticDone ?? undefined;
  }
}

export function applySessionMetadataUpdates(
  sessionId: string,
  metadata: SessionMetadata,
  updates: SessionMetadataUpdates,
): SessionMetadata {
  const result = { ...metadata };
  applyFilingUpdates(result, updates);
  applyLineageUpdates(sessionId, result, updates);
  applyAutomationUpdates(result, updates);
  return result;
}
