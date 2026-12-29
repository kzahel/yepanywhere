import { useState } from "react";
import type { SessionInboxVisibility } from "@yep-anywhere/shared";
import { api } from "../api/client";
import { useOptionalToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import { activityBus } from "../lib/activityBus";
import { setSessionUnread } from "../lib/sessionReadActions";

interface SessionRowMetadataUpdates {
  title?: string;
  archived?: boolean;
  starred?: boolean;
  labels?: string[];
  inboxVisibility?: SessionInboxVisibility;
}

/** Writes through the row's own source when it has one, else the current host. */
export type SessionRowMetadataWriter = (
  updates: SessionRowMetadataUpdates,
) => Promise<void>;

export async function writeCurrentSourceMetadata(
  sessionId: string,
  updates: SessionRowMetadataUpdates & { sidebarCategory?: string | null },
) {
  await api.updateSessionMetadata(sessionId, updates);
  activityBus.emitLocal("session-metadata-changed", {
    type: "session-metadata-changed",
    sessionId,
    ...updates,
    timestamp: new Date().toISOString(),
  });
}

/**
 * A session row's star, archive, category and read-state writes, with the
 * optimistic values shown until its own data catches up. An action the row may
 * not write is undefined, which hides it from the row's menu.
 */
export function useSessionRowActions({
  sessionId,
  hasOwnSource,
  isStarred: isStarredProp,
  isArchived: isArchivedProp,
  hasUnread,
  onUpdateMetadata,
  onSetUnread,
  onToggleStar,
  onToggleArchive,
  onToggleRead,
}: {
  sessionId: string;
  /** The row came from a named source, so the current host is not its own. */
  hasOwnSource: boolean;
  isStarred: boolean | undefined;
  isArchived: boolean | undefined;
  hasUnread: boolean | undefined;
  onUpdateMetadata: SessionRowMetadataWriter | undefined;
  onSetUnread: ((unread: boolean) => Promise<void>) | undefined;
  onToggleStar: (() => void) | undefined;
  onToggleArchive: (() => void) | undefined;
  onToggleRead: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const showToast = useOptionalToastContext()?.showToast;
  const [localIsStarred, setLocalIsStarred] = useState<boolean | undefined>(
    undefined,
  );
  const [localIsArchived, setLocalIsArchived] = useState<boolean | undefined>(
    undefined,
  );
  // The row's data caught up, so later changes made elsewhere show again.
  if (localIsStarred !== undefined && localIsStarred === !!isStarredProp)
    setLocalIsStarred(undefined);
  const isStarred = localIsStarred ?? isStarredProp;
  const isArchived = localIsArchived ?? isArchivedProp;

  const canWriteMetadata = !!onUpdateMetadata || !hasOwnSource;
  const writeMetadata: SessionRowMetadataWriter =
    onUpdateMetadata ??
    ((updates) => writeCurrentSourceMetadata(sessionId, updates));

  const toggleStar = async () => {
    const newStarred = !isStarred;
    setLocalIsStarred(newStarred);
    try {
      await writeMetadata({ starred: newStarred });
      onToggleStar?.();
    } catch (err) {
      console.error("Failed to update star status:", err);
      setLocalIsStarred(undefined); // Revert on error
      showToast?.(t("sessionStarFailed"), "error");
    }
  };

  const toggleArchive = async () => {
    const newArchived = !isArchived;
    setLocalIsArchived(newArchived);
    try {
      await writeMetadata({ archived: newArchived });
      onToggleArchive?.();
    } catch (err) {
      console.error("Failed to update archive status:", err);
      setLocalIsArchived(undefined); // Revert on error
    }
  };

  // The row moves between sidebar sections through the store, so there is no
  // optimistic local copy to revert.
  const setSidebarCategory = async (category: string | null) => {
    try {
      await writeCurrentSourceMetadata(sessionId, {
        sidebarCategory: category,
      });
    } catch {
      showToast?.(t("sessionMenuCategoryFailed"), "error");
    }
  };

  const writeUnread =
    onSetUnread ??
    (hasOwnSource
      ? undefined
      : (unread: boolean) =>
          setSessionUnread(sessionId, unread).then(() => {}));
  const setUnread =
    writeUnread &&
    (async (newHasUnread: boolean) => {
      try {
        await writeUnread(newHasUnread);
        onToggleRead?.();
        showToast?.(
          newHasUnread ? t("sessionMarkedUnread") : t("sessionMarkedRead"),
          "success",
        );
      } catch (err) {
        console.error("Failed to update read status:", err);
        showToast?.(t("sessionReadFailed"), "error");
      }
    });
  const toggleRead = setUnread && (() => setUnread(!hasUnread));

  return {
    isStarred,
    isArchived,
    canWriteMetadata,
    writeMetadata,
    toggleStar: canWriteMetadata ? toggleStar : undefined,
    toggleArchive: canWriteMetadata ? toggleArchive : undefined,
    setSidebarCategory: hasOwnSource ? undefined : setSidebarCategory,
    setUnread,
    toggleRead,
  };
}
