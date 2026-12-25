import type { BusyComposerDefaultAction } from "@yep-anywhere/shared";
import { useCallback, useEffect, useState } from "react";
import {
  type ComposerActionKind,
  readStoredEnterAction,
} from "../lib/composerDelivery";

/**
 * Which action the message box's Enter and main button take: the session's
 * own action, or the user's steer/queue choice where both are available,
 * plus the per-box soft-immediate steering toggle.
 */
export function useComposerPrimaryAction({
  draftKey,
  primaryActionKind,
  supportsSteering,
  canQueue,
  busyComposerDefaultAction,
  steerNowDefault,
}: {
  draftKey: string;
  primaryActionKind: ComposerActionKind | undefined;
  supportsSteering: boolean;
  canQueue: boolean;
  busyComposerDefaultAction: BusyComposerDefaultAction;
  steerNowDefault: boolean;
}) {
  const basePrimaryActionKind =
    primaryActionKind ??
    (supportsSteering && canQueue ? "steer" : canQueue ? "queue" : "send");
  const hasActiveDualActions =
    supportsSteering && canQueue && basePrimaryActionKind === "steer";
  const enterActionStorageKey = `${draftKey}:enter-action-kind`;
  const [enterActionOverride, setEnterActionOverride] =
    useState<BusyComposerDefaultAction | null>(() =>
      readStoredEnterAction(enterActionStorageKey),
    );
  const [steerNowOverride, setSteerNowOverride] = useState<boolean | null>(
    null,
  );
  const steerNowEnabled = steerNowOverride ?? steerNowDefault;
  const busyAction = enterActionOverride ?? busyComposerDefaultAction;
  const effectivePrimaryActionKind = hasActiveDualActions
    ? busyAction
    : basePrimaryActionKind;
  // A steering provider loses its steer only to a queued compaction.
  const steerHeld =
    supportsSteering &&
    basePrimaryActionKind === "queue" &&
    busyAction === "steer";

  useEffect(() => {
    setEnterActionOverride(readStoredEnterAction(enterActionStorageKey));
  }, [enterActionStorageKey]);

  const toggleEnterActionKind = useCallback(() => {
    setEnterActionOverride((previous) => {
      const current = previous ?? busyComposerDefaultAction;
      const next = current === "steer" ? "queue" : "steer";
      try {
        localStorage.setItem(enterActionStorageKey, next);
      } catch {
        // Keyboard preference is local-only; in-memory state still works.
      }
      return next;
    });
  }, [busyComposerDefaultAction, enterActionStorageKey]);

  return {
    hasActiveDualActions,
    effectivePrimaryActionKind,
    steerHeld,
    steerNowEnabled,
    toggleSteerNow: () => setSteerNowOverride(!steerNowEnabled),
    toggleEnterActionKind,
  };
}
