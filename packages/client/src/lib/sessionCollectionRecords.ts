import { attentionInputType } from "@yep-anywhere/shared/transcript/yaAskBlocks";
import type { GlobalSessionItem } from "../api/globalSessionItem";
import {
  presentSessionLabelFields,
  type SessionCollectionRecord,
} from "./clientSummaryCollections";

export function sessionCollectionRecordToGlobalSessionItem(
  record: SessionCollectionRecord,
): GlobalSessionItem | null {
  const updatedAt = record.updatedAt ?? record.createdAt;
  if (!record.provider || !record.projectId || !updatedAt) {
    return null;
  }

  return {
    id: record.id,
    nativeSessionId: record.nativeSessionId,
    nativeSessionFamily: record.nativeSessionFamily,
    title: record.title ?? null,
    fullTitle: record.fullTitle ?? null,
    createdAt: record.createdAt,
    updatedAt,
    messageCount: record.messageCount ?? 0,
    provider: record.provider,
    model: record.model,
    projectId: record.projectId,
    projectName: record.projectName ?? "",
    ownership: record.ownership ?? { owner: "none" },
    pendingInputType: attentionInputType(record),
    activity: record.activity,
    hasUnread: record.hasUnread,
    customTitle: record.customTitle ?? undefined,
    isArchived: record.isArchived,
    isStarred: record.isStarred,
    sidebarCategory: record.sidebarCategory,
    createdByUser: record.createdByUser,
    apiClient: record.apiClient,
    autoResumeDisabled: record.autoResumeDisabled,
    parentSessionId: record.parentSessionId,
    parentSessionKind: record.parentSessionKind,
    forkedFromSessionId: record.forkedFromSessionId,
    createdBySessionId: record.createdBySessionId,
    creationProvenance: record.creationProvenance,
    ...presentSessionLabelFields(record),
    clearloop: record.clearloop,
    initialPrompt: record.initialPrompt,
    executor: record.executor,
    lastAgentText: record.lastAgentText,
    lastHumanTurnAt: record.lastHumanTurnAt,
    asyncQuestions: record.asyncQuestions,
    nonHumanUserTurn: record.nonHumanUserTurn,
    providerChildren: record.providerChildren,
    providerChildrenObservedAt: record.providerChildrenObservedAt,
  };
}

export function sessionCollectionRecordsToGlobalSessionItems(
  records: readonly SessionCollectionRecord[],
): GlobalSessionItem[] {
  const sessions: GlobalSessionItem[] = [];
  for (const record of records) {
    const session = sessionCollectionRecordToGlobalSessionItem(record);
    if (session) {
      sessions.push(session);
    }
  }
  return sessions;
}
