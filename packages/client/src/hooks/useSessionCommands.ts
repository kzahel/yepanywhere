import {
  getCanonicalInvocationToken,
  type PermissionMode,
  type SlashCommand,
} from "@yep-anywhere/shared";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
} from "react";
import { api } from "../api/client";
import { useToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import { appendSlashCommandDraft } from "../lib/sessionComposerSubmission";
import {
  normalizeSlashCommandForMatch,
  resolveComposerSessionOperation,
} from "../lib/slashCommands";
import type { useBtwAsides } from "./useBtwAsides";
import type { useComposerDraftAttachments } from "./useComposerDraftAttachments";
import type { DraftControls } from "./useDraftPersistence";
import type { useSession } from "./useSession";
import type { useSessionBoundaryActions } from "./useSessionBoundaryActions";
import type { useSessionRewindControls } from "./useSessionRewindControls";

type ComposerAttachments = ReturnType<typeof useComposerDraftAttachments>;
type BoundaryActions = ReturnType<typeof useSessionBoundaryActions>;

/**
 * Runs the session page's own slash commands (`/model`, `/compact`, `/btw`,
 * `/done` and the rewind commands), from the composer or the slash menu.
 */
export function useSessionCommands({
  live: { actualSessionId, status },
  permissionMode,
  supportsManualCompact,
  manualCompactBlocked,
  syntheticDoneEnabled,
  attachmentsRef,
  pendingUploadsRef,
  draftControlsRef,
  setShowModelSwitchModal,
  startBtwAside,
  closeFocusedBtwAside,
  handleSyntheticSessionBoundary,
  handleRewindCommand,
}: {
  live: Pick<ReturnType<typeof useSession>, "actualSessionId" | "status">;
  permissionMode: PermissionMode;
  supportsManualCompact: boolean;
  manualCompactBlocked: boolean;
  syntheticDoneEnabled: boolean;
  attachmentsRef: ComposerAttachments["attachmentsRef"];
  pendingUploadsRef: ComposerAttachments["pendingUploadsRef"];
  draftControlsRef: RefObject<DraftControls | null>;
  setShowModelSwitchModal: Dispatch<SetStateAction<boolean>>;
  startBtwAside: ReturnType<typeof useBtwAsides>["startBtwAside"];
  closeFocusedBtwAside: BoundaryActions["closeFocusedBtwAside"];
  handleSyntheticSessionBoundary: BoundaryActions["handleSyntheticSessionBoundary"];
  handleRewindCommand: ReturnType<
    typeof useSessionRewindControls
  >["handleRewindCommand"];
}) {
  const { t } = useI18n();
  const { showToast } = useToastContext();
  const handleCompactSession = useCallback(
    async (argument = "") => {
      if (status.owner !== "self" || !supportsManualCompact) return;
      if (manualCompactBlocked) {
        showToast(t("sessionCompactTurnActive"), "info");
        return;
      }
      // Trailing focus instructions ("/compact preserve X") ride along
      // verbatim; Claude honors them natively. Providers without an instruction
      // surface (e.g. Codex) ignore the argument server-side.
      const trimmed = argument.trim();
      const message = trimmed ? `/compact ${trimmed}` : "/compact";
      try {
        await api.queueMessage(actualSessionId, message, permissionMode);
        showToast(t("sessionCompactRequested"), "success");
      } catch (err) {
        console.error("Failed to request compaction:", err);
        const errorMsg = err instanceof Error ? err.message : String(err);
        showToast(t("sessionCompactFailed", { message: errorMsg }), "error");
      }
    },
    [
      actualSessionId,
      manualCompactBlocked,
      permissionMode,
      showToast,
      status.owner,
      supportsManualCompact,
      t,
    ],
  );

  const handleCustomCommand = useCallback(
    (command: string, argument = "") => {
      if (command === "model") {
        setShowModelSwitchModal(true);
        return true;
      }
      if (command === "compact" && supportsManualCompact) {
        void handleCompactSession(argument);
        return true;
      }
      if (command === "btw") {
        return startBtwAside(argument);
      }
      if (command === "done") {
        if (closeFocusedBtwAside()) {
          return true;
        }
        // Menu and toolbar selection reach here without the composer's
        // submit routing, so apply the same decision it would.
        const sessionOperation = resolveComposerSessionOperation({
          text: argument ? `/done ${argument}` : "/done",
          routesToFocusedAside: false,
          syntheticDoneEnabled,
          hasAttachments:
            attachmentsRef.current.length > 0 ||
            pendingUploadsRef.current.size > 0,
        });
        if (sessionOperation.kind === "session-boundary") {
          void handleSyntheticSessionBoundary(sessionOperation.command);
          return true;
        }
        return false;
      }
      if (
        command === "clear" ||
        command === "fork" ||
        command === "clearloop"
      ) {
        return handleRewindCommand(command, argument);
      }
      return false;
    },
    [
      closeFocusedBtwAside,
      handleCompactSession,
      handleRewindCommand,
      handleSyntheticSessionBoundary,
      startBtwAside,
      supportsManualCompact,
      syntheticDoneEnabled,
      attachmentsRef,
      pendingUploadsRef,
      setShowModelSwitchModal,
    ],
  );

  const handleToolbarSlashCommand = useCallback(
    (command: SlashCommand) => {
      const bare = normalizeSlashCommandForMatch(command.name);
      if (
        command.invocation?.kind === "emulated" &&
        handleCustomCommand(bare)
      ) {
        return;
      }
      const controls = draftControlsRef.current;
      if (!controls) {
        return;
      }
      controls.setDraft(
        appendSlashCommandDraft(
          controls.getDraft(),
          getCanonicalInvocationToken(command),
        ),
      );
    },
    [handleCustomCommand, draftControlsRef],
  );

  return {
    handleCompactSession,
    handleCustomCommand,
    handleToolbarSlashCommand,
  };
}
