import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { confirmDialog } from "../components/ui/ConfirmDialog";
import { useI18n } from "../i18n";

export type InboxBulkAction = "read" | "unread" | "star" | "unstar" | "archive";

export interface SelectableInboxRow {
  key: string;
  hasUnread?: boolean;
  isStarred?: boolean;
  /** Needs Attention, Active, or Background rows whose archive stops a live process. */
  isActive?: boolean;
}

export interface InboxUndoState {
  message: string;
  undo: () => Promise<void>;
}

const BATCH_SIZE = 8;

async function runInBatchesSettled<T>(
  items: readonly T[],
  fn: (item: T) => Promise<void>,
): Promise<{
  succeeded: T[];
  failed: Array<{ item: T; reason: unknown }>;
}> {
  const succeeded: T[] = [];
  const failed: Array<{ item: T; reason: unknown }> = [];
  for (let offset = 0; offset < items.length; offset += BATCH_SIZE) {
    const batch = items.slice(offset, offset + BATCH_SIZE);
    const settled = await Promise.allSettled(batch.map(fn));
    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i]!;
      const item = batch[i]!;
      if (outcome.status === "fulfilled") {
        succeeded.push(item);
      } else {
        failed.push({ item, reason: outcome.reason });
      }
    }
  }
  return { succeeded, failed };
}

function formatErrorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * Shared Inbox multi-select state and bulk-action orchestration for both
 * single-host Inbox and merged Multi-Host Inbox.
 */
export function useInboxSelection<T extends SelectableInboxRow>({
  orderedItems,
  setUnread,
  updateMetadata,
  onAfterMutate,
}: {
  orderedItems: readonly T[];
  setUnread: (item: T, unread: boolean) => Promise<void>;
  updateMetadata: (
    item: T,
    updates: { starred?: boolean; archived?: boolean },
  ) => Promise<void>;
  onAfterMutate?: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [selectionMode, setSelectionMode] = useState(false);
  const [rawSelectedKeys, setRawSelectedKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [undoState, setUndoState] = useState<InboxUndoState | null>(null);
  const lastToggledKeyRef = useRef<string | null>(null);

  const visibleKeySet = useMemo(
    () => new Set(orderedItems.map((item) => item.key)),
    [orderedItems],
  );

  // Permanently prune vanished or filtered-out rows from stored selection state
  // so a row that later returns to Inbox does not resurrect as selected.
  useEffect(() => {
    if (
      lastToggledKeyRef.current !== null &&
      !visibleKeySet.has(lastToggledKeyRef.current)
    ) {
      lastToggledKeyRef.current = null;
    }
    setRawSelectedKeys((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const pruned = new Set<string>();
      for (const key of prev) {
        if (visibleKeySet.has(key)) {
          pruned.add(key);
        } else {
          changed = true;
        }
      }
      return changed ? pruned : prev;
    });
  }, [visibleKeySet]);

  const selectedKeys = useMemo(() => {
    if (rawSelectedKeys.size === 0) return rawSelectedKeys;
    const pruned = new Set<string>();
    for (const key of rawSelectedKeys) {
      if (visibleKeySet.has(key)) pruned.add(key);
    }
    return pruned;
  }, [rawSelectedKeys, visibleKeySet]);

  const selectedItems = useMemo(
    () => orderedItems.filter((item) => selectedKeys.has(item.key)),
    [orderedItems, selectedKeys],
  );

  const exitSelectionMode = useCallback(() => {
    setSelectionMode(false);
    setRawSelectedKeys(new Set());
    lastToggledKeyRef.current = null;
  }, []);

  const enterSelectionMode = useCallback(() => {
    setSelectionMode(true);
    setActionError(null);
  }, []);

  const enterSelectionWith = useCallback((key: string) => {
    setSelectionMode(true);
    setActionError(null);
    setRawSelectedKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    lastToggledKeyRef.current = key;
  }, []);

  const toggleItem = useCallback(
    (key: string, checked: boolean, shiftKey = false) => {
      setSelectionMode(true);
      setActionError(null);
      setRawSelectedKeys((prev) => {
        const next = new Set<string>();
        for (const existing of prev) {
          if (visibleKeySet.has(existing)) next.add(existing);
        }
        if (shiftKey && lastToggledKeyRef.current) {
          const anchorIndex = orderedItems.findIndex(
            (item) => item.key === lastToggledKeyRef.current,
          );
          const targetIndex = orderedItems.findIndex(
            (item) => item.key === key,
          );
          if (anchorIndex >= 0 && targetIndex >= 0) {
            const start = Math.min(anchorIndex, targetIndex);
            const end = Math.max(anchorIndex, targetIndex);
            for (let i = start; i <= end; i++) {
              const row = orderedItems[i];
              if (!row) continue;
              if (checked) next.add(row.key);
              else next.delete(row.key);
            }
            return next;
          }
        }
        if (checked) next.add(key);
        else next.delete(key);
        return next;
      });
      lastToggledKeyRef.current = key;
    },
    [orderedItems, visibleKeySet],
  );

  const toggleTier = useCallback(
    (tierKeys: readonly string[]) => {
      if (tierKeys.length === 0) return;
      setSelectionMode(true);
      setActionError(null);
      setRawSelectedKeys((prev) => {
        const next = new Set<string>();
        for (const existing of prev) {
          if (visibleKeySet.has(existing)) next.add(existing);
        }
        const allSelected = tierKeys.every((key) => next.has(key));
        for (const key of tierKeys) {
          if (allSelected) next.delete(key);
          else next.add(key);
        }
        return next;
      });
      lastToggledKeyRef.current = tierKeys[tierKeys.length - 1] ?? null;
    },
    [visibleKeySet],
  );

  // Escape exits selection mode when no dialog or menu is open.
  useEffect(() => {
    if (!selectionMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], dialog[open], [role="menu"], [data-session-menu-open]',
        )
      ) {
        return;
      }
      event.preventDefault();
      exitSelectionMode();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [exitSelectionMode, selectionMode]);

  const applyAction = useCallback(
    async (action: InboxBulkAction) => {
      if (pending || selectedItems.length === 0) return;

      let targets = selectedItems;
      if (action === "read") {
        targets = selectedItems.filter((item) => item.hasUnread);
      } else if (action === "unread") {
        targets = selectedItems.filter((item) => !item.hasUnread);
      } else if (action === "star") {
        targets = selectedItems.filter((item) => !item.isStarred);
      } else if (action === "unstar") {
        targets = selectedItems.filter((item) => item.isStarred);
      }
      if (targets.length === 0) return;

      if (action === "archive") {
        const activeCount = targets.filter((item) => item.isActive).length;
        if (activeCount > 0) {
          const confirmed = await confirmDialog({
            title: t("inboxBulkArchiveActiveTitle"),
            message:
              activeCount === 1
                ? t("inboxBulkArchiveActiveMessageOne")
                : t("inboxBulkArchiveActiveMessageMany", {
                    count: activeCount,
                  }),
            confirmLabel: t("inboxBulkArchiveActiveConfirm"),
            tone: "danger",
          });
          if (!confirmed) return;
        }
      }

      setPending(true);
      setActionError(null);
      try {
        const { succeeded, failed } = await runInBatchesSettled(
          targets,
          (item) => {
            switch (action) {
              case "read":
                return setUnread(item, false);
              case "unread":
                return setUnread(item, true);
              case "star":
                return updateMetadata(item, { starred: true });
              case "unstar":
                return updateMetadata(item, { starred: false });
              case "archive":
                return updateMetadata(item, { archived: true });
            }
          },
        );

        if (succeeded.length > 0) {
          const count = succeeded.length;
          const message =
            action === "read"
              ? count === 1
                ? t("inboxBulkMarkedReadOne")
                : t("inboxBulkMarkedReadMany", { count })
              : action === "unread"
                ? count === 1
                  ? t("inboxBulkMarkedUnreadOne")
                  : t("inboxBulkMarkedUnreadMany", { count })
                : action === "star"
                  ? count === 1
                    ? t("inboxBulkStarredOne")
                    : t("inboxBulkStarredMany", { count })
                  : action === "unstar"
                    ? count === 1
                      ? t("inboxBulkUnstarredOne")
                      : t("inboxBulkUnstarredMany", { count })
                    : count === 1
                      ? t("inboxBulkArchivedOne")
                      : t("inboxBulkArchivedMany", { count });

          const undoTargets = [...succeeded];
          setUndoState({
            message,
            undo: async () => {
              const undoResult = await runInBatchesSettled(
                undoTargets,
                (item) => {
                  switch (action) {
                    case "read":
                      return setUnread(item, true);
                    case "unread":
                      return setUnread(item, false);
                    case "star":
                      return updateMetadata(item, { starred: false });
                    case "unstar":
                      return updateMetadata(item, { starred: true });
                    case "archive":
                      return updateMetadata(item, { archived: false });
                  }
                },
              );
              try {
                await onAfterMutate?.();
              } catch {
                // Live collection events will reconcile if refetch fails.
              }
              if (undoResult.failed.length > 0) {
                throw undoResult.failed[0]!.reason;
              }
            },
          });
        }

        if (failed.length === 0) {
          exitSelectionMode();
        } else {
          // Retain only failed items selected so the user can retry them.
          const failedKeys = new Set(failed.map((entry) => entry.item.key));
          setRawSelectedKeys(failedKeys);
          const firstError = formatErrorMessage(failed[0]!.reason);
          setActionError(
            succeeded.length > 0
              ? t("inboxBulkActionPartialFailed", {
                  failed: failed.length,
                  total: targets.length,
                  message: firstError,
                })
              : t("inboxBulkActionFailed", { message: firstError }),
          );
        }

        if (succeeded.length > 0) {
          try {
            await onAfterMutate?.();
          } catch {
            // Do not mask completed writes or their Undo banner on refetch error.
          }
        }
      } finally {
        setPending(false);
      }
    },
    [
      exitSelectionMode,
      onAfterMutate,
      pending,
      selectedItems,
      setUnread,
      t,
      updateMetadata,
    ],
  );

  const runUndo = useCallback(async () => {
    if (!undoState || pending) return;
    const current = undoState;
    setPending(true);
    setActionError(null);
    try {
      await current.undo();
      setUndoState((active) => (active === current ? null : active));
    } catch (err) {
      setActionError(
        t("inboxBulkUndoFailed", {
          message: formatErrorMessage(err),
        }),
      );
    } finally {
      setPending(false);
    }
  }, [pending, t, undoState]);

  return {
    selectionMode,
    selectedKeys,
    selectedItems,
    pending,
    actionError,
    undoState,
    enterSelectionMode,
    enterSelectionWith,
    exitSelectionMode,
    toggleItem,
    toggleTier,
    applyAction,
    runUndo,
    dismissUndo: () => setUndoState(null),
    dismissError: () => setActionError(null),
  };
}
